import { describe, expect, it } from 'vitest';
import rows from '@/lib/airlines/airlines.json';
import { AIRLINES, findAirline, FLIGHT_DIGITS, flightNoFor, listedFlightNoOk, searchAirlines, splitFlightNo } from '@/lib/airlines/airlines';
import { carrierFromFlightNo } from '@/modules/flight/forms';
import { flightNoLayout, flightNoToPost } from '@/views/booking-form/airline-field';

/*
 * Batch 4 (BN3, owner issue 07): the airline list kept in code, the search,
 * the locked code with 1 to 4 digits ("AI - 470"), and the Flight desk
 * carrier parser that reads the new format. Public airline names only.
 */

describe('the airline list', () => {
  it('every code is two characters of A to Z and 0 to 9 with at least one letter, and unique; names are unique', () => {
    expect(AIRLINES.length).toBe((rows as unknown[]).length);
    expect(AIRLINES.length).toBeGreaterThan(40);
    for (const a of AIRLINES) {
      expect(a.code).toMatch(/^[A-Z0-9]{2}$/);
      expect(a.code).toMatch(/[A-Z]/);
      expect(a.name.trim()).toBe(a.name);
      expect(a.name.length).toBeLessThanOrEqual(60);
    }
    expect(new Set(AIRLINES.map((a) => a.code)).size).toBe(AIRLINES.length);
    expect(new Set(AIRLINES.map((a) => a.name.toLowerCase())).size).toBe(AIRLINES.length);
  });
  it('airlines that no longer fly are left out', () => {
    for (const gone of ['Vistara', 'Go First', 'AirAsia India']) expect(findAirline(gone)).toBeNull();
  });
});

describe('findAirline', () => {
  it('by exact name (case, accents and spacing ignored) or exact code', () => {
    expect(findAirline('Air India')).toEqual({ name: 'Air India', code: 'AI' });
    expect(findAirline('  air   india ')?.code).toBe('AI');
    expect(findAirline('AIR INDIA EXPRESS')?.code).toBe('IX');
    expect(findAirline('ai')?.name).toBe('Air India');
    expect(findAirline('6e')?.name).toBe('IndiGo');
    expect(findAirline('indigo')?.code).toBe('6E');
  });
  it('null for a part of a name, an unknown airline or nothing', () => {
    expect(findAirline('Air')).toBeNull();
    expect(findAirline('Synthetic Air')).toBeNull();
    expect(findAirline('')).toBeNull();
    expect(findAirline(null)).toBeNull();
  });
});

describe('searchAirlines', () => {
  it('name prefix first, then code exact or prefix, then name contains; at most 8', () => {
    expect(searchAirlines('air india').map((a) => a.code)).toEqual(['AI', 'IX']);
    expect(searchAirlines('ek')[0]!.name).toBe('Emirates');
    expect(searchAirlines('6E').map((a) => a.name)).toEqual(['IndiGo']);
    expect(searchAirlines('airways').every((a) => a.name.toLowerCase().includes('airways'))).toBe(true);
    expect(searchAirlines('a').length).toBeLessThanOrEqual(8);
    expect(searchAirlines('  ')).toEqual([]);
  });
});

describe('flight number with the locked code', () => {
  it('flightNoFor and FLIGHT_DIGITS', () => {
    expect(flightNoFor('AI', '470')).toBe('AI - 470');
    expect(FLIGHT_DIGITS.test('0470')).toBe(true);
    expect(FLIGHT_DIGITS.test('47000')).toBe(false);
    expect(FLIGHT_DIGITS.test('47A')).toBe(false);
  });
  it('splitFlightNo reads the digits of the airline code in any of the four shapes, else null', () => {
    for (const x of ['AI 470', 'AI470', 'AI-470', 'AI - 470', 'ai - 470', ' AI  470 ']) expect(splitFlightNo('AI', x)).toBe('470');
    for (const x of ['AI - 47000', 'IX 123', '470A', '470', 'AI 470A', '']) expect(splitFlightNo('AI', x)).toBeNull();
    expect(splitFlightNo('6E', '6E 211')).toBe('211');
  });
  it('listedFlightNoOk: true for an airline not in the list, an empty number, or CODE - 1 to 4 digits', () => {
    expect(listedFlightNoOk('Air India', 'AI - 470')).toBe(true);
    expect(listedFlightNoOk('Air India', 'AI - 0470')).toBe(true);
    expect(listedFlightNoOk('Air India', '')).toBe(true);
    expect(listedFlightNoOk('Synthetic Air', 'SX 9999A')).toBe(true);
    expect(listedFlightNoOk('Air India', 'AI 470')).toBe(false);
    expect(listedFlightNoOk('Air India', 'IX - 470')).toBe(false);
    expect(listedFlightNoOk('Air India', 'AI - 47000')).toBe(false);
  });
  it('the drawer layout: prefix when the airline is recognised and the number fits or is empty; the plain box otherwise', () => {
    expect(flightNoLayout('Air India', '')).toEqual({ kind: 'prefix', code: 'AI', digits: '' });
    expect(flightNoLayout('Air India', 'AI 470')).toEqual({ kind: 'prefix', code: 'AI', digits: '470' });
    expect(flightNoLayout('Air India', 'IX 123')).toEqual({ kind: 'plain' });
    expect(flightNoLayout('Synthetic Air', 'SX 1')).toEqual({ kind: 'plain' });
    // A saved "AI 470" is posted as "AI - 470"; a kept number as it is.
    expect(flightNoToPost('Air India', 'AI 470')).toBe('AI - 470');
    expect(flightNoToPost('Air India', 'IX 123')).toBe('IX 123');
    expect(flightNoToPost('Air India', '')).toBe('');
  });
});

describe('Flight desk carrier parser (carrierFromFlightNo)', () => {
  it('reads AI and 6E from every format, and nothing from a bare number', () => {
    for (const x of ['AI - 470', 'AI-470', 'AI 470', 'AI470']) expect(carrierFromFlightNo(x)).toBe('AI');
    expect(carrierFromFlightNo('6E - 211')).toBe('6E');
    expect(carrierFromFlightNo('470')).toBeNull();
    expect(carrierFromFlightNo('- 470')).toBeNull();
  });
});
