import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ApprovalsReadError, managerApprovalsDecided } from '@/modules/approvals/commands';
import {
  approvalsHref,
  DECIDED_KIND_LABEL,
  DECIDED_KINDS,
  type DecidedApprovalRow,
  type KeptApprovalsCounts,
  type ManagerCostAboveBudgetRow,
  parseApprovalsView,
} from '@/modules/approvals/contracts';
import { toDecidedApprovalsView } from '@/modules/approvals/dto';
import { loadDecidedApprovals } from '@/modules/approvals/server/queries';
import type { StaffContext } from '@/modules/identity/server/session';
import type { ManagerSupplierPaymentRow } from '@/modules/payment-approval/contracts';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import {
  APPROVALS_PAGE_DESCRIPTION,
  decidedByText,
  decidedRequestLines,
  filterByDealReference,
  filterDecided,
  ManagerApprovalsPage,
  QU5_APPROVALS_TEXT,
  waitingOnText,
} from '@/views/purchase/manager-approvals';

/*
 * Issues batch 5 (QU5, contract-batch5-queues.md 4.4 and 5.2): the Manager's
 * Approvals page gets two tabs (To approve, Decided) and a Deal reference
 * search. To approve rows say who they wait on; Decided is a read-only table
 * of the last 30 days from manager_approvals_decided(). Synthetic values only.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const noop = (async () => ({ ok: true, message: 'ok' })) as unknown as DecisionAction;
const actions = { approveCost: noop, decideFares: noop, decideCancellation: noop, decideChange: noop };
const NONE: KeptApprovalsCounts = { costs: 0, fares: 0, cancellations: 0, changes: 0, supplierPayments: 0, total: 0 };
type Props = Parameters<typeof ManagerApprovalsPage>[0];
const render = (over: Partial<Props> = {}) =>
  renderToStaticMarkup(createElement(ManagerApprovalsPage, { counts: NONE, costs: [], fares: [], cancellations: [], changes: [], actions, ...over }));
const staffWith = (rpc: (fn: string, args: unknown) => Promise<unknown>) => ({ supabase: { rpc } }) as unknown as StaffContext;

const cost = (over: Partial<ManagerCostAboveBudgetRow> = {}): ManagerCostAboveBudgetRow => ({
  taskId: uuid(1),
  dealReference: 'SYN-QU5-410',
  serviceTitle: 'Example Palace Hotel, Udaipur',
  supplierName: 'Example Palace Partners',
  versionNo: 2,
  amountPaise: '3840000',
  budgetPaise: '3600000',
  proposedAt: '2026-12-10T08:00:00Z',
  proposedByName: 'Synthetic Purchase',
  canApprove: true,
  contractState: 'none',
  contractTotalPaise: null,
  contractDeviationReason: null,
  ...over,
});

const decided = (n: number, over: Partial<DecidedApprovalRow> = {}): DecidedApprovalRow => ({
  kind: 'cost',
  id: uuid(100 + n),
  dealId: uuid(200 + n),
  dealReference: `SYN-QU5-${String(n).padStart(3, '0')}`,
  title: 'Example Palace Hotel, Udaipur',
  refNo: null,
  decision: 'approved',
  decidedAt: `2026-12-${String(15 - n).padStart(2, '0')}T09:30:00.000Z`,
  decidedByName: 'Synthetic Manager Delhi',
  decidedByYou: true,
  raisedByName: 'Synthetic Purchase',
  raisedByYou: false,
  taskId: uuid(1),
  ...over,
});

const ALL_KINDS: DecidedApprovalRow[] = [
  decided(1),
  decided(2, { kind: 'fare', title: 'Flight fares', decision: 'returned', taskId: null }),
  decided(3, { kind: 'cancellation', title: 'Trip cancellation charges', taskId: null, raisedByName: null }),
  decided(4, { kind: 'change', title: 'Change after confirmation', refNo: 'CR-2026-000030', taskId: null, decidedByYou: false, raisedByYou: true }),
  decided(5, { kind: 'supplier_payment', refNo: 'SP-2026-000004', decision: 'returned' }),
];

describe('view parsing and tab addresses', () => {
  it('only "decided" opens Decided; anything else opens To approve', () => {
    expect(parseApprovalsView('decided')).toBe('decided');
    expect(parseApprovalsView(['decided', 'x'])).toBe('decided');
    for (const raw of [undefined, null, '', 'Decided', 'refunds', ['x'], 3]) expect(parseApprovalsView(raw), String(raw)).toBe('to_approve');
  });

  it('tab links keep the search and leave out an empty one', () => {
    expect(approvalsHref('to_approve')).toBe('/app/approvals');
    expect(approvalsHref('decided')).toBe('/app/approvals?view=decided');
    expect(approvalsHref('to_approve', 'DEL 41')).toBe('/app/approvals?q=DEL+41');
    expect(approvalsHref('decided', 'DEL-410')).toBe('/app/approvals?view=decided&q=DEL-410');
  });
});

describe('search filter', () => {
  const rows = [{ dealReference: 'SYN-QU5-410' }, { dealReference: 'SYN-QU5-522' }, { dealReference: 'SYN-JOD-901' }];
  it('keeps rows whose Deal reference contains every word, case-insensitive; empty keeps every row', () => {
    expect(filterByDealReference(rows, '').map((r) => r.dealReference)).toEqual(['SYN-QU5-410', 'SYN-QU5-522', 'SYN-JOD-901']);
    expect(filterByDealReference(rows, 'qu5').map((r) => r.dealReference)).toEqual(['SYN-QU5-410', 'SYN-QU5-522']);
    expect(filterByDealReference(rows, '410').map((r) => r.dealReference)).toEqual(['SYN-QU5-410']);
    expect(filterByDealReference(rows, 'syn 901').map((r) => r.dealReference)).toEqual(['SYN-JOD-901']);
    expect(filterByDealReference(rows, 'nothing')).toEqual([]);
    expect(filterDecided(ALL_KINDS, '003').map((r) => r.kind)).toEqual(['cancellation']);
  });
});

describe('To approve tab', () => {
  it('the page description, two tabs (count on To approve), one search box', () => {
    const html = render({ counts: { ...NONE, costs: 1, total: 1 }, costs: [cost()] });
    expect(html).toContain(APPROVALS_PAGE_DESCRIPTION);
    expect(html).toContain(`aria-label="${QU5_APPROVALS_TEXT.tabsLabel}"`);
    expect(html).toContain('>To approve<');
    expect(html).toContain('>Decided<');
    expect(html).toContain('href="/app/approvals?view=decided"');
    expect(html).toContain('role="search"');
    expect(html).toContain('placeholder="Deal reference"');
    expect(html).toContain('aria-label="1 waiting"');
  });

  it('"Waiting on" words: you when the viewer may decide, another Manager otherwise', () => {
    expect(waitingOnText(true)).toBe('Waiting on: you');
    expect(waitingOnText(false)).toBe('Waiting on: another Manager');
    const html = render({ costs: [cost(), cost({ taskId: uuid(2), dealReference: 'SYN-QU5-522', canApprove: false })] });
    expect(html).toContain('data-slot="waiting-on">Waiting on: you</span>');
    expect(html).toContain('data-slot="waiting-on">Waiting on: another Manager</span>');
  });

  it('"Waiting on" words on the supplier payments group too (contract 5.2: every To approve row)', () => {
    const sp = (n: number, canDecide: boolean): ManagerSupplierPaymentRow => ({
      id: uuid(100 + n),
      refNo: `SP-2026-00090${n}`,
      rowVersion: 1,
      dealId: uuid(200 + n),
      dealReference: `SYN-QU5-6${n}0`,
      taskId: uuid(300 + n),
      serviceTitle: 'Hotel · Example Stay',
      serviceType: 'hotel',
      supplierName: 'Example Supplier',
      part: 'deposit',
      amountPaise: '100000',
      agreedCostPaise: '400000',
      alreadyPaidPaise: '0',
      dueDate: null,
      note: null,
      billEvidenceId: null,
      customerMoneyCovers: true,
      requestedByName: 'Synthetic Purchase',
      requestedAt: '2026-12-14T06:30:00Z',
      canDecide,
      cannotDecideReason: null,
    });
    const html = render({
      counts: { ...NONE, supplierPayments: 2, total: 2 },
      supplierPayments: [sp(1, true), sp(2, false)],
      supplierPaymentsOn: true,
      actions: { ...actions, decideSupplierPayment: noop },
    });
    const section = html.slice(html.indexOf('SP-2026-000901'));
    expect(section).toContain('data-slot="waiting-on">Waiting on: you</span>');
    expect(html.slice(html.indexOf('SP-2026-000902'))).toContain('data-slot="waiting-on">Waiting on: another Manager</span>');
  });

  it('a search narrows the rows; the total stays; no closing "Nothing waiting" line', () => {
    const html = render({ counts: { ...NONE, costs: 2, total: 2 }, costs: [cost(), cost({ taskId: uuid(2), dealReference: 'SYN-QU5-522' })], q: '410' });
    expect(html).toContain('SYN-QU5-410');
    expect(html).not.toContain('SYN-QU5-522');
    expect(html).toContain('aria-label="2 waiting"');
    expect(html).not.toContain('data-testid="approvals-nothing-waiting"');
    expect(html).toContain('value="410"');
  });

  it('a search with no match: one sentence and Clear search, no table', () => {
    const html = render({ counts: { ...NONE, costs: 1, total: 1 }, costs: [cost()], q: 'SYN-NONE' });
    expect(html).toContain('No request waiting for a Deal reference containing “SYN-NONE”.');
    expect(html).toContain('data-slot="approvals-no-match"');
    expect(html).toContain('Clear search');
    expect(html).not.toContain('<table');
  });

  it('nothing waiting: the empty state is "Nothing to approve"', () => {
    const html = render();
    expect(html).toContain('Nothing to approve');
    expect(html).not.toContain('<table');
  });
});

describe('Decided tab', () => {
  it('one table, words for each kind and decision, newest first as read; no decision buttons; no count on To approve', () => {
    const html = render({ view: 'decided', decided: { days: 30, truncated: false, items: ALL_KINDS } });
    expect(html).toContain('aria-current="page"');
    expect(html.match(/<table/g)).toHaveLength(1);
    expect(html).toContain('Decided in the last 30 days, newest first');
    for (const head of ['Request', 'Deal', 'Decision', 'Decided by', 'When']) expect(html).toContain(`>${head}</th>`);
    for (const kind of DECIDED_KINDS) expect(html).toContain(DECIDED_KIND_LABEL[kind]);
    expect(html).toContain('CR-2026-000030');
    expect(html).toContain('SP-2026-000004');
    expect(html).toContain('Raised by you');
    expect(html).toContain('Raised by Synthetic Purchase');
    expect(html).toContain('>Approved<');
    expect(html).toContain('>Returned<');
    expect(html).toContain(`href="/app/deals/${uuid(201)}"`);
    const at = ALL_KINDS.map((r) => html.indexOf(r.dealReference));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).not.toMatch(/>Approve<|Return with reason|>Details</);
    expect(html).not.toContain('waiting"');
    expect(html).not.toContain('data-testid="approvals-decided-truncated"');
  });

  it('request lines and "Decided by" words for each kind', () => {
    expect(decidedRequestLines(ALL_KINDS[0]!)).toEqual({ label: 'Cost above budget', title: 'Example Palace Hotel, Udaipur', refNo: null, raised: 'Raised by Synthetic Purchase' });
    expect(decidedRequestLines(ALL_KINDS[1]!)).toEqual({ label: 'Flight fares', title: null, refNo: null, raised: 'Raised by Synthetic Purchase' });
    expect(decidedRequestLines(ALL_KINDS[2]!)).toEqual({ label: 'Trip cancellation charges', title: null, refNo: null, raised: null });
    expect(decidedRequestLines(ALL_KINDS[3]!)).toEqual({ label: 'Change after confirmation', title: null, refNo: 'CR-2026-000030', raised: 'Raised by you' });
    expect(decidedRequestLines(ALL_KINDS[4]!)).toMatchObject({ label: 'Supplier payment', refNo: 'SP-2026-000004' });
    expect(decidedByText(ALL_KINDS[0]!)).toBe('You');
    expect(decidedByText(ALL_KINDS[3]!)).toBe('Synthetic Manager Delhi');
    expect(decidedByText({ ...ALL_KINDS[3]!, decidedByName: null })).toBe('Another Manager');
  });

  it('truncated: the line says to search', () => {
    const html = render({ view: 'decided', decided: { days: 30, truncated: true, items: ALL_KINDS } });
    expect(html).toContain('data-testid="approvals-decided-truncated"');
    expect(html).toContain('Showing the newest 200. Search by Deal reference to find an older one.');
  });

  it('the search keeps the Decided tab and narrows the rows; no match says so', () => {
    const html = render({ view: 'decided', q: '004', decided: { days: 30, truncated: false, items: ALL_KINDS } });
    expect(html).toContain('<input type="hidden" name="view" value="decided"/>');
    expect(html).toContain('SYN-QU5-004');
    expect(html).not.toContain('SYN-QU5-001');
    const none = render({ view: 'decided', q: 'SYN-NONE', decided: { days: 30, truncated: false, items: ALL_KINDS } });
    expect(none).toContain('No decision in the last 30 days for a Deal reference containing “SYN-NONE”.');
    expect(none).toContain('href="/app/approvals?view=decided"');
  });

  it('empty and failed states', () => {
    const empty = render({ view: 'decided', decided: { days: 30, truncated: false, items: [] } });
    expect(empty).toContain('Nothing decided in the last 30 days');
    expect(empty).toContain('Approved and returned requests appear here for 30 days.');
    expect(empty).not.toContain('<table');
    const failed = render({ view: 'decided', decided: 'error' });
    expect(failed).toContain('Decided requests could not be loaded');
    expect(failed).toContain('Nothing was changed. Reload the page.');
    expect(failed).toContain('role="alert"');
  });
});

describe('manager_approvals_decided: command, DTO and server read', () => {
  const wire = (over: Record<string, unknown> = {}) => ({ days: 30, truncated: false, items: ALL_KINDS, ...over });

  it('calls the RPC with p_days and refuses a malformed reply', async () => {
    const calls: Array<[string, unknown]> = [];
    await managerApprovalsDecided({ rpc: async (fn: string, args: unknown) => (calls.push([fn, args]), { data: wire(), error: null }) } as never);
    expect(calls).toEqual([['manager_approvals_decided', { p_days: 30 }]]);
    await expect(managerApprovalsDecided({ rpc: async () => ({ data: { days: 30 }, error: null }) } as never)).rejects.toBeInstanceOf(ApprovalsReadError);
  });

  it('the DTO keeps the allowlisted keys, drops unknown kinds and unknown keys, refuses a malformed row', () => {
    const view = toDecidedApprovalsView(wire({ items: [{ ...ALL_KINDS[0]!, amountPaise: '100', reason: 'x' }, { ...ALL_KINDS[1]!, kind: 'refund' }] }))!;
    expect(view.items).toHaveLength(1);
    expect(Object.keys(view.items[0]!).sort()).toEqual(Object.keys(ALL_KINDS[0]!).sort());
    expect(toDecidedApprovalsView(wire({ items: [{ ...ALL_KINDS[0]!, decision: 'maybe' }] }))).toBeNull();
    expect(toDecidedApprovalsView(wire({ days: 0 }))).toBeNull();
    expect(toDecidedApprovalsView(null)).toBeNull();
  });

  it('a refusal reads as an empty list; any other failure throws a plain message', async () => {
    const refused = staffWith(async () => ({ data: null, error: { code: '42501', message: 'not_authorized' } }));
    expect(await loadDecidedApprovals(refused)).toEqual({ days: 30, truncated: false, items: [] });
    const failed = staffWith(async () => ({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }));
    await expect(loadDecidedApprovals(failed)).rejects.toThrow('Could not load approvals. Please retry.');
    const ok = await loadDecidedApprovals(staffWith(async () => ({ data: wire(), error: null })));
    expect(ok.items.map((r) => r.kind)).toEqual([...DECIDED_KINDS]);
  });
});
