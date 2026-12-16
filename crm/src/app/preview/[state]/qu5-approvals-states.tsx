import type { ReactNode } from 'react';
import type { DecidedApprovalRow, DecidedApprovalsView, KeptApprovalsView } from '@/modules/approvals/contracts';
import type { AccountsClaimsFilter, AccountsClaimsPage, AccountsDealLookup } from '@/modules/finance/contracts';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { AccountsClaimsListView } from '@/views/b11/accounts-claims';
import { AccountsQueueView } from '@/views/finance-views';
import { ManagerApprovalsPage, type ManagerApprovalActions } from '@/views/purchase/manager-approvals';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import * as CF from './acc3-changes-fixtures';
import * as CR from './acc3-changes-preview-actions';
import { accounts, queueItems } from './finance-states';
import { FARE_ROWS } from './flight-fixtures';
import * as FL from './flight-preview-actions';
import { pmPreviewDecideAction } from './pm-preview-actions';

/*
 * Issues batch 5 (QU5) preview states: the Manager's Approvals tabs (To
 * approve and Decided) with the Deal reference search, and the Accounts
 * searches (Packages to approve, Customer payments). Synthetic props only
 * (SYN- references, example names, made-up amounts); rendered by the
 * design-review gallery (tests/e2e/qu5-approvals.e2e.ts), never in production.
 */

const managerViewer: ShellViewer = {
  displayName: 'Synthetic Manager Jodhpur',
  primaryRole: 'Manager',
  primaryBranch: 'Jodhpur',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeePurchaseTasks: true,
};

const id = (n: number, prefix = 'e') => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const act = (a: unknown) => a as DecisionAction;

const actions: ManagerApprovalActions = {
  approveCost: act(pmPreviewDecideAction),
  decideFares: act(FL.flDecideFaresAction),
  decideCancellation: act(pmPreviewDecideAction),
  decideChange: act(CR.crDecideOk),
};

const costRows: KeptApprovalsView['costsAboveBudget'] = [
  { taskId: id(1), dealReference: 'SYN-DEL-410', serviceTitle: 'Example Palace Hotel, Udaipur', supplierName: 'Example Palace Partners', versionNo: 2, amountPaise: '3840000', budgetPaise: '3600000', proposedAt: '2026-12-10T08:00:00Z', proposedByName: 'Synthetic Purchase Colleague', canApprove: true, contractState: 'none', contractTotalPaise: null, contractDeviationReason: null },
  { taskId: id(2), dealReference: 'SYN-DEL-522', serviceTitle: 'Example desert camp, Jaisalmer', supplierName: 'Example Camps (example)', versionNo: 1, amountPaise: '1250000', budgetPaise: '1000000', proposedAt: '2026-12-11T05:30:00Z', proposedByName: 'Synthetic Manager Jodhpur', canApprove: false, contractState: 'none', contractTotalPaise: null, contractDeviationReason: null },
];

const COUNTS = { costs: 1, fares: 1, cancellations: 0, changes: 1, supplierPayments: 0, total: 3 };

function manager(body: ReactNode) {
  return (
    <StaffShell viewer={managerViewer} currentPath="/app/approvals">
      {body}
    </StaffShell>
  );
}

type PageProps = Parameters<typeof ManagerApprovalsPage>[0];

function approvals(over: Partial<PageProps> = {}) {
  return manager(
    <ManagerApprovalsPage
      counts={COUNTS}
      costs={costRows}
      fares={FARE_ROWS.slice(0, 1)}
      cancellations={[]}
      changes={[CF.ROW_CHANGE]}
      changeReviews={{ [CF.ROW_CHANGE.id]: CF.REVIEW_CHANGE }}
      actions={actions}
      {...over}
    />,
  );
}

const decidedRow = (n: number, over: Partial<DecidedApprovalRow>): DecidedApprovalRow => ({
  kind: 'cost',
  id: id(100 + n, 'f'),
  dealId: id(200 + n, 'd'),
  dealReference: 'SYN-DEL-410',
  title: 'Example Palace Hotel, Udaipur',
  refNo: null,
  decision: 'approved',
  decidedAt: `2026-12-${String(15 - n).padStart(2, '0')}T09:30:00Z`,
  decidedByName: 'Synthetic Manager Jodhpur',
  decidedByYou: true,
  raisedByName: 'Synthetic Purchase Colleague',
  raisedByYou: false,
  taskId: id(1),
  ...over,
});

export const QU5_DECIDED_ROWS: DecidedApprovalRow[] = [
  decidedRow(1, {}),
  decidedRow(2, { kind: 'fare', dealReference: 'SYN-JOD-901', title: 'Flight fares', decision: 'returned', taskId: null, raisedByName: 'Synthetic Flight Colleague' }),
  decidedRow(3, { kind: 'cancellation', dealReference: 'SYN-JOD-312', title: 'Trip cancellation charges', taskId: null, decidedByYou: false, decidedByName: 'Synthetic Manager Delhi', raisedByName: null }),
  decidedRow(4, { kind: 'change', dealReference: 'SYN-JOD-305', title: 'Change after confirmation', refNo: 'CR-2026-000030', taskId: null, decidedByYou: false, decidedByName: 'Synthetic Manager Delhi', raisedByYou: true, raisedByName: 'Synthetic Manager Jodhpur' }),
  decidedRow(5, { kind: 'supplier_payment', dealReference: 'SYN-DEL-522', title: 'Example desert camp, Jaisalmer', refNo: 'SP-2026-000004', decision: 'returned' }),
];

const decided = (over: Partial<DecidedApprovalsView> = {}): DecidedApprovalsView => ({ days: 30, truncated: false, items: QU5_DECIDED_ROWS, ...over });

// ---------------------------------------------------------------------------
// Accounts searches
// ---------------------------------------------------------------------------

const found: AccountsDealLookup[] = [
  { dealId: id(301, 'd'), dealReference: 'SYN-JDH-12345', dealTitle: 'Synthetic package to Udaipur', branchName: 'Jodhpur', hasConfirmedBooking: true },
  { dealId: id(302, 'd'), dealReference: 'SYN-JDH-123450', dealTitle: 'Synthetic family trip to Jaisalmer', branchName: 'Jodhpur', hasConfirmedBooking: false },
];

const claimsPage = (empty: boolean): AccountsClaimsPage => ({
  items: empty
    ? []
    : [
        { claimId: 'qc1', dealId: id(301, 'd'), dealReference: 'SYN-JDH-12345', dealTitle: 'Synthetic package to Udaipur', branchName: 'Jodhpur', amountPaise: '2500000', mode: 'bank_transfer', paidOn: '2026-12-08', payerName: 'Synthetic Customer A', reference: 'SYNUTR0012345', chequeNumber: null, status: 'reported' as const, displayStatus: 'reported' as const, reportedByName: 'Synthetic Sales Jodhpur', reportedAt: '2026-12-09T06:00:00Z', linkedReceiptNo: null },
        { claimId: 'qc2', dealId: id(302, 'd'), dealReference: 'SYN-JDH-123450', dealTitle: 'Synthetic family trip to Jaisalmer', branchName: 'Jodhpur', amountPaise: '800000', mode: 'upi', paidOn: '2026-12-07', payerName: 'Synthetic Customer B', reference: 'SYNUPI123450', chequeNumber: null, status: 'linked' as const, displayStatus: 'verified' as const, reportedByName: 'Synthetic Sales Jodhpur', reportedAt: '2026-12-08T06:00:00Z', linkedReceiptNo: 'R-2026-27-000009' },
      ],
  hasMore: false,
  nextAfter: null,
  totalCount: empty ? 0 : 2,
});

const claimHrefs = (ref: string) =>
  Object.fromEntries((['reported', 'linked', 'closed', 'all'] as const).map((f) => [f, `/preview/qu5-claims-search?filter=${f}&ref=${ref}`])) as Record<AccountsClaimsFilter, string>;

function accountsShell(path: string, body: ReactNode) {
  return (
    <StaffShell viewer={accounts} currentPath={path}>
      {body}
    </StaffShell>
  );
}

const STATES: Record<string, () => ReactNode> = {
  // To approve with a search that matches one cost row (the badge counts stay the totals).
  'qu5-approvals-search': () => approvals({ q: 'DEL-410' }),
  'qu5-approvals-search-none': () => approvals({ q: 'SYN-NONE-1' }),
  'qu5-approvals-decided': () => approvals({ view: 'decided', decided: decided() }),
  'qu5-approvals-decided-truncated': () => approvals({ view: 'decided', decided: decided({ truncated: true }) }),
  'qu5-approvals-decided-search': () => approvals({ view: 'decided', q: 'JOD-30', decided: decided() }),
  'qu5-approvals-decided-search-none': () => approvals({ view: 'decided', q: 'SYN-NONE-1', decided: decided() }),
  'qu5-approvals-decided-empty': () => approvals({ view: 'decided', decided: decided({ items: [] }) }),
  'qu5-approvals-decided-error': () => approvals({ view: 'decided', decided: 'error' }),
  'qu5-accounts-search': () =>
    accountsShell('/app/accounts', <AccountsQueueView items={queueItems.slice(0, 2)} filter="needs_review" lookup={{ reference: '12345', results: found, more: true }} />),
  'qu5-accounts-search-short': () =>
    accountsShell('/app/accounts', <AccountsQueueView items={queueItems.slice(0, 2)} filter="needs_review" lookup={{ reference: '9', results: [], more: false }} />),
  'qu5-accounts-search-none': () =>
    accountsShell('/app/accounts', <AccountsQueueView items={queueItems.slice(0, 2)} filter="needs_review" lookup={{ reference: 'SYN-NONE-1', results: [], more: false }} />),
  'qu5-claims-search': () =>
    accountsShell(
      '/app/accounts/claims',
      <AccountsClaimsListView page={claimsPage(false)} filter="all" hrefs={claimHrefs('12345')} moreHref={null} search={{ value: '12345', clearHref: '/preview/qu5-claims-search' }} />,
    ),
  'qu5-claims-search-none': () =>
    accountsShell(
      '/app/accounts/claims',
      <AccountsClaimsListView page={claimsPage(true)} filter="reported" hrefs={claimHrefs('SYN-NONE-1')} moreHref={null} search={{ value: 'SYN-NONE-1', clearHref: '/preview/qu5-claims-search' }} />,
    ),
};

export const QU5_APPROVALS_STATES = Object.keys(STATES);

export function renderQu5ApprovalsState(state: string): ReactNode | null {
  const render = STATES[state];
  return render ? render() : null;
}
