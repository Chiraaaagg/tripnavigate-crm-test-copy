import { describe, expect, it } from 'vitest';
import {
  SERVICE_DISCOUNT_ERROR_TEXT,
  SERVICE_PRICE_ROW_ERROR_TEXT,
  SERVICE_PRICE_STATE_TEXT,
  serviceDiscountAmountField,
  serviceDiscountCheck,
  serviceDiscountItemField,
  serviceLineTotalPaise,
  servicePriceBelowCost,
  servicePriceCostField,
  servicePriceMarkupField,
  servicePriceRowMath,
  servicePriceStateText,
  wordList,
} from '@/modules/fulfilment/booking-form-model';
import { PRICE_BASES, type ServicePriceState } from '@/modules/fulfilment/service-prices';

/*
 * Price per service (issues batch 6, items 09 and 10): the row and discount
 * arithmetic the card shows before saving (booking-form-model.ts). It mirrors
 * booking_service_prices_save (20261221000220): whole paise as decimal
 * strings, BigInt only, no float. Synthetic amounts only.
 */

const HOTEL = '33333333-3333-4333-8333-333333333331';
const ACT = '33333333-3333-4333-8333-333333333332';

describe('servicePriceRowMath', () => {
  it('empty row: not priced yet, no error', () => {
    expect(servicePriceRowMath('', '')).toEqual({ costPaise: null, markupPaise: null, sellingPaise: null, error: null });
    expect(servicePriceRowMath(undefined, null)).toEqual({ costPaise: null, markupPaise: null, sellingPaise: null, error: null });
  });

  it('markup alone is the selling price (owner Q1: no cost kept)', () => {
    expect(servicePriceRowMath('', '77,777')).toEqual({ costPaise: null, markupPaise: '7777700', sellingPaise: '7777700', error: null });
    expect(servicePriceRowMath(' ', '0')).toEqual({ costPaise: null, markupPaise: '0', sellingPaise: '0', error: null });
  });

  it('cost + markup: selling = cost + markup, exact in paise; a negative markup is allowed down to zero', () => {
    expect(servicePriceRowMath('12000.50', '2000.25')).toEqual({ costPaise: '1200050', markupPaise: '200025', sellingPaise: '1400075', error: null });
    expect(servicePriceRowMath('4000', '-667')).toEqual({ costPaise: '400000', markupPaise: '-66700', sellingPaise: '333300', error: null });
    expect(servicePriceRowMath('100', '-100').sellingPaise).toBe('0');
    expect(servicePriceRowMath('0.10', '0.20').sellingPaise).toBe('30');
  });

  it('refusals: cost alone, invalid text, below zero, over the maximum', () => {
    expect(servicePriceRowMath('100', '').error).toBe('markup_needed');
    expect(servicePriceRowMath('abc', '1').error).toBe('cost_invalid');
    expect(servicePriceRowMath('-1', '1').error).toBe('cost_invalid');
    expect(servicePriceRowMath('1', '1.001').error).toBe('markup_invalid');
    expect(servicePriceRowMath('', '-1').error).toBe('selling_negative');
    expect(servicePriceRowMath('100', '-100.01').error).toBe('selling_negative');
    expect(servicePriceRowMath('999999999.99', '0.01').error).toBe('too_large');
    expect(servicePriceRowMath('1e3', '1').error).toBe('cost_invalid');
    for (const k of Object.keys(SERVICE_PRICE_ROW_ERROR_TEXT)) expect(SERVICE_PRICE_ROW_ERROR_TEXT[k as keyof typeof SERVICE_PRICE_ROW_ERROR_TEXT]).not.toMatch(/—/);
  });

  it('below cost only when a cost is typed and the markup is negative', () => {
    expect(servicePriceBelowCost({ costPaise: '400000', markupPaise: '-1' })).toBe(true);
    expect(servicePriceBelowCost({ costPaise: '400000', markupPaise: '0' })).toBe(false);
    expect(servicePriceBelowCost({ costPaise: null, markupPaise: '-1' })).toBe(false);
    expect(servicePriceBelowCost({ costPaise: '1', markupPaise: null })).toBe(false);
  });

  it('line total = selling x quantity; null when not priced or a bad quantity', () => {
    expect(serviceLineTotalPaise('333300', 4)).toBe('1333200');
    expect(serviceLineTotalPaise('99999999999', 100)).toBe('9999999999900');
    expect(serviceLineTotalPaise(null, 4)).toBeNull();
    expect(serviceLineTotalPaise('1', 1.5)).toBeNull();
    expect(serviceLineTotalPaise('1', -1)).toBeNull();
  });
});

describe('serviceDiscountCheck', () => {
  const rows = [
    { itemId: HOTEL, quantity: 1, sellingPaise: '7777700' },
    { itemId: ACT, quantity: 3, sellingPaise: '333300' },
    { itemId: ACT, quantity: 1, sellingPaise: '200000' },
  ];

  it('gross, discount and net in exact paise', () => {
    const r = serviceDiscountCheck(rows, [{ itemId: HOTEL, amountRupees: '11,111' }]);
    expect(r.lines).toEqual([{ itemId: HOTEL, amountPaise: '1111100', error: null }]);
    expect(r.grossPaise).toBe(String(7777700 + 3 * 333300 + 200000));
    expect(r.discountPaise).toBe('1111100');
    expect(r.netPaise).toBe(String(7777700 + 3 * 333300 + 200000 - 1111100));
    expect(r.totalNotAboveZero).toBe(false);
  });

  it('one line per service; amount above zero; not above the service; a known service', () => {
    const r = serviceDiscountCheck(rows, [
      { itemId: HOTEL, amountRupees: '1' },
      { itemId: HOTEL, amountRupees: '2' },
      { itemId: ACT, amountRupees: '12000.01' },
      { itemId: 'x', amountRupees: '1' },
    ]);
    expect(r.lines.map((l) => l.error)).toEqual([null, 'duplicate_service', 'more_than_service', 'unknown_service']);
    expect(serviceDiscountCheck(rows, [{ itemId: ACT, amountRupees: '0' }]).lines[0]!.error).toBe('amount_invalid');
    expect(serviceDiscountCheck(rows, [{ itemId: ACT, amountRupees: '' }]).lines[0]!.error).toBe('amount_invalid');
    expect(serviceDiscountCheck(rows, [{ itemId: ACT, amountRupees: '11999' }]).lines[0]!.error).toBeNull();
  });

  it('a service not fully priced takes no discount; totals stay unknown until every row is priced', () => {
    const partial = [{ itemId: HOTEL, quantity: 1, sellingPaise: '7777700' }, { itemId: ACT, quantity: 3, sellingPaise: null }];
    const r = serviceDiscountCheck(partial, [{ itemId: ACT, amountRupees: '1' }, { itemId: HOTEL, amountRupees: '1' }]);
    expect(r.lines.map((l) => l.error)).toEqual(['service_not_priced', null]);
    expect(r.grossPaise).toBeNull();
    expect(r.netPaise).toBeNull();
    expect(r.totalNotAboveZero).toBe(false);
  });

  it('the Deal total after discounts must stay above zero', () => {
    const one = [{ itemId: HOTEL, quantity: 1, sellingPaise: '100' }];
    expect(serviceDiscountCheck(one, [{ itemId: HOTEL, amountRupees: '1' }]).totalNotAboveZero).toBe(true);
    expect(serviceDiscountCheck(one, [{ itemId: HOTEL, amountRupees: '0.99' }]).totalNotAboveZero).toBe(false);
    expect(serviceDiscountCheck(one, []).totalNotAboveZero).toBe(false);
    expect(SERVICE_DISCOUNT_ERROR_TEXT.total_not_above_zero).toMatch(/nothing to pay/);
  });
});

describe('texts and field names', () => {
  it('every card state has plain words', () => {
    const states: ServicePriceState[] = ['not_used', 'no_services', 'participants_missing', 'missing', 'out_of_date', 'discount_too_high', 'complete'];
    for (const s of states) expect(servicePriceStateText(s)).toBe(SERVICE_PRICE_STATE_TEXT[s]);
    expect(Object.keys(SERVICE_PRICE_STATE_TEXT).sort()).toEqual([...states].sort());
  });

  it('wordList joins with commas and "and", without repeats', () => {
    expect(wordList([])).toBe('');
    expect(wordList(['Hotel 1'])).toBe('Hotel 1');
    expect(wordList(['Hotel 1', 'Flight 1'])).toBe('Hotel 1 and Flight 1');
    expect(wordList(['Hotel 1', 'Car 1', 'Flight 1', 'Car 1'])).toBe('Hotel 1, Car 1 and Flight 1');
  });

  it('field names are the ones the save action reads', () => {
    expect(servicePriceCostField(HOTEL, 'service')).toBe(`costRupees[${HOTEL}.service]`);
    expect(servicePriceMarkupField(ACT, 'child')).toBe(`markupRupees[${ACT}.child]`);
    expect(serviceDiscountItemField(0)).toBe('discountItemId[0]');
    expect(serviceDiscountAmountField(3)).toBe('discountRupees[3]');
    expect(PRICE_BASES).toEqual(['service', 'adult', 'child', 'infant']);
  });
});
