import { describe, expect, it } from 'vitest';
import type { ViewerAccess } from '@/modules/access/policy';
import { canReadDealCommercial } from '@/modules/access/policy';
import { BookingFormSchema, BookingPanelB11Schema } from '@/modules/fulfilment/b11-commands';
import { toBookNowView } from '@/modules/fulfilment/b11-dto';
import { maskViewChecklist, sellingTotalLabel, toBookingFormVM } from '@/modules/fulfilment/booking-form-vm';
import { PRICE_ASK_OWNER_TEXT, type IntakeChecklist } from '@/modules/fulfilment/contracts';
import type { ServicePriceRow, ServicePricesCard } from '@/modules/fulfilment/service-prices';

/*
 * Price per service (issues batch 6, contract 8.3): the booking form view
 * model of a model 2 version. No Package price card; the Price per service
 * card for commercial readers only; the readiness texts by card state with
 * the "Hotel 1" / "Flight 1" labels; the selling total label. Synthetic data only.
 */

const ENTITY = 'e0000000-0000-4000-8000-000000000001';
const BRANCH = 'b0000000-0000-4000-8000-000000000001';
const OWNER = 'a0000000-0000-4000-8000-000000000001';
const OTHER = 'a0000000-0000-4000-8000-000000000002';
const DEAL = 'd0000000-0000-4000-8000-000000000001';
const VERSION = '11111111-1111-4111-8111-111111111111';
const HOTEL = '33333333-3333-4333-8333-333333333331';
const FLIGHT = '33333333-3333-4333-8333-333333333333';
const HASH = 'c'.repeat(64);

const rolePermissions: ViewerAccess['rolePermissions'] = [
  { roleCode: 'sales', permissionCode: 'deal.read', scope: 'own' },
  { roleCode: 'sales', permissionCode: 'deal.read_commercial', scope: 'own' },
  { roleCode: 'manager', permissionCode: 'deal.read', scope: 'entity' },
];
const sales: ViewerAccess = { userId: OWNER, memberships: [{ legalEntityId: ENTITY, branchId: BRANCH, roleCode: 'sales' }], rolePermissions, grants: [] };
const noCommercial: ViewerAccess = { userId: OTHER, memberships: [{ legalEntityId: ENTITY, branchId: BRANCH, roleCode: 'manager' }], rolePermissions, grants: [] };
const deal = { id: DEAL, legalEntityId: ENTITY, branchId: BRANCH, ownerUserId: OWNER, activeAssigneeIds: [], reference: 'SYN-JOD-021', title: 'Synthetic Goa trip', sourceSystem: 'bitrix', sourceStageId: 'UC_AD0SLH' };

const hotelItem = {
  itemId: HOTEL, itemNo: 1, serviceType: 'hotel', department: 'purchase', state: 'planned',
  facts: { type: 'hotel', facts: { hotelName: 'Test Resort', city: 'Goa', checkIn: '2026-12-10', checkOut: '2026-12-15', rooms: 1, adults: 2, extraBeds: 0, childrenWithoutBed: 0 } },
  purchaseBudgetPaise: '0', factsHash: HASH, task: null, participants: [1, 2],
  estimate: { kind: 'hotel', roomRatePaise: '500000', extraBedRatePaise: null, noBedRatePaise: null },
};
const flightItem = (participants: number[]) => ({
  itemId: FLIGHT, itemNo: 2, serviceType: 'flight', department: 'flight', state: 'planned',
  facts: { type: 'flight', facts: { segments: [{ from: 'DEL', to: 'GOI', date: '2026-12-10', arrivalDate: '2026-12-10', airline: 'Test Air', flightNo: 'TA 101' }], passengers: 2 } },
  factsHash: HASH, task: null, participants, estimate: null,
});

const raw = (flightPeople: number[]) => ({
  dealId: DEAL, canEdit: true, canConfirm: true, serviceItemsEnabled: true, visaPassportTasksEnabled: false, dealNotActive: false,
  version: { versionId: VERSION, versionNo: 1, status: 'draft', serviceType: 'package', rowVersion: 5, contentHash: HASH, updatedAt: '2026-12-17T08:30:00Z', updatedByName: 'Sample Sales (synthetic)', confirmedAt: null, formRules: 2 },
  trip: { destination: 'Goa', scope: 'domestic', start: '2026-12-10', end: '2026-12-15' },
  contacts: null,
  billing: { status: 'draft', prefillSource: 'sales', rowVersion: 2, billingName: 'Test Travels', addressLine1: 'Test street 1', addressLine2: null, city: 'Jodhpur', stateCode: '08', postalCode: '342001', gstin: null, billToType: 'business', contactPerson: 'Riya Mehta', phone: '9876543210', email: null, gstStatus: 'unregistered', gstReason: 'Small business, not registered' },
  travellers: [
    { travellerId: null, seq: 1, fullName: 'Riya Mehta', type: 'adult', ageYears: null, specialNeeds: null, identity: null },
    { travellerId: null, seq: 2, fullName: 'Aman Mehta', type: 'adult', ageYears: null, specialNeeds: null, identity: null },
  ],
  items: [hotelItem, flightItem(flightPeople)],
  evidence: [],
  commercials: { listPricePaise: null, discountPaise: null, sellingTotalPaise: '8444300' },
  plan: [],
  party: { total: 2, children: 0, infants: 0 },
  itemFilesCanEdit: true,
});

const row = (over: Partial<ServicePriceRow>): ServicePriceRow => ({
  itemId: HOTEL, itemNo: 1, serviceType: 'hotel', title: 'Test Resort', basis: 'service', quantity: 1,
  costPaise: null, markupPaise: '7777700', sellingPaise: '7777700', lineTotalPaise: '7777700', suggestedCostPaise: null, stored: true, stale: false,
  ...over,
});

const card = (over: Partial<ServicePricesCard> = {}): ServicePricesCard => ({
  versionId: VERSION, versionNo: 1, rowVersion: 5, model: 2, editable: true, state: 'complete', sellingTotalPaise: '8444300',
  rows: [row({}), row({ itemId: FLIGHT, itemNo: 2, serviceType: 'flight', title: 'DEL to GOI', basis: 'adult', quantity: 2, markupPaise: '333300', sellingPaise: '333300', lineTotalPaise: '666600' })],
  staleRows: [], belowCostItemNos: [], discounts: [], grossTotalPaise: '8444300', discountTotalPaise: '0',
  ...over,
});

const priceChecklist = (codes: string[]): IntakeChecklist => ({
  items: codes.map((code) => ({ code, blocking: true, owner: 'sales', itemNos: [] })) as IntakeChecklist['items'],
  canConfirm: false,
});

function build(viewer: ViewerAccess, opts: { card?: ServicePricesCard | null; pricingModel?: 1 | 2; codes?: string[]; flightPeople?: number[] } = {}) {
  const form = BookingFormSchema.parse(raw(opts.flightPeople ?? [1, 2]));
  const commercialAllowed = canReadDealCommercial(viewer, deal);
  const codes = opts.codes ?? ['price_missing'];
  const panel = BookingPanelB11Schema.parse({ dealId: DEAL, canEdit: true, canConfirm: true, gate: { realBookingEnabled: false, environment: 'test' },
    version: null, readiness: { ready: false, issues: codes, contentHash: 'd'.repeat(64) }, evidence: [], evidenceVisible: true, task: null });
  const view = maskViewChecklist(toBookNowView({ viewer, deal, form, panel, checklist: priceChecklist(codes) }), commercialAllowed);
  return toBookingFormVM({ view, form, commercialAllowed, step: null, ownerText: 'You',
    ...(opts.card !== undefined ? { servicePrices: opts.card } : {}), ...(opts.pricingModel ? { pricingModel: opts.pricingModel } : {}) });
}

const textOf = (vm: ReturnType<typeof build>, code: string) => vm.checklist.find((i) => i.code === code)?.text;

describe('model 2 for a commercial reader', () => {
  it('carries the card and no Package price card; pricingModel 2', () => {
    const c = card({ state: 'missing', sellingTotalPaise: null, grossTotalPaise: null });
    const vm = build(sales, { card: c });
    expect(vm.pricingModel).toBe(2);
    expect(vm.servicePrices).toEqual(c);
    expect(vm.prices).toBeUndefined();
  });

  it('missing: names the services without a price', () => {
    const c = card({ state: 'missing', sellingTotalPaise: null, rows: [row({}), row({ itemId: FLIGHT, itemNo: 2, serviceType: 'flight', basis: 'adult', quantity: 2,
      markupPaise: null, sellingPaise: null, lineTotalPaise: null, stored: false })] });
    expect(textOf(build(sales, { card: c }), 'price_missing')).toBe('Add the price for Flight 1');
  });

  it('out_of_date: names the services whose rows changed', () => {
    const c = card({ state: 'out_of_date', rows: [row({ stale: true }), row({ itemId: FLIGHT, itemNo: 2, serviceType: 'flight', basis: 'adult', quantity: 2 })],
      staleRows: [{ itemNo: 2, basis: 'child' }] });
    expect(textOf(build(sales, { card: c }), 'price_missing')).toBe('Check the price again for Hotel 1 and Flight 1');
  });

  it('discount_too_high: names the service', () => {
    const c = card({ state: 'discount_too_high', sellingTotalPaise: null,
      discounts: [{ itemId: HOTEL, itemNo: 1, title: 'Test Resort', amountPaise: '9999900', itemGrossPaise: '7777700', tooHigh: true }] });
    expect(textOf(build(sales, { card: c }), 'price_missing')).toBe('The discount on Hotel 1 is more than its price');
  });

  it('participants_missing: names the per-person service nobody takes', () => {
    const c = card({ state: 'participants_missing', sellingTotalPaise: null, rows: [row({})] });
    expect(textOf(build(sales, { card: c, flightPeople: [] }), 'price_missing')).toBe('Choose who takes Flight 1 in Trip and services first');
  });

  it('below cost: names every service priced below its typed cost', () => {
    const one = build(sales, { card: card({ belowCostItemNos: [2] }), codes: ['price_below_purchase'] });
    expect(textOf(one, 'price_below_purchase')).toBe('Flight 1 is priced below its cost');
    const two = build(sales, { card: card({ belowCostItemNos: [2, 1] }), codes: ['price_below_purchase'] });
    expect(textOf(two, 'price_below_purchase')).toBe('Hotel 1 and Flight 1 are priced below their cost');
  });
});

describe('privacy and model 1', () => {
  it('a reader without the commercial right never gets the card, even when one is passed', () => {
    const vm = build(noCommercial, { card: card({ state: 'missing' }), pricingModel: 2 });
    expect(vm.servicePrices).toBeUndefined();
    expect(vm.prices).toBeUndefined();
    expect(vm.pricingModel).toBe(2);
    const text = textOf(vm, 'price_missing');
    if (text !== undefined) expect(text).toBe(PRICE_ASK_OWNER_TEXT);
    expect(JSON.stringify(vm)).not.toMatch(/7777700|333300/);
  });

  it('no card and no pricing model: model 1 as before', () => {
    const vm = build(sales, { card: null });
    expect(vm.pricingModel).toBe(1);
    expect(vm.servicePrices).toBeUndefined();
  });

  it('selling total label by model', () => {
    expect(sellingTotalLabel(2)).toBe('Deal selling price');
    expect(sellingTotalLabel(1)).toBe('Package selling price');
  });
});
