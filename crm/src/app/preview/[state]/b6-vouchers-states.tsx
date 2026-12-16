import type { ReactNode } from 'react';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { PageHeader } from '@/components/ui/page-header';
import { VOUCHER_READY_TEXT, type DealHotelVoucherRow, type DealHotelVouchers } from '@/modules/customer-messages/contracts';
import type { ServicePriceRow, ServicePricesCard } from '@/modules/fulfilment/service-prices';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import type { DeskResult } from '@/views/accounts-desk/desk-kit';
import { DealHotelVouchersCard } from '@/views/customer-messages/deal-vouchers';
import { CustomerVoucherPanel } from '@/views/customer-messages/task-panels';
import type { TaskCustomerMessageStatus, VoucherFile } from '@/views/customer-messages/types';
import { CompletedChip } from '@/views/deal-workspace/completed-chip';
import { ServicePricesTable } from '@/views/deal-workspace/service-prices-table';
import { INBOX } from './acc-fixtures';
import { accNoticeNoop } from './acc-preview-actions';
import * as M from './acc3-messages-preview-actions';
import * as A from './b6-vouchers-preview-actions';

/*
 * Issues batch 6 preview states (contract-batch6-billing.md 10.3 and 10.4,
 * plus the read-only price-per-service table and the "Completed" chip):
 *
 *   b6-vouchers-*     Deal page, Documents tab: the "Hotel vouchers" card
 *                     (each gate code, switch Off, read only, each send
 *                     outcome) and the Purchase "Customer voucher" panel with
 *                     the `sales_sends_voucher` switch On, Off, and the Off
 *                     drain ("Ready, not sent").
 *   b6-sp-table-*     the read-only "Price per service" table under the
 *                     selling total (Accounts review, Deal Money tab).
 *   b6-completed-*    the Deal header "Completed" chip.
 *
 * Synthetic props only (synthetic names, example.test-style data, no amounts
 * on voucher states); rendered by the design-review gallery only (a 404
 * outside local preview mode).
 */

const act = (a: unknown) => a as DecisionAction;
const refused = (code: string, message: string): DeskResult => ({ ok: false, code, message }) as DeskResult;

const salesViewer: ShellViewer = { displayName: 'Synthetic Sales Jodhpur', primaryRole: 'Sales', primaryBranch: 'Jodhpur', canAdministerStaff: false, canManageGrants: false, canSeeOwnDues: true, canSeeLeads: true };
const accountsViewer: ShellViewer = { ...salesViewer, displayName: 'Synthetic Accounts 1', primaryRole: 'Accounts', canUseAccounts: true, canSeeAccountsDesk: true, canSeeLeads: false, canSeeOwnDues: false };
const purchaseViewer: ShellViewer = { ...salesViewer, displayName: 'Synthetic Purchase Jodhpur', primaryRole: 'Purchase', canSeePurchaseTasks: true, canSeeLeads: false, canSeeOwnDues: false };

const NOOP = accNoticeNoop as never;
function shell(viewer: ShellViewer, path: string, body: ReactNode) {
  return (
    <StaffShell viewer={viewer} currentPath={path} notices={{ api: { inbox: NOOP, history: NOOP, mark: NOOP, markAllRead: NOOP, setSound: NOOP }, realtime: null, preview: { inbox: INBOX } }}>
      {body}
    </StaffShell>
  );
}

const DEAL_ID = 'a0006001-0000-4000-8000-000000006001';
const FILE_BASE = '/app/deals/voucher-file/';

/* ---------------------------------------------------------------- vouchers */

const HOTEL_1: DealHotelVoucherRow = {
  taskId: 'a0006101-0000-4000-8000-000000006101',
  itemNo: 1,
  hotelName: 'Sample Hill Resort, Mount Abu',
  checkIn: '2026-12-20',
  checkOut: '2026-12-22',
  taskStatus: 'supplier_confirmed',
  voucher: { evidenceId: 'a0006201-0000-4000-8000-000000006201', fileName: 'synthetic-hill-resort-voucher.pdf', readyAt: '2026-12-18T06:30:00Z', readyByName: 'Synthetic Purchase Jodhpur' },
  message: { email: 'not_sent', whatsapp: 'not_sent' },
  sentAt: null,
};
const HOTEL_2: DealHotelVoucherRow = {
  taskId: 'a0006102-0000-4000-8000-000000006102',
  itemNo: 2,
  hotelName: 'Sample Lake Hotel, Udaipur',
  checkIn: '2026-12-22',
  checkOut: '2026-12-25',
  taskStatus: 'supplier_confirmed',
  voucher: { evidenceId: 'a0006202-0000-4000-8000-000000006202', fileName: 'synthetic-lake-hotel-voucher.pdf', readyAt: '2026-12-18T07:10:00Z', readyByName: 'Synthetic Purchase Jodhpur' },
  message: { email: 'not_sent', whatsapp: 'not_sent' },
  sentAt: null,
};
const HOTEL_3: DealHotelVoucherRow = {
  taskId: 'a0006103-0000-4000-8000-000000006103',
  itemNo: 3,
  hotelName: 'Sample Desert Camp, Jaisalmer',
  checkIn: '2026-12-30',
  checkOut: '2027-01-02',
  taskStatus: 'in_progress',
  voucher: null,
  message: null,
  sentAt: null,
};

const READY: DealHotelVouchers = { switchOn: true, canSend: true, gate: null, hotels: [HOTEL_1, HOTEL_2, HOTEL_3] };
const SENT: DealHotelVouchers = {
  ...READY,
  hotels: [
    { ...HOTEL_1, message: { email: 'sent', whatsapp: 'waiting' }, sentAt: '2026-12-19T05:12:00Z' },
    { ...HOTEL_2, message: { email: 'sent', whatsapp: 'sent' }, sentAt: '2026-12-19T05:12:00Z' },
    HOTEL_3,
  ],
};
const NONE_UPLOADED: DealHotelVouchers = { ...READY, hotels: [{ ...HOTEL_1, voucher: null, message: null, taskStatus: 'in_progress' }] };
/** Review M3: both channels of a ready voucher failed (nothing sendable; "Send again" lives on the Messages tab). */
const FAILED: DealHotelVouchers = {
  ...READY,
  hotels: [{ ...HOTEL_1, message: { email: 'failed', whatsapp: 'failed' }, sentAt: null }, { ...HOTEL_2, message: { email: 'sent', whatsapp: 'sent' }, sentAt: '2026-12-19T05:12:00Z' }, HOTEL_3],
};
/** Review M3: a ready voucher on a hotel task that is no longer supplier confirmed (Purchase reopened it). */
const REOPENED: DealHotelVouchers = { ...READY, hotels: [{ ...HOTEL_1, taskStatus: 'in_progress' }, HOTEL_3] };

const SEND = act(A.hvSendQueued);

function deal(viewer: ShellViewer, body: ReactNode) {
  return shell(
    viewer,
    '/app/deals',
    <div className="flex flex-col gap-5">
      <PageHeader eyebrow="Deal · SYN-JOD-206" title="Synthetic family trip to Rajasthan" />
      <p className="m-0 text-sm text-quiet">Documents tab</p>
      {body}
    </div>,
  );
}

function vouchers(viewer: ShellViewer, data: DealHotelVouchers | 'error', over: Partial<Parameters<typeof DealHotelVouchersCard>[0]> = {}) {
  return deal(viewer, <DealHotelVouchersCard dealId={DEAL_ID} data={data} action={over.action === undefined ? SEND : over.action} fileHrefBase={FILE_BASE} preview={over.preview} />);
}

/* ------------------------------------------------------- Purchase panel */

const TASK_ID = HOTEL_1.taskId;
const PANEL_FILES: VoucherFile[] = [
  { evidenceId: HOTEL_1.voucher!.evidenceId, fileName: HOTEL_1.voucher!.fileName, storedAt: '2026-12-18T06:20:00Z', readyAt: '2026-12-18T06:30:00Z', readyByName: 'Synthetic Purchase Jodhpur' },
  { evidenceId: 'a0006203-0000-4000-8000-000000006203', fileName: 'synthetic-hill-resort-room-2.pdf', storedAt: '2026-12-18T08:00:00Z', readyAt: null, readyByName: null },
];
const STATUS_SENT: TaskCustomerMessageStatus = { taskId: TASK_ID, items: [{ evidenceId: PANEL_FILES[0]!.evidenceId, messageType: 'hotel_voucher', email: { state: 'sent' }, whatsapp: { state: 'waiting' } }] };
const STATUS_NOT_SENT: TaskCustomerMessageStatus = { taskId: TASK_ID, items: [{ evidenceId: PANEL_FILES[0]!.evidenceId, messageType: 'hotel_voucher', email: { state: 'not_sent' }, whatsapp: { state: 'not_sent' } }] };
const PANEL_ACTIONS = { upload: act(M.cmsgUploadOk), markReady: act(A.hvMarkReadyOk) };
/** The Off drain: "Send to customer" answers the 'updated' line. */
const DRAIN_ACTIONS = { upload: act(M.cmsgUploadOk), markReady: act(A.hvReadyAgainOk) };
const ok = (message: string): DeskResult => ({ ok: true, message }) as DeskResult;

function purchase(body: ReactNode) {
  return shell(
    purchaseViewer,
    '/app/purchase',
    <div className="flex flex-col gap-5">
      <PageHeader eyebrow="Purchase task · SYN-JOD-206" title="Sample Hill Resort, Mount Abu" />
      {body}
    </div>,
  );
}

/* ------------------------------------------------- price per service */

const ROWS: ServicePriceRow[] = [
  { itemId: 'a0006301-0000-4000-8000-000000006301', itemNo: 1, serviceType: 'hotel', title: 'Sample Hill Resort · Mount Abu · 2 nights', basis: 'service', quantity: 1, costPaise: '2400000', markupPaise: '600000', sellingPaise: '3000000', lineTotalPaise: '3000000', suggestedCostPaise: null, stored: true, stale: false },
  { itemId: 'a0006302-0000-4000-8000-000000006302', itemNo: 2, serviceType: 'transfer', title: 'Sample cab · Jodhpur to Mount Abu', basis: 'service', quantity: 1, costPaise: '800000', markupPaise: '200000', sellingPaise: '1000000', lineTotalPaise: '1000000', suggestedCostPaise: null, stored: true, stale: false },
  { itemId: 'a0006303-0000-4000-8000-000000006303', itemNo: 3, serviceType: 'activity', title: 'Sample boat ride · Nakki Lake', basis: 'adult', quantity: 2, costPaise: '40000', markupPaise: '10000', sellingPaise: '50000', lineTotalPaise: '100000', suggestedCostPaise: null, stored: true, stale: false },
  { itemId: 'a0006303-0000-4000-8000-000000006303', itemNo: 3, serviceType: 'activity', title: 'Sample boat ride · Nakki Lake', basis: 'child', quantity: 1, costPaise: '20000', markupPaise: '5000', sellingPaise: '25000', lineTotalPaise: '25000', suggestedCostPaise: null, stored: true, stale: false },
];
const PRICES: ServicePricesCard = {
  versionId: 'a0006401-0000-4000-8000-000000006401',
  versionNo: 2,
  rowVersion: 4,
  model: 2,
  editable: false,
  state: 'complete',
  sellingTotalPaise: '4125000',
  rows: ROWS,
  staleRows: [],
  belowCostItemNos: [],
  discounts: [],
  grossTotalPaise: '4125000',
  discountTotalPaise: '0',
};
const PRICES_DISCOUNT: ServicePricesCard = {
  ...PRICES,
  sellingTotalPaise: '3975000',
  discounts: [{ itemId: ROWS[0]!.itemId, itemNo: 1, title: ROWS[0]!.title, amountPaise: '150000', itemGrossPaise: '3000000', tooHigh: false }],
  discountTotalPaise: '150000',
};
const PRICES_NO_COST: ServicePricesCard = {
  ...PRICES,
  sellingTotalPaise: null,
  state: 'missing',
  rows: [{ ...ROWS[0]!, costPaise: null, markupPaise: null }, { ...ROWS[1]!, costPaise: null, markupPaise: null, sellingPaise: null, lineTotalPaise: null }],
};
const PRICES_EMPTY: ServicePricesCard = { ...PRICES, state: 'no_services', sellingTotalPaise: null, rows: [], grossTotalPaise: null };

function prices(viewer: ShellViewer, path: string, data: ServicePricesCard, where: string) {
  return shell(
    viewer,
    path,
    <div className="flex flex-col gap-5">
      <PageHeader eyebrow="Deal · SYN-JOD-206" title="Synthetic family trip to Rajasthan" />
      <Card>
        <section aria-labelledby="b6-sp-heading">
          <CardHeader>
            <div className="min-w-0">
              <CardTitle id="b6-sp-heading">Selling total</CardTitle>
              <CardDescription>{where}</CardDescription>
            </div>
          </CardHeader>
          <CardBody className="flex flex-col gap-4">
            <ServicePricesTable prices={data} id="b6-sp" />
          </CardBody>
        </section>
      </Card>
    </div>,
  );
}

/* ---------------------------------------------------------------- states */

const states: Record<string, () => ReactNode> = {
  /* Deal page, Documents tab: "Hotel vouchers" (contract 10.3) */
  'b6-vouchers-ready': () => vouchers(salesViewer, READY),
  'b6-vouchers-confirm-open': () => vouchers(salesViewer, READY, { preview: { open: true } }),
  'b6-vouchers-confirm-refused': () =>
    vouchers(salesViewer, READY, { action: act(A.hvSendBalanceDue), preview: { open: true, state: refused('not_ready', 'Balance still due. The voucher can be sent when the Deal is fully paid.') } }),
  'b6-vouchers-queued': () => vouchers(salesViewer, SENT, { preview: { done: { data: { outcome: 'queued', queued: 2, skipped: 0, stopped: 0, reason: null }, at: '2026-12-19T05:12:00Z' } } }),
  'b6-vouchers-quiet-hours': () =>
    vouchers(salesViewer, { ...READY, hotels: [{ ...HOTEL_1, message: { email: 'waiting', whatsapp: 'waiting' } }, { ...HOTEL_2, message: { email: 'waiting', whatsapp: 'waiting' } }, HOTEL_3] }, {
      preview: { done: { data: { outcome: 'queued', queued: 2, skipped: 0, stopped: 0, reason: null }, at: '2026-12-19T17:00:00Z' } },
    }),
  'b6-vouchers-message-off': () => vouchers(salesViewer, READY, { action: act(A.hvSendMessageOff), preview: { done: { data: { outcome: 'nothing_queued', queued: 0, skipped: 0, stopped: 0, reason: 'message_off' }, at: '2026-12-19T05:12:00Z' } } }),
  'b6-vouchers-not-deliverable': () => vouchers(salesViewer, READY, { preview: { done: { data: { outcome: 'nothing_queued', queued: 0, skipped: 1, stopped: 1, reason: 'not_deliverable' }, at: '2026-12-19T05:12:00Z' } } }),
  'b6-vouchers-not-queued': () => vouchers(salesViewer, READY, { preview: { done: { data: { outcome: 'nothing_queued', queued: 0, skipped: 0, stopped: 0, reason: 'failed' }, at: '2026-12-19T05:12:00Z' } } }),
  'b6-vouchers-already-sent': () => vouchers(salesViewer, SENT, { preview: { done: { data: { outcome: 'nothing_queued', queued: 0, skipped: 0, stopped: 0, reason: 'already_sent' }, at: '2026-12-19T05:12:00Z' } } }),
  'b6-vouchers-sent': () => vouchers(salesViewer, SENT),
  'b6-vouchers-balance-due': () => vouchers(salesViewer, { ...READY, gate: 'balance_due' }),
  'b6-vouchers-payment-to-check': () => vouchers(salesViewer, { ...READY, gate: 'payment_to_check' }),
  'b6-vouchers-cheque-not-cleared': () => vouchers(salesViewer, { ...READY, gate: 'cheque_not_cleared' }),
  'b6-vouchers-not-approved': () => vouchers(salesViewer, { ...READY, gate: 'not_approved' }),
  'b6-vouchers-cancelled': () => vouchers(salesViewer, { ...READY, gate: 'cancelled' }),
  'b6-vouchers-switch-off': () => vouchers(salesViewer, { ...SENT, switchOn: false }),
  'b6-vouchers-read-only': () => vouchers(accountsViewer, { ...READY, canSend: false }, { action: null }),
  'b6-vouchers-none-uploaded': () => vouchers(salesViewer, NONE_UPLOADED),
  'b6-vouchers-failed': () => vouchers(salesViewer, FAILED),
  'b6-vouchers-reopened': () => vouchers(salesViewer, REOPENED),
  'b6-vouchers-error': () => vouchers(salesViewer, 'error'),

  /* Purchase "Customer voucher" panel (contract 10.4) */
  'b6-vouchers-purchase-on': () => purchase(<CustomerVoucherPanel taskId={TASK_ID} supplierConfirmed canWork files={PANEL_FILES} status={STATUS_NOT_SENT} actions={PANEL_ACTIONS} salesSends />),
  'b6-vouchers-purchase-on-upload-open': () => purchase(<CustomerVoucherPanel taskId={TASK_ID} supplierConfirmed canWork files={PANEL_FILES} status={STATUS_NOT_SENT} actions={PANEL_ACTIONS} salesSends preview={{ uploadOpen: true }} />),
  'b6-vouchers-purchase-off': () => purchase(<CustomerVoucherPanel taskId={TASK_ID} supplierConfirmed canWork files={PANEL_FILES} status={STATUS_SENT} actions={PANEL_ACTIONS} />),
  'b6-vouchers-purchase-on-marked': () =>
    purchase(<CustomerVoucherPanel taskId={TASK_ID} supplierConfirmed canWork files={PANEL_FILES} status={STATUS_NOT_SENT} actions={PANEL_ACTIONS} salesSends preview={{ ready: { evidenceId: PANEL_FILES[1]!.evidenceId, state: ok(VOUCHER_READY_TEXT.created) } }} />),
  'b6-vouchers-purchase-drain': () => purchase(<CustomerVoucherPanel taskId={TASK_ID} supplierConfirmed canWork files={PANEL_FILES} status={STATUS_NOT_SENT} actions={DRAIN_ACTIONS} heldForSales={PANEL_FILES.filter((f) => f.readyAt).map((f) => f.evidenceId)} />),
  'b6-vouchers-purchase-drain-done': () =>
    purchase(
      <CustomerVoucherPanel
        taskId={TASK_ID}
        supplierConfirmed
        canWork
        files={PANEL_FILES}
        status={STATUS_NOT_SENT}
        actions={DRAIN_ACTIONS}
        heldForSales={[PANEL_FILES[0]!.evidenceId]}
        preview={{ ready: { evidenceId: PANEL_FILES[0]!.evidenceId, state: ok(VOUCHER_READY_TEXT.drained) } }}
      />,
    ),

  /* Read-only "Price per service" table */
  'b6-sp-table-accounts': () => prices(accountsViewer, '/app/accounts', PRICES, 'Accounts review of the package.'),
  'b6-sp-table-discount': () => prices(salesViewer, '/app/deals', PRICES_DISCOUNT, 'Deal page, Money tab.'),
  'b6-sp-table-no-cost': () => prices(salesViewer, '/app/deals', PRICES_NO_COST, 'Deal page, Money tab.'),
  'b6-sp-table-empty': () => prices(salesViewer, '/app/deals', PRICES_EMPTY, 'Deal page, Money tab.'),

  /* Deal header "Completed" chip */
  'b6-completed-chip': () =>
    shell(
      salesViewer,
      '/app/deals',
      <div className="flex flex-col gap-5">
        <PageHeader eyebrow="Deal · SYN-JOD-206" title="Synthetic family trip to Rajasthan" status={<CompletedChip completion={{ completed: true, completedAt: '2026-12-26T09:00:00Z', openServices: 0 }} />} />
        <p className="m-0 text-sm text-quiet">Every task of this synthetic Deal is done.</p>
        <CompletedChip completion={{ completed: true, completedAt: '2026-12-26T09:00:00Z', openServices: 0 }} showDate />
      </div>,
    ),
  'b6-completed-open': () =>
    shell(
      salesViewer,
      '/app/deals',
      <div className="flex flex-col gap-5">
        <PageHeader eyebrow="Deal · SYN-JOD-207" title="Synthetic trip still in progress" status={<CompletedChip completion={{ completed: false, completedAt: null, openServices: 2 }} />} />
        <p className="m-0 text-sm text-quiet">Two services are still open, so no chip shows.</p>
      </div>,
    ),
};

export const B6_VOUCHERS_STATES = Object.keys(states);

export function renderB6VouchersState(state: string): ReactNode | null {
  return states[state]?.() ?? null;
}
