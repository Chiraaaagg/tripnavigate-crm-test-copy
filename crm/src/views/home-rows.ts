import type { LucideIcon } from 'lucide-react';
import { mayOpenAddress, type SectionsViewer } from '@/app/app/sections';
import { plural } from '@/lib/format';
import type { DealWorkFilter } from '@/modules/deals/workspace-contract';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';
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
  key: keyof MyWorkCounts | keyof SupplierMoneyHomeCounts | keyof FlightHomeCounts | FlightMoneyHomeKey | keyof VisaHomeCounts | 'purchaseBookingChanged' | 'purchasePretourDue';
  label: string;
  count: number;
  href: string;
  action: string;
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
  intakeNeeded: 'Confirmed deals needing a booking',
  acrossRoles: 'Waiting for you across your roles',
  purchaseQueue: 'Purchase tasks to take or finish',
  purchaseNotTaken: 'Purchase tasks not taken yet',
  purchaseWaitingForGoAhead: 'Hotel tasks waiting for package approval',
  purchaseCostsWaitingForManager: 'Costs above budget waiting for the Manager',
  purchaseBookingChanged: 'Bookings changed on your tasks',
  /** Issues batch 2 (PU2, item 21): pre-tour checks due on the person's own Purchase tasks. */
  purchasePretourDue: 'Checks before travel due',
  flightQueue: 'Flight tasks to take or finish',
  flightReadyToFinish: 'Tickets to mark done',
  visaQueue: 'Visa and passport tasks to take or finish',
  packagesToApprove: 'Packages to approve',
  claimsToProcess: 'Customer payments to check',
  receiptsToVerify: 'Receipts left unchecked',
  managerApprovals: 'Approvals waiting for you',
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
  flightChangesDecided: ['See', 'decision'],
  flightTravellersNamed: ['See', 'traveller'],
  flightReadyToFinish: ['Finish', 'ticket'],
  salesFlightChangesToDecide: ['Decide', 'change'],
  salesTravellersToName: ['Name', 'traveller'],
  visaApplicantsWaitingResult: ['Open', 'traveller'],
  visaHandoverPending: ['Finish', 'handover'],
  visaTravellerChanged: ['Review', 'change'],
  salesVisaResultsToSee: ['See', 'result'],
  purchaseBookingChanged: ['Review', 'change'],
  purchasePretourDue: ['Open', 'task'],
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
 * one record ("Open the deal", "Open the task", "Open the oldest") keeps its
 * words: the count may cover more than that one record. A row with no entry
 * says "Open 3 waiting".
 */
export function homeRowButtonText(row: Pick<HomeRow, 'key' | 'count' | 'href' | 'action' | 'label'>): string {
  if (row.action.startsWith('Open the ')) return row.action;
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
  const kept = withoutCoveredRows(rows);
  return sections ? kept.filter((r) => mayOpenAddress(sections, r.href)) : kept;
}

/**
 * Declutter: one row per list. When the person's own waiting row already is
 * the Purchase queue ("Purchase tasks to take or finish", tasks not taken plus
 * their own in progress), the separate "not taken yet" row would repeat part
 * of the same number, so it is left out.
 */
export function withoutCoveredRows(rows: HomeRow[]): HomeRow[] {
  const purchaseQueue = rows.some((r) => r.key === 'waitingForMe' && r.label === HOME_ROW_LABEL.purchaseQueue);
  return purchaseQueue ? rows.filter((r) => r.key !== 'purchaseTasksNotTaken') : rows;
}

/**
 * The header line (build contract section 4): how many lists have work
 * waiting, never a total of their overlapping counts. A Manager's lists cover
 * the branch.
 */
export function homeSummaryText(rows: Pick<HomeRow, 'count'>[], branchManager = false): string {
  const waiting = rows.filter((r) => r.count > 0).length;
  if (waiting === 0) return 'Nothing needs you right now.';
  return `${plural(waiting, 'list has', 'lists have')} work waiting for you${branchManager ? ' in your branch' : ''}.`;
}
