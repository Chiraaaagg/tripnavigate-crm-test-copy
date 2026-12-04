'use server';

import { revalidatePath } from 'next/cache';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { requireStaff } from '@/modules/identity/server/session';
import {
  dcReceiptRecordCheckedFromClaim,
  FinanceCommandError,
  paymentClaimLinkReceipt,
  paymentClaimMarkNotReceived,
  paymentClaimReport,
  paymentClaimWithdraw,
  receiptRecordFromClaim,
} from '../commands';
import {
  afterFailedProofUpload,
  checkedReceiptFieldRefusal,
  checkedReceiptProofKind,
  FINANCE_FIELD as F,
  type FinanceActionState,
  istToday,
  parseClaimLinkForm,
  parseClaimNotReceivedForm,
  parseClaimReportForm,
  parseClaimWithdrawForm,
  parseReceiptFromClaimForm,
  plainRecordRefusalText,
} from '../forms';
import { CASH_PROOF_TEXT } from '../contracts';
import { done, invalid, refused, refusalText, UNKNOWN_OUTCOME } from './b11-results';
import { discardFinanceEvidence, storeFinanceEvidence } from './evidence';
import { dcInnerRequestId, receiptProofRequestId } from './slip-id';

/**
 * B1.1 advance claims (appendix B §2). (prevState, FormData) -> FinanceActionState.
 * Every action: requireStaff(); parse the form (never the actor, entity or
 * role); run the database command under the staff member's OWN session (no
 * privileged client). The hidden requestId makes a resubmission an exact
 * retry. A claim is never money: reporting records what the customer said.
 */

type Prev = { status: string } | null | undefined;

const CLAIMS_PATH = '/app/accounts/claims';
const accountsDealPath = (dealId: string) => `/app/accounts/deals/${dealId}`;
const bookPath = (dealId: string) => `/app/deals/${dealId}/book`;

function revalidateSales(dealId: string | null): void {
  if (!dealId) return;
  revalidatePath(`/app/deals/${dealId}`);
  revalidatePath(bookPath(dealId));
  revalidatePath(`${bookPath(dealId)}/payment`);
}

function revalidateAccounts(dealId: string | null): void {
  revalidatePath('/app/accounts');
  revalidatePath(CLAIMS_PATH);
  if (dealId) revalidatePath(accountsDealPath(dealId));
}

/** Sales: "Report this payment to Accounts". */
export async function reportPaymentClaimAction(_prev: Prev, formData: FormData): Promise<FinanceActionState> {
  const staff = await requireStaff();
  const parsed = parseClaimReportForm(formData);
  if (!parsed.ok) return invalid(parsed.fieldErrors);
  try {
    const result = await paymentClaimReport(asRpcClient(staff.supabase), parsed.value);
    revalidateSales(parsed.value.dealId);
    revalidateAccounts(null);
    // DA-291 status word.
    return done('Payment reported to Accounts. It shows as "Reported, not checked yet" until a second Accounts person checks the receipt.', result);
  } catch (error) {
    return refused(error, 'claim');
  }
}

/** Sales: "Withdraw report" (only while the claim is reported). */
export async function withdrawPaymentClaimAction(_prev: Prev, formData: FormData): Promise<FinanceActionState> {
  const staff = await requireStaff();
  const parsed = parseClaimWithdrawForm(formData);
  if (!parsed.ok) return invalid(parsed.fieldErrors);
  try {
    const result = await paymentClaimWithdraw(asRpcClient(staff.supabase), parsed.value);
    revalidateSales(parsed.value.dealId);
    revalidateAccounts(parsed.value.dealId);
    return done('Report withdrawn. Accounts no longer needs to check it.', result);
  } catch (error) {
    return refused(error, 'claim');
  }
}

/** Accounts: "Record receipt from this claim" (receipt_record rules apply; a different person verifies). */
export async function recordReceiptFromClaimAction(_prev: Prev, formData: FormData): Promise<FinanceActionState> {
  const staff = await requireStaff();
  const parsed = parseReceiptFromClaimForm(formData);
  if (!parsed.ok) return invalid(parsed.fieldErrors);
  try {
    const result = await receiptRecordFromClaim(asRpcClient(staff.supabase), parsed.value);
    revalidateAccounts(parsed.value.dealId);
    revalidateSales(parsed.value.dealId);
    const no = result.receiptNo ? ` ${result.receiptNo}` : '';
    return done(`Receipt${no} recorded from the claim. Another Accounts person must verify it before it counts as money.`, result);
  } catch (error) {
    // Cash from a screen loaded before the switch was turned On: the database asks for proof this form lacks.
    const stale = error instanceof FinanceCommandError ? plainRecordRefusalText(error.code, error.hint, parsed.value.fields.mode) : null;
    if (stale) return { status: 'error', code: 'evidence_required', message: stale };
    return refused(error, 'claim');
  }
}

const FILE_REJECTED = 'Choose a PDF, JPEG, PNG or WebP file of at most 4 MB whose content matches its type.';
const PROOF_NOT_UPLOADED =
  'The proof file could not be uploaded, so the receipt is not checked yet. Upload the proof on the receipt, then press Verify.';

/**
 * Declutter DC4 (receipt_one_person): "Record receipt" on a payment Sales
 * reported. Same steps as recordCheckedReceiptAction (finance actions.ts):
 * stage the proof on the Deal, then dc_receipt_record_checked_from_claim
 * records from the claim and checks in one transaction. A failed upload
 * (afterFailedProofUpload): bank, UPI and cheque record from the claim alone
 * and leave the "Verify" button; cash is checked with its typed reference as
 * the proof, or, without a reference, nothing is recorded.
 */
export async function recordCheckedReceiptFromClaimAction(_prev: Prev, formData: FormData): Promise<FinanceActionState> {
  const staff = await requireStaff();
  // Owner decision 4 Dec 2026: cash needs proof too, a proof file or a payment reference (cashProof).
  const parsed = parseReceiptFromClaimForm(formData, istToday(), { accountPayeeRequired: false, cashProof: true });
  if (!parsed.ok) return invalid(parsed.fieldErrors);
  const { dealId, claimId, requestId, fields } = parsed.value;
  const rpc = asRpcClient(staff.supabase);
  const kind = checkedReceiptProofKind(fields.mode, formData);
  let proofEvidenceId: string | null = null;
  let referenceOnly = false;
  if (kind) {
    const stored = await storeFinanceEvidence(staff, {
      targetType: 'deal',
      targetId: dealId,
      kind,
      file: formData.get(F.file),
      requestId: receiptProofRequestId(requestId),
    });
    const step = !stored.ok && stored.code === 'upload_failed' ? afterFailedProofUpload(fields) : null;
    if (step === 'refuse') {
      // Cash always needs proof (owner decision 4 Dec 2026): never recorded alone.
      return { status: 'error', code: 'upload_failed', message: CASH_PROOF_TEXT.uploadFailed, fieldErrors: { [F.file]: CASH_PROOF_TEXT.uploadFailed } };
    }
    if (step === 'record_alone') {
      try {
        const result = await receiptRecordFromClaim(rpc, { claimId, fields, requestId: dcInnerRequestId('claim', requestId) });
        revalidateAccounts(dealId);
        revalidateSales(dealId);
        const no = result.receiptNo ? ` ${result.receiptNo}` : '';
        return { status: 'ok', code: 'upload_failed', message: `Receipt${no} recorded from the claim. ${PROOF_NOT_UPLOADED}` };
      } catch (error) {
        return refused(error, 'claim');
      }
    }
    if (step === 'reference_only') {
      // The one-step command runs without the file; the typed reference is the proof.
      referenceOnly = true;
    } else if (!stored.ok) {
      if (stored.code === 'file_rejected') {
        return { status: 'error', code: 'invalid_input', message: FILE_REJECTED, fieldErrors: { [F.file]: FILE_REJECTED } };
      }
      // upload_failed is handled above (step); it cannot reach here.
      if (stored.code === 'unknown' || stored.code === 'upload_failed') throw new Error(UNKNOWN_OUTCOME);
      return { status: 'error', code: stored.code, message: refusalText(stored.code, 'claim') };
    } else {
      proofEvidenceId = stored.evidenceId;
    }
  }
  try {
    const result = await dcReceiptRecordCheckedFromClaim(rpc, { claimId, fields, proofEvidenceId, requestId });
    revalidateAccounts(dealId);
    revalidateSales(dealId);
    const no = result.receiptNo ? ` ${result.receiptNo}` : '';
    const line =
      result.status === 'pending_clearance'
        ? `Cheque receipt${no} recorded from the claim and checked. It counts as money when the bank clears the cheque.`
        : `Receipt${no} recorded from the claim and checked. It counts as customer money.`;
    return done(referenceOnly ? `${line} ${CASH_PROOF_TEXT.referenceOnly}` : line, result);
  } catch (error) {
    if (proofEvidenceId) await discardFinanceEvidence(rpc, proofEvidenceId);
    const onField = error instanceof FinanceCommandError ? checkedReceiptFieldRefusal(error.code, error.hint, fields.mode) : null;
    if (onField) return { status: 'error', code: onField.code, message: onField.text, fieldErrors: { [onField.field]: onField.text } };
    return refused(error, 'claim');
  }
}

/** Accounts: "Link this receipt" (an existing receipt on the same Deal). */
export async function linkClaimReceiptAction(_prev: Prev, formData: FormData): Promise<FinanceActionState> {
  const staff = await requireStaff();
  const parsed = parseClaimLinkForm(formData);
  if (!parsed.ok) return invalid(parsed.fieldErrors);
  try {
    const result = await paymentClaimLinkReceipt(asRpcClient(staff.supabase), parsed.value);
    revalidateAccounts(parsed.value.dealId);
    revalidateSales(parsed.value.dealId);
    return done('Receipt linked to the claim. No new receipt was created.', result);
  } catch (error) {
    return refused(error, 'claim');
  }
}

/** Accounts: "Money not found" (reason is shown to Sales). */
export async function markClaimNotReceivedAction(_prev: Prev, formData: FormData): Promise<FinanceActionState> {
  const staff = await requireStaff();
  const parsed = parseClaimNotReceivedForm(formData);
  if (!parsed.ok) return invalid(parsed.fieldErrors);
  try {
    const result = await paymentClaimMarkNotReceived(asRpcClient(staff.supabase), parsed.value);
    revalidateAccounts(parsed.value.dealId);
    revalidateSales(parsed.value.dealId);
    return done('Marked as money not found. Sales sees your reason and may report the payment again.', result);
  } catch (error) {
    return refused(error, 'claim');
  }
}
