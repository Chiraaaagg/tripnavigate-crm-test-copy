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
    // PA (contract batch 3, 6.6): named keys only; never a customer money figure (only the yes or no).
    supplierPayments: r.supplierPayments.map((p) => ({
      id: p.id,
      refNo: p.refNo,
      rowVersion: p.rowVersion,
      dealId: p.dealId,
      dealReference: p.dealReference,
      taskId: p.taskId,
      serviceTitle: p.serviceTitle,
      serviceType: p.serviceType,
      supplierName: p.supplierName,
      part: p.part,
      amountPaise: p.amountPaise,
      agreedCostPaise: p.agreedCostPaise,
      alreadyPaidPaise: p.alreadyPaidPaise,
      dueDate: p.dueDate,
      note: p.note,
      billEvidenceId: p.billEvidenceId,
      customerMoneyCovers: p.customerMoneyCovers,
      requestedByName: p.requestedByName,
      requestedAt: p.requestedAt,
      canDecide: p.canDecide,
      cannotDecideReason: p.canDecide ? null : p.cannotDecideReason,
    })),
    counts: toKeptApprovalsCounts(r),
  };
}

/** The five counts; a record from before PA (no supplierPayments count) reads as 0. */
export function toKeptApprovalsCounts(r: { counts: Omit<KeptApprovalsRecord['counts'], 'supplierPayments'> & { supplierPayments?: number } }): KeptApprovalsCounts {
  const { costs, fares, cancellations, changes, total } = r.counts;
  return { costs, fares, cancellations, changes, supplierPayments: r.counts.supplierPayments ?? 0, total };
}
