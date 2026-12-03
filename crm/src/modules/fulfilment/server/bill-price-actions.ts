'use server';

import { rupeesToPaise } from '@/lib/money';
import { SESSION_ENDED, staffForAction } from '@/modules/identity/server/session';
import {
  BILL_ERROR_TEXT,
  BILL_FIELD,
  BILL_HINTS,
  BILL_UNKNOWN_OUTCOME_TEXT,
  type BillActionResult,
  type BillErrorCode,
  type BillPriceSaveResult,
} from '../bill-groups';
import { BillCommandError, billFlightsSeparateSave, billGroupPriceSave } from '../bill-groups-commands';
import { asRpcClient } from '../commands';
import { readRowVersion, readUuid } from '../forms';
import { refreshAfterDraftSave } from './b11-results';

/**
 * Billing S1 (slice A): the Book now "Services billed separately" card
 * actions. Same shape as the Book now draft saves (server/book-now-actions.ts):
 * staffForAction() first (an ended session answers `session`), parse the form
 * (FIELD names only; never actor, entity, branch or ownership), run the
 * database command under the staff member's OWN session. The database
 * authorizes (never Purchase, Flight or Visa), checks the switch, validates,
 * audits and decides. Refusals carry BILL_ERROR_TEXT and, for invalid input,
 * the form fields named by the database hint. A failure the database did not
 * explain is rethrown as BILL_UNKNOWN_OUTCOME_TEXT (the save may have
 * committed). Signatures fit useActionState.
 */

type Prev<T> = BillActionResult<T> | null;

const SAVED = 'Saved.';
const GROUP_REF = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|new:(PKG|FLT|HTL|VIS|PPT|TRF|ACT)(:[0-9a-f-]{36})?)$/;

function fail(code: BillErrorCode, fields?: string[]): BillActionResult<never> {
  return { ok: false, code, message: BILL_ERROR_TEXT[code], ...(fields && fields.length > 0 ? { fields: [...new Set(fields)] } : {}) };
}

function failFrom(error: unknown): BillActionResult<never> {
  if (error instanceof BillCommandError && error.code) {
    const fields =
      error.code === 'invalid_input'
        ? [...new Set(error.hintKeys.map((k) => BILL_HINTS[k.replace(/\[\d+\].*$/, '').replace(/\..*$/, '')] ?? BILL_FIELD.sellingRupees))]
        : undefined;
    return fail(error.code, fields);
  }
  throw new Error(BILL_UNKNOWN_OUTCOME_TEXT);
}

function text(formData: FormData, name: string): string | undefined {
  const value = formData.get(name);
  return typeof value === 'string' ? value : undefined;
}

/** Saves (or, with an empty box, clears) the selling price of one separately billed service. */
export async function saveBillPriceAction(_prev: Prev<BillPriceSaveResult>, formData: FormData): Promise<BillActionResult<BillPriceSaveResult>> {
  const staff = await staffForAction();
  if (staff === SESSION_ENDED) return fail('session');
  const fields: string[] = [];
  const dealId = readUuid(formData, BILL_FIELD.dealId);
  const versionId = readUuid(formData, BILL_FIELD.versionId);
  const expectedRowVersion = readRowVersion(formData);
  const groupRef = (text(formData, BILL_FIELD.groupRef) ?? '').trim();
  // The Book now money rule (src/lib/money.ts): '' clears; 0 or more, up to 2 decimals, at most ₹999,999,999.99.
  const sellingPaise = rupeesToPaise(text(formData, BILL_FIELD.sellingRupees));
  if (!dealId) fields.push(BILL_FIELD.dealId);
  if (!versionId) fields.push(BILL_FIELD.versionId);
  if (expectedRowVersion === null) fields.push(BILL_FIELD.rowVersion);
  if (!GROUP_REF.test(groupRef)) fields.push(BILL_FIELD.groupRef);
  if (sellingPaise === undefined) fields.push(BILL_FIELD.sellingRupees);
  if (fields.length > 0 || !dealId || !versionId || expectedRowVersion === null || sellingPaise === undefined) {
    return fail('invalid_input', fields);
  }
  const rpc = asRpcClient(staff.supabase);
  try {
    const result = await billGroupPriceSave(rpc, { versionId, expectedRowVersion, groupRef, sellingPaise });
    refreshAfterDraftSave();
    return { ok: true, data: result, message: SAVED };
  } catch (error) {
    if (error instanceof BillCommandError && error.code === 'version_changed') refreshAfterDraftSave();
    return failFrom(error);
  }
}

/** "Each flight is a separate ticket booking": on (true) or off (false). */
export async function saveBillFlightsSeparateAction(
  _prev: Prev<BillPriceSaveResult>,
  formData: FormData,
): Promise<BillActionResult<BillPriceSaveResult>> {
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
    refreshAfterDraftSave();
    return { ok: true, data: result, message: SAVED };
  } catch (error) {
    if (error instanceof BillCommandError && error.code === 'version_changed') refreshAfterDraftSave();
    return failFrom(error);
  }
}
