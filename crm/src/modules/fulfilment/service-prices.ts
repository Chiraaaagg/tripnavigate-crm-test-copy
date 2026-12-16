/*
 * Price per service (issues batch 6, items 09 and 10): frozen shapes shared by
 * the database read and command (implementer A), the loader and actions (A)
 * and the screens (C).
 *
 * Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
 * contract-batch6-billing.md section 8.1 (frozen 16 December 2026; owner
 * answers Q1 cost optional, Q2 separate discount line). Database:
 * crm/supabase/migrations/20261221000200..0250 (public.booking_service_prices,
 * public.booking_service_prices_save).
 *
 * Types and constants only; no zod and no server imports, so client
 * components may import it. Money is whole paise as decimal strings; nothing
 * here is a float. Purchase, Flight and the Visa desk never receive any of
 * these shapes (the database read returns null for them).
 * Changing a shape here needs the lead.
 */

import type { ServiceType } from './contracts';

/** booking_versions.pricing_model: 1 = package price lines or a typed total; 2 = price per service. */
export type PricingModel = 1 | 2;

/** Row basis: hotels and cars are one row for the whole service; the others one row per traveller type. */
export type PriceBasis = 'service' | 'adult' | 'child' | 'infant';
export const PRICE_BASES = ['service', 'adult', 'child', 'infant'] as const;

/** authz.sp_state: first match in this order of checks (contract 6.3). */
export type ServicePriceState = 'not_used' | 'no_services' | 'participants_missing' | 'missing' | 'out_of_date' | 'discount_too_high' | 'complete';

/** One discount line: names one service and lowers that service's bill (owner Q2). */
export interface ServiceDiscount { itemId: string; itemNo: number; title: string; amountPaise: string; itemGrossPaise: string | null; tooHigh: boolean }

export interface ServicePriceRow {
  itemId: string; itemNo: number; serviceType: ServiceType; title: string;
  basis: PriceBasis; quantity: number;
  /** cost and markup null with a selling price = no cost typed (owner Q1). */
  costPaise: string | null; markupPaise: string | null; sellingPaise: string | null; lineTotalPaise: string | null;
  suggestedCostPaise: string | null; stored: boolean; stale: boolean;
}

/** public.booking_service_prices for a model 2 version (model 1 returns only versionId, versionNo and model). */
export interface ServicePricesCard {
  versionId: string; versionNo: number; rowVersion: number; model: PricingModel;
  editable: boolean; state: ServicePriceState; sellingTotalPaise: string | null;
  rows: ServicePriceRow[]; staleRows: Array<{ itemNo: number; basis: PriceBasis }>; belowCostItemNos: number[];
  discounts: ServiceDiscount[]; grossTotalPaise: string | null; discountTotalPaise: string;
}

/** public.booking_service_prices_save input: every expected row each time; discounts replace all (may be empty). */
export interface ServicePricesSaveInput {
  lines: Array<{ itemId: string; basis: PriceBasis; costPaise: string | null; markupPaise: string | null }>;
  discounts: Array<{ itemId: string; amountPaise: string }>;
}

export interface ServicePricesSaveResult { rowVersion: number; contentHash: string; state: ServicePriceState; sellingTotalPaise: string | null; belowCostItemNos: number[] }
