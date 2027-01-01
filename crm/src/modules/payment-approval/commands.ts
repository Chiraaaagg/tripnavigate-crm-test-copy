import { z } from 'zod';
import type { RpcClient, RpcError } from '@/modules/fulfilment/commands';
import { isConflictSqlState, stateMatches } from '@/lib/sqlstate';
import {
  PA_ERROR_STATES,
  type PaAskFields,
  type PaBankAdded,
  type PaBankCard,
  type PaBankChecked,
  type PaBankFields,
  type PaBulkPaid,
  type PaBulkRow,
  type PaDecision,
  type PaExport,
  type PaPaid,
  type PaPayFields,
  type PaPaymentVoided,
  type PaProofBegun,
  type PaRequestCreated,
  type PaRequestDecided,
  type PaRequestPaid,
  type PaTaskRequests,
  type PaToPay,
  type PaymentApprovalErrorCode,
  type SupplierPaymentCounts,
} from './contracts';
import { PaDtoError, toBankCard, toCounts, toExportRows, toPaid, toTaskRequests, toToPay } from './dto';

/**
 * Typed wrappers for the supplier payment approval commands and reads
 * (migrations 20261218000300 to 20261218000400, plus the existing commands
 * they reuse). Every call runs under the staff member's OWN session; the
 * database authorizes and writes the audit row. Replies are validated
 * (commands with zod, reads through the dto allowlists); anything unexpected
 * throws PaymentApprovalCommandError with code null (fail closed). Database
 * messages never reach the browser: errors map by SQLSTATE and exact token.
 * The bulk refusal hint "row:<n>[:field]" gives the refused row and field.
 */

const SESSION_STATES = new Set(['PGRST301', 'PGRST302', 'PGRST303', '401']);
const INPUT_STATES = new Set(['22023', '22P02', '22001', '22003', '22007', '22008', '23514', '23502']);

export class PaymentApprovalCommandError extends Error {
  override name = 'PaymentApprovalCommandError';
  constructor(
    readonly command: string,
    readonly code: PaymentApprovalErrorCode | 'session' | null,
    readonly sqlState: string | null,
    /** The refused input (reference, paidOn, proofEvidenceId, ...). */
    readonly field: string | null = null,
    /** Bulk: the refused row's position as sent, from 1. */
    readonly row: number | null = null,
    /** Bulk: the refused request's ref no (the database's detail), when known. */
    readonly refNo: string | null = null,
  ) {
    super(`${command} failed${sqlState ? ` (${sqlState})` : ''}${code ? `: ${code}` : ''}${row ? ` at row ${row}` : ''}`);
  }
}

export function mapPaymentApprovalError(error: RpcError): PaymentApprovalErrorCode | 'session' | null {
  const state = error.code ?? '';
  const token = (error.message ?? '').trim();
  if (Object.hasOwn(PA_ERROR_STATES, token) && stateMatches(PA_ERROR_STATES[token as PaymentApprovalErrorCode], state)) {
    return token as PaymentApprovalErrorCode;
  }
  if (token === 'request_conflict' && (isConflictSqlState(state) || state === '23505')) return 'duplicate_request';
  if (SESSION_STATES.has(state)) return 'session';
  if (state === '42501') return 'not_authorized';
  if (state === 'P0002') return 'not_found';
  if (INPUT_STATES.has(state)) return 'invalid_input';
  return null;
}

const FIELD_HINT = /^[A-Za-z]{1,40}$/;
const ROW_HINT = /^row:([1-9][0-9]{0,2})(?::([A-Za-z]{1,40}))?$/;
const REF_DETAIL = /^SP-\d{4}-\d{6}$/;

/** "reference" -> field; "row:3" -> row 3; "row:3:reference" -> row 3, field reference; anything else ignored. */
export function parseHint(hint: unknown): { field: string | null; row: number | null } {
  if (typeof hint !== 'string') return { field: null, row: null };
  const h = hint.trim();
  const m = ROW_HINT.exec(h);
  if (m) return { row: Number(m[1]), field: m[2] ?? null };
  return { field: FIELD_HINT.test(h) ? h : null, row: null };
}

async function invoke(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<unknown> {
  let result: { data: unknown; error: (RpcError & { details?: string | null }) | null };
  try {
    result = await client.rpc(fn, args);
  } catch {
    throw new PaymentApprovalCommandError(fn, null, null);
  }
  if (result.error) {
    const { field, row } = parseHint(result.error.hint);
    const detail = typeof result.error.details === 'string' ? result.error.details.trim() : '';
    throw new PaymentApprovalCommandError(
      fn,
      mapPaymentApprovalError(result.error),
      result.error.code ?? null,
      field,
      row,
      REF_DETAIL.test(detail) ? detail : null,
    );
  }
  return result.data;
}

function parse<T>(fn: string, schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new PaymentApprovalCommandError(fn, null, null);
  return parsed.data;
}

function map<T>(fn: string, mapper: (raw: unknown) => T, data: unknown): T {
  try {
    return mapper(data);
  } catch (error) {
    if (error instanceof PaDtoError) throw new PaymentApprovalCommandError(fn, null, null);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Schemas of command replies
// ---------------------------------------------------------------------------

const outcome = z.enum(['created', 'existing']);
const refNo = z.string().regex(/^SP-\d{4}-\d{6}$/);
const version = z.number().int().positive();

const CreatedSchema: z.ZodType<PaRequestCreated> = z.object({
  outcome,
  id: z.uuid(),
  refNo,
  route: z.literal('manager'),
  status: z.enum(['pending', 'approved', 'returned', 'cancelled', 'paid']),
});
const DecidedSchema: z.ZodType<PaRequestDecided> = z.object({ outcome, id: z.uuid(), status: z.string(), rowVersion: version });
const PaidSchema: z.ZodType<PaRequestPaid> = z.object({
  outcome,
  id: z.uuid(),
  refNo,
  status: z.literal('paid'),
  rowVersion: version,
  paymentMadeId: z.uuid(),
});
const BulkSchema: z.ZodType<PaBulkPaid> = z.object({
  outcome,
  count: z.number().int().min(1).max(50),
  payments: z.array(z.object({ id: z.uuid(), refNo, rowVersion: version, paymentMadeId: z.uuid() })),
});
const BegunSchema: z.ZodType<PaProofBegun> = z.object({ outcome, evidenceId: z.uuid(), objectPath: z.string().min(1) });
const FinishedSchema = z.object({ evidenceId: z.uuid(), status: z.enum(['stored', 'failed']) });
const VoidedSchema: z.ZodType<PaPaymentVoided> = z.object({ outcome: z.enum(['updated', 'existing']), id: z.uuid(), rowVersion: version });
const BankAddedSchema: z.ZodType<PaBankAdded> = z.object({ revisionId: z.uuid(), revisionNo: version, created: z.boolean() });
const BankCheckedSchema: z.ZodType<PaBankChecked> = z.object({ revisionNo: version, status: z.literal('approved'), outcome });

// ---------------------------------------------------------------------------
// Purchase: ask, send again, cancel
// ---------------------------------------------------------------------------

export async function requestCreate(client: RpcClient, taskId: string, fields: PaAskFields, requestId: string) {
  const fn = 'supplier_payment_request_create';
  return parse(fn, CreatedSchema, await invoke(client, fn, { p_task_id: taskId, p_fields: fields, p_request_id: requestId }));
}

export async function requestResubmit(client: RpcClient, paymentId: string, fields: PaAskFields, requestId: string) {
  const fn = 'supplier_payment_request_resubmit';
  return parse(fn, CreatedSchema, await invoke(client, fn, { p_payment_id: paymentId, p_fields: fields, p_request_id: requestId }));
}

export async function requestCancel(client: RpcClient, paymentId: string, expectedRowVersion: number, requestId: string) {
  const fn = 'supplier_payment_request_cancel';
  return parse(
    fn,
    DecidedSchema,
    await invoke(client, fn, { p_payment_id: paymentId, p_expected_row_version: expectedRowVersion, p_request_id: requestId }),
  );
}

// ---------------------------------------------------------------------------
// Manager: approve or return
// ---------------------------------------------------------------------------

export async function requestDecide(
  client: RpcClient,
  paymentId: string,
  decision: PaDecision,
  reason: string | null,
  expectedRowVersion: number,
  requestId: string,
) {
  const fn = 'supplier_payment_decide';
  return parse(
    fn,
    DecidedSchema,
    await invoke(client, fn, {
      p_payment_id: paymentId,
      p_decision: decision,
      p_reason: reason,
      p_expected_row_version: expectedRowVersion,
      p_request_id: requestId,
    }),
  );
}

// ---------------------------------------------------------------------------
// Accounts: pay one, pay many, proof file, cancel a recorded payment
// ---------------------------------------------------------------------------

export async function requestPay(client: RpcClient, paymentId: string, expectedRowVersion: number, fields: PaPayFields, requestId: string) {
  const fn = 'supplier_payment_request_pay';
  return parse(
    fn,
    PaidSchema,
    await invoke(client, fn, {
      p_payment_id: paymentId,
      p_expected_row_version: expectedRowVersion,
      p_fields: fields,
      p_request_id: requestId,
    }),
  );
}

export async function requestsPayBulk(client: RpcClient, rows: PaBulkRow[], requestId: string) {
  const fn = 'supplier_payment_requests_pay_bulk';
  return parse(fn, BulkSchema, await invoke(client, fn, { p_rows: rows, p_request_id: requestId }));
}

export interface PaProofBeginInput {
  paymentId: string;
  fileName: string;
  mime: string;
  sizeBytes: number;
  sha256: string;
  requestId: string;
}

export async function requestProofBegin(client: RpcClient, input: PaProofBeginInput) {
  const fn = 'supplier_payment_request_proof_begin';
  return parse(
    fn,
    BegunSchema,
    await invoke(client, fn, {
      p_payment_id: input.paymentId,
      p_file_name: input.fileName,
      p_mime: input.mime,
      p_size_bytes: input.sizeBytes,
      p_sha256: input.sha256,
      p_request_id: input.requestId,
    }),
  );
}

/** The existing finish command (uploader only). */
export async function proofFinish(client: RpcClient, evidenceId: string, ok: boolean) {
  const fn = 'supplier_payment_made_proof_finish';
  return parse(fn, FinishedSchema, await invoke(client, fn, { p_evidence_id: evidenceId, p_ok: ok }));
}

/** The existing void command; for a request payment only Accounts may call it, and the request returns to To pay. */
export async function paymentVoid(client: RpcClient, paymentMadeId: string, expectedRowVersion: number, reason: string, requestId: string) {
  const fn = 'supplier_payment_made_void';
  return parse(
    fn,
    VoidedSchema,
    await invoke(client, fn, { p_id: paymentMadeId, p_expected_row_version: expectedRowVersion, p_reason: reason, p_request_id: requestId }),
  );
}

// ---------------------------------------------------------------------------
// Bank details
// ---------------------------------------------------------------------------

export async function bankAdd(client: RpcClient, supplierId: string, requestId: string, fields: PaBankFields) {
  const fn = 'supplier_add_beneficiary';
  return parse(fn, BankAddedSchema, await invoke(client, fn, { p_supplier_id: supplierId, p_request_id: requestId, p_fields: fields }));
}

export async function bankCheck(client: RpcClient, supplierId: string, revisionNo: number) {
  const fn = 'supplier_approve_beneficiary';
  return parse(fn, BankCheckedSchema, await invoke(client, fn, { p_supplier_id: supplierId, p_revision_no: revisionNo }));
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function requestsForTask(client: RpcClient, taskId: string): Promise<PaTaskRequests> {
  const fn = 'supplier_payment_requests_for_task';
  return map(fn, toTaskRequests, await invoke(client, fn, { p_task_id: taskId }));
}

export async function toPay(client: RpcClient): Promise<PaToPay> {
  const fn = 'supplier_payments_to_pay';
  return map(fn, toToPay, await invoke(client, fn, {}));
}

export async function paid(client: RpcClient, days: number): Promise<PaPaid> {
  const fn = 'supplier_payments_paid';
  return map(fn, toPaid, await invoke(client, fn, { p_days: days }));
}

/** Volatile: writes one audit row per company in the answer. */
export async function exportRows(client: RpcClient, requestId: string): Promise<PaExport> {
  const fn = 'supplier_payments_export_rows';
  return map(fn, toExportRows, await invoke(client, fn, { p_request_id: requestId }));
}

export async function counts(client: RpcClient): Promise<SupplierPaymentCounts> {
  const fn = 'supplier_payment_counts';
  return map(fn, toCounts, await invoke(client, fn, {}));
}

export async function bankCard(client: RpcClient, supplierId: string): Promise<PaBankCard | null> {
  const fn = 'supplier_bank_card';
  return map(fn, toBankCard, await invoke(client, fn, { p_supplier_id: supplierId }));
}
