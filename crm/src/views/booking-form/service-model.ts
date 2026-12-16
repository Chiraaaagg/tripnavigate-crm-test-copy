import type { ChipPerson } from '@/components/ui/traveller-chips';
import type { SuggestItem } from '@/components/ui/suggest-multiselect';
import { CAR_KINDS, type BookingFormServiceItemView, type CarKind, type FlightEstimate, type FlightFareTotals } from '@/modules/fulfilment/booking-form-contract';
import { addDays, isIsoDate } from '@/modules/fulfilment/booking-form-model';
import type { BookTravellerView, ServiceType, TravellerType } from '@/modules/fulfilment/contracts';
import type { Airport } from '@/lib/airports/search';

/*
 * Pure helpers of step 2 (Book now v2), kept apart from the screens so the
 * rules are unit-tested: row numbering per service type (change 11), the
 * traveller chips (change 6, lead ruling D4), requests "for whom"
 * (changes 16 and 17), the car fill rules (change 14) and the fare per person
 * with the all-flights total (change 18; summed per flight since CRM issues
 * item 08). No React, no server imports.
 */

export const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export const SERVICE_ONE: Record<ServiceType, string> = { hotel: 'Hotel', transfer: 'Car', flight: 'Flight', activity: 'Activity', visa: 'Visa', passport: 'Passport' };

/** "Hotel 1", "Hotel 2", "Flight 1" … per type, in item order (change 11). */
export function itemLabels(items: readonly Pick<BookingFormServiceItemView, 'itemId' | 'itemNo' | 'serviceType'>[]): Map<string, string> {
  const out = new Map<string, string>();
  const seen: Partial<Record<ServiceType, number>> = {};
  for (const i of [...items].sort((a, b) => a.itemNo - b.itemNo)) {
    const n = (seen[i.serviceType] ?? 0) + 1;
    seen[i.serviceType] = n;
    out.set(i.itemId, `${SERVICE_ONE[i.serviceType]} ${n}`);
  }
  return out;
}

/** Named passengers as chips, in seq order (lead ruling D4: only named passengers can be chosen). */
export function chipPeople(travellers: readonly Pick<BookTravellerView, 'seq' | 'fullName'>[]): ChipPerson[] {
  return [...travellers].sort((a, b) => a.seq - b.seq).filter((t) => t.fullName.trim() !== '').map((t) => ({ value: String(t.seq), label: t.fullName.trim() }));
}

/** "2 travellers not named yet. Name them in step 1." (D4); null when everyone is named. */
export function unnamedLine(partyTotal: number | null, named: number): string | null {
  const n = (partyTotal ?? 0) - named;
  if (n <= 0) return null;
  return `${plural(n, 'traveller')} not named yet. Name them in step 1.`;
}

/** "All 4 travellers" / "2 travellers" (prototype travText). */
export function travText(ids: readonly number[] | null | undefined, all: number): string {
  if (!ids) return '';
  return ids.length === all && all > 0 ? `All ${all} travellers` : plural(ids.length, 'traveller');
}

export interface RequestItemFact {
  text: string;
  forSeq: number | null;
}

/** Stored structured requests (facts.requestItems), or none. */
export function requestItemsOf(facts: Record<string, unknown> | null | undefined): RequestItemFact[] {
  const raw = facts?.requestItems;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>) : null))
    .filter((x): x is Record<string, unknown> => x !== null && typeof x.text === 'string' && x.text.trim() !== '')
    .map((x) => ({ text: String(x.text).trim(), forSeq: typeof x.forSeq === 'number' ? x.forSeq : null }));
}

export const toSuggestItems = (items: readonly RequestItemFact[]): SuggestItem[] => items.map((i) => ({ value: i.text, forKey: i.forSeq === null ? null : String(i.forSeq) }));

/** "Baby cot (Asha Rao), Early check-in"; falls back to the stored text of an older item. */
export function requestText(facts: Record<string, unknown>, textKey: 'specialRequests' | 'preferences', travellers: readonly Pick<BookTravellerView, 'seq' | 'fullName'>[]): string {
  const items = requestItemsOf(facts);
  if (items.length === 0) return str(facts[textKey]);
  return items
    .map((i) => {
      const t = i.forSeq === null ? null : travellers.find((x) => x.seq === i.forSeq);
      return t ? `${i.text} (${t.fullName})` : i.text;
    })
    .join(', ');
}

/** Requests on the form: a "for" person no longer on the service reads "for everyone". */
export function requestFormFields(items: readonly SuggestItem[], chosen: readonly string[]): Array<{ text: string; forSeq: string }> {
  return items.map((i) => ({ text: i.value, forSeq: i.forKey && chosen.includes(i.forKey) && chosen.length > 1 ? i.forKey : '' }));
}

// ---------------------------------------------------------------------------
// Car (change 14)
// ---------------------------------------------------------------------------

/** The stored kind, or for a car saved before Book now v2: Full trip when it has a route or end date, else Point to point. */
export function carKindOf(facts: Record<string, unknown> | null | undefined): CarKind {
  const k = str(facts?.carKind);
  if ((CAR_KINDS as readonly string[]).includes(k)) return k as CarKind;
  if (!facts) return 'airport_pickup';
  return str(facts.route) || str(facts.endDate) ? 'full_trip' : 'point_to_point';
}

/**
 * The car rate basis the drawer posts (batch 4, item 05): 'day' for a per-day Full trip car with a
 * tour end, '' otherwise (which clears a stored value). A person who cannot see estimates never
 * changes the basis of a saved car: it cannot see the stored rate, so switching a saved airport or
 * point car to Full trip must not turn that hidden rate into a per-day rate. It posts the stored
 * basis while the car stays a Full trip car with a tour end, else ''.
 */
export function postedRateBasis(p: { estimatesVisible: boolean; saved: boolean; storedBasis: string; fullTrip: boolean; perDay: boolean; end: string }): 'day' | '' {
  if (!p.fullTrip || !isIsoDate(p.end)) return '';
  if (!p.estimatesVisible && p.saved) return p.storedBasis === 'day' ? 'day' : '';
  return p.perDay ? 'day' : '';
}

/** "HH:MM" three hours earlier, wrapping past midnight. */
export function threeHoursBefore(time: string): string {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!m) return '';
  const total = (Number(m[1]) * 60 + Number(m[2]) - 180 + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

export interface HotelStay {
  hotelName: string;
  city: string;
  checkIn: string;
  checkOut: string;
}

/** The hotel for the night of `date` (else the one checking out that day). */
export function hotelOnNight(hotels: readonly HotelStay[], date: string): HotelStay | null {
  if (!isIsoDate(date)) return null;
  return hotels.find((h) => isIsoDate(h.checkIn) && date >= h.checkIn && date < h.checkOut) ?? hotels.find((h) => h.checkOut === date) ?? null;
}

export interface FlightLeg {
  from: string;
  to: string;
  date: string;
  arrivalDate: string;
  flightNo: string;
  departTime: string;
  arriveTime: string;
}

export interface CarFill {
  pickup?: string;
  drop?: string;
  date?: string;
  time?: string;
}

const cityOf = (airports: readonly Airport[] | null, code: string) => airports?.find((a) => a.c === code)?.city ?? '';

/** The fill of "Meets which flight" / "For which flight" (prototype car drawer). */
export function carFillFromFlight(kind: 'airport_pickup' | 'airport_drop', leg: FlightLeg, hotels: readonly HotelStay[], airports: readonly Airport[] | null): CarFill {
  const place = (code: string) => `${cityOf(airports, code) ? `${cityOf(airports, code)} airport` : ''} (${code})${leg.flightNo ? `, flight ${leg.flightNo}` : ''}`.trim();
  if (kind === 'airport_pickup') {
    const d = leg.arrivalDate || leg.date;
    const h = hotelOnNight(hotels, d);
    return { pickup: place(leg.to), date: d, time: leg.arriveTime, ...(h ? { drop: `${h.hotelName}, ${h.city}` } : {}) };
  }
  const h = hotelOnNight(hotels, leg.date);
  return { drop: place(leg.from), date: leg.date, ...(leg.departTime ? { time: threeHoursBefore(leg.departTime) } : {}), ...(h ? { pickup: `${h.hotelName}, ${h.city}` } : {}) };
}

// ---------------------------------------------------------------------------
// Car from flight (batch 4, BN3, owner issue 04)
// ---------------------------------------------------------------------------

/** A flight as the car drawer sees it (first leg only; a screenshot flight has none to read). */
export interface FlightChoice {
  itemId: string;
  screenshot: boolean;
  isReturn: boolean;
  leg: FlightLeg | null;
}

export function flightChoices(flights: readonly Pick<BookingFormServiceItemView, 'itemId' | 'facts'>[]): FlightChoice[] {
  return flights.map((f) => ({ itemId: f.itemId, screenshot: isScreenshotFlight(f.facts), isReturn: f.facts?.isReturn === true, leg: legsOf(f.facts)[0] ?? null }));
}

/**
 * The flight to preselect, or null when staff must choose. Only typed flights
 * with a first leg that has a destination and a date count. One such flight:
 * that one. Otherwise a pickup meets the one outbound flight (not marked
 * return) and a drop goes to the one return flight, when there is exactly one.
 */
export function flightToMeet(kind: 'airport_pickup' | 'airport_drop', flights: readonly FlightChoice[]): string | null {
  const typed = flights.filter((f) => !f.screenshot && f.leg !== null && f.leg.to !== '' && f.leg.date !== '');
  if (typed.length === 1) return typed[0]!.itemId;
  const side = typed.filter((f) => (kind === 'airport_pickup' ? !f.isReturn : f.isReturn));
  return side.length === 1 ? side[0]!.itemId : null;
}

export interface CarFlightDrift {
  /** The car date differs from the flight's (pickup: landing date, else departure date; drop: departure date). */
  date: boolean;
  /** Pickup only, and only when the flight has a landing time: the car time differs from it. */
  time: boolean;
  flightDate: string;
  /** Pickup: the landing time; drop: the departure time ('' when not typed). */
  flightTime: string;
}

/** What differs between a car and the flight it is linked to; null when they agree or the flight is a screenshot or gone. */
export function carFlightDrift(kind: 'airport_pickup' | 'airport_drop', car: { date: string; time: string }, leg: FlightLeg | null | undefined): CarFlightDrift | null {
  if (!leg) return null;
  if (kind === 'airport_pickup') {
    const flightDate = leg.arrivalDate || leg.date;
    const date = flightDate !== '' && car.date !== flightDate;
    const time = leg.arriveTime !== '' && car.time !== leg.arriveTime;
    return date || time ? { date, time, flightDate, flightTime: leg.arriveTime } : null;
  }
  const date = leg.date !== '' && car.date !== leg.date;
  return date ? { date, time: false, flightDate: leg.date, flightTime: leg.departTime } : null;
}

/**
 * The drift line under the flight picker (contract 4.4). `flightNo` is the
 * flight's place among the flights ("2" of "Flight 2"); `day` formats a date.
 */
export function carDriftText(kind: 'airport_pickup' | 'airport_drop', flightNo: string, drift: CarFlightDrift, car: { date: string; time: string }, day: (iso: string) => string): string {
  const carDay = car.date ? day(car.date) : 'no date';
  if (kind === 'airport_drop') return `Flight ${flightNo} now leaves on ${day(drift.flightDate)}. This drop says ${carDay}.`;
  if (!drift.flightTime) return `Flight ${flightNo} now lands on ${day(drift.flightDate)}. This pickup says ${carDay}.`;
  return `Flight ${flightNo} now lands on ${day(drift.flightDate)} at ${drift.flightTime}. This pickup says ${carDay}${car.time ? ` at ${car.time}` : ''}.`;
}

/** Services list (contract 4.4): a pickup or drop car whose linked typed flight now has another date. */
export function carFlightDateChanged(car: Pick<BookingFormServiceItemView, 'facts'>, items: readonly Pick<BookingFormServiceItemView, 'itemId' | 'serviceType' | 'facts'>[]): boolean {
  const kind = carKindOf(car.facts);
  if (kind !== 'airport_pickup' && kind !== 'airport_drop') return false;
  const id = str(car.facts?.flightItemId);
  const fl = id ? items.find((i) => i.itemId === id && i.serviceType === 'flight') : undefined;
  if (!fl || isScreenshotFlight(fl.facts)) return false;
  return carFlightDrift(kind, { date: str(car.facts?.date), time: str(car.facts?.pickupTime) }, legsOf(fl.facts)[0])?.date === true;
}

// ---------------------------------------------------------------------------
// Flights (changes 7, 18, 19)
// ---------------------------------------------------------------------------

export const isScreenshotFlight = (facts: Record<string, unknown> | null | undefined) => str(facts?.entryMode) === 'screenshot';

export function legsOf(facts: Record<string, unknown> | null | undefined): FlightLeg[] {
  const raw = Array.isArray(facts?.segments) ? (facts!.segments as Array<Record<string, unknown>>) : [];
  return raw.map((g) => ({ from: str(g.from), to: str(g.to), date: str(g.date), arrivalDate: str(g.arrivalDate), flightNo: str(g.flightNo), departTime: str(g.departTime), arriveTime: str(g.arriveTime) }));
}

export type FareKey = 'adult' | 'child' | 'infant';
export const FARE_LABEL: Record<FareKey, string> = { adult: 'Adult', child: 'Child', infant: 'Infant' };
const FARE_FIELD: Record<FareKey, keyof FlightEstimate> = { adult: 'fareAdultPaise', child: 'fareChildPaise', infant: 'fareInfantPaise' };
const TOTAL_FIELD: Record<FareKey, keyof FlightFareTotals> = { adult: 'adultPaise', child: 'childPaise', infant: 'infantPaise' };
const TYPE_OF: Record<FareKey, TravellerType> = { adult: 'adult', child: 'child', infant: 'infant' };

/** Adult always; Child and Infant only when step 1 has them. */
export function fareTypes(counts: { children: number; infants: number }): FareKey[] {
  return ['adult', ...(counts.children > 0 ? (['child'] as const) : []), ...(counts.infants > 0 ? (['infant'] as const) : [])];
}

export function flightFare(item: Pick<BookingFormServiceItemView, 'estimate'>, k: FareKey): string | null {
  const e = item.estimate?.estimate;
  if (!e || e.kind !== 'flight') return null;
  return (e as FlightEstimate)[FARE_FIELD[k]] ?? null;
}

export interface FareTotal {
  /** Every flight carrying this type has a fare: the total adds itself up and cannot be typed. */
  auto: boolean;
  /** Per person, paise; null = not known. */
  paise: string | null;
  /** "flight 2" numbers (1-based among flights) still without a fare, when only some have one. */
  missing: number[];
}

type FlightLike = Pick<BookingFormServiceItemView, 'itemId' | 'estimate' | 'participants'>;

/** The total per person of one traveller type over all flights (change 18). */
export function fareTotal(flights: readonly FlightLike[], k: FareKey, travellers: readonly Pick<BookTravellerView, 'seq' | 'type'>[], typed: FlightFareTotals | null | undefined): FareTotal {
  const typeOn = (f: FlightLike) => (f.participants ?? []).some((s) => travellers.find((t) => t.seq === s)?.type === TYPE_OF[k]);
  const carrying = flights.filter(typeOn);
  const priced = carrying.filter((f) => flightFare(f, k) !== null);
  if (carrying.length > 0 && priced.length === carrying.length) {
    return { auto: true, paise: priced.reduce((s, f) => s + BigInt(flightFare(f, k)!), 0n).toString(), missing: [] };
  }
  return {
    auto: false,
    paise: typed?.[TOTAL_FIELD[k]] ?? null,
    missing: priced.length > 0 ? carrying.filter((f) => flightFare(f, k) === null).map((f) => flights.indexOf(f) + 1) : [],
  };
}

/** Travellers of a type on at least one flight. */
export function flyersOf(flights: readonly FlightLike[], k: FareKey, travellers: readonly Pick<BookTravellerView, 'seq' | 'type'>[]): number {
  const seqs = new Set(flights.flatMap((f) => f.participants ?? []));
  return travellers.filter((t) => t.type === TYPE_OF[k] && seqs.has(t.seq)).length;
}

/** Travellers of a type on one flight. */
export function flyersOn(flight: FlightLike, k: FareKey, travellers: readonly Pick<BookTravellerView, 'seq' | 'type'>[]): number {
  const seqs = new Set(flight.participants ?? []);
  return travellers.filter((t) => t.type === TYPE_OF[k] && seqs.has(t.seq)).length;
}

/**
 * Every traveller of the type who flies is on every flight carrying the type
 * (CRM issues item 08). Only then does one "fare per person, all flights"
 * figure mean something; otherwise the box shows per-flight subtotals.
 */
export function sameFlyersOnEachFlight(flights: readonly FlightLike[], k: FareKey, travellers: readonly Pick<BookTravellerView, 'seq' | 'type'>[]): boolean {
  const n = flyersOf(flights, k, travellers);
  return flights.every((f) => {
    const on = flyersOn(f, k, travellers);
    return on === 0 || on === n;
  });
}

export interface FareTypeLine {
  k: FareKey;
  /** Travellers of the type on at least one flight. */
  n: number;
  /** Per person, all flights (paise). */
  per: string;
  /** per × n (paise). */
  sum: string;
}

export interface FlightSubtotal {
  /** 1-based among the flights ("Flight 2"). */
  flightNo: number;
  /** Fare × travellers of each type on this flight. */
  parts: Array<{ k: FareKey; n: number; fare: string }>;
  /** Σ fare × n (paise). */
  paise: string;
}

export interface AllFlightsFare {
  /** "Adult: ₹X × n = ₹Y": typed totals, and added-up types whose travellers fly every flight carrying them. */
  perType: FareTypeLine[];
  /** Per-flight subtotals of the added-up types whose travellers differ by flight. */
  perFlight: FlightSubtotal[];
  /** Types shown per flight (their per-person box is hidden). */
  byFlight: FareKey[];
  /** Σ of every line (paise); null when nothing is known yet. */
  totalPaise: string | null;
}

/**
 * "All flights" (CRM issues item 08): the sum of each flight's own subtotal,
 * that is, per traveller type, the flight's fare × the travellers of that type
 * on that flight. A typed total (one ticket for several flights, or flights
 * still without a fare) counts per person × the travellers of the type who
 * fly, as before. A type with neither is left out until it is known.
 */
export function allFlightsFare(flights: readonly FlightLike[], types: readonly FareKey[], travellers: readonly Pick<BookTravellerView, 'seq' | 'type'>[], typed: FlightFareTotals | null | undefined): AllFlightsFare {
  const perType: FareTypeLine[] = [];
  const byFlight: FareKey[] = [];
  for (const k of types) {
    const n = flyersOf(flights, k, travellers);
    if (n === 0) continue;
    const t = fareTotal(flights, k, travellers, typed);
    if (t.auto && !sameFlyersOnEachFlight(flights, k, travellers)) byFlight.push(k);
    else if (t.paise !== null) perType.push({ k, n, per: t.paise, sum: (BigInt(t.paise) * BigInt(n)).toString() });
  }
  const perFlight: FlightSubtotal[] = [];
  flights.forEach((f, i) => {
    const parts = byFlight.map((k) => ({ k, n: flyersOn(f, k, travellers), fare: flightFare(f, k) ?? '0' })).filter((x) => x.n > 0);
    if (parts.length > 0) perFlight.push({ flightNo: i + 1, parts, paise: parts.reduce((a, x) => a + BigInt(x.fare) * BigInt(x.n), 0n).toString() });
  });
  const lines = [...perType.map((x) => x.sum), ...perFlight.map((x) => x.paise)];
  return { perType, perFlight, byFlight, totalPaise: lines.length === 0 ? null : lines.reduce((a, x) => a + BigInt(x), 0n).toString() };
}

/** Next flight defaults (change 7): from = last To, date = last arrival (or departure) date. */
export function nextFlightFrom(last: FlightLeg | null): { from: string; date: string } {
  if (!last) return { from: '', date: '' };
  return { from: last.to, date: last.arrivalDate || last.date };
}

export { addDays };

/** JSON with object keys sorted, so two reads of the same item compare equal. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/**
 * Booking reliability B1-5: whether the latest view still holds the service
 * item a drawer was opened on (facts, travellers, budget, estimate, hotel,
 * lock and files). Equal: the drawer may re-base and keep the typed entries.
 * Different, or the item is gone: a colleague changed this same item, so the
 * drawer does not re-base. A drawer adding a new item has nothing to compare.
 */
export function sameServiceItem(opened: BookingFormServiceItemView | null, latest: BookingFormServiceItemView | null): boolean {
  if (opened === null) return true;
  if (latest === null || latest.itemId !== opened.itemId) return false;
  const pick = (i: BookingFormServiceItemView) => ({
    facts: i.facts,
    participants: [...(i.participants ?? [])].sort((a, b) => a - b),
    purchaseBudgetPaise: i.purchaseBudgetPaise,
    estimate: i.estimate,
    catalogueHotelId: i.catalogueHotelId,
    locked: i.locked,
    files: (i.files ?? []).map((f) => f.fileId).sort(),
  });
  return stableJson(pick(opened)) === stableJson(pick(latest));
}
