import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import * as CF from '@/app/preview/[state]/acc3-changes-fixtures';
import { ApprovalsReadError, KeptApprovalsSchema, managerApprovalsKept, mapApprovalsError } from '@/modules/approvals/commands';
import { APPROVAL_GROUP_ORDER, APPROVAL_GROUP_TEXT, groupCount, type KeptApprovalsCounts } from '@/modules/approvals/contracts';
import { toKeptApprovalsCounts, toKeptApprovalsView } from '@/modules/approvals/dto';
import { loadKeptApprovals, loadManagerApprovalCounts } from '@/modules/approvals/server/queries';
import type { StaffContext } from '@/modules/identity/server/session';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { changeApprovalRow } from '@/views/booking-changes/approvals';
import { fareAboveBudgetPaise, fareApprovalRow } from '@/views/flight/manager-fares';
import type { ManagerFlightFareRow } from '@/views/flight/types';
import { APPROVAL_TEXT } from '@/views/purchase/manager-approval-forms';
import { cancellationApprovalRow, costApprovalRow, ManagerApprovalsPage, type ManagerCancellation } from '@/views/purchase/manager-approvals';

/*
 * Declutter DC5 (Manager approvals): the page keeps three kinds only (costs
 * above budget with flight fares, trip cancellation charges, changes after
 * confirmation), reads manager_approvals_kept() for the cost and fare rows
 * and every count, and shows one table per group (Request · Deal · Amount ·
 * Decision). Each kind keeps its existing decision command and field names.
 * Synthetic values only.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const noop = (async () => ({ ok: true, message: 'ok' })) as unknown as DecisionAction;
const actions = { approveCost: noop, decideFares: noop, decideCancellation: noop, decideChange: noop };
const NONE: KeptApprovalsCounts = { costs: 0, fares: 0, cancellations: 0, changes: 0, supplierPayments: 0, total: 0 };

const costItem = (over: Record<string, unknown> = {}) => ({
  taskId: uuid(1),
  dealReference: 'SYN-DC5-001',
  serviceTitle: 'Synthetic Lake Hotel, Udaipur',
  supplierName: 'Synthetic Lake Partners',
  versionNo: 2,
  amountPaise: '3840000',
  budgetPaise: '3600000',
  proposedAt: '2026-11-12T10:00:00+05:30',
  proposedByName: 'Synthetic Purchase',
  canApprove: true,
  ...over,
});
const fareItem = (over: Partial<ManagerFlightFareRow> = {}): ManagerFlightFareRow => ({
  approvalId: uuid(2),
  dealId: uuid(3),
  dealReference: 'SYN-DC5-002',
  flightTitles: ['JDH → BOM'],
  supplierName: 'Synthetic Air Consolidator',
  batchSupplierCostPaise: '5040000',
  projectedSupplierCostPaise: '5040000',
  budgetPaise: '4200000',
  requestedAt: '2026-11-04T08:05:00Z',
  requestedByName: 'Synthetic Flight',
  rowVersion: 4,
  canApprove: true,
  ...over,
});
const record = (over: Record<string, unknown> = {}) => ({
  costsAboveBudget: [costItem()],
  flightFares: [fareItem()],
  counts: { costs: 1, fares: 1, cancellations: 2, changes: 3, total: 7 },
  ...over,
});
const cancellation = (over: Partial<ManagerCancellation> = {}): ManagerCancellation => ({
  cancellationId: uuid(81),
  dealId: uuid(13),
  dealReference: 'SYN-DC5-012',
  branchName: 'Jodhpur',
  status: 'sent_to_manager',
  reason: 'Synthetic: the customer cancelled the trip.',
  openedAt: '2026-10-31T06:00:00Z',
  openedByName: 'Synthetic Manager',
  sentAt: '2026-11-01T10:00:00Z',
  sentByName: 'Synthetic Purchase',
  decidedAt: null,
  decidedByName: null,
  returnReason: null,
  rowVersion: 3,
  charges: [
    {
      taskId: uuid(25),
      itemTitle: 'Synthetic Lake Hotel, Udaipur',
      revisionNo: 1,
      supplierId: uuid(46),
      supplierName: 'Synthetic Lake Partners',
      committedCostPaise: '3000000',
      supplierKeepsPaise: '900000',
      supplierRefundPaise: '2100000',
      note: null,
      creditNoteEvidenceId: null,
    } as ManagerCancellation['charges'][number],
  ],
  totalKeepsPaise: '900000',
  totalRefundPaise: '2100000',
  canDecide: true,
  ...over,
});
const staffWith = (rpc: (fn: string, args: unknown) => Promise<unknown>) => ({ supabase: { rpc } }) as unknown as StaffContext;

describe('manager_approvals_kept: schema, errors and DTO', () => {
  it('parses the cost and fare rows and the counts', () => {
    const r = KeptApprovalsSchema.parse(record());
    expect(r.costsAboveBudget).toHaveLength(1);
    expect(r.flightFares).toHaveLength(1);
    expect(r.counts.total).toBe(7);
  });

  it('refuses a total that is not the sum of the four counts, a negative or a fractional count', () => {
    expect(KeptApprovalsSchema.safeParse(record({ counts: { costs: 1, fares: 1, cancellations: 2, changes: 3, total: 8 } })).success).toBe(false);
    expect(KeptApprovalsSchema.safeParse(record({ counts: { costs: -1, fares: 1, cancellations: 2, changes: 3, total: 5 } })).success).toBe(false);
    expect(KeptApprovalsSchema.safeParse(record({ counts: { costs: 1.5, fares: 1, cancellations: 2, changes: 3, total: 7.5 } })).success).toBe(false);
  });

  it('refuses rows that are not cost or fare items', () => {
    expect(KeptApprovalsSchema.safeParse(record({ costsAboveBudget: [{ ...costItem(), taskId: 'not-a-uuid' }] })).success).toBe(false);
    expect(KeptApprovalsSchema.safeParse(record({ flightFares: [{ ...fareItem(), batchSupplierCostPaise: '12.5' }] })).success).toBe(false);
  });

  it('the DTO keeps only the keys the page shows (no payments, funding, refunds or suppliers)', () => {
    const v = toKeptApprovalsView(KeptApprovalsSchema.parse(record({ payments: [{ id: 'x' }], funding: [], suppliersToVerify: [] })));
    // Issues batch 3 (contract 6.6): supplierPayments rows and count (none in a reply from before the PA migrations).
    expect(Object.keys(v).sort()).toEqual(['costsAboveBudget', 'counts', 'flightFares', 'supplierPayments']);
    expect(v.supplierPayments).toEqual([]);
    expect(Object.keys(v.counts).sort()).toEqual(['cancellations', 'changes', 'costs', 'fares', 'supplierPayments', 'total']);
    expect(v.costsAboveBudget[0]).toMatchObject({ contractState: 'none', contractTotalPaise: null, contractDeviationReason: null });
    expect(toKeptApprovalsCounts({ counts: { costs: 1, fares: 2, cancellations: 3, changes: 4, total: 10 } })).toEqual({ costs: 1, fares: 2, cancellations: 3, changes: 4, supplierPayments: 0, total: 10 });
  });

  it('maps a refusal and a lost session; anything else is unknown', () => {
    expect(mapApprovalsError({ code: '42501', message: 'not_authorized' })).toBe('not_authorized');
    expect(mapApprovalsError({ code: 'PGRST301', message: 'JWT expired' })).toBe('session');
    expect(mapApprovalsError({ code: '42501', message: 'permission denied for function' })).toBeNull();
    expect(mapApprovalsError({ code: '40001', message: 'could not serialize' })).toBeNull();
  });

  it('calls manager_approvals_kept with no arguments and fails closed on an unexpected reply', async () => {
    const calls: Array<[string, unknown]> = [];
    const ok = await managerApprovalsKept({
      rpc: async (fn: string, args: unknown) => {
        calls.push([fn, args]);
        return { data: record(), error: null };
      },
    } as never);
    expect(calls).toEqual([['manager_approvals_kept', {}]]);
    expect(ok.counts.total).toBe(7);
    await expect(managerApprovalsKept({ rpc: async () => ({ data: { costsAboveBudget: [] }, error: null }) } as never)).rejects.toBeInstanceOf(ApprovalsReadError);
  });
});

describe('server reads: one count for the menu badge, the Home row and the page', () => {
  it('a Manager gets the four counts and their total', async () => {
    const counts = await loadManagerApprovalCounts(staffWith(async () => ({ data: record(), error: null })));
    expect(counts).toEqual({ costs: 1, fares: 1, cancellations: 2, changes: 3, supplierPayments: 0, total: 7 });
  });

  it('someone the database refuses gets null for the count and nothing waiting on the page', async () => {
    const refused = staffWith(async () => ({ data: null, error: { code: '42501', message: 'not_authorized' } }));
    expect(await loadManagerApprovalCounts(refused)).toBeNull();
    expect(await loadKeptApprovals(refused)).toEqual({ costsAboveBudget: [], flightFares: [], supplierPayments: [], counts: NONE });
  });

  it('a failed read throws a plain message (never a wrong zero, never the database text)', async () => {
    const failed = staffWith(async () => ({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }));
    await expect(loadManagerApprovalCounts(failed)).rejects.toThrow('Could not load approvals. Please retry.');
    await expect(loadKeptApprovals(failed)).rejects.toThrow('Could not load approvals. Please retry.');
  });
});

describe('groups', () => {
  it('four groups in a fixed order (issues batch 3: supplier payments second); costs and flight fares are one group', () => {
    expect(APPROVAL_GROUP_ORDER).toEqual(['costs', 'supplier_payments', 'cancellations', 'changes']);
    expect(APPROVAL_GROUP_ORDER.map((k) => APPROVAL_GROUP_TEXT[k].title)).toEqual(['Costs above budget', 'Supplier payments', 'Trip cancellation charges', 'Changes after confirmation']);
    const counts = { costs: 2, fares: 3, cancellations: 4, changes: 5, supplierPayments: 6, total: 20 };
    expect(groupCount(counts, 'supplier_payments')).toBe(6);
    expect(groupCount({ ...counts, supplierPayments: undefined }, 'supplier_payments')).toBe(0);
    expect(groupCount(counts, 'costs')).toBe(5);
    expect(groupCount(counts, 'cancellations')).toBe(4);
    expect(groupCount(counts, 'changes')).toBe(5);
  });
});

describe('rows per kind keep their existing command and fields', () => {
  it('cost above budget: approve only, taskId and versionNo, "₹x above budget" under the amount', () => {
    const r = costApprovalRow(toKeptApprovalsView(KeptApprovalsSchema.parse(record())).costsAboveBudget[0]!, noop);
    expect(r.key).toBe(`cost-${uuid(1)}-2`);
    expect(r.decision.fields).toEqual({ taskId: uuid(1), versionNo: 2 });
    expect(r.decision.decisionField).toBeNull();
    expect(r.decision.requestIdField).toBeNull();
    expect(r.decision.ret).toBeUndefined();
    expect(r.amount).toEqual({ paise: '3840000', lines: ['₹2,400.00 above budget'] });
    expect(r.decidable).toBe(true);
  });

  it('flight fares: approvalId and expectedRowVersion, Return to Flight, above budget only when there is a budget', () => {
    expect(fareAboveBudgetPaise({ projectedSupplierCostPaise: '5040000', budgetPaise: '4200000' })).toBe('840000');
    expect(fareAboveBudgetPaise({ projectedSupplierCostPaise: '4000000', budgetPaise: '4200000' })).toBeNull();
    expect(fareAboveBudgetPaise({ projectedSupplierCostPaise: '4000000', budgetPaise: null })).toBeNull();
    const r = fareApprovalRow(fareItem(), noop);
    expect(r.key).toBe(`fare-${uuid(2)}`);
    expect(r.decision.fields).toEqual({ approvalId: uuid(2), expectedRowVersion: 4 });
    expect(r.decision.decisionField).toBe('decision');
    expect(r.decision.reasonField).toBe('reason');
    expect(r.decision.requestIdField).toBe('requestId');
    expect(r.decision.ret?.confirmLabel).toBe('Return to Flight');
    expect(r.amount.lines).toEqual(['₹8,400.00 above budget']);
    const own = fareApprovalRow(fareItem({ canApprove: false }), noop);
    expect(own.decidable).toBe(false);
    expect(own.decision.disabledReason).toMatch(/another Manager decides/);
  });

  it('trip cancellation charges: cancellationId, rowVersion, decision, reason and requestId; charges kept as the amount', () => {
    const r = cancellationApprovalRow(cancellation({ chargesKeptPaise: '1200000' }), noop);
    expect(r.key).toBe(`cancel-${uuid(81)}`);
    expect(r.decision.fields).toEqual({ cancellationId: uuid(81), rowVersion: 3 });
    expect(r.decision.decisionField).toBe('decision');
    expect(r.decision.requestIdField).toBe('requestId');
    expect(r.amount).toEqual({ paise: '1200000', lines: ['Charges kept'] });
    expect(r.request.sub).toBe('1 service');
    const own = cancellationApprovalRow(cancellation({ canDecide: false }), noop);
    expect(own.decidable).toBe(false);
    expect(own.decision.disabledReason).toBe('You entered a charge on this trip, so another Manager decides.');
  });

  it('change after confirmation: changeRequestId and expectedRowVersion, confirm before approve, a note kept on approve', () => {
    const r = changeApprovalRow(CF.ROW_CHANGE, noop, CF.REVIEW_CHANGE);
    expect(r.key).toBe(`change-${CF.ROW_CHANGE.id}`);
    expect(r.decision.fields).toEqual({ changeRequestId: CF.ROW_CHANGE.id, expectedRowVersion: CF.ROW_CHANGE.rowVersion });
    expect(r.decision.approveConfirm?.confirmLabel).toBe('Approve this version');
    expect(r.decision.ret?.confirmLabel).toBe('Return to the Sales owner');
    expect(r.decision.noteOnApprove).toBe(true);
    expect(r.decidable).toBe(true);
    const own = changeApprovalRow(CF.ROW_SELF, noop);
    expect(own.decidable).toBe(false);
    expect(own.decision.disabledReason).toBeTruthy();
  });
});

describe('Manager · Approvals page (DC5)', () => {
  const full = () =>
    renderToStaticMarkup(
      createElement(ManagerApprovalsPage, {
        counts: { costs: 1, fares: 1, cancellations: 1, changes: 1, supplierPayments: 0, total: 4 },
        costs: toKeptApprovalsView(KeptApprovalsSchema.parse(record())).costsAboveBudget,
        fares: [fareItem()],
        cancellations: [cancellation()],
        changes: [CF.ROW_CHANGE],
        changeReviews: { [CF.ROW_CHANGE.id]: CF.REVIEW_CHANGE },
        actions,
      }),
    );

  it('shows the three groups in order, one table each with Request · Deal · Amount · Decision', () => {
    const html = full();
    // Issues batch 3: the Supplier payments group shows only while approval is On or a request waits.
    expect(html).not.toContain(`id="${APPROVAL_GROUP_TEXT.supplier_payments.headingId}"`);
    const at = APPROVAL_GROUP_ORDER.filter((k) => k !== 'supplier_payments')
      .map((k) => html.indexOf(`id="${APPROVAL_GROUP_TEXT[k].headingId}"`));
    expect(at.every((i) => i > -1)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html.match(/<table/g)).toHaveLength(3);
    for (const head of ['Request', 'Deal', 'Amount', 'Decision']) expect(html).toContain(`>${head}</th>`);
    expect(html).toContain('aria-label="4 waiting"');
    expect(html).not.toContain('data-testid="approvals-nothing-waiting"');
  });

  it('costs and flight fares share one table; the fare row links to the Flight work tab', () => {
    const html = full();
    const costs = html.slice(html.indexOf('id="ap-costs"'), html.indexOf('id="ap-cancel"'));
    expect(costs).toContain('Synthetic Lake Hotel, Udaipur');
    expect(costs).toContain('Flight fares');
    expect(costs).toContain(`href="/app/flight/deals/${uuid(3)}?tab=work"`);
    expect(costs).toContain('₹8,400.00 above budget');
  });

  it('has Details on every row and no summary chips, section descriptions or removed kinds', () => {
    const html = full();
    expect(html.match(new RegExp(`>${APPROVAL_TEXT.details}<span class="sr-only">`, 'g'))).toHaveLength(4);
    expect(html).not.toContain('by kind');
    expect(html).not.toMatch(/supplier payments|company funding|bank details|suppliers to verify|write-off|rate contracts|refunds to approve|\/app\/accounts\/refunds|\/app\/purchase\/suppliers/i);
  });

  it('the empty state', () => {
    const html = renderToStaticMarkup(createElement(ManagerApprovalsPage, { counts: NONE, costs: [], fares: [], cancellations: [], changes: [], actions }));
    expect(html).toContain('Nothing waiting for you');
    expect(html).toContain('Costs above budget, cancellation charges and changes after confirmation appear here.');
    expect(html).not.toContain('<table');
  });

  it('the Note words of the Details drawer', () => {
    expect(APPROVAL_TEXT.noteLabel).toBe('Note');
    expect(APPROVAL_TEXT.noteHint).toBe('Needed to return it (10 to 500 characters). Optional to approve.');
  });
});
