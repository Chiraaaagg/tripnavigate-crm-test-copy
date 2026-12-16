import { z } from 'zod';
import type { RpcClient, RpcError } from '@/modules/fulfilment/commands';
import { isConflictSqlState, stateMatches } from '@/lib/sqlstate';
import { PAYMENTS_MADE_ERROR_STATES, type PaymentMadeMode, type PaymentsMadeErrorCode } from './contracts';

/**
 * Typed wrappers for the payments made commands and reads (migrations
 * 20261214000310 and 20261214000320). Every call runs under the staff
 * member's OWN session; the database authorizes and audits. Replies are
 * zod-validated (unknown keys stripped); anything unexpected throws
 * PaymentsMadeCommandError with code null (fail closed). Database messages
 * never reach the browser: errors map by SQLSTATE + exact token.
 */

const SESSION_STATES = new Set(['PGRST301', 'PGRST302', 'PGRST303', '401']);
const INPUT_STATES = new Set(['22023', '22P02', '22001', '22003', '22007', '22008', '23514', '23502']);

export class PaymentsMadeCommandError extends Error {
  override name = 'PaymentsMadeCommandError';
  constructor(
    readonly command: string,
    readonly code: PaymentsMadeErrorCode | 'session' | null,
    readonly sqlState: string | null,
    /** The database's hint: the refused input (amountPaise, paidOn, proofEvidenceId, ...). */
    readonly field: string | null = null,
  ) {
    super(`${command} failed${sqlState ? ` (${sqlState})` : ''}${code ? `: ${code}` : ''}`);
  }
}

export function mapPaymentsMadeError(error: RpcError): PaymentsMadeErrorCode | 'session' | null {
  const state = error.code ?? '';
  const token = (error.message ?? '').trim();
  if (Object.hasOwn(PAYMENTS_MADE_ERROR_STATES, token) && stateMatches(PAYMENTS_MADE_ERROR_STATES[token as PaymentsMadeErrorCode], state)) {
    return token as PaymentsMadeErrorCode;
  }
  if (token === 'request_conflict' && isConflictSqlState(state)) return 'duplicate_request';
  if (SESSION_STATES.has(state)) return 'session';
  if (state === '42501') return 'not_authorized';
  if (state === 'P0002') return 'not_found';
  if (INPUT_STATES.has(state)) return 'invalid_input';
  return null;
}

const HINT = /^[A-Za-z]{1,40}$/;

async function invoke(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<unknown> {
  let result: { data: unknown; error: RpcError | null };
  try {
    result = await client.rpc(fn, args);
  } catch {
    throw new PaymentsMadeCommandError(fn, null, null);
  }
  if (result.error) {
    const hint = typeof result.error.hint === 'string' && HINT.test(result.error.hint) ? result.error.hint : null;
    throw new PaymentsMadeCommandError(fn, mapPaymentsMadeError(result.error), result.error.code ?? null, hint);
  }
  return result.data;
}

function parse<T>(fn: string, schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new PaymentsMadeCommandError(fn, null, null);
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const paise = z.string().regex(/^(0|[1-9][0-9]{0,17})$/);
const signedPaise = z.string().regex(/^(0|-?[1-9][0-9]{0,17})$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const timestamp = z.string().min(1).refine((v) => !Number.isNaN(Date.parse(v)));
const outcome = z.enum(['created', 'existing']);
/** A cancel changes an existing entry, so it answers 'updated' (review 1 finding R1-13, migration 0310). */
const voidOutcome = z.enum(['updated', 'existing']);
const MODE = z.enum(['bank_transfer', 'upi', 'cheque', 'cash', 'card']);
const DEPARTMENT = z.enum(['purchase', 'flight', 'visa']);

const RowBase = z.object({
  id: z.uuid(),
  rowVersion: z.number().int().positive(),
  taskId: z.uuid(),
  amountPaise: paise,
  paymentMode: MODE,
  paidOn: isoDate,
  payee: z.string(),
  supplierId: z.uuid().nullable(),
  reference: z.string().nullable(),
  proofEvidenceId: z.uuid().nullable(),
  flightBatchId: z.uuid().nullable(),
  recordedBy: z.string().nullable(),
  recordedAt: timestamp,
  voided: z.boolean(),
  voidReason: z.string().nullable(),
});

/**
 * PA (contract batch 3, 6.6): supplier_payments_made_for_task gains per payment paymentRequestId and
 * requestRefNo, and approvalOn at the top. The allowlist keeps exactly these keys; a reply from before the
 * PA migrations (keys absent) reads as no request and approval Off.
 */
export const ForTaskSchema = z.object({
  agreedPaise: paise.nullable(),
  paidPaise: paise,
  remainingPaise: signedPaise.nullable(),
  canRecord: z.boolean(),
  switchOn: z.boolean(),
  taskClosed: z.boolean(),
  approvalOn: z
    .boolean()
    .optional()
    .transform((v) => v ?? false),
  payments: z.array(
    RowBase.extend({
      canVoid: z.boolean(),
      paymentRequestId: z
        .uuid()
        .nullable()
        .optional()
        .transform((v) => v ?? null),
      requestRefNo: z
        .string()
        .nullable()
        .optional()
        .transform((v) => v ?? null),
    }),
  ),
});
export type ForTaskRecord = z.output<typeof ForTaskSchema>;

export const ForSupplierSchema = z.array(
  z.object({
    id: z.uuid(),
    taskId: z.uuid(),
    dealId: z.uuid(),
    dealReference: z.string(),
    department: DEPARTMENT,
    amountPaise: paise,
    paymentMode: MODE,
    paidOn: isoDate,
  }),
);
export type ForSupplierRecord = z.output<typeof ForSupplierSchema>;

export const ForDealSchema = z.object({
  paidPaise: paise,
  payments: z.array(RowBase.extend({ department: DEPARTMENT })),
});
export type ForDealRecord = z.output<typeof ForDealSchema>;

const SavedSchema = z.object({ outcome, id: z.uuid(), rowVersion: z.number().int().positive() });
const VoidedSchema = z.object({ outcome: voidOutcome, id: z.uuid(), rowVersion: z.number().int().positive() });
const BegunSchema = z.object({ outcome, evidenceId: z.uuid(), objectPath: z.string().min(1) });
const FinishedSchema = z.object({ evidenceId: z.uuid(), status: z.enum(['stored', 'failed']) });
const DownloadSchema = z.object({ objectPath: z.string().min(1), fileName: z.string().min(1), mime: z.string().min(1) });

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/** p_fields of supplier_payment_made_record (camelCase; exactly one of supplierId and payeeName). */
export interface PaymentMadeFields {
  supplierId?: string;
  payeeName?: string;
  amountPaise: string;
  paidOn: string;
  paymentMode: PaymentMadeMode;
  reference?: string;
  proofEvidenceId?: string;
  flightBatchId?: string;
}

export async function paymentMadeRecord(client: RpcClient, taskId: string, fields: PaymentMadeFields, requestId: string) {
  const fn = 'supplier_payment_made_record';
  return parse(fn, SavedSchema, await invoke(client, fn, { p_task_id: taskId, p_fields: fields, p_request_id: requestId }));
}

export async function paymentMadeVoid(client: RpcClient, id: string, expectedRowVersion: number, reason: string, requestId: string) {
  const fn = 'supplier_payment_made_void';
  return parse(
    fn,
    VoidedSchema,
    await invoke(client, fn, { p_id: id, p_expected_row_version: expectedRowVersion, p_reason: reason, p_request_id: requestId }),
  );
}

export interface ProofBeginInput {
  taskId: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  requestId: string;
}

export async function proofBegin(client: RpcClient, input: ProofBeginInput) {
  const fn = 'supplier_payment_made_proof_begin';
  return parse(
    fn,
    BegunSchema,
    await invoke(client, fn, {
      p_task_id: input.taskId,
      p_file_name: input.fileName,
      p_mime: input.mime,
      p_size_bytes: input.sizeBytes,
      p_sha256: input.sha256,
      p_request_id: input.requestId,
    }),
  );
}

export async function proofFinish(client: RpcClient, evidenceId: string, ok: boolean) {
  const fn = 'supplier_payment_made_proof_finish';
  return parse(fn, FinishedSchema, await invoke(client, fn, { p_evidence_id: evidenceId, p_ok: ok }));
}

export async function proofAuthorizeDownload(client: RpcClient, evidenceId: string) {
  const fn = 'supplier_payment_made_proof_authorize_download';
  return parse(fn, DownloadSchema, await invoke(client, fn, { p_evidence_id: evidenceId }));
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function paymentsMadeForTask(client: RpcClient, taskId: string) {
  const fn = 'supplier_payments_made_for_task';
  return parse(fn, ForTaskSchema, await invoke(client, fn, { p_task_id: taskId }));
}

export async function paymentsMadeForSupplier(client: RpcClient, supplierId: string) {
  const fn = 'supplier_payments_made_for_supplier';
  return parse(fn, ForSupplierSchema, await invoke(client, fn, { p_supplier_id: supplierId }));
}

export async function paymentsMadeForDeal(client: RpcClient, dealId: string) {
  const fn = 'supplier_payments_made_for_deal';
  return parse(fn, ForDealSchema, await invoke(client, fn, { p_deal_id: dealId }));
}
