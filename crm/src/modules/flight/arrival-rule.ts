/*
 * The arrival time rule of a flight leg (CRM issues batch 1, item 06; owner
 * answer Q5, 16 December 2026). One pure module shared by the Book now flight
 * drawer and the server parser of the booking form, and ready for the Flight
 * desk. Times are local clock times "HH:MM"; dates are "YYYY-MM-DD".
 *
 * - A blank arrival date means the departure date.
 * - When the flight lands on its departure date, the arrival time must be
 *   after the departure time; an equal or earlier time is refused.
 * - An arrival date on a later day allows any clock time (overnight flights).
 * - On the form only: an arrival time earlier than departure with no arrival
 *   date sets the arrival date to the next day, with a visible note. Equal
 *   times are never moved; they are refused.
 *
 * The Flight desk's own autoArrivalDate (forms.ts) keeps equal times on the
 * same day; it is not changed here.
 */

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Shown under the arrival time and returned for a refused save. */
export const ARRIVAL_TIME_PROBLEM = 'Arrival time must be after the departure time on the same day. If the flight lands the next day, add the arrival date.';
/** Shown when the form moved the arrival to the next day. */
export const ARRIVAL_NEXT_DAY_NOTE = 'Arrival set to the next day.';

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
 * and the arrival time is at or before the departure time. Missing or badly
 * formed values are left to the other checks (false here).
 */
export function arrivalTimeRefused(leg: FlightLegTimes): boolean {
  const dep = clean(leg.departTime);
  const arr = clean(leg.arriveTime);
  if (!isTime(dep) || !isTime(arr)) return false;
  return landsSameDay(leg) && arr <= dep;
}

/**
 * The earliest arrival time allowed on the departure date (one minute after
 * departure), for the time box's `min`; null when the departure time is not
 * known or is 23:59 (no later time that day).
 */
export function earliestSameDayArrival(departTime: string | null | undefined): string | null {
  const dep = clean(departTime);
  if (!isTime(dep)) return null;
  const total = Number(dep.slice(0, 2)) * 60 + Number(dep.slice(3)) + 1;
  if (total >= 1440) return null;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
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
