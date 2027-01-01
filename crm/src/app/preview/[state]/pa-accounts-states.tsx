import type { ReactNode } from 'react';
import {
  PA_ERROR_TEXT,
  PA_PAID_TEXT,
  PA_PAY_ERROR_TEXT,
  PA_RECORD_TEXT,
  type PaPaid,
  type PaPaidRow,
  type PaToPay,
  type PaToPayRow,
} from '@/modules/payment-approval/contracts';
import { SupplierPaymentsPayPage, type SupplierPaymentsPayActions, type SupplierPaymentsPreview } from '@/views/accounts/supplier-payments-pay';
import type { PaClientAction } from '@/views/accounts/record-payments-dialog';
import { StaffShell } from '@/views/StaffShell';
import { accounts } from './finance-states';

/*
 * Payment approval preview states, Accounts side (pa-accounts-; contract
 * batch 3, section 8.3). LOCAL DESIGN-REVIEW GALLERY ONLY: Accounts ·
 * Supplier payments with To pay (checked, to check and missing bank details),
 * To pay empty, the "Record payment" dialog for one row, the bulk dialog,
 * the bulk dialog with a refused row (nothing saved, the row named at the
 * top), a search with no match, Paid and Paid empty. Synthetic props only
 * (example names, made-up amounts and account numbers, SYN- Deal references,
 * SP-2026-9xxxxx request numbers; no real supplier, bank or customer data)
 * and stand-in actions; nothing is read or saved.
 */

const id = (n: number, prefix = 'e') => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TODAY = '2026-12-16';
const PATH = '/app/accounts/supplier-payments';

// ---------------------------------------------------------------------------
// Stand-in actions (answer with the contract wording; nothing is saved)
// ---------------------------------------------------------------------------

type Result = { ok: true; data: unknown; message: string } | { ok: false; code: string; message: string; field?: string; row?: number };

async function paAccPreviewUpload(): Promise<Result> {
  'use server';
  return { ok: true, data: { evidenceId: 'b0000000-0000-4000-8000-0000000000ab' }, message: 'Proof file uploaded.' };
}
async function paAccPreviewRecord(): Promise<Result> {
  'use server';
  return { ok: true, data: null, message: PA_RECORD_TEXT.doneOne };
}
async function paAccPreviewRecordBulk(_prev: unknown, formData: FormData): Promise<Result> {
  'use server';
  let n = 0;
  while (formData.has(`row[${n}].paymentId`)) n += 1;
  return { ok: true, data: null, message: PA_RECORD_TEXT.doneN(n) };
}
async function paAccPreviewRecordBulkRefused(): Promise<Result> {
  'use server';
  return { ok: false, code: 'reference_required', message: PA_PAY_ERROR_TEXT.reference_required ?? PA_ERROR_TEXT.reference_required, field: 'reference', row: 2 };
}
async function paAccPreviewVoid(): Promise<Result> {
  'use server';
  return { ok: true, data: null, message: PA_PAID_TEXT.voided };
}

const act = (a: unknown) => a as PaClientAction;
const actions: SupplierPaymentsPayActions = {
  record: act(paAccPreviewRecord),
  recordBulk: act(paAccPreviewRecordBulk),
  upload: act(paAccPreviewUpload),
  void: act(paAccPreviewVoid),
};
const refusedActions: SupplierPaymentsPayActions = { ...actions, recordBulk: act(paAccPreviewRecordBulkRefused) };

// ---------------------------------------------------------------------------
// Synthetic rows
// ---------------------------------------------------------------------------

const base = (n: number, over: Partial<PaToPayRow> = {}): PaToPayRow => ({
  id: id(200 + n),
  refNo: `SP-2026-9000${String(10 + n)}`,
  rowVersion: 3,
  dealId: id(300 + n, 'd'),
  dealReference: `SYN-JOD-0${40 + n}`,
  branchName: 'Jodhpur',
  taskId: id(400 + n, 'c'),
  serviceTitle: 'Synthetic Lake Palace, 2 rooms',
  serviceType: 'hotel',
  supplierId: id(500 + n, 'c'),
  supplierName: 'Synthetic Lake Hotels Pvt Ltd',
  part: 'deposit',
  amountPaise: '4500000',
  dueDate: '2026-12-20',
  note: 'Deposit to hold the rooms for the synthetic group.',
  purpose: 'Deposit for Synthetic Lake Palace, 2 rooms',
  requestedByName: 'Synthetic Purchase Jodhpur',
  approvedByName: 'Synthetic Manager Jodhpur',
  approvedAt: '2026-12-15T05:30:00Z',
  billEvidenceId: id(600 + n, 'b'),
  bankState: 'checked',
  bank: { accountHolder: 'Synthetic Lake Hotels Pvt Ltd', bankName: 'Synthetic Bank', ifsc: 'SYNB0001234', accountNumber: '000123456789' },
  blockedReason: null,
  canPay: true,
  ...over,
});

const toPayRows: PaToPayRow[] = [
  base(1),
  base(2, {
    supplierName: 'Synthetic Desert Camps and Safaris of Rajasthan Private Limited',
    serviceTitle: 'Synthetic desert camp, 1 night',
    purpose: 'Full payment for Synthetic desert camp, 1 night',
    part: 'full',
    amountPaise: '1234550',
    dueDate: null,
    note: null,
    bank: { accountHolder: 'Synthetic Desert Camps and Safaris of Rajasthan Private Limited', bankName: 'Synthetic Co-operative Bank', ifsc: 'SYNC0009876', accountNumber: '123456789012345678' },
  }),
  base(3, { supplierName: 'Synthetic Fort Stay', bankState: 'to_check', bank: null, canPay: false, purpose: 'Balance for Synthetic Fort Stay, 1 room', part: 'balance', amountPaise: '980000' }),
  base(4, { supplierName: 'Synthetic City Cabs', serviceTitle: 'Synthetic airport transfer', serviceType: 'transport', bankState: 'none', bank: null, canPay: false, purpose: 'Full payment for Synthetic airport transfer', part: 'full', amountPaise: '250000', billEvidenceId: null }),
];

const toPay: PaToPay = { rows: toPayRows, counts: { toPay: toPayRows.length, bankToCheck: 1 } };
const toPayEmpty: PaToPay = { rows: [], counts: { toPay: 0, bankToCheck: 0 } };

const paidRow = (n: number, over: Partial<PaPaidRow> = {}): PaPaidRow => {
  const row: Partial<PaToPayRow> = { ...base(10 + n) };
  delete row.bank;
  delete row.blockedReason;
  delete row.canPay;
  return {
    ...(row as Omit<PaToPayRow, 'bank' | 'blockedReason' | 'canPay'>),
    paymentMadeId: id(700 + n, 'f'),
    paymentMadeRowVersion: 1,
    paidOn: '2026-12-14',
    paymentMode: 'bank_transfer',
    reference: `SYNUTR00090${n}`,
    proofEvidenceId: id(800 + n, 'b'),
    recordedByName: 'Synthetic Accounts Jodhpur',
    recordedAt: '2026-12-14T09:00:00Z',
    canVoid: true,
    ...over,
  };
};

const paid: PaPaid = {
  rows: [paidRow(1), paidRow(2, { paymentMode: 'upi', reference: 'SYNUPI4455', proofEvidenceId: null, supplierName: 'Synthetic Fort Stay', amountPaise: '980000' })],
};

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

function page(opts: { tab?: 'to_pay' | 'paid'; data?: PaToPay; paidData?: PaPaid; preview?: SupplierPaymentsPreview; acts?: SupplierPaymentsPayActions }) {
  const data = opts.data ?? toPay;
  return (
    <StaffShell viewer={accounts} currentPath={PATH}>
      <SupplierPaymentsPayPage
        tab={opts.tab ?? 'to_pay'}
        toPay={data}
        paid={opts.paidData ?? null}
        toPayCount={data.counts.toPay}
        today={TODAY}
        actions={opts.acts ?? actions}
        preview={opts.preview}
      />
    </StaffShell>
  );
}

const STATES: Record<string, () => ReactNode> = {
  'pa-accounts-to-pay': () => page({}),
  'pa-accounts-to-pay-ticked': () => page({ preview: { selected: [toPayRows[0]!.id, toPayRows[1]!.id] } }),
  'pa-accounts-to-pay-empty': () => page({ data: toPayEmpty }),
  'pa-accounts-to-pay-no-match': () => page({ preview: { search: 'SYN-DEL-999' } }),
  'pa-accounts-to-pay-recorded': () => page({ preview: { done: PA_RECORD_TEXT.doneN(2) } }),
  'pa-accounts-record-one': () => page({ preview: { dialogIds: [toPayRows[0]!.id] } }),
  'pa-accounts-record-bulk': () =>
    page({
      preview: { selected: [toPayRows[0]!.id, toPayRows[1]!.id], dialogIds: [toPayRows[0]!.id, toPayRows[1]!.id] },
      acts: refusedActions,
    }),
  'pa-accounts-record-bulk-error': () =>
    page({
      preview: {
        selected: [toPayRows[0]!.id, toPayRows[1]!.id],
        dialogIds: [toPayRows[0]!.id, toPayRows[1]!.id],
        dialogValues: [
          { paidOn: '2026-12-15', paymentMode: 'bank_transfer', reference: 'SYNUTR000911' },
          { paidOn: '2026-12-15', paymentMode: 'bank_transfer', reference: '' },
        ],
        dialogProblem: { rowIndex: 1, field: 'reference', message: PA_RECORD_TEXT.referenceMissing },
      },
      acts: refusedActions,
    }),
  'pa-accounts-paid': () => page({ tab: 'paid', paidData: paid }),
  'pa-accounts-paid-empty': () => page({ tab: 'paid', paidData: { rows: [] } }),
};

export const PA_ACCOUNTS_STATES = Object.keys(STATES);

export function renderPaAccountsState(state: string): ReactNode | null {
  return STATES[state]?.() ?? null;
}
