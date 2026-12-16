import { describe, expect, it } from 'vitest';
import { CAR_COST_CASES } from '../helpers/bn3-car-cases';
import { BOOKING_FORM_FIELD as B, parseBookingServiceForm, serviceHintField } from '@/modules/fulfilment/booking-form-forms';
import { carEstimatePaise, carRateDays } from '@/modules/fulfilment/booking-form-model';
import { estimateView } from '@/modules/fulfilment/booking-form-vm';
import { validateServiceFacts } from '@/modules/fulfilment/forms';
import { postedRateBasis } from '@/views/booking-form/service-model';

/*
 * Batch 4 (BN3, owner issue 05): a Full trip car priced per vehicle per day.
 * Days count the first and the last day; a car without the per-day basis
 * stays vehicles × rate. The case table (tests/helpers/bn3-car-cases.ts) is
 * the one the database test checks authz.bf2_estimate_total against, so the
 * app sum and the database sum agree. Synthetic ids only.
 */

const DEAL = 'd0000000-0000-4000-8000-000000000001';
const VERSION = '11111111-1111-4111-8111-111111111111';
const REQUEST = '77777777-7777-4777-8777-777777777777';

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const fullTrip = { dealId: DEAL, versionId: VERSION, rowVersion: '5', requestId: REQUEST, serviceType: 'transfer', carKind: 'full_trip',
  route: 'Synthetic City – Synthetic Fort – Synthetic City', date: '2027-02-12', endDate: '2027-02-16', vehicleType: 'Innova', quantity: '2',
  vehicleRateRupees: '3500', flightItemId: '' };

describe('carRateDays', () => {
  it('first to last day inclusive when per day; 1 otherwise; null when the days cannot be counted', () => {
    expect(carRateDays({ rateBasis: 'day', date: '2027-02-12', endDate: '2027-02-16' })).toBe(5);
    expect(carRateDays({ rateBasis: 'day', date: '2027-02-12', endDate: '2027-02-12' })).toBe(1);
    expect(carRateDays({ rateBasis: 'day', date: '2027-02-12', endDate: '2028-02-12' })).toBe(366);
    expect(carRateDays({ rateBasis: 'day', date: '2027-02-12' })).toBeNull();
    expect(carRateDays({ rateBasis: 'day', date: '2027-02-12', endDate: '2027-02-11' })).toBeNull();
    expect(carRateDays({ rateBasis: 'day', date: '2027-02-12', endDate: '2028-02-13' })).toBeNull();
    expect(carRateDays({ rateBasis: 'day', date: '2027-02-12', endDate: 'not a date' })).toBeNull();
    expect(carRateDays({ date: '2027-02-12', endDate: '2027-02-16' })).toBe(1);
    expect(carRateDays({ rateBasis: 'trip', date: '2027-02-12', endDate: '2027-02-16' })).toBe(1);
    expect(carRateDays({ rateBasis: null, date: '2027-02-12' })).toBe(1);
  });
});

describe('carEstimatePaise with days', () => {
  it('vehicles × rate × days; days default to 1; null when the days are null', () => {
    expect(carEstimatePaise(2, '350000', 5)).toBe('3500000');
    expect(carEstimatePaise(2, '350000')).toBe('700000');
    expect(carEstimatePaise(2, '350000', null)).toBeNull();
    expect(carEstimatePaise(0, '350000', 5)).toBeNull();
    expect(carEstimatePaise(2, null, 5)).toBeNull();
  });
  it('matches the shared case table (the same inputs the database test uses)', () => {
    for (const c of CAR_COST_CASES) {
      expect({ name: c.name, days: carRateDays(c.facts) }).toEqual({ name: c.name, days: c.days });
      expect({ name: c.name, total: carEstimatePaise(c.quantity, c.vehicleRatePaise, carRateDays(c.facts)) }).toEqual({ name: c.name, total: c.totalPaise });
    }
  });
});

describe('the service parser (rateBasis)', () => {
  it("'day' with Full trip and an end date sets the fact; empty clears it; 'trip' is kept", () => {
    const day = parseBookingServiceForm(form({ ...fullTrip, rateBasis: 'day' }));
    if (!day.ok) throw new Error(day.fields.join());
    expect(day.value.facts.facts).toMatchObject({ carKind: 'full_trip', rateBasis: 'day', endDate: '2027-02-16', quantity: 2 });
    expect(day.value.estimate).toEqual({ kind: 'transfer', vehicleRatePaise: '350000' });
    const cleared = parseBookingServiceForm(form({ ...fullTrip, rateBasis: '' }));
    expect(cleared.ok && cleared.value.facts.facts).toMatchObject({ rateBasis: null });
    const trip = parseBookingServiceForm(form({ ...fullTrip, rateBasis: 'trip' }));
    expect(trip.ok && trip.value.facts.facts).toMatchObject({ rateBasis: 'trip' });
    // Not posted (an older screen): the key is left out and the database keeps what is stored.
    const older = parseBookingServiceForm(form(fullTrip));
    expect(older.ok && older.value.facts.facts).not.toHaveProperty('rateBasis');
  });
  it("'day' on an Airport pickup or without an end date is refused on rateBasis; over 365 days on endDate; other values on rateBasis", () => {
    const pickup = { ...fullTrip, carKind: 'airport_pickup', route: '', pickup: 'Synthetic airport', drop: 'Synthetic hotel', endDate: '', rateBasis: 'day' };
    const onPickup = parseBookingServiceForm(form(pickup));
    expect(onPickup.ok ? [] : onPickup.fields).toEqual([B.rateBasis]);
    const noEnd = parseBookingServiceForm(form({ ...fullTrip, endDate: '', rateBasis: 'day' }));
    expect(noEnd.ok ? [] : noEnd.fields).toEqual([B.rateBasis]);
    const tooLong = parseBookingServiceForm(form({ ...fullTrip, endDate: '2028-02-13', rateBasis: 'day' }));
    expect(tooLong.ok ? [] : tooLong.fields).toEqual([B.endDate]);
    const week = parseBookingServiceForm(form({ ...fullTrip, rateBasis: 'week' }));
    expect(week.ok ? [] : week.fields).toEqual([B.rateBasis]);
  });
  it('database hints map to the form names; the facts mirror accepts the two values only', () => {
    expect(serviceHintField('rateBasis')).toBe(B.rateBasis);
    expect(serviceHintField('endDate')).toBe(B.endDate);
    const base = { route: 'A to B', date: '2027-02-12', vehicleType: null, passengers: null, carKind: 'full_trip', endDate: '2027-02-16' };
    expect(validateServiceFacts('transfer', { ...base, rateBasis: 'day' })).toEqual([]);
    expect(validateServiceFacts('transfer', { ...base, rateBasis: null })).toEqual([]);
    expect(validateServiceFacts('transfer', { ...base, rateBasis: 'week' })).toContain('rateBasis');
  });
});

describe('the view-model total', () => {
  it('a per-day car: days × vehicles × rate; a legacy whole-trip car: vehicles × rate', () => {
    const est = { kind: 'transfer' as const, vehicleRatePaise: '350000' };
    const facts = { route: 'Synthetic', date: '2027-02-12', endDate: '2027-02-16', quantity: 2, carKind: 'full_trip' };
    expect(estimateView('transfer', { ...facts, rateBasis: 'day' }, est).totalPaise).toBe('3500000');
    expect(estimateView('transfer', facts, est).totalPaise).toBe('700000');
    expect(estimateView('transfer', { ...facts, rateBasis: 'day', endDate: null }, est).totalPaise).toBeNull();
  });
});

describe('postedRateBasis (review: hidden estimates never change a saved car’s basis)', () => {
  const base = { estimatesVisible: true, saved: false, storedBasis: '', fullTrip: true, perDay: true, end: '2027-02-16' };
  it('posts day for a per-day Full trip car with a tour end, else empty', () => {
    expect(postedRateBasis(base)).toBe('day');
    expect(postedRateBasis({ ...base, end: '' })).toBe('');
    expect(postedRateBasis({ ...base, perDay: false })).toBe('');
    expect(postedRateBasis({ ...base, fullTrip: false })).toBe('');
  });
  it('keeps the stored whole-trip basis when a saved airport car becomes Full trip and estimates are hidden', () => {
    expect(postedRateBasis({ ...base, estimatesVisible: false, saved: true, storedBasis: '' })).toBe('');
  });
  it('keeps a stored per-day basis while the car stays Full trip, and clears it on another kind', () => {
    expect(postedRateBasis({ ...base, estimatesVisible: false, saved: true, storedBasis: 'day', perDay: false })).toBe('day');
    expect(postedRateBasis({ ...base, estimatesVisible: false, saved: true, storedBasis: 'day', fullTrip: false })).toBe('');
  });
  it('a new car with hidden estimates follows the drawer (no stored rate to multiply)', () => {
    expect(postedRateBasis({ ...base, estimatesVisible: false, saved: false })).toBe('day');
  });
});
