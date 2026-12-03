import { describe, expect, it } from 'vitest';
import { mapPaymentsMadeError } from '@/modules/payments-made/commands';
import { PAYMENTS_MADE_ERROR_STATES, PAYMENTS_MADE_ERROR_TEXT, PM_FIELD } from '@/modules/payments-made/contracts';
import { hasProof, indiaToday, isPaidOnValid, parseRecordForm, parseVoidForm, paymentsMadeBadge } from '@/modules/payments-made/forms';

/**
 * Declutter DC3 (DB-P): the pure parsing of the "Record a payment made" and
 * "Cancel this entry" forms, the proof rule (owner answer 9: a proof file or a
 * reference of 4 to 120 characters), the badge and the refusal mapping. The
 * database checks everything again (tests/db/dc-payments-made.test.ts).
 */

const TASK = '11111111-1111-4111-8111-111111111111';
const REQUEST = '22222222-2222-4222-8222-222222222222';
const SUPPLIER = '33333333-3333-4333-8333-333333333333';
const PROOF = '44444444-4444-4444-8444-444444444444';
const BATCH = '55555555-5555-4555-8555-555555555555';
const TODAY = '2026-12-03';

function form(over: Record<string, string | undefined> = {}): FormData {
  const values: Record<string, string | undefined> = {
    [PM_FIELD.taskId]: TASK,
    [PM_FIELD.requestId]: REQUEST,
    [PM_FIELD.payeeName]: 'Synthetic Lodge',
    [PM_FIELD.amountRupees]: '25,000.50',
    [PM_FIELD.paidOn]: TODAY,
    [PM_FIELD.paymentMode]: 'bank_transfer',
    [PM_FIELD.reference]: 'SYN-UTR-1',
    ...over,
  };
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) if (v !== undefined) fd.set(k, v);
  return fd;
}

describe('parseRecordForm', () => {
  it('a typed payee with a reference: rupees to paise, no supplier, no proof file', () => {
    expect(parseRecordForm(form(), TODAY)).toEqual({
      ok: true,
      value: { taskId: TASK, requestId: REQUEST, fields: { payeeName: 'Synthetic Lodge', amountPaise: '2500050', paidOn: TODAY,
        paymentMode: 'bank_transfer', reference: 'SYN-UTR-1' } },
    });
  });

  it('a listed supplier with a proof file and a flight batch, no reference', () => {
    const parsed = parseRecordForm(form({ payeeName: undefined, supplierId: SUPPLIER, reference: '', proofEvidenceId: PROOF,
      flightBatchId: BATCH, paymentMode: 'card' }), TODAY);
    expect(parsed).toEqual({ ok: true, value: { taskId: TASK, requestId: REQUEST, fields: { supplierId: SUPPLIER, amountPaise: '2500050',
      paidOn: TODAY, paymentMode: 'card', proofEvidenceId: PROOF, flightBatchId: BATCH } } });
  });

  it('proof is required: no file and no reference, or a reference under 4 characters', () => {
    for (const reference of ['', '   ', 'abc']) {
      expect(parseRecordForm(form({ reference }), TODAY)).toEqual({ ok: false, code: 'proof_required', fields: [PM_FIELD.reference, PM_FIELD.file] });
    }
    expect(parseRecordForm(form({ reference: 'abcd' }), TODAY).ok).toBe(true);
    expect(PAYMENTS_MADE_ERROR_TEXT.proof_required).toBe('Add a proof file or a payment reference.');
  });

  it('refuses bad amounts, dates, modes, payees and ids', () => {
    for (const amountRupees of ['', '0', '0.00', '-5', '1.001', '₹100', '1e3', '10,0']) {
      expect(parseRecordForm(form({ amountRupees }), TODAY), amountRupees).toMatchObject({ ok: false, code: 'amount_invalid' });
    }
    expect(parseRecordForm(form({ amountRupees: '9999999999999.99' }), TODAY).ok).toBe(true);
    expect(parseRecordForm(form({ amountRupees: '10000000000000' }), TODAY)).toMatchObject({ ok: false, code: 'amount_invalid' });
    for (const paidOn of ['', '2026-12-04', '2026-02-30', '1999-12-31', '03-12-2026']) {
      expect(parseRecordForm(form({ paidOn }), TODAY), paidOn).toMatchObject({ ok: false, code: 'date_invalid' });
    }
    expect(parseRecordForm(form({ paymentMode: 'neft' }), TODAY)).toMatchObject({ ok: false, code: 'invalid_input', fields: [PM_FIELD.paymentMode] });
    expect(parseRecordForm(form({ supplierId: SUPPLIER }), TODAY)).toMatchObject({ ok: false, fields: [PM_FIELD.payeeName] });
    expect(parseRecordForm(form({ payeeName: '' }), TODAY)).toMatchObject({ ok: false, fields: [PM_FIELD.payeeName] });
    expect(parseRecordForm(form({ payeeName: undefined, supplierId: 'not-a-uuid' }), TODAY)).toMatchObject({ ok: false, fields: [PM_FIELD.payeeName] });
    expect(parseRecordForm(form({ reference: 'x'.repeat(121) }), TODAY)).toMatchObject({ ok: false, fields: [PM_FIELD.reference] });
    expect(parseRecordForm(form({ proofEvidenceId: 'nope' }), TODAY)).toMatchObject({ ok: false, fields: [PM_FIELD.proofEvidenceId] });
    expect(parseRecordForm(form({ flightBatchId: 'nope' }), TODAY)).toMatchObject({ ok: false, fields: [PM_FIELD.flightBatchId] });
    expect(parseRecordForm(form({ taskId: 'nope' }), TODAY)).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(parseRecordForm(form({ requestId: undefined }), TODAY)).toMatchObject({ ok: false, code: 'invalid_input' });
  });

  it('never reads the actor, company, Deal or department from the form', () => {
    const parsed = parseRecordForm(form({ actorId: SUPPLIER, legalEntityId: SUPPLIER, dealId: SUPPLIER, department: 'flight' } as never), TODAY);
    expect(parsed.ok && Object.keys(parsed.value.fields).sort()).toEqual(['amountPaise', 'paidOn', 'payeeName', 'paymentMode', 'reference']);
  });
});

describe('helpers', () => {
  it('indiaToday follows the India date; paid-on dates from 2000 to today only', () => {
    expect(indiaToday(new Date('2026-12-03T18:29:59Z'))).toBe('2026-12-03');
    expect(indiaToday(new Date('2026-12-03T18:30:00Z'))).toBe('2026-12-04');
    expect(isPaidOnValid('2000-01-01', TODAY)).toBe(true);
    expect(isPaidOnValid(TODAY, TODAY)).toBe(true);
    expect(isPaidOnValid('2026-12-04', TODAY)).toBe(false);
  });

  it('hasProof: a file, or a reference of 4 to 120 characters', () => {
    expect(hasProof(PROOF, null)).toBe(true);
    expect(hasProof(null, ' abcd ')).toBe(true);
    expect(hasProof(null, 'abc')).toBe(false);
    expect(hasProof(null, 'x'.repeat(121))).toBe(false);
    expect(hasProof(undefined, undefined)).toBe(false);
  });

  it('badge: nothing paid, part paid, paid in full (at or above the agreed cost)', () => {
    expect(paymentsMadeBadge('10000000', '0')).toBe('nothing_paid');
    expect(paymentsMadeBadge('10000000', '2500000')).toBe('part_paid');
    expect(paymentsMadeBadge('10000000', '10000000')).toBe('paid_in_full');
    expect(paymentsMadeBadge('10000000', '11000000')).toBe('paid_in_full');
    expect(paymentsMadeBadge(null, '2500000')).toBe('part_paid');
  });
});

describe('parseVoidForm', () => {
  const fd = (over: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ paymentId: PROOF, rowVersion: '1', reason: 'Recorded on the wrong task', requestId: REQUEST, ...over })) {
      f.set(k, v);
    }
    return f;
  };
  it('a reason of 10 to 300 characters and a row version', () => {
    expect(parseVoidForm(fd({}))).toEqual({ ok: true, value: { paymentId: PROOF, rowVersion: 1, reason: 'Recorded on the wrong task', requestId: REQUEST,
      taskId: null } });
    expect(parseVoidForm(fd({ reason: 'too short' }))).toEqual({ ok: false, code: 'invalid_input', fields: [PM_FIELD.reason] });
    expect(parseVoidForm(fd({ reason: 'x'.repeat(301) }))).toMatchObject({ ok: false, fields: [PM_FIELD.reason] });
    expect(parseVoidForm(fd({ rowVersion: '0' }))).toMatchObject({ ok: false, code: 'invalid_input' });
  });
});

describe('mapPaymentsMadeError', () => {
  it('maps the exact token with its SQLSTATE; anything else by state only', () => {
    expect(mapPaymentsMadeError({ code: '22023', message: 'proof_required' })).toBe('proof_required');
    expect(mapPaymentsMadeError({ code: '55000', message: 'feature_off' })).toBe('feature_off');
    expect(mapPaymentsMadeError({ code: '42501', message: 'not_task_holder' })).toBe('not_task_holder');
    expect(mapPaymentsMadeError({ code: 'PT409', message: 'version_changed' })).toBe('version_changed');
    expect(mapPaymentsMadeError({ code: '40001', message: 'duplicate_request' })).toBe('duplicate_request');
    expect(mapPaymentsMadeError({ code: '22023', message: 'feature_off' })).toBe('invalid_input');
    expect(mapPaymentsMadeError({ code: '42501', message: 'permission denied for function x' })).toBe('not_authorized');
    expect(mapPaymentsMadeError({ code: 'PGRST301', message: 'jwt expired' })).toBe('session');
    expect(mapPaymentsMadeError({ code: 'XX000', message: 'boom' })).toBeNull();
    for (const code of Object.keys(PAYMENTS_MADE_ERROR_STATES)) expect(PAYMENTS_MADE_ERROR_TEXT[code as keyof typeof PAYMENTS_MADE_ERROR_TEXT]).toBeTruthy();
  });
});
