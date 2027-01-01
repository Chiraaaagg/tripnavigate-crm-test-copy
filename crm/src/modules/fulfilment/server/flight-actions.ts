'use server';

import { refresh } from 'next/cache';
import { requireStaff } from '@/modules/identity/server/session';
import { asRpcClient, BookingCommandError, flightTaskClaim } from '../commands';
import { type BookingActionResult, type BookingErrorCode, type ClaimTaskResult, ERROR_TEXT, UNKNOWN_OUTCOME_TEXT } from '../contracts';
import { FIELD, readUuid } from '../forms';

/**
 * Flight queue command (mirror of claimPurchaseTaskAction). Session gate
 * first, then the database command under the staff member's own session.
 * Signature fits useActionState: (previous result | null, FormData).
 *
 * Flight build (20261201000110, D1): flight_task_claim now takes the whole
 * flight group of the task's Deal (one Flight person per Deal); the new
 * screens call claimFlightGroupAction in src/modules/flight/server/actions.ts.
 */

function fail(code: BookingErrorCode | 'session'): BookingActionResult<never> {
  return { ok: false, code, message: ERROR_TEXT[code] };
}

function failFrom(error: unknown): BookingActionResult<never> {
  if (error instanceof BookingCommandError && error.code) return fail(error.code);
  // The command may have committed before the failure: never claim "nothing changed".
  throw new Error(UNKNOWN_OUTCOME_TEXT);
}

/** Shows the person their own change; see refreshAfterChange in actions.ts (same folder) for why this is refresh(). */
function refreshAfterChange(): void {
  refresh();
}

export async function claimFlightTaskAction(
  _prev: BookingActionResult<ClaimTaskResult> | null,
  formData: FormData,
): Promise<BookingActionResult<ClaimTaskResult>> {
  const staff = await requireStaff();
  const taskId = readUuid(formData, FIELD.taskId);
  if (!taskId) return fail('invalid_input');
  try {
    const result = await flightTaskClaim(asRpcClient(staff.supabase), taskId);
    refreshAfterChange();
    return {
      ok: true,
      data: result,
      message: result.alreadyYours
        ? 'These flights are already yours.'
        : 'You have taken the flights of this Deal. They are now in progress. No ticket is issued yet.',
    };
  } catch (error) {
    if (error instanceof BookingCommandError && error.code === 'task_conflict') refreshAfterChange();
    return failFrom(error);
  }
}
