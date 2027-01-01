import { describe, expect, it } from 'vitest';
import { PaDtoError, toBankCard, toBankState, toCounts, toExportRows, toPaid, toRequestStatus, toTaskRequests, toToPay } from '@/modules/payment-approval/dto';

/*
 * Payment approval (contract batch 3, section 7.1): the allowlist mappers of
 * the reads. Named keys only (a key the database adds never reaches a
 * screen), a missing required key fails closed, and an unknown status or
 * bank state maps to a safe value that offers no action. Synthetic values only.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const rowBase = (over: Record<string, unknown> = {}) => ({
  id: uuid(1),
  refNo: 'SP-2026-900011',
  rowVersion: 2,
  dealId: uuid(2),
  dealReference: 'SYN-JOD-041',
  branchName: 'Jodhpur',
  taskId: uuid(3),
  serviceTitle: 'Synthetic Lake Palace',
  serviceType: 'hotel',
  supplierId: uuid(4),
  supplierName: 'Synthetic Lake Hotels',
  part: 'deposit',
  amountPaise: '4500000',
  dueDate: '2026-12-20',
  note: null,
  purpose: 'Deposit for Synthetic Lake Palace',
  requestedByName: 'Synthetic Purchase',
  approvedByName: 'Synthetic Manager',
  approvedAt: '2026-12-15T05:30:00Z',
  billEvidenceId: null,
  bankState: 'checked',
  ...over,
});

const bank = { accountHolder: 'Synthetic Lake Hotels', bankName: 'Synthetic Bank', accountNumber: '000123456789', ifsc: 'SYNB0001234' };

describe('toToPay', () => {
  it('copies only the named keys; unknown keys are dropped', () => {
    const out = toToPay({
      rows: [{ ...rowBase(), bank: { ...bank, branchAddress: 'x', upiId: 'y' }, canPay: true, customerSellingPaise: '9900000', internalMargin: 12 }],
      counts: { toPay: 1, bankToCheck: 0, secret: 5 },
      extra: true,
    });
    expect(Object.keys(out).sort()).toEqual(['counts', 'rows']);
    expect(Object.keys(out.counts).sort()).toEqual(['bankToCheck', 'toPay']);
    const row = out.rows[0]!;
    expect(row).not.toHaveProperty('customerSellingPaise');
    expect(row).not.toHaveProperty('internalMargin');
    expect(row.bank).toEqual(bank);
    expect(row.canPay).toBe(true);
    expect(row.amountPaise).toBe('4500000');
  });

  it('bank values travel only with checked details; such a row is never payable otherwise', () => {
    const toCheck = toToPay({ rows: [{ ...rowBase({ bankState: 'to_check' }), bank, canPay: true }], counts: { toPay: 1, bankToCheck: 1 } }).rows[0]!;
    expect(toCheck.bank).toBeNull();
    expect(toCheck.canPay).toBe(false);
    const missing = toToPay({ rows: [{ ...rowBase(), bank: null, canPay: true }], counts: { toPay: 1, bankToCheck: 0 } }).rows[0]!;
    expect(missing.canPay).toBe(false);
  });

  it('a blocked row (cancelled trip, changed agreed cost) is never payable and carries no bank values', () => {
    const blocked = toToPay({ rows: [{ ...rowBase(), bank, blockedReason: 'trip_cancelled', canPay: true }], counts: { toPay: 1, bankToCheck: 0 } }).rows[0]!;
    expect(blocked.blockedReason).toBe('trip_cancelled');
    expect(blocked.bank).toBeNull();
    expect(blocked.canPay).toBe(false);
    const open = toToPay({ rows: [{ ...rowBase(), bank, blockedReason: 'something_new', canPay: true }], counts: { toPay: 1, bankToCheck: 0 } }).rows[0]!;
    expect(open.blockedReason).toBeNull();
    expect(open.canPay).toBe(true);
  });

  it('an unknown bank state is "none": not payable, no bank values', () => {
    expect(toBankState('verified_by_bank')).toBe('none');
    const row = toToPay({ rows: [{ ...rowBase({ bankState: 'verified_by_bank' }), bank, canPay: true }], counts: { toPay: 1, bankToCheck: 0 } }).rows[0]!;
    expect(row.bankState).toBe('none');
    expect(row.bank).toBeNull();
    expect(row.canPay).toBe(false);
  });

  it('canPay is false when absent (fails closed)', () => {
    expect(toToPay({ rows: [{ ...rowBase(), bank }], counts: { toPay: 1, bankToCheck: 0 } }).rows[0]!.canPay).toBe(false);
  });

  it('a missing or wrongly typed required key throws', () => {
    expect(() => toToPay({ rows: [{ ...rowBase({ id: 'x' }), bank, canPay: true }], counts: { toPay: 1, bankToCheck: 0 } })).toThrow(PaDtoError);
    expect(() => toToPay({ rows: [{ ...rowBase({ amountPaise: '12.5' }), bank, canPay: true }], counts: { toPay: 1, bankToCheck: 0 } })).toThrow(PaDtoError);
    expect(() => toToPay({ rows: [{ ...rowBase({ part: 'advance' }), bank, canPay: true }], counts: { toPay: 1, bankToCheck: 0 } })).toThrow(PaDtoError);
    expect(() => toToPay({ rows: [] })).toThrow(PaDtoError);
    expect(() => toToPay(null)).toThrow(PaDtoError);
  });
});

describe('toPaid', () => {
  const paidRow = (over: Record<string, unknown> = {}) => ({
    ...rowBase(),
    paymentMadeId: uuid(9),
    paymentMadeRowVersion: 1,
    paidOn: '2026-12-14',
    paymentMode: 'upi',
    reference: 'SYNUPI4455',
    proofEvidenceId: null,
    recordedByName: 'Synthetic Accounts',
    recordedAt: '2026-12-14T09:00:00Z',
    canVoid: true,
    ...over,
  });

  it('accepts { rows } or a bare array; drops unknown keys', () => {
    const a = toPaid({ rows: [paidRow({ voidReason: 'hidden' })] });
    const b = toPaid([paidRow()]);
    expect(a.rows[0]).not.toHaveProperty('voidReason');
    expect(b.rows).toHaveLength(1);
    expect(a.rows[0]!.paymentMode).toBe('upi');
  });

  it('an unknown payment mode or a missing paid-on date fails closed', () => {
    expect(() => toPaid({ rows: [paidRow({ paymentMode: 'cash' })] })).toThrow(PaDtoError);
    expect(() => toPaid({ rows: [paidRow({ paidOn: null })] })).toThrow(PaDtoError);
  });

  it('canVoid is false when absent', () => {
    const { canVoid: _ignored, ...noFlag } = paidRow();
    void _ignored;
    expect(toPaid({ rows: [noFlag] }).rows[0]!.canVoid).toBe(false);
  });
});

describe('toExportRows', () => {
  it('the ten CSV values only, with the count held back', () => {
    const out = toExportRows({
      exportedAt: '2026-12-16T04:00:00Z',
      heldBack: 2,
      rows: [{ refNo: 'SP-2026-900011', dealReference: 'SYN-JOD-041', supplierName: 'S', accountHolder: 'H', bankName: 'B', accountNumber: '000123456789', ifsc: 'SYNB0001234', amountPaise: '123450', dueDate: null, purpose: 'P', customerName: 'hidden' }],
    });
    expect(out.heldBack).toBe(2);
    expect(Object.keys(out.rows[0]!).sort()).toEqual(['accountHolder', 'accountNumber', 'amountPaise', 'bankName', 'dealReference', 'dueDate', 'ifsc', 'purpose', 'refNo', 'supplierName']);
    expect(out.rows[0]!.accountNumber).toBe('000123456789');
  });
});

describe('toTaskRequests', () => {
  const req = (over: Record<string, unknown> = {}) => ({
    id: uuid(20),
    refNo: 'SP-2026-900020',
    rowVersion: 1,
    part: 'deposit',
    amountPaise: '100000',
    dueDate: null,
    note: null,
    status: 'pending',
    waitingOn: 'manager',
    bankToCheck: true,
    returnReason: null,
    billEvidenceId: null,
    requestedByName: 'Synthetic Purchase',
    requestedAt: '2026-12-14T06:30:00Z',
    decidedByName: null,
    decidedAt: null,
    paidOn: null,
    resubmittedAs: null,
    canCancel: true,
    canResubmit: true,
    ...over,
  });
  const read = (requests: unknown[], over: Record<string, unknown> = {}) =>
    toTaskRequests({ approvalOn: true, canAsk: true, committedPaise: '0', requests, ...over });

  it('actions only where the status allows them', () => {
    const pending = read([req()]).requests[0]!;
    expect(pending.canCancel).toBe(true);
    expect(pending.canResubmit).toBe(false);
    expect(pending.bankToCheck).toBe(false);
    const returned = read([req({ status: 'returned' })]).requests[0]!;
    expect(returned.canCancel).toBe(false);
    expect(returned.canResubmit).toBe(true);
    expect(read([req({ status: 'approved' })]).requests[0]!.bankToCheck).toBe(true);
  });

  it('an unknown status maps to cancelled with every action off', () => {
    expect(toRequestStatus('on_hold')).toEqual({ status: 'cancelled', known: false });
    const r = read([req({ status: 'on_hold' })]).requests[0]!;
    expect(r.status).toBe('cancelled');
    expect(r.canCancel).toBe(false);
    expect(r.canResubmit).toBe(false);
    expect(r.waitingOn).toBeNull();
  });

  it('asking needs the switch On; the card shows while requests remain (drain)', () => {
    const off = read([req()], { approvalOn: false });
    expect(off.canAsk).toBe(false);
    expect(off.show).toBe(true);
    expect(read([], { approvalOn: false }).show).toBe(false);
  });
});

describe('toCounts and toBankCard', () => {
  it('counts: open when the switch is On; a key not for the caller stays null', () => {
    expect(toCounts({ approvalOn: true, accountsToPay: 3 })).toMatchObject({ approvalOn: true, open: true, accountsToPay: 3, managerToApprove: null });
    expect(toCounts({ approvalOn: false, open: true }).open).toBe(true);
    expect(toCounts({ approvalOn: false }).open).toBe(false);
  });

  it('bank card: null passes through; last 4 must be four digits; flags fail closed', () => {
    expect(toBankCard(null)).toBeNull();
    const card = toBankCard({ open: true, state: 'checked', revisionNo: 2, accountLast4: '6789', can: { add: true }, pin: '1234' })!;
    expect(card.accountLast4).toBe('6789');
    expect(card.can).toEqual({ add: true, check: false });
    expect(card).not.toHaveProperty('pin');
    expect(toBankCard({ open: true, state: 'checked', accountLast4: '12345' })!.accountLast4).toBeNull();
    expect(toBankCard({ open: true, state: 'odd' })!.state).toBe('none');
  });
});
