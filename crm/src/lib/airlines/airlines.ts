/*
 * Airline list of the Book now flight drawer (batch 4, BN3, owner issue 07).
 * Used by the browser (the Airline search box and the flight number with the
 * locked code) and by the server parser (booking-form-forms.ts), so the same
 * rule runs on both sides. The list is small and imported statically.
 *
 * A recognised airline locks its two-character code: the number is saved as
 * "AI - 470" (code, space, hyphen, space, 1 to 4 digits). An airline that is
 * not in the list keeps free text, as before. This is a format convenience,
 * not a security rule: the database pattern stays the boundary.
 */

import { fold } from '@/lib/airports/search';
import rows from './airlines.json';

export interface Airline {
  name: string;
  /** Two-character IATA airline code, e.g. "AI", "6E". */
  code: string;
}

export const AIRLINE_RESULTS_MAX = 8;

export const AIRLINES: readonly Airline[] = Object.freeze((rows as unknown as Array<readonly [string, string]>).map(([name, code]) => Object.freeze({ name, code })));

/** Lower case, accents folded, spaces collapsed. */
const norm = (t: string) => fold(t.trim()).replace(/\s+/g, ' ');

/** The airline whose list name (accents, case and spacing ignored) or code is exactly the text; null otherwise. */
export function findAirline(text: string | null | undefined): Airline | null {
  const t = norm(text ?? '');
  if (t === '') return null;
  const up = t.toUpperCase();
  return AIRLINES.find((a) => norm(a.name) === t) ?? AIRLINES.find((a) => a.code === up) ?? null;
}

/** Name prefix, then code exact or prefix, then name contains; at most 8. */
export function searchAirlines(query: string): Airline[] {
  const q = norm(query);
  if (q === '') return [];
  const up = q.toUpperCase();
  const tiers: Airline[][] = [[], [], []];
  for (const a of AIRLINES) {
    const name = norm(a.name);
    if (name.startsWith(q)) tiers[0]!.push(a);
    else if (a.code === up || a.code.startsWith(up)) tiers[1]!.push(a);
    else if (name.includes(q)) tiers[2]!.push(a);
  }
  return tiers.flat().slice(0, AIRLINE_RESULTS_MAX);
}

/** 1 to 4 digits after the locked code. */
export const FLIGHT_DIGITS = /^\d{1,4}$/;

/** "AI - 470". */
export function flightNoFor(code: string, digits: string): string {
  return `${code} - ${digits}`;
}

/** Trimmed, upper case, inner spaces collapsed (the server stores the number this way). */
const normNo = (t: string) => t.trim().toUpperCase().replace(/\s+/g, ' ');

/**
 * The digits of a stored number written as the airline's code, then an optional
 * space, hyphen or " - ", then 1 to 4 digits ("AI 470", "AI470", "AI-470",
 * "AI - 470" give "470"); null for anything else ("IX 123" under AI, "470A",
 * "AI - 47000").
 */
export function splitFlightNo(code: string, stored: string): string | null {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z0-9]{2}$/.test(c)) return null;
  const m = new RegExp(`^${c}(?:\\s?-\\s?|\\s)?(\\d{1,4})$`).exec(normNo(stored));
  return m ? m[1]! : null;
}

/**
 * The flight number fits the rule: true when the airline is not in the list,
 * the number is empty, or it is exactly "CODE - " and 1 to 4 digits.
 */
export function listedFlightNoOk(airlineText: string, flightNo: string): boolean {
  const airline = findAirline(airlineText);
  const no = normNo(flightNo);
  if (!airline || no === '') return true;
  const prefix = `${airline.code} - `;
  return no.startsWith(prefix) && FLIGHT_DIGITS.test(no.slice(prefix.length));
}

/** Live problem in the drawer and the server refusal on segmentFlightNo (contract 4.3). */
export const FLIGHT_NO_PROBLEM = 'Flight number: 1 to 4 digits after the airline code, for example AI - 470.';
