import { describe, expect, it } from 'vitest';
import { PA_BULK_MAX, PA_FIELD, paRowField } from '@/modules/payment-approval/contracts';
import {
  bankFormValues,
  isDueDateValid,
  isReferenceValid,
  matchesSearch,
  normaliseAccountNumber,
  normaliseIfsc,
  parseAccountsTab,
  parseAskForm,
  parseBankCheckForm,
  parseBankForm,
  parseBulkPayForm,
  parseCancelForm,
  parseDecideForm,
  parsePayForm,
  parseVoidForm,
} from '@/modules/payment-approval/forms';

/*
 * Payment approval (contract batch 3, sections 6.5 to 6.8 and 7.1): the pure
 * parsing of the ask, cancel, decide, record (one and many), cancel-entry and
 * bank details forms. The actor, branch, Deal, supplier and amount owed are
 * never read from a form; the database checks everything again. Synthetic
 * values only.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TASK = uuid(1);
const PAYMENT = uuid(2);
const REQUEST = uuid(3);
const BILL = uuid(4);
const PROOF = uuid(5);
const SUPPLIER = uuid(6);
const MADE = uuid(7);
const TODAY = '2026-12-16';

function fd(values: Record<string, string | undefined>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) if (v !== undefined) f.set(k, v);
  return f;
}

// ---------------------------------------------------------------------------
// Ask for payment / send again
// ---------------------------------------------------------------------------

const ask = (over: Record<string, string | undefined> = {}) =>
  fd({
    [PA_FIELD.taskId]: TASK,
    [PA_FIELD.requestId]: REQUEST,
    [PA_FIELD.expectedCostVersionNo]: '2',
    [PA_FIELD.part]: 'deposit',
    [PA_FIELD.amountRupees]: '45000.50',
    [PA_FIELD.dueDate]: '2026-12-20',
    [PA_FIELD.note]: '  Hold the rooms  ',
    [PA_FIELD.billEvidenceId]: BILL,
    ...over,
  });

describe('parseAskForm', () => {
  it('an ask: rupees to whole paise, trimmed note, the bill as proformaEvidenceId', () => {
    expect(parseAskForm(ask())).toEqual({
      ok: true,
      value: {
        taskId: TASK,
        paymentId: null,
        requestId: REQUEST,
        fields: { expectedCostVersionNo: 2, part: 'deposit', amountPaise: '4500050', dueDate: '2026-12-20', note: 'Hold the rooms', proformaEvidenceId: BILL },
      },
    });
  });

  it('send again: paymentId instead of taskId; optional fields may be blank', () => {
    const r = parseAskForm(ask({ [PA_FIELD.taskId]: undefined, [PA_FIELD.paymentId]: PAYMENT, [PA_FIELD.dueDate]: '', [PA_FIELD.note]: '', [PA_FIELD.billEvidenceId]: '' }));
    expect(r).toEqual({
      ok: true,
      value: { taskId: null, paymentId: PAYMENT, requestId: REQUEST, fields: { expectedCostVersionNo: 2, part: 'deposit', amountPaise: '4500050', dueDate: null, note: null } },
    });
  });

  it('exactly one of taskId and paymentId, and a request id', () => {
    expect(parseAskForm(ask({ [PA_FIELD.paymentId]: PAYMENT })).ok).toBe(false);
    expect(parseAskForm(ask({ [PA_FIELD.taskId]: undefined })).ok).toBe(false);
    expect(parseAskForm(ask({ [PA_FIELD.requestId]: 'not-a-uuid' })).ok).toBe(false);
  });

  it.each([
    [PA_FIELD.part, 'advance', PA_FIELD.part],
    [PA_FIELD.amountRupees, '0', PA_FIELD.amountRupees],
    [PA_FIELD.amountRupees, '-5', PA_FIELD.amountRupees],
    [PA_FIELD.amountRupees, '12.345', PA_FIELD.amountRupees],
    [PA_FIELD.dueDate, '2026-02-30', PA_FIELD.dueDate],
    [PA_FIELD.note, 'x'.repeat(501), PA_FIELD.note],
    [PA_FIELD.billEvidenceId, 'bill.pdf', PA_FIELD.billEvidenceId],
  ])('%s = %j is refused on that field', (name, value, field) => {
    expect(parseAskForm(ask({ [name]: value }))).toEqual({ ok: false, code: 'invalid_input', fields: [field] });
  });

  it('due dates: real calendar dates, future allowed', () => {
    expect(isDueDateValid('2027-03-31')).toBe(true);
    expect(isDueDateValid('2026-13-01')).toBe(false);
    expect(isDueDateValid('18-12-2026')).toBe(false);
  });
});

describe('parseCancelForm and parseDecideForm', () => {
  it('cancel: payment, version and request id; the task only for the page', () => {
    expect(parseCancelForm(fd({ [PA_FIELD.paymentId]: PAYMENT, [PA_FIELD.rowVersion]: '4', [PA_FIELD.requestId]: REQUEST, [PA_FIELD.taskId]: TASK }))).toEqual({
      ok: true,
      value: { paymentId: PAYMENT, rowVersion: 4, requestId: REQUEST, taskId: TASK },
    });
    expect(parseCancelForm(fd({ [PA_FIELD.paymentId]: PAYMENT, [PA_FIELD.rowVersion]: '0', [PA_FIELD.requestId]: REQUEST })).ok).toBe(false);
  });

  const decide = (decision: string, reason?: string) =>
    parseDecideForm(fd({ [PA_FIELD.paymentId]: PAYMENT, [PA_FIELD.rowVersion]: '3', [PA_FIELD.requestId]: REQUEST, [PA_FIELD.decision]: decision, [PA_FIELD.reason]: reason }));

  it('approve needs no reason (any typed reason is dropped)', () => {
    expect(decide('approve', 'ignored text here')).toEqual({ ok: true, value: { paymentId: PAYMENT, rowVersion: 3, decision: 'approve', reason: null, requestId: REQUEST } });
  });

  it('return needs a reason of 10 to 500 characters', () => {
    expect(decide('return', 'Too short')).toEqual({ ok: false, code: 'invalid_input', fields: [PA_FIELD.reason] });
    expect(decide('return', 'x'.repeat(501)).ok).toBe(false);
    expect(decide('return', '  Ask for the deposit after the go-ahead.  ')).toEqual({
      ok: true,
      value: { paymentId: PAYMENT, rowVersion: 3, decision: 'return', reason: 'Ask for the deposit after the go-ahead.', requestId: REQUEST },
    });
    expect(decide('maybe').ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Record one payment
// ---------------------------------------------------------------------------

const pay = (over: Record<string, string | undefined> = {}) =>
  fd({
    [PA_FIELD.paymentId]: PAYMENT,
    [PA_FIELD.rowVersion]: '5',
    [PA_FIELD.requestId]: REQUEST,
    [PA_FIELD.paidOn]: TODAY,
    [PA_FIELD.paymentMode]: 'bank_transfer',
    [PA_FIELD.reference]: '  SYNUTR000911  ',
    [PA_FIELD.proofEvidenceId]: PROOF,
    [PA_FIELD.amountPaise]: '4500000',
    ...over,
  });

describe('parsePayForm', () => {
  it('a recorded payment: trimmed reference, the proof and the approved amount shown', () => {
    expect(parsePayForm(pay(), TODAY)).toEqual({
      ok: true,
      value: {
        paymentId: PAYMENT,
        rowVersion: 5,
        requestId: REQUEST,
        fields: { paidOn: TODAY, paymentMode: 'bank_transfer', reference: 'SYNUTR000911', proofEvidenceId: PROOF, amountPaise: '4500000' },
      },
    });
  });

  it('the proof file is optional; the reference is not', () => {
    const r = parsePayForm(pay({ [PA_FIELD.proofEvidenceId]: '' }), TODAY);
    expect(r.ok).toBe(true);
    expect(r.ok && 'proofEvidenceId' in r.value.fields).toBe(false);
    expect(parsePayForm(pay({ [PA_FIELD.reference]: '' }), TODAY)).toEqual({ ok: false, code: 'reference_required', fields: [PA_FIELD.reference] });
    expect(parsePayForm(pay({ [PA_FIELD.reference]: 'abc' }), TODAY)).toEqual({ ok: false, code: 'reference_required', fields: [PA_FIELD.reference] });
    expect(parsePayForm(pay({ [PA_FIELD.reference]: 'x'.repeat(121) }), TODAY).ok).toBe(false);
  });

  it('paid on: today or earlier, a real date', () => {
    expect(parsePayForm(pay({ [PA_FIELD.paidOn]: '2026-12-17' }), TODAY)).toEqual({ ok: false, code: 'date_invalid', fields: [PA_FIELD.paidOn] });
    expect(parsePayForm(pay({ [PA_FIELD.paidOn]: '' }), TODAY)).toEqual({ ok: false, code: 'date_invalid', fields: [PA_FIELD.paidOn] });
    expect(parsePayForm(pay({ [PA_FIELD.paidOn]: '2026-12-01' }), TODAY).ok).toBe(true);
  });

  it('paid by: bank transfer, UPI or cheque only', () => {
    expect(parsePayForm(pay({ [PA_FIELD.paymentMode]: 'upi' }), TODAY).ok).toBe(true);
    expect(parsePayForm(pay({ [PA_FIELD.paymentMode]: 'cheque' }), TODAY).ok).toBe(true);
    expect(parsePayForm(pay({ [PA_FIELD.paymentMode]: 'cash' }), TODAY)).toEqual({ ok: false, code: 'invalid_input', fields: [PA_FIELD.paymentMode] });
  });

  it('ids and versions must be well formed', () => {
    expect(parsePayForm(pay({ [PA_FIELD.paymentId]: 'x' }), TODAY).ok).toBe(false);
    expect(parsePayForm(pay({ [PA_FIELD.rowVersion]: '1.5' }), TODAY).ok).toBe(false);
    expect(parsePayForm(pay({ [PA_FIELD.amountPaise]: '45000.00' }), TODAY)).toEqual({ ok: false, code: 'invalid_input', fields: [PA_FIELD.amountPaise] });
  });

  it('reference rule: 4 to 120 characters, no control characters', () => {
    expect(isReferenceValid('UTR1')).toBe(true);
    expect(isReferenceValid('UT\u0007R1')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Record many payments
// ---------------------------------------------------------------------------

function bulk(n: number, over: (i: number) => Record<string, string | undefined> = () => ({})): FormData {
  const f = new FormData();
  f.set(PA_FIELD.requestId, REQUEST);
  for (let i = 0; i < n; i += 1) {
    const values: Record<string, string | undefined> = {
      paymentId: uuid(100 + i),
      rowVersion: '2',
      amountPaise: '100000',
      paidOn: TODAY,
      paymentMode: 'upi',
      reference: `SYNUPI00${i}`,
      proofEvidenceId: '',
      ...over(i),
    };
    for (const [k, v] of Object.entries(values)) if (v !== undefined) f.set(`row[${i}].${k}`, v);
  }
  return f;
}

describe('parseBulkPayForm', () => {
  it('rows in order, each with its expected version', () => {
    const r = parseBulkPayForm(bulk(2), TODAY);
    expect(r).toEqual({
      ok: true,
      value: {
        requestId: REQUEST,
        rows: [
          { paymentId: uuid(100), expectedRowVersion: 2, paidOn: TODAY, paymentMode: 'upi', reference: 'SYNUPI000', amountPaise: '100000' },
          { paymentId: uuid(101), expectedRowVersion: 2, paidOn: TODAY, paymentMode: 'upi', reference: 'SYNUPI001', amountPaise: '100000' },
        ],
      },
    });
  });

  it('a refused row names the row (from 1) and the plain field key', () => {
    expect(parseBulkPayForm(bulk(3, (i) => (i === 1 ? { reference: '' } : {})), TODAY)).toEqual({ ok: false, code: 'reference_required', fields: ['reference'], row: 2 });
    expect(parseBulkPayForm(bulk(2, (i) => (i === 0 ? { paidOn: '2027-01-01' } : {})), TODAY)).toEqual({ ok: false, code: 'date_invalid', fields: ['paidOn'], row: 1 });
  });

  it('the same request twice is refused on the second row', () => {
    expect(parseBulkPayForm(bulk(2, () => ({ paymentId: uuid(100) })), TODAY)).toEqual({ ok: false, code: 'invalid_input', fields: [], row: 2 });
  });

  it(`at most ${PA_BULK_MAX} rows: 50 pass, 51 are too many`, () => {
    expect(parseBulkPayForm(bulk(50), TODAY).ok).toBe(true);
    expect(parseBulkPayForm(bulk(51), TODAY)).toEqual({ ok: false, code: 'too_many_rows', fields: [] });
  });

  it('no row, a gap in the row numbers, or no request id is refused', () => {
    expect(parseBulkPayForm(bulk(0), TODAY).ok).toBe(false);
    const gap = bulk(1);
    gap.set(paRowField(2, 'paymentId'), uuid(150));
    expect(parseBulkPayForm(gap, TODAY).ok).toBe(false);
    const noRequest = bulk(1);
    noRequest.delete(PA_FIELD.requestId);
    expect(parseBulkPayForm(noRequest, TODAY).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Cancel a recorded payment
// ---------------------------------------------------------------------------

describe('parseVoidForm', () => {
  const v = (reason: string) => parseVoidForm(fd({ [PA_FIELD.paymentMadeId]: MADE, [PA_FIELD.rowVersion]: '1', [PA_FIELD.requestId]: REQUEST, [PA_FIELD.reason]: reason }));
  it('reason 10 to 300 characters', () => {
    expect(v('Recorded twice by mistake.')).toEqual({ ok: true, value: { paymentMadeId: MADE, rowVersion: 1, reason: 'Recorded twice by mistake.', requestId: REQUEST } });
    expect(v('Too short')).toEqual({ ok: false, code: 'invalid_input', fields: [PA_FIELD.reason] });
    expect(v('x'.repeat(301)).ok).toBe(false);
    expect(v('x'.repeat(300)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Bank details
// ---------------------------------------------------------------------------

const bank = (over: Record<string, string | undefined> = {}) =>
  fd({
    [PA_FIELD.supplierId]: SUPPLIER,
    [PA_FIELD.requestId]: REQUEST,
    [PA_FIELD.accountHolder]: ' Synthetic Lake Hotels Pvt Ltd ',
    [PA_FIELD.bankName]: 'Synthetic Bank',
    [PA_FIELD.ifsc]: 'synb0001234',
    [PA_FIELD.accountNumber]: '0001 2345 6789',
    [PA_FIELD.accountNumberAgain]: '000123456789',
    ...over,
  });

describe('parseBankForm', () => {
  it('IFSC upper-cased, account number without spaces, leading zeros kept', () => {
    expect(parseBankForm(bank())).toEqual({
      ok: true,
      value: {
        supplierId: SUPPLIER,
        requestId: REQUEST,
        fields: { accountHolder: 'Synthetic Lake Hotels Pvt Ltd', bankName: 'Synthetic Bank', ifsc: 'SYNB0001234', accountNumber: '000123456789' },
      },
    });
  });

  it('every problem is listed in screen order', () => {
    expect(parseBankForm(bank({ [PA_FIELD.accountHolder]: '', [PA_FIELD.ifsc]: 'HDFC1234567', [PA_FIELD.accountNumber]: '12345' }))).toEqual({
      ok: false,
      code: 'invalid_input',
      fields: [PA_FIELD.accountHolder, PA_FIELD.ifsc, PA_FIELD.accountNumber],
    });
  });

  it('the two account numbers must match', () => {
    expect(parseBankForm(bank({ [PA_FIELD.accountNumberAgain]: '000123456780' }))).toEqual({ ok: false, code: 'invalid_input', fields: [PA_FIELD.accountNumberAgain] });
  });

  it('6 to 18 digits; IFSC four letters, 0, six letters or digits', () => {
    expect(normaliseAccountNumber('123456')).toBe('123456');
    expect(normaliseAccountNumber('123456789012345678')).toBe('123456789012345678');
    expect(normaliseAccountNumber('1234567890123456789')).toBeNull();
    expect(normaliseAccountNumber('12345A')).toBeNull();
    expect(normaliseIfsc(' hdfc0001234 ')).toBe('HDFC0001234');
    expect(normaliseIfsc('HDFC1001234')).toBeNull();
  });

  it('typed values come back after a refusal, never the account numbers', () => {
    const back = bankFormValues(bank());
    expect(Object.keys(back).sort()).toEqual([PA_FIELD.accountHolder, PA_FIELD.bankName, PA_FIELD.ifsc].sort());
    expect(JSON.stringify(back)).not.toContain('123456789');
  });

  it('check: supplier and the revision shown', () => {
    expect(parseBankCheckForm(fd({ [PA_FIELD.supplierId]: SUPPLIER, [PA_FIELD.revisionNo]: '3' }))).toEqual({ ok: true, value: { supplierId: SUPPLIER, revisionNo: 3 } });
    expect(parseBankCheckForm(fd({ [PA_FIELD.supplierId]: SUPPLIER })).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Accounts page tab and search
// ---------------------------------------------------------------------------

describe('Accounts tab and search', () => {
  it('?tab=: paid, or To pay for everything else (the legacy values too)', () => {
    expect(parseAccountsTab('paid')).toBe('paid');
    expect(parseAccountsTab(['paid', 'to_pay'])).toBe('paid');
    for (const legacy of ['to_approve', 'to_record', 'to_verify', 'all', undefined, 'x']) expect(parseAccountsTab(legacy)).toBe('to_pay');
  });

  it('search: partial, case-insensitive, on Deal reference, request ID and supplier name', () => {
    const row = { dealReference: 'SYN-JOD-041', refNo: 'SP-2026-900011', supplierName: 'Synthetic Lake Hotels' };
    expect(matchesSearch(row, '')).toBe(true);
    expect(matchesSearch(row, 'jod-04')).toBe(true);
    expect(matchesSearch(row, '900011')).toBe(true);
    expect(matchesSearch(row, 'lake')).toBe(true);
    expect(matchesSearch(row, 'desert')).toBe(false);
  });
});
