import { describe, expect, it } from 'vitest';
import type { BookingFormServiceItemView } from '@/modules/fulfilment/booking-form-contract';
import type { BookingFormChecklistItem } from '@/modules/fulfilment/booking-form-vm';
import type { ServicePriceRow, ServicePricesCard } from '@/modules/fulfilment/service-prices';
import { sentLine } from '@/views/customer-messages/deal-vouchers';
import { readyBucket, readyItems } from '@/views/booking-form/ready-list';
import {
  SP_TEXT,
  rowKey,
  spBlocks,
  spColumnHeads,
  spDiscountHint,
  spFieldName,
  spGap,
  spInitial,
  spNames,
  spPostedCost,
  spRowLabel,
  spTotals,
  spWorkRows,
  type SpValues,
} from '@/views/booking-form/service-prices-card';
import { discountName, rowNames, serviceLabel } from '@/views/deal-workspace/service-prices-table';

/**
 * Issues batch 6, contract-batch6-billing.md 10.1 and 8.3 (frozen
 * 16 December 2026; owner answers Q1 cost optional, Q2 one discount line per
 * service): the pure helpers behind the Book now "Price per service" card,
 * its "Price for each service" ready row, and the voucher card's sent line.
 * Synthetic values only.
 */

const ID = (n: number) => `i-${n}`;

function row(over: Partial<ServicePriceRow> & Pick<ServicePriceRow, 'itemNo' | 'serviceType'>): ServicePriceRow {
  return {
    itemId: ID(over.itemNo),
    title: 'Sample place',
    basis: 'service',
    quantity: 1,
    costPaise: null,
    markupPaise: null,
    sellingPaise: null,
    lineTotalPaise: null,
    suggestedCostPaise: null,
    stored: false,
    stale: false,
    ...over,
  };
}

function item(itemNo: number, serviceType: BookingFormServiceItemView['serviceType'], facts: Record<string, unknown> = {}, participants = [1, 2]): BookingFormServiceItemView {
  return { itemId: ID(itemNo), itemNo, serviceType, facts, summary: '', participants, locked: false };
}

const HOTEL = row({ itemNo: 1, serviceType: 'hotel', title: 'Sample Hill Resort · Mount Abu', suggestedCostPaise: '1500000' });
const CAR = row({ itemNo: 2, serviceType: 'transfer', title: 'Udaipur to Mount Abu' });
const FLIGHT_A = row({ itemNo: 3, serviceType: 'flight', title: 'DEL to UDR', basis: 'adult', quantity: 2, suggestedCostPaise: '650000' });
const FLIGHT_C = row({ itemNo: 3, serviceType: 'flight', title: 'DEL to UDR', basis: 'child', quantity: 1 });
const FLIGHT2_A = row({ itemNo: 4, serviceType: 'flight', title: 'UDR to DEL', basis: 'adult', quantity: 2 });

const ITEMS = [item(1, 'hotel', { checkIn: '2026-12-20', checkOut: '2026-12-22' }), item(2, 'transfer'), item(3, 'flight'), item(4, 'flight')];
const card = (rows: ServicePriceRow[], over: Partial<ServicePricesCard> = {}): ServicePricesCard => ({
  versionId: 'v',
  versionNo: 1,
  rowVersion: 3,
  model: 2,
  editable: true,
  state: 'missing',
  sellingTotalPaise: null,
  rows,
  staleRows: [],
  belowCostItemNos: [],
  discounts: [],
  grossTotalPaise: null,
  discountTotalPaise: '0',
  ...over,
});

function typed(rows: ServicePriceRow[], t: Record<string, [string, string]>, discounts: SpValues['discounts'] = []): SpValues {
  const v = spInitial(card(rows));
  for (const [k, [cost, markup]] of Object.entries(t)) v.rows[k] = { cost, markup };
  return { ...v, discounts };
}

function work(rows: ServicePriceRow[], values: SpValues, items = ITEMS) {
  const names = spNames(items, rows);
  const w = spWorkRows(card(rows), values, names);
  const blocks = spBlocks(card(rows), w, items, names);
  return { names, w, blocks, totals: spTotals(w, blocks, values) };
}

describe('service names (numbered within each type, as the booking form does)', () => {
  it('numbers hotels, cars and flights separately', () => {
    const names = spNames(ITEMS);
    expect([1, 2, 3, 4].map((n) => names.get(n))).toEqual(['Hotel 1', 'Car 1', 'Flight 1', 'Flight 2']);
  });
  it('the read-only table numbers from its rows, and the discount line follows', () => {
    const prices = card([HOTEL, CAR, FLIGHT_A, FLIGHT2_A]);
    expect(rowNames(prices).get(4)).toBe('Flight 2');
    expect(serviceLabel(FLIGHT2_A, rowNames(prices).get(4))).toBe('Flight 2 · UDR to DEL');
    expect(discountName(prices, { itemId: ID(2), itemNo: 2, title: 'Udaipur to Mount Abu' })).toBe('Car 1');
  });
});

describe('row words (contract 10.1)', () => {
  it('labels rows and columns', () => {
    expect(spRowLabel(HOTEL)).toBe('Whole stay');
    expect(spRowLabel(CAR)).toBe('Whole booking');
    expect(spRowLabel(FLIGHT_A)).toBe('Adult × 2');
    expect(spColumnHeads('service')).toEqual(['Cost', 'Markup', 'Selling price', 'Total']);
    expect(spColumnHeads('adult')).toEqual(['Cost / person', 'Markup / person', 'Selling / person', 'Total']);
  });
  it('names each box for a screen reader', () => {
    const names = spNames(ITEMS);
    expect(spFieldName(HOTEL, 'cost', names)).toBe('Hotel 1, whole stay, cost, rupees');
    expect(spFieldName(FLIGHT_A, 'markup', names)).toBe('Flight 1, adult, markup per person, rupees');
  });
  it('keeps the exact card texts', () => {
    expect(SP_TEXT.noCost).toBe('No cost typed, so the markup is the selling price.');
    expect(SP_TEXT.footnote).toBe('Purchase, Flight and the Visa desk never see these prices.');
    expect(SP_TEXT.flightsSeparate).toBe('Each flight is a separate ticket booking');
    expect(SP_TEXT.readyRow).toBe('Price for each service');
  });
});

describe('what the boxes start with', () => {
  it('suggests the cost on a row not stored yet, markup empty', () => {
    const v = spInitial(card([HOTEL]));
    expect(v.rows[rowKey(HOTEL)]).toEqual({ cost: '15000', markup: '' });
  });
  it('a stored row without a cost shows its selling price as the markup (owner Q1)', () => {
    const stored = { ...CAR, stored: true, sellingPaise: '700000', lineTotalPaise: '700000' };
    expect(spInitial(card([stored])).rows[rowKey(CAR)]).toEqual({ cost: '', markup: '7000' });
  });
  it('an untouched suggested cost with no markup is not posted', () => {
    expect(spPostedCost(HOTEL, { cost: '15000', markup: '' })).toBe('');
    expect(spPostedCost(HOTEL, { cost: '15000', markup: '3000' })).toBe('15000');
    expect(spPostedCost(HOTEL, { cost: '14000', markup: '' })).toBe('14000');
  });
});

describe('row checks', () => {
  it('works out selling and total per row', () => {
    const { w } = work([FLIGHT_A], typed([FLIGHT_A], { [rowKey(FLIGHT_A)]: ['6500', '500'] }));
    expect(w[0]).toMatchObject({ sellingPaise: '700000', linePaise: '1400000', problem: null, below: false });
  });
  it('a cost alone asks for the markup by service name', () => {
    const { w } = work([HOTEL], typed([HOTEL], { [rowKey(HOTEL)]: ['14000', ''] }));
    expect(w[0]!.problem).toBe('Type the markup for Hotel 1.');
  });
  it('a bad amount says how to type it', () => {
    const { w } = work([HOTEL], typed([HOTEL], { [rowKey(HOTEL)]: ['12.345', '1'] }));
    expect(w[0]).toMatchObject({ problem: 'Use rupees, 0 or more, with up to 2 decimals.', problemColumn: 'cost' });
  });
  it('a bad markup keeps the markup words (a markup may be below zero; review minor 2)', () => {
    const { w } = work([HOTEL], typed([HOTEL], { [rowKey(HOTEL)]: ['12000', '1.234'] }));
    expect(w[0]).toMatchObject({ problem: 'Type the markup in rupees, for example 2000 or -500.', problemColumn: 'markup' });
  });
  it('flags below cost without blocking the save', () => {
    const { w, blocks, totals } = work([HOTEL], typed([HOTEL], { [rowKey(HOTEL)]: ['15000', '-1000'] }));
    expect(w[0]).toMatchObject({ below: true, problem: null, sellingPaise: '1400000' });
    expect(spGap(blocks, totals)).toBe('Hotel 1 is priced below its cost');
  });
});

describe('blocks and the ready row (contract 8.3)', () => {
  it('heads a hotel with its nights', () => {
    const { blocks } = work([HOTEL], spInitial(card([HOTEL])));
    expect(blocks[0]!.heading).toBe('Hotel 1 · Sample Hill Resort · Mount Abu · 2 nights');
  });
  it('uses the contract form when the facts name the hotel and the airports (review minor 4)', () => {
    const items = [
      item(1, 'hotel', { hotelName: 'Hilltone', city: 'Mount Abu', checkIn: '2026-12-20', checkOut: '2026-12-22' }),
      item(2, 'transfer'),
      item(3, 'flight', { segments: [{ from: 'JDH', to: 'BOM', date: '2026-12-20' }] }),
    ];
    const { blocks } = work([HOTEL, CAR, FLIGHT_A], spInitial(card([HOTEL, CAR, FLIGHT_A])), items);
    expect(blocks.map((b) => b.heading)).toEqual(['Hotel 1 · Hilltone, Mount Abu · 2 nights', 'Car 1 · Udaipur to Mount Abu', 'Flight 1 · JDH – BOM']);
  });
  it('a per-traveller service with nobody picked comes first in the gap', () => {
    const items = [...ITEMS, item(5, 'activity', {}, [])];
    const { blocks, totals } = work([HOTEL], spInitial(card([HOTEL])), items);
    expect(blocks.find((b) => b.itemNo === 5)?.noTravellers).toBe(true);
    expect(spGap(blocks, totals)).toBe('Choose who takes Activity 1 in Trip and services first');
  });
  it('names the services still to price', () => {
    const rows = [HOTEL, CAR];
    const { blocks, totals } = work(rows, spInitial(card(rows)), ITEMS.slice(0, 2));
    expect(spGap(blocks, totals)).toBe('Add the price for Hotel 1 and Car 1');
  });
  it('asks to check a service whose travellers changed', () => {
    const stale = { ...FLIGHT_A, stale: true };
    const { blocks, totals } = work([stale], typed([stale], { [rowKey(stale)]: ['6500', '500'] }), [item(3, 'flight')]);
    expect(spGap(blocks, totals)).toBe('Check the price again for Flight 1');
  });
  it('is clear once everything is priced', () => {
    const rows = [HOTEL, CAR];
    const { blocks, totals } = work(rows, typed(rows, { [rowKey(HOTEL)]: ['15000', '3000'], [rowKey(CAR)]: ['', '7000'] }), ITEMS.slice(0, 2));
    expect(spGap(blocks, totals)).toBeNull();
    expect(totals.netPaise).toBe('2500000');
  });
});

describe('discounts (owner Q2)', () => {
  const rows = [HOTEL, CAR];
  const priced = { [rowKey(HOTEL)]: ['15000', '3000'] as [string, string], [rowKey(CAR)]: ['', '7000'] as [string, string] };
  it('takes the discount off the Deal total', () => {
    const { totals } = work(rows, typed(rows, priced, [{ key: 'a', itemId: ID(1), amount: '2000' }]), ITEMS.slice(0, 2));
    expect(totals).toMatchObject({ grossPaise: '2500000', discountPaise: '200000', netPaise: '2300000', discountProblems: [] });
  });
  it('refuses a discount above the service price, in the card and the ready row', () => {
    const { blocks, totals } = work(rows, typed(rows, priced, [{ key: 'a', itemId: ID(2), amount: '8000' }]), ITEMS.slice(0, 2));
    expect(totals.discountProblems[0]!.text).toBe('Discount on Car 1 cannot be more than its price of ₹7,000.');
    expect(spGap(blocks, totals)).toBe('The discount on Car 1 is more than its price');
  });
  it('hints which bill the discount lowers', () => {
    const blocks = [
      { serviceType: 'hotel' as const, name: 'Hotel 1' },
      { serviceType: 'flight' as const, name: 'Flight 1' },
    ];
    expect(spDiscountHint(blocks[0], blocks, false)).toBe('This lowers the package bill.');
    expect(spDiscountHint(blocks[1], blocks, false)).toBe('This lowers the bill for Flight 1.');
    expect(spDiscountHint(blocks[0], [blocks[0]!], false)).toBeNull();
  });
});

describe('"Before you submit" row', () => {
  const asChecklist = (xs: Array<Partial<BookingFormChecklistItem>>) => xs as BookingFormChecklistItem[];
  const done = { done: true, why: null };
  const base = { passengers: done, 'id-proofs': done, services: done, 'bill-to': done, 'payment-plan': done, 'customer-ok': done };
  it('shows "Price for each service" in place of "Package price" on a booking priced per service', () => {
    const items = readyItems(asChecklist([]), { ...base, 'service-prices': { done: false, why: 'Add the price for Hotel 1' } });
    expect(items.map((i) => i.key)).toEqual(['passengers', 'id-proofs', 'services', 'service-prices', 'bill-to', 'payment-plan', 'customer-ok']);
    const sp = items.find((i) => i.key === 'service-prices')!;
    expect(sp.label).toBe('Price for each service');
    expect(sp.focusId).toBe('bf-focus-service-prices');
  });
  it('routes the server price rows to it', () => {
    expect(readyBucket({ code: 'price_missing', section: 'price' } as never, true)).toBe('service-prices');
    expect(readyBucket({ code: 'price_missing', section: 'price' } as never)).toBe('package-price');
  });
});

describe('voucher sent line (contract 10.3, lead note 17 December)', () => {
  it('shows the time when the read has one, else nothing', () => {
    expect(sentLine('2026-12-19T05:12:00Z', 'sent')).toBe('Sent by email on 19 Dec, 10:42');
    expect(sentLine(null, 'sent')).toBeNull();
    expect(sentLine(undefined, 'not_sent')).toBeNull();
  });
});
