import 'server-only';
import { z } from 'zod';
import type { StaffContext } from '@/modules/identity/server/session';

/**
 * Issues batch 6 (contract sections 7.3 and 10.6): "Deal completed", read
 * from public.deal_completion (migration 20261221000670) under the staff
 * member's own session. The read carries no money, so every reader of the
 * Deal gets it (desks included); anyone else gets null.
 *
 *   completed     every live service of the Deal has a task and every task
 *                 is done (Purchase: supplier confirmed), with no live change
 *                 request
 *   completedAt   when it last turned completed (null while open again)
 *   openServices  live services whose task work is not done
 *
 * A failure, an unknown id or a database without the function gives null:
 * the screen then shows no "Completed" chip, never a wrong one.
 */

export const DealCompletionSchema = z
  .object({
    completed: z.boolean(),
    completedAt: z.string().min(1).nullable(),
    openServices: z.number().int().nonnegative(),
  })
  .strict();
export type DealCompletion = z.infer<typeof DealCompletionSchema>;

type Staff = Pick<StaffContext, 'supabase'>;
type Rpc = { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { code?: string } | null }> };

/** Parses the read's result; null for anything that is not exactly the frozen shape. */
export function toDealCompletion(data: unknown): DealCompletion | null {
  const parsed = DealCompletionSchema.nullable().safeParse(data);
  return parsed.success ? parsed.data : null;
}

export async function loadDealCompletion(staff: Staff, dealId: string): Promise<DealCompletion | null> {
  const id = z.uuid().safeParse(dealId);
  if (!id.success) return null;
  try {
    const client = staff.supabase as unknown as Rpc;
    const { data, error } = await client.rpc('deal_completion', { p_deal_id: id.data });
    if (error) return null;
    return toDealCompletion(data);
  } catch {
    return null;
  }
}
