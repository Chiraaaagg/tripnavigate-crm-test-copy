/*
 * City search of the booking form's City boxes (batch 4, BN3, items 01 and
 * 11): the hotel drawer, Bill To and the shared customer fields. The list
 * (cities.json, built by scripts/build-cities.mjs from the airport list and
 * two hand lists) is loaded with a dynamic import the first time a City box
 * searches, so it is never part of the first page load. The stored value is
 * always the plain name; a city that is not in the list can still be typed.
 * Accents are folded with the airport search's fold, so "male" finds Malé.
 */

import { fold } from '@/lib/airports/search';

export interface City {
  name: string;
  /** ISO country code, e.g. "IN". */
  country: string;
  /** Another name staff may type, e.g. "Allahabad" for Prayagraj ("" when none). */
  alias: string;
  /** Ranked first in search (a busy airport city or a marked hand-list place). */
  top: boolean;
}

/** One row of cities.json: [name, country, alias, top (1 or 0)]. */
export type CityRow = readonly [string, string, string, number];

export const CITY_RESULTS_MAX = 8;

export function citiesFromRows(rows: readonly CityRow[]): City[] {
  return rows.map((r) => ({ name: r[0], country: r[1], alias: r[2], top: r[3] === 1 }));
}

let cache: Promise<City[]> | null = null;

/** The full list, loaded once per page (dynamic import, its own chunk). A failed load is tried again next time. */
export function loadCities(): Promise<City[]> {
  cache ??= import('./cities.json')
    .then((m) => citiesFromRows((m.default ?? m) as unknown as CityRow[]))
    .catch((e: unknown) => {
      cache = null;
      throw e;
    });
  return cache;
}

/**
 * At most 8 cities for the typed text. Tiers: top rows whose name or alias
 * starts with the text, then other Indian rows that start with it, then other
 * rows that start with it, then any name or alias that contains it. Inside a
 * tier the list order (already by name) is kept.
 */
export function searchCities(list: readonly City[], query: string): City[] {
  const q = fold(query.replace(/\s+/g, ' ').trim());
  if (!q) return [];
  const tiers: City[][] = [[], [], [], []];
  for (const c of list) {
    const name = fold(c.name);
    const alias = c.alias ? fold(c.alias) : '';
    if (name.startsWith(q) || (alias && alias.startsWith(q))) tiers[c.top ? 0 : c.country === 'IN' ? 1 : 2]!.push(c);
    else if (name.includes(q) || (alias && alias.includes(q))) tiers[3]!.push(c);
  }
  return tiers.flat().slice(0, CITY_RESULTS_MAX);
}

let regionNames: Intl.DisplayNames | null = null;

/** English country name for an ISO code ("TH" → "Thailand"); the code itself if the name is not known. */
export function countryName(code: string): string {
  try {
    regionNames ??= new Intl.DisplayNames(['en'], { type: 'region' });
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/** The name alone for India, "Name, Country" elsewhere ("Pattaya, Thailand"). */
export function cityLabel(c: City): string {
  return c.country === 'IN' ? c.name : `${c.name}, ${countryName(c.country)}`;
}
