import { rupeesToPaise } from '@/lib/money';
import { indiaToday, isPaidOnValid } from '@/modules/payments-made/forms';
import {
  PA_ACCOUNT_NUMBER_PATTERN,
  PA_BANK_HOLDER_MAX,
  PA_BANK_NAME_MAX,
  PA_BULK_MAX,
  PA_FIELD,
  PA_IFSC_PATTERN,
  PA_MAX_PAISE,
  PA_NOTE_MAX,
  PA_PARTS,
  PA_PAY_MODES,
  PA_REFERENCE_MAX,
  PA_REFERENCE_MIN,
  PA_RETURN_REASON_MAX,
  PA_RETURN_REASON_MIN,
  PA_VOID_REASON_MAX,
  PA_VOID_REASON_MIN,
  paRowField,
  type PaAccountsTab,
  type PaAskFields,
  type PaBankFields,
  type PaBulkRow,
  type PaBulkRowKey,
  type PaDecision,
  type PaPart,
  type PaPayFields,
  type PaPayMode,
} from './contracts';

/**
 * Pure parsing of the payment approval forms (no server imports; the unit
 * tests, the server actions and the client dialogs share it). The actor,
 * company, branch, Deal, supplier, route and amount owed are never read from
 * a form: the database derives them. The database checks everything again;
 * this is the mirror, so a form can show the refusal next to the field before
 * anything is sent.
 */

export { indiaToday, isPaidOnValid };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Multi-line text may keep line breaks and tabs. */
const CONTROL_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const VERSION = /^[1-9]\d{0,8}$/;
const PAISE = /^[1-9][0-9]{0,14}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function raw(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

function uuidOf(value: string): string | null {
  const v = value.trim();
  return UUID.test(v) ? v.toLowerCase() : null;
}

function uuid(formData: FormData, name: string): string | null {
  return uuidOf(raw(formData, name));
}

function versionOf(value: string): number | null {
  const v = value.trim();
  return VERSION.test(v) ? Number(v) : null;
}

/** A real calendar date in the database's range (due dates may be in the future). */
export function isDueDateValid(value: string): boolean {
  if (!DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return false;
  return value >= '2000-01-01' && value <= '2100-12-31';
}

/** A bank reference: trimmed, 4 to 120 characters, no control characters. */
export function isReferenceValid(value: string): boolean {
  const v = value.trim();
  return v.length >= PA_REFERENCE_MIN && v.length <= PA_REFERENCE_MAX && !CONTROL.test(v);
}

/** IFSC as the database stores it: trimmed, upper-cased; null when it does not match. */
export function normaliseIfsc(value: string): string | null {
  const v = value.trim().toUpperCase();
  return PA_IFSC_PATTERN.test(v) ? v : null;
}

/** Account number: spaces dropped; 6 to 18 digits or null. */
export function normaliseAccountNumber(value: string): string | null {
  const v = value.replace(/\s+/g, '');
  return PA_ACCOUNT_NUMBER_PATTERN.test(v) ? v : null;
}

type Fail<C extends string> = { ok: false; code: C; fields: string[] };

// ---------------------------------------------------------------------------
// Purchase: ask for payment / change and send again
// ---------------------------------------------------------------------------

export type ParsedAsk =
  | {
      ok: true;
      value: {
        /** Ask: the task. Send again: null. */
        taskId: string | null;
        /** Send again: the returned request. Ask: null. */
        paymentId: string | null;
        requestId: string;
        fields: PaAskFields;
      };
    }
  | Fail<'invalid_input'>;

/**
 * Fields: taskId (ask) or paymentId (send again), requestId,
 * expectedCostVersionNo, part, amountRupees, dueDate (optional), note
 * (optional, up to 500), proformaEvidenceId (optional; the bill uploaded first).
 */
export function parseAskForm(formData: FormData): ParsedAsk {
  const taskId = uuid(formData, PA_FIELD.taskId);
  const paymentId = uuid(formData, PA_FIELD.paymentId);
  const requestId = uuid(formData, PA_FIELD.requestId);
  if (!requestId || (taskId === null) === (paymentId === null)) return { ok: false, code: 'invalid_input', fields: [] };

  const expected = versionOf(raw(formData, PA_FIELD.expectedCostVersionNo));
  if (!expected) return { ok: false, code: 'invalid_input', fields: [] };

  const part = raw(formData, PA_FIELD.part).trim();
  if (!(PA_PARTS as readonly string[]).includes(part)) return { ok: false, code: 'invalid_input', fields: [PA_FIELD.part] };

  const amountPaise = rupeesToPaise(raw(formData, PA_FIELD.amountRupees), { max: PA_MAX_PAISE });
  if (!amountPaise || amountPaise === '0') return { ok: false, code: 'invalid_input', fields: [PA_FIELD.amountRupees] };

  const due = raw(formData, PA_FIELD.dueDate).trim();
  if (due !== '' && !isDueDateValid(due)) return { ok: false, code: 'invalid_input', fields: [PA_FIELD.dueDate] };

  const note = raw(formData, PA_FIELD.note).trim();
  if (note.length > PA_NOTE_MAX || CONTROL_TEXT.test(note)) return { ok: false, code: 'invalid_input', fields: [PA_FIELD.note] };

  const rawBill = raw(formData, PA_FIELD.billEvidenceId).trim();
  const bill = uuidOf(rawBill);
  if (rawBill !== '' && !bill) return { ok: false, code: 'invalid_input', fields: [PA_FIELD.billEvidenceId] };

  const fields: PaAskFields = {
    expectedCostVersionNo: expected,
    part: part as PaPart,
    amountPaise,
    dueDate: due === '' ? null : due,
    note: note === '' ? null : note,
    ...(bill ? { proformaEvidenceId: bill } : {}),
  };
  return { ok: true, value: { taskId, paymentId, requestId, fields } };
}

export function askFormValues(formData: FormData): Record<string, string> {
  const keep = (name: string, max: number) => raw(formData, name).slice(0, max);
  return {
    [PA_FIELD.part]: keep(PA_FIELD.part, 10),
    [PA_FIELD.amountRupees]: keep(PA_FIELD.amountRupees, 24),
    [PA_FIELD.dueDate]: keep(PA_FIELD.dueDate, 10),
    [PA_FIELD.note]: keep(PA_FIELD.note, PA_NOTE_MAX),
    [PA_FIELD.billEvidenceId]: keep(PA_FIELD.billEvidenceId, 36),
  };
}

// ---------------------------------------------------------------------------
// Purchase: cancel; Manager: approve or return
// ---------------------------------------------------------------------------

export type ParsedCancel =
  | { ok: true; value: { paymentId: string; rowVersion: number; requestId: string; taskId: string | null } }
  | Fail<'invalid_input'>;

/** Fields: paymentId, rowVersion, requestId, taskId (optional, for the page). */
export function parseCancelForm(formData: FormData): ParsedCancel {
  const paymentId = uuid(formData, PA_FIELD.paymentId);
  const requestId = uuid(formData, PA_FIELD.requestId);
  const rowVersion = versionOf(raw(formData, PA_FIELD.rowVersion));
  if (!paymentId || !requestId || !rowVersion) return { ok: false, code: 'invalid_input', fields: [] };
  return { ok: true, value: { paymentId, rowVersion, requestId, taskId: uuid(formData, PA_FIELD.taskId) } };
}

export type ParsedDecide =
  | { ok: true; value: { paymentId: string; rowVersion: number; decision: PaDecision; reason: string | null; requestId: string } }
  | Fail<'invalid_input'>;

/** Fields: paymentId, rowVersion, decision (approve | return), reason (return: 10 to 500), requestId. */
export function parseDecideForm(formData: FormData): ParsedDecide {
  const paymentId = uuid(formData, PA_FIELD.paymentId);
  const requestId = uuid(formData, PA_FIELD.requestId);
  const rowVersion = versionOf(raw(formData, PA_FIELD.rowVersion));
  const decision = raw(formData, PA_FIELD.decision).trim();
  if (!paymentId || !requestId || !rowVersion || (decision !== 'approve' && decision !== 'return')) {
    return { ok: false, code: 'invalid_input', fields: [] };
  }
  if (decision === 'approve') return { ok: true, value: { paymentId, rowVersion, decision, reason: null, requestId } };
  const reason = raw(formData, PA_FIELD.reason).trim();
  if (reason.length < PA_RETURN_REASON_MIN || reason.length > PA_RETURN_REASON_MAX || CONTROL_TEXT.test(reason)) {
    return { ok: false, code: 'invalid_input', fields: [PA_FIELD.reason] };
  }
  return { ok: true, value: { paymentId, rowVersion, decision, reason, requestId } };
}

// ---------------------------------------------------------------------------
// Accounts: record one payment
// ---------------------------------------------------------------------------

type PayFailCode = 'invalid_input' | 'date_invalid' | 'reference_required';

/** One row's payment fields, from plain strings (shared by the single and bulk forms). */
export function parsePayFields(
  input: { paidOn: string; paymentMode: string; reference: string; proofEvidenceId: string; amountPaise: string },
  today: string,
): { ok: true; value: PaPayFields } | { ok: false; code: PayFailCode; field: string } {
  const paidOn = input.paidOn.trim();
  if (!isPaidOnValid(paidOn, today)) return { ok: false, code: 'date_invalid', field: PA_FIELD.paidOn };
  const mode = input.paymentMode.trim();
  if (!(PA_PAY_MODES as readonly string[]).includes(mode)) return { ok: false, code: 'invalid_input', field: PA_FIELD.paymentMode };
  if (!isReferenceValid(input.reference)) return { ok: false, code: 'reference_required', field: PA_FIELD.reference };
  const rawProof = input.proofEvidenceId.trim();
  const proof = uuidOf(rawProof);
  if (rawProof !== '' && !proof) return { ok: false, code: 'invalid_input', field: PA_FIELD.proofEvidenceId };
  const amount = input.amountPaise.trim();
  if (amount !== '' && !PAISE.test(amount)) return { ok: false, code: 'invalid_input', field: PA_FIELD.amountPaise };
  return {
    ok: true,
    value: {
      paidOn,
      paymentMode: mode as PaPayMode,
      reference: input.reference.trim(),
      ...(proof ? { proofEvidenceId: proof } : {}),
      ...(amount !== '' ? { amountPaise: amount } : {}),
    },
  };
}

export type ParsedPay =
  | { ok: true; value: { paymentId: string; rowVersion: number; requestId: string; fields: PaPayFields } }
  | Fail<PayFailCode>;

/** Fields: paymentId, rowVersion, requestId, paidOn, paymentMode, reference, proofEvidenceId (optional), amountPaise (shown, optional). */
export function parsePayForm(formData: FormData, today: string = indiaToday()): ParsedPay {
  const paymentId = uuid(formData, PA_FIELD.paymentId);
  const requestId = uuid(formData, PA_FIELD.requestId);
  const rowVersion = versionOf(raw(formData, PA_FIELD.rowVersion));
  if (!paymentId || !requestId || !rowVersion) return { ok: false, code: 'invalid_input', fields: [] };
  const fields = parsePayFields(
    {
      paidOn: raw(formData, PA_FIELD.paidOn),
      paymentMode: raw(formData, PA_FIELD.paymentMode),
      reference: raw(formData, PA_FIELD.reference),
      proofEvidenceId: raw(formData, PA_FIELD.proofEvidenceId),
      amountPaise: raw(formData, PA_FIELD.amountPaise),
    },
    today,
  );
  if (!fields.ok) return { ok: false, code: fields.code, fields: [fields.field] };
  return { ok: true, value: { paymentId, rowVersion, requestId, fields: fields.value } };
}

// ---------------------------------------------------------------------------
// Accounts: record many payments (all or nothing, at most 50)
// ---------------------------------------------------------------------------

export type ParsedBulkPay =
  | { ok: true; value: { requestId: string; rows: PaBulkRow[] } }
  | {
      ok: false;
      code: PayFailCode | 'too_many_rows';
      /** The refused key of the row (paidOn, paymentMode, reference, ...), not the posted name. */
      fields: string[];
      /** From 1, as sent. */
      row?: number;
    };

const ROW_KEY = /^row\[(\d{1,4})\]\.paymentId$/;

/** The row indexes posted (row[i].paymentId), sorted; null when they are not 0..n-1. */
function rowIndexes(formData: FormData): number[] | null {
  const seen = new Set<number>();
  for (const key of formData.keys()) {
    const m = ROW_KEY.exec(key);
    if (m) seen.add(Number(m[1]));
  }
  const list = [...seen].sort((a, b) => a - b);
  return list.every((v, i) => v === i) ? list : null;
}

/**
 * Fields: requestId, then per row i (from 0) row[i].paymentId,
 * row[i].rowVersion, row[i].amountPaise, row[i].paidOn, row[i].paymentMode,
 * row[i].reference, row[i].proofEvidenceId (optional). 1 to 50 rows, each
 * request once.
 */
export function parseBulkPayForm(formData: FormData, today: string = indiaToday()): ParsedBulkPay {
  const requestId = uuid(formData, PA_FIELD.requestId);
  const indexes = rowIndexes(formData);
  if (!requestId || !indexes || indexes.length === 0) return { ok: false, code: 'invalid_input', fields: [] };
  if (indexes.length > PA_BULK_MAX) return { ok: false, code: 'too_many_rows', fields: [] };
  const get = (i: number, key: PaBulkRowKey) => raw(formData, paRowField(i, key));
  const rows: PaBulkRow[] = [];
  const ids = new Set<string>();
  for (const i of indexes) {
    const paymentId = uuidOf(get(i, 'paymentId'));
    const version = versionOf(get(i, 'rowVersion'));
    if (!paymentId || !version || ids.has(paymentId)) return { ok: false, code: 'invalid_input', fields: [], row: i + 1 };
    ids.add(paymentId);
    const fields = parsePayFields(
      {
        paidOn: get(i, 'paidOn'),
        paymentMode: get(i, 'paymentMode'),
        reference: get(i, 'reference'),
        proofEvidenceId: get(i, 'proofEvidenceId'),
        amountPaise: get(i, 'amountPaise'),
      },
      today,
    );
    if (!fields.ok) return { ok: false, code: fields.code, fields: [fields.field], row: i + 1 };
    rows.push({ paymentId, expectedRowVersion: version, ...fields.value });
  }
  return { ok: true, value: { requestId, rows } };
}

/** What the person typed in the bulk dialog, returned after a refusal (row fields only; never another person's values). */
export function bulkFormValues(formData: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  const keys: PaBulkRowKey[] = ['paymentId', 'rowVersion', 'amountPaise', 'paidOn', 'paymentMode', 'reference', 'proofEvidenceId'];
  for (let i = 0; i < PA_BULK_MAX; i += 1) {
    if (!formData.has(paRowField(i, 'paymentId'))) break;
    for (const k of keys) out[paRowField(i, k)] = raw(formData, paRowField(i, k)).slice(0, k === 'reference' ? PA_REFERENCE_MAX : 40);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Accounts: cancel a recorded request payment
// ---------------------------------------------------------------------------

export type ParsedVoid =
  | { ok: true; value: { paymentMadeId: string; rowVersion: number; reason: string; requestId: string } }
  | Fail<'invalid_input'>;

/** Fields: paymentMadeId, rowVersion (of the payment made row), reason (10 to 300), requestId. */
export function parseVoidForm(formData: FormData): ParsedVoid {
  const paymentMadeId = uuid(formData, PA_FIELD.paymentMadeId);
  const requestId = uuid(formData, PA_FIELD.requestId);
  const rowVersion = versionOf(raw(formData, PA_FIELD.rowVersion));
  if (!paymentMadeId || !requestId || !rowVersion) return { ok: false, code: 'invalid_input', fields: [] };
  const reason = raw(formData, PA_FIELD.reason).trim();
  if (reason.length < PA_VOID_REASON_MIN || reason.length > PA_VOID_REASON_MAX || CONTROL_TEXT.test(reason)) {
    return { ok: false, code: 'invalid_input', fields: [PA_FIELD.reason] };
  }
  return { ok: true, value: { paymentMadeId, rowVersion, reason, requestId } };
}

// ---------------------------------------------------------------------------
// Bank details
// ---------------------------------------------------------------------------

export type ParsedBank =
  | { ok: true; value: { supplierId: string; requestId: string; fields: PaBankFields } }
  | Fail<'invalid_input'>;

/**
 * Fields: supplierId, requestId, accountHolder (1 to 120), bankName (1 to
 * 120), ifsc (upper-cased and matched), accountNumber and accountNumberAgain
 * (6 to 18 digits, equal). Every problem is listed, in screen order.
 */
export function parseBankForm(formData: FormData): ParsedBank {
  const supplierId = uuid(formData, PA_FIELD.supplierId);
  const requestId = uuid(formData, PA_FIELD.requestId);
  if (!supplierId || !requestId) return { ok: false, code: 'invalid_input', fields: [] };
  const problems: string[] = [];
  const holder = raw(formData, PA_FIELD.accountHolder).trim();
  if (holder.length < 1 || holder.length > PA_BANK_HOLDER_MAX || CONTROL.test(holder)) problems.push(PA_FIELD.accountHolder);
  const bank = raw(formData, PA_FIELD.bankName).trim();
  if (bank.length < 1 || bank.length > PA_BANK_NAME_MAX || CONTROL.test(bank)) problems.push(PA_FIELD.bankName);
  const ifsc = normaliseIfsc(raw(formData, PA_FIELD.ifsc));
  if (!ifsc) problems.push(PA_FIELD.ifsc);
  const account = normaliseAccountNumber(raw(formData, PA_FIELD.accountNumber));
  if (!account) problems.push(PA_FIELD.accountNumber);
  const again = raw(formData, PA_FIELD.accountNumberAgain).replace(/\s+/g, '');
  if (account && again !== account) problems.push(PA_FIELD.accountNumberAgain);
  if (problems.length > 0 || !ifsc || !account) return { ok: false, code: 'invalid_input', fields: problems };
  return { ok: true, value: { supplierId, requestId, fields: { accountHolder: holder, bankName: bank, ifsc, accountNumber: account } } };
}

/** What the person typed, returned after a refusal. The account numbers are never sent back. */
export function bankFormValues(formData: FormData): Record<string, string> {
  return {
    [PA_FIELD.accountHolder]: raw(formData, PA_FIELD.accountHolder).slice(0, PA_BANK_HOLDER_MAX),
    [PA_FIELD.bankName]: raw(formData, PA_FIELD.bankName).slice(0, PA_BANK_NAME_MAX),
    [PA_FIELD.ifsc]: raw(formData, PA_FIELD.ifsc).slice(0, 11),
  };
}

export type ParsedBankCheck = { ok: true; value: { supplierId: string; revisionNo: number } } | Fail<'invalid_input'>;

/** Fields: supplierId, revisionNo (the revision the screen showed). */
export function parseBankCheckForm(formData: FormData): ParsedBankCheck {
  const supplierId = uuid(formData, PA_FIELD.supplierId);
  const revisionNo = versionOf(raw(formData, PA_FIELD.revisionNo));
  if (!supplierId || !revisionNo) return { ok: false, code: 'invalid_input', fields: [] };
  return { ok: true, value: { supplierId, revisionNo } };
}

// ---------------------------------------------------------------------------
// Accounts page tab and search
// ---------------------------------------------------------------------------

/** ?tab= to a tab: to_pay (default; the legacy to_approve, to_record, to_verify and all too) or paid. */
export function parseAccountsTab(rawTab: string | string[] | undefined): PaAccountsTab {
  const v = Array.isArray(rawTab) ? rawTab[0] : rawTab;
  return v === 'paid' ? 'paid' : 'to_pay';
}

/** Search on the loaded rows: a partial, case-insensitive match on the Deal reference, request ID or supplier name. */
export function matchesSearch(row: { dealReference: string; refNo: string; supplierName: string }, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === '') return true;
  return [row.dealReference, row.refNo, row.supplierName].some((v) => v.toLowerCase().includes(q));
}
