import type { ReactNode } from 'react';
import { PageHeader } from '@/components/ui/page-header';
import type { KeptApprovalsCounts } from '@/modules/approvals/contracts';
import {
  PA_ASK_ERROR_TEXT,
  PA_BANK_TEXT,
  PA_ERROR_TEXT,
  PA_MANAGER_TEXT,
  PA_TASK_TEXT,
  type ManagerSupplierPaymentRow,
  type PaBankCard,
  type PaTaskRequest,
  type PaTaskRequests,
} from '@/modules/payment-approval/contracts';
import type { PaymentMadeRow, PaymentsMadeForTask } from '@/modules/payments-made/contracts';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { PaymentsMadeCard, type PaymentsMadeActions } from '@/views/department/payments-made';
import { ManagerApprovalsPage, type ManagerApprovalActions } from '@/views/purchase/manager-approvals';
import type { PaymentRequestActions } from '@/views/purchase/payment-request-form';
import { PaymentRequestsCard } from '@/views/purchase/payment-requests';
import { BankCard, type BankCardActions } from '@/views/suppliers/bank-card';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';

/*
 * Payment approval preview states (pa- desk screens; contract batch 3,
 * sections 8.1, 8.2 and 8.4). LOCAL DESIGN-REVIEW GALLERY ONLY: the Purchase
 * "Payment requests" card in each state, the "Payments made" card while
 * approval is On, the Manager's "Supplier payments" group, and the supplier
 * "Bank details" card for Purchase and Accounts. The Flight item 24 layout
 * shows in the existing flight-ws- states. Synthetic props (example names,
 * made-up amounts, SYN- Deal references, SP-2026-9xxxxx request numbers, no
 * real supplier, bank or customer data) and stand-in actions only; nothing
 * is read or saved.
 */

const id = (n: number, prefix = 'a') => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TASK = id(1, 'c');
const SUPPLIER = id(2, 'c');
const DEAL = id(3, 'c');

const viewer = (role: string, name: string): ShellViewer => ({
  displayName: name,
  primaryRole: role,
  primaryBranch: 'Jodhpur',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeePurchaseTasks: true,
});
const purchaseViewer = viewer('Purchase', 'Synthetic Purchase Jodhpur');
const managerViewer = viewer('Manager', 'Synthetic Manager Jodhpur');
const accountsViewer = viewer('Accounts', 'Synthetic Accounts Jodhpur');

/** The page around a card: the shell and, for a card shown on its own, the page title (one h1). */
function shell(v: ShellViewer, path: string, body: ReactNode, header?: { eyebrow: string; title: string }) {
  return (
    <StaffShell viewer={v} currentPath={path}>
      {header ? <PageHeader eyebrow={header.eyebrow} title={header.title} /> : null}
      <div className="flex flex-col gap-5">{body}</div>
    </StaffShell>
  );
}

const TASK_HEADER = { eyebrow: 'SYN-UDR-301 · Hotel', title: 'Example Lake Palace, Udaipur' };
const SUPPLIER_HEADER = { eyebrow: 'Supplier', title: 'Example Lake Palace (example)' };

// ---------------------------------------------------------------------------
// Stand-in actions (answer with the contract wording; nothing is saved)
// ---------------------------------------------------------------------------

type Result = { ok: true; data: unknown; message: string } | { ok: false; code: string; message: string; field?: string };

async function paPreviewUpload(): Promise<Result> {
  'use server';
  return { ok: true, data: { evidenceId: 'b0000000-0000-4000-8000-0000000000aa' }, message: 'File uploaded.' };
}
async function paPreviewAsk(): Promise<Result> {
  'use server';
  return { ok: true, data: null, message: PA_TASK_TEXT.done };
}
async function paPreviewAskRefused(): Promise<Result> {
  'use server';
  return { ok: false, code: 'over_agreed_cost', message: PA_ASK_ERROR_TEXT.over_agreed_cost ?? PA_ERROR_TEXT.over_agreed_cost, field: 'amountRupees' };
}
async function paPreviewCancel(): Promise<Result> {
  'use server';
  return { ok: true, data: null, message: PA_TASK_TEXT.cancelled };
}
async function paPreviewDecide(_prev: unknown, formData: FormData): Promise<Result> {
  'use server';
  return { ok: true, data: null, message: formData.get('decision') === 'return' ? PA_MANAGER_TEXT.returned : PA_MANAGER_TEXT.approved };
}
async function paPreviewBankSave(): Promise<Result> {
  'use server';
  return { ok: true, data: null, message: PA_BANK_TEXT.saved };
}
async function paPreviewBankCheck(): Promise<Result> {
  'use server';
  return { ok: true, data: null, message: PA_BANK_TEXT.checked };
}
async function paPreviewNoop(): Promise<Result> {
  'use server';
  return { ok: true, data: null, message: 'Synthetic preview: nothing was saved.' };
}

const act = (a: unknown) => a as DecisionAction;
const requestActions: PaymentRequestActions = { upload: act(paPreviewUpload), ask: act(paPreviewAsk), resubmit: act(paPreviewAsk), cancel: act(paPreviewCancel) };
const refusedActions: PaymentRequestActions = { ...requestActions, ask: act(paPreviewAskRefused) };
const pmActions: PaymentsMadeActions = { upload: act(paPreviewUpload), record: act(paPreviewNoop), void: act(paPreviewNoop) };
const bankActions: BankCardActions = { add: act(paPreviewBankSave), check: act(paPreviewBankCheck) };

// ---------------------------------------------------------------------------
// Purchase: Payment requests
// ---------------------------------------------------------------------------

const request = (n: number, over: Partial<PaTaskRequest> = {}): PaTaskRequest => ({
  id: id(100 + n),
  refNo: `SP-2026-9000${String(n).padStart(2, '0')}`,
  rowVersion: 1,
  part: 'deposit',
  amountPaise: '2500000',
  dueDate: '2026-12-18',
  note: null,
  status: 'pending',
  waitingOn: 'manager',
  bankToCheck: false,
  returnReason: null,
  billEvidenceId: null,
  requestedByName: 'Synthetic Purchase Jodhpur',
  requestedAt: '2026-12-14T06:30:00Z',
  decidedByName: null,
  decidedAt: null,
  paidOn: null,
  resubmittedAs: null,
  cancelledByName: null,
  cancelledAt: null,
  canCancel: false,
  canResubmit: false,
  ...over,
});

const task = (over: Partial<PaTaskRequests> = {}): PaTaskRequests => ({
  approvalOn: true,
  show: true,
  canAsk: true,
  cannotAskReason: null,
  costVersionNo: 2,
  agreedPaise: '8400000',
  supplierId: SUPPLIER,
  supplierName: 'Example Lake Palace (example)',
  committedPaise: '0',
  leftToAskPaise: '8400000',
  confirmed: false,
  requests: [],
  ...over,
});

const pending = request(1, { canCancel: true, note: 'Deposit to hold two rooms (synthetic).' });
const approved = request(2, { status: 'approved', waitingOn: 'accounts', decidedByName: 'Synthetic Manager Jodhpur', decidedAt: '2026-12-14T09:00:00Z' });
const approvedBank = request(3, { status: 'approved', waitingOn: 'accounts', bankToCheck: true, decidedByName: 'Synthetic Manager Jodhpur', decidedAt: '2026-12-14T09:00:00Z' });
const paid = request(4, { status: 'paid', waitingOn: null, decidedByName: 'Synthetic Manager Jodhpur', decidedAt: '2026-12-12T09:00:00Z', paidOn: '2026-12-13' });
const returned = request(5, {
  part: 'balance',
  amountPaise: '5900000',
  status: 'returned',
  waitingOn: 'you',
  returnReason: 'The supplier has not confirmed yet. Ask for the balance after the confirmation (synthetic).',
  decidedByName: 'Synthetic Manager Jodhpur',
  decidedAt: '2026-12-14T10:00:00Z',
  canResubmit: true,
});
const returnedResent = request(6, { ...returned, id: id(106), refNo: 'SP-2026-900006', canResubmit: false, resubmittedAs: 'SP-2026-900007' });
const cancelled = request(8, { status: 'cancelled', waitingOn: null, cancelledByName: 'Synthetic Purchase Jodhpur', cancelledAt: '2026-12-11T05:00:00Z' });

function taskCard(data: PaTaskRequests | 'error', actions = requestActions, preview?: { ask?: boolean; cancel?: string }) {
  return shell(
    purchaseViewer,
    '/app/purchase',
    <PaymentRequestsCard taskId={TASK} data={data} serviceTitle="Hotel · Example Lake Palace, Udaipur" dealReference="SYN-UDR-301" actions={actions} preview={preview} />,
    TASK_HEADER,
  );
}

// ---------------------------------------------------------------------------
// Payments made while approval is On
// ---------------------------------------------------------------------------

const pmRow = (over: Partial<PaymentMadeRow> = {}): PaymentMadeRow => ({
  id: id(201),
  rowVersion: 1,
  taskId: TASK,
  amountPaise: '2500000',
  paymentMode: 'bank_transfer',
  paidOn: '2026-12-13',
  payee: 'Example Lake Palace (example)',
  supplierId: SUPPLIER,
  reference: 'SYNUTR9004',
  proofEvidenceId: null,
  flightBatchId: null,
  recordedBy: 'Synthetic Accounts Jodhpur',
  recordedAt: '2026-12-13T08:00:00Z',
  voided: false,
  voidReason: null,
  canVoid: false,
  paymentRequestId: paid.id,
  requestRefNo: paid.refNo,
  ...over,
});
const PM_ON: PaymentsMadeForTask = { agreedPaise: '8400000', paidPaise: '2500000', remainingPaise: '5900000', canRecord: false, switchOn: true, taskClosed: false, payments: [pmRow()], approvalOn: true };

// ---------------------------------------------------------------------------
// Manager: Supplier payments
// ---------------------------------------------------------------------------

const spRow = (n: number, over: Partial<ManagerSupplierPaymentRow> = {}): ManagerSupplierPaymentRow => ({
  id: id(300 + n),
  refNo: `SP-2026-9001${String(n).padStart(2, '0')}`,
  rowVersion: 1,
  dealId: DEAL,
  dealReference: 'SYN-UDR-301',
  taskId: TASK,
  serviceTitle: 'Hotel · Example Lake Palace, Udaipur',
  serviceType: 'hotel',
  supplierName: 'Example Lake Palace (example)',
  part: 'deposit',
  amountPaise: '2500000',
  agreedCostPaise: '8400000',
  alreadyPaidPaise: '0',
  dueDate: '2026-12-18',
  note: null,
  billEvidenceId: null,
  customerMoneyCovers: true,
  requestedByName: 'Synthetic Purchase Jodhpur',
  requestedAt: '2026-12-14T06:30:00Z',
  canDecide: true,
  cannotDecideReason: null,
  ...over,
});

const SP_ROWS: ManagerSupplierPaymentRow[] = [
  spRow(1, { note: 'Deposit to hold two rooms (synthetic).', billEvidenceId: id(401, 'b') }),
  spRow(2, {
    dealReference: 'SYN-JOD-302',
    serviceTitle: 'Transfer · Example Cabs, Jodhpur airport',
    serviceType: 'transfer',
    supplierName: 'Example Cabs (example)',
    part: 'full',
    amountPaise: '450000',
    agreedCostPaise: '450000',
    customerMoneyCovers: false,
    dueDate: null,
  }),
  spRow(3, { refNo: 'SP-2026-900103', requestedByName: 'Synthetic Manager Jodhpur', canDecide: false, cannotDecideReason: 'own_request', part: 'balance', amountPaise: '5900000', alreadyPaidPaise: '2500000' }),
];

const NO_COUNTS: KeptApprovalsCounts = { costs: 0, fares: 0, cancellations: 0, changes: 0, supplierPayments: 0, total: 0 };
const managerActions: ManagerApprovalActions = {
  approveCost: act(paPreviewDecide),
  decideFares: act(paPreviewDecide),
  decideCancellation: act(paPreviewDecide),
  decideChange: act(paPreviewDecide),
  decideSupplierPayment: act(paPreviewDecide),
};

function manager(rows: ManagerSupplierPaymentRow[], on = true) {
  const waiting = rows.filter((r) => r.canDecide).length;
  return shell(
    managerViewer,
    '/app/approvals',
    <ManagerApprovalsPage
      counts={{ ...NO_COUNTS, supplierPayments: waiting, total: waiting }}
      costs={[]}
      fares={[]}
      cancellations={[]}
      changes={[]}
      supplierPayments={rows}
      supplierPaymentsOn={on}
      actions={managerActions}
    />,
  );
}

// ---------------------------------------------------------------------------
// Supplier: Bank details
// ---------------------------------------------------------------------------

const bank = (over: Partial<PaBankCard> = {}): PaBankCard => ({
  open: true,
  state: 'to_check',
  revisionNo: 2,
  accountHolder: 'Example Lake Palace Hospitality (example)',
  bankName: 'Example Bank',
  ifsc: 'EXMP0001234',
  accountLast4: '4321',
  accountNumber: null,
  addedByName: 'Synthetic Purchase Jodhpur',
  addedAt: '2026-12-14T05:00:00Z',
  checkedByName: null,
  checkedAt: null,
  waitingPayments: null,
  can: { add: true, check: false },
  ...over,
});
const NO_BANK: PaBankCard = bank({ state: 'none', revisionNo: null, accountHolder: null, bankName: null, ifsc: null, accountLast4: null, addedByName: null, addedAt: null });
const CHECKED: PaBankCard = bank({ state: 'checked', checkedByName: 'Synthetic Accounts Udaipur', checkedAt: '2026-12-14T08:00:00Z' });

function bankCard(v: ShellViewer, card: PaBankCard, preview?: { drawer?: boolean; check?: boolean }) {
  return shell(
    v,
    '/app/purchase/suppliers',
    <BankCard supplierId={SUPPLIER} supplierName="Example Lake Palace (example)" card={card} actions={bankActions} preview={preview} />,
    SUPPLIER_HEADER,
  );
}

const STATES: Record<string, () => ReactNode> = {
  // 8.1 Purchase task, Work tab
  'pa-task-empty': () => taskCard(task()),
  'pa-task-ask': () => taskCard(task(), requestActions, { ask: true }),
  'pa-task-ask-refused': () => taskCard(task(), refusedActions, { ask: true }),
  'pa-task-pending': () => taskCard(task({ committedPaise: '2500000', leftToAskPaise: '5900000', requests: [pending] })),
  'pa-task-cancel': () => taskCard(task({ committedPaise: '2500000', leftToAskPaise: '5900000', requests: [pending] }), requestActions, { cancel: pending.id }),
  'pa-task-approved': () => taskCard(task({ committedPaise: '5000000', leftToAskPaise: '3400000', requests: [approvedBank, approved] })),
  'pa-task-paid': () =>
    shell(
      purchaseViewer,
      '/app/purchase',
      <>
        <PaymentRequestsCard taskId={TASK} data={task({ committedPaise: '2500000', leftToAskPaise: '5900000', confirmed: true, requests: [paid] })} serviceTitle="Hotel · Example Lake Palace, Udaipur" dealReference="SYN-UDR-301" actions={requestActions} />
        <PaymentsMadeCard taskId={TASK} data={PM_ON} context="Hotel · SYN-UDR-301" payees={[]} actions={pmActions} viewerHolds />
      </>,
      TASK_HEADER,
    ),
  'pa-task-returned': () => taskCard(task({ committedPaise: '2500000', leftToAskPaise: '5900000', requests: [returned, returnedResent, paid, cancelled] })),
  'pa-task-no-final-rate': () => taskCard(task({ canAsk: false, cannotAskReason: 'no_final_rate', costVersionNo: null, agreedPaise: null, leftToAskPaise: null })),
  'pa-task-nothing-left': () => taskCard(task({ canAsk: false, cannotAskReason: 'nothing_left', committedPaise: '8400000', leftToAskPaise: '0', requests: [paid] })),
  'pa-task-switched-off': () => taskCard(task({ approvalOn: false, canAsk: false, committedPaise: '5000000', leftToAskPaise: '3400000', requests: [pending, approved] })),
  'pa-task-error': () => taskCard('error'),
  // 8.2 Manager, Approvals
  'pa-manager': () => manager(SP_ROWS),
  'pa-manager-own-only': () => manager([SP_ROWS[2]!]),
  'pa-manager-empty': () => manager([]),
  // 8.4 Supplier page, Bank details
  'pa-bank-none': () => bankCard(purchaseViewer, NO_BANK),
  'pa-bank-add': () => bankCard(purchaseViewer, NO_BANK, { drawer: true }),
  'pa-bank-to-check-purchase': () => bankCard(purchaseViewer, bank()),
  'pa-bank-to-check-accounts': () =>
    bankCard(accountsViewer, bank({ accountNumber: '50100012344321', waitingPayments: 2, can: { add: true, check: true }, typedByYou: false })),
  'pa-bank-check': () =>
    bankCard(accountsViewer, bank({ accountNumber: '50100012344321', waitingPayments: 1, can: { add: true, check: true }, typedByYou: false }), { check: true }),
  'pa-bank-typed-by-you': () => bankCard(accountsViewer, bank({ accountNumber: '50100012344321', waitingPayments: 1, can: { add: true, check: false }, typedByYou: true })),
  'pa-bank-checked': () => bankCard(purchaseViewer, CHECKED),
};

export const PA_DESK_STATES = Object.keys(STATES);

export function renderPaDeskState(state: string): ReactNode | null {
  return STATES[state]?.() ?? null;
}
