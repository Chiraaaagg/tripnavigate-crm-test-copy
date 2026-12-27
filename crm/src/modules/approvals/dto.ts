import { z } from 'zod';
import type { KeptApprovalsRecord } from './commands';
import { DECIDED_KINDS, type DecidedApprovalRow, type DecidedApprovalsView, type KeptApprovalsCounts, type KeptApprovalsView } from './contracts';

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

/*
 * QU5 (contract-batch5-queues.md 4.4): the Decided tab. The zod schema is an
 * allowlist of exactly the keys of DecidedApprovalRow (unknown keys are
 * stripped); a row of a kind this app does not know is dropped (a later
 * database may add one). Any other malformed reply gives null, so the page
 * says the list could not be loaded instead of showing a wrong one.
 */
const timestamp = z.string().min(1).refine((v) => !Number.isNaN(Date.parse(v)));

const DecidedRowSchema = z.object({
  kind: z.enum(DECIDED_KINDS),
  id: z.uuid(),
  dealId: z.uuid(),
  dealReference: z.string().min(1),
  title: z.string().min(1),
  refNo: z.string().min(1).nullable(),
  decision: z.enum(['approved', 'returned']),
  decidedAt: timestamp,
  decidedByName: z.string().nullable(),
  decidedByYou: z.boolean(),
  raisedByName: z.string().nullable(),
  raisedByYou: z.boolean(),
  taskId: z.uuid().nullable(),
});

const DecidedViewSchema = z.object({
  days: z.number().int().min(1).max(90),
  truncated: z.boolean(),
  items: z.array(z.unknown()),
});

export function toDecidedApprovalsView(raw: unknown): DecidedApprovalsView | null {
  const view = DecidedViewSchema.safeParse(raw);
  if (!view.success) return null;
  const items: DecidedApprovalRow[] = [];
  for (const item of view.data.items) {
    const kind = (item as { kind?: unknown } | null)?.kind;
    if (typeof kind !== 'string' || !(DECIDED_KINDS as readonly string[]).includes(kind)) continue;
    const row = DecidedRowSchema.safeParse(item);
    if (!row.success) return null;
    const r = row.data;
    items.push({
      kind: r.kind,
      id: r.id,
      dealId: r.dealId,
      dealReference: r.dealReference,
      title: r.title,
      refNo: r.refNo,
      decision: r.decision,
      decidedAt: r.decidedAt,
      decidedByName: r.decidedByName,
      decidedByYou: r.decidedByYou,
      raisedByName: r.raisedByName,
      raisedByYou: r.raisedByYou,
      taskId: r.taskId,
    });
  }
  return { days: view.data.days, truncated: view.data.truncated, items };
}
