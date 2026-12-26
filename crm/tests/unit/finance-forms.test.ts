import { describe, expect, it } from 'vitest';
import {
  checkedReceiptFieldRefusal,
  checkedReceiptProofKind,
  FINANCE_FIELD as F,
  formatPaise,
  normaliseMobile,
  paiseToRupees,
  parseBillingForm,
  parseChequeNote,
  parseDepositForm,
  parseIstDateTime,
  parsePolicyForm,
  parseReceiptForm,
  parseReconciliationForm,
  rupeesToPaise,
  afterFailedProofUpload,
  verifyRefusalText,
  cashGoesThroughCheckedStep,
  plainRecordRefusalText,
} from '@/modules/finance/forms';
import { cashReferenceDefault, FINANCE_ERROR_TEXT, isDefinitiveAnswer, receiptProofSummary } from '@/modules/finance/contracts';
import { AccountsDealDetailSchema } from '@/modules/finance/dto';
import { evidenceKindLabel, receiptBlockText } from '@/views/finance-common';

/** Phase 5A form parsing (contract sections 3, 7, 9.1, 12, 6). Pure; no database. */

const UUID = '11111111-2222-4333-8444-555555555555';
const UUID2 = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const TODAY = '2026-10-06';

function form(entries: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
}

describe('rupees to paise (exact BigInt)', () => {
  it.each([
    ['1', '100'],
    ['0.5', '50'],
    ['0.05', '5'],
    ['1,23,456.78', '12345678'],
    [' 49,999 ', '4999900'],
    ['10000000', '1000000000'],
    ['9999999999999999.99', '999999999999999999'],
  ])('%s -> %s', (input, expected) => {
    expect(rupeesToPaise(input)).toBe(expected);
  });
  // One money rule (D4): a rupee sign, spaces inside and odd commas are refused.
  it.each(['1.234', '-1', '1e3', 'abc', '1.', '.5', '12345678901234567', '₹ 49,999', '49 999', '1,2,3'])('rejects %s', (input) => {
    expect(rupeesToPaise(input)).toBeUndefined();
  });
  it('treats empty as null and round-trips', () => {
    expect(rupeesToPaise('  ')).toBeNull();
    expect(paiseToRupees('12345678')).toBe('123456.78');
    expect(paiseToRupees('-5')).toBe('-0.05');
    expect(formatPaise('12345678')).toBe('₹1,23,456.78');
    expect(formatPaise('100000000000')).toBe('₹1,00,00,00,000.00');
    expect(formatPaise('5')).toBe('₹0.05');
  });
});

describe('mobile normalisation', () => {
  it.each([
    ['+91 98765 43210', '9876543210'],
    ['09876543210', '9876543210'],
    ['9876543210', '9876543210'],
  ])('%s', (input, expected) => expect(normaliseMobile(input)).toBe(expected));
  it('rejects non-Indian mobiles and treats empty as null', () => {
    expect(normaliseMobile('5876543210')).toBeUndefined();
    expect(normaliseMobile('98765')).toBeUndefined();
    expect(normaliseMobile('')).toBeNull();
  });
});

const BANK = {
  [F.dealId]: UUID,
  [F.requestId]: UUID2,
  [F.mode]: 'bank_transfer',
  [F.destinationVersionId]: UUID,
  [F.amountRupees]: '25,000',
  [F.receivedOn]: TODAY,
  [F.branchId]: UUID,
  [F.payerName]: 'Synthetic Payer',
  [F.payerPan]: 'abcde1234f',
  [F.reference]: 'UTR-123456',
};

describe('receipt form', () => {
  it('parses a bank transfer and upper-cases the PAN', () => {
    const parsed = parseReceiptForm(form(BANK), TODAY);
    expect(parsed).toEqual({
      ok: true,
      value: {
        dealId: UUID,
        requestId: UUID2,
        fields: {
          mode: 'bank_transfer', amountPaise: '2500000', receivedOn: TODAY, branchId: UUID, collectorUserId: null,
          payerName: 'Synthetic Payer', payerPan: 'ABCDE1234F', payerMobile: null, reference: 'UTR-123456',
          micrCode: null, chequeNumber: null, chequeDate: null, accountPayee: null, bookingVersionId: null,
          correctsReceiptId: null, note: null, destinationVersionId: UUID,
        },
      },
    });
  });

  it('one money rule (D4): a typed rupee sign is refused on the amount, with the field named', () => {
    for (const typed of ['₹25,000', '2,5,000', '25000.001']) {
      const parsed = parseReceiptForm(form({ ...BANK, [F.amountRupees]: typed }), TODAY);
      expect(parsed, typed).toEqual({ ok: false, fieldErrors: { [F.amountRupees]: 'Enter the amount in rupees, with at most two decimals.' } });
    }
  });

  it('requires an approved company account for bank transfer and UPI, never for cash or cheque', () => {
    const missing = parseReceiptForm(form({ ...BANK, [F.destinationVersionId]: '' }), TODAY);
    expect(!missing.ok && missing.fieldErrors[F.destinationVersionId]).toMatch(/approved company account/);
    const cash = parseReceiptForm(form({ ...BANK, [F.mode]: 'cash', [F.collectorUserId]: UUID }), TODAY);
    expect(cash.ok && cash.value.fields.destinationVersionId).toBeNull();
  });

  it('reports field errors mirroring the SQL rules', () => {
    const parsed = parseReceiptForm(
      form({ ...BANK, [F.amountRupees]: '0', [F.receivedOn]: '2026-08-01', [F.payerPan]: '', [F.reference]: 'ab' }),
      TODAY,
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(Object.keys(parsed.fieldErrors).sort()).toEqual([F.amountRupees, F.payerPan, F.receivedOn, F.reference].sort());
    }
  });

  it('cash recorded and checked in one step (cashProof): a proof file or a reference, at least one', () => {
    const cash = { ...BANK, [F.mode]: 'cash', [F.collectorUserId]: UUID, [F.reference]: '' };
    const none = parseReceiptForm(form(cash), TODAY, { cashProof: true });
    expect(!none.ok && none.fieldErrors[F.file]).toBe('Add a proof file or a payment reference.');
    const bad = parseReceiptForm(form({ ...cash, [F.reference]: 'ab' }), TODAY, { cashProof: true });
    expect(!bad.ok && bad.fieldErrors[F.reference]).toBe('Enter the payment reference: 6 to 40 letters, digits, / or -.');
    // The database needs at least one letter or digit (d8e1ad64).
    const noLetter = parseReceiptForm(form({ ...cash, [F.reference]: '------' }), TODAY, { cashProof: true });
    expect(!noLetter.ok && noLetter.fieldErrors[F.reference]).toBe('Enter the payment reference: 6 to 40 letters, digits, / or -.');
    const withRef = parseReceiptForm(form({ ...cash, [F.reference]: 'CASH-0042' }), TODAY, { cashProof: true });
    expect(withRef.ok && withRef.value.fields.reference).toBe('CASH-0042');
    const fd = form(cash);
    fd.append(F.file, new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'cash.pdf');
    const withFile = parseReceiptForm(fd, TODAY, { cashProof: true });
    expect(withFile.ok && withFile.value.fields.reference).toBeNull();
    expect(checkedReceiptProofKind('cash', fd)).toBe('bank_proof');
    expect(checkedReceiptProofKind('cash', form(cash))).toBeNull();
    expect(checkedReceiptProofKind('cheque', form(cash))).toBe('cheque_image');
    // Without cashProof (switch Off) cash is unchanged: no proof needed, no reference sent.
    const off = parseReceiptForm(form({ ...cash, [F.reference]: 'CASH-0042' }), TODAY);
    expect(off.ok && off.value.fields.reference).toBeNull();
  });

  it('one-step refusals with a hint go on their field', () => {
    expect(checkedReceiptFieldRefusal('evidence_required', 'proof', 'cash')).toEqual({ code: 'evidence_required', field: F.file, text: 'Add a proof file or a payment reference.' });
    expect(checkedReceiptFieldRefusal('evidence_required', 'proof', 'upi')).toEqual({ code: 'evidence_required', field: F.file, text: 'Upload the required proof first.' });
    expect(checkedReceiptFieldRefusal('invalid_input', 'reference', 'cash')).toEqual({ code: 'invalid_input', field: F.reference, text: 'Enter the payment reference: 6 to 40 letters, digits, / or -.' });
    expect(checkedReceiptFieldRefusal('evidence_required', null, 'cash')).toBeNull();
    expect(checkedReceiptFieldRefusal('invalid_input', null, 'cash')).toBeNull();
  });

  it('a failed proof upload never leaves a cash receipt without proof', () => {
    // Cash with a valid reference: checked by the one-step command, the reference is the proof.
    expect(afterFailedProofUpload({ mode: 'cash', reference: 'CASH-0042' })).toBe('reference_only');
    // Cash without a reference: nothing is recorded.
    expect(afterFailedProofUpload({ mode: 'cash', reference: null })).toBe('refuse');
    // Bank transfer, UPI and cheque: recorded alone, Verify later (unchanged).
    for (const mode of ['bank_transfer', 'upi', 'cheque'] as const) expect(afterFailedProofUpload({ mode, reference: mode === 'cheque' ? null : 'UTR123456' })).toBe('record_alone');
  });

  it('Verify on a cash receipt without proof has its own words; other refusals keep the standard text', () => {
    expect(verifyRefusalText('evidence_required', 'proof')).toBe('This cash receipt has no proof, so it cannot be checked. Reject it as “Details entered wrongly”, then use “Record a correction” with proof.');
    expect(verifyRefusalText('evidence_required', null)).toBeNull();
    expect(verifyRefusalText('deal_conflict', null)).toBeNull();
    expect(verifyRefusalText(null, 'proof')).toBeNull();
  });

  it('review 3: with the switch On, cash (a correction too) goes through the one-step checked command', () => {
    const cash = form({ [F.mode]: 'cash', [F.correctsReceiptId]: UUID });
    expect(cashGoesThroughCheckedStep(true, cash)).toBe(true);
    expect(cashGoesThroughCheckedStep(true, form({ [F.mode]: 'cash' }))).toBe(true);
    expect(cashGoesThroughCheckedStep(false, cash)).toBe(false);
    for (const mode of ['bank_transfer', 'upi', 'cheque']) expect(cashGoesThroughCheckedStep(true, form({ [F.mode]: mode }))).toBe(false);
    // A cash correction keeps its link to the corrected receipt in the one-step fields.
    const parsed = parseReceiptForm(form({ ...BANK, [F.mode]: 'cash', [F.collectorUserId]: UUID, [F.reference]: 'CASH-0042', [F.correctsReceiptId]: UUID2 }), TODAY, { accountPayeeRequired: false, cashProof: true });
    expect(parsed.ok && parsed.value.fields.correctsReceiptId).toBe(UUID2);
  });

  it('review 3: a plain record step refusing cash for its proof tells the person to reload', () => {
    expect(plainRecordRefusalText('evidence_required', 'proof', 'cash')).toBe('Cash now needs a proof file or a payment reference. Reload the page to add one.');
    expect(plainRecordRefusalText('evidence_required', 'proof', 'upi')).toBeNull();
    expect(plainRecordRefusalText('evidence_required', null, 'cash')).toBeNull();
    expect(plainRecordRefusalText('wrong_state', null, 'cash')).toBeNull();
  });

  it('review 3: a bank or UPI reference is never carried into the cash "Payment reference" box', () => {
    // Nothing restored: only a cash claim prefills it.
    expect(cashReferenceDefault({ mode: '', reference: '' }, { mode: 'bank_transfer', reference: 'UTR123456' })).toBe('');
    expect(cashReferenceDefault({ mode: '', reference: '' }, { mode: 'upi', reference: 'UPI123456' })).toBe('');
    expect(cashReferenceDefault({ mode: '', reference: '' }, { mode: 'cash', reference: 'CASH-0042' })).toBe('CASH-0042');
    expect(cashReferenceDefault({ mode: '', reference: '' }, { mode: 'cash', reference: null })).toBe('');
    expect(cashReferenceDefault({ mode: '', reference: '' }, null)).toBe('');
    // After a refused attempt: kept only when that attempt was cash, whatever the claim said.
    expect(cashReferenceDefault({ mode: 'bank_transfer', reference: 'UTR123456' }, null)).toBe('');
    expect(cashReferenceDefault({ mode: 'upi', reference: 'UPI123456' }, { mode: 'cash', reference: 'CASH-0042' })).toBe('');
    expect(cashReferenceDefault({ mode: 'cash', reference: 'CASH-0099' }, { mode: 'bank_transfer', reference: 'UTR123456' })).toBe('CASH-0099');
  });

  it('review 3: a cash receipt blocked for its proof says to reject it and record it again', () => {
    const text = 'This cash receipt has no proof, so it cannot be checked. Reject it as “Details entered wrongly”, then use “Record a correction” with proof.';
    expect(receiptBlockText('evidence_required', 'cash')).toBe(text);
    expect(receiptBlockText('evidence_required', 'cash', 'verify')).toBe(text);
    expect(receiptBlockText('evidence_required', 'upi', 'verify')).toBe('Upload the required proof first.');
    expect(receiptBlockText('evidence_required', 'cheque')).toBe('Upload the bank proof first, in Details.');
    expect(receiptBlockText('wrong_state', 'cash', 'verify')).toBe('Not possible in the current state.');
  });

  it('review 3: a failed upload issues a fresh request id; an unknown outcome keeps it', () => {
    const known = new Set(Object.keys(FINANCE_ERROR_TEXT));
    // Nothing was recorded, so the retry must begin a new proof row, not replay the failed one.
    expect(isDefinitiveAnswer({ status: 'error', code: 'upload_failed' }, known)).toBe(true);
    // Recorded (bank alone, or cash with its reference as the proof): a new receipt needs a new id.
    expect(isDefinitiveAnswer({ status: 'ok', code: 'upload_failed' }, known)).toBe(true);
    expect(isDefinitiveAnswer({ status: 'ok' }, known)).toBe(true);
    expect(isDefinitiveAnswer({ status: 'error', code: 'evidence_required' }, known)).toBe(true);
    // Unknown outcome: the same id, so a resubmit replays instead of recording a second receipt.
    expect(isDefinitiveAnswer({ status: 'error' }, known)).toBe(false);
    expect(isDefinitiveAnswer({ status: 'error', code: 'unknown' }, known)).toBe(false);
    expect(isDefinitiveAnswer({ status: 'error', code: 'file_rejected' }, known)).toBe(false);
  });

  it('a receipt whose proof is a payment reference never reads "No proof"; the reference text is not shown', () => {
    expect(receiptProofSummary(0, true)).toBe('Payment reference given');
    expect(receiptProofSummary(1, true)).toBe('Payment reference given · 1 file');
    expect(receiptProofSummary(2, true)).toBe('Payment reference given · 2 files');
    expect(receiptProofSummary(1, false)).toBe('1 file');
    expect(receiptProofSummary(3, undefined)).toBe('3 files');
    expect(receiptProofSummary(0, false)).toBeNull();
    expect(receiptProofSummary(0, undefined)).toBeNull();
  });

  it('hasPaymentReference parses as a flag; an older payload without it reads false', () => {
    const flag = AccountsDealDetailSchema.shape.receipts.element.shape.hasPaymentReference;
    expect(flag.parse(undefined)).toBe(false);
    expect(flag.parse(true)).toBe(true);
    expect(flag.safeParse('CASH-0042').success).toBe(false);
  });

  it('a cash receipt names its proof file "Payment proof", never the bank wording', () => {
    expect(evidenceKindLabel('bank_proof', 'cash')).toBe('Payment proof');
    expect(evidenceKindLabel('bank_proof', 'upi')).toBe('Bank proof (statement line or credit advice)');
    expect(evidenceKindLabel('bank_proof')).toBe('Bank proof (statement line or credit advice)');
    expect(evidenceKindLabel('cheque_image', 'cheque')).toBe('Cheque image');
  });

  it('requires a collector for cash and account payee for cheques; drops fields of other modes', () => {
    const cash = parseReceiptForm(form({ ...BANK, [F.mode]: 'cash' }), TODAY);
    expect(cash.ok).toBe(false);
    const cashOk = parseReceiptForm(form({ ...BANK, [F.mode]: 'cash', [F.collectorUserId]: UUID }), TODAY);
    expect(cashOk.ok && cashOk.value.fields.reference).toBeNull();
    const cheque = { ...BANK, [F.mode]: 'cheque', [F.micrCode]: '110002003', [F.chequeNumber]: '123456', [F.chequeDate]: TODAY };
    const noPayee = parseReceiptForm(form(cheque), TODAY);
    expect(!noPayee.ok && noPayee.fieldErrors[F.accountPayee]).toBeTruthy();
    const ok = parseReceiptForm(form({ ...cheque, [F.accountPayee]: 'true' }), TODAY);
    expect(ok.ok && ok.value.fields).toMatchObject({ accountPayee: true, reference: null, micrCode: '110002003' });
  });

  // Declutter DC4 (20261214000440): with receipt_one_person On the tick is optional.
  it('account payee optional when the caller says so: ticked sends true, unticked sends null', () => {
    const cheque = { ...BANK, [F.mode]: 'cheque', [F.micrCode]: '110002003', [F.chequeNumber]: '123456', [F.chequeDate]: TODAY };
    const noTick = parseReceiptForm(form(cheque), TODAY, { accountPayeeRequired: false });
    expect(noTick.ok && noTick.value.fields).toMatchObject({ accountPayee: null, micrCode: '110002003' });
    const ticked = parseReceiptForm(form({ ...cheque, [F.accountPayee]: 'on' }), TODAY, { accountPayeeRequired: false });
    expect(ticked.ok && ticked.value.fields.accountPayee).toBe(true);
    const bank = parseReceiptForm(form(BANK), TODAY, { accountPayeeRequired: false });
    expect(bank.ok && bank.value.fields.accountPayee).toBeNull();
  });

  // Owner decision 4 Dec 2026 (R1-02): recorded and checked in one step (cashProof), cash needs a proof file or a
  // payment reference, at least one; the reference, when given, is sent. Without cashProof cash stays as before.
  describe('cash proof (one-step record and check)', () => {
    const CASH = { ...BANK, [F.mode]: 'cash', [F.collectorUserId]: UUID, [F.reference]: '' };
    const withFile = (entries: Record<string, string>) => {
      const fd = form(entries);
      fd.append(F.file, new Blob(['%PDF-1.4 synthetic'], { type: 'application/pdf' }), 'cash-proof.pdf');
      return fd;
    };

    it('refuses cash with neither a file nor a reference, on the file field', () => {
      const parsed = parseReceiptForm(form(CASH), TODAY, { accountPayeeRequired: false, cashProof: true });
      expect(parsed).toEqual({ ok: false, fieldErrors: { [F.file]: 'Add a proof file or a payment reference.' } });
      const emptyFile = form(CASH);
      emptyFile.append(F.file, new Blob([]), '');
      expect(parseReceiptForm(emptyFile, TODAY, { cashProof: true }).ok).toBe(false);
    });

    it('accepts cash with a reference and sends it trimmed', () => {
      const parsed = parseReceiptForm(form({ ...CASH, [F.reference]: ' CASH-0001 ' }), TODAY, { cashProof: true });
      expect(parsed.ok && parsed.value.fields).toMatchObject({ mode: 'cash', reference: 'CASH-0001', destinationVersionId: null });
    });

    it('refuses a cash reference outside the bank-reference pattern, on the reference field', () => {
      for (const bad of ['CASH1', 'CASH 0001', 'CASH_0001', 'X'.repeat(41)]) {
        const parsed = parseReceiptForm(form({ ...CASH, [F.reference]: bad }), TODAY, { cashProof: true });
        expect(parsed, bad).toEqual({ ok: false, fieldErrors: { [F.reference]: 'Enter the payment reference: 6 to 40 letters, digits, / or -.' } });
      }
    });

    it('accepts cash with a proof file only (no reference sent)', () => {
      const parsed = parseReceiptForm(withFile(CASH), TODAY, { cashProof: true });
      expect(parsed.ok && parsed.value.fields.reference).toBeNull();
    });

    it('without cashProof (switch Off record step, corrections) cash needs no proof and sends no reference', () => {
      const parsed = parseReceiptForm(form({ ...CASH, [F.reference]: 'CASH-0001' }), TODAY);
      expect(parsed.ok && parsed.value.fields.reference).toBeNull();
      expect(parseReceiptForm(form(CASH), TODAY).ok).toBe(true);
    });

    it('proof kind: cash is bank_proof only with a chosen file; cheque image for cheques; bank proof otherwise', () => {
      expect(checkedReceiptProofKind('cash', form(CASH))).toBeNull();
      expect(checkedReceiptProofKind('cash', withFile(CASH))).toBe('bank_proof');
      expect(checkedReceiptProofKind('cheque', form(CASH))).toBe('cheque_image');
      expect(checkedReceiptProofKind('bank_transfer', form(CASH))).toBe('bank_proof');
      expect(checkedReceiptProofKind('upi', form(CASH))).toBe('bank_proof');
    });
  });

  it('flags a stale form (missing ids) without field errors', () => {
    const parsed = parseReceiptForm(form({ ...BANK, [F.requestId]: 'nope' }), TODAY);
    expect(!parsed.ok && parsed.fieldErrors._form).toBeTruthy();
  });
});

describe('billing, deposit, reconciliation and cheque note forms', () => {
  const billing = {
    [F.billingName]: 'Synthetic Co',
    [F.addressLine1]: '1 Road',
    [F.city]: 'Jodhpur',
    [F.stateCode]: '08',
    [F.postalCode]: '342 001',
    [F.gstin]: '08abcde1234f1z5',
  };
  it('checks GSTIN against the state code', () => {
    expect(parseBillingForm(form(billing))).toMatchObject({ ok: true, value: { gstin: '08ABCDE1234F1Z5', postalCode: '342001', addressLine2: null } });
    const bad = parseBillingForm(form({ ...billing, [F.stateCode]: '27' }));
    expect(!bad.ok && bad.fieldErrors[F.gstin]).toMatch(/state code/);
  });

  it('deposit needs at least one receipt and sorts unique ids', () => {
    const fd = form({ [F.branchId]: UUID, [F.requestId]: UUID2, [F.receiptIds]: [UUID2, UUID, UUID2], [F.depositedOn]: TODAY, [F.bankReference]: 'SLIP 01' });
    expect(parseDepositForm(fd, TODAY)).toMatchObject({ ok: true, value: { receiptIds: [UUID, UUID2] } });
    const none = parseDepositForm(form({ [F.branchId]: UUID, [F.requestId]: UUID2, [F.depositedOn]: TODAY, [F.bankReference]: 'SLIP' }), TODAY);
    expect(!none.ok && none.fieldErrors[F.receiptIds]).toBeTruthy();
  });

  it('reconciliation accepts zero counted cash', () => {
    const parsed = parseReconciliationForm(form({ [F.branchId]: UUID, [F.requestId]: UUID2, [F.businessDate]: TODAY, [F.countedRupees]: '0' }), TODAY);
    expect(parsed).toMatchObject({ ok: true, value: { countedPaise: '0', note: null } });
  });

  it('allows an old date through to the database eligibility check', () => {
    const parsed = parseReconciliationForm(form({ [F.branchId]: UUID, [F.requestId]: UUID2, [F.businessDate]: '2026-01-01', [F.countedRupees]: '0' }), TODAY);
    expect(parsed).toMatchObject({ ok: true, value: { businessDate: '2026-01-01', requestId: UUID2 } });
  });

  it.each(['2026-10-07', '2026-02-30', '2026-13-01', '2026-1-1', ''])('refuses invalid or future cash dates: %s', (businessDate) => {
    const parsed = parseReconciliationForm(form({ [F.branchId]: UUID, [F.requestId]: UUID2, [F.businessDate]: businessDate, [F.countedRupees]: '0' }), TODAY);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.fieldErrors[F.businessDate]).toBeTruthy();
  });

  it('a cancelled cheque needs a note', () => {
    expect(parseChequeNote(form({}), 'cancelled').ok).toBe(false);
    expect(parseChequeNote(form({}), 'bounced')).toEqual({ ok: true, value: null });
  });
});

describe('policy form', () => {
  const now = new Date('2026-10-06T06:30:00Z'); // 12:00 IST
  it('reads IST wall-clock times; now (within 15 minutes) means immediate', () => {
    expect(parseIstDateTime('2026-10-06T11:50', now)).toBeNull();
    expect(parseIstDateTime('2026-10-06T10:00', now)).toBeUndefined();
    expect(parseIstDateTime('2026-10-07T09:00', now)).toBe('2026-10-07T03:30:00.000Z');
    expect(parseIstDateTime('2026-10-07T25:00', now)).toBeUndefined();
  });

  it('builds the fields; the checkbox absent means not required', () => {
    const parsed = parsePolicyForm(
      form({
        [F.entityId]: UUID, [F.requestId]: UUID2, [F.receiptMaxRupees]: '1,00,00,000', [F.cashPayerDayCapRupees]: '49999',
        [F.cashTripCapRupees]: '0', [F.cashDepositDays]: '2', [F.effectiveAt]: '', [F.reason]: 'Synthetic policy reason',
      }),
      now,
    );
    expect(parsed).toEqual({
      ok: true,
      value: {
        entityId: UUID, requestId: UUID2, effectiveAt: null, reason: 'Synthetic policy reason',
        fields: { receiptMaxPaise: '1000000000', cashPayerDayCapPaise: '4999900', cashTripCapPaise: '0', cashDepositDays: 2, reconciliationRequired: false },
      },
    });
    const bad = parsePolicyForm(form({ [F.entityId]: UUID, [F.requestId]: UUID2, [F.cashDepositDays]: '9', [F.reason]: 'short' }), now);
    expect(!bad.ok && Object.keys(bad.fieldErrors).sort()).toEqual([F.cashDepositDays, F.reason].sort());
  });
});
