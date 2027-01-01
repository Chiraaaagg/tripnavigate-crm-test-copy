import type { ReactNode } from 'react';
import type { BillToView, BookingFormServiceItemView, PackagePriceView } from '@/modules/fulfilment/booking-form-contract';
import { bookingFormChecklist, formSectionStatus, type BookingFormVM } from '@/modules/fulfilment/booking-form-vm';
import type { BookingActionResult, BookNowView, ServiceType } from '@/modules/fulfilment/contracts';
import { StaffShell } from '@/views/StaffShell';
import { BookingFormScreen } from '@/views/booking-form/booking-form-screen';
import type { BookingFormActions, FormStep } from '@/views/booking-form/types';
import { check, draftView, travellers } from './b11-fixtures';
import { sales, SAVING_ACTIONS } from './b11-states';
import { previewBookformSavedAction } from './bookform-preview-actions';

/*
 * LOCAL DESIGN-REVIEW GALLERY: batch 4 (BN3) flights and cars on the Book now
 * form, items 04, 05 and 07. Synthetic view models and stand-in actions that
 * read and write nothing. Addresses:
 *   /preview/bn3-flight-car-stay   Flight 1 (Air India, an older number "AI 470")
 *                                  lands 25 Oct at 11:30; Car 1 meets it but says
 *                                  24 Oct (drift line); Car 2 a Full trip car saved
 *                                  before with a whole-trip rate; Car 3 a per-day
 *                                  Full trip car; Flight 2 IndiGo flying home, its
 *                                  number saved earlier as "211" (kept as it is)
 *   /preview/bn3-flight-car-two    two outbound flights and no return flight
 *                                  (a new Airport pickup is not filled)
 *   /preview/bn3-flight-car-none   no flights (the car drawer shows the train line)
 * Every name, number and amount is made up; nothing reaches a database.
 */

const saved = previewBookformSavedAction;

/**
 * Stand-in service save that reads its form. Next sends a server action's arguments only when the
 * action uses them, so the e2e tests can see what a drawer posts (rateBasis, "AI - 470") only through
 * an action that reads the form. It stores nothing and always answers "saved".
 */
async function previewServiceSaveReadsFormAction(_prev: unknown, formData: FormData): Promise<BookingActionResult<unknown>> {
  'use server';
  void formData.get('serviceType');
  return { ok: true, data: { rowVersion: 8 }, message: 'Saved.' };
}

const ACTIONS: BookingFormActions = {
  ...SAVING_ACTIONS,
  saveService: previewServiceSaveReadsFormAction,
  uploadServiceFile: saved,
  removeServiceFile: saved,
  savePrices: saved,
  saveBillTo: saved,
  fillEmptyPrefill: saved,
  saveFlightFares: saved,
};

const ITEM_ID = (n: number) => `i0000000-0000-4000-8000-${String(500 + n).padStart(12, '0')}`;

function svc(no: number, serviceType: ServiceType, facts: Record<string, unknown>, extra: Partial<BookingFormServiceItemView> = {}): BookingFormServiceItemView {
  return { itemId: ITEM_ID(no), itemNo: no, serviceType, facts, summary: '', participants: [1, 2, 3], locked: false, ...extra };
}

const carEstimate = (vehicleRatePaise: string | null, totalPaise: string | null): Partial<BookingFormServiceItemView> => ({
  estimate: { estimate: { kind: 'transfer', vehicleRatePaise }, totalPaise },
});

const HOTEL = svc(
  1,
  'hotel',
  { mode: 'specific', hotelName: 'Sample Palace Hotel', city: 'Jodhpur', checkIn: '2026-10-25', checkOut: '2026-10-31', rooms: 1, roomType: 'Deluxe', mealPlan: 'Breakfast', adults: 2, children: 1 },
  { estimate: { estimate: { kind: 'hotel', roomRatePaise: '800000', extraBedRatePaise: null, noBedRatePaise: null }, totalPaise: '4800000' } },
);

const leg = (from: string, to: string, date: string, airline: string, flightNo: string, departTime: string, arriveTime: string) =>
  ({ from, to, date, arrivalDate: date, airline, flightNo, departTime, arriveTime });

const OUT_AI = svc(2, 'flight', { entryMode: 'typed', segments: [leg('DEL', 'JDH', '2026-10-25', 'Air India', 'AI 470', '10:00', '11:30')], passengers: 3 });
const HOME_6E = svc(3, 'flight', { entryMode: 'typed', isReturn: true, segments: [leg('JDH', 'DEL', '2026-10-31', 'IndiGo', '211', '18:40', '20:05')], passengers: 3 });

const STAY_ITEMS: BookingFormServiceItemView[] = [
  HOTEL,
  OUT_AI,
  HOME_6E,
  svc(4, 'transfer', {
    carKind: 'airport_pickup', flightItemId: OUT_AI.itemId, route: 'Jodhpur airport to Sample Palace Hotel', pickup: 'Jodhpur airport (JDH), flight AI 470',
    drop: 'Sample Palace Hotel, Jodhpur', date: '2026-10-24', pickupTime: '09:00', vehicleType: 'Sedan', quantity: 1, passengers: 3,
  }, carEstimate('150000', '150000')),
  svc(5, 'transfer', {
    carKind: 'full_trip', route: 'Jodhpur – Osian – Jodhpur', date: '2026-10-26', endDate: '2026-10-28', vehicleType: 'Innova', quantity: 2, passengers: 3,
  }, carEstimate('1000000', '2000000')),
  svc(6, 'transfer', {
    carKind: 'full_trip', rateBasis: 'day', route: 'Jodhpur sightseeing', date: '2026-10-29', endDate: '2026-10-30', vehicleType: 'Sedan', quantity: 1, passengers: 3,
  }, carEstimate('350000', '700000')),
];

const TWO_ITEMS: BookingFormServiceItemView[] = [
  HOTEL,
  OUT_AI,
  svc(3, 'flight', { entryMode: 'typed', segments: [leg('BOM', 'JDH', '2026-10-25', 'IndiGo', '6E - 482', '08:15', '10:05')], passengers: 3 }),
];

const NONE_ITEMS: BookingFormServiceItemView[] = [HOTEL];

const PRICE_VIEW: PackagePriceView = {
  lines: [
    { category: 'adult', quantity: 2, purchasePaise: '2000000', markupPaise: '500000', salePaise: '2500000' },
    { category: 'child_bed', quantity: 1, purchasePaise: '1000000', markupPaise: '200000', salePaise: '1200000' },
    { category: 'child_no_bed', quantity: 0, purchasePaise: null, markupPaise: null, salePaise: null },
    { category: 'infant', quantity: 0, purchasePaise: null, markupPaise: null, salePaise: null },
  ],
  sellingTotalPaise: '6200000',
  purchaseTotalPaise: '5000000',
  markupTotalPaise: '1200000',
  source: 'per_person',
  linesRequired: true,
};

const BILL_TO: BillToView = {
  status: 'draft', type: 'personal', name: 'Sample Customer B', contactPerson: null, phone: '9876500013', email: null, addressLine1: '14 Sample Street',
  addressLine2: null, city: 'Jodhpur', stateCode: '08', postalCode: '342001', country: 'India', gstStatus: null, gstReason: null, gstin: null,
  verifiedByName: null, verifiedAt: null, rowVersion: 2,
};

function tripView(): BookNowView {
  return draftView({
    dealTitle: 'Synthetic Jodhpur family trip',
    trip: { destination: 'Jodhpur', scope: 'domestic', start: '2026-10-25', end: '2026-10-31' },
    travellers: travellers(false, [[], [], []]),
    checklist: [check('missing_acceptance_proof', true), check('billing_unverified', false)],
  });
}

/** Routes the view's checklist the way the loader does (as bookform-states.tsx). */
function tripVm(view: BookNowView, items: BookingFormServiceItemView[]): BookingFormVM {
  const base: Omit<BookingFormVM, 'checklist' | 'sectionStatus' | 'itemFilesCanEdit'> = {
    initialStep: 'stay',
    statusLine: { state: 'Draft · version 1', owner: 'Owner: Synthetic Sales Delhi A', next: 'Next: finish 2 things (marked in the steps)' },
    party: { total: 3, children: 1, infants: 0 },
    trip: view.trip,
    customerType: 'individual',
    market: 'india',
    prefillMode: 'off',
    idProofCopyApplies: true,
    idProofRequired: true,
    formRules: 2,
    pricingModel: 1, // Issues batch 6: every existing picture is a model 1 booking (Package price card)
    items,
    coverage: { nights: 6, covered: 6, missing: [], outside: [] },
    prices: PRICE_VIEW,
    billTo: BILL_TO,
  };
  const checklist = bookingFormChecklist(view.checklist, {
    commercialAllowed: view.commercials !== undefined,
    coverage: base.coverage,
    prices: base.prices,
    party: base.party,
    itemIdByNo: new Map(base.items.map((i) => [i.itemNo, i.itemId])),
  });
  return { ...base, checklist, sectionStatus: formSectionStatus(checklist, true), itemFilesCanEdit: view.canEdit };
}

const SCENARIOS: Record<string, BookingFormServiceItemView[]> = {
  'bn3-flight-car-stay': STAY_ITEMS,
  'bn3-flight-car-two': TWO_ITEMS,
  'bn3-flight-car-none': NONE_ITEMS,
};

export const BN3_FLIGHT_CAR_STATES = Object.keys(SCENARIOS);

export function renderBn3FlightCarState(state: string): ReactNode | null {
  const items = SCENARIOS[state];
  if (!items) return null;
  const view = tripView();
  const vm = tripVm(view, items);
  const steps = { travellers: `/preview/${state}`, stay: `/preview/${state}`, finish: `/preview/${state}` } as Record<FormStep, string>;
  return (
    <StaffShell viewer={sales} currentPath="/app/deals">
      <BookingFormScreen
        vm={vm}
        view={view}
        actions={ACTIONS}
        links={{ steps, reload: `/preview/${state}`, deal: '/preview/b11-deal-draft', book: '/preview/b11-submitted-sales' }}
        prefillUi={null}
        ownerText="You"
      />
    </StaffShell>
  );
}
