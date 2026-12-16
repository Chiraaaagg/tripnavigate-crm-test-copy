import { z } from 'zod';
import { mapBookingError, type RpcClient, safeHintKeys } from './commands';
import { type BillErrorCode, type BillFlightsChoice, type BillFlightsSaveResult } from './bill-groups';

/**
 * Bills per service (issues batch 6): typed wrappers for the Book now flights
 * tick, ported from the billing branch and reduced (no price box, contract D8).
 *
 *   public.bill_flights_choice(p_deal_id)                    (20261221000520)
 *   public.bill_flights_separate_save(p_version_id, p_expected_row_version,
 *                                     p_separate)            (20261221000520)
 *
 * Same fail-closed rules as commands.ts: a refusal maps only from its exact
 * token and SQLSTATE; anything else is "unknown" (the command may have
 * committed). The database message is never kept.
 */

export const BillFlightsChoiceSchema = z
  .object({
    versionId: z.uuid(),
    rowVersion: z.number().int().nonnegative(),
    model: z.union([z.literal(1), z.literal(2)]),
    flightCount: z.number().int().nonnegative(),
    flightsSeparate: z.boolean(),
    editable: z.boolean(),
  })
  .strict() satisfies z.ZodType<BillFlightsChoice, unknown>;

const BillFlightsSaveSchema = z
  .object({
    rowVersion: z.number().int().nonnegative(),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict() satisfies z.ZodType<BillFlightsSaveResult, unknown>;

/** The refusals the tick shows; everything else from mapBookingError is "unknown". */
const BILL_MAPPED = new Set<string>([
  'already_confirmed',
  'deal_not_active',
  'deal_removed',
  'invalid_input',
  'not_authorized',
  'service_items_disabled',
  'session',
  'version_changed',
]);

/** PostgREST "function not in the schema cache" or Postgres "undefined function". */
const FUNCTION_MISSING = new Set(['PGRST202', '42883']);

export class BillCommandError extends Error {
  override name = 'BillCommandError';
  constructor(
    readonly command: string,
    /** The mapped refusal, or null for anything unexpected (the command may have committed). */
    readonly code: BillErrorCode | null,
    readonly sqlState: string | null,
    /** Refused input keys from the database hint (invalid_input only); never shown as text. */
    readonly hintKeys: string[] = [],
  ) {
    // Never include the database message: it could echo arguments.
    super(`${command} failed${sqlState ? ` (${sqlState})` : ''}${code ? `: ${code}` : ''}`);
  }
}

export function isBillFunctionMissing(error: unknown): boolean {
  return error instanceof BillCommandError && error.sqlState !== null && FUNCTION_MISSING.has(error.sqlState);
}

async function billRpc(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<unknown> {
  let result: { data: unknown; error: { code?: string; message?: string; hint?: string | null } | null };
  try {
    result = await client.rpc(fn, args);
  } catch {
    throw new BillCommandError(fn, null, null);
  }
  if (result.error) {
    const state = result.error.code ?? '';
    const mapped = mapBookingError(result.error);
    const code = mapped !== null && BILL_MAPPED.has(mapped) ? (mapped as BillErrorCode) : null;
    throw new BillCommandError(fn, code, state || null, code === 'invalid_input' ? safeHintKeys(result.error.hint) : []);
  }
  return result.data;
}

function parse<T>(fn: string, schema: z.ZodType<T, unknown>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new BillCommandError(fn, null, null);
  return parsed.data;
}

/** The flights tick of the Deal's draft, else its confirmed booking; null when there is none or the caller may not read it. */
export async function billFlightsChoice(client: RpcClient, dealId: string): Promise<BillFlightsChoice | null> {
  const fn = 'bill_flights_choice';
  const data = await billRpc(client, fn, { p_deal_id: dealId });
  return parse(fn, BillFlightsChoiceSchema.nullable(), data);
}

/** The Deal's flights are one ticket booking (false) or one per flight row (true). */
export async function billFlightsSeparateSave(
  client: RpcClient,
  input: { versionId: string; expectedRowVersion: number; separate: boolean },
): Promise<BillFlightsSaveResult> {
  const fn = 'bill_flights_separate_save';
  const data = await billRpc(client, fn, {
    p_version_id: input.versionId,
    p_expected_row_version: input.expectedRowVersion,
    p_separate: input.separate,
  });
  return parse(fn, BillFlightsSaveSchema, data);
}
