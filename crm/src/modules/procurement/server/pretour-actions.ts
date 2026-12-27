'use server';

import { revalidatePath } from 'next/cache';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { requireStaff } from '@/modules/identity/server/session';
import { PROCUREMENT_UNKNOWN_OUTCOME_TEXT } from '../contracts';
import { PretourCommandError, pretourDriverSave, pretourReconfirm } from '../pretour-commands';
import {
  type PretourActionResult,
  parsePretourDriverForm,
  parsePretourReconfirmForm,
  pretourFieldError,
  pretourFormValues,
  pretourRefusal,
  pretourSavedMessage,
} from '../pretour-forms';

/**
 * Pre-tour checks (issues batch 2, PU2, item 21). Pattern of
 * recordRateRequestAction: requireStaff(); parse the form (never the actor,
 * company, Deal or kind); run the database command under the staff member's
 * OWN session, which authorizes (the task holder, or the branch Manager once
 * the holder has left) and writes the audit row in the same transaction. No
 * privileged client. Database messages never reach the browser; nothing here
 * logs a driver name, mobile, vehicle number, hotel contact or note. Every
 * refusal returns what was typed, so the card keeps it.
 */

type Prev = PretourActionResult | null;
type Failure = Extract<PretourActionResult, { ok: false }>;

/** A refusal by the database, mapped to the section 5.6 message; an unexplained failure is rethrown (it may have committed). */
function refusedFrom(error: unknown, values: Record<string, string>): Failure {
  if (error instanceof PretourCommandError && error.code && error.code !== 'missing') {
    const { message, field } = pretourRefusal(error.code, error.hint);
    return { ok: false, code: error.code, message, values, ...(field ? { field } : {}) };
  }
  throw new Error(PROCUREMENT_UNKNOWN_OUTCOME_TEXT);
}

function revalidateTask(taskId: string): void {
  revalidatePath(`/app/purchase/${taskId}`);
  revalidatePath('/app/purchase');
  revalidatePath('/app');
  revalidatePath('/app/deals/[id]', 'page');
}

/** "Mark as reconfirmed" (hotel). Fields: taskId, rowVersion, requestId, confirmedWith, note. */
export async function reconfirmPretourAction(_prev: Prev, formData: FormData): Promise<PretourActionResult> {
  const staff = await requireStaff();
  const values = pretourFormValues(formData, 'hotel_reconfirm');
  const parsed = parsePretourReconfirmForm(formData);
  if (!parsed.ok) {
    if (parsed.field) return { ok: false, code: 'invalid_input', message: pretourFieldError(parsed.field), field: parsed.field, values };
    return { ok: false, code: 'invalid_input', ...pretourRefusal('invalid_input', null), values };
  }
  let saved;
  try {
    saved = await pretourReconfirm(asRpcClient(staff.supabase), parsed.value);
  } catch (error) {
    return refusedFrom(error, values);
  }
  revalidateTask(parsed.value.taskId);
  return { ok: true, data: saved, message: pretourSavedMessage('hotel_reconfirm') };
}

/** "Save driver details" (transfer). Fields: taskId, rowVersion, requestId, driverName, driverMobile, vehicleNumber, note. */
export async function savePretourDriverAction(_prev: Prev, formData: FormData): Promise<PretourActionResult> {
  const staff = await requireStaff();
  const values = pretourFormValues(formData, 'driver_details');
  const parsed = parsePretourDriverForm(formData);
  if (!parsed.ok) {
    if (parsed.field) return { ok: false, code: 'invalid_input', message: pretourFieldError(parsed.field), field: parsed.field, values };
    return { ok: false, code: 'invalid_input', ...pretourRefusal('invalid_input', null), values };
  }
  let saved;
  try {
    saved = await pretourDriverSave(asRpcClient(staff.supabase), parsed.value);
  } catch (error) {
    return refusedFrom(error, values);
  }
  revalidateTask(parsed.value.taskId);
  return { ok: true, data: saved, message: pretourSavedMessage('driver_details') };
}
