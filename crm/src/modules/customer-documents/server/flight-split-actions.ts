'use server';

import { revalidatePath } from 'next/cache';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { readUuid } from '@/modules/fulfilment/forms';
import { requireStaff } from '@/modules/identity/server/session';
import { billsClosedRefusal } from './bills-gate';
import { DocumentCommandError } from '../commands';
import {
  DOCUMENT_ERROR_TEXT,
  DOCUMENT_PATHS,
  DOCUMENT_UNKNOWN_OUTCOME_TEXT,
  type DocumentActionResult,
  type DocumentErrorCode,
} from '../contracts';
import {
  FLIGHT_SPLIT_FIELD as F,
  FLIGHT_SPLIT_TEXT,
  FlightSplitLinesSchema,
  saveFlightSplit,
  type FlightSplitSaveResult,
} from '../flight-split';

/**
 * Billing: "Split ticket cost" (build contract 2.1). One useActionState
 * action in the Addendum L3 shape. requireStaff() first; the database command
 * runs under the staff member's OWN session and decides who may save
 * (Accounts of the company without a Purchase, Flight or Visa role). Nothing
 * here logs amounts, reasons or names; database messages never reach the
 * browser.
 */

type Prev = DocumentActionResult<FlightSplitSaveResult> | null;
type Failure = Extract<DocumentActionResult<never>, { ok: false }>;

function fail(code: DocumentErrorCode | 'session', values?: Record<string, string>, field?: string, message?: string): Failure {
  return { ok: false, code, message: message ?? DOCUMENT_ERROR_TEXT[code], ...(field ? { field } : {}), ...(values ? { values } : {}) };
}

function failFrom(error: unknown, values: Record<string, string>): Failure {
  if (error instanceof DocumentCommandError && error.code) {
    const hint = error.hint ?? '';
    const wrongState = FLIGHT_SPLIT_TEXT.wrongState[hint];
    if (error.code === 'wrong_state' && wrongState) return fail('wrong_state', values, undefined, wrongState);
    return fail(error.code, values, error.code === 'invalid_input' ? hint || undefined : undefined);
  }
  throw new Error(DOCUMENT_UNKNOWN_OUTCOME_TEXT);
}

function str(formData: FormData, name: string, max: number): string | null {
  const value = formData.get(name);
  if (typeof value !== 'string') return null;
  const v = value.trim();
  return v === '' || v.length > max ? null : v;
}

/**
 * Fields: dealId (revalidation), batchId, lines (JSON array of
 * {billGroupId, costPaise, customerTotalPaise?}, whole paise as strings),
 * reason (10 to 300 characters), requestId.
 */
export async function saveFlightSplitAction(_prev: Prev, formData: FormData): Promise<DocumentActionResult<FlightSplitSaveResult>> {
  const staff = await requireStaff();
  // Issues batch 6: Accounts › Bills is closed while customer documents is Off (public.bills_area_open).
  if (await billsClosedRefusal(staff)) return fail('not_authorized');
  const values: Record<string, string> = {};
  for (const n of [F.lines, F.reason]) {
    const v = formData.get(n);
    if (typeof v === 'string') values[n] = v.slice(0, 4000);
  }
  const dealId = readUuid(formData, F.dealId);
  const batchId = readUuid(formData, F.batchId);
  const requestId = readUuid(formData, F.requestId);
  if (!batchId || !requestId) return fail('invalid_input', values);
  const reason = str(formData, F.reason, 300);
  if (!reason || reason.length < 10) return fail('invalid_input', values, F.reason);
  const rawLines = str(formData, F.lines, 4000);
  let parsedLines: unknown;
  try {
    parsedLines = rawLines === null ? null : JSON.parse(rawLines);
  } catch {
    parsedLines = null;
  }
  const lines = FlightSplitLinesSchema.safeParse(parsedLines);
  if (!lines.success) return fail('invalid_input', values, F.lines);
  try {
    const result = await saveFlightSplit(asRpcClient(staff.supabase), batchId, lines.data, reason, requestId);
    for (const path of DOCUMENT_PATHS) revalidatePath(path);
    if (dealId) revalidatePath(`/app/deals/${dealId}`);
    else revalidatePath('/app/deals/[id]', 'page');
    return { ok: true, data: result, message: FLIGHT_SPLIT_TEXT.saved };
  } catch (error) {
    return failFrom(error, values);
  }
}
