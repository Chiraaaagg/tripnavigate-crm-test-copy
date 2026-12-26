import { describe, expect, it } from 'vitest';
import { BookingFormSchema } from '@/modules/fulfilment/b11-commands';
import { ServiceFactsSchema } from '@/modules/fulfilment/commands';
import { copyFacts, itemTitle } from '@/modules/fulfilment/dto';

/**
 * Batch 4 (BN3) real journey finding: an airport pickup car saved from the car
 * drawer posts pickup and drop and no route, and the database stores it that
 * way (authz.validate_service_facts: route optional when pickup and drop are
 * given; only the item title is derived). The booking_form_get read must
 * accept such a car; before, one route-less car refused the whole read ("We
 * could not confirm this was saved" on every save of that booking).
 * Synthetic data only.
 */

const DEAL = 'd0000000-0000-4000-8000-0000000000b3';
const VERSION = '11111111-1111-4111-8111-1111111111b3';
const FLIGHT = '33333333-3333-4333-8333-3333333333b1';
const PICKUP = '33333333-3333-4333-8333-3333333333b2';
const FULL = '33333333-3333-4333-8333-3333333333b3';
const HASH = 'c'.repeat(64);

const pickupFacts = {
  type: 'transfer',
  facts: {
    date: '2027-01-15',
    pickup: 'Jodhpur airport',
    drop: 'Synthetic Hotel, Jodhpur',
    pickupTime: '11:30',
    vehicleType: 'Sedan',
    passengers: null,
    notes: null,
    quantity: 1,
    carKind: 'airport_pickup',
    flightItemId: FLIGHT,
  },
} as const;

const reply = {
  dealId: DEAL,
  canEdit: true,
  canConfirm: false,
  serviceItemsEnabled: true,
  visaPassportTasksEnabled: false,
  dealNotActive: false,
  version: { versionId: VERSION, versionNo: 1, status: 'draft', serviceType: 'package', rowVersion: 7, contentHash: HASH, updatedAt: '2026-12-16T08:30:00Z', updatedByName: 'Synthetic Sales', confirmedAt: null, formRules: 2 },
  trip: { destination: 'Jodhpur', scope: 'domestic', start: '2027-01-15', end: '2027-01-19' },
  contacts: null,
  billing: { status: 'none', prefillSource: null, rowVersion: 0 },
  travellers: [],
  items: [
    {
      itemId: FLIGHT,
      itemNo: 1,
      serviceType: 'flight',
      department: 'flight',
      state: 'planned',
      facts: { type: 'flight', facts: { segments: [{ from: 'DEL', to: 'JDH', date: '2027-01-15' }], passengers: 1 } },
      factsHash: HASH,
      task: null,
    },
    { itemId: PICKUP, itemNo: 2, serviceType: 'transfer', department: 'purchase', state: 'planned', facts: pickupFacts, factsHash: HASH, task: null },
    {
      itemId: FULL,
      itemNo: 3,
      serviceType: 'transfer',
      department: 'purchase',
      state: 'planned',
      facts: { type: 'transfer', facts: { route: 'Jodhpur – Jaisalmer – Jodhpur', date: '2027-01-15', endDate: '2027-01-19', vehicleType: 'Sedan', passengers: null, quantity: 2, carKind: 'full_trip', rateBasis: 'day' } },
      factsHash: HASH,
      task: null,
    },
  ],
  evidence: [],
};

describe('a car stored with pickup and drop and no route', () => {
  it('booking_form_get with an airport pickup car (pickup and drop, no route) and a per-day car parses', () => {
    const parsed = BookingFormSchema.safeParse(reply);
    expect(parsed.success).toBe(true);
    const car = parsed.data!.items.find((i) => i.itemId === PICKUP)!;
    expect(car.facts).toMatchObject({ type: 'transfer', facts: { pickup: 'Jodhpur airport', drop: 'Synthetic Hotel, Jodhpur', carKind: 'airport_pickup' } });
    expect(car.facts.facts).not.toHaveProperty('route');
  });

  it('a null route reads the same; an empty route is still refused', () => {
    expect(ServiceFactsSchema.safeParse({ type: 'transfer', facts: { ...pickupFacts.facts, route: null } }).success).toBe(true);
    expect(ServiceFactsSchema.safeParse({ type: 'transfer', facts: { ...pickupFacts.facts, route: '' } }).success).toBe(false);
  });

  it('the title is "<pickup> to <drop>" (as authz.service_item_title) and copies keep the route absent', () => {
    const facts = ServiceFactsSchema.parse(pickupFacts);
    expect(itemTitle(facts)).toBe('Jodhpur airport to Synthetic Hotel, Jodhpur');
    expect(copyFacts(facts).facts).not.toHaveProperty('route');
    expect(itemTitle(ServiceFactsSchema.parse({ type: 'transfer', facts: { route: 'Airport to hotel', date: '2027-01-15' } }))).toBe('Airport to hotel');
  });
});
