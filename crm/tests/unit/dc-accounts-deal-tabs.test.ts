import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AccountsDealDetail, AccountsQueueItem, ActionBlock, BookingReviewView, ReceiptAction, ReceiptView } from '@/modules/finance/contracts';
import { ACCOUNTS_CLAIM_STATUS_LABEL, CUSTOMER_PAYMENTS_FILTER_LABEL, claimHref } from '@/views/b11/accounts-claims';
import { AccountsPackageReview } from '@/views/b11/accounts-review';
import {
  ACCOUNTS_DEAL_PAGE_TAB_LABEL,
  ACCOUNTS_DEAL_PAGE_TABS,
  ACCOUNTS_DEAL_TAB_ALIAS,
  BILLING_STATUS_LABEL,
  BillingPill,
  DC_OFF_TEXT,
  DC_SWITCHES_ON,
  MoneyFigures,
  REVIEW_STATUS_LABEL,
  ReviewPill,
  accountsDealNextTab,
  billingText,
  parseAccountsDealPageTab,
  receiptBlockText,
  receiptStatusText,
} from '@/views/finance-common';
import { QUEUE_FILTERS, UncheckedReceiptsList, accountsDealNext, accountsDealTabOf, queueRowNext } from '@/views/finance-views';

/*
 * Declutter DC4 (dc4-brief.md, "Exact changes on screens"): the Accounts
 * view of a Deal has three tabs (Package · Receipts · Documents) and every
 * old `?tab=` value still opens a sensible tab; Packages to approve asks for
 * the package first; the receipt, billing and package words follow
 * fixes-accounts.md. Pure helpers and small display components only, with
 * synthetic shapes; the screens themselves are covered by the gallery test
 * tests/e2e/dc-accounts.e2e.ts.
 */

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

const NONE: Record<ReceiptAction, ActionBlock> = {
  verify: 'wrong_state',
  reject: 'wrong_state',
  cheque_clear: 'wrong_state',
  cheque_mark: 'wrong_state',
  cheque_represent: 'wrong_state',
  reverse: 'wrong_state',
  correct: 'wrong_state',
};

function receipt(n: number, extra: Partial<ReceiptView> = {}): ReceiptView {
  return {
    receiptId: `r-${n}`,
    receiptNo: `R-${n}`,
    mode: 'bank_transfer',
    status: 'verified',
    amountPaise: '2500000',
    receivedOn: '2026-11-03',
    branchName: 'Delhi',
    collectorName: null,
    payerName: 'Synthetic Payer',
    payerPanMasked: null,
    payerMobileMasked: null,
    reference: null,
    chequeNumber: null,
    micrCode: null,
    chequeDate: null,
    rejectionKind: null,
    reversalKind: null,
    reason: null,
    correctsReceiptNo: null,
    correctedByReceiptNo: null,
    recordedByName: 'Synthetic Accounts A',
    recordedAt: '2026-11-03T06:30:00Z',
    verifiedByName: null,
    verifiedAt: null,
    outcomeDate: null,
    policyVersionNo: 1,
    evidence: [],
    actions: NONE,
    destination: null,
    ...extra,
  };
}

function deal(extra: { receipts?: ReceiptView[]; billing?: 'draft' | 'verified' | null; review?: 'pending' | 'returned' | 'approved' | null } = {}): AccountsDealDetail {
  const billing = extra.billing === undefined ? 'verified' : extra.billing;
  const review = extra.review === undefined ? 'approved' : extra.review;
  return {
    dealId: 'd-1',
    dealReference: 'SYN-1',
    dealTitle: 'Synthetic deal',
    receipts: extra.receipts ?? [],
    billing: billing ? ({ status: billing } as AccountsDealDetail['billing']) : null,
    booking: review ? ({ reviewStatus: review } as AccountsDealDetail['booking']) : null,
  } as AccountsDealDetail;
}

const item = (extra: Partial<AccountsQueueItem> = {}): AccountsQueueItem => ({
  dealId: 'd-1',
  dealReference: 'SYN-1',
  dealTitle: 'Synthetic deal',
  branchName: 'Delhi',
  hasConfirmedBooking: true,
  billingStatus: 'verified',
  reviewStatus: 'approved',
  money: { availablePaise: '0', awaitingVerificationPaise: '0', chequesAwaitingClearancePaise: '0' },
  updatedAt: '2026-11-03T09:00:00Z',
  ...extra,
});

const waitingForMe = receipt(1, { status: 'recorded', actions: { ...NONE, verify: null, reject: null } });
const hrefOf = (t: string) => `/x?tab=${t}`;

describe('DC4 Accounts deal tabs', () => {
  it('shows Package · Receipts · Documents, in that order', () => {
    expect(ACCOUNTS_DEAL_PAGE_TABS).toEqual(['package', 'receipts', 'documents']);
    expect(ACCOUNTS_DEAL_PAGE_TABS.map((t) => ACCOUNTS_DEAL_PAGE_TAB_LABEL[t])).toEqual(['Package', 'Receipts', 'Documents']);
  });

  it('every old tab address opens a sensible tab and is rewritten in the address', () => {
    expect(Object.keys(ACCOUNTS_DEAL_TAB_ALIAS).sort()).toEqual(['dues', 'money', 'refunds', 'review']);
    expect(parseAccountsDealPageTab('review', 'receipts')).toEqual({ tab: 'package', fromAddress: false });
    for (const old of ['money', 'dues', 'refunds']) expect(parseAccountsDealPageTab(old, 'package'), old).toEqual({ tab: 'receipts', fromAddress: false });
    for (const tab of ACCOUNTS_DEAL_PAGE_TABS) expect(parseAccountsDealPageTab(tab, 'receipts')).toEqual({ tab, fromAddress: true });
  });

  it('an unknown or prototype-named value gives the tab of the next action', () => {
    for (const raw of [undefined, '', 'history', 'Package', 'constructor', '__proto__', 'hasOwnProperty', 3, null]) {
      expect(parseAccountsDealPageTab(raw, 'package'), String(raw)).toEqual({ tab: 'package', fromAddress: false });
    }
  });

  it('the next-action tab: a receipt not checked yet, then a package waiting, else Receipts', () => {
    expect(accountsDealNextTab({ receiptsNotChecked: 1, packageWaiting: true })).toBe('receipts');
    expect(accountsDealNextTab({ receiptsNotChecked: 0, packageWaiting: true })).toBe('package');
    expect(accountsDealNextTab({ receiptsNotChecked: 0, packageWaiting: false })).toBe('receipts');
    expect(accountsDealTabOf(deal({ review: 'pending' }), undefined).tab).toBe('package');
    expect(accountsDealTabOf(deal({ review: 'pending', receipts: [waitingForMe] }), 'nope').tab).toBe('receipts');
    expect(accountsDealTabOf(deal({ review: 'pending' }), 'dues')).toEqual({ tab: 'receipts', fromAddress: false });
  });
});

describe('DC4 header "Next:"', () => {
  it('a package waiting: approve or return it; without billing details, add them first', () => {
    const waiting = accountsDealNext(deal({ review: 'pending' }), 'receipts', hrefOf)!;
    expect(waiting.text).toBe('approve or return the package');
    expect(waiting.button).toEqual({ label: 'Open the package', href: '/x?tab=package' });
    expect(accountsDealNext(deal({ review: 'pending' }), 'package', hrefOf)!.button).toEqual({ label: 'Open the package', jumpTo: 'fin-booking-section' });
    const noBilling = accountsDealNext(deal({ review: 'pending', billing: null }), 'package', hrefOf)!;
    expect(noBilling.text).toBe('add the billing details, then approve the package');
    expect(noBilling.button).toEqual({ label: 'Add billing details', jumpTo: 'fin-billing-section' });
  });

  it('billing saved but not checked is not a step of its own: "Approve package" checks it', () => {
    const next = accountsDealNext(deal({ billing: 'draft' }), 'receipts', hrefOf)!;
    expect(next.text).toBe('nothing waiting.');
    expect(next.button).toBeUndefined();
  });

  it('a receipt waiting for this person comes first; returned and nothing waiting have no button', () => {
    expect(accountsDealNext(deal({ review: 'pending', receipts: [waitingForMe] }), 'package', hrefOf)!.button).toEqual({ label: 'Verify receipt', href: '/x?tab=receipts' });
    expect(accountsDealNext(deal({ review: 'returned' }), 'package', hrefOf)).toEqual({ text: 'Sales fixes the package and sends it again.' });
    expect(accountsDealNext(deal(), 'receipts', hrefOf)).toEqual({ text: 'nothing waiting.' });
  });

  it('only the Deal’s own seller or owner is kept from checking: another Accounts person does it', () => {
    const conflict = receipt(2, { status: 'recorded', actions: { ...NONE, verify: 'deal_conflict', reject: 'deal_conflict' } });
    expect(accountsDealNext(deal({ receipts: [conflict] }), 'receipts', hrefOf)).toEqual({ text: 'another Accounts person checks the receipt waiting on this deal.' });
  });
});

describe('DC4 Packages to approve', () => {
  it('filter chips: waiting, returned, all; the receipt filters stay reachable by address only', () => {
    expect(QUEUE_FILTERS.filter((f) => f.tab).map((f) => f.label)).toEqual(['Waiting for approval', 'Returned to Sales', 'All']);
    expect(QUEUE_FILTERS.filter((f) => !f.tab).map((f) => f.value)).toEqual(['awaiting_verification', 'cheques_pending']);
  });

  it('the row asks for the package first, then a receipt, then a cheque', () => {
    const awaiting = { availablePaise: '0', awaitingVerificationPaise: '100', chequesAwaitingClearancePaise: '0' };
    expect(queueRowNext(item({ reviewStatus: 'pending', money: awaiting }))).toEqual({ text: 'Approve or return the package', button: { label: 'Open package', tab: 'package' } });
    expect(queueRowNext(item({ reviewStatus: 'pending', billingStatus: null })).text).toBe('Add the billing details, then approve');
    expect(queueRowNext(item({ money: awaiting }))).toEqual({ text: 'A receipt is not checked yet', button: { label: 'Verify', tab: 'receipts' } });
    expect(queueRowNext(item({ reviewStatus: 'returned' }))).toEqual({ text: 'Sales fixes it and sends it again', button: null });
    expect(queueRowNext(item({ money: { availablePaise: '0', awaitingVerificationPaise: '0', chequesAwaitingClearancePaise: '500' } })).button).toEqual({ label: 'Open receipts', tab: 'receipts' });
    expect(queueRowNext(item({ billingStatus: 'draft' }))).toEqual({ text: 'Nothing waiting', button: null });
    expect(queueRowNext(item({ hasConfirmedBooking: false, billingStatus: null, reviewStatus: null })).button).toBeNull();
  });
});

describe('DC4 words', () => {
  it('package, billing and switch words', () => {
    expect(REVIEW_STATUS_LABEL).toEqual({ pending: 'Waiting for approval', returned: 'Returned to Sales', approved: 'Approved' });
    expect(BILLING_STATUS_LABEL).toEqual({ draft: 'Billing not checked yet', verified: 'Billing checked' });
    expect(billingText(null)).toBe('Billing not entered yet');
    expect(DC_OFF_TEXT).toBe('Not switched on yet.');
    expect(DC_SWITCHES_ON).toEqual({ packageSingleApproval: true, receiptOnePerson: true });
  });

  it('receipt words: "Received", "Cheque waiting for the bank", "Not checked yet"', () => {
    expect(receiptStatusText('verified', false, null, null)).toBe('Received');
    expect(receiptStatusText('cleared', true, null, null)).toBe('Received');
    expect(receiptStatusText('pending_clearance', true, null, null)).toBe('Cheque waiting for the bank');
    expect(receiptStatusText('recorded', false, null, null)).toBe('Not checked yet');
    expect(receiptStatusText('recorded', true, null, null)).toBe('Cheque not checked yet');
  });

  it('a cheque blocked for its proof gets the short line; other blocks keep their text', () => {
    expect(receiptBlockText('evidence_required', 'cheque')).toBe('Upload the bank proof first, in Details.');
    expect(receiptBlockText('evidence_required', 'upi')).toBe('Upload the required proof first.');
    expect(receiptBlockText('wrong_state', 'cheque')).toBe('Not possible in the current state.');
  });

  it('Customer payments words, filters and the row link to the reported payment', () => {
    expect(ACCOUNTS_CLAIM_STATUS_LABEL.reported).toBe('To check');
    expect(ACCOUNTS_CLAIM_STATUS_LABEL.verified).toBe('Checked');
    expect(ACCOUNTS_CLAIM_STATUS_LABEL.pending_clearance).toBe('Cheque waiting for the bank');
    expect(CUSTOMER_PAYMENTS_FILTER_LABEL).toEqual({ reported: 'To check', linked: 'Checked', closed: 'Money not found', all: 'All' });
    expect(claimHref({ dealId: 'd-1', claimId: 'c-1' })).toBe('/app/accounts/deals/d-1?tab=receipts#claim-c-1');
  });
});

describe('DC4 display pieces', () => {
  it('money: one figure, plus cheques and receipts not checked only when not zero', () => {
    const one = html(createElement(MoneyFigures, { money: { availablePaise: '1000000', awaitingVerificationPaise: '0', chequesAwaitingClearancePaise: '0' } }));
    expect(one).toContain('Customer money received');
    expect(one).toContain('₹10,000.00');
    expect(one).not.toContain('Cheques waiting for the bank');
    expect(one).not.toContain('Recorded, not checked yet');
    const all = html(createElement(MoneyFigures, { money: { availablePaise: '0', awaitingVerificationPaise: '250000', chequesAwaitingClearancePaise: '500000' } }));
    expect(all).toContain('Cheques waiting for the bank');
    expect(all).toContain('Recorded, not checked yet');
  });

  it('pills carry the words as text', () => {
    expect(html(createElement(ReviewPill, { status: 'pending' }))).toContain('Waiting for approval');
    expect(html(createElement(ReviewPill, { status: null }))).toContain('No package submitted yet');
    expect(html(createElement(BillingPill, { status: null }))).toContain('Billing not entered yet');
    expect(html(createElement(BillingPill, { status: 'verified' }))).toContain('Billing checked');
  });

  it('the package names every service sold, one per line', () => {
    const booking = {
      bookingVersionId: 'bv',
      versionNo: 1,
      sellingTotalPaise: '12000000',
      serviceType: 'package',
      listPricePaise: null,
      discountPaise: null,
      services: [
        { itemNo: 1, serviceType: 'hotel' },
        { itemNo: 2, serviceType: 'hotel' },
        { itemNo: 3, serviceType: 'flight' },
      ],
      paymentPlan: null,
    } as unknown as BookingReviewView;
    const out = html(createElement(AccountsPackageReview, { booking }));
    expect(out).toContain('Services sold');
    expect(out).toContain('1. Hotel</li>');
    expect(out).toContain('2. Hotel</li>');
    expect(out).toContain('3. Flight</li>');
  });

  it('receipts left unchecked: hidden when none, else each deal with a Verify link to its receipts', () => {
    expect(html(createElement(UncheckedReceiptsList, { items: [] }))).toBe('');
    const out = html(
      createElement(UncheckedReceiptsList, {
        items: [item({ dealId: 'd-9', dealReference: 'SYN-9', money: { availablePaise: '0', awaitingVerificationPaise: '250000', chequesAwaitingClearancePaise: '0' } })],
        hasMore: true,
      }),
    );
    expect(out).toContain('Receipts left unchecked');
    expect(out).toContain('Not checked yet: ₹2,500.00');
    expect(out).toContain('href="/app/accounts/deals/d-9?tab=receipts"');
    expect(out).toContain('href="/app/accounts?filter=awaiting_verification"');
  });
});
