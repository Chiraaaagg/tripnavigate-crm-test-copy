/**
 * Bills per service (issues batch 6, contract sections 7 and 10.1): the bill
 * group words shared by the Book now flights tick and the bill screens.
 *
 * Ported from the billing branch (claude/billing, bc7c8445) and reduced to
 * grouping and the flights tick: the branch's "Services billed separately"
 * price box (typed selling price per bill group, BillPricesCard,
 * bill_group_price_save, prices_do_not_add_up) is gone (contract D8). Bill
 * totals now come from the per-service selling lines of the "Price per
 * service" card (service-prices.ts, implementer A), less the discounts.
 *
 * Pure: types, field names, refusal texts. No zod, no server imports, no
 * React, so the client card and the server action share it (strict CSP). The
 * reply schemas live in bill-groups-commands.ts.
 *
 * Database: public.bill_flights_choice and public.bill_flights_separate_save
 * (20261221000520). Purchase, Flight and the Visa desk never read either (the
 * database returns null or refuses).
 */

export const BILL_GROUP_KINDS = ['package', 'flight', 'hotel', 'visa', 'passport', 'transfer', 'activity'] as const;
export type BillGroupKind = (typeof BILL_GROUP_KINDS)[number];

/**
 * Service codes of the bill number (<prefix>-<SVC>-INV-<n>): one per group kind.
 * Must stay equal to BILL_SERVICE_CODES of customer-documents/contracts.ts.
 */
export const BILL_SVC_CODES = ['PKG', 'FLT', 'HTL', 'VIS', 'PPT', 'TRF', 'ACT'] as const;
export type BillSvcCode = (typeof BILL_SVC_CODES)[number];

/** The service code of each group kind. */
export const BILL_SVC_CODE_OF: Readonly<Record<BillGroupKind, BillSvcCode>> = {
  package: 'PKG',
  flight: 'FLT',
  hotel: 'HTL',
  visa: 'VIS',
  passport: 'PPT',
  transfer: 'TRF',
  activity: 'ACT',
};

/**
 * The flights tick of the Deal's draft (else its confirmed version):
 * public.bill_flights_choice. No money.
 */
export interface BillFlightsChoice {
  versionId: string;
  rowVersion: number;
  /** 1 = one package price, 2 = price per service. The tick is shown only on model 2. */
  model: 1 | 2;
  flightCount: number;
  /** True: each flight is a separate ticket booking (one bill per flight). */
  flightsSeparate: boolean;
  /** A model 2 draft with two or more flights that the caller may change. */
  editable: boolean;
}

/** What the tick's save command returns. */
export interface BillFlightsSaveResult {
  rowVersion: number;
  contentHash: string;
}

/** Show the tick under the flights: a model 2 version with two or more flights. */
export function showFlightsTick(choice: BillFlightsChoice | null | undefined): boolean {
  return !!choice && choice.model === 2 && choice.flightCount >= 2;
}

/** Form field names of the tick (the version fields equal FIELD.dealId, FIELD.versionId and FIELD.rowVersion of forms.ts). */
export const BILL_FIELD = {
  dealId: 'dealId',
  versionId: 'versionId',
  rowVersion: 'rowVersion',
  flightsSeparate: 'billFlightsSeparate',
} as const;

/** Database hint keys to form fields. */
export const BILL_HINTS: Readonly<Record<string, string>> = {
  flightsSeparate: BILL_FIELD.flightsSeparate,
  version: BILL_FIELD.versionId,
};

export const BILL_ERROR_CODES = [
  'already_confirmed',
  'deal_not_active',
  'deal_removed',
  'invalid_input',
  'not_authorized',
  'service_items_disabled',
  'session',
  'version_changed',
] as const;
export type BillErrorCode = (typeof BILL_ERROR_CODES)[number];

/** Refusal texts, in the words of the Book now refusals. */
export const BILL_ERROR_TEXT: Readonly<Record<BillErrorCode, string>> = {
  already_confirmed: 'This booking is already confirmed. After Accounts approve it, this changes only through a change request.',
  deal_not_active: 'This deal is marked lost or rejected in Bitrix. Bookings can only be started on active deals.',
  deal_removed: 'This deal was removed from the CRM by the Bitrix sync. New work is paused; recorded money and history stay.',
  invalid_input: 'Separate ticket bookings need two or more flights and a booking priced service by service. Nothing was saved.',
  not_authorized: 'You can’t change this on this deal. The deal owner or a Sales Manager for this branch can.',
  service_items_disabled: 'Service items are switched off for this CRM. An admin can switch them on. Your draft is saved.',
  session: 'You were signed out. Sign in again; what you chose is still on this page.',
  version_changed: 'Someone changed these booking details after you opened them. Review the latest details and try again.',
};

export const BILL_UNKNOWN_OUTCOME_TEXT = 'We couldn’t confirm the save. Reload the page to see what was kept.';

export type BillActionResult<T> =
  | { ok: true; data: T; message: string }
  | { ok: false; code: BillErrorCode; message: string; fields?: string[] };

/** Exact wording (contract 10.1). */
export const BILL_FLIGHTS_TEXT = {
  flightsSeparate: 'Each flight is a separate ticket booking',
} as const;
