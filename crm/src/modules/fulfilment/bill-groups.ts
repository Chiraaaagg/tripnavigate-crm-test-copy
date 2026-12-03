import { formatInr } from './booking-form-model';

/**
 * Billing S1 (slice A): the Book now "Services billed separately" card.
 *
 * Plan: docs/implementation/billing-2026-11-19/build-plan.md section 3.1
 * (exact wording proposed for the owner's approval) and section 2 (grouping),
 * with the owner's answers of 24 November 2026. The card shows one row per
 * separately billed service; Sales types what the customer pays for each one
 * and the package bill is the rest of the Deal total.
 *
 * Pure: types, field names, refusal and row texts, and the label helpers. No
 * zod, no server imports, no React, so the client card and the server action
 * share it (strict CSP). The reply schemas live in bill-groups-commands.ts.
 * Money is whole paise as decimal strings (never floating point).
 *
 * Database: public.bill_prices_card (20261215000230),
 * public.bill_group_price_save and public.bill_flights_separate_save
 * (20261215000220). Purchase, Flight and the Visa desk never read the card
 * (the database refuses them).
 */

export const BILL_GROUP_KINDS = ['package', 'flight', 'hotel', 'visa', 'passport', 'transfer', 'activity'] as const;
export type BillGroupKind = (typeof BILL_GROUP_KINDS)[number];

/** Service codes of the bill number (plan 1.3): one per group kind. */
export const BILL_SVC_CODES = ['PKG', 'FLT', 'HTL', 'VIS', 'PPT', 'TRF', 'ACT'] as const;
export type BillSvcCode = (typeof BILL_SVC_CODES)[number];

export const BILL_PRICE_STATES = ['not_needed', 'service_price_missing', 'total_missing', 'prices_do_not_add_up', 'complete'] as const;
export type BillPriceState = (typeof BILL_PRICE_STATES)[number];

/** Readiness codes added by 20261215000240 (blocking, owner sales). */
export const BILL_READINESS_CODES = ['prices_do_not_add_up', 'service_price_missing'] as const;
export type BillReadinessCode = (typeof BILL_READINESS_CODES)[number];

export const BILL_ITEM_TYPES = ['hotel', 'transfer', 'activity', 'flight', 'visa', 'passport'] as const;
export const BILL_VERSION_STATUSES = ['draft', 'confirmed', 'superseded', 'discarded'] as const;

export interface BillCardItem {
  itemId: string;
  itemNo: number;
  serviceType: (typeof BILL_ITEM_TYPES)[number];
  title: string | null;
  /** Flights: "JDH – BOM, BOM – JDH". */
  route: string | null;
  /** Visa: the country. Hotel: name and city. */
  place: string | null;
  /** The item's chosen travellers, else the count in its facts. */
  travellers: number | null;
  /** Hotels: nights between check-in and check-out. */
  nights: number | null;
}

export interface BillCardGroup {
  /** A group id, or 'new:<key>' for a group the database makes on the first save. */
  ref: string;
  id: string | null;
  groupNo: number | null;
  kind: BillGroupKind;
  svcCode: BillSvcCode;
  /** True for a separately billed group when the Deal has two or more bills (Sales types its price). */
  typed: boolean;
  /** Whole paise as text, or null when not typed. */
  sellingPaise: string | null;
  /** The price was typed on this version (false: inherited from the version it revises, or none). */
  ownPrice: boolean;
  /** The bill total: the Deal total for a single bill; the rest for the package; the typed price otherwise. */
  totalPaise: string | null;
  items: BillCardItem[];
}

export interface BillPricesCard {
  versionId: string;
  versionNo: number;
  versionStatus: (typeof BILL_VERSION_STATUSES)[number];
  rowVersion: number;
  switchOn: boolean;
  flightOnly: boolean;
  /** Show the card: switch On for the branch, two or more bills, not flight-only. */
  show: boolean;
  /** Show the "Each flight is a separate ticket booking" tick box. */
  showFlightChoice: boolean;
  canEdit: boolean;
  hasPackage: boolean;
  flightsSeparate: boolean;
  flightItemCount: number;
  sellingTotalPaise: string | null;
  typedSumPaise: string;
  packagePaise: string | null;
  leftToSplitPaise: string | null;
  state: BillPriceState;
  groups: BillCardGroup[];
}

/** What the two save commands return. */
export interface BillPriceSaveResult {
  rowVersion: number;
  contentHash: string;
  card: BillPricesCard | null;
}

/** Form field names of the card (the version fields equal FIELD.dealId, FIELD.versionId and FIELD.rowVersion of forms.ts). */
export const BILL_FIELD = {
  dealId: 'dealId',
  versionId: 'versionId',
  rowVersion: 'rowVersion',
  groupRef: 'billGroupRef',
  sellingRupees: 'billSellingRupees',
  flightsSeparate: 'billFlightsSeparate',
} as const;

/** Database hint keys to form fields. */
export const BILL_HINTS: Readonly<Record<string, string>> = {
  billGroupRef: BILL_FIELD.groupRef,
  sellingPaise: BILL_FIELD.sellingRupees,
  flightsSeparate: BILL_FIELD.flightsSeparate,
  version: BILL_FIELD.versionId,
};

export const BILL_ERROR_CODES = [
  'already_confirmed',
  'deal_not_active',
  'deal_removed',
  'feature_off',
  'invalid_input',
  'not_authorized',
  'service_items_disabled',
  'session',
  'version_changed',
] as const;
export type BillErrorCode = (typeof BILL_ERROR_CODES)[number];

/**
 * Refusal texts. invalid_input on the price box is the existing Book now
 * money wording (plan 3.1 "Wrong amount"); the others follow the Book now
 * refusals in plain words.
 */
export const BILL_ERROR_TEXT: Readonly<Record<BillErrorCode, string>> = {
  already_confirmed: 'This booking is already confirmed. After Accounts approve it, a price changes only through a change request.',
  deal_not_active: 'This deal is marked lost or rejected in Bitrix. Bookings can only be started on active deals.',
  deal_removed: 'This deal was removed from the CRM by the Bitrix sync. New work is paused; recorded money and history stay.',
  feature_off: 'Separate prices are switched off for this branch. Nothing was saved.',
  invalid_input: 'Use rupees, 0 or more, with up to 2 decimals.',
  not_authorized: 'You can’t change these prices on this deal. The deal owner or a Sales Manager for this branch can.',
  service_items_disabled: 'Service items are switched off for this CRM. An admin can switch them on. Your draft is saved.',
  session: 'You were signed out. Sign in again; what you typed is still on this page.',
  version_changed: 'Someone changed these booking details after you opened them. Review the latest details and try again.',
};

export const BILL_UNKNOWN_OUTCOME_TEXT = 'We couldn’t confirm the save. Reload the page to see what was kept.';

export type BillActionResult<T> =
  | { ok: true; data: T; message: string }
  | { ok: false; code: BillErrorCode; message: string; fields?: string[] };

/** Exact wording proposed in plan 3.1 (awaiting the owner's approval of the screen). */
export const BILL_CARD_TEXT = {
  title: 'Services billed separately',
  introWithPackage: 'Each service below gets its own bill. Out of the Deal total, type what the customer pays for each one. The package bill is the rest.',
  introWithoutPackage: 'Each service below gets its own bill. Type what the customer pays for each one. Together they must equal the Deal total.',
  flightsSeparate: 'Each flight is a separate ticket booking',
  fieldLabel: 'Selling price ₹',
  dealTotal: 'Deal selling total',
  separateTotal: 'Services billed separately',
  packageBill: 'Package bill',
  leftToSplit: 'Left to split',
  footnote: 'Purchase, Flight and the Visa desk never see these prices. No tax is calculated here.',
  tooMuch: 'The separately billed services add up to more than the Deal total.',
  checklistItem: 'Selling price for each separately billed service',
  summaryLine: 'Billed separately',
} as const;

const KIND_WORD: Readonly<Record<Exclude<BillGroupKind, 'package'>, string>> = {
  flight: 'Flights',
  hotel: 'Hotel',
  visa: 'Visa',
  passport: 'Passport',
  transfer: 'Transfers',
  activity: 'Activities',
};

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function travellerCount(items: readonly BillCardItem[]): number | null {
  const counts = items.map((i) => i.travellers ?? 0);
  const max = counts.length > 0 ? Math.max(...counts) : 0;
  return max > 0 ? max : null;
}

/**
 * The row label of a separately billed group (plan 3.1):
 * "Flights · JDH – BOM, BOM – JDH · 4 passengers", "Flight 1 · JDH – BOM · 4 passengers",
 * "Visa · UAE · 2 applicants", "Passport · 4 applicants",
 * "Hotel 2 · Hilltone, Mount Abu · 2 nights", "Transfers · 3 cars" (count of rows),
 * "Activities · 2 activities". `flightNo` numbers flight rows when flights are separate.
 */
export function billGroupLabel(group: Pick<BillCardGroup, 'kind' | 'items'>, opts: { flightNo?: number } = {}): string {
  const items = group.items;
  const parts: string[] = [];
  switch (group.kind) {
    case 'package':
      return 'Package';
    case 'flight': {
      parts.push(opts.flightNo ? `Flight ${opts.flightNo}` : KIND_WORD.flight);
      const route = items.map((i) => i.route).filter((r): r is string => !!r && r.trim() !== '').join(', ');
      if (route) parts.push(route);
      const pax = travellerCount(items);
      if (pax) parts.push(plural(pax, 'passenger', 'passengers'));
      break;
    }
    case 'visa': {
      parts.push(KIND_WORD.visa);
      const countries = [...new Set(items.map((i) => i.place).filter((p): p is string => !!p))];
      if (countries.length > 0) parts.push(countries.join(', '));
      const n = travellerCount(items);
      if (n) parts.push(plural(n, 'applicant', 'applicants'));
      break;
    }
    case 'passport': {
      parts.push(KIND_WORD.passport);
      const n = items.reduce((sum, i) => sum + (i.travellers ?? 0), 0);
      if (n > 0) parts.push(plural(n, 'applicant', 'applicants'));
      break;
    }
    case 'hotel': {
      const first = items[0];
      parts.push(first ? `Hotel ${first.itemNo}` : KIND_WORD.hotel);
      if (first?.place) parts.push(first.place);
      if (first?.nights && first.nights > 0) parts.push(plural(first.nights, 'night', 'nights'));
      break;
    }
    case 'transfer':
      parts.push(KIND_WORD.transfer, plural(items.length, 'car', 'cars'));
      break;
    case 'activity':
      parts.push(KIND_WORD.activity, plural(items.length, 'activity', 'activities'));
      break;
  }
  return parts.join(' · ');
}

/** Screen-reader name of a price field: "Flights, selling price, rupees". */
export function billFieldName(group: Pick<BillCardGroup, 'kind' | 'items'>, opts: { flightNo?: number } = {}): string {
  const head = billGroupLabel(group, opts).split(' · ')[0] ?? 'Service';
  return `${head}, selling price, rupees`;
}

/** Labels for the groups of a card in screen order (flight rows numbered when flights are separate). */
export function billGroupLabels(card: Pick<BillPricesCard, 'groups' | 'flightsSeparate'>): Map<string, string> {
  const out = new Map<string, string>();
  let flightNo = 0;
  for (const g of card.groups) {
    if (g.kind === 'flight' && card.flightsSeparate) flightNo += 1;
    out.set(g.ref, billGroupLabel(g, g.kind === 'flight' && card.flightsSeparate ? { flightNo } : {}));
  }
  return out;
}

/** "Type the selling price for Flights, Visa." from the typed groups without a price. */
export function billMissingText(card: Pick<BillPricesCard, 'groups' | 'flightsSeparate'>): string | null {
  const labels = billGroupLabels(card);
  const missing = card.groups
    .filter((g) => g.typed && g.sellingPaise === null)
    .map((g) => (labels.get(g.ref) ?? '').split(' · ')[0])
    .filter((s) => s !== '');
  return missing.length > 0 ? `Type the selling price for ${missing.join(', ')}.` : null;
}

/** The problem line under the card, or null when the prices are complete. */
export function billProblemText(card: BillPricesCard): string | null {
  if (card.state === 'service_price_missing') return billMissingText(card);
  if (card.state !== 'prices_do_not_add_up') return null;
  if (card.hasPackage) return BILL_CARD_TEXT.tooMuch;
  return `These prices must add up to the Deal total. ${formatInr(card.leftToSplitPaise, '₹0')} is left to split.`;
}

/** The totals lines at the bottom right of the card. */
export function billTotalsLines(card: BillPricesCard): { label: string; value: string }[] {
  const lines: { label: string; value: string }[] = [{ label: BILL_CARD_TEXT.dealTotal, value: formatInr(card.sellingTotalPaise) }];
  if (card.hasPackage) {
    lines.push({ label: BILL_CARD_TEXT.separateTotal, value: formatInr(card.typedSumPaise) });
    lines.push({ label: BILL_CARD_TEXT.packageBill, value: formatInr(card.packagePaise) });
  } else {
    lines.push({ label: BILL_CARD_TEXT.leftToSplit, value: formatInr(card.leftToSplitPaise) });
  }
  return lines;
}
