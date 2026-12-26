import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MAX_PAISE, rupeesToPaise } from '@/lib/money';
import { paiseToRupees as csvRupees } from '@/modules/accounts-desk/csv';
import { computeDues } from '@/modules/accounts-desk/dues';
import { tallyAmountToPaise } from '@/modules/accounts-desk/tally-daybook';
import { paiseToTallyAmount } from '@/modules/accounts-desk/tally-xml';
import { formatRupees } from '@/modules/customer-documents/content';
import { signedRupees } from '@/modules/customer-documents/server/pilot-csv';
import { exactPerPersonRupees, paiseToRupees as docRupees, rupeesInWords } from '@/modules/documents/money';
import { PRICE_AMOUNT_MAX_PAISE, PRICE_CATEGORIES } from '@/modules/fulfilment/booking-form-contract';
import {
  type PriceLineInput,
  carEstimatePaise,
  editPrice,
  flightFareEstimatePaise,
  flightFareSummary,
  formatInr,
  hotelEstimatePaise,
  paiseToFixedText,
  paiseToRupeesText,
  priceLinesForSave,
  priceLinesFromSaved,
  priceTotals,
  serviceDiscountCheck,
  servicePriceRowMath,
} from '@/modules/fulfilment/booking-form-model';
import { holds, isoDay, orderKeys, reorder, wildText } from '../helpers/audit-props';

/*
 * Audit, first round: properties of the pure money functions. Each one checks
 * a rule against an independent restatement (whole paise, BigInt), not against
 * the function's own output. Existing tables of examples stay in
 * money-rule.test.ts and booking-form-model.test.ts.
 */

const paise = fc.bigInt({ min: 0n, max: DEFAULT_MAX_PAISE });
const smallPaise = fc.bigInt({ min: 0n, max: 5_000_000n });
const text = (p: bigint) => paiseToRupeesText(p.toString());

const western = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const indian = (digits: string) => (digits.length <= 3 ? digits : `${digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${digits.slice(-3)}`);

describe('typed rupees and shown rupees', () => {
  it('every amount survives show, type and read again, in all formats', async () => {
    await holds('money.round-trip', 1001, 1500, fc.property(paise, (p) => {
      const s = p.toString();
      expect(rupeesToPaise(text(p))).toBe(s);
      expect(rupeesToPaise(paiseToFixedText(p))).toBe(s);
      const [whole, rest] = paiseToFixedText(p).split('.') as [string, string];
      expect(rupeesToPaise(`${indian(whole)}.${rest}`)).toBe(s);
      expect(rupeesToPaise(`  ${western(whole)}.${rest} `)).toBe(s);
      expect(rupeesToPaise(formatInr(s).replace('₹', ''))).toBe(s);
      expect(rupeesToPaise(formatRupees(s).replace('₹', ''))).toBe(s);
      expect(rupeesToPaise(csvRupees(s))).toBe(s);
      expect(tallyAmountToPaise(paiseToTallyAmount(s, true))).toBe(s);
      expect(rupeesToPaise(`-${text(p)}`)).toBeUndefined();
      expect(rupeesToPaise(`-${text(p)}`, { signed: true })).toBe((-p).toString());
      const signed = signedRupees((-p).toString());
      expect(rupeesToPaise(signed, { signed: true })).toBe((-p).toString());
    }));
  });

  it('any text is read as empty, refused or exactly the digits typed; never more, never a guess', async () => {
    const near = fc.stringMatching(/^[-+ ]?[0-9]{0,14}[,.]?[0-9]{0,4}[,.]?[0-9]{0,3} ?$/);
    await holds('money.any-text', 1002, 4000, fc.property(fc.oneof(near, wildText(24)), fc.boolean(), (raw, signed) => {
      const got = rupeesToPaise(raw, { signed });
      if (raw.trim() === '') {
        expect(got).toBeNull();
        return;
      }
      if (got === undefined) return;
      expect(typeof got).toBe('string');
      const value = BigInt(got as string);
      expect(value <= DEFAULT_MAX_PAISE && value >= (signed ? -DEFAULT_MAX_PAISE : 0n)).toBe(true);
      const m = /^(-?)\s*(\d+)(?:\.(\d{1,2}))?$/.exec(raw.trim().replace(/,/g, ''));
      expect(m, `accepted "${raw}"`).not.toBeNull();
      const abs = BigInt(m![2]!) * 100n + BigInt((m![3] ?? '').padEnd(2, '0'));
      expect(value).toBe(m![1] === '-' ? -abs : abs);
    }));
  });

  it('document amounts are exact or refused, and the amount in words reads back as the same number', async () => {
    const ONES = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen',
      'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
    const TENS: Record<string, number> = { Twenty: 20, Thirty: 30, Forty: 40, Fifty: 50, Sixty: 60, Seventy: 70, Eighty: 80, Ninety: 90 };
    const read = (words: string): bigint => {
      const at = words.lastIndexOf(' Crore');
      if (at >= 0) return read(words.slice(0, at)) * 10_000_000n + (words.slice(at + 6).trim() ? read(words.slice(at + 6).trim()) : 0n);
      let total = 0n;
      let current = 0n;
      for (const w of words.split(' ')) {
        if (w === 'Hundred') current *= 100n;
        else if (w === 'Thousand' || w === 'Lakh') {
          total += current * (w === 'Lakh' ? 100_000n : 1000n);
          current = 0n;
        } else {
          const n = ONES.indexOf(w) >= 0 ? ONES.indexOf(w) : TENS[w];
          if (n === undefined) throw new Error(`unknown word ${w}`);
          current += BigInt(n);
        }
      }
      return total + current;
    };
    await holds('money.words', 1003, 1500, fc.property(fc.oneof(fc.nat(9_999_999), fc.nat(Number.MAX_SAFE_INTEGER)), fc.integer({ min: 1, max: 99 }), (n, rest) => {
      expect(read(rupeesInWords(n).replace(/ Rupees$/, ''))).toBe(BigInt(n));
      expect(docRupees(BigInt(n) * 100n)).toEqual({ ok: true, rupees: n });
      expect(docRupees(BigInt(n) * 100n + BigInt(rest))).toEqual({ ok: false, code: 'amount_has_paise' });
      const each = exactPerPersonRupees(n, rest);
      if (each !== null) expect(BigInt(each) * BigInt(rest)).toBe(BigInt(n));
    }));
  });
});

const lineArb = (category: (typeof PRICE_CATEGORIES)[number]): fc.Arbitrary<PriceLineInput> =>
  fc.record({ q: fc.nat(8), p: smallPaise, m: fc.bigInt({ min: 0n, max: 900_000n }) })
    .map(({ q, p, m }) => ({ category, quantity: String(q), purchase: text(p), markup: text(m), sale: text(p + m) }));
const linesArb = fc.tuple(lineArb('adult'), lineArb('child_bed'), lineArb('child_no_bed'), lineArb('infant'));

describe('package prices', () => {
  it('the total is the sum of quantity times price; order and empty rows do not change it; the saved shape reads back', async () => {
    await holds('prices.total', 1010, 800, fc.property(linesArb, orderKeys, (lines, keys) => {
      const want = lines.reduce((a, l) => a + BigInt(l.quantity) * BigInt(rupeesToPaise(l.sale)!), 0n);
      const cost = lines.reduce((a, l) => a + BigInt(l.quantity) * BigInt(rupeesToPaise(l.purchase)!), 0n);
      const t = priceTotals(lines);
      expect(t).toMatchObject({ salePaise: want.toString(), purchasePaise: cost.toString(), markupPaise: (want - cost).toString(), incomplete: [] });
      expect(priceTotals(reorder(lines, keys))).toEqual(t);
      expect(priceTotals([...lines, { category: 'infant', quantity: '0', purchase: '', markup: '', sale: '' }])).toEqual(t);
      const saved = priceLinesForSave(lines);
      expect(saved).toBeDefined();
      expect(priceTotals(priceLinesFromSaved(saved))).toEqual(t);
    }));
  });

  it('after any sequence of edits a complete row always satisfies purchase + markup = sale, and typed text is kept', async () => {
    const edit = fc.record({
      field: fc.constantFrom('purchase', 'markup', 'sale'),
      value: fc.oneof(paise.map(text), fc.bigInt({ min: -DEFAULT_MAX_PAISE, max: 0n }).map((p) => paiseToFixedText(p)), wildText(8), fc.constant('')),
    });
    await holds('prices.edits', 1011, 1500, fc.property(fc.array(edit, { minLength: 1, maxLength: 10 }), (edits) => {
      let row: PriceLineInput = { category: 'adult', quantity: '1', purchase: '', markup: '', sale: '' };
      for (const e of edits) {
        row = editPrice(row, e.field, e.value);
        expect(row[e.field]).toBe(e.value);
        const p = rupeesToPaise(row.purchase);
        const m = rupeesToPaise(row.markup, { signed: true });
        const s = rupeesToPaise(row.sale);
        if (typeof p === 'string' && typeof m === 'string' && typeof s === 'string') expect(BigInt(p) + BigInt(m)).toBe(BigInt(s));
      }
    }));
  });
});

describe('price per service', () => {
  const amount = fc.option(fc.bigInt({ min: -300n, max: 300n }).map((n) => n * 50n), { nil: null });
  it('a row follows owner answer Q1 (cost optional, cost alone refused, never below zero, never over the cap)', async () => {
    const wide = fc.option(fc.oneof(fc.bigInt({ min: 0n, max: 500n }), paise), { nil: null });
    const wideSigned = fc.option(fc.oneof(fc.bigInt({ min: -500n, max: 500n }), fc.bigInt({ min: -DEFAULT_MAX_PAISE, max: DEFAULT_MAX_PAISE })), { nil: null });
    await holds('service.row', 1020, 3000, fc.property(wide, wideSigned, (c, m) => {
      const r = servicePriceRowMath(c === null ? '' : text(c), m === null ? '' : paiseToRupeesText(m.toString()));
      const selling = m === null ? null : (c ?? 0n) + m;
      const ok = c === null && m === null ? null : m === null ? 'markup_needed' : selling! < 0n ? 'selling_negative' : selling! > PRICE_AMOUNT_MAX_PAISE ? 'too_large' : null;
      expect(r.error).toBe(ok);
      expect(r.sellingPaise).toBe(ok === null && selling !== null ? selling.toString() : null);
    }));
  });

  it('discounts: net = gross - discounts, per-service limits, and neither order nor splitting a row changes the result', async () => {
    const rows = fc.array(fc.record({ item: fc.nat(3), quantity: fc.integer({ min: 1, max: 6 }), selling: amount.map((a) => (a === null ? null : a < 0n ? -a : a)) }), { minLength: 1, maxLength: 8 });
    const discounts = fc.uniqueArray(fc.record({ item: fc.nat(4), amount: fc.bigInt({ min: 0n, max: 40_000n }) }), { maxLength: 4, selector: (d) => d.item });
    await holds('service.discounts', 1021, 2000, fc.property(rows, discounts, orderKeys, (rs, ds, keys) => {
      const input = rs.map((r) => ({ itemId: `s${r.item}`, quantity: r.quantity, sellingPaise: r.selling === null ? null : r.selling.toString() }));
      const lines = ds.map((d) => ({ itemId: `s${d.item}`, amountRupees: text(d.amount) }));
      const got = serviceDiscountCheck(input, lines);
      const allPriced = rs.every((r) => r.selling !== null);
      const gross = rs.reduce((a, r) => a + BigInt(r.quantity) * (r.selling ?? 0n), 0n);
      expect(got.grossPaise).toBe(allPriced ? gross.toString() : null);
      for (const [i, d] of ds.entries()) {
        // The whole amount of a service is still allowed; one paisa more is not.
        const whole = rs.filter((r) => r.item === d.item);
        const top = whole.reduce((a, r) => a + BigInt(r.quantity) * (r.selling ?? 0n), 0n);
        if (whole.length > 0 && top > 0n && whole.every((r) => r.selling !== null)) {
          expect(serviceDiscountCheck(input, [{ itemId: `s${d.item}`, amountRupees: text(top) }]).lines[0]!.error).toBeNull();
          expect(serviceDiscountCheck(input, [{ itemId: `s${d.item}`, amountRupees: text(top + 1n) }]).lines[0]!.error).toBe('more_than_service');
        }
        const own = rs.filter((r) => r.item === d.item);
        const total = own.reduce((a, r) => a + BigInt(r.quantity) * (r.selling ?? 0n), 0n);
        const error = own.length === 0 ? 'unknown_service' : d.amount < 1n ? 'amount_invalid' : own.some((r) => r.selling === null) ? 'service_not_priced' : d.amount > total ? 'more_than_service' : null;
        expect(got.lines[i]!.error).toBe(error);
      }
      if (got.lines.every((l) => l.error === null) && allPriced) expect(BigInt(got.netPaise!)).toBe(gross - ds.reduce((a, d) => a + d.amount, 0n));
      const shuffled = serviceDiscountCheck(reorder(input, keys), lines);
      expect(shuffled).toEqual(got);
      const split = input.flatMap((r) => (r.quantity > 1 ? [{ ...r, quantity: 1 }, { ...r, quantity: r.quantity - 1 }] : [r]));
      expect(serviceDiscountCheck(split, lines)).toEqual(got);
    }));
  });
});

describe('supplier estimates', () => {
  it('hotel and car: linear in nights, rooms and days; a missing needed rate gives no estimate, never zero', async () => {
    const rate = fc.option(fc.bigInt({ min: 0n, max: 9_999_999n }), { nil: null });
    await holds('estimate.hotel-car', 1030, 1500, fc.property(fc.integer({ min: 1, max: 364 }), fc.integer({ min: 1, max: 364 }), fc.nat(9), fc.nat(5), fc.nat(5), rate, rate, rate, (a, b, rooms, beds, noBed, r1, r2, r3) => {
      const s = (x: bigint | null) => (x === null ? null : x.toString());
      const est = (nights: number) => hotelEstimatePaise({ nights, rooms, extraBeds: beds, noBedGuests: noBed, roomRatePaise: s(r1), extraBedRatePaise: s(r2), noBedRatePaise: s(r3) });
      const known = rooms >= 1 && r1 !== null && (beds === 0 || r2 !== null) && (noBed === 0 || r3 !== null);
      const night = BigInt(rooms) * (r1 ?? 0n) + BigInt(beds) * (r2 ?? 0n) + BigInt(noBed) * (r3 ?? 0n);
      expect(est(a)).toBe(known ? (BigInt(a) * night).toString() : null);
      if (known && a + b <= 365) expect(BigInt(est(a)!) + BigInt(est(b)!)).toBe(BigInt(est(a + b)!));
      expect(carEstimatePaise(rooms, s(r1), a)).toBe(rooms >= 1 && r1 !== null ? (BigInt(rooms) * r1 * BigInt(a)).toString() : null);
    }));
  });

  it('flights: the all-flights total is the sum of each flight, whatever the order and whoever flies where', async () => {
    const types = ['adult', 'child', 'infant'] as const;
    const people = fc.array(fc.constantFrom(...types), { minLength: 1, maxLength: 7 });
    const flight = fc.record({ on: fc.array(fc.boolean(), { minLength: 7, maxLength: 7 }), fares: fc.tuple(smallPaise, smallPaise, smallPaise) });
    await holds('estimate.flights', 1031, 1000, fc.property(people, fc.array(flight, { minLength: 1, maxLength: 5 }), orderKeys, (who, flights, keys) => {
      const rows = flights.map((f, i) => ({
        label: `Flight ${i + 1}`,
        fares: { fareAdultPaise: f.fares[0].toString(), fareChildPaise: f.fares[1].toString(), fareInfantPaise: f.fares[2].toString() },
        travellers: who.flatMap((type, seq) => (f.on[seq] ? [{ seq, type }] : [])),
      }));
      const each = rows.map((r) => {
        const n = (t: string) => r.travellers.filter((x) => x.type === t).length;
        return flightFareEstimatePaise({ ...r.fares, counts: { adult: n('adult'), child: n('child'), infant: n('infant') } });
      });
      const sum = flightFareSummary(rows, null);
      const anyone = rows.some((r) => r.travellers.length > 0);
      expect(sum.allFlightsPaise).toBe(anyone ? each.reduce((a, x) => a + BigInt(x ?? '0'), 0n).toString() : null);
      expect(flightFareSummary(reorder(rows, keys), null).allFlightsPaise).toBe(sum.allFlightsPaise);
    }));
  });
});

describe('dues of a payment plan', () => {
  it('money is never lost or invented; order, equal-date splits and extra money behave', async () => {
    const plan = fc.array(fc.record({ amount: fc.bigInt({ min: 1n, max: 900n }), due: isoDay('2026-12-01', '2026-12-31') }), { maxLength: 8 });
    await holds('dues.plan', 1040, 2000, fc.property(plan, fc.bigInt({ min: -500n, max: 6000n }), fc.bigInt({ min: 0n, max: 700n }), orderKeys, (rows, money, more, keys) => {
      const today = '2026-12-15';
      const total = rows.reduce((a, r) => a + r.amount, 0n);
      const instalments = rows.map((r, i) => ({ seq: i + 1, dueDate: r.due, amountPaise: r.amount.toString() }));
      const run = (m: bigint, list = instalments) => computeDues({ totalPaise: total.toString(), moneyPaise: m.toString(), instalments: list, today });
      const got = run(money);
      const held = money > 0n ? money : 0n;
      const sum = (f: (i: (typeof got.instalments)[number]) => string) => got.instalments.reduce((a, i) => a + BigInt(f(i)), 0n);
      expect(sum((i) => i.coveredPaise)).toBe(held < total ? held : total);
      expect(BigInt(got.balancePaise) - BigInt(got.creditPaise)).toBe(total - held);
      expect(sum((i) => i.openPaise)).toBe(BigInt(got.balancePaise));
      const due = got.instalments.filter((i) => i.dueDate < today).reduce((a, i) => a + BigInt(i.openPaise), 0n);
      expect(BigInt(got.overduePaise)).toBe(due);
      expect(run(money, reorder(instalments, keys))).toEqual(got);
      // One instalment split in two on the same date changes no total.
      const split = instalments.flatMap((i) => (BigInt(i.amountPaise) > 1n
        ? [{ ...i, seq: i.seq * 2 - 1, amountPaise: '1' }, { ...i, seq: i.seq * 2, amountPaise: (BigInt(i.amountPaise) - 1n).toString() }] : [{ ...i, seq: i.seq * 2 }]));
      const s = run(money, split);
      expect([s.status, s.balancePaise, s.overduePaise, s.dueNowPaise, s.nextDue?.date]).toEqual([got.status, got.balancePaise, got.overduePaise, got.dueNowPaise, got.nextDue?.date]);
      // More money never increases what is owed.
      const richer = run(held + more);
      expect(BigInt(richer.balancePaise) <= BigInt(got.balancePaise) && BigInt(richer.overduePaise) <= BigInt(got.overduePaise)).toBe(true);
    }));
  });
});
