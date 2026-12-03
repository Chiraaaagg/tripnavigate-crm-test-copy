import type { KeptApprovalsRecord } from './commands';
import type { KeptApprovalsCounts, KeptApprovalsView } from './contracts';

/** DTO allowlist: only the keys the page shows (the schema already strips unknown keys). */
export function toKeptApprovalsView(r: KeptApprovalsRecord): KeptApprovalsView {
  return {
    costsAboveBudget: r.costsAboveBudget.map((c) => ({
      taskId: c.taskId,
      dealReference: c.dealReference,
      serviceTitle: c.serviceTitle,
      supplierName: c.supplierName,
      versionNo: c.versionNo,
      amountPaise: c.amountPaise,
      budgetPaise: c.budgetPaise,
      proposedAt: c.proposedAt,
      proposedByName: c.proposedByName,
      canApprove: c.canApprove,
      contractState: c.contractState,
      contractTotalPaise: c.contractTotalPaise,
      contractDeviationReason: c.contractDeviationReason,
    })),
    flightFares: r.flightFares.map((f) => ({
      approvalId: f.approvalId,
      dealId: f.dealId,
      dealReference: f.dealReference,
      flightTitles: [...f.flightTitles],
      supplierName: f.supplierName,
      batchSupplierCostPaise: f.batchSupplierCostPaise,
      projectedSupplierCostPaise: f.projectedSupplierCostPaise,
      budgetPaise: f.budgetPaise,
      requestedAt: f.requestedAt,
      requestedByName: f.requestedByName,
      rowVersion: f.rowVersion,
      canApprove: f.canApprove,
    })),
    counts: toKeptApprovalsCounts(r),
  };
}

export function toKeptApprovalsCounts(r: Pick<KeptApprovalsRecord, 'counts'>): KeptApprovalsCounts {
  const { costs, fares, cancellations, changes, total } = r.counts;
  return { costs, fares, cancellations, changes, total };
}
