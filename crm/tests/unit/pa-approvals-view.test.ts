import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { KeptApprovalsSchema } from '@/modules/approvals/commands';
import { APPROVAL_GROUP_ORDER, APPROVAL_GROUP_TEXT, groupCount, type KeptApprovalsCounts } from '@/modules/approvals/contracts';
import { toKeptApprovalsCounts, toKeptApprovalsView } from '@/modules/approvals/dto';
import { PA_MANAGER_TEXT, type ManagerSupplierPaymentRow } from '@/modules/payment-approval/contracts';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { ManagerApprovalsPage, nothingWaitingText, planApprovalGroups } from '@/views/purchase/manager-approvals';
import { supplierPaymentDecisionFields } from '@/views/purchase/manager-supplier-payments';

/*
 * Payment approval (contract batch 3, sections 6.6, 8.2 and 10.3): the
 * Manager's "Supplier payments" group on Approvals. A Branch Manager may
 * approve on Deals they sell, never their own request (owner answer).
 * Synthetic values only.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const act = (async () => ({ ok: true, data: null, message: 'ok' })) as unknown as DecisionAction;
const actions = { approveCost: act, decideFares: act, decideCancellation: act, decideChange: act, decideSupplierPayment: act };
const NONE: KeptApprovalsCounts = { costs: 0, fares: 0, cancellations: 0, changes: 0, supplierPayments: 0, total: 0 };

const row = (over: Partial<ManagerSupplierPaymentRow> = {}): ManagerSupplierPaymentRow => ({
  id: uuid(10),
  refNo: 'SP-2026-000123',
  rowVersion: 3,
  dealId: uuid(20),
  dealReference: 'SYN-UDR-301',
  taskId: uuid(30),
  serviceTitle: 'Hotel · Example Lake Palace',
  serviceType: 'hotel',
  supplierName: 'Example Supplier',
  part: 'deposit',
  amountPaise: '2500000',
  agreedCostPaise: '8400000',
  alreadyPaidPaise: '0',
  dueDate: '2026-12-18',
  note: null,
  billEvidenceId: null,
  customerMoneyCovers: true,
  requestedByName: 'Synthetic Purchase',
  requestedAt: '2026-12-14T06:30:00Z',
  canDecide: true,
  cannotDecideReason: null,
  ...over,
});

const render = (p: { counts?: KeptApprovalsCounts; rows?: ManagerSupplierPaymentRow[]; on?: boolean } = {}) =>
  renderToStaticMarkup(
    createElement(ManagerApprovalsPage, {
      counts: p.counts ?? NONE,
      costs: [],
      fares: [],
      cancellations: [],
      changes: [],
      supplierPayments: p.rows ?? [],
      supplierPaymentsOn: p.on ?? true,
      actions,
    }),
  );

describe('approval groups (contract 8.2)', () => {
  it('"Supplier payments" is the second group, after costs above budget', () => {
    expect(APPROVAL_GROUP_ORDER).toEqual(['costs', 'supplier_payments', 'cancellations', 'changes']);
    expect(APPROVAL_GROUP_TEXT.supplier_payments).toEqual({ title: 'Supplier payments', nothing: 'supplier payments', headingId: 'ap-supplier-payments' });
    expect(groupCount({ ...NONE, supplierPayments: 4, total: 4 }, 'supplier_payments')).toBe(4);
    // A counts record from before PA reads as 0.
    expect(groupCount({ costs: 0, fares: 0, cancellations: 0, changes: 0, total: 0 }, 'supplier_payments')).toBe(0);
  });

  it('the plan keeps the page order and names an empty group in the closing line', () => {
    const plan = planApprovalGroups([
      { key: 'changes', count: 0, rows: [] },
      { key: 'supplier_payments', count: 2, rows: [] },
      { key: 'costs', count: 1, rows: [] },
      { key: 'cancellations', count: 0, rows: [] },
    ]);
    expect(plan.shown.map((g) => g.key)).toEqual(['costs', 'supplier_payments']);
    expect(nothingWaitingText(['supplier_payments', 'cancellations'])).toBe('Nothing waiting: supplier payments, cancellation charges.');
  });
});

describe('manager_approvals_kept().supplierPayments (6.6): schema and mapping', () => {
  const raw = (rows: unknown[], supplierPayments = rows.length) => ({
    costsAboveBudget: [],
    flightFares: [],
    supplierPayments: rows,
    counts: { costs: 0, fares: 0, cancellations: 0, changes: 0, supplierPayments, total: supplierPayments },
  });

  it('reads the rows and the fifth count; unknown keys are dropped', () => {
    const parsed = KeptApprovalsSchema.parse(raw([{ ...row(), sellingPricePaise: '9999999' }]));
    const view = toKeptApprovalsView(parsed);
    expect(view.supplierPayments).toHaveLength(1);
    expect(view.supplierPayments[0]).toEqual(row());
    expect(view.supplierPayments[0]).not.toHaveProperty('sellingPricePaise');
    expect(toKeptApprovalsCounts(parsed).supplierPayments).toBe(1);
  });

  it('a missing service title, type or supplier name reads as words, never a failed page', () => {
    const parsed = KeptApprovalsSchema.parse(raw([{ ...row(), serviceTitle: null, serviceType: null, supplierName: null }]));
    expect(toKeptApprovalsView(parsed).supplierPayments[0]).toMatchObject({ serviceTitle: 'Service', serviceType: '', supplierName: 'Supplier not recorded' });
  });

  it('a record from before PA (no supplierPayments) reads as none', () => {
    const parsed = KeptApprovalsSchema.parse({ costsAboveBudget: [], flightFares: [], counts: { costs: 0, fares: 0, cancellations: 0, changes: 0, total: 0 } });
    expect(toKeptApprovalsView(parsed).supplierPayments).toEqual([]);
    expect(toKeptApprovalsCounts(parsed).supplierPayments).toBe(0);
  });

  it('fails closed on a bad row or a total that does not add up', () => {
    expect(() => KeptApprovalsSchema.parse(raw([{ ...row(), refNo: 'not a ref' }]))).toThrow();
    expect(() => KeptApprovalsSchema.parse(raw([{ ...row(), part: 'advance' }]))).toThrow();
    expect(() => KeptApprovalsSchema.parse({ ...raw([row()]), counts: { costs: 0, fares: 0, cancellations: 0, changes: 0, supplierPayments: 1, total: 0 } })).toThrow();
  });
});

describe('Manager · Approvals: Supplier payments group', () => {
  it('shows the ten columns in order and the row values', () => {
    const html = render({ counts: { ...NONE, supplierPayments: 1, total: 1 }, rows: [row()] });
    expect(html).toContain('id="ap-supplier-payments"');
    let at = -1;
    for (const c of PA_MANAGER_TEXT.columns) {
      const i = html.indexOf(`>${c}</th>`);
      expect(i, c).toBeGreaterThan(at);
      at = i;
    }
    expect(html).toContain('SP-2026-000123');
    expect(html).toContain(`href="/app/purchase/${uuid(30)}#payment-requests"`);
    expect(html).toContain(`href="/app/deals/${uuid(20)}"`);
    expect(html).toContain('Deposit');
    expect(html).toContain('₹25,000.00');
    expect(html).toContain('₹84,000.00');
    expect(html).toContain('Pay by 18 Dec 2026');
    expect(html).toContain('Synthetic Purchase');
  });

  it('customer money is words and an icon, never a figure', () => {
    const covers = render({ counts: { ...NONE, supplierPayments: 1, total: 1 }, rows: [row()] });
    expect(covers).toContain('Covers this');
    const not = render({ counts: { ...NONE, supplierPayments: 1, total: 1 }, rows: [row({ customerMoneyCovers: false })] });
    expect(not).toContain('Does not cover this yet');
    expect(not).not.toMatch(/customer paid|received|selling|margin/i);
  });

  it('Approve and Return post the request id, the row version and the decision', () => {
    expect(supplierPaymentDecisionFields(row())).toEqual({ paymentId: uuid(10), rowVersion: 3 });
    const html = render({ counts: { ...NONE, supplierPayments: 1, total: 1 }, rows: [row()] });
    expect(html).toContain(`name="paymentId" value="${uuid(10)}"`);
    expect(html).toContain('name="rowVersion" value="3"');
    expect(html).toContain('name="decision" value="approve"');
    expect(html).toMatch(/Approve/);
    expect(html).toMatch(/Return/);
  });

  it('own request: no buttons, the line says another Manager decides', () => {
    const html = render({ counts: NONE, rows: [row({ canDecide: false, cannotDecideReason: 'own_request' })] });
    expect(html).toContain('Your own request. Another Manager decides.');
    expect(html).not.toContain('name="decision"');
  });

  it('not decidable for another reason: the line names that reason, not "your own request"', () => {
    const purchase = render({ counts: NONE, rows: [row({ canDecide: false, cannotDecideReason: 'holds_purchase' })] });
    expect(purchase).toContain('You also hold Purchase, so another Manager decides.');
    expect(purchase).not.toContain('Your own request');
    const gate = render({ counts: NONE, rows: [row({ canDecide: false, cannotDecideReason: 'finance_gate' })] });
    expect(gate).toContain('Money actions are not set up for this Deal');
    const unknown = render({ counts: NONE, rows: [row({ canDecide: false, cannotDecideReason: null })] });
    expect(unknown).toContain('Another Manager decides.');
    expect(unknown).not.toContain('Your own request');
  });

  it("the supplier's bill link and the note when present", () => {
    const html = render({ counts: { ...NONE, supplierPayments: 1, total: 1 }, rows: [row({ billEvidenceId: uuid(40), note: 'Deposit to hold two rooms.' })] });
    // Lead integration: the bill opens through the Purchase file route, which the Manager may use.
    expect(html).toContain(`href="/app/purchase/files/supplier-money/${uuid(40)}"`);
    expect(html).toContain('Supplier invoice');
    expect(html).toContain('Remarks: Deposit to hold two rooms.');
  });

  it('approval On and nothing waiting: the closing line and the empty state name supplier payments', () => {
    const empty = render();
    expect(empty).toContain('Nothing to approve'); // QU5: the empty state's title
    expect(empty).toContain('Costs above budget, supplier payments, cancellation charges and changes after confirmation appear here.');
    const withCost = render({ counts: { ...NONE, costs: 1, total: 1 } });
    expect(withCost).toContain('Nothing waiting: supplier payments, cancellation charges, changes after confirmation.');
  });

  it('approval Off and no request: the page is exactly as before', () => {
    const html = render({ on: false, counts: { ...NONE, costs: 1, total: 1 } });
    expect(html).not.toContain('id="ap-supplier-payments"');
    expect(html).toContain('Nothing waiting: cancellation charges, changes after confirmation.');
    expect(html).not.toMatch(/supplier payments/i);
  });
});
