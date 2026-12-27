import type { Metadata } from 'next';
import { APPROVALS_SEARCH_MAX, parseApprovalsView, type DecidedApprovalsView } from '@/modules/approvals/contracts';
import { loadDecidedApprovals, loadKeptApprovals } from '@/modules/approvals/server/queries';
import { decideChangeAction } from '@/modules/booking-changes/server/actions';
import type { ServiceRemovalCharges } from '@/modules/booking-changes/dto';
import { loadChangeRequests, loadChangeReview, loadServiceRemovalCharges } from '@/modules/booking-changes/server/queries';
import { decideFlightFareApprovalAction } from '@/modules/flight/server/money-actions';
import { requireStaff } from '@/modules/identity/server/session';
import { decideSupplierPaymentAction } from '@/modules/payment-approval/server/actions';
import { loadSupplierPaymentCounts } from '@/modules/payment-approval/server/queries';
import { approveOverBudgetAction, decideCancellationAction } from '@/modules/procurement/server/actions';
import { loadManagerCancellations } from '@/modules/procurement/server/queries';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { changeRequestsPageView, changeReviewView, removalChargesView } from '@/views/booking-changes/adapt';
import type { ChangeRequestListRow, ChangeReviewView, RemovalChargesView } from '@/views/booking-changes/types';
import { parseQueueSearch } from '@/views/department/queue-show';
import { ApprovalsNotForYouView, ManagerApprovalsPage } from '@/views/purchase/manager-approvals';

export const metadata: Metadata = { title: 'Approvals' };

/**
 * Manager · Approvals, declutter DC5 (owner, 3 December 2026). Three kinds
 * only: costs above budget (hotel and service costs and flight fares), trip
 * cancellation charges and changes after confirmation. The cost and fare rows
 * and every count come from manager_approvals_kept()
 * (20261214000500_dc_manager_approvals_narrow.sql); the cancellation and
 * change rows keep their own reads. The page no longer reads supplier
 * payments, funding, refunds, write-offs, rate contracts, bank details or
 * suppliers to verify. Every decision command re-checks the role and refuses
 * the person's own request.
 *
 * Payment approval (contract batch 3, section 8.2): the pending supplier
 * payment requests come with the same read (kept.supplierPayments); the
 * switch state comes from supplier_payment_counts() so the group is named
 * only while approval is On. A failed counts read only hides the empty group.
 *
 * Issues batch 5 (QU5, contract 4.4): two tabs. `/app/approvals` = To approve
 * (the reads above); `/app/approvals?view=decided` = Decided (only
 * manager_approvals_decided; the To approve tab shows no count there). `?q=` searches
 * the Deal reference on both (trimmed, at most 60 characters). An unknown
 * `view` opens To approve; `?tab=` is ignored as before.
 */
export default async function ApprovalsRoute({ searchParams }: { searchParams: Promise<{ view?: string | string[]; q?: string | string[] }> }) {
  const staff = await requireStaff();
  if (!staff.memberships.some((m) => m.roleCode === 'manager')) {
    return <ApprovalsNotForYouView />;
  }
  const sp = await searchParams;
  const view = parseApprovalsView(sp.view);
  const q = parseQueueSearch(sp.q).slice(0, APPROVALS_SEARCH_MAX).trim();
  if (view === 'decided') {
    // Decided reads only its own list; the To approve tab then shows no count (never a guessed one).
    const decided = await loadDecidedApprovals(staff).catch((): DecidedApprovalsView | 'error' => 'error');
    return (
      <ManagerApprovalsPage
        view="decided"
        q={q}
        decided={decided}
        counts={{ costs: 0, fares: 0, cancellations: 0, changes: 0, supplierPayments: 0, total: 0 }}
        costs={[]}
        fares={[]}
        cancellations={[]}
        changes={[]}
        actions={{
          approveCost: approveOverBudgetAction as unknown as DecisionAction,
          decideFares: decideFlightFareApprovalAction as unknown as DecisionAction,
          decideCancellation: decideCancellationAction as unknown as DecisionAction,
          decideChange: decideChangeAction as unknown as DecisionAction,
          decideSupplierPayment: decideSupplierPaymentAction as unknown as DecisionAction,
        }}
      />
    );
  }
  const [kept, cancellations, changeRequests, paCounts] = await Promise.all([
    loadKeptApprovals(staff),
    loadManagerCancellations(staff).catch(() => 'error' as const),
    // Accounts phase 3 (contract 10.5 R-G2 preset to_approve): change requests waiting for this Manager.
    loadChangeRequests(staff, { preset: 'to_approve' }, null).catch(() => 'error' as const),
    loadSupplierPaymentCounts(staff).catch(() => null),
  ]);
  // Contract 11.3 R-H1: the supplier charges of each booked removal; addendum O2 (R-H2): the old and new booking side by side.
  const [removalCharges, changeReviews] = await Promise.all([removalChargesFor(staff, changeRequests), changeReviewsFor(staff, changeRequests)]);
  const changes: ChangeRequestListRow[] | 'error' =
    changeRequests === 'error'
      ? 'error'
      : changeRequests === null
        ? []
        : changeRequestsPageView(changeRequests).items.map((r) => {
            const c = removalCharges.raw[r.id];
            return c ? { ...r, removalRoute: c.removalRoute, customerChargePaise: c.customerChargePaise, chargesComplete: c.complete } : r;
          });
  return (
    <ManagerApprovalsPage
      counts={kept.counts}
      costs={kept.costsAboveBudget}
      fares={kept.flightFares}
      cancellations={cancellations}
      changes={changes}
      changeReviews={changeReviews}
      removalCharges={removalCharges.views}
      supplierPayments={kept.supplierPayments}
      supplierPaymentsOn={paCounts?.approvalOn ?? false}
      view="to_approve"
      q={q}
      actions={{
        approveCost: approveOverBudgetAction as unknown as DecisionAction,
        decideFares: decideFlightFareApprovalAction as unknown as DecisionAction,
        decideCancellation: decideCancellationAction as unknown as DecisionAction,
        decideChange: decideChangeAction as unknown as DecisionAction,
        decideSupplierPayment: decideSupplierPaymentAction as unknown as DecisionAction,
      }}
    />
  );
}

type Staff = Awaited<ReturnType<typeof requireStaff>>;
type ChangePage = Awaited<ReturnType<typeof loadChangeRequests>> | 'error';

async function removalChargesFor(staff: Staff, page: ChangePage) {
  const raw: Record<string, ServiceRemovalCharges> = {};
  const views: Record<string, RemovalChargesView | 'error'> = {};
  if (page === 'error' || page === null) return { raw, views };
  const removals = page.items.filter((r) => r.kind === 'remove_service');
  await Promise.all(
    removals.map(async (r) => {
      const c = await loadServiceRemovalCharges(staff, r.id).catch(() => 'error' as const);
      if (c === 'error') views[r.id] = 'error';
      else if (c) {
        raw[r.id] = c;
        if (c.removalRoute === 'cancellation') views[r.id] = removalChargesView(c);
      }
    }),
  );
  return { raw, views };
}

/** Addendum O2: the side-by-side review of each waiting request (an unreadable one blocks its Approve button). */
async function changeReviewsFor(staff: Staff, page: ChangePage) {
  const views: Record<string, ChangeReviewView | 'error'> = {};
  if (page === 'error' || page === null) return views;
  await Promise.all(
    page.items
      .filter((r) => r.status === 'requested')
      .map(async (r) => {
        const v = await loadChangeReview(staff, r.id).catch(() => 'error' as const);
        if (v === 'error') views[r.id] = 'error';
        else if (v) views[r.id] = changeReviewView(v);
      }),
  );
  return views;
}
