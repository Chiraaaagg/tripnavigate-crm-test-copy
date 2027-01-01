import { formatPaise } from '@/modules/deals/dto';
import { stayNights } from '@/modules/fulfilment/booking-form-model';
import type { PurchaseTaskView } from '@/modules/fulfilment/contracts';
import { type NightCounts, PU2_TEXT } from '@/modules/procurement/contracts';
import { formatEmailRupees } from '@/modules/procurement/email-draft';
import { maxPaiseForDigits, rupeesToPaise as readRupees } from '@/lib/money';

/** Typed amounts: at most 10 rupee digits; a per-night rate at most 9 (the one rule is src/lib/money.ts). */
const AMOUNT_MAX_PAISE = maxPaiseForDigits(10);
const PER_NIGHT_MAX_PAISE = maxPaiseForDigits(9);

/*
 * Purchase screens (Purchase build, 2 Nov 2026): pure view-model helpers.
 * No data access, no money beyond supplier cost and the Purchase budget.
 * Unit-tested in tests/unit/purchase-vm.test.ts.
 */

// ---------------------------------------------------------------------------
// "What Sales booked for this hotel": the room breakup from the booking
// form's cost estimate (service_item_cost_estimates, assignee only).
// ---------------------------------------------------------------------------

export interface BreakupLine {
  key: 'room' | 'extra_bed' | 'no_bed';
  label: string;
  quantityText: string;
  /** Cost per night per unit, paise; null when Sales gave no rate for this line. */
  ratePaise: string | null;
  rateUnit: string;
  nights: number;
  /** quantity × rate × nights; null when the rate is missing. */
  totalPaise: string | null;
}

export interface HotelBreakup {
  lines: BreakupLine[];
  nights: number;
  /** Sum of the line totals; null when any line has no rate. */
  totalPaise: string | null;
  /** Per-night total; null when unknown. */
  perNightPaise: string | null;
}

function count(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function times(ratePaise: string | null, quantity: number, nights: number): string | null {
  if (ratePaise === null) return null;
  try {
    return (BigInt(ratePaise) * BigInt(quantity) * BigInt(nights)).toString();
  } catch {
    return null;
  }
}

/**
 * Lines Sales entered in Book now for a hotel: room type × rooms, extra beds,
 * guests without a bed. Null when this viewer has no estimate (not the
 * assignee, an older booking, or not a hotel) or Sales gave no room rate.
 */
export function hotelBreakup(task: Pick<PurchaseTaskView, 'serviceType' | 'facts' | 'estimate' | 'roomType' | 'rooms' | 'checkIn' | 'checkOut' | 'nights'>): HotelBreakup | null {
  if (task.serviceType !== 'hotel' || task.facts.type !== 'hotel') return null;
  const estimate = task.estimate?.estimate;
  if (!estimate || estimate.kind !== 'hotel' || estimate.roomRatePaise === null) return null;
  const nights = stayNights(task.checkIn, task.checkOut) ?? (task.nights > 0 ? task.nights : null);
  if (!nights) return null;
  const facts = task.facts.facts;
  const rooms = count(task.rooms || facts.rooms);
  if (rooms === 0) return null;
  const lines: BreakupLine[] = [
    {
      key: 'room',
      label: task.roomType ?? facts.roomType ?? 'Room',
      quantityText: plural(rooms, 'room', 'rooms'),
      ratePaise: estimate.roomRatePaise,
      rateUnit: 'per room',
      nights,
      totalPaise: times(estimate.roomRatePaise, rooms, nights),
    },
  ];
  const extraBeds = count(facts.extraBeds);
  if (extraBeds > 0) {
    lines.push({ key: 'extra_bed', label: 'Extra bed', quantityText: plural(extraBeds, 'bed', 'beds'), ratePaise: estimate.extraBedRatePaise, rateUnit: 'per bed', nights, totalPaise: times(estimate.extraBedRatePaise, extraBeds, nights) });
  }
  const noBed = count(facts.childrenWithoutBed);
  if (noBed > 0) {
    lines.push({ key: 'no_bed', label: 'Passenger without bed', quantityText: plural(noBed, 'passenger', 'passengers'), ratePaise: estimate.noBedRatePaise, rateUnit: 'per passenger', nights, totalPaise: times(estimate.noBedRatePaise, noBed, nights) });
  }
  const known = lines.every((l) => l.totalPaise !== null);
  const total = known ? lines.reduce((sum, l) => sum + BigInt(l.totalPaise!), 0n) : null;
  return {
    lines,
    nights,
    totalPaise: total === null ? null : total.toString(),
    perNightPaise: total === null ? null : (total / BigInt(nights)).toString(),
  };
}

// ---------------------------------------------------------------------------
// Rates against the budget
// ---------------------------------------------------------------------------

export type BudgetDelta = { kind: 'no_budget' } | { kind: 'under' | 'over' | 'equal'; differencePaise: string };

export function budgetDelta(amountPaise: string, budgetPaise: string | null | undefined): BudgetDelta {
  let budget: bigint;
  let amount: bigint;
  try {
    budget = BigInt(budgetPaise ?? '0');
    amount = BigInt(amountPaise);
  } catch {
    return { kind: 'no_budget' };
  }
  if (budget <= 0n) return { kind: 'no_budget' };
  if (amount === budget) return { kind: 'equal', differencePaise: '0' };
  return amount < budget ? { kind: 'under', differencePaise: (budget - amount).toString() } : { kind: 'over', differencePaise: (amount - budget).toString() };
}

/** Whole rupees when the difference has no paise ("₹8,000 under budget"), else with paise. */
function shortInr(paise: string): string {
  const full = formatPaise(paise);
  return full.endsWith('.00') ? full.slice(0, -3) : full;
}

export function budgetDeltaText(delta: BudgetDelta): string {
  if (delta.kind === 'no_budget') return 'No budget set';
  if (delta.kind === 'equal') return 'Equal to the budget';
  return `${shortInr(delta.differencePaise)} ${delta.kind === 'under' ? 'under' : 'over'} budget`;
}

/** Lowest amount among the given rates; null when none. */
export function lowestPaise(amounts: string[]): string | null {
  let best: bigint | null = null;
  for (const a of amounts) {
    try {
      const v = BigInt(a);
      if (best === null || v < best) best = v;
    } catch {
      // ignore malformed values
    }
  }
  return best === null ? null : best.toString();
}

// ---------------------------------------------------------------------------
// PU2 (item 14): per-night rates of a hotel stay
// ---------------------------------------------------------------------------

/** The database's ceiling for a worked-out total (the form's 10-digit rupee limit), as in purchase_quote_add. */
export const STAY_TOTAL_MAX_PAISE = AMOUNT_MAX_PAISE;

export type StayTotal =
  | { ok: true; paise: bigint; parts: { room: bigint; extraBed: bigint; noBed: bigint } }
  | { ok: false; field: 'room' | 'extraBed' | 'noBed' | 'total' };

/** One per-night rate: '' = not typed (null), a valid amount (0 allowed), or undefined (bad text). */
function nightRate(text: string): bigint | null | undefined {
  const paise = readRupees(text, { max: AMOUNT_MAX_PAISE });
  if (paise === null) return null;
  return typeof paise === 'string' ? BigInt(paise) : undefined;
}

/**
 * Total for the stay from the per-night rates, exactly as the database works
 * it out (purchase_quote_add, PU2): (room × rooms + extra bed × extra beds +
 * child without bed × children without a bed) × nights, in whole paise.
 * The room rate is required and above 0. An empty extra bed or no-bed rate
 * counts as 0 only when its count is 0; with a count above 0 it is refused.
 * A rate typed for a count of 0 adds nothing.
 */
export function stayTotalPaise(input: { roomRupees: string; extraBedRupees: string; noBedRupees: string }, counts: NightCounts): StayTotal {
  const room = nightRate(input.roomRupees);
  if (room === null || room === undefined || room <= 0n) return { ok: false, field: 'room' };
  const extra = nightRate(input.extraBedRupees);
  if (extra === undefined || (extra === null && counts.extraBeds > 0)) return { ok: false, field: 'extraBed' };
  const noBed = nightRate(input.noBedRupees);
  if (noBed === undefined || (noBed === null && counts.childrenWithoutBed > 0)) return { ok: false, field: 'noBed' };
  if (counts.rooms < 1 || counts.nights < 1 || counts.nights > 366 || counts.extraBeds < 0 || counts.childrenWithoutBed < 0) return { ok: false, field: 'total' };
  const nights = BigInt(counts.nights);
  const parts = {
    room: room * BigInt(counts.rooms) * nights,
    extraBed: (extra ?? 0n) * BigInt(counts.extraBeds) * nights,
    noBed: (noBed ?? 0n) * BigInt(counts.childrenWithoutBed) * nights,
  };
  const paise = parts.room + parts.extraBed + parts.noBed;
  if (paise > STAY_TOTAL_MAX_PAISE) return { ok: false, field: 'total' };
  return { ok: true, paise, parts };
}

/** Whole paise → rupees text for a form field ("4200000" → "42000.00"). */
export function paiseToRupeesText(paise: bigint): string {
  return `${paise / 100n}.${(paise % 100n).toString().padStart(2, '0')}`;
}

/**
 * The worked-out line under the total:
 * "(₹6,000 × 2 rooms + ₹1,000 × 1 extra bed) × 3 nights". Parts with a count
 * of 0 are left out. Call only with a complete total (stayTotalPaise ok).
 */
export function stayBreakdownText(input: { roomRupees: string; extraBedRupees: string; noBedRupees: string }, counts: NightCounts): string | null {
  const total = stayTotalPaise(input, counts);
  if (!total.ok) return null;
  const rate = (text: string) => formatEmailRupees((nightRate(text) ?? 0n).toString());
  const parts = [`${rate(input.roomRupees)} × ${PU2_TEXT.unitRooms(counts.rooms)}`];
  if (counts.extraBeds > 0) parts.push(`${rate(input.extraBedRupees)} × ${PU2_TEXT.unitExtraBeds(counts.extraBeds)}`);
  if (counts.childrenWithoutBed > 0) parts.push(`${rate(input.noBedRupees)} × ${PU2_TEXT.unitNoBed(counts.childrenWithoutBed)}`);
  return `(${parts.join(' + ')}) × ${PU2_TEXT.unitNights(counts.nights)}`;
}

/** Per-night mode applies to a hotel task whose booking has at least 1 room and 1 night. */
export function canUsePerNight(counts: NightCounts | null | undefined): counts is NightCounts {
  return !!counts && counts.rooms >= 1 && counts.nights >= 1 && counts.nights <= 366;
}

/**
 * Old helper, kept for its tests; the form no longer uses it (PU2).
 * "Or per room per night" fills the whole-stay amount: rate × rooms × nights.
 * Returns rupees text with two decimals, or null when the input is not a
 * positive amount.
 */
export function wholeStayFromPerNight(perNightRupees: string, rooms: number, nights: number): string | null {
  const typed = readRupees(perNightRupees, { max: PER_NIGHT_MAX_PAISE });
  if (typeof typed !== 'string' || rooms < 1 || nights < 1) return null;
  const paise = BigInt(typed);
  if (paise <= 0n) return null;
  const total = paise * BigInt(rooms) * BigInt(nights);
  return `${total / 100n}.${(total % 100n).toString().padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Supplier e-mail fields (the drafts themselves come from
// modules/procurement/email-draft.ts, one source for screen and server)
// ---------------------------------------------------------------------------

/** Comma, semicolon or space separated Cc list; trimmed, empty parts dropped. */
export function splitEmails(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isEmailShaped(value: string): boolean {
  return value.length <= 254 && EMAIL_SHAPE.test(value);
}

// ---------------------------------------------------------------------------
// Amounts typed by Purchase
// ---------------------------------------------------------------------------

/** Rupees text ("1,14,000" or "1,14,000.50") to paise; null when not a positive amount (src/lib/money.ts). */
export function rupeesToPaise(text: string): bigint | null {
  const paise = readRupees(text, { max: AMOUNT_MAX_PAISE });
  return typeof paise === 'string' && paise !== '0' ? BigInt(paise) : null;
}
