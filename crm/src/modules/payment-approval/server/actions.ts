'use server';

import { revalidatePath } from 'next/cache';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { checkEvidenceFile } from '@/modules/fulfilment/evidence';
import { requireStaff } from '@/modules/identity/server/session';
import {
  bankAdd,
  bankCheck,
  PaymentApprovalCommandError,
  paymentVoid,
  proofFinish,
  requestCancel,
  requestCreate,
  requestDecide,
  requestPay,
  requestProofBegin,
  requestResubmit,
  requestsPayBulk,
} from '../commands';
import {
  PA_ACCOUNTS_PATH,
  PA_BANK_TEXT,
  PA_BUCKET,
  PA_FIELD,
  PA_FILE_MAX_BYTES,
  PA_MANAGER_TEXT,
  PA_PAID_TEXT,
  PA_RECORD_TEXT,
  PA_TASK_TEXT,
  PA_UNKNOWN_OUTCOME_TEXT,
  paErrorText,
  type PaActionResult,
  type PaBankAdded,
  type PaBankChecked,
  type PaBulkPaid,
  type PaErrorScreen,
  type PaFailureCode,
  type PaPaymentVoided,
  type PaRequestCreated,
  type PaRequestDecided,
  type PaRequestPaid,
} from '../contracts';
import {
  askFormValues,
  bankFormValues,
  bulkFormValues,
  parseAskForm,
  parseBankCheckForm,
  parseBankForm,
  parseBulkPayForm,
  parseCancelForm,
  parseDecideForm,
  parsePayForm,
  parseVoidForm,
} from '../forms';
import { supplierPaymentsOpenFor } from './gate';

/**
 * Supplier payment approval actions (contract 7.1). Every action:
 * requireStaff(); parse the form (never the actor, company, branch, Deal,
 * supplier, route or amount owed); run the database command under the staff
 * member's OWN session, which authorizes (the task holder asks, the branch
 * Manager decides and never their own request, Accounts pays and cancels a
 * recorded payment), applies the switch and drain rules, and writes the audit
 * row in the same transaction. The privileged client is used only for
 * Storage, after supplier_payment_request_proof_begin authorized the actor and
 * generated the path. Database messages never reach the browser; nothing here
 * logs an amount, bank value, reference, reason or file content.
 *
 * The supplier's bill is uploaded with the existing open action
 * uploadSupplierMoneyFileAction (kind proforma); its evidence id is posted as
 * proformaEvidenceId.
 */

type Prev<T> = PaActionResult<T> | null;
type Failure = Extract<PaActionResult<never>, { ok: false }>;

function fail(
  code: PaFailureCode,
  screen: PaErrorScreen,
  extra: { values?: Record<string, string>; field?: string | null; row?: number | null } = {},
): Failure {
  return {
    ok: false,
    code,
    message: paErrorText(code, screen),
    ...(extra.values ? { values: extra.values } : {}),
    ...(extra.field ? { field: extra.field } : {}),
    ...(extra.row ? { row: extra.row } : {}),
  };
}

/** Unexpected failures are rethrown without detail: the command may have committed. */
function failFrom(error: unknown, screen: PaErrorScreen, values?: Record<string, string>): Failure {
  if (error instanceof PaymentApprovalCommandError && error.code) {
    return fail(error.code, screen, { values, field: error.field, row: error.row });
  }
  throw new Error(PA_UNKNOWN_OUTCOME_TEXT);
}

/** The task page, the Accounts list, Approvals, Home and the supplier pages. */
/**
 * After a recorded payment: refresh the pages unless that payment was the last live one with approval Off. Then
 * the Accounts page has closed, and refreshing it would answer "not found" in the middle of the action, taking
 * the confirmation with it. Returns true when the page has closed (the pages refresh on the next visit).
 */
async function revalidateAfterPay(staff: Parameters<typeof supplierPaymentsOpenFor>[0]): Promise<boolean> {
  const open = await supplierPaymentsOpenFor(staff).catch(() => true);
  if (open) revalidateApproval();
  return !open;
}

function revalidateApproval(taskId?: string | null): void {
  if (taskId) revalidatePath(`/app/purchase/${taskId}`);
  else revalidatePath('/app/purchase/[taskId]', 'page');
  revalidatePath(PA_ACCOUNTS_PATH);
  revalidatePath('/app/approvals');
  revalidatePath('/app');
  revalidatePath('/app/purchase/suppliers/[supplierId]', 'page');
  revalidatePath('/app/deals/[id]', 'page');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formUuid(formData: FormData, name: string): string | null {
  const v = formData.get(name);
  return typeof v === 'string' && UUID.test(v.trim()) ? v.trim().toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// Purchase: ask, change and send again, cancel
// ---------------------------------------------------------------------------

/**
 * Fields: taskId, requestId, expectedCostVersionNo, part, amountRupees,
 * dueDate (optional), note (optional), proformaEvidenceId (optional; the bill
 * uploaded first).
 */
export async function askPaymentAction(_prev: Prev<PaRequestCreated>, formData: FormData): Promise<PaActionResult<PaRequestCreated>> {
  const staff = await requireStaff();
  const values = askFormValues(formData);
  const parsed = parseAskForm(formData);
  if (!parsed.ok || !parsed.value.taskId) return fail('invalid_input', 'ask', { values, field: parsed.ok ? null : parsed.fields[0] });
  const { taskId, requestId, fields } = parsed.value;
  try {
    const result = await requestCreate(asRpcClient(staff.supabase), taskId, fields, requestId);
    revalidateApproval(taskId);
    return { ok: true, data: result, message: result.outcome === 'existing' ? PA_TASK_TEXT.replay : PA_TASK_TEXT.done };
  } catch (error) {
    if (error instanceof PaymentApprovalCommandError && error.code === 'version_changed') revalidateApproval(taskId);
    return failFrom(error, 'ask', values);
  }
}

/** Fields: paymentId (the returned request), taskId (for the page), and the fields of askPaymentAction. */
export async function resubmitPaymentAction(_prev: Prev<PaRequestCreated>, formData: FormData): Promise<PaActionResult<PaRequestCreated>> {
  const staff = await requireStaff();
  const values = askFormValues(formData);
  const taskId = formUuid(formData, PA_FIELD.taskId);
  const withoutTask = new FormData();
  for (const [k, v] of formData.entries()) if (k !== PA_FIELD.taskId) withoutTask.append(k, v);
  const parsed = parseAskForm(withoutTask);
  if (!parsed.ok || !parsed.value.paymentId) return fail('invalid_input', 'ask', { values, field: parsed.ok ? null : parsed.fields[0] });
  const { paymentId, requestId, fields } = parsed.value;
  try {
    const result = await requestResubmit(asRpcClient(staff.supabase), paymentId, fields, requestId);
    revalidateApproval(taskId);
    return { ok: true, data: result, message: result.outcome === 'existing' ? PA_TASK_TEXT.replay : PA_TASK_TEXT.done };
  } catch (error) {
    if (error instanceof PaymentApprovalCommandError && (error.code === 'version_changed' || error.code === 'already_decided')) {
      revalidateApproval(taskId);
    }
    return failFrom(error, 'ask', values);
  }
}

/** Fields: paymentId, rowVersion, requestId, taskId (optional, for the page). */
export async function cancelPaymentRequestAction(_prev: Prev<PaRequestDecided>, formData: FormData): Promise<PaActionResult<PaRequestDecided>> {
  const staff = await requireStaff();
  const parsed = parseCancelForm(formData);
  if (!parsed.ok) return fail('invalid_input', 'ask');
  const { paymentId, rowVersion, requestId, taskId } = parsed.value;
  try {
    const result = await requestCancel(asRpcClient(staff.supabase), paymentId, rowVersion, requestId);
    revalidateApproval(taskId);
    return { ok: true, data: result, message: result.outcome === 'existing' ? PA_TASK_TEXT.replay : PA_TASK_TEXT.cancelled };
  } catch (error) {
    if (error instanceof PaymentApprovalCommandError && (error.code === 'version_changed' || error.code === 'already_decided')) {
      revalidateApproval(taskId);
    }
    return failFrom(error, 'ask');
  }
}

// ---------------------------------------------------------------------------
// Manager: approve or return
// ---------------------------------------------------------------------------

/** Fields: paymentId, rowVersion, decision (approve | return), reason (return: 10 to 500), requestId. */
export async function decideSupplierPaymentAction(_prev: Prev<PaRequestDecided>, formData: FormData): Promise<PaActionResult<PaRequestDecided>> {
  const staff = await requireStaff();
  const values = { [PA_FIELD.reason]: (formData.get(PA_FIELD.reason)?.toString() ?? '').slice(0, 600) };
  const parsed = parseDecideForm(formData);
  if (!parsed.ok) return fail('invalid_input', 'shared', { values, field: parsed.fields[0] });
  const { paymentId, rowVersion, decision, reason, requestId } = parsed.value;
  try {
    const result = await requestDecide(asRpcClient(staff.supabase), paymentId, decision, reason, rowVersion, requestId);
    revalidateApproval();
    const done = decision === 'approve' ? PA_MANAGER_TEXT.approved : PA_MANAGER_TEXT.returned;
    return { ok: true, data: result, message: result.outcome === 'existing' ? PA_TASK_TEXT.replay : done };
  } catch (error) {
    if (error instanceof PaymentApprovalCommandError && (error.code === 'version_changed' || error.code === 'already_decided')) {
      revalidateApproval();
    }
    return failFrom(error, 'shared', values);
  }
}

// ---------------------------------------------------------------------------
// Accounts: proof file, record one, record many, cancel a recorded payment
// ---------------------------------------------------------------------------

/** Fields: paymentId (the approved request), requestId, file. Returns the evidence id to send with the payment. */
export async function uploadPaymentProofAction(
  _prev: Prev<{ evidenceId: string }>,
  formData: FormData,
): Promise<PaActionResult<{ evidenceId: string }>> {
  const staff = await requireStaff();
  const paymentId = formUuid(formData, PA_FIELD.paymentId);
  const requestId = formUuid(formData, PA_FIELD.requestId);
  const file = formData.get(PA_FIELD.file);
  if (!paymentId || !requestId) return fail('invalid_input', 'pay');
  if (!(file instanceof Blob) || file.size === 0 || file.size > PA_FILE_MAX_BYTES) return fail('evidence_rejected', 'pay', { field: PA_FIELD.file });

  const bytes = new Uint8Array(await file.arrayBuffer());
  const check = checkEvidenceFile({
    bytes,
    declaredMime: file.type,
    fileName: 'name' in file && typeof file.name === 'string' ? file.name : '',
  });
  if (!check.ok) return fail('evidence_rejected', 'pay', { field: PA_FIELD.file });

  const rpc = asRpcClient(staff.supabase);
  let begun;
  try {
    begun = await requestProofBegin(rpc, {
      paymentId,
      fileName: check.fileName,
      mime: check.mime,
      sizeBytes: check.sizeBytes,
      sha256: check.sha256,
      requestId,
    });
  } catch (error) {
    return failFrom(error, 'pay');
  }

  // The database authorized the actor and generated the path: only now the privileged client.
  let uploaded = false;
  try {
    const upload = await createSupabaseAdminClient()
      .storage.from(PA_BUCKET)
      .upload(begun.objectPath, bytes, { contentType: check.mime, upsert: false });
    uploaded = !upload.error;
  } catch {
    uploaded = false;
  }

  // An exact retry (outcome 'existing') may find the object already stored: finish(true) checks Storage itself.
  if (!uploaded && begun.outcome === 'created') {
    await proofFinish(rpc, begun.evidenceId, false).catch(() => undefined);
    return fail('upload_failed', 'pay', { field: PA_FIELD.file });
  }

  let status: 'stored' | 'failed' | null;
  try {
    status = (await proofFinish(rpc, begun.evidenceId, true)).status;
  } catch {
    status = null;
  }
  if (status === 'stored') return { ok: true, data: { evidenceId: begun.evidenceId }, message: 'Proof file uploaded.' };
  if (status === 'failed') return fail('upload_failed', 'pay', { field: PA_FIELD.file });
  return { ok: false, code: 'upload_failed', message: PA_UNKNOWN_OUTCOME_TEXT, field: PA_FIELD.file };
}

/**
 * Fields: paymentId, rowVersion, requestId, paidOn, paymentMode, reference,
 * proofEvidenceId (optional, uploaded first), amountPaise (the approved amount shown).
 */
export async function recordSupplierPaymentAction(_prev: Prev<PaRequestPaid>, formData: FormData): Promise<PaActionResult<PaRequestPaid>> {
  const staff = await requireStaff();
  const values = bulkSafeValues(formData);
  const parsed = parsePayForm(formData);
  if (!parsed.ok) return fail(parsed.code, 'pay', { values, field: parsed.fields[0] });
  const { paymentId, rowVersion, requestId, fields } = parsed.value;
  try {
    const result = await requestPay(asRpcClient(staff.supabase), paymentId, rowVersion, fields, requestId);
    const closed = await revalidateAfterPay(staff);
    return { ok: true, data: result, message: result.outcome === 'existing' ? PA_RECORD_TEXT.replay : PA_RECORD_TEXT.doneOne, closed };
  } catch (error) {
    if (error instanceof PaymentApprovalCommandError && (error.code === 'version_changed' || error.code === 'already_decided')) {
      revalidateApproval();
    }
    return failFrom(error, 'pay', values);
  }
}

function bulkSafeValues(formData: FormData): Record<string, string> {
  const keep = (name: string, max: number) => (formData.get(name)?.toString() ?? '').slice(0, max);
  return {
    [PA_FIELD.paidOn]: keep(PA_FIELD.paidOn, 10),
    [PA_FIELD.paymentMode]: keep(PA_FIELD.paymentMode, 20),
    [PA_FIELD.reference]: keep(PA_FIELD.reference, 120),
    [PA_FIELD.proofEvidenceId]: keep(PA_FIELD.proofEvidenceId, 36),
  };
}

/**
 * Fields: requestId, then per row i (from 0) row[i].paymentId,
 * row[i].rowVersion, row[i].amountPaise, row[i].paidOn, row[i].paymentMode,
 * row[i].reference, row[i].proofEvidenceId (optional). All or nothing: a
 * refused row saves nothing; the result names the row (from 1) and field.
 */
export async function recordSupplierPaymentsBulkAction(_prev: Prev<PaBulkPaid>, formData: FormData): Promise<PaActionResult<PaBulkPaid>> {
  const staff = await requireStaff();
  const values = bulkFormValues(formData);
  const parsed = parseBulkPayForm(formData);
  if (!parsed.ok) return fail(parsed.code, 'pay', { values, field: parsed.fields[0] ?? null, row: parsed.row ?? null });
  const { requestId, rows } = parsed.value;
  try {
    const result = await requestsPayBulk(asRpcClient(staff.supabase), rows, requestId);
    const closed = await revalidateAfterPay(staff);
    return { ok: true, data: result, message: result.outcome === 'existing' ? PA_RECORD_TEXT.replay : PA_RECORD_TEXT.doneN(result.count), closed };
  } catch (error) {
    if (error instanceof PaymentApprovalCommandError && (error.code === 'version_changed' || error.code === 'already_decided')) {
      revalidateApproval();
    }
    return failFrom(error, 'pay', values);
  }
}

/** Fields: paymentMadeId, rowVersion (of the payment made row), reason (10 to 300), requestId, taskId (optional). */
export async function voidSupplierPaymentAction(_prev: Prev<PaPaymentVoided>, formData: FormData): Promise<PaActionResult<PaPaymentVoided>> {
  const staff = await requireStaff();
  const values = { [PA_FIELD.reason]: (formData.get(PA_FIELD.reason)?.toString() ?? '').slice(0, 400) };
  const taskId = formUuid(formData, PA_FIELD.taskId);
  const parsed = parseVoidForm(formData);
  if (!parsed.ok) return fail('invalid_input', 'shared', { values, field: parsed.fields[0] });
  const { paymentMadeId, rowVersion, reason, requestId } = parsed.value;
  try {
    const result = await paymentVoid(asRpcClient(staff.supabase), paymentMadeId, rowVersion, reason, requestId);
    revalidateApproval(taskId);
    return { ok: true, data: result, message: result.outcome === 'existing' ? PA_RECORD_TEXT.replay : PA_PAID_TEXT.voided };
  } catch (error) {
    if (error instanceof PaymentApprovalCommandError && (error.code === 'version_changed' || error.code === 'already_voided')) {
      revalidateApproval(taskId);
    }
    return failFrom(error, 'shared', values);
  }
}

// ---------------------------------------------------------------------------
// Bank details
// ---------------------------------------------------------------------------

/** Fields: supplierId, requestId, accountHolder, bankName, ifsc, accountNumber, accountNumberAgain. */
export async function addBankDetailsAction(_prev: Prev<PaBankAdded>, formData: FormData): Promise<PaActionResult<PaBankAdded>> {
  const staff = await requireStaff();
  const values = bankFormValues(formData);
  const parsed = parseBankForm(formData);
  if (!parsed.ok) return fail('invalid_input', 'shared', { values, field: parsed.fields[0] });
  const { supplierId, requestId, fields } = parsed.value;
  try {
    const result = await bankAdd(asRpcClient(staff.supabase), supplierId, requestId, fields);
    revalidateApproval();
    return { ok: true, data: result, message: result.created ? PA_BANK_TEXT.saved : PA_TASK_TEXT.replay };
  } catch (error) {
    return failFrom(error, 'shared', values);
  }
}

/** Fields: supplierId, revisionNo (the revision shown). */
export async function checkBankDetailsAction(_prev: Prev<PaBankChecked>, formData: FormData): Promise<PaActionResult<PaBankChecked>> {
  const staff = await requireStaff();
  const parsed = parseBankCheckForm(formData);
  if (!parsed.ok) return fail('invalid_input', 'shared');
  const { supplierId, revisionNo } = parsed.value;
  try {
    const result = await bankCheck(asRpcClient(staff.supabase), supplierId, revisionNo);
    revalidateApproval();
    return { ok: true, data: result, message: result.outcome === 'existing' ? PA_TASK_TEXT.replay : PA_BANK_TEXT.checked };
  } catch (error) {
    if (error instanceof PaymentApprovalCommandError && error.code === 'version_changed') revalidateApproval();
    return failFrom(error, 'shared');
  }
}
