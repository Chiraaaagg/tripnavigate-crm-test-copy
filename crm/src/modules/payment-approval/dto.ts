import {
  PA_PARTS,
  PA_PAY_BLOCKS,
  PA_PAY_MODES,
  PA_REQUEST_STATUSES,
  type PaAccountsRowBase,
  type PaBankAccount,
  type PaBankCard,
  type PaBankState,
  type PaCannotAskReason,
  type PaExport,
  type PaExportRow,
  type PaPaid,
  type PaPaidRow,
  type PaPart,
  type PaPayMode,
  type PaRequestStatus,
  type PaTaskRequest,
  type PaTaskRequests,
  type PaToPay,
  type PaToPayRow,
  type PaWaitingOn,
  type SupplierPaymentCounts,
} from './contracts';

/**
 * Allowlist mappers for the payment approval reads (contract 7.1). Each one
 * copies the named keys only and never spreads a database object, so a key
 * the database adds later never reaches a screen. A missing or wrongly typed
 * required key throws PaDtoError (the caller fails closed); an unknown status
 * or bank state maps to a safe value that offers no action (a request that is
 * not understood can be neither cancelled nor paid). Pure: no server imports.
 */

export class PaDtoError extends Error {
  override name = 'PaDtoError';
  constructor(readonly path: string) {
    super(`unexpected payment approval read at ${path}`);
  }
}

type Obj = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAISE = /^(0|[1-9][0-9]{0,17})$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function obj(v: unknown, path: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new PaDtoError(path);
  return v as Obj;
}

function arr(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) throw new PaDtoError(path);
  return v;
}

function str(o: Obj, key: string, path: string): string {
  const v = o[key];
  if (typeof v !== 'string') throw new PaDtoError(`${path}.${key}`);
  return v;
}

function optStr(o: Obj, key: string, path: string): string | null {
  const v = o[key];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new PaDtoError(`${path}.${key}`);
  return v;
}

function id(o: Obj, key: string, path: string): string {
  const v = str(o, key, path);
  if (!UUID.test(v)) throw new PaDtoError(`${path}.${key}`);
  return v.toLowerCase();
}

function optId(o: Obj, key: string, path: string): string | null {
  const v = optStr(o, key, path);
  if (v === null) return null;
  if (!UUID.test(v)) throw new PaDtoError(`${path}.${key}`);
  return v.toLowerCase();
}

function paise(o: Obj, key: string, path: string): string {
  const v = o[key];
  const s = typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : v;
  if (typeof s !== 'string' || !PAISE.test(s)) throw new PaDtoError(`${path}.${key}`);
  return s;
}

function optPaise(o: Obj, key: string, path: string): string | null {
  return o[key] === null || o[key] === undefined ? null : paise(o, key, path);
}

function optDate(o: Obj, key: string, path: string): string | null {
  const v = optStr(o, key, path);
  if (v === null) return null;
  if (!DATE.test(v)) throw new PaDtoError(`${path}.${key}`);
  return v;
}

function date(o: Obj, key: string, path: string): string {
  const v = optDate(o, key, path);
  if (v === null) throw new PaDtoError(`${path}.${key}`);
  return v;
}

function int(o: Obj, key: string, path: string, min = 0): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min) throw new PaDtoError(`${path}.${key}`);
  return v;
}

function optInt(o: Obj, key: string, path: string, min = 0): number | null {
  return o[key] === null || o[key] === undefined ? null : int(o, key, path, min);
}

function bool(o: Obj, key: string, path: string): boolean {
  const v = o[key];
  if (typeof v !== 'boolean') throw new PaDtoError(`${path}.${key}`);
  return v;
}

/** A boolean that defaults to false when absent (permission flags fail closed). */
function flag(o: Obj, key: string): boolean {
  return o[key] === true;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

const WAITING: readonly PaWaitingOn[] = ['manager', 'accounts', 'you'];
const CANNOT_ASK: readonly PaCannotAskReason[] = ['no_final_rate', 'task_closed', 'trip_cancelled', 'nothing_left'];
const BANK_STATES: readonly PaBankState[] = ['none', 'to_check', 'checked'];

function part(o: Obj, path: string): PaPart {
  const p = oneOf(o.part, PA_PARTS);
  if (!p) throw new PaDtoError(`${path}.part`);
  return p;
}

/** Unknown bank state: 'none' (cannot be paid, not in the download). */
export function toBankState(v: unknown): PaBankState {
  return oneOf(v, BANK_STATES) ?? 'none';
}

/** Unknown status: 'cancelled' with every action off (never offers cancel, pay or resubmit). */
export function toRequestStatus(v: unknown): { status: PaRequestStatus; known: boolean } {
  const s = oneOf(v, PA_REQUEST_STATUSES);
  return s ? { status: s, known: true } : { status: 'cancelled', known: false };
}

// ---------------------------------------------------------------------------
// supplier_payment_requests_for_task
// ---------------------------------------------------------------------------

function toTaskRequest(raw: unknown, path: string): PaTaskRequest {
  const o = obj(raw, path);
  const { status, known } = toRequestStatus(o.status);
  const row: PaTaskRequest = {
    id: id(o, 'id', path),
    refNo: str(o, 'refNo', path),
    rowVersion: int(o, 'rowVersion', path, 1),
    part: part(o, path),
    amountPaise: paise(o, 'amountPaise', path),
    dueDate: optDate(o, 'dueDate', path),
    note: optStr(o, 'note', path),
    status,
    waitingOn: known ? oneOf(o.waitingOn, WAITING) : null,
    bankToCheck: known && status === 'approved' && flag(o, 'bankToCheck'),
    returnReason: optStr(o, 'returnReason', path),
    billEvidenceId: optId(o, 'billEvidenceId', path),
    requestedByName: optStr(o, 'requestedByName', path),
    requestedAt: str(o, 'requestedAt', path),
    decidedByName: optStr(o, 'decidedByName', path),
    decidedAt: optStr(o, 'decidedAt', path),
    paidOn: optDate(o, 'paidOn', path),
    resubmittedAs: optStr(o, 'resubmittedAs', path),
    canCancel: known && status === 'pending' && flag(o, 'canCancel'),
    canResubmit: known && status === 'returned' && flag(o, 'canResubmit'),
  };
  if ('cancelledByName' in o) row.cancelledByName = optStr(o, 'cancelledByName', path);
  if ('cancelledAt' in o) row.cancelledAt = optStr(o, 'cancelledAt', path);
  return row;
}

export function toTaskRequests(raw: unknown): PaTaskRequests {
  const path = 'requestsForTask';
  const o = obj(raw, path);
  const approvalOn = bool(o, 'approvalOn', path);
  const requests = arr(o.requests, `${path}.requests`).map((r, i) => toTaskRequest(r, `${path}.requests[${i}]`));
  const canAsk = approvalOn && flag(o, 'canAsk');
  return {
    approvalOn,
    show: flag(o, 'show') || approvalOn || requests.length > 0,
    canAsk,
    cannotAskReason: oneOf(o.cannotAskReason, CANNOT_ASK),
    costVersionNo: optInt(o, 'costVersionNo', path, 1),
    agreedPaise: optPaise(o, 'agreedPaise', path),
    supplierId: optId(o, 'supplierId', path),
    supplierName: optStr(o, 'supplierName', path),
    committedPaise: paise(o, 'committedPaise', path),
    leftToAskPaise: optPaise(o, 'leftToAskPaise', path),
    confirmed: flag(o, 'confirmed'),
    requests,
  };
}

// ---------------------------------------------------------------------------
// Accounts lists
// ---------------------------------------------------------------------------

function toRowBase(o: Obj, path: string): PaAccountsRowBase {
  return {
    id: id(o, 'id', path),
    refNo: str(o, 'refNo', path),
    rowVersion: int(o, 'rowVersion', path, 1),
    dealId: id(o, 'dealId', path),
    dealReference: str(o, 'dealReference', path),
    branchName: optStr(o, 'branchName', path) ?? '',
    taskId: id(o, 'taskId', path),
    serviceTitle: optStr(o, 'serviceTitle', path) ?? '',
    serviceType: optStr(o, 'serviceType', path) ?? '',
    supplierId: id(o, 'supplierId', path),
    supplierName: optStr(o, 'supplierName', path) ?? '',
    part: part(o, path),
    amountPaise: paise(o, 'amountPaise', path),
    dueDate: optDate(o, 'dueDate', path),
    note: optStr(o, 'note', path),
    purpose: optStr(o, 'purpose', path) ?? '',
    requestedByName: optStr(o, 'requestedByName', path),
    approvedByName: optStr(o, 'approvedByName', path),
    approvedAt: optStr(o, 'approvedAt', path),
    billEvidenceId: optId(o, 'billEvidenceId', path),
    bankState: toBankState(o.bankState),
  };
}

function toBankAccount(raw: unknown, path: string): PaBankAccount | null {
  if (raw === null || raw === undefined) return null;
  const o = obj(raw, path);
  return {
    accountHolder: str(o, 'accountHolder', path),
    bankName: str(o, 'bankName', path),
    accountNumber: str(o, 'accountNumber', path),
    ifsc: str(o, 'ifsc', path),
  };
}

function toToPayRow(raw: unknown, path: string): PaToPayRow {
  const o = obj(raw, path);
  const base = toRowBase(o, path);
  // A row that cannot be paid now (a cancelled trip, a changed agreed cost) carries its reason and no bank values.
  const blockedReason = oneOf(o.blockedReason, PA_PAY_BLOCKS);
  // Bank values only travel with checked details of a payable row; a row is payable only then.
  const bank = base.bankState === 'checked' && blockedReason === null ? toBankAccount(o.bank, `${path}.bank`) : null;
  return { ...base, bank, blockedReason, canPay: blockedReason === null && base.bankState === 'checked' && bank !== null && flag(o, 'canPay') };
}

export function toToPay(raw: unknown): PaToPay {
  const path = 'toPay';
  const o = obj(raw, path);
  const rows = arr(o.rows, `${path}.rows`).map((r, i) => toToPayRow(r, `${path}.rows[${i}]`));
  const counts = obj(o.counts, `${path}.counts`);
  return { rows, counts: { toPay: int(counts, 'toPay', `${path}.counts`), bankToCheck: int(counts, 'bankToCheck', `${path}.counts`) } };
}

function payMode(o: Obj, path: string): PaPayMode {
  const m = oneOf(o.paymentMode, PA_PAY_MODES);
  if (!m) throw new PaDtoError(`${path}.paymentMode`);
  return m;
}

function toPaidRow(raw: unknown, path: string): PaPaidRow {
  const o = obj(raw, path);
  return {
    ...toRowBase(o, path),
    paymentMadeId: id(o, 'paymentMadeId', path),
    paymentMadeRowVersion: int(o, 'paymentMadeRowVersion', path, 1),
    paidOn: date(o, 'paidOn', path),
    paymentMode: payMode(o, path),
    reference: str(o, 'reference', path),
    proofEvidenceId: optId(o, 'proofEvidenceId', path),
    recordedByName: optStr(o, 'recordedByName', path),
    recordedAt: str(o, 'recordedAt', path),
    canVoid: flag(o, 'canVoid'),
  };
}

export function toPaid(raw: unknown): PaPaid {
  const path = 'paid';
  const o = Array.isArray(raw) ? { rows: raw } : obj(raw, path);
  return { rows: arr(o.rows, `${path}.rows`).map((r, i) => toPaidRow(r, `${path}.rows[${i}]`)) };
}

function toExportRow(raw: unknown, path: string): PaExportRow {
  const o = obj(raw, path);
  return {
    refNo: str(o, 'refNo', path),
    dealReference: str(o, 'dealReference', path),
    supplierName: optStr(o, 'supplierName', path) ?? '',
    accountHolder: str(o, 'accountHolder', path),
    bankName: str(o, 'bankName', path),
    accountNumber: str(o, 'accountNumber', path),
    ifsc: str(o, 'ifsc', path),
    amountPaise: paise(o, 'amountPaise', path),
    dueDate: optDate(o, 'dueDate', path),
    purpose: optStr(o, 'purpose', path) ?? '',
  };
}

export function toExportRows(raw: unknown): PaExport {
  const path = 'exportRows';
  const o = obj(raw, path);
  return {
    exportedAt: str(o, 'exportedAt', path),
    rows: arr(o.rows, `${path}.rows`).map((r, i) => toExportRow(r, `${path}.rows[${i}]`)),
    heldBack: int(o, 'heldBack', path),
  };
}

// ---------------------------------------------------------------------------
// Counts and bank card
// ---------------------------------------------------------------------------

function optCount(o: Obj, key: string, path: string): number | null {
  return optInt(o, key, path, 0);
}

export function toCounts(raw: unknown): SupplierPaymentCounts {
  const path = 'counts';
  const o = obj(raw, path);
  const approvalOn = bool(o, 'approvalOn', path);
  return {
    approvalOn,
    open: approvalOn || flag(o, 'open'),
    accountsToPay: optCount(o, 'accountsToPay', path),
    accountsBankToCheck: optCount(o, 'accountsBankToCheck', path),
    purchaseReturned: optCount(o, 'purchaseReturned', path),
    purchaseReturnedTaskId: optId(o, 'purchaseReturnedTaskId', path),
    managerToApprove: optCount(o, 'managerToApprove', path),
  };
}

/** null: the caller may not read this supplier's bank card. */
export function toBankCard(raw: unknown): PaBankCard | null {
  if (raw === null || raw === undefined) return null;
  const path = 'bankCard';
  const o = obj(raw, path);
  const can = o.can === null || o.can === undefined ? {} : obj(o.can, `${path}.can`);
  const last4 = optStr(o, 'accountLast4', path);
  const card: PaBankCard = {
    open: flag(o, 'open'),
    state: toBankState(o.state),
    revisionNo: optInt(o, 'revisionNo', path, 1),
    accountHolder: optStr(o, 'accountHolder', path),
    bankName: optStr(o, 'bankName', path),
    ifsc: optStr(o, 'ifsc', path),
    accountLast4: last4 !== null && /^[0-9]{4}$/.test(last4) ? last4 : null,
    accountNumber: optStr(o, 'accountNumber', path),
    addedByName: optStr(o, 'addedByName', path),
    addedAt: optStr(o, 'addedAt', path),
    checkedByName: optStr(o, 'checkedByName', path),
    checkedAt: optStr(o, 'checkedAt', path),
    waitingPayments: optCount(o, 'waitingPayments', path),
    can: { add: flag(can, 'add'), check: flag(can, 'check') },
  };
  if (typeof o.typedByYou === 'boolean') card.typedByYou = o.typedByYou;
  return card;
}
