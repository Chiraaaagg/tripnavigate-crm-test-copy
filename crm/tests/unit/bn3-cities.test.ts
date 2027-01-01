import { describe, expect, it } from 'vitest';
import airportRows from '@/lib/airports/airports.json';
import { fold } from '@/lib/airports/search';
import rows from '@/lib/places/cities.json';
import { cityLabel, citiesFromRows, CITY_RESULTS_MAX, searchCities, type CityRow } from '@/lib/places/search';
import { buildCities, type BuildCitiesAirportRow } from '../../scripts/build-cities.mjs';

/*
 * Batch 4 (BN3, items 01 and 11): the city list behind the City search box
 * (hotel drawer, Bill To, shared customer fields) and its search. Public
 * place names only; no customer data.
 */

const cities = citiesFromRows(rows as unknown as CityRow[]);
const names = (q: string) => searchCities(cities, q).map((c) => c.name);

describe('city list', () => {
  it('every row has a name up to 120 characters and a two-letter country', () => {
    expect(cities.length).toBeGreaterThanOrEqual(480);
    expect(cities.length).toBeLessThanOrEqual(520);
    for (const c of cities) {
      expect(c.name.trim()).toBe(c.name);
      expect(c.name.length).toBeGreaterThan(0);
      expect(c.name.length).toBeLessThanOrEqual(120);
      expect(c.country).toMatch(/^[A-Z]{2}$/);
      expect(c.name).not.toMatch(/[()]/);
    }
  });

  it('has no duplicate name plus country (accents and case folded)', () => {
    const keys = cities.map((c) => `${fold(c.name)}|${c.country}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('splits "Name (Alias)" and keeps the alias searchable', () => {
    expect(cities.find((c) => c.name === 'Prayagraj')).toMatchObject({ country: 'IN', alias: 'Allahabad' });
    expect(cities.find((c) => c.name === 'Bali')).toMatchObject({ country: 'ID', alias: 'Denpasar', top: true });
    expect(cities.find((c) => c.name === 'Gurugram')).toMatchObject({ alias: 'Gurgaon', top: true });
  });

  it('lists the top rows first, each part by name', () => {
    const firstPlain = cities.findIndex((c) => !c.top);
    expect(firstPlain).toBeGreaterThan(0);
    expect(cities.slice(firstPlain).every((c) => !c.top)).toBe(true);
  });

  it('the committed JSON equals a fresh run of the build script', () => {
    expect(buildCities(airportRows as unknown as BuildCitiesAirportRow[])).toEqual(rows);
  });
});

describe('city search', () => {
  it('"jod" finds Jodhpur first', () => {
    expect(names('jod')[0]).toBe('Jodhpur');
  });
  it('"mount" finds Mount Abu', () => {
    expect(names('mount')).toContain('Mount Abu');
    expect(names('mount')[0]).toBe('Mount Abu');
  });
  it('"allahabad" finds Prayagraj by its alias', () => {
    expect(names('allahabad')[0]).toBe('Prayagraj');
  });
  it('"male" finds Malé (accents folded)', () => {
    expect(names('male')[0]).toBe('Malé');
  });
  it('ranks top, then Indian, then other prefixes, then contains; at most 8', () => {
    for (const q of ['a', 'ma', 'pur', 'san']) expect(searchCities(cities, q).length).toBeLessThanOrEqual(CITY_RESULTS_MAX);
    const pa = searchCities(cities, 'pa');
    const tierOf = (c: (typeof pa)[number]) => (c.top ? 0 : c.country === 'IN' ? 1 : 2);
    for (let i = 1; i < pa.length; i += 1) expect(tierOf(pa[i]!)).toBeGreaterThanOrEqual(tierOf(pa[i - 1]!));
    // "abad" starts no name, so every hit is a "contains" match.
    expect(names('abad')).toEqual(expect.arrayContaining(['Ahmedabad', 'Hyderabad']));
  });
  it('blank text finds nothing; extra spaces are ignored', () => {
    expect(searchCities(cities, '   ')).toEqual([]);
    expect(names('  mount   abu ')[0]).toBe('Mount Abu');
  });
});

describe('cityLabel', () => {
  it('shows the country only outside India', () => {
    expect(cityLabel({ name: 'Jodhpur', country: 'IN', alias: '', top: true })).toBe('Jodhpur');
    expect(cityLabel({ name: 'Pattaya', country: 'TH', alias: '', top: true })).toBe('Pattaya, Thailand');
    expect(cityLabel({ name: 'Zermatt', country: 'CH', alias: '', top: false })).toBe('Zermatt, Switzerland');
  });
});
