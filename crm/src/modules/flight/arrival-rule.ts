/*
 * The arrival time rule of a flight leg (CRM issues batch 1, item 06; owner
 * answer to question 8(e), 16 December 2026). One pure module shared by the
 * Book now flight drawer and the server parser of the booking form; the same
 * meaning as the Flight desk's autoArrivalDate (forms.ts). Times are local
 * clock times "HH:MM"; dates are "YYYY-MM-DD".
 *
 * - No arrival date and an arrival time earlier than departure: the flight
 *   lands the next day. The form shows that date with a note; the server
 *   stores it the same way (an older saved leg is filled when it is saved
 *   again, never refused).
 * - Equal departure and arrival times on the same date (arrival date blank
 *   or the departure date) are refused.
 * - An arrival date typed equal to the departure date with an earlier clock
 *   time is allowed: a westbound flight can land at an earlier local time.
 * - An arrival date on a later day allows any clock time.
 */

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Shown under the arrival time and returned for a refused save. */
export const ARRIVAL_TIME_PROBLEM = 'Arrival time is the same as the departure time. Change the time, or add the arrival date if the flight lands on another day.';
/** Shown when the form moved the arrival to the next day. */
export const ARRIVAL_NEXT_DAY_NOTE = 'Arrival set to the next day.';
/** Read out when the form removes a next-day date it had set. */
export const ARRIVAL_DATE_CLEARED_NOTE = 'Arrival date cleared.';

export interface FlightLegTimes {
  departDate: string;
  /** Blank = the departure date. */
  arrivalDate: string | null | undefined;
  departTime: string | null | undefined;
  arriveTime: string | null | undefined;
}

const clean = (s: string | null | undefined) => (s ?? '').trim();
const isTime = (s: string) => TIME.test(s);
const isDate = (s: string) => DATE.test(s);

/** The calendar day after an ISO date ("2026-12-31" -> "2027-01-01"); '' when the date is not valid. */
export function nextDay(isoDate: string): string {
  const m = DATE.exec(isoDate.trim());
  if (!m) return '';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1));
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

/** True when the leg lands on its departure date (arrival date blank or the same). */
export function landsSameDay(leg: Pick<FlightLegTimes, 'departDate' | 'arrivalDate'>): boolean {
  const a = clean(leg.arrivalDate);
  return a === '' || a === clean(leg.departDate);
}

/**
 * The rule itself: both times are valid, the leg lands on its departure date
 * (arrival date blank or the same) and the times are equal. Missing or badly
 * formed values are left to the other checks (false here).
 */
export function arrivalTimeRefused(leg: FlightLegTimes): boolean {
  const dep = clean(leg.departTime);
  const arr = clean(leg.arriveTime);
  if (!isTime(dep) || !isTime(arr)) return false;
  return landsSameDay(leg) && arr === dep;
}

/**
 * The form's fill: no arrival date and an arrival time strictly earlier than
 * the departure time -> the next day's date. Null when it does not apply
 * (a date is typed, a time is missing, or the times are equal or in order).
 */
export function nextDayArrivalFill(leg: FlightLegTimes): string | null {
  const dep = clean(leg.departTime);
  const arr = clean(leg.arriveTime);
  if (clean(leg.arrivalDate) !== '' || !isDate(clean(leg.departDate)) || !isTime(dep) || !isTime(arr) || arr >= dep) return null;
  return nextDay(clean(leg.departDate)) || null;
}

/**
 * The arrival date to store: the typed date, else the next day when the fill
 * applies, else '' (blank = the departure date). Used by the server so a leg
 * saved without a date reads the same everywhere.
 */
export function arrivalDateToStore(leg: FlightLegTimes): string {
  const typed = clean(leg.arrivalDate);
  if (typed !== '') return typed;
  return nextDayArrivalFill(leg) ?? '';
}
