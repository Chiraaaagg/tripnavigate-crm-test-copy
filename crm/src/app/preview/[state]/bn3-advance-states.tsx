import type { ReactNode } from 'react';
import { CLAIM_PROOF_TEXT, type AccountsClaimView, type AccountsDealDetail, type SalesPaymentClaims } from '@/modules/finance/contracts';
import type { FinanceActionState } from '@/modules/finance/forms';
import type { BillToView, BookingFormServiceItemView, PackagePriceView, PriceLine } from '@/modules/fulfilment/booking-form-contract';
import { bookingFormChecklist, formSectionStatus, type BookingFormVM } from '@/modules/fulfilment/booking-form-vm';
import type { BookNowView } from '@/modules/fulfilment/contracts';
import { PageHeader } from '@/components/ui/page-header';
import { StaffShell } from '@/views/StaffShell';
import { AccountsClaimsSection, type ClaimActions } from '@/views/b11/accounts-claims';
import type { B11Action } from '@/views/b11/shapes';
import { BookingFormScreen } from '@/views/booking-form/booking-form-screen';
import type { BookingFormActions, FormStep } from '@/views/booking-form/types';
import { CLAIMS_EMPTY, check, draftView, travellers } from './b11-fixtures';
import { sales, SAVING_ACTIONS } from './b11-states';
import { previewBookformSavedAction } from './bookform-preview-actions';
import { accounts, detail as financeDetail } from './finance-states';

/*
 * LOCAL DESIGN-REVIEW GALLERY: batch 4 (BN3) item 12, the advance question
 * after the first payment plan is saved and the proof Sales attaches to a
 * reported payment. Synthetic view models and stand-in actions that read and
 * write nothing. Addresses:
 *   /preview/bn3-advance-plan            draft with no stored plan: type a plan, the question opens after the save
 *   /preview/bn3-advance-proof-failed    as above; the report answers "the proof file did not upload"
 *   /preview/bn3-advance-proof-row       a reported payment with a stored proof, an unfinished one, Remove and Attach proof
 *   /preview/bn3-advance-proof-handled   a payment Accounts already handled: the proof is a link only
 *   /preview/bn3-advance-accounts-proof  Accounts check card with two proofs from Sales
 *   /preview/bn3-advance-accounts-none   Accounts check card without a proof ("None attached")
 * Every name, file and amount is made up; nothing reaches a database or Storage.
 */

async function previewReportWithProofAction(): Promise<FinanceActionState> {
  'use server';
  return { status: 'ok', message: CLAIM_PROOF_TEXT.sentWithProof };
}

async function previewReportProofFailedAction(): Promise<FinanceActionState> {
  'use server';
  return { status: 'ok', message: CLAIM_PROOF_TEXT.sentProofFailed };
}

async function previewProofAttachedAction(): Promise<FinanceActionState> {
  'use server';
  return { status: 'ok', message: 'Proof attached. It is not money until Accounts checks it.' };
}

async function previewProofRemovedAction(): Promise<FinanceActionState> {
  'use server';
  return { status: 'ok', message: 'Proof removed.' };
}

async function previewFinanceOkAction(): Promise<FinanceActionState> {
  'use server';
  return { status: 'ok', message: 'Done.' };
}

const saved = previewBookformSavedAction;

function actionsWith(reportClaim: B11Action): BookingFormActions {
  return {
    ...SAVING_ACTIONS,
    saveService: saved,
    uploadServiceFile: saved,
    removeServiceFile: saved,
    savePrices: saved,
    saveBillTo: saved,
    fillEmptyPrefill: saved,
    saveFlightFares: saved,
    reportClaim,
    attachClaimProof: previewProofAttachedAction as unknown as B11Action,
    removeClaimProof: previewProofRemovedAction as unknown as B11Action,
  };
}

const ITEMS: BookingFormServiceItemView[] = [
  {
    itemId: 'i0000000-0000-4000-8000-000000000501',
    itemNo: 1,
    serviceType: 'hotel',
    facts: { mode: 'specific', hotelName: 'Sample Palace Hotel', city: 'Jodhpur', checkIn: '2026-10-25', checkOut: '2026-10-28', rooms: 1, roomType: 'Deluxe', mealPlan: 'Breakfast', adults: 2 },
    summary: '',
    participants: [1, 2],
    locked: false,
    estimate: { estimate: { kind: 'hotel', roomRatePaise: '1000000', extraBedRatePaise: null, noBedRatePaise: null }, totalPaise: '3000000' },
  },
];

const PRICES: PriceLine[] = [
  { category: 'adult', quantity: 2, purchasePaise: '1500000', markupPaise: '500000', salePaise: '2000000' },
  { category: 'child_bed', quantity: 0, purchasePaise: null, markupPaise: null, salePaise: null },
  { category: 'child_no_bed', quantity: 0, purchasePaise: null, markupPaise: null, salePaise: null },
  { category: 'infant', quantity: 0, purchasePaise: null, markupPaise: null, salePaise: null },
];

const PRICE_VIEW: PackagePriceView = { lines: PRICES, sellingTotalPaise: '4000000', purchaseTotalPaise: '3000000', markupTotalPaise: '1000000', source: 'per_person', linesRequired: true };

const BILL_TO: BillToView = {
  status: 'draft',
  type: 'personal',
  name: 'Sample Customer A',
  contactPerson: null,
  phone: '9876500012',
  email: null,
  addressLine1: '12 Sample Street',
  addressLine2: null,
  city: 'Jodhpur',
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

const CLAIM_ID = 'cl000000-0000-4000-8000-000000000b31';
const PROOF_ID = (n: number) => `ca000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const CLAIMS_TOTAL: SalesPaymentClaims = { ...CLAIMS_EMPTY, sellingTotalPaise: '4000000', balancePaise: '4000000' };

function reportedClaim(over: Partial<SalesPaymentClaims['claims'][number]> = {}): SalesPaymentClaims['claims'][number] {
  return {
    claimId: CLAIM_ID,
    status: 'reported',
    displayStatus: 'reported',
    amountPaise: '1000000',
    mode: 'upi',
    reference: 'UPI226700001234',
    chequeNumber: null,
    chequeDate: null,
    paidOn: '2026-10-12',
    payerName: 'Sample Customer A',
    note: null,
    destinationLabel: 'Synthetic UPI ••••@bank',
    receiptAmountPaise: null,
    notReceivedReason: null,
    reportedByName: 'Synthetic Sales Delhi A',
    reportedAt: '2026-10-12T06:30:00.000Z',
    rowVersion: 1,
    canWithdraw: true,
    proofs: [
      { proofId: PROOF_ID(1), fileName: 'sample-upi-screenshot.png', status: 'stored' },
      { proofId: PROOF_ID(2), fileName: 'sample-bank-slip.pdf', status: 'failed' },
    ],
    canAttachProof: true,
    ...over,
  };
}

function bookView(claims: SalesPaymentClaims, plan: BookNowView['plan']): BookNowView {
  return draftView({
    dealTitle: 'Synthetic Jodhpur couple trip',
    trip: { destination: 'Jodhpur', scope: 'domestic', start: '2026-10-25', end: '2026-10-28' },
    travellers: travellers(false, [[], []]),
    commercials: { listPricePaise: '4000000', discountPaise: '0', sellingTotalPaise: '4000000' },
    plan,
    claims,
    checklist: [check('missing_acceptance_proof', true), check('billing_unverified', false)],
  });
}

/** Routes the view's checklist the way the loader does (as bn3-places-states.tsx). */
function bookVm(view: BookNowView): BookingFormVM {
  const base: Omit<BookingFormVM, 'checklist' | 'sectionStatus' | 'itemFilesCanEdit'> = {
    initialStep: 'finish',
    statusLine: { state: 'Draft · version 1', owner: 'Owner: Synthetic Sales Delhi A', next: 'Next: finish 2 things (marked in the steps)' },
    party: { total: 2, children: 0, infants: 0 },
    trip: view.trip,
    customerType: 'individual',
    market: 'india',
    prefillMode: 'off',
    idProofCopyApplies: true,
    idProofRequired: true,
    formRules: 2,
    pricingModel: 1, // Issues batch 6: every existing picture is a model 1 booking (Package price card)
    items: ITEMS,
    coverage: { nights: 3, covered: 3, missing: [], outside: [] },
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

const STORED_PLAN: BookNowView['plan'] = [
  { seq: 1, label: 'Advance', amountPaise: '1000000', dueDate: '2026-10-12' },
  { seq: 2, label: 'Balance', amountPaise: '3000000', dueDate: '2026-10-20' },
];

const BOOK: Record<string, { claims: SalesPaymentClaims; plan: BookNowView['plan']; report: B11Action }> = {
  'bn3-advance-plan': { claims: CLAIMS_TOTAL, plan: [], report: previewReportWithProofAction as unknown as B11Action },
  'bn3-advance-proof-failed': { claims: CLAIMS_TOTAL, plan: [], report: previewReportProofFailedAction as unknown as B11Action },
  'bn3-advance-proof-row': {
    claims: { ...CLAIMS_TOTAL, reportedPaise: '1000000', claims: [reportedClaim()] },
    plan: STORED_PLAN,
    report: previewReportWithProofAction as unknown as B11Action,
  },
  'bn3-advance-proof-handled': {
    claims: {
      ...CLAIMS_TOTAL,
      confirmedPaise: '1000000',
      balancePaise: '3000000',
      claims: [reportedClaim({ status: 'linked', displayStatus: 'verified', receiptAmountPaise: '1000000', canWithdraw: false, canAttachProof: false, proofs: [{ proofId: PROOF_ID(1), fileName: 'sample-upi-screenshot.png', status: 'stored' }] })],
    },
    plan: STORED_PLAN,
    report: previewReportWithProofAction as unknown as B11Action,
  },
};

const CLAIM_ACTIONS: ClaimActions = { record: previewFinanceOkAction, link: previewFinanceOkAction, notReceived: previewFinanceOkAction };

function accountsClaim(proofs: AccountsClaimView['proofs']): AccountsClaimView {
  return {
    claimId: CLAIM_ID,
    status: 'reported',
    displayStatus: 'reported',
    amountPaise: '1000000',
    mode: 'upi',
    reference: 'UPI226700001234',
    chequeNumber: null,
    chequeDate: null,
    paidOn: '2026-10-12',
    payerName: 'Sample Customer A',
    note: null,
    destination: { label: 'Synthetic UPI ••••@bank', kind: 'upi', versionNo: 1, bankName: null, accountMasked: null, upiMasked: '••••@bank', isCurrent: true },
    bookingVersionNo: 1,
    reportedByName: 'Synthetic Sales Delhi A',
    reportedAt: '2026-10-12T06:30:00.000Z',
    linkedReceiptId: null,
    linkedReceiptNo: null,
    linkKind: null,
    linkReason: null,
    linkedByName: null,
    linkedAt: null,
    closedReason: null,
    closedByName: null,
    closedAt: null,
    rowVersion: 1,
    possibleReceiptIds: [],
    actions: { recordReceipt: null, linkReceipt: null, markNotReceived: null },
    proofs,
  };
}

function accountsDetail(claim: AccountsClaimView): AccountsDealDetail {
  return { ...financeDetail, claims: [claim], claimsReportedPaise: claim.amountPaise };
}

const ACCOUNTS: Record<string, AccountsClaimView['proofs']> = {
  'bn3-advance-accounts-proof': [
    { proofId: PROOF_ID(1), fileName: 'sample-upi-screenshot.png', mime: 'image/png', sizeBytes: 182000, uploadedByName: 'Synthetic Sales Delhi A', storedAt: '2026-10-12T06:31:00.000Z' },
    { proofId: PROOF_ID(3), fileName: 'sample-bank-statement-line.pdf', mime: 'application/pdf', sizeBytes: 96000, uploadedByName: 'Synthetic Manager Delhi', storedAt: '2026-10-12T07:10:00.000Z' },
  ],
  'bn3-advance-accounts-none': [],
};

export const BN3_ADVANCE_STATES = [...Object.keys(BOOK), ...Object.keys(ACCOUNTS)];

export function renderBn3AdvanceState(state: string): ReactNode | null {
  const b = BOOK[state];
  if (b) {
    const view = bookView(b.claims, b.plan);
    const vm = bookVm(view);
    const steps = { travellers: `/preview/${state}`, stay: `/preview/${state}`, finish: `/preview/${state}` } as Record<FormStep, string>;
    return (
      <StaffShell viewer={sales} currentPath="/app/deals">
        <BookingFormScreen
          vm={vm}
          view={view}
          actions={actionsWith(b.report)}
          links={{ steps, reload: `/preview/${state}`, deal: '/preview/b11-deal-draft', book: '/preview/b11-submitted-sales' }}
          prefillUi={null}
          ownerText="You"
        />
      </StaffShell>
    );
  }
  const proofs = ACCOUNTS[state];
  if (proofs) {
    return (
      <StaffShell viewer={accounts} currentPath="/app/accounts">
        {/* The page's one h1, as on the Accounts Deal page around this section (finance-views.tsx). */}
        <div className="flex flex-col gap-5">
          <PageHeader eyebrow="Deal · SYN-JOD-101" title="Synthetic Jodhpur couple trip" />
          <AccountsClaimsSection detail={accountsDetail(accountsClaim(proofs))} actions={CLAIM_ACTIONS} />
        </div>
      </StaffShell>
    );
  }
  return null;
}
