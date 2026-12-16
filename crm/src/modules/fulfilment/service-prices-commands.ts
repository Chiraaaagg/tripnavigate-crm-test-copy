import { z } from 'zod';
import { callRpc, parseReply, type RpcClient } from './commands';
import {
  PRICE_BASES,
  type ServicePricesCard,
  type ServicePricesSaveInput,
  type ServicePricesSaveResult,
} from './service-prices';
import { SERVICE_TYPES } from './contracts';

/**
 * Price per service (issues batch 6, items 09 and 10): typed wrappers of
 *
 *   public.booking_service_prices(p_deal_id)                       (20261221000250)
 *   public.booking_service_prices_save(p_version_id, p_expected_row_version,
 *                                      p_lines, p_discounts, p_request_id) (20261221000220)
 *
 * Contract 6.4, 6.7 and 8.2. Same fail-closed rules as commands.ts: a refusal
 * maps only from its exact token and SQLSTATE (BookingCommandError), and a
 * reply that does not match the allowlist below throws with code null. Every
 * key is listed; unknown keys are dropped, so nothing the database adds later
 * reaches a page. Money stays whole paise as decimal strings.
 */

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const rowVersion = z.number().int().nonnegative();
const itemNo = z.number().int().min(0).max(9999);
/** Non-negative paise: a JSON number or a decimal string, kept as a string. */
const paise = z
  .union([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), z.string().regex(/^(0|[1-9][0-9]{0,18})$/)])
  .transform(String);
/** Signed paise (markup may be below zero when a typed cost exceeds the price). */
const signedPaise = z
  .union([z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER), z.string().regex(/^-?(0|[1-9][0-9]{0,18})$/)])
  .transform(String);
const nullablePaise = paise.nullable();
const nullableSignedPaise = signedPaise.nullable();
const basis = z.enum(PRICE_BASES);
const state = z.enum(['not_used', 'no_services', 'participants_missing', 'missing', 'out_of_date', 'discount_too_high', 'complete']);

const RowSchema = z.object({
  itemId: uuid,
  itemNo,
  serviceType: z.enum(SERVICE_TYPES),
  title: z.string().max(300),
  basis,
  quantity: z.number().int().min(0).max(999),
  costPaise: nullablePaise,
  markupPaise: nullableSignedPaise,
  sellingPaise: nullablePaise,
  lineTotalPaise: nullablePaise,
  suggestedCostPaise: nullablePaise,
  stored: z.boolean(),
  stale: z.boolean(),
});

const DiscountSchema = z.object({
  itemId: uuid,
  itemNo,
  title: z.string().max(300),
  amountPaise: paise,
  itemGrossPaise: nullablePaise,
  tooHigh: z.boolean(),
});

const Model2Schema = z.object({
  versionId: uuid,
  versionNo: z.number().int().positive(),
  rowVersion,
  model: z.literal(2),
  editable: z.boolean(),
  state,
  sellingTotalPaise: nullablePaise,
  rows: z.array(RowSchema).max(400),
  staleRows: z.array(z.object({ itemNo, basis })).max(400),
  discounts: z.array(DiscountSchema).max(100),
  grossTotalPaise: nullablePaise,
  discountTotalPaise: paise,
  belowCostItemNos: z.array(itemNo).max(100),
});

const Model1Schema = z.object({
  versionId: uuid,
  versionNo: z.number().int().positive(),
  model: z.literal(1),
});

/** What the read returns: the full card for model 2, the version and model alone for model 1. */
export type ServicePricesRead = ServicePricesCard | { versionId: string; versionNo: number; model: 1 };

export const ServicePricesReadSchema = z.union([Model2Schema, Model1Schema]);

const SaveResultSchema = z.object({
  rowVersion,
  contentHash: hash,
  state,
  sellingTotalPaise: nullablePaise,
  belowCostItemNos: z.array(itemNo).max(100),
});

/** The card of the Deal's open draft, else its confirmed version; null for anyone without the commercial right. */
export async function bookingServicePrices(client: RpcClient, dealId: string): Promise<ServicePricesRead | null> {
  const fn = 'booking_service_prices';
  const data = await callRpc(client, fn, { p_deal_id: dealId });
  if (data === null) return null;
  return parseReply(fn, ServicePricesReadSchema, data);
}

export interface ServicePricesSaveArgs extends ServicePricesSaveInput {
  versionId: string;
  expectedRowVersion: number;
  requestId: string;
}

/** Saves every expected row and replaces the discount lines (contract 6.4). */
export async function bookingServicePricesSave(client: RpcClient, args: ServicePricesSaveArgs): Promise<ServicePricesSaveResult> {
  const fn = 'booking_service_prices_save';
  const data = await callRpc(client, fn, {
    p_version_id: args.versionId,
    p_expected_row_version: args.expectedRowVersion,
    p_lines: args.lines.map((l) => ({ itemId: l.itemId, basis: l.basis, costPaise: l.costPaise, markupPaise: l.markupPaise })),
    p_discounts: args.discounts.map((d) => ({ itemId: d.itemId, amountPaise: d.amountPaise })),
    p_request_id: args.requestId,
  });
  return parseReply(fn, SaveResultSchema, data);
}

/** True when the read is the model 2 card (model 1 carries no card). */
export function isServicePricesCard(read: ServicePricesRead | null): read is ServicePricesCard {
  return read !== null && read.model === 2;
}
