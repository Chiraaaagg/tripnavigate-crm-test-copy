import type { ReactNode } from 'react';
import type { PurchaseTaskView } from '@/modules/fulfilment/contracts';
import {
  PROCUREMENT_ERROR_TEXT,
  type DealPretourRow,
  type NightCounts,
  type PretourDetail,
  type ProcurementErrorCode,
  type PurchaseWorkspaceView,
  type SupplierDetailView,
  type SupplierSummary,
} from '@/modules/procurement/contracts';
import { SupplierDetailPage, SupplierListPage } from '@/views/procurement-views';
import type { ProcUiResult } from '@/views/procurement-forms';
import { PageHeader } from '@/components/ui/page-header';
import { PurchaseWorkTab, type PurchaseWorkActions } from '@/views/purchase/work-tab';
import { PretourCard } from '@/views/purchase/pretour-card';
import { DealServicesCard } from '@/views/deal-services-view';
import { PB_ACTIONS, PB_PRETOUR_ACTIONS, PREVIEW_REPLY_TO, PREVIEW_SENDER_MAILBOX } from './pb-actions';
import { acc2SupSearchHotels } from './acc2-supplier-preview-actions';
import { previewServicesView } from './b1-states';
import { PurchaseTaskPage } from '@/views/purchase-views';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import { KeepValuesProbe } from './keep-values-probe';

/*
 * Phase 4 design-review states. Synthetic props only (example.test-style
 * names, made-up amounts, no real supplier, bank or customer data).
 */

const purchase: ShellViewer = {
  displayName: 'Synthetic Purchase Jodhpur',
  primaryRole: 'Purchase',
  primaryBranch: 'Jodhpur',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeePurchaseTasks: true,
};
const manager: ShellViewer = { ...purchase, displayName: 'Synthetic Manager Delhi', primaryRole: 'Manager', primaryBranch: 'Delhi' };
const sales: ShellViewer = { ...purchase, displayName: 'Synthetic Sales Delhi A', primaryRole: 'Sales', primaryBranch: 'Delhi', canSeePurchaseTasks: false };

const TASK_ID = 'f0000000-0000-4000-8000-000000000001';
const S1 = 'c0000000-0000-4000-8000-000000000001';
const S2 = 'c0000000-0000-4000-8000-000000000002';
const Q1 = 'e0000000-0000-4000-8000-000000000001';
const Q2 = 'e0000000-0000-4000-8000-000000000002';

export const task: PurchaseTaskView = {
  taskId: TASK_ID,
  dealReference: 'SYN-DEL-001',
  serviceType: 'hotel',
  itemTitle: 'Synthetic Lakeside Hotel, Udaipur',
  facts: {
    type: 'hotel',
    facts: { hotelName: 'Synthetic Lakeside Hotel', city: 'Udaipur', checkIn: '2026-11-14', checkOut: '2026-11-17', rooms: 2, adults: 4, children: 1, roomType: 'Deluxe double', mealPlan: 'Breakfast only', inclusions: 'Airport pick-up on arrival.', specialRequests: 'Adjoining rooms if possible.' },
  },
  hotelName: 'Synthetic Lakeside Hotel',
  city: 'Udaipur',
  checkIn: '2026-11-14',
  checkOut: '2026-11-17',
  nights: 3,
  rooms: 2,
  travellers: { adults: 4, children: 1 },
  purchaseBudgetPaise: '4500000',
  status: 'in_progress',
  assigneeName: 'Synthetic Purchase Jodhpur',
  assignedToYou: true,
  branchName: 'Delhi',
  createdAt: '2026-10-02T07:05:00Z',
  supplierConfirmedAt: null,
  roomType: 'Deluxe double',
  mealPlan: 'Breakfast only',
  inclusions: 'Airport pick-up on arrival.',
  specialRequests: 'Adjoining rooms if possible.',
  confirmedAt: '2026-10-02T07:05:00Z',
  confirmedByName: 'Synthetic Sales Delhi A',
  versionNo: 1,
  canClaim: false,
};

const choices = [
  { supplierId: S1, name: 'Synthetic Stays Pvt (example)', verificationStatus: 'unverified' as const, email: 'reservations@synthetic-stays.example', city: 'Udaipur' },
  { supplierId: S2, name: 'Example Lakeview Partners', verificationStatus: 'unverified' as const, email: null, city: null },
];

const PURCHASE_USER = 'a0000000-0000-4000-8000-000000000003';
const COLLEAGUE_USER = 'a0000000-0000-4000-8000-000000000011';

const empty: PurchaseWorkspaceView = {
  task,
  canWork: true,
  canRelease: true,
  canReassign: false,
  canApproveOverBudget: false,
  assigneeUserId: PURCHASE_USER,
  reassignCandidates: [],
  canMoveFinished: false,
  moveCandidates: [],
  changeWaiting: null,
  gateIssue: null,
  issues: ['missing_quote', 'missing_cost', 'missing_supplier_confirmation_proof'],
  supplierReference: null,
  selectedQuoteId: null,
  supplierConfirmedByName: null,
  quotes: [],
  costVersions: [],
  evidence: [],
  supplierChoices: choices,
  // Purchase build fields (20261130000100).
  goAhead: { state: 'not_requested', requestId: null, costVersionNo: null, requestedAt: null, requestedByName: null, decidedAt: null, decidedByName: null, returnReason: null },
  emails: [],
  cancellation: null,
  emailSendingEnabled: false,
};

const quotes: PurchaseWorkspaceView['quotes'] = [
  {
    quoteId: Q1,
    supplierId: S1,
    supplierName: 'Synthetic Stays Pvt (example)',
    supplierVerification: 'unverified',
    hotelName: 'Synthetic Lakeside Hotel',
    roomType: 'Deluxe double',
    mealPlan: 'Breakfast',
    quotedCostPaise: '4200000',
    holdUntil: '2026-10-20',
    cancellationTerms: 'Free cancellation until 7 days before arrival.',
    status: 'open',
    createdAt: '2026-10-03T05:10:00Z',
    createdByName: 'Synthetic Purchase Jodhpur',
    perRoomNightPaise: null,
    note: null,
  },
  {
    quoteId: Q2,
    supplierId: S2,
    supplierName: 'Example Lakeview Partners',
    supplierVerification: 'unverified',
    hotelName: 'Synthetic Lakeside Hotel',
    roomType: 'Deluxe double',
    mealPlan: 'Room only',
    quotedCostPaise: '4700000',
    holdUntil: null,
    cancellationTerms: null,
    status: 'withdrawn',
    createdAt: '2026-10-03T05:12:00Z',
    createdByName: 'Synthetic Purchase Jodhpur',
    perRoomNightPaise: null,
    note: null,
  },
];

const costs: PurchaseWorkspaceView['costVersions'] = [
  { versionNo: 2, quoteId: Q1, stage: 'proposed', amountPaise: '4050000', dueDate: '2026-11-01', note: 'Negotiated a lower supplier rate (synthetic).', payableStatus: 'not_requested', createdAt: '2026-10-03T06:00:00Z', createdByName: 'Synthetic Purchase Jodhpur', overBudgetApprovedAt: null, overBudgetApprovedByName: null },
  { versionNo: 1, quoteId: Q1, stage: 'proposed', amountPaise: '4200000', dueDate: null, note: null, payableStatus: 'not_requested', createdAt: '2026-10-03T05:20:00Z', createdByName: 'Synthetic Purchase Jodhpur', overBudgetApprovedAt: null, overBudgetApprovedByName: null },
];

/** Purchase build: the booking request for a cost version was marked as sent and Accounts gave the go-ahead. */
function bookingSentAndApproved(versionNo: number): Pick<PurchaseWorkspaceView, 'emails' | 'goAhead'> {
  return {
    emails: [
      {
        emailId: `a2000000-0000-4000-8000-00000000000${versionNo}`,
        kind: 'booking_request',
        supplierId: S1,
        supplierName: 'Synthetic Stays Pvt (example)',
        toEmail: 'reservations@synthetic-stays.example',
        ccEmails: [],
        subject: 'Booking request · SYN-DEL-001 · Synthetic Lakeside Hotel · 14–17 Nov 2026',
        body: 'Dear Synthetic Stays Pvt (example) team,\n\nPlease confirm the following booking at the rate we agreed (synthetic).',
        status: 'marked_sent',
        costVersionNo: versionNo,
        sentAt: '2026-10-03T06:10:00Z',
        sentByName: 'Synthetic Purchase Jodhpur',
        failed: false,
      },
    ],
    goAhead: { state: 'approved', requestId: 'a3000000-0000-4000-8000-000000000001', costVersionNo: versionNo, requestedAt: '2026-10-03T06:10:00Z', requestedByName: 'Synthetic Purchase Jodhpur', decidedAt: '2026-10-03T06:15:00Z', decidedByName: 'Synthetic Accounts Jodhpur', returnReason: null },
  };
}

export const inProgress: PurchaseWorkspaceView = {
  ...empty,
  ...bookingSentAndApproved(2),
  issues: ['missing_supplier_confirmation_proof'],
  quotes,
  costVersions: costs,
  evidence: [
    { id: 'a1000000-0000-4000-8000-000000000001', kind: 'quote', fileName: 'synthetic-quote.pdf', mime: 'application/pdf', sizeBytes: 182000, status: 'stored', createdAt: '2026-10-03T05:11:00Z', uploadedByName: 'Synthetic Purchase Jodhpur' },
    { id: 'a1000000-0000-4000-8000-000000000002', kind: 'supplier_confirmation', fileName: 'synthetic-confirmation.pdf', mime: 'application/pdf', sizeBytes: 96000, status: 'failed', createdAt: '2026-10-03T06:05:00Z', uploadedByName: 'Synthetic Purchase Jodhpur' },
  ],
};

const ready: PurchaseWorkspaceView = {
  ...inProgress,
  issues: [],
  evidence: [
    inProgress.evidence[0]!,
    { ...inProgress.evidence[1]!, id: 'a1000000-0000-4000-8000-000000000003', status: 'stored' },
  ],
};

export const confirmed: PurchaseWorkspaceView = {
  ...ready,
  task: { ...task, status: 'supplier_confirmed', supplierConfirmedAt: '2026-10-03T06:30:00Z' },
  canWork: false,
  canRelease: false,
  supplierReference: 'SYN-CONF-0001',
  selectedQuoteId: Q1,
  supplierConfirmedByName: 'Synthetic Purchase Jodhpur',
  quotes: [{ ...quotes[0]!, status: 'selected' }, quotes[1]!],
  costVersions: [{ ...costs[0]!, versionNo: 3, stage: 'committed', createdAt: '2026-10-03T06:30:00Z' }, ...costs],
  supplierChoices: [],
};

const err = (code: ProcurementErrorCode) => ({ ok: false as const, code, message: PROCUREMENT_ERROR_TEXT[code] });

const supplierList: SupplierSummary[] = [
  { supplierId: S2, name: 'Example Lakeview Partners', serviceTypes: ['hotel', 'transfer'], city: 'Udaipur', verificationStatus: 'unverified', status: 'active' },
  { supplierId: S1, name: 'Synthetic Stays Pvt (example)', serviceTypes: ['hotel'], city: null, verificationStatus: 'unverified', status: 'active' },
];

const supplierDetail: SupplierDetailView = {
  ...supplierList[1]!,
  city: 'Udaipur',
  contactName: 'Synthetic Reservations Desk',
  contactPhone: '+91 00000 00000',
  contactEmail: 'desk@example.test',
  paymentTerms: '50% at confirmation, rest 7 days before arrival (synthetic).',
  rowVersion: 2,
  updatedAt: '2026-10-03T05:00:00Z',
  verifiedAt: null,
  verifiedByName: null,
  canEdit: true,
  canVerify: false,
  beneficiaries: [
    { revisionNo: 2, accountHolder: 'Synthetic Stays Pvt', bankName: 'Example Bank', ifsc: 'EXMP0000002', accountLast4: '0042', status: 'unverified', createdAt: '2026-10-03T05:30:00Z', createdByName: 'Synthetic Purchase Jodhpur', approvedAt: null, approvedByName: null, canApprove: false },
    { revisionNo: 1, accountHolder: 'Synthetic Stays Pvt', bankName: 'Example Bank', ifsc: 'EXMP0000001', accountLast4: '0007', status: 'unverified', createdAt: '2026-10-02T09:00:00Z', createdByName: 'Synthetic Purchase Jodhpur', approvedAt: null, approvedByName: null, canApprove: false },
  ],
};

const overCosts: PurchaseWorkspaceView['costVersions'] = [{ ...costs[0]!, versionNo: 3, amountPaise: '4800000' }, ...costs];
export const managerView: PurchaseWorkspaceView = {
  ...ready,
  canWork: false,
  canRelease: false,
  canReassign: true,
  canApproveOverBudget: true,
  issues: ['over_budget'],
  costVersions: overCosts,
  reassignCandidates: [{ userId: COLLEAGUE_USER, name: 'Synthetic Purchase Colleague' }],
  supplierChoices: [],
  task: { ...task, assignedToYou: false },
};

const ENTITIES = [{ id: 'e1000000-0000-4000-8000-000000000001', name: 'Holiday Chacha Pvt LTD' }];

function workPage(viewer: ShellViewer, ws: PurchaseWorkspaceView, confirmState?: ProcUiResult | null, actions: PurchaseWorkActions = PB_ACTIONS, after?: ReactNode): ReactNode {
  const tab = <PurchaseWorkTab ws={ws} actions={actions} senderName="Synthetic Purchase Jodhpur" senderMailbox={PREVIEW_SENDER_MAILBOX} replyTo={PREVIEW_REPLY_TO} confirmState={confirmState} />;
  return (
    <StaffShell viewer={viewer} currentPath="/app/purchase">
      <PurchaseTaskPage
        task={ws.task}
        work={
          after ? (
            <div className="flex flex-col gap-6">
              {tab}
              {after}
            </div>
          ) : (
            tab
          )
        }
      />
    </StaffShell>
  );
}

// ---------------------------------------------------------------------------
// Issues batch 2 (PU2; contract section 9.3): per-night rates, the "Supplier
// or hotel" picker, the e-mail panel sender line, the rate tile split and the
// pre-tour check. Synthetic props only. Amounts: (₹6,000 × 2 rooms + ₹1,000 ×
// 1 extra bed + ₹0 × 0 children without a bed) × 3 nights = ₹39,000.
// ---------------------------------------------------------------------------

const PU2_COUNTS: NightCounts = { rooms: 2, nights: 3, extraBeds: 1, childrenWithoutBed: 1 };
const PU2_SELLERS: NonNullable<PurchaseWorkspaceView['hotelSuppliers']> = [
  { supplierId: S1, name: 'Synthetic Stays Pvt (example)', kind: 'direct', verification: 'unverified', bankState: 'none' },
];
/** The booked hotel is on the hotel list and Synthetic Stays sells it, so Add rate preselects that supplier (PU2 5.1). */
const PU2_CATALOGUE_HOTEL = 'b0000000-0000-4000-8000-000000000501';
const pu2Rate: PurchaseWorkspaceView = {
  ...empty,
  catalogueHotelId: PU2_CATALOGUE_HOTEL,
  catalogueHotelName: 'Synthetic Lakeside Hotel',
  stayCounts: PU2_COUNTS,
  hotelSuppliers: PU2_SELLERS,
};
/** The final rate typed per night: the tile shows the split and the booking request the per-night line. */
const pu2SplitQuote: PurchaseWorkspaceView['quotes'][number] = {
  ...quotes[0]!,
  quotedCostPaise: '3900000',
  roomNightPaise: '600000',
  extraBedNightPaise: '100000',
  noBedNightPaise: null,
  nightCounts: { rooms: 2, nights: 3, extraBeds: 1, childrenWithoutBed: 0 },
};
const pu2Final: PurchaseWorkspaceView = {
  ...pu2Rate,
  stayCounts: { rooms: 2, nights: 3, extraBeds: 1, childrenWithoutBed: 0 },
  issues: ['missing_supplier_confirmation_proof'],
  quotes: [pu2SplitQuote, quotes[1]!],
  costVersions: [{ ...costs[1]!, amountPaise: '3900000' }],
  // The package is approved, so the booking request can be opened (no request sent yet).
  goAhead: bookingSentAndApproved(1).goAhead,
};
const pu2Transfer: PurchaseWorkspaceView = {
  ...empty,
  task: {
    ...task,
    serviceType: 'transfer',
    itemTitle: 'Udaipur airport to hotel (synthetic)',
    facts: { type: 'transfer', facts: { route: 'Udaipur airport to Synthetic Lakeside Hotel', date: '2026-11-14', vehicleType: 'Sedan', passengers: 4, pickupTime: '10:30' } },
    hotelName: null,
    city: null,
    checkIn: null,
    checkOut: null,
    nights: 0,
    rooms: 0,
    roomType: null,
    mealPlan: null,
    inclusions: null,
    specialRequests: null,
  },
  stayCounts: null,
};
const PU2_HOTEL_SEARCH: PurchaseWorkActions = { ...PB_ACTIONS, searchHotels: acc2SupSearchHotels };

const pretourHotel = (over: Partial<PretourDetail>): PretourDetail => ({
  kind: 'hotel_reconfirm',
  startOn: '2026-11-14',
  dueOn: '2026-11-11',
  state: 'due',
  doneAt: null,
  doneByName: null,
  rowVersion: 0,
  canDo: true,
  confirmedWith: null,
  note: null,
  driverName: null,
  driverMobile: null,
  vehicleNumber: null,
  savedForOtherDate: false,
  ...over,
});
const pretourDriver = (over: Partial<PretourDetail>): PretourDetail => pretourHotel({ kind: 'driver_details', ...over });
const PRETOUR_DONE = { doneAt: '2026-11-11T05:30:00Z', doneByName: 'Synthetic Purchase Jodhpur', rowVersion: 1 };
const DRIVER_SAVED = { driverName: 'Synthetic Driver (example)', driverMobile: '+91 00000 00001', vehicleNumber: 'RJ27 XX 0000' };

function pretourPage(ws: PurchaseWorkspaceView, check: PretourDetail, holder = true): ReactNode {
  return workPage(purchase, ws, null, PB_ACTIONS, <PretourCard taskId={ws.task.taskId} check={check} actions={check.canDo ? PB_PRETOUR_ACTIONS : null} viewerIsHolder={holder} />);
}
const pu2ConfirmedTransfer: PurchaseWorkspaceView = {
  ...pu2Transfer,
  task: { ...pu2Transfer.task, status: 'supplier_confirmed', supplierConfirmedAt: '2026-10-03T06:30:00Z' },
  canWork: false,
  canRelease: false,
  supplierChoices: [],
};

/** The Deal's Services tab for its Sales person: one line under the hotel and one under the transfer. */
function pu2DealServices(): ReactNode {
  const services = previewServicesView('sales');
  const hotelItem = services.items.find((i) => i.serviceType === 'hotel');
  const transferItem = services.items.find((i) => i.serviceType === 'transfer');
  const row = (item: typeof hotelItem, detail: PretourDetail): DealPretourRow[] => {
    if (!item) return [];
    const { canDo: _canDo, ...rest } = detail;
    return [{ ...rest, taskId: item.task?.taskId ?? TASK_ID, serviceItemId: item.itemId }];
  };
  const pretour = [
    ...row(hotelItem, pretourHotel({ state: 'done', confirmedWith: 'Synthetic Front Desk', ...PRETOUR_DONE })),
    ...row(transferItem, pretourDriver({ state: 'done', ...DRIVER_SAVED, ...PRETOUR_DONE })),
  ];
  return (
    <StaffShell viewer={sales} currentPath="/app/deals">
      <PageHeader eyebrow="Deal SYN-DEL-001" title="Synthetic Udaipur family trip" />
      <DealServicesCard services={services} intakeHref="/preview/bookform-owner--travellers" linkLabel="Open the booking" pretour={pretour} />
    </StaffShell>
  );
}

const states: Record<string, () => ReactNode> = {
  'procurement-empty': () => workPage(purchase, empty),
  'procurement-in-progress': () => workPage(purchase, inProgress),
  'procurement-ready': () => workPage(purchase, ready),
  'procurement-over-budget': () => workPage(purchase, { ...ready, issues: ['over_budget'], costVersions: overCosts }),
  'procurement-over-budget-approved': () =>
    workPage(purchase, {
      ...ready,
      ...bookingSentAndApproved(3),
      costVersions: [{ ...overCosts[0]!, overBudgetApprovedAt: '2026-10-03T06:20:00Z', overBudgetApprovedByName: 'Synthetic Manager Delhi' }, ...costs],
    }),
  'procurement-manager-view': () => workPage(manager, managerView),
  'procurement-released': () =>
    workPage(purchase, {
      ...ready,
      canWork: false,
      canRelease: false,
      assigneeUserId: null,
      supplierChoices: [],
      task: { ...task, status: 'not_started', assigneeName: null, assignedToYou: false, canClaim: true },
    }),
  'procurement-confirm-not-ready': () => workPage(purchase, inProgress, err('not_ready')),
  'procurement-confirm-version-changed': () => workPage(purchase, ready, err('version_changed')),
  'procurement-gate-off': () => workPage(purchase, { ...ready, gateIssue: 'procurement_disabled', issues: ['procurement_disabled'] }),
  'procurement-supplier-confirmed': () => workPage(purchase, confirmed),
  'procurement-colleague-view': () =>
    workPage(purchase, { ...inProgress, canWork: false, canRelease: false, assigneeUserId: COLLEAGUE_USER, supplierChoices: [], task: { ...task, assignedToYou: false, assigneeName: 'Synthetic Purchase Colleague' } }),
  'procurement-sales-view': () => (
    <StaffShell viewer={sales} currentPath="/app/purchase">
      <PurchaseTaskPage task={{ ...confirmed.task, assignedToYou: false }} />
    </StaffShell>
  ),
  'suppliers-list': () => (
    <StaffShell viewer={purchase} currentPath="/app/purchase/suppliers">
      <SupplierListPage suppliers={supplierList} entities={ENTITIES} />
    </StaffShell>
  ),
  'suppliers-empty': () => (
    <StaffShell viewer={purchase} currentPath="/app/purchase/suppliers">
      <SupplierListPage suppliers={[]} entities={ENTITIES} />
    </StaffShell>
  ),
  'supplier-detail': () => (
    <StaffShell viewer={purchase} currentPath="/app/purchase/suppliers">
      <SupplierDetailPage supplier={supplierDetail} />
    </StaffShell>
  ),
  'supplier-detail-manager': () => (
    <StaffShell viewer={manager} currentPath="/app/purchase/suppliers">
      <SupplierDetailPage
        supplier={{
          ...supplierDetail,
          canEdit: false,
          canVerify: true,
          beneficiaries: [{ ...supplierDetail.beneficiaries[0]!, canApprove: true }, supplierDetail.beneficiaries[1]!],
        }}
      />
    </StaffShell>
  ),
  'supplier-detail-verified': () => (
    <StaffShell viewer={purchase} currentPath="/app/purchase/suppliers">
      <SupplierDetailPage
        supplier={{
          ...supplierDetail,
          verificationStatus: 'verified',
          verifiedAt: '2026-10-03T07:00:00Z',
          verifiedByName: 'Synthetic Manager Delhi',
          beneficiaries: [
            { ...supplierDetail.beneficiaries[0]!, status: 'approved', approvedAt: '2026-10-03T07:05:00Z', approvedByName: 'Synthetic Manager Delhi' },
            supplierDetail.beneficiaries[1]!,
          ],
        }}
      />
    </StaffShell>
  ),
  // AUDIT-017 browser check: typed fields survive a refused submit (not a design state).
  'procurement-form-keeps-values': () => <KeepValuesProbe />,
  // Issues batch 2 (PU2; contract 9.3). Typed states (complete total, extra bed error, WhatsApp copied) come from
  // tests/e2e/pu2-screens.e2e.ts typing into these.
  'pu2-rate-per-night': () => workPage(purchase, pu2Rate),
  'pu2-rate-per-night-no-extras': () => workPage(purchase, { ...pu2Rate, stayCounts: { rooms: 2, nights: 3, extraBeds: 0, childrenWithoutBed: 0 } }),
  'pu2-rate-no-stay-counts': () => workPage(purchase, { ...pu2Rate, stayCounts: null }),
  'pu2-rate-transfer': () => workPage(purchase, pu2Transfer),
  'pu2-rate-picker-hotels': () => workPage(purchase, pu2Rate, null, PU2_HOTEL_SEARCH),
  'pu2-rate-no-supplier-hotel-search': () => workPage(purchase, { ...pu2Rate, supplierChoices: [], hotelSuppliers: [] }, null, PU2_HOTEL_SEARCH),
  'pu2-rate-tile-split': () => workPage(purchase, pu2Final),
  'pu2-email-off': () => workPage(purchase, { ...pu2Final, emailSendingEnabled: false }),
  'pu2-email-on': () => workPage(purchase, { ...pu2Final, emailSendingEnabled: true }),
  'pu2-pretour-hotel-upcoming': () => pretourPage(confirmed, pretourHotel({ state: 'upcoming', canDo: false })),
  'pu2-pretour-hotel-due': () => pretourPage(confirmed, pretourHotel({ state: 'due' })),
  'pu2-pretour-hotel-done': () => pretourPage(confirmed, pretourHotel({ state: 'done', canDo: false, confirmedWith: 'Synthetic Front Desk', note: 'Early check-in agreed (synthetic).', ...PRETOUR_DONE })),
  'pu2-pretour-hotel-missed': () => pretourPage(confirmed, pretourHotel({ state: 'missed', canDo: false })),
  'pu2-pretour-hotel-read-only': () =>
    pretourPage({ ...confirmed, task: { ...confirmed.task, assignedToYou: false, assigneeName: 'Synthetic Purchase Colleague' } }, pretourHotel({ state: 'due', canDo: false }), false),
  'pu2-pretour-manager-acts': () =>
    pretourPage({ ...confirmed, task: { ...confirmed.task, assignedToYou: false, assigneeName: 'Synthetic Purchase Left' } }, pretourHotel({ state: 'due' }), false),
  'pu2-pretour-transfer-empty': () => pretourPage(pu2ConfirmedTransfer, pretourDriver({ state: 'due' })),
  'pu2-pretour-transfer-saved': () => pretourPage(pu2ConfirmedTransfer, pretourDriver({ state: 'done', ...DRIVER_SAVED, ...PRETOUR_DONE })),
  'pu2-pretour-transfer-other-date': () =>
    pretourPage(pu2ConfirmedTransfer, pretourDriver({ state: 'due', savedForOtherDate: true, ...DRIVER_SAVED, rowVersion: 1, doneAt: '2026-11-01T05:30:00Z', doneByName: 'Synthetic Purchase Jodhpur' })),
  'pu2-deal-services-pretour': () => pu2DealServices(),
  'supplier-detail-created': () => (
    <StaffShell viewer={purchase} currentPath="/app/purchase/suppliers">
      <SupplierDetailPage supplier={{ ...supplierDetail, beneficiaries: [] }} justCreated />
    </StaffShell>
  ),
};

export const PROCUREMENT_PREVIEW_STATES = Object.keys(states);

export function renderProcurementState(state: string): ReactNode | null {
  return states[state]?.() ?? null;
}
