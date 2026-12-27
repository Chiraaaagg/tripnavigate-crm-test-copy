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

/*
 * Issues batch 5 (QU5, contract-batch5-queues.md 4.4): the page has two tabs,
 * "To approve" (/app/approvals) and "Decided" (/app/approvals?view=decided),
 * and a Deal reference search (?q=) on both. `view` is the parameter name
 * because `?tab=refunds` is already used by old notice links; an unknown view
 * opens To approve.
 *
 * Decided is public.manager_approvals_decided(p_days)
 * (20261220000200_qu5_manager_approvals_decided.sql): decisions on the
 * Manager's branches in the last 30 days, newest first, at most 200. No
 * amounts, supplier names, reasons or bank details.
 */

export type ApprovalsView = 'to_approve' | 'decided';

export type DecidedKind = 'cost' | 'fare' | 'cancellation' | 'change' | 'supplier_payment';

export const DECIDED_KINDS = ['cost', 'fare', 'cancellation', 'change', 'supplier_payment'] as const satisfies readonly DecidedKind[];

export interface DecidedApprovalRow {
  kind: DecidedKind;
  id: string;
  dealId: string;
  dealReference: string;
  title: string;
  refNo: string | null;
  decision: 'approved' | 'returned';
  decidedAt: string;
  decidedByName: string | null;
  decidedByYou: boolean;
  raisedByName: string | null;
  raisedByYou: boolean;
  taskId: string | null;
}

export interface DecidedApprovalsView {
  days: number;
  truncated: boolean;
  items: DecidedApprovalRow[];
}

export const DECIDED_KIND_LABEL: Record<DecidedKind, string> = {
  cost: 'Cost above budget',
  fare: 'Flight fares',
  cancellation: 'Trip cancellation charges',
  change: 'Change after confirmation',
  supplier_payment: 'Supplier payment',
};

/** The longest Deal reference search kept from the address (characters). */
export const APPROVALS_SEARCH_MAX = 60;

/** `?view=`: 'decided' opens Decided; anything else (absent, unknown, a list) opens To approve. */
export function parseApprovalsView(raw: unknown): ApprovalsView {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v === 'decided' ? 'decided' : 'to_approve';
}

/** The address of one tab, keeping the search. */
export function approvalsHref(view: ApprovalsView, q = ''): string {
  const params = new URLSearchParams();
  if (view === 'decided') params.set('view', 'decided');
  if (q) params.set('q', q);
  const query = params.toString();
  return query ? `/app/approvals?${query}` : '/app/approvals';
}

/** QU5 (contract 5.2): the "Waiting on" words under each To approve row's request, in every group. */
export const WAITING_ON_TEXT = { you: 'Waiting on: you', other: 'Waiting on: another Manager' } as const;

/** QU5: the "Waiting on" words of a To approve row (the viewer may decide it, or another Manager does). */
export function waitingOnText(decidable: boolean): string {
  return decidable ? WAITING_ON_TEXT.you : WAITING_ON_TEXT.other;
}
