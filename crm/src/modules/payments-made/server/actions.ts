'use server';

import { revalidatePath } from 'next/cache';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { checkEvidenceFile } from '@/modules/fulfilment/evidence';
import { requireStaff } from '@/modules/identity/server/session';
import { PaymentsMadeCommandError, paymentMadeRecord, paymentMadeVoid, proofBegin, proofFinish } from '../commands';
import {
  PAYMENTS_MADE_BUCKET,
  PAYMENTS_MADE_DONE_TEXT,
  PAYMENTS_MADE_ERROR_TEXT,
  PAYMENTS_MADE_MAX_BYTES,
  PAYMENTS_MADE_UNKNOWN_OUTCOME_TEXT,
  type PaymentMadeSaved,
  type PaymentsMadeActionResult,
  type PaymentsMadeFailureCode,
  PM_FIELD,
} from '../contracts';
import { parseRecordForm, parseVoidForm, recordFormValues } from '../forms';

/**
 * Payments made (declutter DC3). Every action: requireStaff(); parse the form
 * (never the actor, company, Deal or department); run the database command
 * under the staff member's OWN session, which authorizes (only the task
 * holder records; the holder or the branch Manager cancels), refuses while
 * the switch payments_tracking is Off, and writes the audit row. The
 * privileged client is used only for Storage, after
 * supplier_payment_made_proof_begin authorized the actor and generated the
 * path. Database messages never reach the browser; nothing here logs
 * amounts, references, reasons or file contents.
 */

type Prev<T> = PaymentsMadeActionResult<T> | null;
type Failure = Extract<PaymentsMadeActionResult<never>, { ok: false }>;

function fail(code: PaymentsMadeFailureCode, values?: Record<string, string>, field?: string): Failure {
  return {
    ok: false,
    code,
    message: PAYMENTS_MADE_ERROR_TEXT[code],
    ...(values ? { values } : {}),
    ...(field ? { field } : {}),
  };
}

/** Unexpected failures are rethrown without detail: the command may have committed. */
function failFrom(error: unknown, values?: Record<string, string>): Failure {
  if (error instanceof PaymentsMadeCommandError && error.code) return fail(error.code, values, error.field ?? undefined);
  throw new Error(PAYMENTS_MADE_UNKNOWN_OUTCOME_TEXT);
}

/** The desk pages that show the Payments made card, the supplier pages and the Deal page. */
function revalidatePaymentsMade(taskId?: string | null): void {
  if (taskId) {
    revalidatePath(`/app/purchase/${taskId}`);
    revalidatePath(`/app/flight/${taskId}`);
    revalidatePath(`/app/visa/${taskId}`);
  } else {
    revalidatePath('/app/purchase/[taskId]', 'page');
    revalidatePath('/app/flight/[taskId]', 'page');
    revalidatePath('/app/visa/[taskId]', 'page');
  }
  revalidatePath('/app/flight/deals/[dealId]', 'page');
  revalidatePath('/app/purchase/suppliers/[supplierId]', 'page');
  revalidatePath('/app/deals/[id]', 'page');
}

function savedMessage(result: PaymentMadeSaved, created: string): string {
  return result.outcome === 'existing' ? PAYMENTS_MADE_DONE_TEXT.existing : created;
}

// ---------------------------------------------------------------------------
// Proof file
// ---------------------------------------------------------------------------

/** Fields: taskId, requestId, file. Returns the evidence id to send with the payment. */
export async function uploadPaymentMadeProofAction(
  _prev: Prev<{ evidenceId: string }>,
  formData: FormData,
): Promise<PaymentsMadeActionResult<{ evidenceId: string }>> {
  const staff = await requireStaff();
  const taskId = formData.get(PM_FIELD.taskId);
  const requestId = formData.get(PM_FIELD.requestId);
  const file = formData.get(PM_FIELD.file);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (typeof taskId !== 'string' || !uuid.test(taskId) || typeof requestId !== 'string' || !uuid.test(requestId)) {
    return fail('invalid_input');
  }
  if (!(file instanceof Blob) || file.size === 0 || file.size > PAYMENTS_MADE_MAX_BYTES) return fail('evidence_rejected');

  const bytes = new Uint8Array(await file.arrayBuffer());
  const check = checkEvidenceFile({
    bytes,
    declaredMime: file.type,
    fileName: 'name' in file && typeof file.name === 'string' ? file.name : '',
  });
  if (!check.ok) return fail('evidence_rejected');

  const rpc = asRpcClient(staff.supabase);
  let begun;
  try {
    begun = await proofBegin(rpc, {
      taskId,
      fileName: check.fileName,
      mime: check.mime,
      sizeBytes: check.sizeBytes,
      sha256: check.sha256,
      requestId,
    });
  } catch (error) {
    return failFrom(error);
  }

  // The database authorized the actor and generated the path: only now the privileged client.
  let uploaded = false;
  try {
    const upload = await createSupabaseAdminClient()
      .storage.from(PAYMENTS_MADE_BUCKET)
      .upload(begun.objectPath, bytes, { contentType: check.mime, upsert: false });
    uploaded = !upload.error;
  } catch {
    uploaded = false;
  }

  // An exact retry (outcome 'existing') may find the object already stored: finish(true) checks Storage itself.
  if (!uploaded && begun.outcome === 'created') {
    await proofFinish(rpc, begun.evidenceId, false).catch(() => undefined);
    return fail('upload_failed');
  }

  let status: 'stored' | 'failed' | null;
  try {
    status = (await proofFinish(rpc, begun.evidenceId, true)).status;
  } catch {
    status = null;
  }
  if (status === 'stored') return { ok: true, data: { evidenceId: begun.evidenceId }, message: PAYMENTS_MADE_DONE_TEXT.fileUploaded };
  if (status === 'failed') return fail('upload_failed');
  return { ok: false, code: 'upload_failed', message: PAYMENTS_MADE_UNKNOWN_OUTCOME_TEXT };
}

// ---------------------------------------------------------------------------
// Record and cancel
// ---------------------------------------------------------------------------

/**
 * Fields: taskId, requestId, supplierId or payeeName, amountRupees, paidOn,
 * paymentMode, reference, proofEvidenceId (uploaded first), flightBatchId (Flight only).
 */
export async function recordPaymentMadeAction(_prev: Prev<PaymentMadeSaved>, formData: FormData): Promise<PaymentsMadeActionResult<PaymentMadeSaved>> {
  const staff = await requireStaff();
  const values = recordFormValues(formData);
  const parsed = parseRecordForm(formData);
  if (!parsed.ok) return fail(parsed.code, values, parsed.fields[0]);
  const { taskId, requestId, fields } = parsed.value;
  try {
    const result = await paymentMadeRecord(asRpcClient(staff.supabase), taskId, fields, requestId);
    revalidatePaymentsMade(taskId);
    return { ok: true, data: result, message: savedMessage(result, PAYMENTS_MADE_DONE_TEXT.recorded) };
  } catch (error) {
    return failFrom(error, values);
  }
}

/** Fields: paymentId, rowVersion, reason (10 to 300), requestId, taskId (optional, for the page). */
export async function voidPaymentMadeAction(_prev: Prev<PaymentMadeSaved>, formData: FormData): Promise<PaymentsMadeActionResult<PaymentMadeSaved>> {
  const staff = await requireStaff();
  const values = { [PM_FIELD.reason]: (formData.get(PM_FIELD.reason)?.toString() ?? '').slice(0, 400) };
  const parsed = parseVoidForm(formData);
  if (!parsed.ok) return fail('invalid_input', values, parsed.fields[0]);
  const { paymentId, rowVersion, reason, requestId, taskId } = parsed.value;
  try {
    const result = await paymentMadeVoid(asRpcClient(staff.supabase), paymentId, rowVersion, reason, requestId);
    revalidatePaymentsMade(taskId);
    return { ok: true, data: result, message: savedMessage(result, PAYMENTS_MADE_DONE_TEXT.voided) };
  } catch (error) {
    if (error instanceof PaymentsMadeCommandError && (error.code === 'version_changed' || error.code === 'already_voided')) {
      revalidatePaymentsMade(taskId);
    }
    return failFrom(error, values);
  }
}
