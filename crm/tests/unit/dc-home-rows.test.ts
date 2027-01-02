import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SectionsViewer } from '@/app/app/sections';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';
import type { SupplierMoneyHomeCounts } from '@/modules/supplier-money/contracts';
import {
  flightRows,
  HOME_ROW_LABEL,
  homeRowButtonText,
  homeRows,
  homeRowsFor,
  homeSummaryText,
  HomeView,
  NO_HOME_ROLES,
  purchaseChangeRows,
  supplierMoneyRows,
  visaRows,
  type HomeRow,
} from '@/views/home-view';
import { withoutCoveredRows } from '@/views/home-rows';

/*
 * Declutter DC1 (build contract section 4): Home rows. Short row names, one
 * drafts row, no rows for hidden areas (quotations, payment requests, hotel
 * go-ahead, supplier payments, company funding, department costs, flight
 * payments, visa fees), one Purchase queue row, one Flight queue row, receipts
 * only while some are left, the Manager approvals count from the narrowed read
 * when the page has it, and a header that counts lists. Synthetic counts only.
 */

const ZERO: MyWorkCounts = { waitingForMe: 0, returnedToMe: 0, missingDetails: 0, intakeNeeded: 0, receiptsToVerify: null, requestsToApprove: null };

const NO_MONEY = Object.fromEntries(
  [
    'requestsToApprove',
    'purchaseTasksNotTaken',
    'purchaseWaitingForGoAhead',
    'purchaseCostsWaitingForManager',
    'paymentRequestsReturned',
    'supplierInvoicesMissing',
    'goAheadToApprove',
    'supplierPaymentsToApprove',
    'supplierPaymentsToRecord',
    'supplierPaymentsToVerify',
    'supplierDocumentsToReview',
    'fundingToApprove',
    'fundingToRecover',
    'managerApprovals',
    'flightFaresToApprove',
    'flightPaymentsReturned',
    'flightPaymentsMissing',
  ].map((k) => [k, null]),
) as unknown as SupplierMoneyHomeCounts;

const HIDDEN_KEYS = [
  'paymentRequestsReturned',
  'supplierInvoicesMissing',
  'goAheadToApprove',
  'supplierPaymentsToApprove',
  'supplierPaymentsToRecord',
  'supplierPaymentsToVerify',
  'supplierDocumentsToReview',
  'fundingToApprove',
  'fundingToRecover',
  'flightPaymentsReturned',
  'flightPaymentsMissing',
  'expensesToReview',
  'quotationDraftsToFinish',
  'acceptedQuotesToLink',
  'missingDetails',
  'visaFeesReturned',
  'visaFeesWithoutReceipt',
];

const shape = (rows: HomeRow[]) => rows.map((r) => [r.key, r.label, r.count, r.href]);

describe('the kept row words (build contract section 4)', () => {
  it('one place for every kept label', () => {
    expect(HOME_ROW_LABEL).toMatchObject({
      returnedToMe: 'Returned by Accounts',
      drafts: 'Booking drafts to finish',
      intakeNeeded: 'Confirmed Deals needing a booking',
      purchaseQueue: 'Purchase tasks to take or finish',
      flightQueue: 'Flight tasks to take or finish',
      // QU5: the desk rows split into New tasks and My tasks.
      purchaseTasksNew: 'New Purchase tasks',
      purchaseTasksMine: 'My Purchase tasks',
      flightTasksNew: 'New Flight tasks',
      flightTasksMine: 'My Flight tasks',
      visaTasksNew: 'New Visa and passport tasks',
      visaTasksMine: 'My Visa and passport tasks',
      flightBookingChanged: 'Booking changed, review',
      noticesUnread: 'Notices',
      flightReadyToFinish: 'Tickets to mark done',
      visaQueue: 'Visa and passport tasks to take or finish',
      packagesToApprove: 'Packages to approve',
      claimsToProcess: 'Reported payments to check',
      receiptsToVerify: 'Receipts to verify',
      managerApprovals: 'Approvals waiting for you',
    });
    // No new label carries an em dash or a "(your deals)" scope.
    for (const label of Object.values(HOME_ROW_LABEL)) {
      expect(label).not.toContain('—');
      expect(label).not.toMatch(/\(your /);
    }
  });
});

describe('homeRows (my_work_counts)', () => {
  it('Sales: one drafts row (the drafts count, never drafts plus missing details), Returned, Needs booking', () => {
    const counts: MyWorkCounts = { ...ZERO, waitingForMe: 3, draftsToContinue: 3, missingDetails: 2, returnedToMe: 1, intakeNeeded: 4 };
    expect(shape(homeRows(counts, { ...NO_HOME_ROLES, bookings: true }))).toEqual([
      ['draftsToContinue', 'Booking drafts to finish', 3, '/app/deals'],
      ['returnedToMe', 'Returned by Accounts', 1, '/app/deals'],
      ['intakeNeeded', 'Confirmed Deals needing a booking', 4, '/app/deals'],
    ]);
  });

  it('an older read without the drafts count: the waiting row is the drafts row, still one row', () => {
    const rows = homeRows({ ...ZERO, waitingForMe: 5, missingDetails: 1, intakeNeeded: 2 }, { ...NO_HOME_ROLES, bookings: true, branchManager: true });
    expect(shape(rows)).toEqual([
      ['waitingForMe', 'Booking drafts to finish', 5, '/app/deals'],
      ['returnedToMe', 'Returned by Accounts', 0, '/app/deals'],
      ['intakeNeeded', 'Confirmed Deals needing a booking', 2, '/app/deals'],
    ]);
    expect(homeRowButtonText(rows[0]!)).toBe('Open 5 drafts');
  });

  it('no quotation rows, even with the old quotations flag and quotation counts in the read', () => {
    const counts: MyWorkCounts = { ...ZERO, waitingForMe: 3, draftsToContinue: 3, quotationDraftsToFinish: 6, acceptedQuotesToLink: 2 };
    const rows = homeRows(counts, { ...NO_HOME_ROLES, bookings: true, quotations: true });
    expect(rows.map((r) => r.key)).not.toContain('quotationDraftsToFinish');
    expect(rows.map((r) => r.key)).not.toContain('acceptedQuotesToLink');
    expect(rows.some((r) => r.href.startsWith('/app/quotations'))).toBe(false);
  });

  it('Accounts: Packages to approve, Customer payments to check, receipts only while some are left; no Department costs', () => {
    const roles = { ...NO_HOME_ROLES, accounts: true };
    const counts: MyWorkCounts = { ...ZERO, waitingForMe: 4, claimsToProcess: 1, receiptsToVerify: 2, expensesToReview: 3 };
    const rows = homeRows(counts, roles);
    expect(shape(rows)).toEqual([
      ['waitingForMe', 'Packages to approve', 4, '/app/accounts'],
      ['claimsToProcess', 'Reported payments to check', 1, '/app/accounts/claims'],
      ['receiptsToVerify', 'Receipts to verify', 2, '/app/accounts/claims'],
    ]);
    expect(rows.map(homeRowButtonText)).toEqual(['Review 4 packages', 'Check 1 payment', 'Check 2 receipts']);
    expect(homeRows({ ...counts, receiptsToVerify: 0 }, roles).map((r) => r.key)).toEqual(['waitingForMe', 'claimsToProcess']);
    expect(homeRows({ ...counts, receiptsToVerify: null }, roles).map((r) => r.key)).toEqual(['waitingForMe', 'claimsToProcess']);
  });

  it('Sales + Purchase: the drafts row and the Purchase queue row, never one merged total', () => {
    const rows = homeRows({ ...ZERO, waitingForMe: 7, draftsToContinue: 3 }, { ...NO_HOME_ROLES, bookings: true, purchase: true });
    expect(shape(rows).slice(0, 2)).toEqual([
      ['draftsToContinue', 'Booking drafts to finish', 3, '/app/deals'],
      ['waitingForMe', 'Purchase tasks to take or finish', 4, '/app/purchase'],
    ]);
    expect(homeRowButtonText(rows[1]!)).toBe('Open 4 tasks');
  });

  it('several queue roles: one combined row that says "waiting"', () => {
    const rows = homeRows({ ...ZERO, waitingForMe: 7 }, { ...NO_HOME_ROLES, purchase: true, accounts: true });
    const waiting = rows.find((r) => r.key === 'waitingForMe')!;
    expect(waiting.label).toBe('Waiting for you across your roles');
    expect(homeRowButtonText(waiting)).toBe('Open 7 waiting');
  });

  it('Visa only: the Visa queue row from visaTasksWaiting', () => {
    const rows = homeRows({ ...ZERO, waitingForMe: 2, visaTasksWaiting: 2 }, { ...NO_HOME_ROLES, visa: true });
    expect(shape(rows)).toEqual([['visaTasksWaiting', 'Visa and passport tasks to take or finish', 2, '/app/visa']]);
    expect(homeRowButtonText(rows[0]!)).toBe('Open 2 tasks');
  });
});

describe('supplierMoneyRows', () => {
  it('hidden areas never get a row, for any role', () => {
    const all = Object.fromEntries(Object.keys(NO_MONEY).map((k) => [k, 3])) as unknown as SupplierMoneyHomeCounts;
    const roles = { ...NO_HOME_ROLES, purchase: true, accounts: true, branchManager: true, flight: true };
    const keys = supplierMoneyRows(all, roles).map((r) => r.key);
    expect(keys).toEqual(['purchaseTasksNotTaken', 'purchaseWaitingForGoAhead', 'purchaseCostsWaitingForManager', 'managerApprovals']);
    for (const key of HIDDEN_KEYS) expect(keys).not.toContain(key);
  });

  it('Purchase rows: words and the list each opens', () => {
    const rows = supplierMoneyRows({ ...NO_MONEY, purchaseTasksNotTaken: 2, purchaseWaitingForGoAhead: 1, purchaseCostsWaitingForManager: 0 }, { ...NO_HOME_ROLES, purchase: true });
    expect(shape(rows)).toEqual([
      ['purchaseTasksNotTaken', 'Purchase tasks not taken', 2, '/app/purchase?show=not_taken'],
      // QU5: both are parts of My tasks; each opens My tasks on its own chip.
      ['purchaseWaitingForGoAhead', 'Your hotel tasks waiting for package approval', 1, '/app/purchase?show=mine&chip=goahead'],
      ['purchaseCostsWaitingForManager', 'Your costs waiting for Manager', 0, '/app/purchase?show=mine&chip=budget'],
    ]);
  });

  it('Manager: the narrowed approvals count when the page has it, else the count in this read; null is hidden', () => {
    const roles = { ...NO_HOME_ROLES, branchManager: true };
    const counts = { ...NO_MONEY, managerApprovals: 9, requestsToApprove: 9 };
    expect(shape(supplierMoneyRows(counts, roles, 2))).toEqual([['managerApprovals', 'Approvals waiting for you', 2, '/app/approvals']]);
    expect(supplierMoneyRows(counts, roles, 0)[0]!.count).toBe(0);
    expect(supplierMoneyRows(counts, roles)[0]!.count).toBe(9);
    expect(supplierMoneyRows(counts, roles, null)[0]!.count).toBe(9);
    expect(supplierMoneyRows({ ...NO_MONEY, requestsToApprove: 4 }, roles)[0]!.count).toBe(4);
    expect(supplierMoneyRows(NO_MONEY, roles)).toEqual([]);
    expect(homeRowButtonText(supplierMoneyRows(counts, roles, 2)[0]!)).toBe('Open 2 approvals');
  });
});

describe('flightRows and visaRows', () => {
  const flight = {
    flightDealsNotTaken: 2,
    flightDealsMine: 3,
    flightBookingChanged: null,
    flightChangesDecided: null,
    flightReadyToFinish: 1,
    salesFlightChangesToDecide: null,
    salesTravellersToName: null,
  };

  it('QU5: New Flight tasks and My Flight tasks, each opening its tab; Tickets to mark done; no flight payment rows', () => {
    const money = { ...NO_MONEY, flightPaymentsReturned: 4, flightPaymentsMissing: 5 };
    const rows = flightRows(flight, money, { ...NO_HOME_ROLES, flight: true });
    expect(shape(rows)).toEqual([
      ['flightDealsNotTaken', 'New Flight tasks', 2, '/app/flight?show=not_taken'],
      ['flightDealsMine', 'My Flight tasks', 3, '/app/flight?show=mine'],
      ['flightReadyToFinish', 'Tickets to mark done', 1, '/app/flight?show=mine&only=ready'],
    ]);
    expect(rows.map(homeRowButtonText)).toEqual(['Open 2 tasks', 'Open 3 tasks', 'Finish 1 ticket']);
    expect(flightRows({ ...flight, flightDealsMine: null }, null, { ...NO_HOME_ROLES, flight: true }).map((r) => r.key)).toEqual(['flightDealsNotTaken', 'flightReadyToFinish']);
    expect(flightRows({ ...flight, flightDealsNotTaken: null, flightDealsMine: null }, null, { ...NO_HOME_ROLES, flight: true }).map((r) => r.key)).toEqual(['flightReadyToFinish']);
  });

  it('no visa fee rows', () => {
    const counts = {
      visaApplicantsWaitingResult: 1,
      visaHandoverPending: 1,
      visaFeesReturned: 2,
      visaFeesWithoutReceipt: 3,
      visaTravellerChanged: 1,
      salesVisaResultsToSee: null,
    } as unknown as Parameters<typeof visaRows>[0];
    const keys = visaRows(counts, { ...NO_HOME_ROLES, visa: true }).map((r) => r.key);
    expect(keys).toEqual(['visaApplicantsWaitingResult', 'visaHandoverPending', 'visaTravellerChanged']);
  });
});

describe('purchaseChangeRows (purchase_home_counts; issues batch 2, PU2 item 21)', () => {
  const T1 = 'a0000000-0000-4000-8000-000000000001';
  const purchase = { ...NO_HOME_ROLES, purchase: true };

  it('"Checks before travel due" opens the earliest task at the pre-tour card, else my Purchase tasks on the chip', () => {
    const rows = purchaseChangeRows({ purchaseBookingChanged: 0, purchaseBookingChangedTaskId: null, purchasePretourDue: 2, purchasePretourTaskId: T1 }, purchase);
    expect(shape(rows)).toEqual([['purchasePretourDue', 'Checks before travel due', 2, `/app/purchase/${T1}?tab=work#work-pretour`]]);
    expect(rows.map(homeRowButtonText)).toEqual(['Open task']);
    const mine = purchaseChangeRows({ purchaseBookingChanged: 0, purchaseBookingChangedTaskId: null, purchasePretourDue: 1, purchasePretourTaskId: null }, purchase);
    expect(shape(mine)).toEqual([['purchasePretourDue', 'Checks before travel due', 1, '/app/purchase?show=mine&chip=pretour']]);
    // Without one task behind the row, the button is named for the count.
    expect(mine.map(homeRowButtonText)).toEqual(['Open 1 task']);
  });

  it('hidden at 0, at null and on an older read without the keys; the booking-changed row is unchanged beside it', () => {
    expect(purchaseChangeRows({ purchaseBookingChanged: 0, purchaseBookingChangedTaskId: null, purchasePretourDue: 0, purchasePretourTaskId: null }, purchase)).toEqual([]);
    expect(purchaseChangeRows({ purchaseBookingChanged: 0, purchaseBookingChangedTaskId: null, purchasePretourDue: null }, purchase)).toEqual([]);
    expect(purchaseChangeRows({ purchaseBookingChanged: 0, purchaseBookingChangedTaskId: null }, purchase)).toEqual([]);
    const both = purchaseChangeRows({ purchaseBookingChanged: 1, purchaseBookingChangedTaskId: T1, purchasePretourDue: 1, purchasePretourTaskId: T1 }, purchase);
    expect(both.map((r) => r.key)).toEqual(['purchaseBookingChanged', 'purchasePretourDue']);
    // Not a Purchase holder: no row, whatever the counts.
    expect(purchaseChangeRows({ purchaseBookingChanged: 1, purchaseBookingChangedTaskId: T1, purchasePretourDue: 1, purchasePretourTaskId: T1 }, NO_HOME_ROLES)).toEqual([]);
  });
});

describe('homeRowsFor: one row per list, and only addresses the menu offers', () => {
  const row = (over: Partial<HomeRow>): HomeRow => ({ key: 'draftsToContinue', label: 'x', count: 1, href: '/app/deals', action: 'Open Deals', icon: (() => null) as unknown as HomeRow['icon'], ...over });

  it('the Purchase queue row covers "not taken yet", so that row is left out; without the queue row it stays', () => {
    const queue = row({ key: 'waitingForMe', label: HOME_ROW_LABEL.purchaseQueue, href: '/app/purchase' });
    const notTaken = row({ key: 'purchaseTasksNotTaken', label: HOME_ROW_LABEL.purchaseNotTaken, href: '/app/purchase' });
    expect(withoutCoveredRows([queue, notTaken]).map((r) => r.key)).toEqual(['waitingForMe']);
    expect(homeRowsFor([queue, notTaken]).map((r) => r.key)).toEqual(['waitingForMe']);
    const across = row({ key: 'waitingForMe', label: HOME_ROW_LABEL.acrossRoles, href: '/app/purchase' });
    expect(homeRowsFor([across, notTaken]).map((r) => r.key)).toEqual(['waitingForMe', 'purchaseTasksNotTaken']);
  });

  it('a row to a hidden address never shows, even for a viewer who once had it in the menu', () => {
    const accounts: SectionsViewer = { canAdministerStaff: false, canManageGrants: false, canUseAccounts: true, canCheckCustomers: true };
    const rows = [
      row({ key: 'waitingForMe', href: '/app/accounts' }),
      row({ key: 'claimsToProcess', href: '/app/accounts/claims' }),
      row({ key: 'goAheadToApprove', href: '/app/accounts/go-ahead' }),
      row({ key: 'expensesToReview', href: '/app/accounts/expenses' }),
      row({ key: 'quotationDraftsToFinish', href: '/app/quotations?filter=to_finish' }),
    ];
    expect(homeRowsFor(rows, accounts).map((r) => r.key)).toEqual(['waitingForMe', 'claimsToProcess']);
  });
});

describe('the header line counts lists, never a total of overlapping counts', () => {
  it('words for none, one and several; a Manager hears "in your branch"', () => {
    expect(homeSummaryText([])).toBe('Nothing needs you right now.');
    expect(homeSummaryText([{ count: 0 }, { count: 0 }])).toBe('Nothing needs you right now.');
    expect(homeSummaryText([{ count: 4 }, { count: 0 }])).toBe('1 list has work waiting for you.');
    expect(homeSummaryText([{ count: 5 }, { count: 1 }, { count: 0 }])).toBe('2 lists have work waiting for you.');
    expect(homeSummaryText([{ count: 5 }, { count: 2 }], true)).toBe('2 lists have work waiting for you in your branch.');
  });
});

describe('HomeView', () => {
  const render = (props: Partial<Parameters<typeof HomeView>[0]>) => renderToStaticMarkup(createElement(HomeView, { displayName: 'Synthetic Sales', ...props }));

  it('work waiting: the first row button is the one primary; the header has no button; no "does not do yet" fold', () => {
    const html = render({ roles: { ...NO_HOME_ROLES, bookings: true }, myWork: { ...ZERO, waitingForMe: 3, draftsToContinue: 3, returnedToMe: 1 } });
    expect(html).toContain('2 lists have work waiting for you.');
    expect(html.match(/data-slot="home-primary"/g)).toHaveLength(1);
    const firstButton = /<tbody[^]*?<a [^>]*>/.exec(html)?.[0] ?? '';
    expect(firstButton).toContain('data-slot="home-primary"');
    expect(firstButton).toContain('href="/app/deals"');
    expect(html).not.toContain('What this CRM does not do yet');
    expect(html).not.toContain('Not available yet');
    expect(html).not.toContain('Open Deals');
  });

  it('nothing waiting: the header button (the main queue) is the one primary', () => {
    const html = render({ roles: { ...NO_HOME_ROLES, bookings: true }, myWork: ZERO });
    expect(html).toContain('Nothing needs you right now.');
    expect(html.match(/data-slot="home-primary"/g)).toHaveLength(1);
    const primary = /<a [^>]*data-slot="home-primary"[^>]*>([^<]*)<\/a>/.exec(html);
    expect(primary?.[1]).toBe('Open Deals');
    expect(primary?.[0]).toContain('href="/app/deals"');
  });

  it('counts unavailable: said in words, the header button stays, never zero', () => {
    const html = render({ roles: { ...NO_HOME_ROLES, accounts: true }, myWork: null });
    expect(html).toContain('Counts did not load. Reload the page. Nothing else is affected.');
    expect(html).toContain('Open Packages to approve');
    expect(html).not.toContain('Nothing needs you');
  });

  it('a Manager sees the narrowed approvals count when the page passes it', () => {
    const html = render({
      roles: { ...NO_HOME_ROLES, bookings: true, branchManager: true },
      myWork: { ...ZERO, waitingForMe: 0, draftsToContinue: 0 },
      supplierMoney: { ...NO_MONEY, managerApprovals: 9 },
      managerApprovalsTotal: 2,
    });
    expect(html).toContain('Approvals waiting for you');
    expect(html).toContain('Open 2 approvals');
    expect(html).toContain('1 list has work waiting for you in your branch.');
  });
});
