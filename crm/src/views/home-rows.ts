import type { LucideIcon } from 'lucide-react';
import { mayOpenAddress, type SectionsViewer } from '@/app/app/sections';
import { plural } from '@/lib/format';
import type { DealWorkFilter } from '@/modules/deals/workspace-contract';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';
import { PA_ACCOUNTS_PATH, PA_BANK_TO_CHECK_ID, PA_HOME_TEXT, paTaskHref, type SupplierPaymentCounts } from '@/modules/payment-approval/contracts';
import type { SupplierMoneyHomeCounts } from '@/modules/supplier-money/contracts';
import type { FlightHomeCounts } from './flight/types';
import type { VisaHomeCounts } from './visa/types';

/*
 * Home "What needs you" rows: the row shape, the words on each row's button
 * and the menu filter (UX redesign R2). Plain data and pure functions with no
 * React, Next.js or view imports, so the browser tests (tests/e2e/home.e2e.ts)
 * can load them in Node. home-view.tsx re-exports everything here.
 */

/** One "What needs you" row: what, how many, and one button to an existing address. */
export interface HomeRow {
  key:
    | keyof MyWorkCounts
    | keyof SupplierMoneyHomeCounts
    | keyof FlightHomeCounts
    | FlightMoneyHomeKey
    | keyof VisaHomeCounts
    | 'purchaseBookingChanged'
    | 'purchasePretourDue'
    | SupplierPaymentHomeKey
    /** Issues batch 5 (QU5): the Notices row (notice_unread_count). */
    | 'noticesUnread';
  label: string;
  count: number;
  href: string;
  action: string;
  /** The button opens one record, so it shows `action` as it is and never the count (homeRowButtonText). */
  opensOne?: boolean;
  icon: LucideIcon;
}

/**
 * Deals work filters (switch deals_work_filters): the two switches Home needs
 * to link its Sales and Manager rows to the filtered Deals list. Absent or
 * null = off.
 */
export interface HomeDealsWork {
  /** workflow_settings.deals_work_filters. */
  on: boolean;
  /** workflow_settings.intake_prompt_enabled: "Needs booking" exists only while it is on (same rule as its row). */
  intakePrompt: boolean;
}

/** The Deals list filters a Home row may open. */
export type HomeDealsWorkFilter = DealWorkFilter;

/**
 * Where a Sales or Manager row opens: `/app/deals?filter={kind}` while the
 * switch is on (needs booking only while the intake prompt is on too), else
 * the full list `/app/deals` exactly as before.
 */
export function dealsWorkHref(filter: HomeDealsWorkFilter, work: HomeDealsWork | null | undefined): string {
  if (!work?.on || (filter === 'needs_booking' && !work.intakePrompt)) return '/app/deals';
  return `/app/deals?filter=${filter}`;
}

/** Payment approval (batch 3): the supplier_payment_counts keys Home shows. */
export type SupplierPaymentHomeKey = 'accountsToPay' | 'accountsBankToCheck' | 'purchaseReturned';

/** Flight build: the flight payment keys Track B adds to supplier_money_home_counts (read defensively: absent = hidden). */
export type FlightMoneyHomeKey = 'flightPaymentsReturned' | 'flightPaymentsMissing' | 'flightFaresToApprove';

/**
 * Declutter (build contract section 4): the words of every kept Home row,
 * one place for the view and the tests. Rows not listed here keep the words
 * their own module gives them (Flight changes, Visa handovers and similar).
 */
export const HOME_ROW_LABEL = {
  returnedToMe: 'Returned by Accounts',
  /** missingDetails and draftsToContinue are one row; its count is the drafts, never the two added up. */
  drafts: 'Booking drafts to finish',
  intakeNeeded: 'Confirmed Deals needing a booking',
  acrossRoles: 'Waiting for you across your roles',
  /** Older database (no split counts): the one Purchase row. */
  purchaseQueue: 'Purchase tasks to take or finish',
  purchaseNotTaken: 'Purchase tasks not taken',
  /** Issues batch 5 (QU5, contract 4.2): the desk rows split into New tasks and My tasks, each opening its tab. */
  purchaseTasksNew: 'New Purchase tasks',
  purchaseTasksMine: 'My Purchase tasks',
  /** QU5: both are parts of My Purchase tasks, and "Your" says so. */
  purchaseWaitingForGoAhead: 'Your hotel tasks waiting for package approval',
  purchaseCostsWaitingForManager: 'Your costs waiting for Manager',
  purchaseBookingChanged: 'Bookings changed on your tasks',
  /** Issues batch 2 (PU2, item 21): pre-tour checks due on the person's own Purchase tasks. */
  purchasePretourDue: 'Checks before travel due',
  /** Kept for older callers; QU5 shows New Flight tasks and My Flight tasks instead. */
  flightQueue: 'Flight tasks to take or finish',
  flightTasksNew: 'New Flight tasks',
  flightTasksMine: 'My Flight tasks',
  flightBookingChanged: 'Booking changed, review',
  flightReadyToFinish: 'Tickets to mark done',
  /** Older database (no split counts): the one Visa row. */
  visaQueue: 'Visa and passport tasks to take or finish',
  visaTasksNew: 'New Visa and passport tasks',
  visaTasksMine: 'My Visa and passport tasks',
  packagesToApprove: 'Packages to approve',
  claimsToProcess: 'Reported payments to check',
  receiptsToVerify: 'Receipts to verify',
  managerApprovals: 'Approvals waiting for you',
  accountsToPay: PA_HOME_TEXT.accountsToPay,
  accountsBankToCheck: PA_HOME_TEXT.accountsBank,
  purchaseReturned: PA_HOME_TEXT.purchaseReturned,
  /** QU5: always last, never the page's primary button, not counted in the header line. */
  noticesUnread: 'Notices',
} as const;

/**
 * UX redesign R2 (SL-1, design plan 2.2): what a row's button does and to how
 * many, so the button is named for the count ("Open 3 drafts", "Check 2
 * payments"). [verb, one, many]; many defaults to one + "s". Declutter: rows
 * that are never shown any more (hidden areas) have no entry.
 */
const ROW_BUTTON: Partial<Record<HomeRow['key'], readonly [string, string, string?]>> = {
  draftsToContinue: ['Open', 'draft'],
  returnedToMe: ['Fix', 'booking'],
  intakeNeeded: ['Start', 'booking'],
  receiptsToVerify: ['Check', 'receipt'],
  claimsToProcess: ['Check', 'payment'],
  visaTasksWaiting: ['Open', 'task'],
  purchaseTasksNotTaken: ['Open', 'task'],
  purchaseWaitingForGoAhead: ['Open', 'task'],
  purchaseCostsWaitingForManager: ['Open', 'task'],
  managerApprovals: ['Open', 'approval'],
  flightDealsNotTaken: ['Open', 'task'],
  flightBookingChanged: ['Review', 'change'],
  flightChangesDecided: ['Open', 'decision'],
  flightTravellersNamed: ['Open', 'traveller'],
  flightReadyToFinish: ['Finish', 'ticket'],
  salesFlightChangesToDecide: ['Decide', 'change'],
  salesTravellersToName: ['Name', 'traveller'],
  visaApplicantsWaitingResult: ['Open', 'traveller'],
  visaHandoverPending: ['Finish', 'handover'],
  visaTravellerChanged: ['Review', 'change'],
  salesVisaResultsToSee: ['Open', 'result'],
  purchaseBookingChanged: ['Review', 'change'],
  purchasePretourDue: ['Open', 'task'],
  // Issues batch 5 (QU5, contract 4.2): the split desk rows and the Notices row.
  purchaseTasksNew: ['Open', 'task'],
  purchaseTasksMine: ['Open', 'task'],
  visaTasksNew: ['Open', 'task'],
  visaTasksMine: ['Open', 'task'],
  flightDealsMine: ['Open', 'task'],
  noticesUnread: ['Open', 'notice'],
  // Payment approval (batch 3, contract 9.2): "Pay N payments", "Check N suppliers".
  accountsToPay: ['Pay', 'payment'],
  accountsBankToCheck: ['Check', 'supplier'],
};

/** The combined "waiting" row: what it counts depends on the queue it opens. */
const WAITING_BUTTON: Record<string, readonly [string, string, string?]> = {
  '/app/deals': ['Open', 'draft'],
  '/app/purchase': ['Open', 'task'],
  '/app/visa': ['Open', 'task'],
  '/app/accounts': ['Review', 'package'],
};

/**
 * The words on a waiting row's button, named for the count. A row that opens
 * one record (`opensOne`: "Open Deal", "Open task", "Open oldest") keeps its
 * words: the count may cover more than that one record. A row with no entry
 * says "Open 3 waiting".
 */
export function homeRowButtonText(row: Pick<HomeRow, 'key' | 'count' | 'href' | 'action' | 'label' | 'opensOne'>): string {
  if (row.opensOne) return row.action;
  const path = row.href.split(/[?#]/)[0]!;
  const words = row.key === 'waitingForMe' && row.label !== HOME_ROW_LABEL.acrossRoles ? WAITING_BUTTON[path] : ROW_BUTTON[row.key];
  if (!words) return `Open ${plural(row.count, 'waiting', 'waiting')}`;
  const [verb, one, many] = words;
  return `${verb} ${plural(row.count, one, many)}`;
}

/**
 * The rows this person sees: with `sections` (the frame's menu flags), only
 * rows whose address the menu lets them open (sections.ts mayOpenAddress), so
 * Home and the menu never disagree. Without it (older callers, the preview
 * gallery) every row shows, as before. Every page still decides access itself.
 */
export function homeRowsFor(rows: HomeRow[], sections?: SectionsViewer): HomeRow[] {
  const kept = inHomeOrder(withoutCoveredRows(rows));
  return sections ? kept.filter((r) => mayOpenAddress(sections, r.href)) : kept;
}

/**
 * Declutter: one row per list. When the person's own waiting row already is
 * the Purchase queue ("Purchase tasks to take or finish", tasks not taken plus
 * their own in progress), the separate "not taken yet" row would repeat part
 * of the same number, so it is left out. QU5: so it is when "New Purchase
 * tasks" is there (the same number, from the split count).
 */
export function withoutCoveredRows(rows: HomeRow[]): HomeRow[] {
  const purchaseQueue = rows.some((r) => (r.key === 'waitingForMe' && r.label === HOME_ROW_LABEL.purchaseQueue) || r.key === 'purchaseTasksNew');
  return purchaseQueue ? rows.filter((r) => r.key !== 'purchaseTasksNotTaken') : rows;
}

/**
 * QU5 (contract 4.2): the order of each desk's rows, which come from several
 * reads. A desk's rows are put together, in this order, where its first row
 * stands; every other row keeps its place. The Notices row is always last.
 */
const DESK_ROW_ORDER: ReadonlyArray<ReadonlyArray<HomeRow['key']>> = [
  [
    'purchaseTasksNew',
    'purchaseTasksMine',
    'purchasePretourDue',
    'purchaseReturned',
    'purchaseWaitingForGoAhead',
    'purchaseCostsWaitingForManager',
    'purchaseBookingChanged',
  ],
  ['flightDealsNotTaken', 'flightDealsMine', 'flightBookingChanged', 'flightChangesDecided', 'flightTravellersNamed', 'flightReadyToFinish'],
  ['visaTasksNew', 'visaTasksMine', 'visaApplicantsWaitingResult', 'visaHandoverPending', 'visaTravellerChanged'],
];

export function inHomeOrder(rows: HomeRow[]): HomeRow[] {
  let out = rows.filter((r) => r.key !== 'noticesUnread');
  for (const order of DESK_ROW_ORDER) {
    const first = out.findIndex((r) => order.includes(r.key));
    if (first < 0) continue;
    const group = out.filter((r) => order.includes(r.key)).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
    const rest = out.filter((r) => !order.includes(r.key));
    const before = out.slice(0, first).filter((r) => !order.includes(r.key)).length;
    out = [...rest.slice(0, before), ...group, ...rest.slice(before)];
  }
  return [...out, ...rows.filter((r) => r.key === 'noticesUnread')];
}

/** QU5: the Notices row (contract 4.2), or none when the count is null or absent. */
export function noticesRow(count: number | null | undefined, icon: LucideIcon): HomeRow[] {
  return typeof count === 'number' && Number.isFinite(count) && count >= 0
    ? [{ key: 'noticesUnread', label: HOME_ROW_LABEL.noticesUnread, count, href: '/app/notices', action: 'Open Notices', icon }]
    : [];
}

/**
 * Payment approval (batch 3, contract 9.2): Accounts "Supplier payments to
 * pay" and "Supplier bank details to check"; Purchase "Payment requests
 * returned to you". Each only above zero and only while the area is open
 * (counts.open); a null count (not for this person) is hidden. The Manager has
 * no new row: the approvals total already counts the requests.
 */
export function supplierPaymentRows(
  counts: SupplierPaymentCounts | null | undefined,
  roles: { purchase: boolean; accounts: boolean },
  icons: { toPay: LucideIcon; bank: LucideIcon; returned: LucideIcon },
): HomeRow[] {
  if (!counts || !counts.open) return [];
  const rows: HomeRow[] = [];
  const above = (n: number | null | undefined): n is number => typeof n === 'number' && n > 0;
  if (roles.accounts && above(counts.accountsToPay)) {
    rows.push({ key: 'accountsToPay', label: HOME_ROW_LABEL.accountsToPay, count: counts.accountsToPay, href: PA_ACCOUNTS_PATH, action: 'Open Supplier payments', icon: icons.toPay });
  }
  if (roles.accounts && above(counts.accountsBankToCheck)) {
    rows.push({
      key: 'accountsBankToCheck',
      label: HOME_ROW_LABEL.accountsBankToCheck,
      count: counts.accountsBankToCheck,
      href: `${PA_ACCOUNTS_PATH}#${PA_BANK_TO_CHECK_ID}`,
      action: 'Open Supplier payments',
      icon: icons.bank,
    });
  }
  if (roles.purchase && above(counts.purchaseReturned) && counts.purchaseReturnedTaskId) {
    rows.push({
      key: 'purchaseReturned',
      label: HOME_ROW_LABEL.purchaseReturned,
      count: counts.purchaseReturned,
      href: paTaskHref(counts.purchaseReturnedTaskId),
      action: PA_HOME_TEXT.purchaseReturnedButton,
      opensOne: true,
      icon: icons.returned,
    });
  }
  return rows;
}

/**
 * The header line (build contract section 4): how many lists have work
 * waiting, never a total of their overlapping counts. A Manager's lists cover
 * the branch.
 */
export function homeSummaryText(rows: Array<Pick<HomeRow, 'count'> & { key?: HomeRow['key'] }>, branchManager = false): string {
  // QU5: notices never count as a list of work (the bell text stays true: notices never replace the work lists).
  const waiting = rows.filter((r) => r.count > 0 && r.key !== 'noticesUnread').length;
  if (waiting === 0) return 'Nothing needs you right now.';
  return `${plural(waiting, 'list has', 'lists have')} work waiting for you${branchManager ? ' in your branch' : ''}.`;
}
