import type { ReactNode } from 'react';
import type { BillFlightsChoice } from '@/modules/fulfilment/bill-groups';
import type { BookingFormServiceItemView } from '@/modules/fulfilment/booking-form-contract';
import { bookingFormChecklist, formSectionStatus, type BookingFormVM } from '@/modules/fulfilment/booking-form-vm';
import type { BookNowView, ServiceType } from '@/modules/fulfilment/contracts';
import type { PriceBasis, ServiceDiscount, ServicePriceRow, ServicePricesCard } from '@/modules/fulfilment/service-prices';
import { StaffShell } from '@/views/StaffShell';
import { BookingFormScreen } from '@/views/booking-form/booking-form-screen';
import type { ServicePriceActions } from '@/views/booking-form/service-prices-card';
import type { BookingFormActions, FormStep } from '@/views/booking-form/types';
import { check, draftView, travellers } from './b11-fixtures';
import { sales, SAVING_ACTIONS } from './b11-states';
import { previewBookformSavedAction } from './bookform-preview-actions';
import { previewFlightsSeparateSavedAction, previewServicePricesLinesRefusedAction, previewServicePricesRefusedAction, previewServicePricesSavedAction } from './b6-bookform-preview-actions';

/*
 * LOCAL DESIGN-REVIEW GALLERY (issues batch 6, contract-batch6-billing.md
 * 10.1): the Book now "Price per service" card on a model 2 booking, with
 * synthetic services (two hotels' worth of made-up names, a car, two flights
 * and an activity), so the card can be checked at desktop, 390 px and 200%
 * zoom without a database. Addresses: /preview/bookform-sp-{scenario}--finish
 * (also --travellers and --stay). Every name and amount is made up; nothing
 * reaches a database.
 */

const saved = previewBookformSavedAction;

const ACTIONS: BookingFormActions & ServicePriceActions = {
  ...SAVING_ACTIONS,
  saveService: saved,
  uploadServiceFile: saved,
  removeServiceFile: saved,
  savePrices: saved,
  saveBillTo: saved,
  fillEmptyPrefill: saved,
  saveFlightFares: saved,
  saveServicePrices: previewServicePricesSavedAction,
  saveFlightsSeparate: previewFlightsSeparateSavedAction,
};

const REFUSING: BookingFormActions & ServicePriceActions = { ...ACTIONS, saveServicePrices: previewServicePricesRefusedAction };
const LINES_REFUSING: BookingFormActions & ServicePriceActions = { ...ACTIONS, saveServicePrices: previewServicePricesLinesRefusedAction };

const ITEM_ID = (n: number) => `i0000000-0000-4000-8000-${String(600 + n).padStart(12, '0')}`;
const VERSION_ID = 'v0000000-0000-4000-8000-000000000600';

function svc(no: number, serviceType: ServiceType, facts: Record<string, unknown>, participants: number[] = [1, 2, 3]): BookingFormServiceItemView {
  return { itemId: ITEM_ID(no), itemNo: no, serviceType, facts, summary: '', participants, locked: false };
}

const ITEMS: BookingFormServiceItemView[] = [
  svc(1, 'hotel', { mode: 'specific', hotelName: 'Sample Hill Resort', city: 'Mount Abu', checkIn: '2026-12-20', checkOut: '2026-12-22', rooms: 1, adults: 2, children: 1 }),
  svc(2, 'transfer', { date: '2026-12-20', vehicleType: 'Innova', quantity: 1, route: 'Udaipur to Mount Abu' }),
  svc(3, 'flight', { tripType: 'one_way', cabin: 'Economy', passengers: 3, segments: [{ from: 'DEL', to: 'UDR', date: '2026-12-20' }] }),
  svc(4, 'flight', { tripType: 'one_way', cabin: 'Economy', passengers: 3, segments: [{ from: 'UDR', to: 'DEL', date: '2026-12-23' }] }),
  svc(5, 'activity', { name: 'Sample sunset boat ride', city: 'Mount Abu', date: '2026-12-21', participants: 3 }),
];

const TITLE: Record<number, string> = {
  1: 'Sample Hill Resort · Mount Abu',
  2: 'Udaipur to Mount Abu',
  3: 'DEL to UDR',
  4: 'UDR to DEL',
  5: 'Sample sunset boat ride · Mount Abu',
};
const TYPE: Record<number, ServiceType> = { 1: 'hotel', 2: 'transfer', 3: 'flight', 4: 'flight', 5: 'activity' };
const SUGGESTED: Record<string, string | null> = {
  '1.service': '1500000',
  '2.service': '600000',
  '3.adult': '650000',
  '3.child': '500000',
  '4.adult': '620000',
  '4.child': '480000',
  '5.adult': null,
  '5.child': null,
};

interface Typed {
  cost: string | null;
  markup: string | null;
  stale?: boolean;
}

/** One row as the database returns it; no cost = the markup is the selling price (owner Q1). */
function row(itemNo: number, basis: PriceBasis, quantity: number, typed: Typed | null): ServicePriceRow {
  const suggestedCostPaise = SUGGESTED[`${itemNo}.${basis}`] ?? null;
  const base = { itemId: ITEM_ID(itemNo), itemNo, serviceType: TYPE[itemNo]!, title: TITLE[itemNo]!, basis, quantity, suggestedCostPaise, stale: typed?.stale ?? false };
  if (!typed || typed.markup === null) return { ...base, costPaise: null, markupPaise: null, sellingPaise: null, lineTotalPaise: null, stored: false };
  const selling = typed.cost === null ? BigInt(typed.markup) : BigInt(typed.cost) + BigInt(typed.markup);
  return {
    ...base,
    costPaise: typed.cost,
    markupPaise: typed.cost === null ? null : typed.markup,
    sellingPaise: selling.toString(),
    lineTotalPaise: (selling * BigInt(quantity)).toString(),
    stored: true,
  };
}

type Prices = Partial<Record<string, Typed>>;

const PRICED: Prices = {
  '1.service': { cost: '1500000', markup: '300000' },
  '2.service': { cost: '600000', markup: '100000' },
  '3.adult': { cost: '650000', markup: '50000' },
  '3.child': { cost: '500000', markup: '40000' },
  '4.adult': { cost: '620000', markup: '50000' },
  '4.child': { cost: '480000', markup: '40000' },
  '5.adult': { cost: '150000', markup: '50000' },
  '5.child': { cost: '100000', markup: '30000' },
};

function rows(prices: Prices, withActivity = true): ServicePriceRow[] {
  const out: ServicePriceRow[] = [row(1, 'service', 1, prices['1.service'] ?? null), row(2, 'service', 1, prices['2.service'] ?? null)];
  for (const no of withActivity ? [3, 4, 5] : [3, 4]) {
    out.push(row(no, 'adult', 2, prices[`${no}.adult`] ?? null), row(no, 'child', 1, prices[`${no}.child`] ?? null));
  }
  return out;
}

function card(r: ServicePriceRow[], discounts: Array<{ itemNo: number; amountPaise: string }> = [], over: Partial<ServicePricesCard> = {}): ServicePricesCard {
  const allPriced = r.every((x) => x.sellingPaise !== null);
  const gross = allPriced ? r.reduce((s, x) => s + BigInt(x.lineTotalPaise ?? '0'), 0n) : null;
  const itemGross = (no: number) => r.filter((x) => x.itemNo === no).reduce((s, x) => s + BigInt(x.lineTotalPaise ?? '0'), 0n);
  const d: ServiceDiscount[] = discounts.map((x) => ({ itemId: ITEM_ID(x.itemNo), itemNo: x.itemNo, title: TITLE[x.itemNo]!, amountPaise: x.amountPaise, itemGrossPaise: itemGross(x.itemNo).toString(), tooHigh: BigInt(x.amountPaise) > itemGross(x.itemNo) }));
  const discountTotal = d.reduce((s, x) => s + BigInt(x.amountPaise), 0n);
  return {
    versionId: VERSION_ID,
    versionNo: 1,
    rowVersion: 8,
    model: 2,
    editable: true,
    state: allPriced ? 'complete' : 'missing',
    sellingTotalPaise: gross === null ? null : (gross - discountTotal).toString(),
    rows: r,
    staleRows: r.filter((x) => x.stale).map((x) => ({ itemNo: x.itemNo, basis: x.basis })),
    belowCostItemNos: [],
    discounts: d,
    grossTotalPaise: gross === null ? null : gross.toString(),
    discountTotalPaise: discountTotal.toString(),
    ...over,
  };
}

const FLIGHTS: BillFlightsChoice = { versionId: VERSION_ID, rowVersion: 8, model: 2, flightCount: 2, flightsSeparate: false, editable: true };

interface Scenario {
  view: BookNowView;
  vm: BookingFormVM;
  actions?: BookingFormActions & ServicePriceActions;
  flights?: BillFlightsChoice | null;
}

function view(over: Partial<BookNowView> = {}): BookNowView {
  return draftView({
    dealTitle: 'Synthetic Mount Abu family trip',
    trip: { destination: 'Mount Abu', scope: 'domestic', start: '2026-12-20', end: '2026-12-23' },
    travellers: travellers(false, [[], [], []]),
    checklist: [check('missing_acceptance_proof', true), check('billing_unverified', false)],
    ...over,
  });
}

function vmFor(v: BookNowView, sp: ServicePricesCard | undefined, items = ITEMS): BookingFormVM {
  const checklist = bookingFormChecklist(v.checklist, {
    commercialAllowed: v.commercials !== undefined,
    coverage: null,
    prices: undefined,
    party: { total: 3, children: 1, infants: 0 },
    itemIdByNo: new Map(items.map((i) => [i.itemNo, i.itemId])),
  });
  return {
    initialStep: 'finish',
    statusLine: { state: `Draft · version ${v.version?.versionNo ?? 1}`, owner: 'Owner: Synthetic Sales Delhi A', next: 'Next: finish 2 things (marked in the steps)' },
    party: { total: 3, children: 1, infants: 0 },
    trip: v.trip,
    customerType: 'individual',
    market: 'india',
    prefillMode: 'off',
    idProofCopyApplies: true,
    idProofRequired: true,
    formRules: 2,
    pricingModel: 2,
    items,
    coverage: { nights: 3, covered: 2, missing: [], outside: [] },
    servicePrices: sp,
    billTo: null,
    checklist,
    sectionStatus: formSectionStatus(checklist, true),
    itemFilesCanEdit: v.canEdit,
  };
}

function scenario(name: string): Scenario | null {
  const v = view();
  switch (name) {
    // Nothing typed yet: costs suggested from Trip & services, markups empty.
    case 'empty':
      return { view: v, vm: vmFor(v, card(rows({}), [], { state: 'missing' })), flights: FLIGHTS };
    // Every service priced, with costs.
    case 'priced':
      return { view: v, vm: vmFor(v, card(rows(PRICED))), flights: FLIGHTS };
    // The car and the activity without a cost: the markup is the selling price.
    case 'no-cost':
      return { view: v, vm: vmFor(v, card(rows({ ...PRICED, '2.service': { cost: null, markup: '700000' }, '5.adult': { cost: null, markup: '200000' }, '5.child': { cost: null, markup: '130000' } }))), flights: FLIGHTS };
    // A discount on Hotel 1 (package bill hint) and one on Flight 3 (its own bill), flights tick on.
    case 'discount':
      return { view: v, vm: vmFor(v, card(rows(PRICED), [{ itemNo: 1, amountPaise: '200000' }, { itemNo: 3, amountPaise: '50000' }])), flights: { ...FLIGHTS, flightsSeparate: true } };
    // The discount on the car is more than the car's price.
    case 'discount-too-high':
      return { view: v, vm: vmFor(v, card(rows(PRICED), [{ itemNo: 2, amountPaise: '900000' }], { state: 'discount_too_high' })), flights: FLIGHTS };
    // The travellers on Flight 4 changed after it was priced.
    case 'out-of-date':
      return { view: v, vm: vmFor(v, card(rows({ ...PRICED, '4.adult': { cost: '620000', markup: '50000', stale: true }, '4.child': { cost: '480000', markup: '40000', stale: true } }), [], { state: 'out_of_date' })), flights: FLIGHTS };
    // Hotel 1 sold below its cost (a markup below zero).
    case 'below-cost':
      return { view: v, vm: vmFor(v, card(rows({ ...PRICED, '1.service': { cost: '1500000', markup: '-100000' } }), [], { belowCostItemNos: [1] })), flights: FLIGHTS };
    // The activity has nobody picked in Trip & services yet (no rows for it).
    case 'no-travellers': {
      const items = ITEMS.map((i) => (i.itemNo === 5 ? { ...i, participants: [] } : i));
      return { view: v, vm: vmFor(v, card(rows(PRICED, false), [], { state: 'participants_missing' }), items), flights: FLIGHTS };
    }
    // The save refuses the markup of Hotel 1 (typed values stay; the box is named).
    case 'refused':
      return { view: v, vm: vmFor(v, card(rows(PRICED))), actions: REFUSING, flights: FLIGHTS };
    // Review minor 10: Hotel 1 was priced at a cost other than the one Trip & services now says (₹60,000).
    case 'suggested-differs': {
      const r = rows(PRICED).map((x) => (x.itemNo === 1 ? { ...x, suggestedCostPaise: '6000000' } : x));
      return { view: v, vm: vmFor(v, card(r)), flights: FLIGHTS };
    }
    // Review minor 10: Hotel 1 has a cost stored but no markup yet ("Type the markup for Hotel 1.").
    case 'markup-needed': {
      const r = rows(PRICED).map((x) => (x.itemNo === 1 ? { ...x, costPaise: '1500000', markupPaise: null, sellingPaise: null, lineTotalPaise: null, stored: true } : x));
      return { view: v, vm: vmFor(v, card(r, [], { state: 'missing' })), flights: FLIGHTS };
    }
    // Review minor 10: a booking with one bill (hotel and car, both in the package bill): a discount gets no hint.
    case 'one-bill': {
      const r = rows(PRICED).filter((x) => x.itemNo <= 2);
      return { view: v, vm: vmFor(v, card(r, [{ itemNo: 1, amountPaise: '200000' }]), ITEMS.slice(0, 2)), flights: null };
    }
    // Review minor 10: the save is refused because the services changed under the page ("lines"): the card reloads.
    case 'lines-refused':
      return { view: v, vm: vmFor(v, card(rows(PRICED))), actions: LINES_REFUSING, flights: FLIGHTS };
    // The Sales owner may not change prices here (card read only, no tick).
    case 'read-only': {
      const ro = view({ canEditCommercials: false });
      return { view: ro, vm: vmFor(ro, card(rows(PRICED), [{ itemNo: 1, amountPaise: '200000' }], { editable: false })), flights: { ...FLIGHTS, editable: false } };
    }
    // A reader without price access: the card is not sent at all (the lock card shows).
    case 'locked': {
      const lk = view({ canEditCommercials: false, commercials: undefined });
      return { view: lk, vm: vmFor(lk, undefined), flights: null };
    }
    default:
      return null;
  }
}

export const B6_BOOKFORM_SCENARIOS = [
  'empty',
  'priced',
  'no-cost',
  'discount',
  'discount-too-high',
  'out-of-date',
  'below-cost',
  'no-travellers',
  'refused',
  'read-only',
  'locked',
  'suggested-differs',
  'markup-needed',
  'one-bill',
  'lines-refused',
] as const;
export const B6_BOOKFORM_STATES = B6_BOOKFORM_SCENARIOS.map((s) => `bookform-sp-${s}--finish`);

export function renderB6BookformState(state: string): ReactNode | null {
  const m = /^bookform-sp-(.+)--(travellers|stay|finish)$/.exec(state);
  if (!m) return null;
  const s = scenario(m[1]!);
  if (!s) return null;
  const step = m[2] as FormStep;
  const steps = Object.fromEntries((['travellers', 'stay', 'finish'] as const).map((k) => [k, `/preview/bookform-sp-${m[1]}--${k}`])) as Record<FormStep, string>;
  return (
    <StaffShell viewer={sales} currentPath="/app/deals">
      <BookingFormScreen
        vm={{ ...s.vm, initialStep: step }}
        view={s.view}
        actions={s.actions ?? ACTIONS}
        links={{ steps, reload: `/preview/${state}`, deal: '/preview/b11-deal-draft', book: '/preview/b11-submitted-sales' }}
        prefillUi={null}
        ownerText="You"
        billFlights={s.flights ?? null}
      />
    </StaffShell>
  );
}
