'use server';

import { SESSION_ENDED, staffForAction } from '@/modules/identity/server/session';
import {
  BILL_ERROR_TEXT,
  BILL_FIELD,
  BILL_HINTS,
  BILL_UNKNOWN_OUTCOME_TEXT,
  type BillActionResult,
  type BillErrorCode,
  type BillFlightsSaveResult,
} from '../bill-groups';
import { BillCommandError, billFlightsSeparateSave } from '../bill-groups-commands';
import { asRpcClient } from '../commands';
import { readRowVersion, readUuid } from '../forms';
import { refreshAfterDraftSave } from './b11-results';

/**
 * Bills per service (issues batch 6): the action of the Book now tick "Each
 * flight is a separate ticket booking". Ported from the billing branch and
 * reduced to the tick (the price box action is gone, contract D8). Same shape
 * as the Book now draft saves: staffForAction() first (an ended session
 * answers `session`), parse the form (FIELD names only; never actor, entity,
 * branch or ownership), run the database command under the staff member's
 * OWN session. The database authorizes (never Purchase, Flight or Visa),
 * validates, audits and decides. A failure the database did not explain is
 * rethrown as BILL_UNKNOWN_OUTCOME_TEXT (the save may have committed).
 * Signature fits useActionState.
 */

type Prev<T> = BillActionResult<T> | null;

const SAVED = 'Saved.';

function fail(code: BillErrorCode, fields?: string[]): BillActionResult<never> {
  return { ok: false, code, message: BILL_ERROR_TEXT[code], ...(fields && fields.length > 0 ? { fields: [...new Set(fields)] } : {}) };
}

function failFrom(error: unknown): BillActionResult<never> {
  if (error instanceof BillCommandError && error.code) {
    const fields =
      error.code === 'invalid_input'
        ? [...new Set(error.hintKeys.map((k) => BILL_HINTS[k.replace(/\[\d+\].*$/, '').replace(/\..*$/, '')] ?? BILL_FIELD.flightsSeparate))]
        : undefined;
    return fail(error.code, fields);
  }
  throw new Error(BILL_UNKNOWN_OUTCOME_TEXT);
}

function text(formData: FormData, name: string): string | undefined {
  const value = formData.get(name);
  return typeof value === 'string' ? value : undefined;
}

/** "Each flight is a separate ticket booking": on (true) or off (false). */
export async function saveBillFlightsSeparateAction(
  _prev: Prev<BillFlightsSaveResult>,
  formData: FormData,
): Promise<BillActionResult<BillFlightsSaveResult>> {
  const staff = await staffForAction();
  if (staff === SESSION_ENDED) return fail('session');
  const fields: string[] = [];
  const dealId = readUuid(formData, BILL_FIELD.dealId);
  const versionId = readUuid(formData, BILL_FIELD.versionId);
  const expectedRowVersion = readRowVersion(formData);
  const raw = (text(formData, BILL_FIELD.flightsSeparate) ?? '').trim();
  if (!dealId) fields.push(BILL_FIELD.dealId);
  if (!versionId) fields.push(BILL_FIELD.versionId);
  if (expectedRowVersion === null) fields.push(BILL_FIELD.rowVersion);
  if (raw !== 'true' && raw !== 'false') fields.push(BILL_FIELD.flightsSeparate);
  if (fields.length > 0 || !dealId || !versionId || expectedRowVersion === null) return fail('invalid_input', fields);
  const rpc = asRpcClient(staff.supabase);
  try {
    const result = await billFlightsSeparateSave(rpc, { versionId, expectedRowVersion, separate: raw === 'true' });
    refreshAfterDraftSave('keep_menu_counts');
    return { ok: true, data: result, message: SAVED };
  } catch (error) {
    if (error instanceof BillCommandError && error.code === 'version_changed') refreshAfterDraftSave();
    return failFrom(error);
  }
}
