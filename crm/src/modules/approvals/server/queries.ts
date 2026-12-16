import 'server-only';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { ApprovalsReadError, managerApprovalsKept } from '../commands';
import type { KeptApprovalsCounts, KeptApprovalsView } from '../contracts';
import { toKeptApprovalsCounts, toKeptApprovalsView } from '../dto';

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
 * caller can show "not known" instead of a wrong zero.
 */
export async function loadManagerApprovalCounts(staff: StaffContext): Promise<KeptApprovalsCounts | null> {
  try {
    return toKeptApprovalsCounts(await managerApprovalsKept(asRpcClient(staff.supabase)));
  } catch (error) {
    if (isRefusal(error)) return null;
    throw new Error('Could not load approvals. Please retry.');
  }
}
