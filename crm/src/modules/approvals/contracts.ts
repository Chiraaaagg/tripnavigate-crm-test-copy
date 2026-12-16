import type { ManagerSupplierPaymentRow } from '@/modules/payment-approval/contracts';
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
 *
 * Payment approval (contract batch 3, 6.6 and 7.2; owner, 16 December 2026):
 * a fourth group "Supplier payments", shown second. The rows are the pending
 * Purchase payment requests (approval_flow) on Deals of the Manager's branch,
 * oldest first, at most 50; the viewer's own request is listed with
 * canDecide false and not counted. The Manager may approve on a Deal they
 * sell, never their own request.
 */

export type { ManagerCostAboveBudgetRow, ManagerFlightFareRow };

export type { ManagerSupplierPaymentRow } from '@/modules/payment-approval/contracts';

/** What the caller may decide now, per kind (own requests are not counted). */
export interface KeptApprovalsCounts {
  costs: number;
  fares: number;
  cancellations: number;
  changes: number;
  /**
   * PA: pending supplier payment requests the viewer may decide (own requests left out). Always set by the
   * read; optional in the type so counts written before PA (fixtures, older callers) still fit (read as 0).
   */
  supplierPayments?: number;
  /** The sum of the five: the menu badge, the Home row and the page heading. */
  total: number;
}

export interface KeptApprovalsView {
  /** At most 50 rows, oldest first; includes the viewer's own (canApprove false). */
  costsAboveBudget: ManagerCostAboveBudgetRow[];
  /** At most 50 rows, oldest first; includes rows the viewer may not decide (canApprove false). */
  flightFares: ManagerFlightFareRow[];
  /** PA: at most 50 rows, oldest first; includes the viewer's own (canDecide false). */
  supplierPayments: ManagerSupplierPaymentRow[];
  counts: KeptApprovalsCounts;
}

/** The four groups of the page, in the order they are shown (PA: supplier payments second, after costs). */
export type ApprovalGroupKey = 'costs' | 'supplier_payments' | 'cancellations' | 'changes';

export const APPROVAL_GROUP_ORDER: readonly ApprovalGroupKey[] = ['costs', 'supplier_payments', 'cancellations', 'changes'];

/** Group headings (prototype 80-manager.js GROUPS) and the words of the closing "Nothing waiting" line. */
export const APPROVAL_GROUP_TEXT: Record<ApprovalGroupKey, { title: string; nothing: string; headingId: string }> = {
  costs: { title: 'Costs above budget', nothing: 'costs above budget', headingId: 'ap-costs' },
  supplier_payments: { title: 'Supplier payments', nothing: 'supplier payments', headingId: 'ap-supplier-payments' },
  cancellations: { title: 'Trip cancellation charges', nothing: 'cancellation charges', headingId: 'ap-cancel' },
  changes: { title: 'Changes after confirmation', nothing: 'changes after confirmation', headingId: 'ap-changes' },
};

/** Waiting count of one group: costs and flight fares are one group. */
export function groupCount(counts: KeptApprovalsCounts, key: ApprovalGroupKey): number {
  if (key === 'costs') return counts.costs + counts.fares;
  if (key === 'supplier_payments') return counts.supplierPayments ?? 0;
  return key === 'cancellations' ? counts.cancellations : counts.changes;
}
