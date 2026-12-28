import type { ReactNode } from 'react';
import type { PurchaseTaskSummary, PurchaseTaskView } from '@/modules/fulfilment/contracts';
import type { PurchaseQueueFlags, PurchaseWorkspaceView, QuoteView, SupplierEmailView } from '@/modules/procurement/contracts';
import type { DepartmentTaskTabsVM, TaskTab } from '@/modules/settings/contracts';
import type { PaymentContextView, PurchasePaymentRequestView, SupplierDocumentView } from '@/modules/supplier-money/contracts';
import type { PaymentMadeRow, PaymentsMadeForTask } from '@/modules/payments-made/contracts';
import { paymentsMadeBadge } from '@/modules/payments-made/forms';
import { PaymentsMadeCard, type PaymentsMadeActions } from '@/views/department/payments-made';
import { toTaskHistoryVM } from '@/views/department/task-history-vm';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { PurchasePaymentsPage, type PaymentsQuery, type PaymentsShow } from '@/views/purchase/payments-page';
import { SupplierDocumentsSection } from '@/views/purchase/supplier-documents';
import { purchaseNextText, PurchaseWorkTab, type PurchaseServiceTab } from '@/views/purchase/work-tab';
import { PurchaseQueuePage, PurchaseTaskPage, type PurchaseQueueChip } from '@/views/purchase-views';
import type { QueueQuery } from '@/views/department/queue-show';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import { TripCancellationCard } from '@/views/purchase/trip-cancellation';
import { HomeView, NO_HOME_ROLES } from '@/views/home-view';
import type { SupplierMoneyHomeCounts } from '@/modules/supplier-money/contracts';
import { PB_ACTIONS, PB_DOCUMENT_ACTION, PB_TRIP_CANCEL_ACTION, PB_UPLOAD_ACTION, PREVIEW_REPLY_TO, PREVIEW_SENDER_MAILBOX } from './pb-actions';
import { pbPaymentMadeRecordAction, pbPaymentMadeRecordRefusedAction, pbPaymentMadeUploadAction, pbPaymentMadeVoidAction } from './pb-preview-actions';
import { PageHeader } from '@/components/ui/page-header';

/*
 * Purchase build preview states (pb-): queue with the package approval
 * badges, the task's Details ("What Sales booked"), Work (rate negotiation,
 * booking request after package approval, confirmation, Payments made, trip
 * cancellation), Files (supplier invoices and credit notes), History and the
 * old Purchase "Payment requests" page (a closed area since declutter DC3).
 * dc-pm- states (declutter DC3): every state of the shared "Payments made"
 * card and its drawer on the Purchase Work tab. Synthetic props only
 * (example names, made-up amounts, SYN- deal references); no real supplier,
 * bank or customer data. Rendered by the design-review gallery only.
 */

const purchase: ShellViewer = {
  displayName: 'Synthetic Purchase Jodhpur',
  primaryRole: 'Purchase',
  primaryBranch: 'Jodhpur',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeePurchaseTasks: true,
  canSeePurchasePayments: true,
};
const manager: ShellViewer = { ...purchase, displayName: 'Synthetic Manager Jodhpur', primaryRole: 'Manager', canSeePurchasePayments: false, canSeeApprovals: true, canSeeLeads: true };

const id = (n: number, p = 'f') => `${p}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TASK = id(101);
const S1 = id(1, 'c');
const S2 = id(2, 'c');
const ME = 'Synthetic Purchase Jodhpur';

function tabsOf(current: TaskTab): DepartmentTaskTabsVM {
  return { tabs: ['details', 'work', 'files', 'history'], current };
}

const hotelTask: PurchaseTaskView = {
  taskId: TASK,
  dealReference: 'SYN-JOD-547',
  serviceType: 'hotel',
  itemTitle: 'Synthetic Fort Retreat, Jaisalmer',
  facts: {
    type: 'hotel',
    facts: { hotelName: 'Synthetic Fort Retreat', city: 'Jaisalmer', checkIn: '2026-11-06', checkOut: '2026-11-08', rooms: 4, adults: 8, children: 1, roomType: 'Deluxe twin room', mealPlan: 'All meals', extraBeds: 1, childrenWithoutBed: 0 },
  },
  hotelName: 'Synthetic Fort Retreat',
  city: 'Jaisalmer',
  checkIn: '2026-11-06',
  checkOut: '2026-11-08',
  nights: 2,
  rooms: 4,
  travellers: { adults: 8, children: 1 },
  purchaseBudgetPaise: '11000000',
  status: 'in_progress',
  assigneeName: ME,
  assignedToYou: true,
  branchName: 'Jodhpur',
  createdAt: '2026-10-22T07:05:00Z',
  supplierConfirmedAt: null,
  roomType: 'Deluxe twin room',
  mealPlan: 'All meals',
  inclusions: 'Conference hall half day on 7 Nov (synthetic).',
  specialRequests: 'Company offsite: one bill to the example company (synthetic).',
  confirmedAt: '2026-10-22T07:05:00Z',
  confirmedByName: 'Synthetic Sales Jodhpur',
  versionNo: 2,
  canClaim: false,
  // 4 rooms × ₹13,000 + 1 extra bed × ₹3,000, × 2 nights = ₹1,10,000 (equals the budget).
  estimate: { estimate: { kind: 'hotel', roomRatePaise: '1300000', extraBedRatePaise: '300000', noBedRatePaise: null }, totalPaise: '11000000' },
};

const quote = (n: number, over: Partial<QuoteView>): QuoteView => ({
  quoteId: id(n, 'e'),
  supplierId: S1,
  supplierName: 'Synthetic Fort Retreat (example)',
  supplierVerification: 'verified',
  hotelName: 'Synthetic Fort Retreat',
  roomType: null,
  mealPlan: null,
  quotedCostPaise: '11200000',
  holdUntil: null,
  cancellationTerms: null,
  status: 'open',
  createdAt: `2026-10-23T0${n}:10:00Z`,
  createdByName: ME,
  perRoomNightPaise: null,
  note: null,
  ...over,
});

const quotes: QuoteView[] = [
  quote(5, {}),
  quote(6, { quotedCostPaise: '10800000', note: 'Revised after our call.' }),
  quote(7, { quotedCostPaise: '10400000', perRoomNightPaise: '1300000', note: 'Best rate after negotiation.' }),
  quote(8, { supplierId: S2, supplierName: 'Example Desert Stays', supplierVerification: 'unverified', quotedCostPaise: '11900000', status: 'withdrawn' }),
];

const choices = [
  { supplierId: S1, name: 'Synthetic Fort Retreat (example)', verificationStatus: 'verified' as const, email: 'reservations@fort-retreat.example', city: 'Jodhpur' },
  { supplierId: S2, name: 'Example Desert Stays', verificationStatus: 'unverified' as const, email: null, city: null },
];

const finalCost = { versionNo: 1, quoteId: quotes[2]!.quoteId, stage: 'proposed' as const, amountPaise: '10400000', dueDate: null, note: null, payableStatus: 'not_requested' as const, createdAt: '2026-10-23T07:30:00Z', createdByName: ME, overBudgetApprovedAt: null, overBudgetApprovedByName: null };

const noGoAhead = { state: 'not_requested' as const, requestId: null, costVersionNo: null, requestedAt: null, requestedByName: null, decidedAt: null, decidedByName: null, returnReason: null };

const bookingEmail: SupplierEmailView = {
  emailId: id(31, 'a'),
  kind: 'booking_request',
  supplierId: S1,
  supplierName: 'Synthetic Fort Retreat (example)',
  toEmail: 'reservations@fort-retreat.example',
  ccEmails: [],
  subject: 'Booking request · SYN-JOD-547 · Synthetic Fort Retreat · 6–8 Nov 2026',
  body: 'Dear Synthetic Fort Retreat (example) team,\n\nPlease book the following and confirm (synthetic preview).',
  status: 'marked_sent',
  costVersionNo: 1,
  sentAt: '2026-10-23T08:00:00Z',
  sentByName: ME,
  failed: false,
};
const rateEmail: SupplierEmailView = { ...bookingEmail, emailId: id(30, 'a'), kind: 'rate_request', subject: 'Rate request · SYN-JOD-547 · Synthetic Fort Retreat · 6–8 Nov 2026', costVersionNo: null, sentAt: '2026-10-23T04:00:00Z' };

const base: PurchaseWorkspaceView = {
  task: hotelTask,
  canWork: true,
  canRelease: true,
  canReassign: false,
  canApproveOverBudget: false,
  assigneeUserId: id(3, 'a'),
  reassignCandidates: [],
  canMoveFinished: false,
  moveCandidates: [],
  changeWaiting: null,
  gateIssue: null,
  issues: [],
  supplierReference: null,
  selectedQuoteId: null,
  supplierConfirmedByName: null,
  quotes: [],
  costVersions: [],
  evidence: [],
  supplierChoices: choices,
  goAhead: noGoAhead,
  emails: [],
  cancellation: null,
  emailSendingEnabled: false,
};

const noRates: PurchaseWorkspaceView = { ...base, issues: ['missing_quote', 'missing_cost', 'booking_request_not_sent', 'go_ahead_missing', 'missing_supplier_confirmation_proof'] };
const finalChosen: PurchaseWorkspaceView = {
  ...base,
  quotes,
  costVersions: [finalCost],
  emails: [rateEmail],
  issues: ['booking_request_not_sent', 'go_ahead_missing', 'missing_supplier_confirmation_proof'],
};
const waitingGoAhead: PurchaseWorkspaceView = {
  ...finalChosen,
  emails: [bookingEmail, rateEmail],
  issues: ['go_ahead_missing', 'missing_supplier_confirmation_proof'],
  goAhead: { ...noGoAhead, state: 'pending', requestId: id(41, 'a'), costVersionNo: 1, requestedAt: '2026-10-23T08:00:00Z', requestedByName: ME },
};
const goAheadGiven: PurchaseWorkspaceView = {
  ...waitingGoAhead,
  issues: [],
  evidence: [{ id: id(51, 'a'), kind: 'supplier_confirmation', fileName: 'synthetic-confirmation.pdf', mime: 'application/pdf', sizeBytes: 96000, status: 'stored', createdAt: '2026-10-24T05:00:00Z', uploadedByName: ME }],
  goAhead: { ...waitingGoAhead.goAhead, state: 'approved', decidedAt: '2026-10-23T10:00:00Z', decidedByName: 'Synthetic Accounts Jodhpur' },
};
const goAheadReturned: PurchaseWorkspaceView = {
  ...waitingGoAhead,
  issues: ['go_ahead_missing'],
  goAhead: { ...waitingGoAhead.goAhead, state: 'returned', decidedAt: '2026-10-23T10:00:00Z', decidedByName: 'Synthetic Accounts Jodhpur', returnReason: 'The booking review of version 2 is not approved yet. Send it again after Sales fixes the traveller count (synthetic).' },
};
const overBudget: PurchaseWorkspaceView = {
  ...base,
  quotes: [quote(5, {})],
  costVersions: [{ ...finalCost, quoteId: quote(5, {}).quoteId, amountPaise: '11200000' }],
  issues: ['over_budget', 'booking_request_not_sent', 'go_ahead_missing', 'missing_supplier_confirmation_proof'],
};
const overBudgetManager: PurchaseWorkspaceView = {
  ...overBudget,
  task: { ...hotelTask, assignedToYou: false },
  canWork: false,
  canRelease: false,
  canReassign: true,
  canApproveOverBudget: true,
  reassignCandidates: [{ userId: id(4, 'a'), name: 'Synthetic Purchase Colleague' }],
  supplierChoices: [],
};
const confirmedWs: PurchaseWorkspaceView = {
  ...goAheadGiven,
  task: { ...hotelTask, status: 'supplier_confirmed', supplierConfirmedAt: '2026-10-24T06:00:00Z' },
  canWork: false,
  canRelease: false,
  supplierReference: 'SYN-CONF-5471',
  selectedQuoteId: quotes[2]!.quoteId,
  supplierConfirmedByName: ME,
  quotes: quotes.map((q) => (q.quoteId === quotes[2]!.quoteId ? { ...q, status: 'selected' as const } : q)),
  costVersions: [{ ...finalCost, versionNo: 2, stage: 'committed', createdAt: '2026-10-24T06:00:00Z' }, finalCost],
};
/** Batch 1 release 1: the branch Manager's view of a booked service that another person holds. */
const moveWs: PurchaseWorkspaceView = {
  ...confirmedWs,
  task: { ...confirmedWs.task, assignedToYou: false },
  canMoveFinished: true,
  moveCandidates: [{ userId: id(4, 'a'), name: 'Synthetic Purchase Colleague' }],
  supplierChoices: [],
};
const cancelled: PurchaseWorkspaceView = {
  ...goAheadGiven,
  issues: ['trip_cancelled'],
  cancellation: {
    cancellationId: id(61, 'a'),
    status: 'charges_entered',
    reason: 'The example company postponed its offsite to next year (synthetic).',
    openedAt: '2026-10-25T05:00:00Z',
    openedByName: 'Synthetic Manager Jodhpur',
    rowVersion: 2,
    returnReason: null,
    myCharge: {
      taskId: TASK,
      revisionNo: 1,
      supplierId: S1,
      supplierName: 'Synthetic Fort Retreat (example)',
      committedCostPaise: '10400000',
      supplierKeepsPaise: '2600000',
      supplierRefundPaise: '7800000',
      note: 'One night retained as per the hold terms (synthetic).',
      creditNoteEvidenceId: null,
      enteredAt: '2026-10-25T07:00:00Z',
      enteredByName: ME,
    },
    canEnter: true,
    canSend: false,
    chargesMissing: 1,
  },
};

const transferTask: PurchaseTaskView = {
  ...hotelTask,
  taskId: id(102),
  serviceType: 'transfer',
  itemTitle: 'Jodhpur to Jaisalmer coach (synthetic)',
  facts: { type: 'transfer', facts: { route: 'Jodhpur to Jaisalmer', date: '2026-11-06', vehicleType: 'Coach', passengers: 9, pickupTime: '07:00' } },
  hotelName: null,
  city: null,
  checkIn: null,
  checkOut: null,
  nights: 0,
  rooms: 0,
  purchaseBudgetPaise: '3500000',
  roomType: null,
  mealPlan: null,
  inclusions: null,
  specialRequests: null,
  estimate: undefined,
};
const transferWs: PurchaseWorkspaceView = {
  ...base,
  task: transferTask,
  goAhead: { ...noGoAhead, state: 'not_needed' },
  quotes: [quote(5, { quotedCostPaise: '3200000', supplierName: 'Example Coaches (synthetic)', hotelName: 'Jodhpur to Jaisalmer coach' })],
  costVersions: [{ ...finalCost, quoteId: quote(5, {}).quoteId, amountPaise: '3200000' }],
  emails: [{ ...bookingEmail, subject: 'Booking request · SYN-JOD-547 · Jodhpur to Jaisalmer coach · 6 Nov 2026' }],
  supplierChoices: [{ supplierId: S1, name: 'Example Coaches (synthetic)', verificationStatus: 'verified', email: 'desk@coaches.example', city: 'Jodhpur' }],
};

// ---------------------------------------------------------------------------
// Supplier money (Track B shapes)
// ---------------------------------------------------------------------------

const payment = (n: number, over: Partial<PurchasePaymentRequestView>): PurchasePaymentRequestView => ({
  id: id(n, 'b'),
  refNo: `SP-2026-0000${n}`,
  dealId: id(200, 'd'),
  dealReference: 'SYN-JOD-547',
  taskId: TASK,
  serviceTitle: 'Synthetic Fort Retreat, Jaisalmer',
  serviceType: 'hotel',
  supplierId: S1,
  supplierName: 'Synthetic Fort Retreat (example)',
  part: 'deposit',
  amountPaise: '3000000',
  dueDate: '2026-10-29',
  note: null,
  route: 'accounts',
  status: 'pending',
  costVersionNo: 1,
  proformaEvidenceId: id(n, 'a'),
  returnReason: null,
  requestedAt: '2026-10-24T06:30:00Z',
  requestedByName: ME,
  decidedAt: null,
  decidedByName: null,
  paidOn: null,
  paymentMode: null,
  bankReference: null,
  verifiedAt: null,
  companyFundingAsked: false,
  onHold: false,
  holdReason: null,
  resubmittedAs: null,
  resubmitsRefNo: null,
  canCancel: true,
  canResubmit: false,
  rowVersion: 1,
  ...over,
});

const payments: PurchasePaymentRequestView[] = [
  payment(1, {}),
  payment(2, { part: 'balance', amountPaise: '7400000', route: 'manager', status: 'returned', returnReason: 'Attach the supplier’s final proforma with the GST number (synthetic).', decidedAt: '2026-10-25T09:00:00Z', decidedByName: 'Synthetic Manager Jodhpur', canCancel: false, canResubmit: true }),
  payment(3, { status: 'approved', onHold: true, holdReason: 'bank_details_on_hold', canCancel: false, decidedAt: '2026-10-25T09:00:00Z', decidedByName: 'Synthetic Accounts Jodhpur' }),
  payment(4, { status: 'verified', canCancel: false, paidOn: '2026-10-26', paymentMode: 'bank_transfer', bankReference: 'SYNUTR0001', verifiedAt: '2026-10-27T05:00:00Z' }),
];

const docs: SupplierDocumentView[] = [
  { id: id(71, 'b'), kind: 'invoice', taskId: TASK, dealReference: 'SYN-JOD-547', serviceTitle: 'Synthetic Fort Retreat, Jaisalmer', supplierId: S1, supplierName: 'Synthetic Fort Retreat (example)', number: 'SYN-INV-77', docDate: '2026-11-08', totalPaise: '10400000', gstIncluded: true, evidenceId: id(72, 'b'), status: 'returned', returnReason: 'The invoice total does not match the agreed cost (synthetic).', uploadedAt: '2026-11-09T05:00:00Z', uploadedByName: ME, reviewedAt: '2026-11-09T07:00:00Z', reviewedByName: 'Synthetic Accounts Jodhpur', rowVersion: 2 },
];

const ctx = (over: Partial<PaymentContextView>): PaymentContextView => ({
  taskId: TASK,
  dealId: id(200, 'd'),
  dealReference: 'SYN-JOD-547',
  serviceType: 'hotel',
  serviceTitle: 'Synthetic Fort Retreat, Jaisalmer',
  taskStatus: 'in_progress',
  supplierId: S1,
  supplierName: 'Synthetic Fort Retreat (example)',
  costVersionNo: 1,
  agreedCostPaise: '10400000',
  requestedPaise: '0',
  remainingPaise: '10400000',
  goAheadState: 'approved',
  goAheadNeeded: true,
  goAheadValid: true,
  allowedParts: ['deposit'],
  blockers: [],
  canRequest: true,
  canUploadDocuments: true,
  customerMoneyShort: false,
  routeRunningTotalPaise: '0',
  approvalLimitPaise: '5000000',
  bankDetailsApproved: true,
  invoiceMissing: false,
  requests: [],
  documents: [],
  files: [],
  ...over,
});

const shell = (viewer: ShellViewer, path: string, content: ReactNode) => (
  <StaffShell viewer={viewer} currentPath={path}>
    {content}
  </StaffShell>
);

// ---------------------------------------------------------------------------
// Payments made (declutter DC3): the shared card on the Work tab
// ---------------------------------------------------------------------------

const pmAct = (a: unknown) => a as DecisionAction;
const PM_ACTIONS: PaymentsMadeActions = { upload: pmAct(pbPaymentMadeUploadAction), record: pmAct(pbPaymentMadeRecordAction), void: pmAct(pbPaymentMadeVoidAction) };
const PM_ACTIONS_REFUSED: PaymentsMadeActions = { ...PM_ACTIONS, record: pmAct(pbPaymentMadeRecordRefusedAction) };

const pmRow = (n: number, over: Partial<PaymentMadeRow>): PaymentMadeRow => ({
  id: id(n, 'b'),
  rowVersion: 1,
  taskId: TASK,
  amountPaise: '3000000',
  paymentMode: 'bank_transfer',
  paidOn: '2026-10-26',
  payee: 'Synthetic Fort Retreat (example)',
  supplierId: S1,
  reference: 'SYNUTR0001',
  proofEvidenceId: id(n, 'a'),
  flightBatchId: null,
  recordedBy: ME,
  recordedAt: '2026-10-26T06:30:00Z',
  voided: false,
  voidReason: null,
  canVoid: true,
  ...over,
});

/** Agreed ₹1,04,000 (the final rate), nothing paid, the holder may record. */
const PM_EMPTY: PaymentsMadeForTask = { agreedPaise: '10400000', paidPaise: '0', remainingPaise: '10400000', canRecord: true, switchOn: true, taskClosed: false, payments: [] };
const PM_PART: PaymentsMadeForTask = { ...PM_EMPTY, paidPaise: '3000000', remainingPaise: '7400000', payments: [pmRow(81, {})] };
const PM_FULL: PaymentsMadeForTask = {
  ...PM_EMPTY,
  paidPaise: '10400000',
  remainingPaise: '0',
  payments: [pmRow(82, { amountPaise: '7400000', paidOn: '2026-10-28', paymentMode: 'upi', reference: 'SYNUPI0002', proofEvidenceId: null, recordedAt: '2026-10-28T05:00:00Z' }), pmRow(81, {})],
};
const PM_OVER: PaymentsMadeForTask = {
  ...PM_EMPTY,
  paidPaise: '10900000',
  remainingPaise: '-500000',
  payments: [pmRow(83, { amountPaise: '7900000', paidOn: '2026-10-28', paymentMode: 'cheque', reference: 'SYNCHQ0003', recordedAt: '2026-10-28T05:00:00Z' }), pmRow(81, {})],
};
const PM_VOIDED: PaymentsMadeForTask = {
  ...PM_PART,
  payments: [
    pmRow(84, { amountPaise: '3000000', paidOn: '2026-10-25', payee: 'Example Desert Stays', supplierId: null, reference: 'SYNUTR0004', proofEvidenceId: null, voided: true, voidReason: 'Recorded on the wrong service (synthetic).', canVoid: false, recordedAt: '2026-10-25T05:00:00Z' }),
    pmRow(81, {}),
  ],
};
const PM_OFF: PaymentsMadeForTask = { ...PM_EMPTY, canRecord: false, switchOn: false };
const PM_NOT_HOLDER: PaymentsMadeForTask = { ...PM_PART, canRecord: false, payments: PM_PART.payments.map((p) => ({ ...p, canVoid: false })) };
const PM_NO_AGREED: PaymentsMadeForTask = { ...PM_EMPTY, agreedPaise: null, remainingPaise: null };
/**
 * The same entries against another final rate. The server's agreed cost is the task's final rate
 * (authz.spm_agreed_paise, newest proposed cost version), so a state whose final rate is not ₹1,04,000
 * shows its own rate on the card, never a different one.
 */
const atRate = (pm: PaymentsMadeForTask, agreedPaise: string): PaymentsMadeForTask => ({ ...pm, agreedPaise, remainingPaise: String(BigInt(agreedPaise) - BigInt(pm.paidPaise)) });
/** The over-budget states: final rate ₹1,12,000 (as `overBudget.costVersions`). */
const OVER_BUDGET_RATE = '11200000';

const PM_PAYEES = [
  { id: S1, name: 'Synthetic Fort Retreat (example)' },
  { id: S2, name: 'Example Desert Stays' },
];

const OTHER_SERVICES: PurchaseServiceTab[] = [
  { taskId: TASK, label: 'Synthetic Fort Retreat, Jaisalmer' },
  { taskId: id(102), label: 'Jodhpur to Jaisalmer coach (synthetic)', confirmed: true },
];

interface PmOptions {
  /** Null = the read failed (the warning line). */
  data?: PaymentsMadeForTask | null;
  actions?: PaymentsMadeActions;
  viewerHolds?: boolean;
  initialOpen?: boolean;
  otherServices?: PurchaseServiceTab[];
}

function paymentsCard(ws: PurchaseWorkspaceView, o: PmOptions = {}): { card: ReactNode; paidInFull: boolean } {
  const data = o.data === undefined ? PM_EMPTY : o.data;
  return {
    paidInFull: !!data && paymentsMadeBadge(data.agreedPaise, data.paidPaise) === 'paid_in_full',
    card: (
      <PaymentsMadeCard
        id="work-payments"
        taskId={ws.task.taskId}
        data={data}
        context={`Hotel · ${ws.task.dealReference}`}
        payees={PM_PAYEES}
        defaultSupplierId={S1}
        actions={o.actions ?? PM_ACTIONS}
        viewerHolds={o.viewerHolds ?? ws.task.assignedToYou}
        initialOpen={o.initialOpen}
      />
    ),
  };
}

function workPage(viewer: ShellViewer, ws: PurchaseWorkspaceView, pm: PmOptions = {}, managerReadOnly = false): ReactNode {
  const { card, paidInFull } = paymentsCard(ws, pm);
  return shell(
    viewer,
    '/app/purchase',
    <PurchaseTaskPage
      task={ws.task}
      tabs={tabsOf('work')}
      managerReadOnly={managerReadOnly}
      goAheadState={ws.goAhead.state}
      nextText={purchaseNextText(ws)}
      chargesEntryShown={ws.cancellation ? ws.cancellation.canEnter : undefined}
      work={<PurchaseWorkTab ws={ws} actions={PB_ACTIONS} senderName={ME} senderMailbox={PREVIEW_SENDER_MAILBOX} replyTo={PREVIEW_REPLY_TO} paymentsMade={card} paidInFull={paidInFull} otherServices={pm.otherServices} />}
    />,
  );
}

const queueTasks: PurchaseTaskSummary[] = [
  { ...hotelTask },
  { ...hotelTask, taskId: id(103), itemTitle: 'Example Lake Palace, Udaipur', hotelName: 'Example Lake Palace', dealReference: 'SYN-JOD-390', status: 'not_started', assigneeName: null, assignedToYou: false },
  { ...transferTask },
  { ...hotelTask, taskId: id(104), itemTitle: 'Example Beach Resort, Goa', dealReference: 'SYN-JOD-198', purchaseBudgetPaise: '4530000' },
  { ...hotelTask, taskId: id(105), itemTitle: 'Example Hill Lodge, Manali', dealReference: 'SYN-JOD-264', status: 'supplier_confirmed', supplierConfirmedAt: '2026-10-20T05:00:00Z' },
];
const queueFlags: Record<string, PurchaseQueueFlags> = {
  [TASK]: { goAheadState: 'pending', tripCancelled: false, pretour: null },
  [id(103)]: { goAheadState: 'not_requested', tripCancelled: false, pretour: null },
  [id(102)]: { goAheadState: 'not_needed', tripCancelled: false, pretour: null },
  [id(104)]: { goAheadState: 'returned', tripCancelled: true, pretour: null },
  [id(105)]: { goAheadState: 'approved', tripCancelled: false, pretour: null },
};

// Issues batch 2 (PU2, item 21): two supplier-confirmed tasks with a pre-tour check (the hotel due now, the
// transfer saved); the list summary has no driver field.
const pretourQueueTasks: PurchaseTaskSummary[] = [
  ...queueTasks,
  { ...hotelTask, taskId: id(106), itemTitle: 'Example Haveli, Jaisalmer', hotelName: 'Example Haveli', dealReference: 'SYN-JOD-612', status: 'supplier_confirmed', supplierConfirmedAt: '2026-10-21T05:00:00Z' },
];
const pretourQueueFlags: Record<string, PurchaseQueueFlags> = {
  ...queueFlags,
  [id(105)]: { goAheadState: 'approved', tripCancelled: false, pretour: { kind: 'hotel_reconfirm', startOn: '2026-11-20', dueOn: '2026-11-17', state: 'done', doneAt: '2026-11-17T05:00:00Z', doneByName: ME, rowVersion: 1, canDo: false } },
  [id(106)]: { goAheadState: 'approved', tripCancelled: false, pretour: { kind: 'hotel_reconfirm', startOn: '2026-11-14', dueOn: '2026-11-11', state: 'due', doneAt: null, doneByName: null, rowVersion: 0, canDo: true } },
};

const history = toTaskHistoryVM(
  {
    taskId: TASK,
    department: 'purchase',
    truncated: false,
    events: [
      { at: '2026-10-23T10:00:00Z', kind: 'go_ahead_returned', byName: 'Synthetic Accounts Jodhpur', byYou: false, toName: null, toYou: false, applicantSeq: null, state: null, note: 'The booking review is not approved yet (synthetic).' },
      { at: '2026-10-23T08:00:00Z', kind: 'go_ahead_requested', byName: null, byYou: true, toName: null, toYou: false, applicantSeq: null, state: null, note: null },
      { at: '2026-10-23T08:00:00Z', kind: 'booking_request_sent', byName: null, byYou: true, toName: null, toYou: false, applicantSeq: null, state: null, note: null },
      { at: '2026-10-23T07:30:00Z', kind: 'cost_recorded', byName: null, byYou: true, toName: null, toYou: false, applicantSeq: null, state: null, note: null },
      { at: '2026-10-23T04:00:00Z', kind: 'rate_request_sent', byName: null, byYou: true, toName: null, toYou: false, applicantSeq: null, state: null, note: null },
      { at: '2026-10-22T07:05:00Z', kind: 'created', byName: null, byYou: false, toName: null, toYou: false, applicantSeq: null, state: null, note: null },
    ],
  },
  'purchase',
);

const paymentsPage = (show: PaymentsShow, rows = payments, query?: PaymentsQuery, failed = false) =>
  shell(purchase, '/app/purchase/payments', <PurchasePaymentsPage rows={rows} show={show} query={query} failed={failed} />);
/** R3 (C1): the queue with a search, a chip or a sort, as the address would give them. */
const queueQuery = (over: Partial<QueueQuery<PurchaseQueueChip>>): QueueQuery<PurchaseQueueChip> => ({ q: '', chip: null, sort: 'soonest', ...over });

const NO_SM: SupplierMoneyHomeCounts = {
  flightFaresToApprove: null,
  flightPaymentsReturned: null,
  flightPaymentsMissing: null,
  requestsToApprove: null,
  purchaseTasksNotTaken: null,
  purchaseWaitingForGoAhead: null,
  purchaseCostsWaitingForManager: null,
  paymentRequestsReturned: null,
  supplierInvoicesMissing: null,
  goAheadToApprove: null,
  supplierPaymentsToApprove: null,
  supplierPaymentsToRecord: null,
  supplierPaymentsToVerify: null,
  supplierDocumentsToReview: null,
  fundingToApprove: null,
  fundingToRecover: null,
  managerApprovals: null,
};
const accountsViewer: ShellViewer = { ...purchase, displayName: 'Synthetic Accounts Jodhpur', primaryRole: 'Accounts', canSeePurchaseTasks: false, canSeePurchasePayments: false, canUseAccounts: true };
const deals = { visible: 12, owned: 0, assigned: 3 };

const states: Record<string, () => ReactNode> = {
  'pb-home-purchase': () =>
    shell(
      purchase,
      '/app',
      <HomeView displayName={ME} counts={deals} roles={{ ...NO_HOME_ROLES, purchase: true }} supplierMoney={{ ...NO_SM, purchaseTasksNotTaken: 2, purchaseWaitingForGoAhead: 1, purchaseCostsWaitingForManager: 1, paymentRequestsReturned: 1, supplierInvoicesMissing: 1 }} />,
    ),
  'pb-home-accounts': () =>
    shell(
      accountsViewer,
      '/app',
      <HomeView
        displayName="Synthetic Accounts Jodhpur"
        counts={deals}
        roles={{ ...NO_HOME_ROLES, accounts: true }}
        supplierMoney={{ ...NO_SM, requestsToApprove: 4, goAheadToApprove: 2, supplierPaymentsToApprove: 1, supplierPaymentsToRecord: 1, supplierPaymentsToVerify: 0, supplierDocumentsToReview: 1, fundingToApprove: 1, fundingToRecover: 0 }}
      />,
    ),
  'pb-home-manager': () =>
    shell(manager, '/app', <HomeView displayName="Synthetic Manager Jodhpur" counts={deals} roles={{ ...NO_HOME_ROLES, branchManager: true }} supplierMoney={{ ...NO_SM, requestsToApprove: 5, managerApprovals: 5 }} />),
  // Issues batch 2 (PU2, item 21): the list's pre-tour lines and chip, and the Home row.
  'pu2-queue-pretour': () => shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: pretourQueueTasks }} canTakeTasks show="all" flags={pretourQueueFlags} />),
  'pu2-queue-pretour-chip': () =>
    shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: pretourQueueTasks }} canTakeTasks show="all" flags={pretourQueueFlags} query={queueQuery({ chip: 'pretour' })} />),
  // "What needs you" shows only once the person's work counts are read (myWork).
  'pu2-home-pretour': () =>
    shell(
      purchase,
      '/app',
      <HomeView
        displayName={ME}
        counts={deals}
        roles={{ ...NO_HOME_ROLES, purchase: true }}
        myWork={{ waitingForMe: 1, returnedToMe: 0, missingDetails: 0, intakeNeeded: 0, receiptsToVerify: null, requestsToApprove: null }}
        supplierMoney={{ ...NO_SM, purchaseTasksNotTaken: 2 }}
        purchaseChanges={{ purchaseBookingChanged: 0, purchaseBookingChangedTaskId: null, purchasePretourDue: 1, purchasePretourTaskId: id(106) }}
      />,
    ),
  'pb-queue': () => shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: queueTasks }} canTakeTasks show="all" flags={queueFlags} />),
  'pb-queue-mine': () => shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: queueTasks }} canTakeTasks show="mine" flags={queueFlags} />),
  // R3 (C1): queue pattern states (search, chip, sort, nothing matches, the branch Manager following progress).
  'pb-queue-not-taken': () => shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: queueTasks }} canTakeTasks flags={queueFlags} />),
  'pb-queue-search': () =>
    shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: queueTasks }} canTakeTasks show="all" flags={queueFlags} query={queueQuery({ q: 'Udaipur' })} />),
  'pb-queue-chip': () =>
    shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: queueTasks }} canTakeTasks show="all" flags={queueFlags} query={queueQuery({ chip: 'goahead', sort: 'deal' })} />),
  'pb-queue-nothing-matches': () =>
    shell(purchase, '/app/purchase', <PurchaseQueuePage queue={{ tasks: queueTasks }} canTakeTasks show="all" flags={queueFlags} query={queueQuery({ q: 'no such place' })} />),
  'pb-queue-manager': () => shell(manager, '/app/purchase', <PurchaseQueuePage queue={{ tasks: queueTasks }} canTakeTasks={false} flags={queueFlags} query={queueQuery({ sort: 'latest' })} />),
  'pb-task-details': () =>
    shell(purchase, '/app/purchase', <PurchaseTaskPage task={hotelTask} tabs={tabsOf('details')} goAheadState="pending" nextText={purchaseNextText(waitingGoAhead)} />),
  'pb-task-details-no-breakup': () =>
    shell(purchase, '/app/purchase', <PurchaseTaskPage task={{ ...hotelTask, estimate: undefined, specialRequests: null }} tabs={tabsOf('details')} goAheadState="not_requested" />),
  // R3 (C1, O6): off the Work tab the header's one primary opens Work at the control; the holder's page opens on Work (D6).
  'pb-task-details-next': () =>
    shell(purchase, '/app/purchase', <PurchaseTaskPage task={goAheadGiven.task} tabs={tabsOf('details')} defaultTab="work" goAheadState={goAheadGiven.goAhead.state} nextText={purchaseNextText(goAheadGiven)} />),
  'pb-task-details-transfer': () => shell(purchase, '/app/purchase', <PurchaseTaskPage task={transferTask} tabs={tabsOf('details')} goAheadState="not_needed" />),
  'pb-task-work-no-rates': () => workPage(purchase, noRates, { data: PM_NO_AGREED }),
  // Declutter DC3: the package is approved, so "Send booking request" is open (the frozen "purchase-booking-request" picture opens it).
  'pb-task-work-final-rate': () => workPage(purchase, { ...finalChosen, goAhead: { ...noGoAhead, state: 'approved' }, issues: ['booking_request_not_sent', 'missing_supplier_confirmation_proof'] }),
  // Declutter DC3: "Waiting for package approval". The booking request went out before the package rule (old data), so
  // the confirmation is unavailable with one reason. 'dc-pm-purchase-package-waiting' shows the request itself blocked.
  'pb-task-work-waiting-go-ahead': () => workPage(purchase, waitingGoAhead),
  'pb-task-work-go-ahead-given': () => workPage(purchase, goAheadGiven, { data: PM_PART }),
  // Declutter DC3: an old "returned" answer reads "Waiting for package approval" too.
  'pb-task-work-go-ahead-returned': () => workPage(purchase, goAheadReturned),
  'pb-task-work-over-budget': () => workPage(purchase, overBudget, { data: atRate(PM_EMPTY, OVER_BUDGET_RATE) }),
  'pb-task-work-over-budget-manager': () => workPage(manager, overBudgetManager, { data: atRate(PM_NOT_HOLDER, OVER_BUDGET_RATE), viewerHolds: false }, true),
  'pb-task-work-transfer': () => workPage(purchase, transferWs, { data: { ...PM_EMPTY, agreedPaise: '3200000', remainingPaise: '3200000' } }),
  'pb-task-work-cancelled': () => workPage(purchase, cancelled, { data: { ...PM_PART, canRecord: false, taskClosed: true } }),
  'pb-task-work-confirmed': () => workPage(purchase, confirmedWs, { data: PM_FULL, otherServices: OTHER_SERVICES }),
  // After confirmation the holder still records payments made (the old payment request state's name is kept for the pictures).
  'pb-task-work-confirmed-pay': () => workPage(purchase, confirmedWs, { data: PM_PART }),
  'pb-task-files': () =>
    shell(
      purchase,
      '/app/purchase',
      <PurchaseTaskPage
        task={confirmedWs.task}
        tabs={tabsOf('files')}
        files={{ purchase: goAheadGiven.evidence }}
        filesExtra={<SupplierDocumentsSection ctx={ctx({ taskStatus: 'supplier_confirmed', documents: docs, invoiceMissing: true })} documentAction={PB_DOCUMENT_ACTION} uploadAction={PB_UPLOAD_ACTION} />}
      />,
    ),
  'pb-task-files-error': () =>
    shell(purchase, '/app/purchase', <PurchaseTaskPage task={hotelTask} tabs={tabsOf('files')} files={{ purchase: [] }} filesExtra={<SupplierDocumentsSection ctx="error" documentAction={PB_DOCUMENT_ACTION} uploadAction={PB_UPLOAD_ACTION} />} />),
  'pb-task-history': () => shell(purchase, '/app/purchase', <PurchaseTaskPage task={hotelTask} tabs={tabsOf('history')} goAheadState="returned" history={history} />),
  'pb-deal-trip-cancel': () =>
    shell(
      manager,
      '/app/deals',
      <>
        <PageHeader eyebrow="Deal SYN-JOD-547" title="Synthetic offsite trip" />
        <TripCancellationCard dealId={id(200, 'd')} summary={{ canOpen: true, cancellation: null }} action={PB_TRIP_CANCEL_ACTION} />
      </>,
    ),
  'pb-deal-trip-cancelled': () =>
    shell(
      manager,
      '/app/deals',
      <>
        <PageHeader eyebrow="Deal SYN-JOD-547" title="Synthetic offsite trip" />
        <TripCancellationCard
          dealId={id(200, 'd')}
          summary={{ canOpen: false, cancellation: { cancellationId: id(61, 'a'), status: 'sent_to_manager', reason: 'The example company postponed its offsite (synthetic).', openedAt: '2026-10-25T05:00:00Z', openedByName: 'Synthetic Manager Jodhpur', decidedAt: null } }}
          action={PB_TRIP_CANCEL_ACTION}
        />
      </>,
    ),
  /* Payments made card and drawer (declutter DC3), on the Purchase Work tab. */
  'dc-pm-purchase-empty': () => workPage(purchase, goAheadGiven, { data: PM_EMPTY }),
  'dc-pm-purchase-part-paid': () => workPage(purchase, goAheadGiven, { data: PM_PART }),
  'dc-pm-purchase-paid-in-full': () => workPage(purchase, confirmedWs, { data: PM_FULL }),
  'dc-pm-purchase-overpaid': () => workPage(purchase, confirmedWs, { data: PM_OVER }),
  'dc-pm-purchase-voided': () => workPage(purchase, goAheadGiven, { data: PM_VOIDED }),
  'dc-pm-purchase-no-agreed': () => workPage(purchase, noRates, { data: PM_NO_AGREED }),
  'dc-pm-purchase-switch-off': () => workPage(purchase, goAheadGiven, { data: PM_OFF }),
  'dc-pm-purchase-not-holder': () => workPage(manager, overBudgetManager, { data: atRate(PM_NOT_HOLDER, OVER_BUDGET_RATE), viewerHolds: false }, true),
  'dc-pm-purchase-load-error': () => workPage(purchase, goAheadGiven, { data: null }),
  'dc-pm-purchase-drawer': () => workPage(purchase, goAheadGiven, { data: PM_PART, initialOpen: true }),
  'dc-pm-purchase-drawer-refused': () => workPage(purchase, goAheadGiven, { data: PM_PART, actions: PM_ACTIONS_REFUSED, initialOpen: true }),
  'dc-pm-purchase-package-waiting': () => workPage(purchase, { ...finalChosen, goAhead: { ...noGoAhead, state: 'pending' } }),
  'dc-pm-purchase-services': () => workPage(purchase, goAheadGiven, { data: PM_PART, otherServices: OTHER_SERVICES }),
  /* Batch 1 release 1: a Manager moves booked work; a service waits for an approved change; after the change is applied. */
  'b1r1-purchase-move': () => workPage(manager, moveWs, { data: { ...PM_FULL, canRecord: false, payments: PM_FULL.payments.map((p) => ({ ...p, canVoid: false })) }, viewerHolds: false }, true),
  'b1r1-purchase-move-nobody': () => workPage(manager, { ...moveWs, moveCandidates: [] }, { data: { ...PM_FULL, canRecord: false, payments: PM_FULL.payments.map((p) => ({ ...p, canVoid: false })) }, viewerHolds: false }, true),
  'b1r1-purchase-change-waiting': () => workPage(purchase, { ...goAheadGiven, changeWaiting: { refNo: 'CR-2026-000001' } }, { data: PM_PART }),
  // The same card while a CRM e-mail is on its way, and after it could not be sent (the request then does not count as sent).
  'b1r1-purchase-request-queued': () => workPage(purchase, { ...goAheadGiven, issues: ['booking_request_not_sent'], emails: [{ ...bookingEmail, status: 'queued' }, rateEmail] }, { data: PM_PART }),
  'b1r1-purchase-request-failed': () => workPage(purchase, { ...goAheadGiven, issues: ['booking_request_not_sent'], emails: [{ ...bookingEmail, status: 'failed', failed: true }, rateEmail] }, { data: PM_PART }),
  'b1r1-purchase-after-change': () => workPage(purchase, { ...goAheadGiven, issues: ['booking_request_not_sent'] }, { data: PM_PART }),
  'pb-payments': () => paymentsPage('open'),
  'pb-payments-returned': () => paymentsPage('returned'),
  'pb-payments-all': () => paymentsPage('all'),
  'pb-payments-empty': () => paymentsPage('open', []),
  // R3 (C1): search, sort, nothing matches and a failed read.
  'pb-payments-search': () => paymentsPage('all', payments, { q: 'deposit', sort: 'newest' }),
  'pb-payments-nothing-matches': () => paymentsPage('all', payments, { q: 'no such supplier', sort: 'due' }),
  'pb-payments-error': () => paymentsPage('open', [], undefined, true),
};

export const PB_PREVIEW_STATES = Object.keys(states);

export function renderPbState(state: string): ReactNode | null {
  return states[state]?.() ?? null;
}
