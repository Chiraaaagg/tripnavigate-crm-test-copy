'use server';

import { revalidatePath } from 'next/cache';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { readUuid } from '@/modules/fulfilment/forms';
import { requireStaff } from '@/modules/identity/server/session';
import { DocumentCommandError } from '../commands';
import { BILL_PILOT_EMPTY_TEXT, BILL_PILOT_MAX_BRANCHES, setBillPilotBranches } from '../bill-settings';
import {
  DOCUMENT_DONE_TEXT,
  DOCUMENT_ERROR_TEXT,
  DOCUMENT_FIELD as F,
  DOCUMENT_PATHS,
  DOCUMENT_UNKNOWN_OUTCOME_TEXT,
  type BillPilotBranchesResult,
  type DocumentActionResult,
  type DocumentErrorCode,
} from '../contracts';

/**
 * Billing (release 2), S0: the billing pilot branches of Settings > Accounts
 * ("Bills" area; build contract 1.1; ported by issues batch 6 as migration
 * 20261221000410). Issues batch 6 (contract D7) drops the "Services billed
 * separately" action: price per service is the workflow switch service_prices
 * on Settings > Features (settings/server/actions.ts). Same shape as
 * setAutoBillsAction (server/actions.ts): requireStaff() first; read the form
 * (never the actor); run the database command under the staff member's OWN
 * session; frozen wording only. Finance policy managers only: the database
 * refuses everyone else. It is a finance setting, so the reason is required
 * (10 to 500 characters), as for every Settings > Accounts switch.
 */

type Prev<T> = DocumentActionResult<T> | null;
type Failure = Extract<DocumentActionResult<never>, { ok: false }>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(code: DocumentErrorCode | 'session', values?: Record<string, string>, field?: string, message?: string): Failure {
  return { ok: false, code, message: message ?? DOCUMENT_ERROR_TEXT[code], ...(field ? { field } : {}), ...(values ? { values } : {}) };
}

/** Known refusals become frozen text; anything else is rethrown without detail. */
function failFrom(error: unknown, values?: Record<string, string>): Failure {
  if (error instanceof DocumentCommandError && error.code) {
    const hint = error.hint ?? '';
    if (error.code === 'wrong_state' && hint === F.branchIds) return fail('wrong_state', values, F.branchIds, BILL_PILOT_EMPTY_TEXT);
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

function readReason(formData: FormData): string | null {
  const reason = str(formData, F.reason, 500);
  return reason && reason.length >= 10 ? reason : null;
}

function typedReason(formData: FormData): Record<string, string> {
  const v = formData.get(F.reason);
  return typeof v === 'string' ? { [F.reason]: v.slice(0, 600) } : {};
}

/** Every branchIds value: a uuid, no duplicate, at most 50 (null when any value fails). An empty list empties the pilot. */
function readBranchIds(formData: FormData): string[] | null {
  const raw = formData.getAll(F.branchIds);
  if (raw.length > BILL_PILOT_MAX_BRANCHES) return null;
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') return null;
    const id = value.trim().toLowerCase();
    if (!UUID.test(id) || ids.includes(id)) return null;
    ids.push(id);
  }
  return ids;
}

function revalidateBillSettings(): void {
  revalidatePath('/app/admin/accounts');
  for (const path of DOCUMENT_PATHS) revalidatePath(path);
}

/** Fields: entityId, branchIds (one value per branch; none = empty list), reason. The billing pilot branches. */
export async function setBillPilotBranchesAction(_prev: Prev<BillPilotBranchesResult>, formData: FormData): Promise<DocumentActionResult<BillPilotBranchesResult>> {
  const staff = await requireStaff();
  const values = typedReason(formData);
  const entityId = readUuid(formData, F.entityId);
  if (!entityId) return fail('invalid_input', values);
  const branchIds = readBranchIds(formData);
  if (!branchIds) return fail('invalid_input', values, F.branchIds);
  const reason = readReason(formData);
  if (!reason) return fail('invalid_input', values, F.reason);
  try {
    const result = await setBillPilotBranches(asRpcClient(staff.supabase), entityId, branchIds, reason);
    revalidateBillSettings();
    revalidatePath('/app/deals/[id]', 'page');
    return { ok: true, data: result, message: result.changed ? DOCUMENT_DONE_TEXT.switched : DOCUMENT_DONE_TEXT.existing };
  } catch (error) {
    return failFrom(error, values);
  }
}
