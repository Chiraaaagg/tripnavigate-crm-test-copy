import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { istDate } from '@/lib/dates';
import { NO_DATE, dateRangeText, dayText, shortDate, todayIst } from '@/lib/format';
import { parseTab } from '@/lib/parse-tab';
import {
  addDays,
  carRateDays,
  daysBetween,
  hotelCoverage,
  isIsoDate,
  normaliseMobile as formMobile,
  normalisePhone,
  partyCounts,
  stayNights,
  tripNights,
} from '@/modules/fulfilment/booking-form-model';
import { normaliseIndianMobile } from '@/modules/fulfilment/b11-forms';
import { checkLostTravellersSave, countIssues, mergeSavedTravellers, passengerSlots, planTravellerSave } from '@/modules/fulfilment/passenger-slots';
import { normaliseMobile as searchMobile } from '@/modules/search/contracts';
import { holds, isoDay, orderKeys, reorder, wildText } from '../helpers/audit-props';

/*
 * Audit, first round: dates, India time, hotel nights, phone numbers and the
 * passenger rows. Pure functions, synthetic values built at run time.
 */

const IST = 330 * 60_000;
const type = fc.constantFrom('adult', 'child', 'infant');

describe('dates', () => {
  it('adding days and counting days are inverse; nights and car days follow the calendar', async () => {
    await holds('dates.arithmetic', 2001, 2000, fc.property(isoDay(), fc.nat(800), fc.nat(800), (d, n, m) => {
      const e = addDays(d, n);
      expect(isIsoDate(e)).toBe(true);
      expect(daysBetween(d, e)).toBe(n);
      expect(daysBetween(e, d)).toBe(n === 0 ? 0 : -n);
      expect(addDays(e, m)).toBe(addDays(d, n + m));
      expect(e >= d).toBe(true);
      expect(tripNights(d, e)).toBe(n <= 365 ? n : null);
      expect(stayNights(d, e)).toBe(n >= 1 && n <= 365 ? n : null);
      expect(carRateDays({ rateBasis: 'day', date: d, endDate: e })).toBe(n <= 365 ? n + 1 : null);
      expect(carRateDays({ rateBasis: 'trip', date: d, endDate: e })).toBe(1);
    }));
  });

  it('a timestamp is shown on its India day; a plain date is never shifted', async () => {
    const at = fc.date({ min: new Date('2000-01-01T00:00:00Z'), max: new Date('2099-12-31T00:00:00Z'), noInvalidDate: true });
    await holds('dates.india-day', 2002, 1500, fc.property(at, isoDay(), (when, plain) => {
      const want = new Date(when.getTime() + IST).toISOString().slice(0, 10);
      expect(istDate(when.toISOString())).toBe(want);
      expect(todayIst(when)).toBe(want);
      expect(dayText(when.toISOString())).toBe(dayText(want));
      const [y, m, d] = plain.split('-').map(Number) as [number, number, number];
      expect(dayText(plain).startsWith(`${d} `) && dayText(plain).endsWith(` ${y}`)).toBe(true);
      expect(dayText(plain)).toContain(new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }));
      expect(istDate(`${plain}T00:00:00+05:30`)).toBe(plain);
      expect(istDate(`${plain}T23:59:59+05:30`)).toBe(plain);
    }));
  });

  it('unreadable text never throws and shows a dash; a tab value is always an allowed one', async () => {
    await holds('dates.any-text', 2003, 2000, fc.property(wildText(20), wildText(20), fc.anything(), (a, b, x) => {
      for (const s of [dayText(a), shortDate(a), dateRangeText(a, b)]) expect(s.length).toBeGreaterThan(0);
      if (Number.isNaN(Date.parse(a)) && !isIsoDate(a.trim())) expect(dayText(a)).toBe(NO_DATE);
      expect(typeof istDate(a)).toBe('string');
      expect(['one', 'two']).toContain(parseTab(x, ['one', 'two'], 'two'));
    }));
  });
});

describe('hotel nights', () => {
  it('covered, missing and outside match a night-by-night count; order and splitting a stay do not change them', async () => {
    const stay = fc.record({ at: fc.integer({ min: -4, max: 16 }), nights: fc.integer({ min: 1, max: 9 }) });
    await holds('hotel.coverage', 2010, 1500, fc.property(isoDay('2026-02-01', '2028-03-10'), fc.integer({ min: 0, max: 14 }), fc.array(stay, { maxLength: 6 }), orderKeys, (start, nights, stays, keys) => {
      const origin = addDays('2026-01-01', daysBetween('2026-01-01', start)!);
      const end = addDays(origin, nights);
      const day = (n: number) => (n >= 0 ? addDays(origin, n) : addDays('2026-01-01', daysBetween('2026-01-01', origin)! + n));
      const rows = stays.map((s, i) => ({ id: `h${i}`, checkIn: day(s.at), nights: s.nights }));
      const got = hotelCoverage(origin, end, rows);
      const covered = new Set<number>();
      const outside: string[] = [];
      stays.forEach((s, i) => {
        if (s.at < 0 || s.at + s.nights > nights) outside.push(`h${i}`);
        for (let n = s.at; n < s.at + s.nights; n += 1) if (n >= 0 && n < nights) covered.add(n);
      });
      expect(got.nights).toBe(nights);
      expect(got.covered).toBe(covered.size);
      expect(got.missing).toEqual(Array.from({ length: nights }, (_, n) => n).filter((n) => !covered.has(n)).map(day));
      expect([...got.outside].sort()).toEqual(outside.sort());
      const other = hotelCoverage(origin, end, reorder(rows, keys));
      expect({ ...other, outside: [...other.outside].sort() }).toEqual({ ...got, outside: [...got.outside].sort() });
      const split = rows.flatMap((r) => (r.nights > 1 ? [{ ...r, nights: 1 }, { ...r, checkIn: addDays(r.checkIn, 1), nights: r.nights - 1 }] : [r]));
      const again = hotelCoverage(origin, end, split);
      expect([again.covered, again.missing]).toEqual([got.covered, got.missing]);
    }));
  });
});

describe('phone numbers', () => {
  const mobile = fc.tuple(fc.constantFrom('6', '7', '8', '9'), fc.array(fc.nat(9), { minLength: 9, maxLength: 9 })).map(([a, b]) => a + b.join(''));
  const prefix = fc.constantFrom('', '0', '91', '+91', '+91 ', '+91-', '0 ');
  it('one number written in any usual way gives the same ten digits in the form, the search and the claims', async () => {
    await holds('phone.same-number', 2020, 1500, fc.property(mobile, prefix, fc.integer({ min: 1, max: 9 }), fc.constantFrom('', ' ', '-'), (m, p, cut, sep) => {
      const typed = `${p}${m.slice(0, cut)}${sep}${m.slice(cut)}`;
      expect(formMobile(typed)).toBe(m);
      expect(normalisePhone(typed)).toBe(m);
      expect(searchMobile(typed)).toBe(m);
      expect(normaliseIndianMobile(typed)).toBe(m);
      expect(formMobile(formMobile(typed)!)).toBe(m);
    }));
  });

  it('any text: accepted values have the stored shape, and what the form accepts the search finds', async () => {
    const near = fc.stringMatching(/^[+0-9 ()-]{0,18}$/);
    await holds('phone.any-text', 2021, 4000, fc.property(fc.oneof(near, wildText(20)), (raw) => {
      const f = formMobile(raw);
      const p = normalisePhone(raw);
      const s = searchMobile(raw);
      if (typeof f === 'string') {
        expect(f).toMatch(/^[6-9][0-9]{9}$/);
        expect(p).toBe(f);
        if (raw.trim().length <= 20 && /^[0-9 +-]*$/.test(raw.trim())) expect(s).toBe(f);
      }
      if (typeof p === 'string') expect(normalisePhone(p)).toBe(p);
      if (s !== null) expect(s).toMatch(/^[6-9][0-9]{9}$/);
    }));
  });
});

describe('passengers', () => {
  it('the count rule accepts exactly the splits that add up; the derived adults complete them', async () => {
    const n = fc.integer({ min: 0, max: 12 });
    await holds('party.counts', 2030, 2000, fc.property(fc.integer({ min: 1, max: 30 }), n, n, n, (total, a, c, i) => {
      expect(countIssues({ total, adults: a, children: c, infants: i }).length === 0).toBe(a + c + i === total);
      expect(partyCounts({ total: String(total), children: String(c), infants: String(i) }).adults).toBe(total - c - i);
    }));
  });

  const names = fc.uniqueArray(fc.integer({ min: 1, max: 60 }), { maxLength: 9 });
  it('no named passenger ever disappears from the rows, from a merge or from a save plan', async () => {
    await holds('party.nobody-lost', 2031, 1500, fc.property(names, fc.array(type, { minLength: 9, maxLength: 9 }), fc.nat(5), fc.nat(5), fc.nat(5), fc.array(fc.boolean(), { minLength: 9, maxLength: 9 }), orderKeys, (seqs, types, a, c, i, keep, keys) => {
      const named = seqs.map((seq, at) => ({ seq, type: types[at]!, fullName: `Synthetic Person ${seq}`, ageYears: null, specialNeeds: null }));
      const plan = passengerSlots({ adults: a, children: c, infants: i }, named);
      const shown = plan.slots.flatMap((s) => (s.kind === 'named' ? [s.seq] : []));
      expect([...shown].sort((x, y) => x - y)).toEqual([...seqs].sort((x, y) => x - y));
      for (const [t, want] of [['adult', a], ['child', c], ['infant', i]] as const) {
        const have = named.filter((x) => x.type === t).length;
        expect(plan.slots.filter((s) => s.type === t).length).toBe(Math.max(have, want));
        expect(plan.overCount.filter((x) => x.type === t).length).toBe(Math.max(0, have - want));
      }
      expect(new Set(plan.slots.map((s) => s.key)).size).toBe(plan.slots.length);
      expect(passengerSlots({ adults: a, children: c, infants: i }, reorder(named, keys))).toEqual({ ...plan, overCount: plan.overCount });

      const posted = named.filter((_, at) => keep[at]);
      const dropped = named.filter((_, at) => !keep[at]).map((x) => x.seq);
      const silent = planTravellerSave({ stored: named, posted, removeSeqs: [] });
      expect(silent.ok).toBe(dropped.length === 0);
      const asked = planTravellerSave({ stored: named, posted, removeSeqs: dropped });
      expect(asked.ok && asked.removed.sort((x, y) => x - y)).toEqual([...dropped].sort((x, y) => x - y));

      type Row = { seq: number | null; type: 'adult' | 'child' | 'infant'; key?: string; fullName: string };
      const rows: Row[] = posted.map((x) => ({ ...x, key: `k${x.seq}` }));
      const merged = mergeSavedTravellers<Row>(rows, named, { isBlank: (r) => r.fullName === '', blank: (t, key) => ({ seq: null, type: t, key, fullName: '' }) });
      expect(merged.flatMap((r) => (r.seq === null ? [] : [r.seq])).sort((x, y) => x - y)).toEqual([...seqs].sort((x, y) => x - y));
    }));
  });

  it('after a lost answer, "stored" is said only when the read holds exactly the posted people', async () => {
    await holds('party.lost-answer', 2032, 1500, fc.property(names, names, fc.nat(3), (postSeqs, readSeqs, step) => {
      const person = (seq: number) => ({ seq, fullName: `Synthetic Person ${seq}`, type: 'adult' as const });
      const posted = postSeqs.map((s) => ({ key: `k${s}`, ...person(s) }));
      const got = checkLostTravellersSave({ posted, removed: [], postedRowVersion: 5, read: { rowVersion: 5 + step, travellers: readSeqs.map(person) } });
      const same = postSeqs.length === readSeqs.length && postSeqs.every((s) => readSeqs.includes(s));
      expect(got.kind === 'stored').toBe(step > 0 && same);
    }));
  });
});
