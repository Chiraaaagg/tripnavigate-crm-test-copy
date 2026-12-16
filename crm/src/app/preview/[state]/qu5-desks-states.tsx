import type { ReactNode } from 'react';
import type { MyWorkCounts, PurchaseTaskSummary } from '@/modules/fulfilment/contracts';
import type { SupplierMoneyHomeCounts } from '@/modules/supplier-money/contracts';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import { FlightQueuePage } from '@/views/flight/queue';
import type { FlightHomeCounts, FlightQueueGroup } from '@/views/flight/types';
import { HomeView, NO_HOME_ROLES } from '@/views/home-view';
import { PurchaseQueuePage } from '@/views/purchase-views';
import { VisaQueuePage } from '@/views/visa/queue';
import type { VisaQueueTask, VisaQueueView } from '@/views/visa/types';
import { flight, purchase, purchaseQueue } from './b1-states';
import { queueGroups, status } from './flight-fixtures';

/*
 * Issues batch 5, QU5 "Queues" preview states (contract-batch5-queues.md
 * sections 4.1 and 4.2): the desk lists with four tabs (New tasks · My tasks ·
 * Completed · All; the branch Manager: New tasks · Completed · All) on
 * Purchase, Flight and Visa, and Home with the split desk rows and the Notices
 * row. Synthetic props only (example names and references, no real customer,
 * supplier or traveller data); rendered by the design-review gallery
 * (page.tsx), never in production.
 */

const visa: ShellViewer = { displayName: 'Synthetic Visa Jodhpur', primaryRole: 'Visa', primaryBranch: 'Jodhpur', canAdministerStaff: false, canManageGrants: false, canSeeVisaDesk: true };
const manager: ShellViewer = { ...purchase, displayName: 'Synthetic Manager Jodhpur', primaryRole: 'Manager', canSeeFlightTasks: true, canSeeVisaDesk: true, canSeeApprovals: true };

function shell(viewer: ShellViewer, path: string, body: ReactNode) {
  return (
    <StaffShell viewer={viewer} currentPath={path}>
      {body}
    </StaffShell>
  );
}

// --- Purchase ------------------------------------------------------------------

/** The b1 queue (two new, one of yours in progress) plus one of yours confirmed with the supplier. */
const PURCHASE_TASKS: PurchaseTaskSummary[] = [
  ...purchaseQueue,
  {
    ...purchaseQueue[0]!,
    taskId: 'f0000000-0000-4000-8000-0000000000c5',
    dealReference: 'SYN-JOD-905',
    status: 'supplier_confirmed',
    assigneeName: 'Synthetic Purchase Jodhpur',
    assignedToYou: true,
    supplierConfirmedAt: '2026-12-10T09:30:00Z',
  },
];

// --- Flight --------------------------------------------------------------------

const FLIGHT_GROUPS: FlightQueueGroup[] = [
  ...queueGroups(),
  {
    ...queueGroups()[1]!,
    dealId: 'd0000000-0000-4000-8000-0000000009d5',
    dealReference: 'SYN-JOD-906',
    status: status('done', 2, 2),
    assigneeName: 'Synthetic Flight Jodhpur',
    assignedToYou: true,
    canTake: false,
  },
];

// --- Visa ----------------------------------------------------------------------

function visaTask(ref: string, over: Partial<VisaQueueTask> = {}): VisaQueueTask {
  return {
    taskId: `a1000000-0000-4000-8000-000000000${ref.slice(-3)}`,
    serviceType: 'visa',
    dealReference: ref,
    branchName: 'Jodhpur',
    title: 'France · Tourism',
    factsLine: 'France · Tourism',
    travelDate: '2027-01-20',
    status: { code: 'not_taken', step: null, text: 'Not taken' },
    applicantCount: 2,
    readyCount: 0,
    appliedCount: 0,
    decidedCount: 0,
    closedCount: 0,
    assigneeName: null,
    assignedToYou: false,
    createdAt: '2026-12-01T09:00:00Z',
    canTake: true,
    isManagerView: false,
    ...over,
  } as VisaQueueTask;
}

const VISA_QUEUE = {
  isManagerView: false,
  canTake: true,
  launch: 'on',
  waitingCount: null,
  tasks: [
    visaTask('SYN-JOD-911'),
    visaTask('SYN-JOD-912', { assigneeName: 'Synthetic Visa Jodhpur', assignedToYou: true, canTake: false, status: { code: 'in_progress', step: 'ready', text: 'Documents and date pending' } }),
    visaTask('SYN-JOD-913', { title: 'Fresh passport', factsLine: 'Fresh passport', serviceType: 'passport', assigneeName: 'Synthetic Visa Jodhpur', assignedToYou: true, canTake: false, status: { code: 'completed', step: null, text: 'Completed' } }),
  ],
} as VisaQueueView;

const VISA_MANAGER = {
  ...VISA_QUEUE,
  isManagerView: true,
  canTake: false,
  tasks: VISA_QUEUE.tasks.map((t) => ({ ...t, assignedToYou: false, canTake: false, isManagerView: true })),
} as VisaQueueView;

// --- Home ----------------------------------------------------------------------

const WORK_BASE: MyWorkCounts = { waitingForMe: 0, returnedToMe: 0, missingDetails: 0, intakeNeeded: 0, receiptsToVerify: null, requestsToApprove: null, claimsToProcess: null, expensesToReview: null, visaTasksWaiting: null };
const MONEY_NONE = { purchaseTasksNotTaken: null, purchaseWaitingForGoAhead: null, purchaseCostsWaitingForManager: null, managerApprovals: null, requestsToApprove: null } as unknown as SupplierMoneyHomeCounts;
const FLIGHT_HOME: FlightHomeCounts = {
  flightDealsNotTaken: 2,
  flightDealsMine: 1,
  flightBookingChanged: 1,
  flightChangesDecided: 0,
  flightReadyToFinish: 0,
  salesFlightChangesToDecide: null,
  salesTravellersToName: null,
};

const STATES: Record<string, () => ReactNode> = {
  // Desk lists
  'qu5-purchase-queue-completed': () => shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: PURCHASE_TASKS }} canTakeTasks show="completed" />),
  'qu5-purchase-queue-completed-empty': () => shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: purchaseQueue }} canTakeTasks show="completed" />),
  'qu5-purchase-queue-new-empty': () =>
    shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: PURCHASE_TASKS.filter((t) => t.status !== 'not_started') }} canTakeTasks show="not_taken" />),
  'qu5-purchase-queue-manager': () => shell(manager, '/app/purchase', <PurchaseQueuePage queue={{ tasks: PURCHASE_TASKS }} canTakeTasks={false} show="all" />),
  'qu5-flight-queue-completed': () => shell(flight, '/app/flight', <FlightQueuePage queue={{ groups: FLIGHT_GROUPS }} canTakeTasks show="completed" />),
  'qu5-flight-queue-manager': () =>
    shell(manager, '/app/flight', <FlightQueuePage queue={{ groups: FLIGHT_GROUPS.map((g) => ({ ...g, assignedToYou: false, canTake: false })) }} canTakeTasks={false} show="all" />),
  'qu5-visa-queue-completed': () => shell(visa, '/app/visa', <VisaQueuePage queue={VISA_QUEUE} show="completed" />),
  'qu5-visa-queue-manager': () => shell(manager, '/app/visa', <VisaQueuePage queue={VISA_MANAGER} show="all" />),
  // Home
  'qu5-home-purchase': () =>
    shell(
      purchase,
      '/app',
      <HomeView
        displayName={purchase.displayName}
        roles={{ ...NO_HOME_ROLES, purchase: true }}
        myWork={{ ...WORK_BASE, waitingForMe: 5, purchaseTasksNew: 2, purchaseTasksMine: 3 }}
        supplierMoney={{ ...MONEY_NONE, purchaseTasksNotTaken: 2, purchaseWaitingForGoAhead: 1, purchaseCostsWaitingForManager: 1 } as SupplierMoneyHomeCounts}
        noticesUnread={3}
      />,
    ),
  'qu5-home-flight': () =>
    shell(flight, '/app', <HomeView displayName={flight.displayName} roles={{ ...NO_HOME_ROLES, flight: true }} myWork={WORK_BASE} flight={FLIGHT_HOME} noticesUnread={0} />),
  'qu5-home-visa': () =>
    shell(
      visa,
      '/app',
      <HomeView displayName={visa.displayName} roles={{ ...NO_HOME_ROLES, visa: true }} myWork={{ ...WORK_BASE, waitingForMe: 3, visaTasksWaiting: 3, visaTasksNew: 1, visaTasksMine: 2 }} noticesUnread={2} />,
    ),
  'qu5-home-only-notices': () =>
    shell(
      purchase,
      '/app',
      <HomeView displayName={purchase.displayName} roles={{ ...NO_HOME_ROLES, purchase: true }} myWork={{ ...WORK_BASE, purchaseTasksNew: 0, purchaseTasksMine: 0 }} noticesUnread={4} />,
    ),
};

export const QU5_DESKS_PREVIEW_STATES = Object.keys(STATES);

export function renderQu5DesksState(state: string): ReactNode | null {
  return STATES[state]?.() ?? null;
}
