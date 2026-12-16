import { z } from 'zod';
import type { RpcClient, RpcError } from '@/modules/fulfilment/commands';
import { isConflictSqlState } from '@/lib/sqlstate';
import type { DealPretourRow, PretourDetail, PretourKind, PretourState, PretourSummary } from './contracts';

/**
 * Pre-tour checks (issues batch 2, PU2, item 21; migrations 20261217000210 and
 * 20261217000220): typed wrappers for the two commands and the two reads.
 * Every call runs under the staff member's OWN session; the database
 * authorizes (the task holder, or the branch Manager once the holder has left)
 * and writes the audit row. Replies are zod-validated (unknown keys
 * stripped); anything unexpected throws PretourCommandError with code null
 * (fail closed). Database messages never reach the browser: errors map by
 * SQLSTATE and exact token, and the hint names the refused field or the
 * reason a check is not ready.
 *
 * This file imports nothing from ./commands (procurement commands import
 * PretourSummarySchema from here for the queue flags).
 */

export const PRETOUR_ERROR_CODES = [
  'not_authorized',
  'service_removed',
  'not_ready',
  'invalid_input',
  'version_changed',
  'duplicate_request',
] as const;
export type PretourErrorCode = (typeof PRETOUR_ERROR_CODES)[number];

/** The SQLSTATE each token arrives with (contract section 3.6). */
const PRETOUR_ERROR_STATES: Readonly<Record<PretourErrorCode, string>> = {
  not_authorized: '42501',
  service_removed: '55000',
  not_ready: '55000',
  invalid_input: '22023',
  version_changed: 'PT409',
  duplicate_request: 'PT409',
};

const SESSION_STATES = new Set(['PGRST301', 'PGRST302', 'PGRST303', '401']);
const INPUT_STATES = new Set(['22023', '22P02', '22001', '22003', '22007', '22008', '23514', '23502']);
const MISSING_FUNCTION_STATES = new Set(['PGRST202', '42883']);
const HINT = /^[A-Za-z_]{1,40}$/;

export class PretourCommandError extends Error {
  override name = 'PretourCommandError';
  constructor(
    readonly command: string,
    readonly code: PretourErrorCode | 'session' | 'missing' | null,
    readonly sqlState: string | null,
    /** The database's hint: the refused field (driverMobile, ...) or why the check is not ready (too_early, ...). */
    readonly hint: string | null = null,
  ) {
    super(`${command} failed${sqlState ? ` (${sqlState})` : ''}${code ? `: ${code}` : ''}`);
  }
}

export function mapPretourError(error: RpcError): PretourErrorCode | 'session' | 'missing' | null {
  const state = error.code ?? '';
  const token = (error.message ?? '').trim();
  if (Object.hasOwn(PRETOUR_ERROR_STATES, token)) {
    const code = token as PretourErrorCode;
    const expected = PRETOUR_ERROR_STATES[code];
    if (expected === state || (expected === 'PT409' && isConflictSqlState(state))) return code;
  }
  if (SESSION_STATES.has(state)) return 'session';
  if (MISSING_FUNCTION_STATES.has(state)) return 'missing';
  if (state === '42501') return 'not_authorized';
  if (INPUT_STATES.has(state)) return 'invalid_input';
  if (isConflictSqlState(state)) return 'version_changed';
  return null;
}

async function invoke(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<unknown> {
  let result: { data: unknown; error: RpcError | null };
  try {
    result = await client.rpc(fn, args);
  } catch {
    throw new PretourCommandError(fn, null, null);
  }
  if (result.error) {
    const hint = typeof result.error.hint === 'string' && HINT.test(result.error.hint) ? result.error.hint : null;
    throw new PretourCommandError(fn, mapPretourError(result.error), result.error.code ?? null, hint);
  }
  return result.data;
}

function parse<T>(fn: string, schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new PretourCommandError(fn, null, null);
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const timestamp = z.string().min(1).refine((v) => !Number.isNaN(Date.parse(v)));
const KIND = z.enum(['hotel_reconfirm', 'driver_details'] as const satisfies readonly PretourKind[]);
const STATE = z.enum(['upcoming', 'due', 'done', 'missed'] as const satisfies readonly PretourState[]);

const summaryShape = {
  kind: KIND,
  startOn: isoDate,
  dueOn: isoDate,
  state: STATE,
  doneAt: timestamp.nullable(),
  doneByName: z.string().nullable(),
  rowVersion: z.number().int().nonnegative(),
};
const detailShape = {
  confirmedWith: z.string().nullable(),
  note: z.string().nullable(),
  driverName: z.string().nullable(),
  driverMobile: z.string().nullable(),
  vehicleNumber: z.string().nullable(),
  savedForOtherDate: z.boolean(),
};

/** One row's pre-tour check in the Purchase list (purchase_task_list 'pretour'): never a driver field. */
export const PretourSummarySchema = z.object({ ...summaryShape, canDo: z.boolean() });
export const PretourDetailSchema = z.object({ ...summaryShape, canDo: z.boolean(), ...detailShape });
export const DealPretourRowSchema = z.object({ ...summaryShape, ...detailShape, taskId: z.uuid(), serviceItemId: z.uuid() });

const SavedSchema = z.object({
  outcome: z.enum(['created', 'updated', 'existing']),
  checkId: z.uuid(),
  rowVersion: z.number().int().positive(),
  state: STATE.nullable(),
});
export type PretourSaved = z.output<typeof SavedSchema>;

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** The check of one task with its details; null when none applies or the caller may not read it. */
export async function purchasePretourGet(client: RpcClient, taskId: string): Promise<PretourDetail | null> {
  const fn = 'purchase_pretour_get';
  return parse(fn, PretourDetailSchema.nullable(), await invoke(client, fn, { p_task_id: taskId }));
}

/** The Deal page's lines: [] unless the caller is the Deal's branch Manager or its Sales person. */
export async function dealPretourChecks(client: RpcClient, dealId: string): Promise<DealPretourRow[]> {
  const fn = 'deal_pretour_checks';
  const data = await invoke(client, fn, { p_deal_id: dealId });
  if (data === null) return [];
  return parse(fn, z.array(DealPretourRowSchema), data);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface PretourReconfirmInput {
  taskId: string;
  expectedRowVersion: number;
  fields: { confirmedWith: string; note: string | null };
  requestId: string;
}

export interface PretourDriverInput {
  taskId: string;
  expectedRowVersion: number;
  fields: { driverName: string; driverMobile: string; vehicleNumber: string; note: string | null };
  requestId: string;
}

/** A note left empty is not sent (the database treats a missing key and JSON null alike). */
function withNote<T extends { note: string | null }>(fields: T): Omit<T, 'note'> & { note?: string } {
  const { note, ...rest } = fields;
  return note ? { ...rest, note } : rest;
}

/** "Mark as reconfirmed" (hotel). */
export async function pretourReconfirm(client: RpcClient, input: PretourReconfirmInput): Promise<PretourSaved> {
  const fn = 'purchase_pretour_reconfirm';
  return parse(
    fn,
    SavedSchema,
    await invoke(client, fn, {
      p_task_id: input.taskId,
      p_expected_row_version: input.expectedRowVersion,
      p_fields: withNote(input.fields),
      p_request_id: input.requestId,
    }),
  );
}

/** "Save driver details" (transfer). */
export async function pretourDriverSave(client: RpcClient, input: PretourDriverInput): Promise<PretourSaved> {
  const fn = 'purchase_pretour_driver_save';
  return parse(
    fn,
    SavedSchema,
    await invoke(client, fn, {
      p_task_id: input.taskId,
      p_expected_row_version: input.expectedRowVersion,
      p_fields: withNote(input.fields),
      p_request_id: input.requestId,
    }),
  );
}

// Compile-time checks: the schemas produce exactly the shared types.
export type _SummaryCheck = z.output<typeof PretourSummarySchema> extends PretourSummary ? true : never;
export type _DetailCheck = z.output<typeof PretourDetailSchema> extends PretourDetail ? true : never;
export type _DealRowCheck = z.output<typeof DealPretourRowSchema> extends DealPretourRow ? true : never;
