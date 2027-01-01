import type { ReactNode } from 'react';
import type { BillToView, BookingFormServiceItemView, PackagePriceView, PriceLine } from '@/modules/fulfilment/booking-form-contract';
import { bookingFormChecklist, formSectionStatus, type BookingFormVM } from '@/modules/fulfilment/booking-form-vm';
import type { BookingActionResult, BookNowView, ServiceType } from '@/modules/fulfilment/contracts';
import { StaffShell } from '@/views/StaffShell';
import { BookingFormScreen } from '@/views/booking-form/booking-form-screen';
import type { BookingFormActions, FormStep } from '@/views/booking-form/types';
import type { VoiceNoteProps } from '@/views/booking-form/vn-types';
import { check, draftView, travellers } from './b11-fixtures';
import { sales, SAVING_ACTIONS } from './b11-states';
import { previewBookformSavedAction } from './bookform-preview-actions';
import { previewCreatePartyAction, previewPickPartyAction, previewSearchHotelsAction, previewSearchPartiesAction } from './vn-preview-actions';

/*
 * LOCAL DESIGN-REVIEW GALLERY: batch 4 (BN3) places on the Book now form,
 * items 01, 03 and 11. City is a search over the city list kept in code with
 * typing still allowed (hotel drawer, Bill To, Add customer), and Room
 * category is a list. Synthetic view models and stand-in actions that read
 * and write nothing. Addresses:
 *   /preview/bn3-places-stay      hotel 1 has a listed city and category;
 *                                 hotel 2 a city and a category not in the lists
 *   /preview/bn3-places-billto    Bill To form open, typed by hand, a city not in the list
 *   /preview/bn3-places-customer  Bill To empty with stored customers ("Add customer")
 * The Accounts customer check uses the same customer fields (vn-customer-check).
 * Every name, phone and amount is made up; nothing reaches a database.
 */

const saved = previewBookformSavedAction;

/**
 * Stand-in service save that reads its form. Next sends a server action's arguments only when the
 * action uses them, so the e2e tests can see what a drawer posts (a city typed or kept as stored)
 * only through an action that reads the form. It stores nothing and always answers "saved".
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

const ITEM_ID = (n: number) => `i0000000-0000-4000-8000-${String(400 + n).padStart(12, '0')}`;

function svc(no: number, serviceType: ServiceType, facts: Record<string, unknown>, extra: Partial<BookingFormServiceItemView> = {}): BookingFormServiceItemView {
  return { itemId: ITEM_ID(no), itemNo: no, serviceType, facts, summary: '', participants: [1, 2, 3], locked: false, ...extra };
}

/** A synthetic stored city and room category that are not in the lists (they open and save as typed). */
export const BN3_ODD_CITY = 'Sardarpura Jodhpur';
export const BN3_ODD_ROOM = 'Sea view';

const ITEMS: BookingFormServiceItemView[] = [
  svc(
    1,
    'hotel',
    { mode: 'specific', hotelName: 'Sample Palace Hotel', city: 'Jodhpur', checkIn: '2026-10-25', checkOut: '2026-10-28', rooms: 1, roomType: 'Deluxe', mealPlan: 'Breakfast', adults: 2, children: 1 },
    { estimate: { estimate: { kind: 'hotel', roomRatePaise: '800000', extraBedRatePaise: null, noBedRatePaise: null }, totalPaise: '2400000' } },
  ),
  svc(
    2,
    'hotel',
    { mode: 'specific', hotelName: 'Sample Haveli Stay', city: BN3_ODD_CITY, checkIn: '2026-10-28', checkOut: '2026-10-31', rooms: 1, roomType: BN3_ODD_ROOM, adults: 2, children: 1 },
    { estimate: { estimate: { kind: 'hotel', roomRatePaise: null, extraBedRatePaise: null, noBedRatePaise: null }, totalPaise: null } },
  ),
];

const PRICES: PriceLine[] = [
  { category: 'adult', quantity: 2, purchasePaise: '1100000', markupPaise: '500000', salePaise: '1600000' },
  { category: 'child_bed', quantity: 1, purchasePaise: '1000000', markupPaise: '200000', salePaise: '1200000' },
  { category: 'child_no_bed', quantity: 0, purchasePaise: null, markupPaise: null, salePaise: null },
  { category: 'infant', quantity: 0, purchasePaise: null, markupPaise: null, salePaise: null },
];

const PRICE_VIEW: PackagePriceView = { lines: PRICES, sellingTotalPaise: '4400000', purchaseTotalPaise: '3200000', markupTotalPaise: '1200000', source: 'per_person', linesRequired: true };

const TYPED_BILL_TO: BillToView = {
  status: 'draft',
  type: 'personal',
  name: 'Sample Customer A',
  contactPerson: null,
  phone: '9876500012',
  email: null,
  addressLine1: '12 Sample Street',
  addressLine2: null,
  city: BN3_ODD_CITY,
  stateCode: '08',
  postalCode: '342001',
  country: 'India',
  gstStatus: null,
  gstReason: null,
  gstin: null,
  verifiedByName: null,
  verifiedAt: null,
  rowVersion: 2,
};

const EMPTY_BILL_TO: BillToView = { ...TYPED_BILL_TO, status: 'none', name: '', phone: null, addressLine1: '', city: '', stateCode: '', postalCode: '', rowVersion: 0 };

const VN_SEARCH: VoiceNoteProps = {
  searchHotels: previewSearchHotelsAction,
  parties: { search: previewSearchPartiesAction, create: previewCreatePartyAction, canCreate: true, pick: previewPickPartyAction },
  dealFacts: null,
};

function placesView(): BookNowView {
  return draftView({
    dealTitle: 'Synthetic Jodhpur family trip',
    trip: { destination: 'Jodhpur', scope: 'domestic', start: '2026-10-25', end: '2026-10-31' },
    travellers: travellers(false, [[], [], []]),
    checklist: [check('missing_acceptance_proof', true), check('billing_unverified', false)],
  });
}

/** Routes the view's checklist the way the loader does (as bookform-states.tsx). */
function placesVm(view: BookNowView, billTo: BillToView): BookingFormVM {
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
    items: ITEMS,
    coverage: { nights: 6, covered: 6, missing: [], outside: [] },
    prices: PRICE_VIEW,
    billTo,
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

const SCENARIOS: Record<string, { step: FormStep; billTo: BillToView; vn?: VoiceNoteProps }> = {
  'bn3-places-stay': { step: 'stay', billTo: TYPED_BILL_TO, vn: VN_SEARCH },
  // No stored-customer search: the Bill To fields are open, as typed by hand.
  'bn3-places-billto': { step: 'finish', billTo: TYPED_BILL_TO },
  'bn3-places-customer': { step: 'finish', billTo: EMPTY_BILL_TO, vn: VN_SEARCH },
};

export const BN3_PLACES_STATES = Object.keys(SCENARIOS);

export function renderBn3PlacesState(state: string): ReactNode | null {
  const s = SCENARIOS[state];
  if (!s) return null;
  const view = placesView();
  const vm = placesVm(view, s.billTo);
  const steps = { travellers: `/preview/${state}`, stay: `/preview/${state}`, finish: `/preview/${state}` } as Record<FormStep, string>;
  return (
    <StaffShell viewer={sales} currentPath="/app/deals">
      <BookingFormScreen
        vm={{ ...vm, initialStep: s.step }}
        view={view}
        actions={ACTIONS}
        links={{ steps, reload: `/preview/${state}`, deal: '/preview/b11-deal-draft', book: '/preview/b11-submitted-sales' }}
        prefillUi={null}
        ownerText="You"
        vn={s.vn}
      />
    </StaffShell>
  );
}
