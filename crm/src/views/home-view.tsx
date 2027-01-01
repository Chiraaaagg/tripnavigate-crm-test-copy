import {
  Bell,
  Briefcase,
  CalendarCheck,
  ClipboardCheck,
  ClipboardList,
  Hourglass,
  ListChecks,
  Plane,
  Receipt,
  RefreshCw,
  Stamp,
  Sparkles,
  Undo2,
  HandCoins,
  UserPlus,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { mayOpenAddress, type SectionsViewer } from '@/app/app/sections';
import { buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Fold } from '@/components/ui/fold';
import { Notice } from '@/components/ui/notice';
import { PageHeader } from '@/components/ui/page-header';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { plural } from '@/lib/format';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';
import type { SupplierPaymentCounts } from '@/modules/payment-approval/contracts';
import type { SupplierMoneyHomeCounts } from '@/modules/supplier-money/contracts';
import { PRETOUR_TEXT } from '@/modules/procurement/contracts';
import { VISA_HOME_ROW_LABEL } from '@/modules/visa/contracts';
import type { MembershipLine } from './staff-views';
import type { FlightHomeCounts } from './flight/types';
import type { VisaHomeCounts } from './visa/types';
import {
  dealsWorkHref,
  HOME_ROW_LABEL,
  type FlightMoneyHomeKey,
  type HomeDealsWork,
  type HomeDealsWorkFilter,
  type HomeRow,
  homeRowButtonText,
  homeRowsFor,
  homeSummaryText,
  noticesRow,
  supplierPaymentRows,
} from './home-rows';

export {
  dealsWorkHref,
  HOME_ROW_LABEL,
  type FlightMoneyHomeKey,
  type HomeDealsWork,
  type HomeRow,
  homeRowButtonText,
  homeRowsFor,
  homeSummaryText,
  inHomeOrder,
  noticesRow,
  supplierPaymentRows,
} from './home-rows';

const numberFormat = new Intl.NumberFormat('en-IN');

/** Which roles' counts apply to the viewer (from shell-permissions.ts homeWorkRoles). */
export interface HomeRoles {
  bookings: boolean;
  /** Holds the Manager role: the Sales counts then also cover the branch's deals (the database decides). */
  branchManager: boolean;
  purchase: boolean;
  flight: boolean;
  visa: boolean;
  accounts: boolean;
  /**
   * Batch 3 (FP-081) flag for the quotation rows. Declutter (build contract
   * section 4): Quotations are a hidden area, so the flag is ignored and no
   * quotation row is ever shown. Kept so older callers still compile.
   */
  quotations?: boolean;
}

/** No role applies (start from this when building HomeRoles by hand, e.g. in the preview gallery). */
export const NO_HOME_ROLES: HomeRoles = { bookings: false, branchManager: false, purchase: false, flight: false, visa: false, accounts: false };

export const MY_WORK_UNAVAILABLE_TEXT = 'Counts did not load. Reload the page. Nothing else is affected.';
export const NOTHING_NEEDS_YOU_TEXT = 'Nothing needs you right now';

type QueueRole = Exclude<keyof HomeRoles, 'branchManager' | 'quotations'>;

/** Where the combined "waiting" count leads when only one role adds to it. */
const WAITING_BY_ROLE: Record<QueueRole, { label: string; href: string; action: string; icon: LucideIcon }> = {
  bookings: { label: HOME_ROW_LABEL.drafts, href: '/app/deals', action: 'Open Deals', icon: Hourglass },
  purchase: { label: HOME_ROW_LABEL.purchaseQueue, href: '/app/purchase', action: 'Open Purchase tasks', icon: ClipboardList },
  flight: { label: HOME_ROW_LABEL.flightQueue, href: '/app/flight', action: 'Open Flight tasks', icon: Plane },
  visa: { label: HOME_ROW_LABEL.visaQueue, href: '/app/visa', action: 'Open Visa and passport tasks', icon: Stamp },
  accounts: { label: HOME_ROW_LABEL.packagesToApprove, href: '/app/accounts', action: 'Open Packages to approve', icon: ClipboardCheck },
};
const ROLE_ORDER: QueueRole[] = ['bookings', 'purchase', 'flight', 'visa', 'accounts'];

/**
 * The "What needs you" rows (Direction A HO-01, plan T4) from the existing
 * my_work_counts read only. A count shows only when it applies to one of the
 * viewer's roles and the database returned a number for it (null = not
 * applicable). Every button opens an address that works today; no new filter
 * or read is needed.
 *
 * Declutter (build contract section 4): short row names without "(your
 * deals)"; one "Booking drafts to finish" row (draftsToContinue; the old
 * "missing details" row counted a part of the same drafts); no quotation rows
 * and no rows for hidden areas (Department costs). "Receipts left unchecked"
 * shows only when above zero.
 *
 * Deals work filters (switch deals_work_filters): with `dealsWork` the Sales
 * and Manager rows open the Deals list with the matching filter
 * (dealsWorkHref), so the list shows exactly the deals behind the number.
 * Without it (switch off, older callers) every row opens /app/deals as before.
 *
 * Issues batch 5 (QU5, contract 4.2): when the read carries the split counts
 * (purchaseTasksNew and purchaseTasksMine; visaTasksNew and visaTasksMine) the
 * desk's one row becomes two, "New … tasks" and "My … tasks", each opening
 * its tab, and the desk no longer adds to the combined row. Without the keys
 * (older database) today's rows show.
 */
export function homeRows(counts: MyWorkCounts, roles: HomeRoles, dealsWork?: HomeDealsWork | null): HomeRow[] {
  const deals = (filter: HomeDealsWorkFilter) => dealsWorkHref(filter, dealsWork);
  const rows: HomeRow[] = [];
  const num = (value: number | null | undefined): value is number => typeof value === 'number';

  // waitingForMe sums drafts (Sales/Manager), department tasks and Accounts reviews. Batch 1:
  // draftsToContinue counts the drafts on their own, so the drafts row reads it (never
  // waitingForMe) and the combined row then covers only the other roles' queues. Without the
  // new count (older database) the combined row stays as before.
  const draftsSeparate = roles.bookings && num(counts.draftsToContinue);
  if (draftsSeparate) {
    const bookings = WAITING_BY_ROLE.bookings;
    rows.push({ key: 'draftsToContinue', label: bookings.label, count: counts.draftsToContinue as number, href: deals('drafts'), action: bookings.action, icon: bookings.icon });
  }
  // QU5: the split desk counts (both halves known) take the desk out of the combined row.
  const purchaseSplit = roles.purchase && num(counts.purchaseTasksNew) && num(counts.purchaseTasksMine);
  const visaSplit = roles.visa && num(counts.visaTasksNew) && num(counts.visaTasksMine);
  const allContributors = ROLE_ORDER.filter((r) => roles[r] && !(draftsSeparate && r === 'bookings'));
  // Flight build (20261201000150): waitingForMe no longer counts flight tasks; Flight work has its own
  // rows (flight_home_counts), so flight never adds to the combined row.
  const contributors = allContributors.filter((r) => r !== 'flight' && !(purchaseSplit && r === 'purchase') && !(visaSplit && r === 'visa'));
  const split =
    (purchaseSplit ? (counts.purchaseTasksNew as number) + (counts.purchaseTasksMine as number) : 0) +
    (visaSplit ? (counts.visaTasksNew as number) + (counts.visaTasksMine as number) : 0);
  const queues = num(counts.waitingForMe) ? counts.waitingForMe - (draftsSeparate ? (counts.draftsToContinue as number) : 0) - split : null;
  const visaOnly = contributors.length === 1 && contributors[0] === 'visa' && num(counts.visaTasksWaiting);
  if (contributors.length > 0 && queues !== null && queues >= 0 && !visaOnly) {
    const one = contributors[0]!;
    const first = WAITING_BY_ROLE[one];
    rows.push({
      key: 'waitingForMe',
      label: contributors.length === 1 ? first.label : HOME_ROW_LABEL.acrossRoles,
      count: queues,
      href: one === 'bookings' ? deals('drafts') : first.href,
      action: first.action,
      icon: first.icon,
    });
  }
  if (purchaseSplit) {
    rows.push(
      { key: 'purchaseTasksNew', label: HOME_ROW_LABEL.purchaseTasksNew, count: counts.purchaseTasksNew as number, href: '/app/purchase?show=not_taken', action: 'Open Purchase tasks', icon: ClipboardList },
      { key: 'purchaseTasksMine', label: HOME_ROW_LABEL.purchaseTasksMine, count: counts.purchaseTasksMine as number, href: '/app/purchase?show=mine', action: 'Open my Purchase tasks', icon: ClipboardList },
    );
  }
  if (roles.bookings) {
    rows.push(
      { key: 'returnedToMe', label: HOME_ROW_LABEL.returnedToMe, count: counts.returnedToMe, href: deals('returned'), action: 'Open Deals', icon: Undo2 },
      { key: 'intakeNeeded', label: HOME_ROW_LABEL.intakeNeeded, count: counts.intakeNeeded, href: deals('needs_booking'), action: 'Open Deals', icon: Briefcase },
    );
  }
  if (roles.accounts && num(counts.claimsToProcess)) {
    rows.push({ key: 'claimsToProcess', label: HOME_ROW_LABEL.claimsToProcess, count: counts.claimsToProcess, href: '/app/accounts/claims', action: 'Open Customer payments', icon: HandCoins });
  }
  if (roles.accounts && num(counts.receiptsToVerify) && counts.receiptsToVerify > 0) {
    rows.push({ key: 'receiptsToVerify', label: HOME_ROW_LABEL.receiptsToVerify, count: counts.receiptsToVerify, href: '/app/accounts/claims', action: 'Open Customer payments', icon: Receipt });
  }
  if (visaSplit) {
    rows.push(
      { key: 'visaTasksNew', label: HOME_ROW_LABEL.visaTasksNew, count: counts.visaTasksNew as number, href: '/app/visa?show=not_taken', action: 'Open Visa and passport tasks', icon: Stamp },
      { key: 'visaTasksMine', label: HOME_ROW_LABEL.visaTasksMine, count: counts.visaTasksMine as number, href: '/app/visa?show=mine', action: 'Open my Visa and passport tasks', icon: Stamp },
    );
  } else if (roles.visa && num(counts.visaTasksWaiting)) {
    rows.push({ key: 'visaTasksWaiting', label: HOME_ROW_LABEL.visaQueue, count: counts.visaTasksWaiting, href: '/app/visa', action: 'Open Visa and passport tasks', icon: Stamp });
  }
  return rows.filter((r) => num(r.count));
}

/**
 * Purchase build (2 Nov 2026): the Purchase and Manager rows from
 * supplier_money_home_counts, per role, each opening the list that shows the
 * same items. A null count (not applicable, or an older database) is hidden,
 * never shown as 0.
 *
 * Declutter (build contract section 4): payment requests, supplier invoices,
 * hotel go-ahead, supplier payments and company funding are hidden areas, so
 * their counts are never shown (the keys stay in the read). The Manager's row
 * reads `approvalsTotal` (the narrowed approvals count) when the caller has it,
 * else the count in this read.
 */
export function supplierMoneyRows(counts: SupplierMoneyHomeCounts, roles: HomeRoles, approvalsTotal?: number | null): HomeRow[] {
  const rows: HomeRow[] = [];
  const add = (key: keyof SupplierMoneyHomeCounts, label: string, href: string, action: string, icon: LucideIcon) => {
    const count = counts[key];
    if (typeof count === 'number') rows.push({ key, label, count, href, action, icon });
  };
  if (roles.purchase) {
    // QF: the bare queue address lands on Mine for someone holding open tasks, so the "not taken" row names its tab.
    // QU5: left out by withoutCoveredRows when "New Purchase tasks" is there (the same number).
    add('purchaseTasksNotTaken', HOME_ROW_LABEL.purchaseNotTaken, '/app/purchase?show=not_taken', 'Open Purchase tasks', ClipboardList);
    // QU5 (contract 4.2): both are parts of My tasks; each opens My tasks on its own chip.
    add('purchaseWaitingForGoAhead', HOME_ROW_LABEL.purchaseWaitingForGoAhead, '/app/purchase?show=mine&chip=goahead', 'Open my Purchase tasks', Hourglass);
    add('purchaseCostsWaitingForManager', HOME_ROW_LABEL.purchaseCostsWaitingForManager, '/app/purchase?show=mine&chip=budget', 'Open my Purchase tasks', Hourglass);
  }
  if (roles.branchManager) {
    const n = typeof approvalsTotal === 'number' ? approvalsTotal : (counts.managerApprovals ?? counts.requestsToApprove);
    if (typeof n === 'number') rows.push({ key: 'managerApprovals', label: HOME_ROW_LABEL.managerApprovals, count: n, href: '/app/approvals', action: 'Open Approvals', icon: ListChecks });
  }
  return rows;
}

/**
 * Flight build (4 Nov 2026): the personal Flight and Sales rows from
 * flight_home_counts. A null count (not for this viewer, or an older
 * database) is hidden, never 0. Each row opens the list that shows the same
 * items.
 *
 * Declutter (build contract section 4): "Tickets to mark done"; the flight
 * payment rows are gone (Payments made has no Home row). `money` is kept so
 * older callers still compile and is not read.
 *
 * Issues batch 5 (QU5, contract 4.2): "New Flight tasks" (not taken) and "My
 * Flight tasks" (yours in progress), each opening its tab, replace the one
 * "Flight tasks to take or finish" row.
 */
export function flightRows(counts: FlightHomeCounts | null | undefined, _money: SupplierMoneyHomeCounts | null | undefined, roles: HomeRoles): HomeRow[] {
  const rows: HomeRow[] = [];
  const add = (key: HomeRow['key'], count: unknown, label: string, href: string, action: string, icon: LucideIcon, opensOne = false) => {
    if (typeof count === 'number') rows.push({ key, label, count, href, action, opensOne, icon });
  };
  if (roles.flight && counts) {
    add('flightDealsNotTaken', counts.flightDealsNotTaken, HOME_ROW_LABEL.flightTasksNew, '/app/flight?show=not_taken', 'Open Flight tasks', Plane);
    add('flightDealsMine', counts.flightDealsMine, HOME_ROW_LABEL.flightTasksMine, '/app/flight?show=mine', 'Open my Flight tasks', Plane);
    add('flightBookingChanged', counts.flightBookingChanged, HOME_ROW_LABEL.flightBookingChanged, '/app/flight?show=mine&only=booking_changed', 'Open changed flights', RefreshCw);
    add('flightChangesDecided', counts.flightChangesDecided, 'Change decisions to check', '/app/flight?show=mine&only=change_decision', 'Open decided flights', ListChecks);
    if ((counts.flightTravellersNamed ?? 0) > 0) add('flightTravellersNamed', counts.flightTravellersNamed, 'Passengers Sales has named', '/app/flight?show=mine', 'Open my flights', UserPlus);
    add('flightReadyToFinish', counts.flightReadyToFinish, HOME_ROW_LABEL.flightReadyToFinish, '/app/flight?show=mine&only=ready', 'Open ready flights', ClipboardCheck);
  }
  if (roles.bookings && counts) {
    // One Deal behind the row: open it on its Services tab (the approval card / the travellers notice); else the Deals list.
    const deal = (id: string | null | undefined) => (id ? `/app/deals/${id}?tab=services` : '/app/deals');
    add('salesFlightChangesToDecide', counts.salesFlightChangesToDecide, 'Flight changes waiting for your approval', deal(counts.salesFlightChangesToDecideDealId), counts.salesFlightChangesToDecideDealId ? 'Open Deal' : 'Open Deals', Plane, !!counts.salesFlightChangesToDecideDealId);
    add('salesTravellersToName', counts.salesTravellersToName, 'Passengers to name for flights', deal(counts.salesTravellersToNameDealId), counts.salesTravellersToNameDealId ? 'Open Deal' : 'Open Deals', ListChecks, !!counts.salesTravellersToNameDealId);
  }
  return rows;
}

/**
 * Visa build (contract 8, visa_home_counts): the Visa desk's personal rows
 * and the Sales owner's "Visa results to see". A null count (not for this
 * viewer, or an older database) is hidden, never 0. Each row opens the first
 * task (Work tab) or Deal (Services tab) behind it, else the list.
 *
 * Declutter (build contract section 4): the fee rows ("returned", "waiting
 * for a receipt") are gone with the fee review.
 */
export function visaRows(counts: VisaHomeCounts | null | undefined, roles: HomeRoles): HomeRow[] {
  if (!counts) return [];
  const rows: HomeRow[] = [];
  const task = (id: string | null | undefined) => (id ? `/app/visa/${id}?tab=work` : '/app/visa?show=mine');
  const add = (key: keyof typeof VISA_HOME_ROW_LABEL, href: string, action: string, icon: LucideIcon, opensOne: boolean) => {
    const count = counts[key];
    if (typeof count === 'number') rows.push({ key, label: VISA_HOME_ROW_LABEL[key], count, href, action, opensOne, icon });
  };
  if (roles.visa) {
    add('visaApplicantsWaitingResult', task(counts.visaApplicantsWaitingResultTaskId), counts.visaApplicantsWaitingResultTaskId ? 'Open task' : 'Open my tasks', Hourglass, !!counts.visaApplicantsWaitingResultTaskId);
    add('visaHandoverPending', task(counts.visaHandoverPendingTaskId), counts.visaHandoverPendingTaskId ? 'Open task' : 'Open my tasks', ClipboardCheck, !!counts.visaHandoverPendingTaskId);
    add('visaTravellerChanged', task(counts.visaTravellerChangedTaskId), counts.visaTravellerChangedTaskId ? 'Open task' : 'Open my tasks', RefreshCw, !!counts.visaTravellerChangedTaskId);
  }
  if (roles.bookings) {
    const deal = counts.salesVisaResultsDealId;
    add('salesVisaResultsToSee', deal ? `/app/deals/${deal}?tab=services#visa-results` : '/app/deals', deal ? 'Open Deal' : 'Open Deals', Stamp, !!deal);
  }
  return rows;
}

/** Accounts phase (contract 8.5 purchase_home_counts, 11.8): the only new Home row (AL16). PU2 adds the pre-tour checks due. */
export interface PurchaseChangeHomeCounts {
  purchaseBookingChanged: number | null;
  purchaseBookingChangedTaskId: string | null;
  /** Issues batch 2 (PU2, item 21): the person's own pre-tour checks due now; absent or null on an older database. */
  purchasePretourDue?: number | null;
  /** PU2: the task of the due check with the earliest start date; null when none. */
  purchasePretourTaskId?: string | null;
}

export function purchaseChangeRows(counts: PurchaseChangeHomeCounts | null | undefined, roles: HomeRoles): HomeRow[] {
  if (!counts || !roles.purchase) return [];
  const rows: HomeRow[] = [];
  if (typeof counts.purchaseBookingChanged === 'number' && counts.purchaseBookingChanged > 0) {
    const id = counts.purchaseBookingChangedTaskId;
    rows.push({
      key: 'purchaseBookingChanged',
      label: HOME_ROW_LABEL.purchaseBookingChanged,
      count: counts.purchaseBookingChanged,
      // QF: a changed booking can be on a confirmed task, which Mine leaves out; without a task id open All.
      href: id ? `/app/purchase/${id}` : '/app/purchase?show=all',
      action: id ? 'Open oldest' : 'Open Purchase tasks',
      opensOne: !!id,
      icon: RefreshCw,
    });
  }
  // PU2 (contract 5.4): "Checks before travel due"; hidden at 0 or null.
  if (typeof counts.purchasePretourDue === 'number' && counts.purchasePretourDue > 0) {
    const id = counts.purchasePretourTaskId ?? null;
    rows.push({
      key: 'purchasePretourDue',
      label: HOME_ROW_LABEL.purchasePretourDue,
      count: counts.purchasePretourDue,
      href: id ? PRETOUR_TEXT.homeTaskHref(id) : PRETOUR_TEXT.homeMineHref,
      action: id ? PRETOUR_TEXT.homeOpenTask : PRETOUR_TEXT.homeOpenMine,
      opensOne: !!id,
      icon: CalendarCheck,
    });
  }
  return rows;
}

/**
 * The person's main queue, the page's one primary action when no row is
 * waiting (FP-008: the Visa desk is one click from Home). With `open` (the
 * menu's answer, sections.ts) only a queue this person may open is offered.
 */
function primaryAction(roles: HomeRoles, adminPrimary: { href: string; label: string } | undefined, open: (href: string) => boolean): { href: string; label: string } {
  const candidates: Array<{ href: string; label: string } | false | undefined> = [
    roles.bookings && { href: '/app/deals', label: 'Open Deals' },
    roles.visa && { href: '/app/visa', label: 'Open Visa and passport tasks' },
    roles.purchase && { href: '/app/purchase', label: 'Open Purchase tasks' },
    roles.flight && { href: '/app/flight', label: 'Open Flight tasks' },
    roles.accounts && { href: '/app/accounts', label: 'Open Packages to approve' },
    // Echo L10: no work role (Super Admin): their work is in Settings, not an empty Deals list.
    adminPrimary,
  ];
  const first = candidates.find((c): c is { href: string; label: string } => !!c && open(c.href));
  // Deals is in every person's menu (sections.ts), so it is always a safe last choice.
  return first ?? { href: '/app/deals', label: 'Open Deals' };
}

/**
 * Declutter (build contract section 4): "N lists have work waiting for you."
 * ("… in your branch." for a Manager) or "Nothing needs you right now.".
 * Counts lists, never a total of their overlapping counts (DA-134).
 */
export function homeSummary(rows: HomeRow[], branchManager = false): string {
  return homeSummaryText(rows, branchManager);
}

/**
 * Home "What needs you" (Direction A HO-01; UX redesign R2, SL-1, SL-19,
 * DM-18; declutter 3 December 2026). The greeting and how many lists wait,
 * then straight to the work: rows with something waiting, each with one
 * button named for the count; rows with nothing waiting have no button and
 * sit folded under the table. The first waiting row's button is the page's
 * one primary action; the header carries a button only when nothing waits
 * (the person's main queue). Reads nothing new. "Counts unavailable" is never
 * shown as zero.
 */
export function HomeView({
  displayName,
  canUseAccounts = false,
  canSeePurchaseTasks = false,
  canSeeFlightTasks = false,
  roles: rolesProp,
  myWork,
  supplierMoney,
  flight,
  visa,
  purchaseChanges,
  managerApprovalsTotal,
  supplierPayments,
  adminPrimary,
  sections,
  dealsWork,
  noticesUnread,
}: {
  /**
   * Issues batch 5 (QU5, contract 4.2): unread notices (notice_unread_count). null or absent = no Notices row.
   * The row is always last, never the page's primary button, and not counted in the header line.
   */
  noticesUnread?: number | null;
  /** Payment approval (batch 3): supplier_payment_counts (null or absent = hidden, never zero). */
  supplierPayments?: SupplierPaymentCounts | null;
  /** Accounts phase: purchase_home_counts (null or absent = hidden, never zero). */
  purchaseChanges?: PurchaseChangeHomeCounts | null;
  /** Visa build: visa_home_counts (null or absent = hidden, never zero). */
  visa?: VisaHomeCounts | null;
  /** Flight build: flight_home_counts (null or absent = hidden, never zero). */
  flight?: FlightHomeCounts | null;
  /** Purchase build: supplier_money_home_counts (null or absent = hidden, never zero). */
  supplierMoney?: SupplierMoneyHomeCounts | null;
  /**
   * Declutter: the Manager's approvals count from the narrowed approvals read
   * (the same number as the Approvals page and menu). Absent or null = the
   * count in supplier_money_home_counts, as before.
   */
  managerApprovalsTotal?: number | null;
  /** Primary action when no work role applies (Super Admin): a Settings page they can open. */
  adminPrimary?: { href: string; label: string };
  displayName: string;
  /** Kept for older callers; memberships are listed in the account panel now (FP-004). */
  memberships?: MembershipLine[];
  /** Kept for older callers; the "Your deals" counts are no longer shown (UX redesign R2, SL-19, DM-18). */
  counts?: { visible: number; owned: number; assigned: number };
  /** Same rule as the Accounts menu group; the finance commands still decide every read. */
  canUseAccounts?: boolean;
  /** Same rule as the Leads menu item (kept for older callers). */
  canSeeLeads?: boolean;
  /** Same rule as the Purchase tasks menu item. */
  canSeePurchaseTasks?: boolean;
  /** Same rule as the Flight tasks menu item. */
  canSeeFlightTasks?: boolean;
  /** Which roles' counts apply (shell-permissions.ts homeWorkRoles). Older callers fall back to the flags above. */
  roles?: HomeRoles;
  /**
   * B1 "My work" counts (my_work_counts, role-scoped by the database).
   * null = the read failed ("counts unavailable"); absent = not loaded.
   */
  myWork?: MyWorkCounts | null;
  /** The frame's menu flags (sections.ts): rows and the primary action only open addresses the menu offers. */
  sections?: SectionsViewer;
  /** Deals work filters: the switches as read (null or absent = off: the rows open /app/deals as before). */
  dealsWork?: HomeDealsWork | null;
}) {
  const roles: HomeRoles = rolesProp ?? {
    bookings: !canUseAccounts && !canSeePurchaseTasks && !canSeeFlightTasks,
    branchManager: false,
    purchase: canSeePurchaseTasks,
    flight: canSeeFlightTasks,
    visa: false,
    accounts: canUseAccounts,
  };
  const open = (href: string) => !sections || mayOpenAddress(sections, href);
  const rows = homeRowsFor(
    [
      ...(myWork ? homeRows(myWork, roles, dealsWork) : []),
      ...(supplierMoney ? supplierMoneyRows(supplierMoney, roles, managerApprovalsTotal) : []),
      ...flightRows(flight, supplierMoney, roles),
      ...visaRows(visa, roles),
      ...purchaseChangeRows(purchaseChanges, roles),
      ...supplierPaymentRows(supplierPayments, roles, { toPay: HandCoins, bank: ClipboardCheck, returned: Undo2 }),
      ...noticesRow(noticesUnread, Bell),
    ],
    sections,
  );
  // The first waiting row's button is the page's one primary action (only when the counts were read).
  // QU5: the Notices row is never the primary action.
  const waitingRows = myWork ? rows.filter((r) => r.count > 0 && r.key !== 'noticesUnread') : [];
  const fallback = primaryAction(roles, adminPrimary, open);
  const summary = myWork === undefined || myWork === null ? undefined : homeSummary(rows, roles.branchManager);

  return (
    <div className="font-sans text-base text-copy">
      <PageHeader
        title={`Welcome, ${displayName}`}
        description={summary}
        actions={
          waitingRows.length === 0 ? (
            <Link href={fallback.href} className={buttonVariants({ variant: 'primary' })} data-slot="home-primary">
              {fallback.label}
            </Link>
          ) : undefined
        }
      />

      {myWork !== undefined ? <WhatNeedsYou counts={myWork} rows={rows} /> : null}
    </div>
  );
}

/**
 * "What needs you" (catalog gap G9: the arrangement is a composition of the
 * design-system table rows). Waiting rows in the table, one button each named
 * for the count, the first one primary (declutter: the page's one main
 * action); rows with nothing waiting folded below without a button (SL-19). The section keeps its name for screen readers; the table's first
 * column header is the only visible heading (no repeated heading).
 */
function WhatNeedsYou({ counts, rows }: { counts: MyWorkCounts | null; rows: HomeRow[] }) {
  const waiting = rows.filter((r) => r.count > 0);
  const quiet = rows.filter((r) => !(r.count > 0));
  // QU5: the first work row is the primary; the Notices row (always last) never is.
  const primaryKey = waiting.find((r) => r.key !== 'noticesUnread')?.key;
  return (
    <section aria-labelledby="needs-heading">
      <h2 id="needs-heading" className="sr-only">
        What needs you
      </h2>
      {counts === null ? (
        <Notice tone="warning" role="status" icon={RefreshCw}>
          <p>{MY_WORK_UNAVAILABLE_TEXT}</p>
        </Notice>
      ) : waiting.length === 0 ? (
        <Card data-tour="home-needs-you-empty">
          <EmptyState icon={Sparkles} title={NOTHING_NEEDS_YOU_TEXT} description="New work assigned to you shows here." />
        </Card>
      ) : (
        <Card className="overflow-hidden" data-tour="home-needs-you">
          <Table label="Waiting work counts" stackOnMobile wrapperClassName="rounded-card">
            <TableHeader>
              <TableRow>
                <TableHead>What needs you</TableHead>
                <TableHead numeric>Waiting</TableHead>
                <TableHead className="text-right">Next step</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {waiting.map((row) => (
                <TableRow key={row.key}>
                  <TableCell>
                    <span className="flex items-center gap-2.5 font-medium text-ink">
                      <row.icon aria-hidden="true" className="size-4 shrink-0 text-brand" />
                      {row.label}
                    </span>
                  </TableCell>
                  <TableCell numeric label="Waiting">
                    <span className="inline-flex min-w-7 justify-center rounded-full bg-brand-accent px-2 text-sm leading-6 font-semibold text-brand-accent-ink">
                      {numberFormat.format(row.count)}
                    </span>
                  </TableCell>
                  <TableCell label="Next step" className="text-right">
                    <Link
                      href={row.href}
                      className={buttonVariants({ variant: row.key === primaryKey ? 'primary' : 'secondary', size: 'sm' })}
                      data-slot={row.key === primaryKey ? 'home-primary' : undefined}
                    >
                      {homeRowButtonText(row)}
                      <span className="sr-only">: {row.label}</span>
                    </Link>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      {counts !== null && quiet.length > 0 ? (
        <Fold
          id="home-nothing-waiting"
          className="mt-4"
          summary={waiting.length > 0 ? `Nothing waiting in ${plural(quiet.length, 'other list')}` : `Nothing waiting in ${plural(quiet.length, 'list')}`}
        >
          <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Lists with nothing waiting">
            {quiet.map((row) => (
              <li key={row.key} className="m-0 flex items-center gap-2.5 text-copy" data-slot="home-quiet-row">
                <row.icon aria-hidden="true" className="size-4 shrink-0 text-quiet" />
                <span>{row.label}</span>
                <span className="sr-only">: nothing waiting</span>
              </li>
            ))}
          </ul>
        </Fold>
      ) : null}
    </section>
  );
}
