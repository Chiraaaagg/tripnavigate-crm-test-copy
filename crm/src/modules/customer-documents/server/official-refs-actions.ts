'use server';

import { revalidatePath } from 'next/cache';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { readUuid } from '@/modules/fulfilment/forms';
import { requireStaff } from '@/modules/identity/server/session';
import { billsClosedRefusal } from './bills-gate';
import { rupeesToPaise } from '@/lib/money';
import {
  OFFICIAL_REF_ERROR_TEXT,
  OFFICIAL_REF_FIELD_TEXT,
  OfficialRefError,
  OfficialRefFieldsSchema,
  PilotExtraFieldsSchema,
  officialNoneMark,
  officialRefAdd,
  officialRefWithdraw,
  pilotExtraAdd,
  pilotExtraWithdraw,
  type OfficialNoneResult,
  type OfficialRefAddResult,
  type OfficialRefErrorCode,
  type OfficialWithdrawResult,
  type PilotExtraAddResult,
  type PilotExtraWithdrawResult,
} from './official-refs';

/**
 * Billing S4: server actions of the "Official invoice" block of the
 * bill panel and of the Pilot check list "Official invoices without a CRM
 * bill". Shape: (prev, formData) -> {ok, data, message} | {ok: false, code,
 * message, field?}. Every action opens with requireStaff(), reads only the
 * form fields named below (never the actor, company, branch or status), runs
 * the database command under the staff member's OWN session (the database
 * decides who may act, and refuses while bills are switched off) and
 * revalidates the Bills pages. Nothing here logs numbers, amounts, reasons or
 * names.
 */

export type OfficialActionResult<T> =
  | { ok: true; data: T; message: string }
  | { ok: false; code: OfficialRefErrorCode | 'session'; message: string; field?: string };

type Prev<T> = OfficialActionResult<T> | null;
type Failure = Extract<OfficialActionResult<never>, { ok: false }>;

const BILL_PATHS = ['/app/accounts/documents', '/app/accounts/documents/pilot'] as const;
const UNKNOWN_OUTCOME = 'We could not confirm this change. Refresh the page to see whether it was saved.';

function fail(code: OfficialRefErrorCode | 'session', field?: string): Failure {
  const message = code === 'invalid_input' && field && OFFICIAL_REF_FIELD_TEXT[field] ? OFFICIAL_REF_FIELD_TEXT[field]! : OFFICIAL_REF_ERROR_TEXT[code];
  return { ok: false, code, message, ...(field ? { field } : {}) };
}

function failFrom(error: unknown): Failure {
  if (error instanceof OfficialRefError && error.code) {
    const hint = error.hint ?? '';
    if (error.code === 'invalid_input') return fail('invalid_input', /^[A-Za-z]{1,40}$/.test(hint) ? hint : undefined);
    if (error.code === 'official_invoice_differs' || error.code === 'official_invoice_on_deal' || error.code === 'official_invoice_listed') {
      return fail(error.code, /^[A-Za-z]{1,40}$/.test(hint) ? hint : undefined);
    }
    return fail(error.code);
  }
  throw new Error(UNKNOWN_OUTCOME);
}

function revalidateBills(dealId?: string | null): void {
  for (const path of BILL_PATHS) revalidatePath(path);
  if (dealId) {
    revalidatePath(`/app/deals/${dealId}`);
    revalidatePath(`/app/accounts/deals/${dealId}`);
  }
}

function str(formData: FormData, name: string, max: number): string | null {
  const value = formData.get(name);
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v === '' || v.length > max ? null : v;
}

function readRowVersion(formData: FormData): number | null {
  const raw = str(formData, 'expectedRowVersion', 10);
  return raw !== null && /^\d{1,9}$/.test(raw) ? Number(raw) : null;
}

function readReason(formData: FormData): string | null {
  const reason = str(formData, 'reason', 500);
  return reason && reason.length >= 10 ? reason : null;
}

/** Rupees field (the shared money rule): undefined when empty, null when typed but not a valid amount. */
function readRupees(formData: FormData, name: string): string | null | undefined {
  const raw = formData.get(name);
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const paise = raw.length > 30 ? undefined : rupeesToPaise(raw);
  return paise === undefined ? null : (paise ?? undefined);
}

/**
 * Fields: documentId, dealId (revalidation), invoiceRef, invoiceDate (YYYY-MM-DD),
 * officialTotal (rupees, optional), differenceReason (optional), sourceNote (optional), requestId.
 */
export async function addOfficialRefAction(_prev: Prev<OfficialRefAddResult>, formData: FormData): Promise<OfficialActionResult<OfficialRefAddResult>> {
  const staff = await requireStaff();
  // Issues batch 6: Accounts › Bills is closed while customer documents is Off (public.bills_area_open).
  if (await billsClosedRefusal(staff)) return fail('not_authorized');
  const documentId = readUuid(formData, 'documentId');
  const requestId = readUuid(formData, 'requestId');
  if (!documentId || !requestId) return fail('invalid_input');
  const total = readRupees(formData, 'officialTotal');
  if (total === null) return fail('invalid_input', 'totalPaise');
  const differenceReason = str(formData, 'differenceReason', 400);
  const sourceNote = str(formData, 'sourceNote', 400);
  const parsed = OfficialRefFieldsSchema.safeParse({
    invoiceRef: str(formData, 'invoiceRef', 60) ?? '',
    invoiceDate: str(formData, 'invoiceDate', 10) ?? '',
    ...(total !== undefined ? { totalPaise: total } : {}),
    ...(differenceReason ? { differenceReason } : {}),
    ...(sourceNote ? { sourceNote } : {}),
  });
  if (!parsed.success) return fail('invalid_input', String(parsed.error.issues[0]?.path[0] ?? '') || undefined);
  try {
    const result = await officialRefAdd(asRpcClient(staff.supabase), documentId, parsed.data, requestId);
    revalidateBills(readUuid(formData, 'dealId'));
    const message = result.comparison === 'matches' ? 'Official invoice saved. The total matches.'
      : result.comparison === 'differs' ? 'Official invoice saved with the difference and its reason.'
        : 'Official invoice saved.';
    return { ok: true, data: result, message };
  } catch (error) {
    return failFrom(error);
  }
}

/** Fields: documentId, dealId (revalidation), reason (10 to 500), requestId. */
export async function markNoOfficialAction(_prev: Prev<OfficialNoneResult>, formData: FormData): Promise<OfficialActionResult<OfficialNoneResult>> {
  const staff = await requireStaff();
  // Issues batch 6: Accounts › Bills is closed while customer documents is Off (public.bills_area_open).
  if (await billsClosedRefusal(staff)) return fail('not_authorized');
  const documentId = readUuid(formData, 'documentId');
  const requestId = readUuid(formData, 'requestId');
  if (!documentId || !requestId) return fail('invalid_input');
  const reason = readReason(formData);
  if (!reason) return fail('invalid_input', 'reason');
  try {
    const result = await officialNoneMark(asRpcClient(staff.supabase), documentId, reason, requestId);
    revalidateBills(readUuid(formData, 'dealId'));
    return { ok: true, data: result, message: 'Saved: no official invoice for this bill.' };
  } catch (error) {
    return failFrom(error);
  }
}

/** Fields: refId, expectedRowVersion, dealId (revalidation), reason (10 to 500), requestId. */
export async function withdrawOfficialRefAction(_prev: Prev<OfficialWithdrawResult>, formData: FormData): Promise<OfficialActionResult<OfficialWithdrawResult>> {
  const staff = await requireStaff();
  // Issues batch 6: Accounts › Bills is closed while customer documents is Off (public.bills_area_open).
  if (await billsClosedRefusal(staff)) return fail('not_authorized');
  const refId = readUuid(formData, 'refId');
  const requestId = readUuid(formData, 'requestId');
  const rowVersion = readRowVersion(formData);
  if (!refId || !requestId || rowVersion === null) return fail('invalid_input');
  const reason = readReason(formData);
  if (!reason) return fail('invalid_input', 'reason');
  try {
    const result = await officialRefWithdraw(asRpcClient(staff.supabase), refId, rowVersion, reason, requestId);
    revalidateBills(readUuid(formData, 'dealId'));
    return { ok: true, data: result, message: 'Withdrawn. It stays in the history of this bill.' };
  } catch (error) {
    return failFrom(error);
  }
}

/** Fields: branchId, invoiceRef, invoiceDate, officialTotal (rupees), reasonCode, note (optional; required for "other"), requestId. */
export async function addPilotExtraAction(_prev: Prev<PilotExtraAddResult>, formData: FormData): Promise<OfficialActionResult<PilotExtraAddResult>> {
  const staff = await requireStaff();
  // Issues batch 6: Accounts › Bills is closed while customer documents is Off (public.bills_area_open).
  if (await billsClosedRefusal(staff)) return fail('not_authorized');
  const branchId = readUuid(formData, 'branchId');
  const requestId = readUuid(formData, 'requestId');
  if (!branchId || !requestId) return fail('invalid_input');
  const total = readRupees(formData, 'officialTotal');
  if (!total) return fail('invalid_input', 'totalPaise');
  const note = str(formData, 'note', 400);
  const parsed = PilotExtraFieldsSchema.safeParse({
    invoiceRef: str(formData, 'invoiceRef', 60) ?? '',
    invoiceDate: str(formData, 'invoiceDate', 10) ?? '',
    totalPaise: total,
    reasonCode: str(formData, 'reasonCode', 30) ?? '',
    ...(note ? { note } : {}),
  });
  if (!parsed.success) return fail('invalid_input', String(parsed.error.issues[0]?.path[0] ?? '') || undefined);
  try {
    const result = await pilotExtraAdd(asRpcClient(staff.supabase), branchId, parsed.data, requestId);
    revalidateBills();
    return { ok: true, data: result, message: 'Added to the list of official invoices without a CRM bill.' };
  } catch (error) {
    return failFrom(error);
  }
}

/** Fields: id, expectedRowVersion, reason (10 to 500), requestId. */
export async function withdrawPilotExtraAction(_prev: Prev<PilotExtraWithdrawResult>, formData: FormData): Promise<OfficialActionResult<PilotExtraWithdrawResult>> {
  const staff = await requireStaff();
  // Issues batch 6: Accounts › Bills is closed while customer documents is Off (public.bills_area_open).
  if (await billsClosedRefusal(staff)) return fail('not_authorized');
  const id = readUuid(formData, 'id');
  const requestId = readUuid(formData, 'requestId');
  const rowVersion = readRowVersion(formData);
  if (!id || !requestId || rowVersion === null) return fail('invalid_input');
  const reason = readReason(formData);
  if (!reason) return fail('invalid_input', 'reason');
  try {
    const result = await pilotExtraWithdraw(asRpcClient(staff.supabase), id, rowVersion, reason, requestId);
    revalidateBills();
    return { ok: true, data: result, message: 'Withdrawn from the list.' };
  } catch (error) {
    return failFrom(error);
  }
}
