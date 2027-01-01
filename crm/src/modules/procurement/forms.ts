import * as z from 'zod/mini';
import { readUuid, rupeesToPaise } from '@/modules/fulfilment/forms';
import type { BeneficiaryInput, CancellationChargeInput, QuoteInput, SupplierEmailInput } from './commands';
import {
  type CancellationDecision,
  type GoAheadDecision,
  type PurchaseEvidenceKind,
  type RATE_REQUEST_FIELD_TEXT,
  SUPPLIER_EMAIL_BODY_MAX,
  SUPPLIER_EMAIL_MAX_CC,
  SUPPLIER_EMAIL_SUBJECT_MAX,
  type SupplierFields,
  type SupplierServiceType,
} from './contracts';

/**
 * Pure parsing of Phase 4 form posts. Identity, entity membership and
 * assignee are never read from the form; the database derives them from the
 * session. Amounts are rupees in the form and integer paise in the database
 * (string arithmetic only, shared with Phase 3).
 */

export const PFIELD = {
  taskId: 'taskId',
  supplierId: 'supplierId',
  entityId: 'entityId',
  rowVersion: 'rowVersion',
  requestId: 'requestId',
  quoteId: 'quoteId',
  evidenceId: 'evidenceId',
  expectedVersionNo: 'expectedVersionNo',
  kind: 'kind',
  file: 'file',
  name: 'name',
  serviceTypes: 'serviceTypes',
  city: 'city',
  contactName: 'contactName',
  contactPhone: 'contactPhone',
  contactEmail: 'contactEmail',
  paymentTerms: 'paymentTerms',
  status: 'status',
  hotelName: 'hotelName',
  /** Accounts phase 2 (13.4): the catalogue hotel picked for the quote (hotel tasks; optional). */
  catalogueHotelId: 'catalogueHotelId',
  /** Accounts phase 3 (E9): room type pick-list, meal plan code and the reason when the offer differs from the contract. */
  roomTypeId: 'roomTypeId',
  mealPlanCode: 'mealPlanCode',
  contractDeviationReason: 'contractDeviationReason',
  roomType: 'roomType',
  mealPlan: 'mealPlan',
  quotedCostRupees: 'quotedCostRupees',
  holdUntil: 'holdUntil',
  cancellationTerms: 'cancellationTerms',
  amountRupees: 'amountRupees',
  dueDate: 'dueDate',
  note: 'note',
  reference: 'reference',
  accountHolder: 'accountHolder',
  bankName: 'bankName',
  ifsc: 'ifsc',
  accountNumber: 'accountNumber',
  revisionNo: 'revisionNo',
  versionNo: 'versionNo',
  expectedAssigneeId: 'expectedAssigneeId',
  toUserId: 'toUserId',
  // Purchase build
  perRoomNightRupees: 'perRoomNightRupees',
  quoteNote: 'quoteNote',
  to: 'to',
  cc: 'cc',
  subject: 'subject',
  body: 'body',
  goAheadRequestId: 'goAheadRequestId',
  decision: 'decision',
  reason: 'reason',
  dealId: 'dealId',
  cancellationId: 'cancellationId',
  keepsRupees: 'keepsRupees',
  refundRupees: 'refundRupees',
  creditNoteEvidenceId: 'creditNoteEvidenceId',
  expectedRevisionNo: 'expectedRevisionNo',
  enabled: 'enabled',
  // Issues batch 2 (PU2): a hotel picked in "Supplier or hotel", and the per-night rates (hotel tasks).
  supplierHotelId: 'supplierHotelId',
  roomNightRupees: 'roomNightRupees',
  extraBedNightRupees: 'extraBedNightRupees',
  noBedNightRupees: 'noBedNightRupees',
} as const;

export const PURCHASE_EVIDENCE_KINDS = ['quote', 'supplier_confirmation', 'other'] as const satisfies readonly PurchaseEvidenceKind[];
const SERVICE_TYPES = ['hotel', 'transfer', 'activity'] as const satisfies readonly SupplierServiceType[];

/** A failed parse may name the refused form field (F), so the action can say what to fix. */
type Parsed<T, F extends string = never> = { ok: true; value: T } | { ok: false; field?: F };
const bad = { ok: false } as const;

/** Issues batch 1, item 13b: the "Ask for rates" fields a refusal can name. */
export type RateRequestField = keyof typeof RATE_REQUEST_FIELD_TEXT;

const RATE_REQUEST_HINTS: Record<string, RateRequestField> = {
  supplier: 'supplierId',
  supplierId: 'supplierId',
  supplier_id: 'supplierId',
  to: 'to',
  cc: 'cc',
  subject: 'subject',
  body: 'body',
};

/**
 * Item 13b: which field a database invalid_input on "Ask for rates" refers
 * to. A hint the database names is used when it is a known field; another
 * hint gives null (the general wording). No hint is the supplier: To, Cc,
 * subject and message passed the same rules before the call
 * (authz.supplier_email_normalize), so today the supplier check is the only
 * bare invalid_input left in purchase_email_record.
 */
export function rateRequestRefusedField(hint: string | null | undefined): RateRequestField | null {
  const h = (hint ?? '').trim();
  if (h === '') return 'supplierId';
  return Object.hasOwn(RATE_REQUEST_HINTS, h) ? RATE_REQUEST_HINTS[h]! : null;
}

function raw(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

/** Trimmed single-line text; '' → null; too long or control characters → undefined. */
function line(formData: FormData, name: string, max: number): string | null | undefined {
  const value = raw(formData, name).trim();
  if (value === '') return null;
  if (value.length > max || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  return value;
}

/** Multi-line text (tabs/newlines allowed). */
function block(formData: FormData, name: string, max: number): string | null | undefined {
  const value = raw(formData, name).trim();
  if (value === '') return null;
  if (value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return undefined;
  return value;
}

function isoDate(formData: FormData, name: string): string | null | undefined {
  const value = raw(formData, name).trim();
  if (value === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : undefined;
}

function positiveInt(formData: FormData, name: string, min = 0): number | undefined {
  const value = raw(formData, name).trim();
  if (!/^\d{1,9}$/.test(value)) return undefined;
  const n = Number(value);
  return n >= min ? n : undefined;
}

export function readRequestId(formData: FormData): string | null {
  return readUuid(formData, PFIELD.requestId);
}

export function readPurchaseEvidenceKind(formData: FormData): PurchaseEvidenceKind | null {
  const value = raw(formData, PFIELD.kind);
  return (PURCHASE_EVIDENCE_KINDS as readonly string[]).includes(value) ? (value as PurchaseEvidenceKind) : null;
}

export function parseSupplierForm(formData: FormData, opts: { allowStatus: boolean }): Parsed<SupplierFields> {
  const name = line(formData, PFIELD.name, 200);
  const types = formData.getAll(PFIELD.serviceTypes).filter((v): v is string => typeof v === 'string');
  const unique = [...new Set(types)];
  if (!name || unique.length === 0 || unique.some((t) => !(SERVICE_TYPES as readonly string[]).includes(t))) return bad;
  const city = line(formData, PFIELD.city, 120);
  const contactName = line(formData, PFIELD.contactName, 120);
  const contactPhone = line(formData, PFIELD.contactPhone, 40);
  const contactEmail = line(formData, PFIELD.contactEmail, 254);
  const paymentTerms = block(formData, PFIELD.paymentTerms, 1000);
  if ([city, contactName, contactPhone, contactEmail, paymentTerms].includes(undefined)) return bad;
  if (contactPhone && !/^[0-9+() -]{6,40}$/.test(contactPhone)) return bad;
  if (contactEmail && !z.email().safeParse(contactEmail).success) return bad;
  const fields: SupplierFields = {
    name,
    serviceTypes: unique.sort() as SupplierServiceType[],
    city: city ?? null,
    contactName: contactName ?? null,
    contactPhone: contactPhone ?? null,
    contactEmail: contactEmail ?? null,
    paymentTerms: paymentTerms ?? null,
  };
  if (opts.allowStatus) {
    const status = raw(formData, PFIELD.status);
    if (status !== 'active' && status !== 'archived') return bad;
    fields.status = status;
  }
  return { ok: true, value: fields };
}

export function parseBeneficiaryForm(formData: FormData): Parsed<BeneficiaryInput> {
  const accountHolder = line(formData, PFIELD.accountHolder, 120);
  const bankName = line(formData, PFIELD.bankName, 120);
  const ifsc = raw(formData, PFIELD.ifsc).trim().toUpperCase();
  const accountNumber = raw(formData, PFIELD.accountNumber).replace(/\s/g, '');
  if (!accountHolder || !bankName || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc) || !/^[0-9]{6,18}$/.test(accountNumber)) return bad;
  return { ok: true, value: { accountHolder, bankName, ifsc, accountNumber } };
}

/** A per-night rate: '' = not typed (null), '0' = typed zero, undefined = bad. */
function nightRate(formData: FormData, name: string): string | null | undefined {
  return rupeesToPaise(raw(formData, name));
}

/**
 * "Add rate". PU2: the supplier is either supplierId or supplierHotelId
 * (exactly one uuid). With a room rate per night the form is on the per-night
 * path: the room rate is above 0, extra bed and child-without-bed rates are
 * empty or 0 and above, and quotedCostRupees (the total the form showed) is
 * sent when present so the database can answer total_changed. Without a room
 * rate it is the lump-sum path: quotedCostRupees is required and above 0.
 */
export function parseQuoteForm(formData: FormData): Parsed<QuoteInput> {
  const supplierRaw = raw(formData, PFIELD.supplierId).trim();
  const supplierHotelRaw = raw(formData, PFIELD.supplierHotelId).trim();
  const supplierId = supplierRaw === '' ? null : readUuid(formData, PFIELD.supplierId);
  const supplierHotelId = supplierHotelRaw === '' ? null : readUuid(formData, PFIELD.supplierHotelId);
  if ((supplierRaw !== '' && !supplierId) || (supplierHotelRaw !== '' && !supplierHotelId)) return bad;
  if ((supplierId === null) === (supplierHotelId === null)) return bad;
  const roomNightPaise = nightRate(formData, PFIELD.roomNightRupees);
  const extraBedNightPaise = nightRate(formData, PFIELD.extraBedNightRupees);
  const noBedNightPaise = nightRate(formData, PFIELD.noBedNightRupees);
  if (roomNightPaise === undefined || extraBedNightPaise === undefined || noBedNightPaise === undefined) return bad;
  const perNight = roomNightPaise !== null;
  if (perNight && roomNightPaise === '0') return bad;
  if (!perNight && (extraBedNightPaise !== null || noBedNightPaise !== null)) return bad;
  const hotelName = line(formData, PFIELD.hotelName, 200);
  const roomType = line(formData, PFIELD.roomType, 120);
  const mealPlan = line(formData, PFIELD.mealPlan, 60);
  const quotedCostPaise = rupeesToPaise(raw(formData, PFIELD.quotedCostRupees));
  const holdUntil = isoDate(formData, PFIELD.holdUntil);
  const cancellationTerms = block(formData, PFIELD.cancellationTerms, 2000);
  // Purchase build: optional rate per room per night and a short note.
  const perRoomNightPaise = rupeesToPaise(raw(formData, PFIELD.perRoomNightRupees));
  const note = block(formData, PFIELD.quoteNote, 300);
  // Accounts phase 2: an empty picker sends nothing; anything else must be a hotel id.
  const hotelRaw = raw(formData, PFIELD.catalogueHotelId).trim();
  const catalogueHotelId = hotelRaw === '' ? null : readUuid(formData, PFIELD.catalogueHotelId);
  if (hotelRaw !== '' && !catalogueHotelId) return bad;
  // Accounts phase 3 (E9): optional pick-lists; an empty choice sends nothing.
  const roomRaw = raw(formData, PFIELD.roomTypeId).trim();
  const roomTypeId = roomRaw === '' ? null : readUuid(formData, PFIELD.roomTypeId);
  if (roomRaw !== '' && !roomTypeId) return bad;
  const mealRaw = raw(formData, PFIELD.mealPlanCode).trim();
  if (mealRaw !== '' && !['EP', 'CP', 'MAP', 'AP', 'AI'].includes(mealRaw)) return bad;
  const contractDeviationReason = line(formData, PFIELD.contractDeviationReason, 300);
  if (contractDeviationReason === undefined) return bad;
  if (!hotelName || quotedCostPaise === undefined) return bad;
  if (perNight ? quotedCostPaise === '0' : !quotedCostPaise || quotedCostPaise === '0') return bad;
  if ([roomType, mealPlan, holdUntil, cancellationTerms, note].includes(undefined)) return bad;
  if (perRoomNightPaise === undefined || perRoomNightPaise === '0') return bad;
  return {
    ok: true,
    value: {
      supplierId,
      ...(supplierHotelId ? { supplierHotelId } : {}),
      hotelName,
      roomType: roomType ?? null,
      mealPlan: mealPlan ?? null,
      quotedCostPaise: quotedCostPaise ?? null,
      ...(perNight ? { roomNightPaise, extraBedNightPaise, noBedNightPaise } : {}),
      holdUntil: holdUntil ?? null,
      cancellationTerms: cancellationTerms ?? null,
      perRoomNightPaise: perRoomNightPaise ?? null,
      note: note ?? null,
      catalogueHotelId,
      roomTypeId,
      mealPlanCode: mealRaw === '' ? null : mealRaw,
      contractDeviationReason: contractDeviationReason ?? null,
    },
  };
}

export interface CostForm {
  taskId: string;
  quoteId: string;
  expectedVersionNo: number;
  amountPaise: string;
  dueDate: string | null;
  note: string | null;
  requestId: string;
}

export function parseCostForm(formData: FormData): Parsed<CostForm> {
  const taskId = readUuid(formData, PFIELD.taskId);
  const quoteId = readUuid(formData, PFIELD.quoteId);
  const requestId = readRequestId(formData);
  const expectedVersionNo = positiveInt(formData, PFIELD.expectedVersionNo, 0);
  const amountPaise = rupeesToPaise(raw(formData, PFIELD.amountRupees));
  const dueDate = isoDate(formData, PFIELD.dueDate);
  const note = block(formData, PFIELD.note, 500);
  if (!taskId || !quoteId || !requestId || expectedVersionNo === undefined || !amountPaise || amountPaise === '0') return bad;
  if (dueDate === undefined || note === undefined) return bad;
  return { ok: true, value: { taskId, quoteId, expectedVersionNo, amountPaise, dueDate, note, requestId } };
}

export function parseSupplierConfirmForm(formData: FormData): Parsed<{ taskId: string; expectedVersionNo: number; reference: string }> {
  const taskId = readUuid(formData, PFIELD.taskId);
  const expectedVersionNo = positiveInt(formData, PFIELD.expectedVersionNo, 1);
  const reference = line(formData, PFIELD.reference, 120);
  if (!taskId || expectedVersionNo === undefined || !reference) return bad;
  return { ok: true, value: { taskId, expectedVersionNo, reference } };
}

export function readRowVersion(formData: FormData): number | null {
  return positiveInt(formData, PFIELD.rowVersion, 1) ?? null;
}

/** A positive integer field (revision or cost version number); null when missing or malformed. */
export function readPositiveInt(formData: FormData, name: string): number | null {
  return positiveInt(formData, name, 1) ?? null;
}

// ---------------------------------------------------------------------------
// Purchase build (20261130000100..0120)
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]+\.[^@\s]{2,}$/;

function emailAddress(value: string): string | undefined {
  const v = value.trim();
  return v.length <= 254 && EMAIL_RE.test(v) ? v : undefined;
}

/**
 * To, Cc (comma, semicolon or new line separated, at most 10), subject (one line) and message.
 * A refusal names the first refused field in form order (To, Cc, subject, message).
 */
export function parseEmailFields(formData: FormData): Parsed<SupplierEmailInput, Exclude<RateRequestField, 'supplierId'>> {
  const to = emailAddress(raw(formData, PFIELD.to));
  if (!to) return { ok: false, field: 'to' };
  const ccRaw = raw(formData, PFIELD.cc)
    .split(/[,;\n]/)
    .map((v) => v.trim())
    .filter((v) => v !== '');
  const cc: string[] = [];
  for (const c of ccRaw) {
    const ok = emailAddress(c);
    if (!ok) return { ok: false, field: 'cc' };
    if (!cc.some((x) => x.toLowerCase() === ok.toLowerCase()) && ok.toLowerCase() !== to.toLowerCase()) cc.push(ok);
  }
  if (cc.length > SUPPLIER_EMAIL_MAX_CC) return { ok: false, field: 'cc' };
  const subject = line(formData, PFIELD.subject, SUPPLIER_EMAIL_SUBJECT_MAX);
  if (!subject) return { ok: false, field: 'subject' };
  const body = block(formData, PFIELD.body, SUPPLIER_EMAIL_BODY_MAX);
  if (!body) return { ok: false, field: 'body' };
  return { ok: true, value: { to, cc, subject, body } };
}

/**
 * "Ask for rates". A missing or malformed supplier is refused as field
 * 'supplierId' (issues batch 1, item 13b: the drawer once opened with no
 * supplier and the refusal named nothing). Task and request ids come from the
 * page, not the person, so their refusal names no field.
 */
export function parseRateRequestForm(
  formData: FormData,
): Parsed<SupplierEmailInput & { taskId: string; supplierId: string; requestId: string }, RateRequestField> {
  const taskId = readUuid(formData, PFIELD.taskId);
  const requestId = readRequestId(formData);
  if (!taskId || !requestId) return bad;
  const supplierId = readUuid(formData, PFIELD.supplierId);
  if (!supplierId) return { ok: false, field: 'supplierId' };
  const mail = parseEmailFields(formData);
  if (!mail.ok) return mail.field ? { ok: false, field: mail.field } : bad;
  return { ok: true, value: { ...mail.value, taskId, supplierId, requestId } };
}

export function parseBookingRequestForm(
  formData: FormData,
): Parsed<SupplierEmailInput & { taskId: string; expectedCostVersionNo: number; requestId: string }> {
  const taskId = readUuid(formData, PFIELD.taskId);
  const requestId = readRequestId(formData);
  const expectedCostVersionNo = positiveInt(formData, PFIELD.expectedVersionNo, 1);
  const mail = parseEmailFields(formData);
  if (!taskId || !requestId || expectedCostVersionNo === undefined || !mail.ok) return bad;
  return { ok: true, value: { ...mail.value, taskId, expectedCostVersionNo, requestId } };
}

/** A decider's reason: 10 to 500 characters (line breaks allowed); required only to return. */
function decisionReason(formData: FormData, required: boolean): string | null | undefined {
  const reason = block(formData, PFIELD.reason, 500);
  if (reason === undefined) return undefined;
  if (reason === null) return required ? undefined : null;
  return reason.length >= 10 ? reason : undefined;
}

function decision(formData: FormData): 'approve' | 'return' | null {
  const value = raw(formData, PFIELD.decision);
  return value === 'approve' || value === 'return' ? value : null;
}

export function parseGoAheadDecisionForm(formData: FormData): Parsed<{
  goAheadRequestId: string;
  decision: GoAheadDecision;
  reason: string | null;
  expectedRowVersion: number;
  requestId: string;
}> {
  const goAheadRequestId = readUuid(formData, PFIELD.goAheadRequestId);
  const d = decision(formData);
  const expectedRowVersion = positiveInt(formData, PFIELD.rowVersion, 1);
  const requestId = readRequestId(formData);
  if (!goAheadRequestId || !d || expectedRowVersion === undefined || !requestId) return bad;
  const reason = decisionReason(formData, d === 'return');
  if (reason === undefined) return bad;
  return { ok: true, value: { goAheadRequestId, decision: d, reason: d === 'return' ? reason : null, expectedRowVersion, requestId } };
}

export function parseCancellationOpenForm(formData: FormData): Parsed<{ dealId: string; reason: string; requestId: string }> {
  const dealId = readUuid(formData, PFIELD.dealId);
  const requestId = readRequestId(formData);
  const reason = decisionReason(formData, true);
  if (!dealId || !requestId || !reason) return bad;
  return { ok: true, value: { dealId, reason, requestId } };
}

export function parseCancellationChargeForm(formData: FormData): Parsed<CancellationChargeInput> {
  const taskId = readUuid(formData, PFIELD.taskId);
  const requestId = readRequestId(formData);
  const expectedRevision = positiveInt(formData, PFIELD.expectedRevisionNo, 0);
  // Rupees; an empty field is not zero: both amounts are required (0 allowed).
  const keepsPaise = rupeesToPaise(raw(formData, PFIELD.keepsRupees));
  const refundPaise = rupeesToPaise(raw(formData, PFIELD.refundRupees));
  const note = block(formData, PFIELD.note, 500);
  const evidenceRaw = raw(formData, PFIELD.creditNoteEvidenceId).trim();
  const creditNoteEvidenceId = evidenceRaw === '' ? null : readUuid(formData, PFIELD.creditNoteEvidenceId);
  if (!taskId || !requestId || expectedRevision === undefined || !keepsPaise || !refundPaise || note === undefined) return bad;
  if (evidenceRaw !== '' && !creditNoteEvidenceId) return bad;
  return { ok: true, value: { taskId, keepsPaise, refundPaise, note, creditNoteEvidenceId, expectedRevision, requestId } };
}

export function parseCancellationSendForm(formData: FormData): Parsed<{ cancellationId: string; expectedRowVersion: number; requestId: string }> {
  const cancellationId = readUuid(formData, PFIELD.cancellationId);
  const expectedRowVersion = positiveInt(formData, PFIELD.rowVersion, 1);
  const requestId = readRequestId(formData);
  if (!cancellationId || expectedRowVersion === undefined || !requestId) return bad;
  return { ok: true, value: { cancellationId, expectedRowVersion, requestId } };
}

export function parseCancellationDecisionForm(formData: FormData): Parsed<{
  cancellationId: string;
  decision: CancellationDecision;
  reason: string | null;
  expectedRowVersion: number;
  requestId: string;
}> {
  const sent = parseCancellationSendForm(formData);
  const d = decision(formData);
  if (!sent.ok || !d) return bad;
  const reason = decisionReason(formData, d === 'return');
  if (reason === undefined) return bad;
  return { ok: true, value: { ...sent.value, decision: d, reason: d === 'return' ? reason : null } };
}

export function parseEmailSwitchForm(formData: FormData): Parsed<{ enabled: boolean; reason: string }> {
  const enabled = raw(formData, PFIELD.enabled);
  const reason = decisionReason(formData, true);
  if ((enabled !== 'true' && enabled !== 'false') || !reason) return bad;
  return { ok: true, value: { enabled: enabled === 'true', reason } };
}
