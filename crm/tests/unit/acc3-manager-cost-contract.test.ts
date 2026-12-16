import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { KeptApprovalsSchema } from '@/modules/approvals/commands';
import { toKeptApprovalsView } from '@/modules/approvals/dto';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { costApprovalRow } from '@/views/purchase/manager-approvals';

/**
 * Accounts phase 3 (contract 9.3, 16.4 item 6): the Manager's cost-above-budget
 * row shows "Differs from contract" under the amount, and its Details show the
 * contract total and Purchase's reason before approving. Declutter DC5: the
 * page reads manager_approvals_kept() (20261214000500), which keeps the cost
 * item of manager_approvals (20261205000520) with contractState,
 * contractTotalPaise and contractDeviationReason; the keys stay optional so an
 * older database still parses.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const cost = (over: Record<string, unknown> = {}) => ({
  taskId: uuid(1),
  dealReference: 'SYN-ACC3-RATE1',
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
const record = (rows: unknown[]) => ({
  costsAboveBudget: rows,
  flightFares: [],
  counts: { costs: rows.length, fares: 0, cancellations: 0, changes: 0, total: rows.length },
});
const noop = (async () => ({ ok: true, message: 'ok' })) as unknown as DecisionAction;
const view = (over: Record<string, unknown> = {}) => toKeptApprovalsView(KeptApprovalsSchema.parse(record([cost(over)])));
const row = (over: Record<string, unknown> = {}) => costApprovalRow(view(over).costsAboveBudget[0]!, noop);
const details = (over: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(Fragment, null, row(over).details.body));

describe('Manager cost-above-budget row: rate contract flags', () => {
  it('keeps the contract flags from the read', () => {
    const v = view({ contractState: 'differs', contractTotalPaise: '3520000', contractDeviationReason: 'Festival surcharge.' });
    expect(v.costsAboveBudget[0]).toMatchObject({ contractState: 'differs', contractTotalPaise: '3520000', contractDeviationReason: 'Festival surcharge.' });
  });

  it('defaults to none when an older database sends no flags', () => {
    const v = view();
    expect(v.costsAboveBudget[0]).toMatchObject({ contractState: 'none', contractTotalPaise: null, contractDeviationReason: null });
  });

  it('refuses an unknown state or a non-paise total', () => {
    expect(KeptApprovalsSchema.safeParse(record([cost({ contractState: 'other' })])).success).toBe(false);
    expect(KeptApprovalsSchema.safeParse(record([cost({ contractTotalPaise: '35200.5' })])).success).toBe(false);
  });

  it('shows "Differs from contract" under the amount, and the contract total and Purchase’s reason in Details', () => {
    const differs = { contractState: 'differs', contractTotalPaise: '3520000', contractDeviationReason: 'Festival surcharge.' };
    expect(row(differs).amount.lines).toContain('Differs from contract');
    const html = details(differs);
    expect(html).toContain('Differs from contract');
    expect(html).toContain('₹35,200');
    expect(html).toContain('Festival surcharge.');
  });

  it('says nothing about a contract when none applied, and "Matches" when it matched', () => {
    expect(details()).not.toContain('contract');
    expect(row().amount.lines).not.toContain('Differs from contract');
    const matches = details({ contractState: 'matches', contractTotalPaise: '3840000' });
    expect(matches).toContain('Matches the rate contract');
    expect(matches).not.toContain('Differs from contract');
  });
});
