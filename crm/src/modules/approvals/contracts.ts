import type { ManagerCostAboveBudgetRow, ManagerFlightFareRow } from '@/modules/supplier-money/contracts';

/*
 * Manager · Approvals, declutter (DC5, build contract section 6.1). The page
 * keeps three kinds only: costs above budget (hotel and service costs and
 * flight fares together), trip cancellation charges and changes after
 * confirmation. Supplier payments, company funding, refunds, write-offs, rate
 * contracts, bank details and supplier checks are no longer read or counted.
 *
 * The read is public.manager_approvals_kept()
 * (20261214000500_dc_manager_approvals_narrow.sql): the cost and fare rows
 * with exactly the item shape of public.manager_approvals(), plus the counts
 * the caller may decide (own requests left out). The cancellation and change
 * rows keep their own reads (loadManagerCancellations, loadChangeRequests);
 * only their counts come from here, so the menu badge, the Home row and the
 * page show one number.
 */

export type { ManagerCostAboveBudgetRow, ManagerFlightFareRow };

/** What the caller may decide now, per kind (own requests are not counted). */
export interface KeptApprovalsCounts {
  costs: number;
  fares: number;
  cancellations: number;
  changes: number;
  /** The sum of the four: the menu badge, the Home row and the page heading. */
  total: number;
}

export interface KeptApprovalsView {
  /** At most 50 rows, oldest first; includes the viewer's own (canApprove false). */
  costsAboveBudget: ManagerCostAboveBudgetRow[];
  /** At most 50 rows, oldest first; includes rows the viewer may not decide (canApprove false). */
  flightFares: ManagerFlightFareRow[];
  counts: KeptApprovalsCounts;
}

/** The three groups of the page, in the order they are shown. */
export type ApprovalGroupKey = 'costs' | 'cancellations' | 'changes';

export const APPROVAL_GROUP_ORDER: readonly ApprovalGroupKey[] = ['costs', 'cancellations', 'changes'];

/** Group headings (prototype 80-manager.js GROUPS) and the words of the closing "Nothing waiting" line. */
export const APPROVAL_GROUP_TEXT: Record<ApprovalGroupKey, { title: string; nothing: string; headingId: string }> = {
  costs: { title: 'Costs above budget', nothing: 'costs above budget', headingId: 'ap-costs' },
  cancellations: { title: 'Trip cancellation charges', nothing: 'cancellation charges', headingId: 'ap-cancel' },
  changes: { title: 'Changes after confirmation', nothing: 'changes after confirmation', headingId: 'ap-changes' },
};

/** Waiting count of one group: costs and flight fares are one group. */
export function groupCount(counts: KeptApprovalsCounts, key: ApprovalGroupKey): number {
  if (key === 'costs') return counts.costs + counts.fares;
  return key === 'cancellations' ? counts.cancellations : counts.changes;
}
