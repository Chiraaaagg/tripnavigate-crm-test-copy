import type { ReactNode } from 'react';
import { PageHeader } from '@/components/ui/page-header';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { BillDrawer } from '@/views/customer-documents/bill-forms';
import { billName } from '@/views/customer-documents/bill-labels';
import { BillPanelBody, type BillPanelActions } from '@/views/customer-documents/bill-panel';
import { BillSettingsView } from '@/views/customer-documents/bill-settings-view';
import type { BillDealGroup, BillPanelDetail, BillRow, BillsByDealPage, BillsFilter, DealBillSummary, FlightSplitsView, OfficialRefsView, PilotCheckView } from '@/views/customer-documents/bill-types';
import { BillsListLoading, BillsListView, BillsNoAccess } from '@/views/customer-documents/bills-list';
import { DealBillsCard } from '@/views/customer-documents/deal-bills-card';
import { DealCustomerDocumentsCard, type DocActions } from '@/views/customer-documents/deal-card';
import { PilotCheckLoading, PilotCheckScreen, type PilotActions } from '@/views/customer-documents/pilot-check';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import { INBOX, INBOX_ACCOUNTS } from './acc-fixtures';
import { accNoticeNoop } from './acc-preview-actions';
import { DEAL_AUTO_READY, DEAL_ID as DOCS_DEAL_ID } from './acc3-bills-fixtures';
import * as DocStandIns from './acc3-bills-preview-actions';
import {
  A_FLT,
  A_PKG,
  B_HTL1,
  B_HTL2_READY,
  C_FLT1_HELD,
  GROUPS,
  MANAGER_GROUPS,
  OFFICIAL_COST_CHANGED,
  OFFICIAL_MATCHED,
  OFFICIAL_NOT_PAIRED,
  panelDetail,
  PILOT,
  PILOT_EMPTY,
  PILOT_MANAGER,
  PILOT_MONTHS,
  READY_GROUPS,
  SETTINGS_ENTITY,
  SETTINGS_UNKNOWN,
  SPLITS,
  SUMMARY,
  SUMMARY_SALES,
  SUMMARY_WAITING,
} from './b6-bills-fixtures';
import { inSettings, settingsOwner } from './settings-preview-frame';

/*
 * LOCAL DESIGN-REVIEW GALLERY: issues batch 6 Bills screens (contract 10.6):
 * the Bills list grouped by Deal with "Ready to release" and the completed
 * lines, the bill panel (official invoice block, "Split ticket cost",
 * "Includes a discount of …"), the Pilot check, the Deal bills card and
 * Settings › Bills. Synthetic props (b6-bills-fixtures.ts) and stand-in
 * actions that read and write nothing; the gallery is a 404 outside the
 * local preview mode. Addresses: /preview/<name> for every key of `states`.
 */

type Result = { ok: true; message: string } | { ok: false; code: string; message: string; field?: string };

async function settle(r: Result): Promise<Result> {
  await new Promise((resolve) => setTimeout(resolve, 60));
  return r;
}
async function b6OfficialSaved(): Promise<Result> {
  'use server';
  return settle({ ok: true, message: 'Synthetic preview: official invoice number saved.' });
}
async function b6OfficialRefused(): Promise<Result> {
  'use server';
  return settle({ ok: false, code: 'official_invoice_on_deal', message: 'SYN/2627/0214 is already linked to a bill of another Deal. An official number belongs to one Deal.', field: 'invoiceRef' });
}
async function b6Done(): Promise<Result> {
  'use server';
  return settle({ ok: true, message: 'Synthetic preview: saved with your reason.' });
}
async function b6CostChecked(): Promise<Result> {
  'use server';
  return settle({ ok: true, message: 'Synthetic preview: cost marked as checked.' });
}
async function b6SplitSaved(): Promise<Result> {
  'use server';
  return settle({ ok: true, message: 'Ticket cost split saved.' });
}
async function b6PilotAdded(): Promise<Result> {
  'use server';
  return settle({ ok: true, message: 'Synthetic preview: added to the list.' });
}
async function b6PilotBranchesEmpty(): Promise<Result> {
  'use server';
  return settle({ ok: false, code: 'wrong_state', message: 'Bills are switched on, so keep at least one branch in the billing pilot. Switch bills off first to empty the list.', field: 'branchIds' });
}

const act = (a: unknown) => a as DecisionAction;

const accountsViewer: ShellViewer = {
  displayName: 'Synthetic Accounts 1',
  primaryRole: 'Accounts',
  primaryBranch: 'Jodhpur',
  canAdministerStaff: false,
  canManageGrants: false,
  canUseAccounts: true,
  canSeeAccountsDesk: true,
};
const managerViewer: ShellViewer = { ...accountsViewer, displayName: 'Synthetic Manager Jodhpur', primaryRole: 'Manager', canUseAccounts: false, canSeeAccountsDesk: false, canSeeBranchMoney: true, canSeeApprovals: true, canSeeLeads: true };
const salesViewer: ShellViewer = { ...accountsViewer, displayName: 'Synthetic Sales Jodhpur', primaryRole: 'Sales', canUseAccounts: false, canSeeAccountsDesk: false, canSeeOwnDues: true, canSeeLeads: true };
const purchaseViewer: ShellViewer = { ...accountsViewer, displayName: 'Synthetic Purchase Jodhpur', primaryRole: 'Purchase', canUseAccounts: false, canSeeAccountsDesk: false, canSeePurchaseTasks: true };

const NOOP = accNoticeNoop as never;
function shell(viewer: ShellViewer, path: string, body: ReactNode) {
  return (
    <StaffShell viewer={viewer} currentPath={path} notices={{ api: { inbox: NOOP, history: NOOP, mark: NOOP, markAllRead: NOOP, setSound: NOOP }, realtime: null, preview: { inbox: viewer === accountsViewer ? INBOX_ACCOUNTS : INBOX } }}>
      {body}
    </StaffShell>
  );
}

const ACCOUNTS = { kind: 'accounts' as const, entityName: 'Synthetic Holidays Pvt Ltd' };
const MANAGER = { kind: 'manager' as const, branchNames: ['Jodhpur'] };
const BRANCHES = [
  { id: 'a0000011-0000-4000-8000-000000000011', name: 'Jodhpur' },
  { id: 'a0000012-0000-4000-8000-000000000012', name: 'Delhi' },
];
const page = (items: BillDealGroup[]): BillsByDealPage => ({ items, hasMore: false, nextAfter: null });

const PANEL_ACTIONS: BillPanelActions = {
  addOfficial: act(b6OfficialSaved),
  markNoOfficial: act(b6Done),
  withdrawOfficial: act(b6Done),
  markCostChecked: act(b6CostChecked),
  saveFlightSplit: act(b6SplitSaved),
};
const PILOT_ACTIONS: PilotActions = { addExtra: act(b6PilotAdded), withdrawExtra: act(b6Done) };

function list(viewer: ShellViewer, filter: BillsFilter, p: BillsByDealPage | 'error', panel?: ReactNode, openDoc?: string) {
  return shell(
    viewer,
    '/app/accounts/documents',
    <BillsListView viewer={viewer === managerViewer ? MANAGER : ACCOUNTS} filter={filter} page={p} branches={viewer === managerViewer ? [] : BRANCHES} openDoc={openDoc ?? null} panel={panel} />,
  );
}

function withPanel(
  state: string,
  bill: BillRow,
  opts: { viewer?: ShellViewer; groups?: BillDealGroup[]; official?: OfficialRefsView | null | 'error'; splits?: FlightSplitsView | null; detail?: Partial<BillPanelDetail>; actions?: BillPanelActions | null; focus?: string } = {},
) {
  const viewer = opts.viewer ?? accountsViewer;
  const groups = opts.groups ?? GROUPS;
  const g = groups.find((x) => x.bills.some((b) => b.documentId === bill.documentId))!;
  const manager = viewer === managerViewer;
  const panel = (
    <BillDrawer title={billName(bill)} description={`${g.dealReference} · ${g.branchName}`} closeHref={`/preview/${state.replace(/-panel.*$/, '-list')}`} focus={opts.focus ?? null}>
      <BillPanelBody
        detail={panelDetail(bill, g, opts.detail)}
        viewer={manager ? 'manager' : 'accounts'}
        official={opts.official ?? null}
        splits={opts.splits ?? null}
        otherBills={g.bills.filter((b) => b.documentId !== bill.documentId)}
        actions={manager ? null : opts.actions === undefined ? PANEL_ACTIONS : opts.actions}
        printHref={bill.status === 'released' ? `/app/deals/${g.dealId}/documents/${bill.documentId}` : null}
        dealHref={manager ? `/app/deals/${g.dealId}` : `/app/accounts/deals/${g.dealId}`}
      />
    </BillDrawer>
  );
  return list(viewer, {}, page(groups), panel, bill.documentId);
}

function pilot(viewer: ShellViewer, check: PilotCheckView | 'error', actions: PilotActions | null = PILOT_ACTIONS) {
  return shell(viewer, '/app/accounts/documents/pilot', <PilotCheckScreen check={check} months={PILOT_MONTHS} branches={viewer === managerViewer ? [BRANCHES[0]!] : BRANCHES} actions={actions} />);
}

function dealPage(viewer: ShellViewer, summary: DealBillSummary | 'error', path = '/app/accounts/deals') {
  return shell(
    viewer,
    path,
    <div className="flex flex-col gap-5">
      <PageHeader eyebrow="Deal · SYN-JOD-101" title="Synthetic family trip to the coast" />
      <DealBillsCard summary={summary} />
    </div>,
  );
}

const DOC_ACTIONS: DocActions = {
  createDraft: act(DocStandIns.docOk),
  refresh: act(DocStandIns.docOk),
  release: act(DocStandIns.docReleaseOk),
  discard: act(DocStandIns.docOk),
  cancel: act(DocStandIns.docOk),
  replace: act(DocStandIns.docOk),
  linkTally: act(DocStandIns.docOk),
  retryPdf: act(DocStandIns.docOk),
};

/** Review minor 17: the Deal page Documents tab with the Bills area open: the Bills card and, beside it, the
 *  Customer documents card where Accounts release a bill by hand ("Release as …" after the preview). */
function dealDocuments() {
  return shell(
    accountsViewer,
    '/app/accounts/deals',
    <div className="flex flex-col gap-5">
      <PageHeader eyebrow="Deal · SYN-JOD-101" title="Synthetic family trip to the coast" />
      <DealBillsCard summary={SUMMARY} />
      <DealCustomerDocumentsCard docs={DEAL_AUTO_READY} dealId={DOCS_DEAL_ID} actions={DOC_ACTIONS} numberPrefix="10101" />
    </div>,
  );
}

function settings(action: DecisionAction | null, entity = SETTINGS_ENTITY) {
  return inSettings(settingsOwner, '/app/admin/accounts', <BillSettingsView entities={[entity]} action={action} />);
}

const states: Record<string, () => ReactNode> = {
  /* Accounts › Bills */
  'b6-bills-list': () => list(accountsViewer, {}, page(GROUPS)),
  'b6-bills-list-ready': () => list(accountsViewer, { ready: true }, page(READY_GROUPS)),
  'b6-bills-list-ready-empty': () => list(accountsViewer, { ready: true }, page([])),
  'b6-bills-list-held': () => list(accountsViewer, { show: 'held' }, page([GROUPS[2]!])),
  'b6-bills-list-search-empty': () => list(accountsViewer, { q: 'SYN-NONE-999' }, page([])),
  'b6-bills-list-empty': () => list(accountsViewer, {}, page([])),
  'b6-bills-list-error': () => list(accountsViewer, {}, 'error'),
  'b6-bills-list-loading': () => shell(accountsViewer, '/app/accounts/documents', <BillsListLoading />),
  'b6-bills-list-manager': () => list(managerViewer, {}, page(MANAGER_GROUPS)),
  'b6-bills-list-no-access': () => shell(purchaseViewer, '/app/accounts/documents', <BillsNoAccess />),

  /* The bill panel (`?doc=`) */
  'b6-bills-panel-not-paired': () => withPanel('b6-bills-panel-not-paired', A_FLT, { official: OFFICIAL_NOT_PAIRED, focus: 'official' }),
  'b6-bills-panel-official-refused': () =>
    withPanel('b6-bills-panel-official-refused', A_FLT, { official: OFFICIAL_NOT_PAIRED, actions: { ...PANEL_ACTIONS, addOfficial: act(b6OfficialRefused) } }),
  'b6-bills-panel-discount': () => withPanel('b6-bills-panel-discount', A_PKG, { official: OFFICIAL_MATCHED }),
  'b6-bills-panel-cost-changed': () => withPanel('b6-bills-panel-cost-changed', B_HTL1, { official: OFFICIAL_COST_CHANGED, detail: { recordedCostPaise: '1820000' }, focus: 'cost' }),
  'b6-bills-panel-ready': () => withPanel('b6-bills-panel-ready', B_HTL2_READY, { detail: { rowVersion: 2 } }),
  'b6-bills-panel-split': () => withPanel('b6-bills-panel-split', C_FLT1_HELD, { splits: SPLITS, focus: 'split' }),
  'b6-bills-panel-official-error': () => withPanel('b6-bills-panel-official-error', A_FLT, { official: 'error' }),
  'b6-bills-panel-manager': () => withPanel('b6-bills-panel-manager', A_PKG, { viewer: managerViewer, groups: MANAGER_GROUPS, official: { ...OFFICIAL_MATCHED, viewer: 'manager', canEdit: false } }),

  /* Accounts › Bills › Pilot check */
  'b6-bills-pilot': () => pilot(accountsViewer, PILOT),
  'b6-bills-pilot-empty': () => pilot(accountsViewer, PILOT_EMPTY),
  'b6-bills-pilot-error': () => pilot(accountsViewer, 'error'),
  'b6-bills-pilot-loading': () => shell(accountsViewer, '/app/accounts/documents/pilot', <PilotCheckLoading />),
  'b6-bills-pilot-manager': () => pilot(managerViewer, PILOT_MANAGER, null),

  /* Deal bills card */
  'b6-bills-deal-card': () => dealPage(accountsViewer, SUMMARY),
  'b6-bills-deal-card-waiting': () => dealPage(accountsViewer, SUMMARY_WAITING),
  'b6-bills-deal-card-sales': () => dealPage(salesViewer, SUMMARY_SALES, '/app/deals'),
  'b6-bills-deal-card-error': () => dealPage(accountsViewer, 'error'),
  'b6-bills-deal-documents': () => dealDocuments(),
  // Review minor 22: the same Accounts person once the Bills area is open (canSeeBills): the menu lists "Bills".
  // Every other state keeps canSeeBills unset, the switches-Off menu.
  'b6-bills-menu-open': () => dealPage({ ...accountsViewer, canSeeBills: true }, SUMMARY),

  /* Settings › Bills */
  'b6-bills-settings': () => settings(act(b6Done)),
  'b6-bills-settings-refused': () => settings(act(b6PilotBranchesEmpty)),
  'b6-bills-settings-unknown': () => settings(act(b6Done), SETTINGS_UNKNOWN),
  'b6-bills-settings-read-only': () => settings(null),
};

export const B6_BILLS_STATES = Object.keys(states);

export function renderB6BillsState(state: string): ReactNode | null {
  const render = states[state];
  return render ? render() : null;
}
