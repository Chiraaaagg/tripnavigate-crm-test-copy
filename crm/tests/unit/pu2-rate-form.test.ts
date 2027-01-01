import { describe, expect, it } from 'vitest';
import { quoteFields } from '@/modules/procurement/commands';
import { type NightCounts, PU2_TEXT } from '@/modules/procurement/contracts';
import { parseQuoteForm } from '@/modules/procurement/forms';
import { canUsePerNight, paiseToRupeesText, stayBreakdownText, STAY_TOTAL_MAX_PAISE, stayTotalPaise } from '@/views/purchase/purchase-vm';

/**
 * Issues batch 2 (PU2), item 14: the per-night rates of a hotel stay. The
 * form's "Total for the stay" must equal what purchase_quote_add works out
 * for the same inputs: (room × rooms + extra bed × extra beds + child without
 * bed × children without a bed) × nights, in whole paise. The same six input
 * sets are used by tests/db/pu2-quote-night-rates.test.ts. Synthetic data only.
 */

const counts = (rooms: number, nights: number, extraBeds = 0, childrenWithoutBed = 0): NightCounts => ({ rooms, nights, extraBeds, childrenWithoutBed });

/** [name, typed rupees (room, extra bed, child without bed), counts, expected total in paise]. */
const SHARED: Array<[string, { roomRupees: string; extraBedRupees: string; noBedRupees: string }, NightCounts, bigint]> = [
  ['2 rooms, 3 nights, no extras', { roomRupees: '6,000', extraBedRupees: '', noBedRupees: '' }, counts(2, 3), 3_600_000n],
  ['1 room, 1 night (with paise)', { roomRupees: '4500.50', extraBedRupees: '', noBedRupees: '' }, counts(1, 1), 450_050n],
  ['2 rooms, 3 nights, 1 extra bed and 1 child without bed', { roomRupees: '6000', extraBedRupees: '1000', noBedRupees: '500' }, counts(2, 3, 1, 1), 4_050_000n],
  ['extra bed rate 0', { roomRupees: '5000', extraBedRupees: '0', noBedRupees: '' }, counts(1, 2, 1, 0), 1_000_000n],
  ['366 nights', { roomRupees: '100', extraBedRupees: '', noBedRupees: '' }, counts(1, 366), 3_660_000n],
  ['extra bed rate typed with a count of 0 adds nothing', { roomRupees: '5000', extraBedRupees: '1500', noBedRupees: '' }, counts(1, 2, 0, 0), 1_000_000n],
];

/** The database arithmetic of 3.3 point 4, written out independently. */
function databaseTotal(room: bigint, extra: bigint | null, noBed: bigint | null, c: NightCounts): bigint {
  return (room * BigInt(c.rooms) + (extra ?? 0n) * BigInt(c.extraBeds) + (noBed ?? 0n) * BigInt(c.childrenWithoutBed)) * BigInt(c.nights);
}
const paiseOf = (rupees: string): bigint | null => {
  const t = rupees.replace(/,/g, '').trim();
  if (t === '') return null;
  const [w, f = ''] = t.split('.');
  return BigInt(w!) * 100n + BigInt(f.padEnd(2, '0'));
};

describe('stayTotalPaise equals the database total', () => {
  it.each(SHARED)('%s', (_name, input, c, expected) => {
    const result = stayTotalPaise(input, c);
    expect(result).toMatchObject({ ok: true, paise: expected });
    expect(databaseTotal(paiseOf(input.roomRupees)!, paiseOf(input.extraBedRupees), paiseOf(input.noBedRupees), c)).toBe(expected);
    if (result.ok) expect(result.parts.room + result.parts.extraBed + result.parts.noBed).toBe(result.paise);
  });

  it('the room rate is required and above 0', () => {
    expect(stayTotalPaise({ roomRupees: '', extraBedRupees: '', noBedRupees: '' }, counts(1, 1))).toEqual({ ok: false, field: 'room' });
    expect(stayTotalPaise({ roomRupees: '0', extraBedRupees: '', noBedRupees: '' }, counts(1, 1))).toEqual({ ok: false, field: 'room' });
    expect(stayTotalPaise({ roomRupees: 'abc', extraBedRupees: '', noBedRupees: '' }, counts(1, 1))).toEqual({ ok: false, field: 'room' });
  });

  it('an empty extra bed or no-bed rate is refused only when its count is above 0', () => {
    expect(stayTotalPaise({ roomRupees: '5000', extraBedRupees: '', noBedRupees: '' }, counts(1, 1, 1, 0))).toEqual({ ok: false, field: 'extraBed' });
    expect(stayTotalPaise({ roomRupees: '5000', extraBedRupees: '0', noBedRupees: '' }, counts(1, 1, 1, 2))).toEqual({ ok: false, field: 'noBed' });
    expect(stayTotalPaise({ roomRupees: '5000', extraBedRupees: '', noBedRupees: '' }, counts(1, 1, 0, 0))).toMatchObject({ ok: true, paise: 500_000n });
    expect(stayTotalPaise({ roomRupees: '5000', extraBedRupees: '-1', noBedRupees: '' }, counts(1, 1))).toEqual({ ok: false, field: 'extraBed' });
  });

  it('a total above the 10-digit rupee limit is refused as the total, like the database', () => {
    expect(STAY_TOTAL_MAX_PAISE).toBe(999_999_999_999n);
    expect(stayTotalPaise({ roomRupees: '9999999999', extraBedRupees: '', noBedRupees: '' }, counts(2, 1))).toEqual({ ok: false, field: 'total' });
    expect(stayTotalPaise({ roomRupees: '100', extraBedRupees: '', noBedRupees: '' }, counts(1, 0))).toEqual({ ok: false, field: 'total' });
  });

  it('the worked-out line leaves out parts with a count of 0', () => {
    expect(stayBreakdownText({ roomRupees: '6000', extraBedRupees: '1000', noBedRupees: '0' }, counts(2, 3, 1, 0))).toBe('(₹6,000 × 2 rooms + ₹1,000 × 1 extra bed) × 3 nights');
    expect(stayBreakdownText({ roomRupees: '6000', extraBedRupees: '1000', noBedRupees: '0' }, counts(1, 1, 2, 3))).toBe(
      '(₹6,000 × 1 room + ₹1,000 × 2 extra beds + ₹0 × 3 children without a bed) × 1 night',
    );
    expect(stayBreakdownText({ roomRupees: '', extraBedRupees: '', noBedRupees: '' }, counts(1, 1))).toBeNull();
    expect(PU2_TEXT.totalLine('₹36,000')).toBe('Total for the stay: ₹36,000');
  });

  it('per-night mode needs at least 1 room and 1 night; the hidden total is rupees text', () => {
    expect(canUsePerNight(counts(1, 1))).toBe(true);
    expect(canUsePerNight(counts(0, 3))).toBe(false);
    expect(canUsePerNight(counts(2, 0))).toBe(false);
    expect(canUsePerNight(null)).toBe(false);
    expect(paiseToRupeesText(3_600_000n)).toBe('36000.00');
    expect(paiseToRupeesText(450_050n)).toBe('4500.50');
  });
});

const S = '33333333-3333-4333-8333-333333333333';
const H = '55555555-5555-4555-8555-555555555555';

function form(entries: Array<[string, string]>): FormData {
  const f = new FormData();
  for (const [k, v] of entries) f.append(k, v);
  return f;
}

describe('parseQuoteForm (PU2)', () => {
  it('per night: the rates become paise and the shown total is sent', () => {
    const parsed = parseQuoteForm(
      form([
        ['supplierId', S],
        ['hotelName', 'Synthetic Hotel'],
        ['roomNightRupees', '6,000'],
        ['extraBedNightRupees', '0'],
        ['noBedNightRupees', ''],
        ['quotedCostRupees', '36000.00'],
      ]),
    );
    expect(parsed).toMatchObject({ ok: true, value: { supplierId: S, quotedCostPaise: '3600000', roomNightPaise: '600000', extraBedNightPaise: '0', noBedNightPaise: null } });
  });

  it('per night: a room rate of 0 is refused; the total may be left to the database', () => {
    expect(parseQuoteForm(form([['supplierId', S], ['hotelName', 'H'], ['roomNightRupees', '0']])).ok).toBe(false);
    expect(parseQuoteForm(form([['supplierId', S], ['hotelName', 'H'], ['roomNightRupees', '100']]))).toMatchObject({ ok: true, value: { quotedCostPaise: null, roomNightPaise: '10000' } });
  });

  it('lump sum: today’s rule, no per-night keys', () => {
    const parsed = parseQuoteForm(form([['supplierId', S], ['hotelName', 'H'], ['quotedCostRupees', '42,000']]));
    expect(parsed).toMatchObject({ ok: true, value: { supplierId: S, quotedCostPaise: '4200000' } });
    expect(parsed.ok && 'roomNightPaise' in parsed.value).toBe(false);
    expect(parseQuoteForm(form([['supplierId', S], ['hotelName', 'H'], ['quotedCostRupees', '']])).ok).toBe(false);
    // Extra bed or no-bed rates without a room rate are refused.
    expect(parseQuoteForm(form([['supplierId', S], ['hotelName', 'H'], ['quotedCostRupees', '100'], ['extraBedNightRupees', '10']])).ok).toBe(false);
  });

  it('hotel as supplier: supplierHotelId instead of supplierId', () => {
    expect(parseQuoteForm(form([['supplierHotelId', H], ['hotelName', 'H'], ['quotedCostRupees', '100']]))).toMatchObject({ ok: true, value: { supplierId: null, supplierHotelId: H } });
  });

  it('both ids, neither id, or a malformed id are refused', () => {
    expect(parseQuoteForm(form([['supplierId', S], ['supplierHotelId', H], ['hotelName', 'H'], ['quotedCostRupees', '100']])).ok).toBe(false);
    expect(parseQuoteForm(form([['hotelName', 'H'], ['quotedCostRupees', '100']])).ok).toBe(false);
    expect(parseQuoteForm(form([['supplierHotelId', 'not-an-id'], ['hotelName', 'H'], ['quotedCostRupees', '100']])).ok).toBe(false);
  });

  it('the call sends each new key only when set (a typed 0 rate is sent)', () => {
    const lump = quoteFields({ supplierId: S, hotelName: 'H', roomType: null, mealPlan: null, quotedCostPaise: '100', holdUntil: null, cancellationTerms: null });
    expect(lump).toEqual({ supplierId: S, hotelName: 'H', roomType: null, mealPlan: null, quotedCostPaise: '100', holdUntil: null, cancellationTerms: null });
    const night = quoteFields({
      supplierId: null,
      supplierHotelId: H,
      hotelName: 'H',
      roomType: null,
      mealPlan: null,
      quotedCostPaise: null,
      holdUntil: null,
      cancellationTerms: null,
      roomNightPaise: '600000',
      extraBedNightPaise: '0',
      noBedNightPaise: null,
    });
    expect(night).toEqual({ supplierHotelId: H, hotelName: 'H', roomType: null, mealPlan: null, holdUntil: null, cancellationTerms: null, roomNightPaise: '600000', extraBedNightPaise: '0' });
  });
});
