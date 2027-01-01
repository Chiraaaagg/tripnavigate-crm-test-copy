import 'server-only';
import { cache } from 'react';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { ApprovalsReadError, managerApprovalsDecided, managerApprovalsKept } from '../commands';
import type { DecidedApprovalsView, KeptApprovalsCounts, KeptApprovalsView } from '../contracts';
import { toDecidedApprovalsView, toKeptApprovalsCounts, toKeptApprovalsView } from '../dto';

/**
 * Manager · Approvals reads (DC5), under the staff member's own session. The
 * database decides who may read (an active branch Manager); every decision
 * command checks again and refuses a person's own request.
 */

function isRefusal(error: unknown): boolean {
  return error instanceof ApprovalsReadError && error.code === 'not_authorized';
}

/** The page: cost and fare rows plus the counts. A refusal (not a Manager) reads as nothing waiting. */
export async function loadKeptApprovals(staff: StaffContext): Promise<KeptApprovalsView> {
  try {
    return toKeptApprovalsView(await managerApprovalsKept(asRpcClient(staff.supabase)));
  } catch (error) {
    if (isRefusal(error)) {
      return {
        costsAboveBudget: [],
        flightFares: [],
        supplierPayments: [],
        counts: { costs: 0, fares: 0, cancellations: 0, changes: 0, supplierPayments: 0, total: 0 },
      };
    }
    throw new Error('Could not load approvals. Please retry.');
  }
}

/**
 * The menu badge and the Home row: the same counts the page shows. null when
 * the viewer is not a Manager (refused); throws when the read failed, so the
 * caller can show "not known" instead of a wrong zero. Cached per request:
 * the menu and Home share one read.
 */
export const loadManagerApprovalCounts = cache(async (staff: StaffContext): Promise<KeptApprovalsCounts | null> => {
  try {
    return toKeptApprovalsCounts(await managerApprovalsKept(asRpcClient(staff.supabase)));
  } catch (error) {
    if (isRefusal(error)) return null;
    throw new Error('Could not load approvals. Please retry.');
  }
});

/**
 * QU5: the Decided tab (manager_approvals_decided, last 30 days). A refusal
 * (not a Manager) reads as an empty list; any other failure throws, so the
 * page says the list could not be loaded.
 */
export async function loadDecidedApprovals(staff: StaffContext): Promise<DecidedApprovalsView> {
  let raw: unknown;
  try {
    raw = await managerApprovalsDecided(asRpcClient(staff.supabase), 30);
  } catch (error) {
    if (isRefusal(error)) return { days: 30, truncated: false, items: [] };
    throw new Error('Could not load approvals. Please retry.');
  }
  const view = toDecidedApprovalsView(raw);
  if (!view) throw new Error('Could not load approvals. Please retry.');
  return view;
}
