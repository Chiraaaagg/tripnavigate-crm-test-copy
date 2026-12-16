import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { billToFromParty } from '@/views/booking-form/bill-to-card';
import { CITY_FIELD_TEXT, CityField } from '@/views/booking-form/city-field';
import { ROOM_CATEGORIES, roomCategoryOptions } from '@/views/booking-form/hotel-editor';
import { emptyParty, PartyFields } from '@/views/booking-form/party-fields';
import type { PartyOption } from '@/views/booking-form/vn-types';

/*
 * Batch 4 (BN3, items 01, 03 and 11): Room category is a list, still
 * optional, and keeps a stored value that is not in it; City is a search box
 * whose value is the text as typed, so a stored city that is not in the list
 * shows and posts unchanged; a stored customer still fills city and state
 * independently. Made-up values only.
 */

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const noop = () => {};

describe('Room category list (item 03)', () => {
  it('offers Choose, then exactly the eight categories in order', () => {
    expect(ROOM_CATEGORIES).toEqual(['Standard', 'Deluxe', 'Super Deluxe', 'Premium', 'Suite', 'Villa', 'Tent or Camp', 'Other']);
    expect(roomCategoryOptions('')).toEqual([{ value: '', label: 'Choose' }, ...ROOM_CATEGORIES.map((c) => ({ value: c, label: c }))]);
    expect(roomCategoryOptions('Deluxe')).toHaveLength(9);
  });

  it('a stored "Sea view" is offered last and kept as the value', () => {
    const options = roomCategoryOptions('Sea view');
    expect(options).toHaveLength(10);
    expect(options.at(-1)).toEqual({ value: 'Sea view', label: 'Sea view' });
    expect(options.filter((o) => o.value === 'Sea view')).toHaveLength(1);
  });
});

describe('City search box (items 01 and 11)', () => {
  it('a stored city not in the list is shown and posted exactly as typed', () => {
    const out = html(createElement(CityField, { id: 'svc-city', name: 'city', value: 'Sardarpura Jodhpur', onChange: noop }));
    expect(out).toContain('name="city"');
    expect(out).toContain('value="Sardarpura Jodhpur"');
    expect(out).toContain('role="combobox"');
    expect(out).toMatch(/<label[^>]*for="svc-city"[^>]*>City<\/label>/);
    expect(out).toContain(`placeholder="${CITY_FIELD_TEXT.placeholder}"`);
    expect(out).toMatch(/maxlength="120"/i);
  });

  it('the Bill To city keeps its id, name and error tie', () => {
    const out = html(createElement(CityField, { id: 'bf-billing-city', name: 'billingCity', value: '', onChange: noop, error: 'Add the city.' }));
    expect(out).toContain('name="billingCity"');
    expect(out).toContain('aria-invalid="true"');
    expect(out).toContain('aria-describedby="bf-billing-city-error"');
    expect(out).toContain('Add the city.');
  });

  it('the shared customer fields use the search box and keep a typed city', () => {
    const v = { ...emptyParty('personal', 'Sample Customer'), city: 'Old Town Jodhpur', stateCode: '08' };
    const out = html(createElement(PartyFields, { v, set: noop, err: () => null, idPrefix: 'add' }));
    expect(out).toMatch(/<input[^>]*id="add-city"[^>]*role="combobox"/);
    expect(out).toContain('value="Old Town Jodhpur"');
  });

  it('the words are the contract words', () => {
    expect(CITY_FIELD_TEXT).toEqual({ label: 'City', placeholder: 'Type 2 letters to search', noMatch: 'Not in the list. Keep typing the city name.' });
  });
});

describe('Bill To from a stored customer (item 11)', () => {
  const party: PartyOption = {
    partyId: 'p0000000-0000-4000-8000-000000000009',
    type: 'personal',
    name: 'Sample Customer B',
    contactPerson: null,
    phone: '9876500031',
    email: null,
    addressLine1: '4 Sample Lane',
    addressLine2: null,
    city: 'Sardarpura Jodhpur',
    stateCode: '24',
    postalCode: '380001',
    gstStatus: null,
    gstin: null,
    gstReason: null,
    checkStatus: 'checked',
    sourceLabel: null,
  };

  it('copies city and state independently, even when they do not belong together', () => {
    const b = billToFromParty(party);
    expect(b.city).toBe('Sardarpura Jodhpur');
    expect(b.stateCode).toBe('24');
    expect(billToFromParty({ ...party, city: '', stateCode: '08' })).toMatchObject({ city: '', stateCode: '08' });
    expect(billToFromParty({ ...party, city: 'Pushkar', stateCode: '' })).toMatchObject({ city: 'Pushkar', stateCode: '' });
  });
});
