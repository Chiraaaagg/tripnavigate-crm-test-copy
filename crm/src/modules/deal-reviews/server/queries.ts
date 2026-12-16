import 'server-only';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { dealGoogleReviewGet, GoogleReviewCommandError } from '../commands';
import type { GoogleReviewDTO } from '../contracts';
import { toGoogleReviewDTO } from '../dto';

type Staff = Pick<StaffContext, 'supabase'>;

/**
 * The Google review line of the Deal Overview (contract 4.7), under the staff
 * member's own session. null = the line is not shown: the database returned
 * null (not allowed to read, or no confirmed booking), or the read failed. A
 * failure is logged by command and SQLSTATE only, never with the link.
 */
export async function loadDealGoogleReview(staff: Staff, dealId: string): Promise<GoogleReviewDTO | null> {
  try {
    const row = await dealGoogleReviewGet(asRpcClient(staff.supabase), dealId);
    return row ? toGoogleReviewDTO(row) : null;
  } catch (error) {
    const detail = error instanceof GoogleReviewCommandError ? `${error.code}${error.sqlState ? ` ${error.sqlState}` : ''}` : error instanceof Error ? error.name : typeof error;
    console.warn('[deal-reviews] deal_google_review_get failed:', detail);
    return null;
  }
}
