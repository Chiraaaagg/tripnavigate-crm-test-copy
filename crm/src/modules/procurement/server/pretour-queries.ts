import 'server-only';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import type { DealPretourRow, PretourDetail } from '../contracts';
import { dealPretourChecks, PretourCommandError, purchasePretourGet } from '../pretour-commands';

/**
 * Pre-tour check reads (issues batch 2, PU2, item 21), under the staff
 * member's own session. The database decides who may read: Purchase of the
 * company, the Deal's branch Manager and the Deal's Sales person. A task
 * without a check, a refusal, or a database without these functions (the
 * deploy window) gives null or []: the page leaves the card or the line out.
 */

type Staff = Pick<StaffContext, 'supabase'>;

const quiet = (error: unknown) =>
  error instanceof PretourCommandError && (error.code === 'not_authorized' || error.code === 'missing');

/** The Work tab's card. null: no check applies or not readable. 'error': the read failed (the page shows its own notice). */
export async function loadPretour(staff: Staff, taskId: string): Promise<PretourDetail | null | 'error'> {
  try {
    return await purchasePretourGet(asRpcClient(staff.supabase), taskId);
  } catch (error) {
    return quiet(error) ? null : 'error';
  }
}

/** The Deal page's Services tab lines (the Deal's Sales person and branch Manager); [] otherwise or on any failure. */
export async function loadDealPretour(staff: Staff, dealId: string): Promise<DealPretourRow[]> {
  try {
    return await dealPretourChecks(asRpcClient(staff.supabase), dealId);
  } catch {
    return [];
  }
}
