import { rupeesToPaise } from '@/lib/money';
import type { PaymentMadeFields } from './commands';
import {
  PAYEE_NAME_MAX,
  PAYMENT_MADE_MAX_PAISE,
  PAYMENT_MADE_MODES,
  type PaymentMadeMode,
  type PaymentsMadeBadge,
  PM_FIELD,
  REFERENCE_MAX,
  REFERENCE_PROOF_MIN,
  VOID_REASON_MAX,
  VOID_REASON_MIN,
} from './contracts';

/**
 * Pure parsing of the payments made forms (no server imports; the unit tests
 * and the drawer share it). The actor, company, branch, Deal and department
 * are never read from the form: the database derives them from the task.
 * The database checks everything again; this is the mirror, so the drawer can
 * show the refusal next to the field before anything is sent.
 */

export type ParsedRecord =
  | { ok: true; value: { taskId: string; requestId: string; fields: PaymentMadeFields } }
  | { ok: false; code: 'invalid_input' | 'proof_required' | 'amount_invalid' | 'date_invalid'; fields: string[] };

export type ParsedVoid =
  | { ok: true; value: { paymentId: string; rowVersion: number; reason: string; requestId: string; taskId: string | null } }
  | { ok: false; code: 'invalid_input'; fields: string[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\u0000-\u001f\u007f]/;

function raw(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

function uuid(formData: FormData, name: string): string | null {
  const value = raw(formData, name).trim();
  return UUID.test(value) ? value.toLowerCase() : null;
}

/** Today's date in India (the business date the database uses), as YYYY-MM-DD. */
export function indiaToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/** A real calendar date, 2000-01-01 to today (India). */
export function isPaidOnValid(value: string, today: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return false;
  return value >= '2000-01-01' && value <= today;
}

/** Owner answer 9: a proof file, or a reference of 4 to 120 characters. */
export function hasProof(proofEvidenceId: string | null | undefined, reference: string | null | undefined): boolean {
  if (proofEvidenceId) return true;
  const ref = (reference ?? '').trim();
  return ref.length >= REFERENCE_PROOF_MIN && ref.length <= REFERENCE_MAX;
}

/**
 * Fields: taskId, requestId, supplierId or payeeName, amountRupees, paidOn,
 * paymentMode, reference, proofEvidenceId, flightBatchId.
 */
export function parseRecordForm(formData: FormData, today: string = indiaToday()): ParsedRecord {
  const taskId = uuid(formData, PM_FIELD.taskId);
  const requestId = uuid(formData, PM_FIELD.requestId);
  if (!taskId || !requestId) return { ok: false, code: 'invalid_input', fields: [] };

  const rawSupplier = raw(formData, PM_FIELD.supplierId).trim();
  const supplierId = uuid(formData, PM_FIELD.supplierId);
  const payeeName = raw(formData, PM_FIELD.payeeName).trim();
  if ((rawSupplier === '') === (payeeName === '') || (rawSupplier !== '' && !supplierId)) {
    return { ok: false, code: 'invalid_input', fields: [PM_FIELD.payeeName] };
  }
  if (payeeName.length > PAYEE_NAME_MAX || CONTROL.test(payeeName)) {
    return { ok: false, code: 'invalid_input', fields: [PM_FIELD.payeeName] };
  }

  const amountPaise = rupeesToPaise(raw(formData, PM_FIELD.amountRupees), { max: PAYMENT_MADE_MAX_PAISE });
  if (!amountPaise || amountPaise === '0') return { ok: false, code: 'amount_invalid', fields: [PM_FIELD.amountRupees] };

  const paidOn = raw(formData, PM_FIELD.paidOn).trim();
  if (!isPaidOnValid(paidOn, today)) return { ok: false, code: 'date_invalid', fields: [PM_FIELD.paidOn] };

  const mode = raw(formData, PM_FIELD.paymentMode).trim();
  if (!(PAYMENT_MADE_MODES as readonly string[]).includes(mode)) {
    return { ok: false, code: 'invalid_input', fields: [PM_FIELD.paymentMode] };
  }

  const reference = raw(formData, PM_FIELD.reference).trim();
  if (reference.length > REFERENCE_MAX || CONTROL.test(reference)) {
    return { ok: false, code: 'invalid_input', fields: [PM_FIELD.reference] };
  }

  const rawProof = raw(formData, PM_FIELD.proofEvidenceId).trim();
  const proofEvidenceId = uuid(formData, PM_FIELD.proofEvidenceId);
  if (rawProof !== '' && !proofEvidenceId) return { ok: false, code: 'invalid_input', fields: [PM_FIELD.proofEvidenceId] };
  if (!hasProof(proofEvidenceId, reference)) {
    return { ok: false, code: 'proof_required', fields: [PM_FIELD.reference, PM_FIELD.file] };
  }

  const rawBatch = raw(formData, PM_FIELD.flightBatchId).trim();
  const flightBatchId = uuid(formData, PM_FIELD.flightBatchId);
  if (rawBatch !== '' && !flightBatchId) return { ok: false, code: 'invalid_input', fields: [PM_FIELD.flightBatchId] };

  const fields: PaymentMadeFields = {
    amountPaise,
    paidOn,
    paymentMode: mode as PaymentMadeMode,
    ...(supplierId ? { supplierId } : { payeeName }),
    ...(reference ? { reference } : {}),
    ...(proofEvidenceId ? { proofEvidenceId } : {}),
    ...(flightBatchId ? { flightBatchId } : {}),
  };
  return { ok: true, value: { taskId, requestId, fields } };
}

/** Fields: paymentId, rowVersion, reason (10 to 300), requestId, taskId (optional, for the page). */
export function parseVoidForm(formData: FormData): ParsedVoid {
  const paymentId = uuid(formData, PM_FIELD.paymentId);
  const requestId = uuid(formData, PM_FIELD.requestId);
  const rawVersion = raw(formData, PM_FIELD.rowVersion).trim();
  const rowVersion = /^[1-9]\d{0,8}$/.test(rawVersion) ? Number(rawVersion) : null;
  if (!paymentId || !requestId || !rowVersion) return { ok: false, code: 'invalid_input', fields: [] };
  const reason = raw(formData, PM_FIELD.reason).trim();
  if (reason.length < VOID_REASON_MIN || reason.length > VOID_REASON_MAX || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(reason)) {
    return { ok: false, code: 'invalid_input', fields: [PM_FIELD.reason] };
  }
  return { ok: true, value: { paymentId, rowVersion, reason, requestId, taskId: uuid(formData, PM_FIELD.taskId) } };
}

/** What the person typed, returned after a refusal (never another person's amounts). */
export function recordFormValues(formData: FormData): Record<string, string> {
  const keep = (name: string, max: number) => raw(formData, name).slice(0, max);
  return {
    [PM_FIELD.supplierId]: keep(PM_FIELD.supplierId, 36),
    [PM_FIELD.payeeName]: keep(PM_FIELD.payeeName, PAYEE_NAME_MAX),
    [PM_FIELD.amountRupees]: keep(PM_FIELD.amountRupees, 24),
    [PM_FIELD.paidOn]: keep(PM_FIELD.paidOn, 10),
    [PM_FIELD.paymentMode]: keep(PM_FIELD.paymentMode, 20),
    [PM_FIELD.reference]: keep(PM_FIELD.reference, REFERENCE_MAX),
    [PM_FIELD.proofEvidenceId]: keep(PM_FIELD.proofEvidenceId, 36),
    [PM_FIELD.flightBatchId]: keep(PM_FIELD.flightBatchId, 36),
  };
}

/** The card's badge: nothing paid, part paid, or paid in full (at or above the agreed cost). */
export function paymentsMadeBadge(agreedPaise: string | null, paidPaise: string): PaymentsMadeBadge {
  const paid = BigInt(paidPaise);
  if (paid === 0n) return 'nothing_paid';
  if (agreedPaise !== null && paid >= BigInt(agreedPaise)) return 'paid_in_full';
  return 'part_paid';
}
