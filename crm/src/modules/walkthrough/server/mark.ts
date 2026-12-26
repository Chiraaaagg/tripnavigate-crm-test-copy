import 'server-only';
import { z } from 'zod';
import { type RpcError, asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { type MarkTourErrorCode, type MarkTourResult, TOUR_KEYS, TOUR_STATES } from '../contracts';
import { toursFor } from '../resolve';
import { TOURS } from '../tours';

/*
 * Marking a tour (done, skipped, later) for the signed-in person: one call of
 * public.walkthrough_mark under their OWN session (the database writes only
 * the caller's row). Before the call, the input must name a tour this person
 * holds by the roles of their session and that tour's current version, so a
 * forged post cannot store another tour or a future version that would hide
 * a later change. Never throws.
 */

const InputSchema = z.strictObject({
  tourKey: z.enum(TOUR_KEYS),
  tourVersion: z.number().int(),
  state: z.enum(TOUR_STATES),
});

const ReplySchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), state: z.enum(TOUR_STATES) }),
  z.object({ status: z.literal('switched_off') }),
]);

const FUNCTION_MISSING_STATES = new Set(['PGRST202', '42883']);

export function mapMarkError(error: RpcError): MarkTourErrorCode {
  const state = error.code ?? '';
  if (FUNCTION_MISSING_STATES.has(state)) return 'not_installed';
  if (state === '42501') return 'not_authorized';
  if (state === '22023') return 'invalid_input';
  return 'unexpected';
}

/** The checks before the database call: a tour of this person's roles, at its current version. Null when the input is not acceptable. */
export function acceptMarkInput(staff: Pick<StaffContext, 'access'>, raw: unknown): z.infer<typeof InputSchema> | null {
  const parsed = InputSchema.safeParse(raw);
  if (!parsed.success) return null;
  const held = toursFor(staff.access.memberships.map((m) => m.roleCode));
  if (!held.includes(parsed.data.tourKey)) return null;
  if (parsed.data.tourVersion !== TOURS[parsed.data.tourKey].version) return null;
  return parsed.data;
}

export async function markTour(staff: Pick<StaffContext, 'supabase' | 'access'>, raw: unknown): Promise<MarkTourResult> {
  const input = acceptMarkInput(staff, raw);
  if (!input) return { ok: false, code: 'invalid_input' };
  try {
    const { data, error } = await asRpcClient(staff.supabase).rpc('walkthrough_mark', {
      p_tour_key: input.tourKey,
      p_tour_version: input.tourVersion,
      p_state: input.state,
    });
    if (error) return { ok: false, code: mapMarkError(error) };
    const reply = ReplySchema.safeParse(data);
    if (!reply.success) return { ok: false, code: 'unexpected' };
    if (reply.data.status === 'switched_off') return { ok: false, code: 'switched_off' };
    // The stored state: 'later' after an earlier 'done' or 'skipped' keeps that state (no change).
    return { ok: true, state: reply.data.state };
  } catch {
    return { ok: false, code: 'unexpected' };
  }
}
