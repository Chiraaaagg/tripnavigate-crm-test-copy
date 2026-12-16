import type { ReactNode } from 'react';
import type { AccountsClaimsFilter, AccountsClaimsPage, AccountsClaimView, AccountsDealDetail, AccountsQueueItem } from '@/modules/finance/contracts';
import { AccountsDealIdProofs } from '@/views/b11/id-proofs-list';
import { AccountsClaimsListView, type ClaimActions } from '@/views/b11/accounts-claims';
import { ACCOUNTS_DEAL_PAGE_TABS, type AccountsDealPageTab, DC_SWITCHES_ON, type DcAccountsSwitches } from '@/views/finance-common';
import type { FinanceActionState } from '@/views/finance-forms';
import { AccountsDealView, AccountsQueueView, UncheckedReceiptsList } from '@/views/finance-views';
import { StaffShell } from '@/views/StaffShell';
import { idProof } from './b11-fixtures';
import { accounts, actions, destinationOptions, detail, queueItems } from './finance-states';

/*
 * Declutter DC4 preview states (LOCAL DESIGN-REVIEW GALLERY ONLY): Packages
 * to approve, the Accounts view of a Deal (Package · Receipts · Documents)
 * with both changeover switches On and Off, the one-step "Record receipt"
 * (checked, and recorded with a failed proof upload), payments reported by
 * Sales, and the Customer payments page. Synthetic props and stand-in
 * actions only; nothing is read or saved. Each deal state also renders as
 * "{state}--{tab}" for the three tabs and the old addresses review, money,
 * dues and refunds.
 */

const OFF: DcAccountsSwitches = { packageSingleApproval: false, receiptOnePerson: false };

async function previewCheckedAction(): Promise<FinanceActionState> {
  'use server';
  return { status: 'ok', message: 'Receipt R-2026-27-000009 recorded and checked. It counts as customer money.' };
}

async function previewUploadFailedAction(): Promise<FinanceActionState> {
  'use server';
  return {
    status: 'ok',
    code: 'upload_failed',
    message: 'Receipt R-2026-27-000009 recorded. The proof file could not be uploaded, so the receipt is not checked yet. Upload the proof on the receipt, then press Verify.',
  };
}

async function previewRefusedAction(_prev: FinanceActionState, formData: FormData): Promise<FinanceActionState> {
  'use server';
  return {
    status: 'error',
    code: 'invalid_input',
    message: 'Check the highlighted fields.',
    fieldErrors: { reason: String(formData.get('reason') ?? '').trim().length < 10 ? 'Write 10 to 500 characters.' : undefined },
  };
}

const claimActions: ClaimActions = { record: previewCheckedAction, link: previewCheckedAction, notReceived: previewCheckedAction };

const packageBooking: NonNullable<AccountsDealDetail['booking']> = {
  ...detail.booking!,
  serviceType: 'package',
  hotelName: null,
  city: null,
  checkIn: null,
  checkOut: null,
  rooms: null,
  adults: null,
  children: null,
  listPricePaise: '13000000',
  discountPaise: '655400',
  services: [
    { itemNo: 1, serviceType: 'hotel' },
    { itemNo: 2, serviceType: 'hotel' },
    { itemNo: 3, serviceType: 'flight' },
  ],
  paymentPlan: {
    instalments: [
      { seq: 1, label: 'Advance', amountPaise: '3000000', dueDate: '2026-11-03' },
      { seq: 2, label: 'Balance', amountPaise: '9345600', dueDate: '2026-11-12' },
    ],
    totalPaise: '12345600',
    matchesSellingTotal: true,
  },
};

const liveModes = { bank_transfer: true, upi: true, cash: false, cheque: true };

/** A package waiting for approval; billing saved but not checked (billing shows first). */
const waiting: AccountsDealDetail = {
  ...detail,
  booking: packageBooking,
  billing: { ...detail.billing!, status: 'draft', verifiedAt: null, verifiedByName: null },
  receipts: detail.receipts.filter((r) => r.status !== 'recorded'),
  money: { ...detail.money, awaitingVerificationPaise: '0' },
  liveModes,
  modesAllowed: liveModes,
};

const billingMissing: AccountsDealDetail = { ...waiting, billing: null, booking: { ...packageBooking, canApprove: false, approveBlock: 'billing_missing' } };

const approved: AccountsDealDetail = {
  ...waiting,
  billing: { ...detail.billing!, status: 'verified' },
  booking: { ...packageBooking, reviewStatus: 'approved', reviewedAt: '2026-11-03T06:00:00Z', reviewedByName: 'Synthetic Accounts Jodhpur', canApprove: false, approveBlock: 'wrong_state' },
};

const returned: AccountsDealDetail = {
  ...waiting,
  booking: {
    ...packageBooking,
    reviewStatus: 'returned',
    returnReason: 'The second hotel’s dates do not match the itinerary. Please fix and send again.',
    reviewedAt: '2026-11-03T06:00:00Z',
    reviewedByName: 'Synthetic Accounts Jodhpur',
    canApprove: false,
    approveBlock: 'wrong_state',
  },
};

function claim(over: Partial<AccountsClaimView> = {}): AccountsClaimView {
  return {
    claimId: 'cl000000-0000-4000-8000-000000000101',
    status: 'reported',
    displayStatus: 'reported',
    amountPaise: '3000000',
    mode: 'bank_transfer',
    reference: 'SYNUTR000901',
    chequeNumber: null,
    chequeDate: null,
    paidOn: '2026-11-01',
    payerName: 'Synthetic Customer Pvt Ltd',
    note: null,
    destination: null,
    bookingVersionNo: 2,
    reportedByName: 'Synthetic Sales Delhi A',
    reportedAt: '2026-11-02T06:00:00Z',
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
    proofs: [],
    ...over,
  };
}

/** Receipts tab: received money, a cheque waiting for the bank, one payment reported by Sales. */
const receipts: AccountsDealDetail = {
  ...approved,
  claims: [
    claim(),
    claim({
      claimId: 'cl000000-0000-4000-8000-000000000102',
      status: 'linked',
      displayStatus: 'verified',
      amountPaise: '1000000',
      linkedReceiptNo: 'R-2026-27-000003',
      linkKind: 'recorded_from_claim',
      actions: { recordReceipt: 'wrong_state', linkReceipt: 'wrong_state', markNotReceived: 'wrong_state' },
    }),
  ],
};

const empty: AccountsDealDetail = {
  ...approved,
  booking: null,
  billing: null,
  receipts: [],
  claims: [],
  money: { availablePaise: '0', awaitingVerificationPaise: '0', chequesAwaitingClearancePaise: '0' },
};

const idProofs = (
  <AccountsDealIdProofs
    state={{
      dealId: detail.dealId,
      travellers: [
        { seq: 1, fullName: 'Sample Traveller A', type: 'adult', idProofs: [idProof(1)].map((f) => ({ fileId: f.fileId, fileName: f.fileName, mime: f.mime, sizeLabel: f.sizeLabel, storedAt: f.storedAt!, downloadHref: '/preview/dc-accounts-receipts--documents' })) },
      ],
    }}
  />
);

function deal(
  name: string,
  d: AccountsDealDetail,
  tab: string | undefined,
  extra: { switches?: DcAccountsSwitches; record?: typeof previewCheckedAction; recordOpen?: boolean; returnAction?: typeof previewRefusedAction; documents?: ReactNode } = {},
) {
  return (
    <StaffShell viewer={accounts} currentPath="/app/accounts">
      <AccountsDealView
        detail={d}
        actions={extra.returnAction ? { ...actions, returnReviewAction: extra.returnAction } : actions}
        recordCheckedAction={extra.record ?? previewCheckedAction}
        switches={extra.switches ?? DC_SWITCHES_ON}
        destinationOptions={destinationOptions}
        claimActions={claimActions}
        tabParam={tab}
        tabHref={(t: AccountsDealPageTab) => `/preview/${name}--${t}`}
        recordOpen={extra.recordOpen}
        documents={extra.documents}
      />
    </StaffShell>
  );
}

const DEAL_STATES: Record<string, (tab?: string) => ReactNode> = {
  'dc-accounts-package': (tab) => deal('dc-accounts-package', waiting, tab ?? 'package', { returnAction: previewRefusedAction }),
  'dc-accounts-package-billing-missing': (tab) => deal('dc-accounts-package-billing-missing', billingMissing, tab ?? 'package'),
  'dc-accounts-package-approved': (tab) => deal('dc-accounts-package-approved', approved, tab ?? 'package'),
  'dc-accounts-package-returned': (tab) => deal('dc-accounts-package-returned', returned, tab ?? 'package'),
  'dc-accounts-switches-off': (tab) => deal('dc-accounts-switches-off', { ...waiting, claims: receipts.claims }, tab ?? 'package', { switches: OFF }),
  'dc-accounts-receipts': (tab) => deal('dc-accounts-receipts', receipts, tab ?? 'receipts', { documents: idProofs }),
  'dc-accounts-record-open': (tab) => deal('dc-accounts-record-open', receipts, tab ?? 'receipts', { recordOpen: true }),
  'dc-accounts-record-upload-failed': (tab) => deal('dc-accounts-record-upload-failed', receipts, tab ?? 'receipts', { recordOpen: true, record: previewUploadFailedAction }),
  'dc-accounts-empty': (tab) => deal('dc-accounts-empty', empty, tab ?? 'receipts'),
};

const withHotels: AccountsQueueItem[] = queueItems.map((i, n) => ({ ...i, hotelCount: i.hasConfirmedBooking ? [2, 1, 0, 3][n] ?? 1 : 0 }));

const paymentsPage = (empty: boolean): AccountsClaimsPage => ({
  items: empty
    ? []
    : [
        { claimId: 'cl1', dealId: detail.dealId, dealReference: 'SYN-DEL-001', dealTitle: 'Synthetic package A (Delhi)', branchName: 'Delhi', amountPaise: '3000000', mode: 'bank_transfer', paidOn: '2026-11-01', payerName: 'Synthetic Customer Pvt Ltd', reference: 'SYNUTR000901', chequeNumber: null, status: 'reported', displayStatus: 'reported', reportedByName: 'Synthetic Sales Delhi A', reportedAt: '2026-11-02T06:00:00Z', linkedReceiptNo: null },
        { claimId: 'cl2', dealId: 'd5000000-0000-4000-8000-000000000002', dealReference: 'SYN-JOD-012', dealTitle: 'Synthetic family trip to Udaipur', branchName: 'Jodhpur', amountPaise: '500000', mode: 'cheque', paidOn: '2026-11-01', payerName: 'Synthetic Customer B', reference: null, chequeNumber: '004512', status: 'reported', displayStatus: 'reported', reportedByName: 'Synthetic Sales Jodhpur', reportedAt: '2026-11-02T07:00:00Z', linkedReceiptNo: null },
      ],
  hasMore: false,
  nextAfter: null,
  totalCount: empty ? 0 : 2,
});

const paymentHrefs = Object.fromEntries((['reported', 'linked', 'closed', 'all'] as const).map((f) => [f, `/preview/dc-accounts-customer-payments?filter=${f}`])) as Record<AccountsClaimsFilter, string>;

const STATES: Record<string, () => ReactNode> = {
  'dc-accounts-queue': () => (
    <StaffShell viewer={accounts} currentPath="/app/accounts">
      <AccountsQueueView items={withHotels.slice(0, 1)} filter="needs_review" paging={{ totalCount: 1, hasMore: false, nextAfter: null, laterPage: false }} />
    </StaffShell>
  ),
  'dc-accounts-queue-all': () => (
    <StaffShell viewer={accounts} currentPath="/app/accounts">
      <AccountsQueueView items={withHotels} filter="all" paging={{ totalCount: withHotels.length, hasMore: false, nextAfter: null, laterPage: false }} />
    </StaffShell>
  ),
  'dc-accounts-queue-receipts': () => (
    <StaffShell viewer={accounts} currentPath="/app/accounts">
      <AccountsQueueView items={withHotels.slice(2, 3)} filter="awaiting_verification" paging={{ totalCount: 1, hasMore: false, nextAfter: null, laterPage: false }} />
    </StaffShell>
  ),
  'dc-accounts-queue-switch-off': () => (
    <StaffShell viewer={accounts} currentPath="/app/accounts">
      <AccountsQueueView items={queueItems.slice(0, 1)} filter="needs_review" paging={{ totalCount: 1, hasMore: false, nextAfter: null, laterPage: false }} packageSingleApproval={false} />
    </StaffShell>
  ),
  'dc-accounts-customer-payments': () => (
    <StaffShell viewer={accounts} currentPath="/app/accounts/claims">
      <AccountsClaimsListView page={paymentsPage(false)} filter="reported" hrefs={paymentHrefs} moreHref={null} unchecked={<UncheckedReceiptsList items={queueItems.slice(2, 3)} />} />
    </StaffShell>
  ),
  'dc-accounts-customer-payments-empty': () => (
    <StaffShell viewer={accounts} currentPath="/app/accounts/claims">
      <AccountsClaimsListView page={paymentsPage(true)} filter="reported" hrefs={paymentHrefs} moreHref={null} unchecked={<UncheckedReceiptsList items={[]} />} />
    </StaffShell>
  ),
};

for (const [name, render] of Object.entries(DEAL_STATES)) {
  STATES[name] = () => render();
  for (const t of [...ACCOUNTS_DEAL_PAGE_TABS, 'review', 'money', 'dues', 'refunds']) STATES[`${name}--${t}`] = () => render(t);
}

export const DC_ACCOUNTS_STATES = Object.keys(STATES);

export function renderDcAccountsState(state: string): ReactNode | null {
  return STATES[state]?.() ?? null;
}
