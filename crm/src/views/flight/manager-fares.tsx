import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import { formatIst } from '../deal-labels';
import type { DecisionAction } from '../accounts/supplier-forms';
import type { ApprovalRowInput } from '../purchase/manager-approval-forms';
import { FF } from './actions';
import { inr } from './format';
import type { ManagerFlightFareRow } from './types';

/*
 * Manager · Approvals: flight fares above budget (contract 11.1, B6), rows
 * from manager_approvals_kept().flightFares. Declutter DC5: the fares sit in
 * the "Costs above budget" table with hotel and service costs, one row per
 * request (Request · Deal · Amount · Decision) and the facts in Details. The
 * decision stays decideFlightFareApprovalAction with the same fields; the
 * database refuses the requester and the Deal's Flight colleague.
 */

/** Paise above the budget after these tickets; null when there is no budget or nothing above it. */
export function fareAboveBudgetPaise(r: Pick<ManagerFlightFareRow, 'projectedSupplierCostPaise' | 'budgetPaise'>): string | null {
  if (!r.budgetPaise) return null;
  try {
    const above = BigInt(r.projectedSupplierCostPaise) - BigInt(r.budgetPaise);
    return above > 0n ? above.toString() : null;
  } catch {
    return null;
  }
}

/** One fare request as a row of the "Costs above budget" table. */
export function fareApprovalRow(r: ManagerFlightFareRow, decideFares: DecisionAction): ApprovalRowInput {
  const titles = Array.isArray(r.flightTitles) ? r.flightTitles.join(' · ') : String(r.flightTitles);
  const above = fareAboveBudgetPaise(r);
  const asker = r.requestedByName ?? 'the Flight colleague';
  return {
    key: `fare-${r.approvalId}`,
    decidable: r.canApprove,
    recordName: `flight fares for ${r.dealReference}`,
    request: {
      title: 'Flight fares',
      href: `/app/flight/deals/${r.dealId}?tab=work`,
      sub: [titles, r.supplierName].filter(Boolean).join(' · '),
      raisedBy: r.requestedByName,
      raisedAt: r.requestedAt,
    },
    deal: { reference: r.dealReference, href: `/app/deals/${r.dealId}` },
    amount: { paise: r.batchSupplierCostPaise, lines: above ? [`${inr(above)} above budget`] : [] },
    decision: {
      action: decideFares,
      fields: { [FF.approvalId]: r.approvalId, [FF.expectedRowVersion]: r.rowVersion },
      decisionField: FF.decision,
      reasonField: FF.reason,
      requestIdField: FF.requestId,
      ret: {
        title: `Return the flight fares for ${r.dealReference}?`,
        effect: `They go back to ${asker} with your reason. The tickets are not confirmed with these fares.`,
        confirmLabel: 'Return to Flight',
      },
      disabledReason: r.canApprove ? null : 'You asked for these fares or work on this Deal’s flights, so another Manager decides.',
      noteOnApprove: false,
    },
    details: {
      title: `Flight fares · ${r.dealReference}`,
      description: `Flight fares above budget · ${inr(r.batchSupplierCostPaise)}`,
      body: (
        <SummaryList>
          <SummaryRow label="Deal">{r.dealReference}</SummaryRow>
          <SummaryRow label="Flights">{titles}</SummaryRow>
          <SummaryRow label="Supplier">{r.supplierName ?? 'Not recorded'}</SummaryRow>
          <SummaryRow label="These tickets" numeric>
            {inr(r.batchSupplierCostPaise)}
          </SummaryRow>
          <SummaryRow label="Flight cost after them" numeric>
            {inr(r.projectedSupplierCostPaise)}
          </SummaryRow>
          <SummaryRow label="Approved budget" numeric>
            {r.budgetPaise ? inr(r.budgetPaise) : 'Not set'}
          </SummaryRow>
          <SummaryRow label="Asked">
            {formatIst(r.requestedAt)}
            {r.requestedByName ? ` by ${r.requestedByName}` : ''}
          </SummaryRow>
        </SummaryList>
      ),
    },
  };
}
