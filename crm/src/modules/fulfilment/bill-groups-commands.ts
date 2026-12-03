import { z } from 'zod';
import { mapBookingError, type RpcClient, safeHintKeys } from './commands';
import {
  BILL_GROUP_KINDS,
  BILL_ITEM_TYPES,
  BILL_PRICE_STATES,
  BILL_SVC_CODES,
  BILL_VERSION_STATUSES,
  type BillCardGroup,
  type BillCardItem,
  type BillErrorCode,
  type BillPriceSaveResult,
  type BillPricesCard,
} from './bill-groups';

/**
 * Billing S1 (slice A): typed wrappers for the Book now price box.
 *
 *   public.bill_prices_card(p_deal_id)                       (20261215000230)
 *   public.bill_group_price_save(p_version_id, p_expected_row_version,
 *                                p_group_ref, p_selling_paise)  (20261215000220)
 *   public.bill_flights_separate_save(p_version_id, p_expected_row_version,
 *                                     p_separate)            (20261215000220)
 *
 * Same fail-closed rules as commands.ts: a refusal maps only from its exact
 * token and SQLSTATE; anything else is "unknown" (the command may have
 * committed). The database message is never kept. feature_off is mapped here
 * because the shared BookingErrorCode list (lead-owned) does not carry it.
 */

const paise = z.string().regex(/^-?\d{1,20}$/);

const BillCardItemSchema = z.object({
  itemId: z.uuid(),
  itemNo: z.number().int().min(1).max(99),
  serviceType: z.enum(BILL_ITEM_TYPES),
  title: z.string().max(2000).nullable(),
  route: z.string().max(2000).nullable(),
  place: z.string().max(500).nullable(),
  travellers: z.number().int().min(0).max(10_000).nullable(),
  nights: z.number().int().min(-100_000).max(100_000).nullable(),
}) satisfies z.ZodType<BillCardItem, unknown>;

const BillCardGroupSchema = z.object({
  ref: z.string().regex(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|new:(PKG|FLT|HTL|VIS|PPT|TRF|ACT)(:[0-9a-f-]{36})?)$/),
  id: z.uuid().nullable(),
  groupNo: z.number().int().min(1).max(999).nullable(),
  kind: z.enum(BILL_GROUP_KINDS),
  svcCode: z.enum(BILL_SVC_CODES),
  typed: z.boolean(),
  sellingPaise: paise.nullable(),
  ownPrice: z.boolean(),
  totalPaise: paise.nullable(),
  items: z.array(BillCardItemSchema).max(20),
}) satisfies z.ZodType<BillCardGroup, unknown>;

export const BillPricesCardSchema = z.object({
  versionId: z.uuid(),
  versionNo: z.number().int().min(1),
  versionStatus: z.enum(BILL_VERSION_STATUSES),
  rowVersion: z.number().int().nonnegative(),
  switchOn: z.boolean(),
  flightOnly: z.boolean(),
  show: z.boolean(),
  showFlightChoice: z.boolean(),
  canEdit: z.boolean(),
  hasPackage: z.boolean(),
  flightsSeparate: z.boolean(),
  flightItemCount: z.number().int().nonnegative(),
  sellingTotalPaise: paise.nullable(),
  typedSumPaise: paise,
  packagePaise: paise.nullable(),
  leftToSplitPaise: paise.nullable(),
  state: z.enum(BILL_PRICE_STATES),
  groups: z.array(BillCardGroupSchema).max(40),
}) satisfies z.ZodType<BillPricesCard, unknown>;

const BillPriceSaveSchema = z.object({
  rowVersion: z.number().int().nonnegative(),
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  card: BillPricesCardSchema.nullable(),
}) satisfies z.ZodType<BillPriceSaveResult, unknown>;

/** Tokens this module maps itself, with their SQLSTATE. */
const BILL_ONLY_STATES: Readonly<Record<string, string>> = { feature_off: '55000' };

/** The refusals the price box shows; everything else from mapBookingError is "unknown". */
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
    const token = (result.error.message ?? '').trim();
    if (Object.hasOwn(BILL_ONLY_STATES, token) && BILL_ONLY_STATES[token] === state) {
      throw new BillCommandError(fn, token as BillErrorCode, state);
    }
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

/** The price box card of the Deal's draft, else its confirmed booking; null when there is none. */
export async function billPricesCard(client: RpcClient, dealId: string): Promise<BillPricesCard | null> {
  const fn = 'bill_prices_card';
  const data = await billRpc(client, fn, { p_deal_id: dealId });
  return parse(fn, BillPricesCardSchema.nullable(), data);
}

/** Types (or clears, with null) the selling price of one separately billed group. Paise as a decimal string. */
export async function billGroupPriceSave(
  client: RpcClient,
  input: { versionId: string; expectedRowVersion: number; groupRef: string; sellingPaise: string | null },
): Promise<BillPriceSaveResult> {
  const fn = 'bill_group_price_save';
  // bigint parameter: PostgREST accepts numeric strings and keeps precision.
  const data = await billRpc(client, fn, {
    p_version_id: input.versionId,
    p_expected_row_version: input.expectedRowVersion,
    p_group_ref: input.groupRef,
    p_selling_paise: input.sellingPaise,
  });
  return parse(fn, BillPriceSaveSchema, data);
}

/** The Deal's flights are one ticket booking (false) or one per flight row (true). */
export async function billFlightsSeparateSave(
  client: RpcClient,
  input: { versionId: string; expectedRowVersion: number; separate: boolean },
): Promise<BillPriceSaveResult> {
  const fn = 'bill_flights_separate_save';
  const data = await billRpc(client, fn, {
    p_version_id: input.versionId,
    p_expected_row_version: input.expectedRowVersion,
    p_separate: input.separate,
  });
  return parse(fn, BillPriceSaveSchema, data);
}
