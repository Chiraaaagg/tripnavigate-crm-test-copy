import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PU2_TEXT, type SupplierChoice } from '@/modules/procurement/contracts';
import { supplierChoices } from '@/modules/procurement/dto';
import type { SupplierRecord } from '@/modules/procurement/commands';
import type { CatalogueHotelOption } from '@/views/suppliers/types';
import {
  matchSuppliers,
  pickAfterTyping,
  pickerOptionDetail,
  pickerOptionText,
  pickerSearch,
  PICKER_HOTEL_CAP,
  PICKER_SUPPLIER_CAP,
  SupplierPicker,
  textForPick,
} from '@/views/purchase/supplier-picker';

/**
 * Issues batch 2 (PU2), item 16: "Supplier or hotel". One type-ahead over
 * every active supplier that is not flight-only (no service type or city
 * filter) and, on a hotel task, the hotel list. Sellers of the booked hotel
 * come first. Synthetic names only.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const sup = (n: number, name: string, city: string | null = null): SupplierChoice => ({ supplierId: id(n), name, verificationStatus: 'unverified', email: null, city });
const hotel = (n: number, name: string, city = 'Jodhpur', area: string | null = null, category: string | null = null): CatalogueHotelOption => ({ hotelId: id(900 + n), name, city, area, category });

const SUPPLIERS = [sup(1, 'Zeta Synthetic Travels', 'Udaipur'), sup(2, 'Alpha Synthetic Stays', 'Jodhpur'), sup(3, 'Mid Synthetic Coaches', null), sup(4, 'Beta Fort Partners', 'Jaipur')];

describe('matchSuppliers', () => {
  it('lists the first group first, then the others by name', () => {
    const { items, more } = matchSuppliers('', SUPPLIERS, [id(1)]);
    expect(items.map((i) => i.supplier.name)).toEqual(['Zeta Synthetic Travels', 'Alpha Synthetic Stays', 'Beta Fort Partners', 'Mid Synthetic Coaches']);
    expect(items[0]!.first).toBe(true);
    expect(items.slice(1).every((i) => !i.first)).toBe(true);
    expect(more).toBe(false);
  });

  it('matches the name or the city, ignoring case', () => {
    expect(matchSuppliers('FORT', SUPPLIERS, []).items.map((i) => i.supplier.supplierId)).toEqual([id(4)]);
    expect(matchSuppliers('jodh', SUPPLIERS, []).items.map((i) => i.supplier.supplierId)).toEqual([id(2)]);
    expect(matchSuppliers('synthetic', SUPPLIERS, []).items).toHaveLength(3);
    expect(matchSuppliers('nothing like it', SUPPLIERS, []).items).toEqual([]);
  });

  it('shows at most 30 suppliers', () => {
    const many = Array.from({ length: 300 }, (_, i) => sup(100 + i, `Synthetic Supplier ${String(i).padStart(3, '0')}`));
    const { items, more } = matchSuppliers('', many, []);
    expect(items).toHaveLength(PICKER_SUPPLIER_CAP);
    expect(PICKER_SUPPLIER_CAP).toBe(30);
    expect(more).toBe(true);
  });
});

describe('pickerSearch', () => {
  const hotels = Array.from({ length: 14 }, (_, i) => hotel(i, `Synthetic Haveli ${i}`, 'Jodhpur', i === 0 ? 'Old City' : null, i === 0 ? '4 star' : null));
  const searchHotels = vi.fn(async (_q: string) => ({ ok: true as const, items: hotels, more: false }));

  it('adds hotels only from 2 letters on, and at most 10', async () => {
    const one = await pickerSearch('a', { suppliers: SUPPLIERS, firstIds: [], searchHotels });
    expect(searchHotels).not.toHaveBeenCalled();
    expect(one.ok && one.items.every((i) => i.type === 'supplier')).toBe(true);
    const two = await pickerSearch('sy', { suppliers: SUPPLIERS, firstIds: [], searchHotels });
    expect(searchHotels).toHaveBeenCalledWith('sy');
    const hotelItems = two.ok ? two.items.filter((i) => i.type === 'hotel') : [];
    expect(hotelItems).toHaveLength(PICKER_HOTEL_CAP);
    expect(PICKER_HOTEL_CAP).toBe(10);
    expect(two.ok && two.more).toBe(true);
  });

  it('puts one heading on the first option of each group', async () => {
    const r = await pickerSearch('sy', { suppliers: SUPPLIERS, firstIds: [id(1)], searchHotels });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const headings = r.items.filter((i) => i.heading).map((i) => i.heading);
    expect(headings).toEqual([PU2_TEXT.groupFirst, PU2_TEXT.groupSuppliers, PU2_TEXT.groupHotels]);
    expect(r.items[0]!.heading).toBe('Sell this hotel');
  });

  it('a plain supplier list (transfer, e-mail panel) has no headings', async () => {
    const r = await pickerSearch('', { suppliers: SUPPLIERS, firstIds: [] });
    expect(r.ok && r.items.every((i) => i.heading === null)).toBe(true);
  });

  it('a failed hotel search still lists the suppliers; with none it says so', async () => {
    const failing = async () => ({ ok: false as const, message: 'Search did not work.' });
    const r = await pickerSearch('synthetic', { suppliers: SUPPLIERS, firstIds: [], searchHotels: failing });
    expect(r.ok && r.items.length).toBe(3);
    expect(await pickerSearch('zz', { suppliers: SUPPLIERS, firstIds: [], searchHotels: failing })).toEqual({ ok: false, message: 'Search did not work.' });
  });

  it('option lines: supplier and hotel detail, and what a screen reader hears', () => {
    expect(pickerOptionDetail({ type: 'supplier', group: 'suppliers', heading: null, supplier: sup(2, 'Alpha Synthetic Stays', 'Jodhpur') })).toBe('Supplier · Jodhpur');
    expect(pickerOptionDetail({ type: 'supplier', group: 'suppliers', heading: null, supplier: sup(3, 'Mid', null) })).toBe('Supplier');
    expect(pickerOptionDetail({ type: 'hotel', group: 'hotels', heading: null, hotel: hotel(0, 'Synthetic Haveli', 'Jodhpur', 'Old City', '4 star') })).toBe('Hotel · Jodhpur · Old City · 4 star');
    expect(pickerOptionText({ type: 'supplier', group: 'first', heading: 'Sell this hotel', supplier: sup(2, 'Alpha Synthetic Stays', 'Jodhpur') })).toBe(
      'Alpha Synthetic Stays, Supplier · Jodhpur. Sell this hotel.',
    );
  });
});

describe('the pick', () => {
  it('typing after a pick clears it', () => {
    expect(pickAfterTyping({ supplierId: id(1) })).toBeNull();
    expect(pickAfterTyping({ hotelId: id(901) })).toBeNull();
  });

  it('a preselected supplier shows its name; a hotel or nothing keeps the typed text', () => {
    expect(textForPick({ supplierId: id(2) }, SUPPLIERS)).toBe('Alpha Synthetic Stays');
    expect(textForPick({ hotelId: id(901) }, SUPPLIERS)).toBeNull();
    expect(textForPick(null, SUPPLIERS)).toBeNull();
  });

  it('renders only the unnamed text box (the caller writes the hidden id)', () => {
    const html = renderToStaticMarkup(createElement(SupplierPicker, { id: 'p', suppliers: SUPPLIERS, firstIds: [], value: { supplierId: id(2) }, onChange: () => {} }));
    expect(html).toContain('role="combobox"');
    expect(html).toContain('value="Alpha Synthetic Stays"');
    expect(html).toContain(`placeholder="${PU2_TEXT.pickerPlaceholder}"`);
    expect(html).not.toMatch(/name="/);
    expect(html).toContain('href="/app/purchase/suppliers"');
  });
});

describe('supplier choices for the task page (owner Q5)', () => {
  const record = (n: number, name: string, serviceTypes: SupplierRecord['serviceTypes'], status: 'active' | 'archived' = 'active', city: string | null = null): SupplierRecord => ({
    supplierId: id(n),
    legalEntityId: id(500),
    name,
    serviceTypes,
    city,
    contactName: null,
    contactPhone: null,
    contactEmail: `desk${n}@synthetic.example`,
    paymentTerms: null,
    verificationStatus: 'unverified',
    verifiedAt: null,
    verifiedByName: null,
    status,
    rowVersion: 1,
    updatedAt: '2026-12-16T05:00:00Z',
  });

  it('lists every active supplier of any service type and city, sorted by name; leaves out archived and flight-only', () => {
    const out = supplierChoices([
      record(1, 'Synthetic Coaches', ['transfer'], 'active', 'Jaipur'),
      record(2, 'Archived Synthetic', ['hotel'], 'archived'),
      record(3, 'Flight Only Synthetic', []),
      record(4, 'A Synthetic Hotel', ['hotel'], 'active', 'Jodhpur'),
    ]);
    expect(out).toEqual([
      { supplierId: id(4), name: 'A Synthetic Hotel', verificationStatus: 'unverified', email: 'desk4@synthetic.example', city: 'Jodhpur' },
      { supplierId: id(1), name: 'Synthetic Coaches', verificationStatus: 'unverified', email: 'desk1@synthetic.example', city: 'Jaipur' },
    ]);
  });
});
