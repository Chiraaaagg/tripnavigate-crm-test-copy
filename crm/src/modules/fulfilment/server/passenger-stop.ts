import 'server-only';
import { BookingCommandError } from '../commands';
import { type BookingActionResult, PASSENGER_STOP_TEXT } from '../contracts';
import { FIELD } from '../forms';
import { fail } from './b11-results';

/**
 * Accepted passengers keep their row, passport details and ID files. The
 * database refuses a passenger save that would take one away and names the
 * draft in its hint: a change after confirmation (change_draft) or the fix of
 * a returned booking (fix_draft). This answers that refusal with its own
 * sentence. Any other error gives null, and the caller continues as before.
 */
export function passengerStopFailure(error: unknown): BookingActionResult<never> | null {
  if (!(error instanceof BookingCommandError) || error.code !== 'traveller_identity_locked') return null;
  const draft = (['change_draft', 'fix_draft'] as const).find((key) => error.hintKeys.includes(key));
  return draft ? fail('traveller_identity_locked', [FIELD.travellerName], PASSENGER_STOP_TEXT[draft]) : null;
}
