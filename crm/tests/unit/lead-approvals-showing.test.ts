import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ManagerApprovalsSchema } from '@/modules/supplier-money/commands';
import { toManagerApprovalsView } from '@/modules/supplier-money/dto';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { ManagerApprovalsPage, ShowingLine } from '@/views/purchase/manager-approvals';

/**
 * Lead fix-forward 20261204000900: manager_approvals sends at most 50 rows
 * per list plus `<list>Total`. The DTO keeps the totals (optional keys,
 * validated). Declutter DC5: the Approvals screen reads
 * manager_approvals_kept() instead; it still says "Showing 50 of N" when the
 * waiting count is larger than the rows this Manager may decide on the page.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const supplier = (n: number) => ({
  supplierId: uuid(n),
  name: `Synthetic Supplier ${String(n).padStart(3, '0')}`,
  city: 'Synthetic City',
  serviceTypes: ['hotel'],
  rowVersion: 1,
  updatedAt: '2026-11-10T10:00:00+05:30',
  canVerify: false,
});
const record = (over: Record<string, unknown> = {}) => ({
  costsAboveBudget: [],
  payments: [],
  funding: [],
  bankDetails: [],
  suppliersToVerify: Array.from({ length: 50 }, (_, i) => supplier(i + 1)),
  cancellations: [],
  flightFares: [],
  ...over,
});
const noop = (async () => ({ ok: true, message: 'ok' })) as unknown as DecisionAction;

describe('manager_approvals totals (DTO)', () => {
  it('keeps the totals when sent, falls back to the rows when an older database sends none', () => {
    const withTotals = toManagerApprovalsView(ManagerApprovalsSchema.parse(record({ suppliersToVerifyTotal: 3077, costsAboveBudgetTotal: 0 })));
    expect(withTotals.totals?.suppliersToVerify).toBe(3077);
    expect(withTotals.totals?.costsAboveBudget).toBe(0);
    expect(withTotals.totals?.payments).toBe(0);
    const old = toManagerApprovalsView(ManagerApprovalsSchema.parse(record()));
    expect(old.totals?.suppliersToVerify).toBe(50);
  });

  it('refuses a total below the rows sent, a negative or a fractional total', () => {
    expect(ManagerApprovalsSchema.safeParse(record({ suppliersToVerifyTotal: 49 })).success).toBe(false);
    expect(ManagerApprovalsSchema.safeParse(record({ paymentsTotal: -1 })).success).toBe(false);
    expect(ManagerApprovalsSchema.safeParse(record({ fundingTotal: 1.5 })).success).toBe(false);
  });
});

describe('Approvals screen: "Showing N of M"', () => {
  const kept = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      taskId: uuid(100 + i),
      dealReference: `SYN-LEAD-${String(i + 1).padStart(3, '0')}`,
      serviceTitle: `Synthetic Hotel ${i + 1}`,
      supplierName: 'Synthetic Partners',
      versionNo: 1,
      amountPaise: '120000',
      budgetPaise: '100000',
      proposedAt: '2026-11-10T10:00:00+05:30',
      proposedByName: 'Synthetic Purchase',
      canApprove: true,
      contractState: 'none' as const,
      contractTotalPaise: null,
      contractDeviationReason: null,
    }));
  const renderKept = (rows: number, costs: number) =>
    renderToStaticMarkup(
      createElement(ManagerApprovalsPage, {
        counts: { costs, fares: 0, cancellations: 0, changes: 0, total: costs },
        costs: kept(rows),
        fares: [],
        cancellations: [],
        changes: [],
        actions: { approveCost: noop, decideFares: noop, decideCancellation: noop, decideChange: noop },
      }),
    );

  it('costs above budget: the badge shows the full count and the line says how many rows are on the page', () => {
    const html = renderKept(50, 3077);
    expect(html).toContain('Showing 50 of 3,077. The next ones appear here as these are decided.');
    expect(html).toContain('aria-label="3077 waiting"');
    expect(html.match(/data-testid="approvals-showing"/g)).toHaveLength(1);
    // No link to the supplier register: suppliers to verify are no longer on this page.
    expect(html).not.toContain('/app/purchase/suppliers');
  });

  it('no line when every row is shown', () => {
    expect(renderKept(50, 50)).not.toContain('Showing');
  });

  it('a list without a page of its own says the next ones appear here', () => {
    const html = renderToStaticMarkup(createElement(ShowingLine, { shown: 50, total: 3333 }));
    expect(html).toContain('Showing 50 of 3,333. The next ones appear here as these are decided.');
    expect(html).not.toContain('href=');
  });

  it('a list with a page of its own links to it', () => {
    const html = renderToStaticMarkup(createElement(ShowingLine, { shown: 50, total: 60, more: { href: '/app/example', label: 'See all' } }));
    expect(html).toContain('href="/app/example"');
    expect(html).toContain('See all');
  });
});
