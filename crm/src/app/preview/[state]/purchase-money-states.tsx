import type { ReactNode } from 'react';
import ApprovalsLoading from '@/app/app/approvals/loading';
import type { KeptApprovalsView } from '@/modules/approvals/contracts';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import { ManagerApprovalsPage, type ManagerApprovalActions, type ManagerCancellation } from '@/views/purchase/manager-approvals';
import { ACC_MONEY_OUT_STATES } from './acc-money-out-states';
import * as CF from './acc3-changes-fixtures';
import * as CR from './acc3-changes-preview-actions';
import { FARE_ROWS } from './flight-fixtures';
import * as FL from './flight-preview-actions';
import { pmPreviewDecideAction } from './pm-preview-actions';

/*
 * Purchase build preview states (pm-): the Manager's Approvals page, plus the
 * Accounts go-ahead, supplier payments, supplier invoices and company funding
 * states, which live in acc-money-out-states.tsx (redesign R4) and are spread
 * in below under their pm-accounts- names. Synthetic props only (example names, made-up amounts, SYN- deal
 * references, no real supplier, bank or customer data). Rendered by the
 * design-review gallery, never in production.
 */

const managerViewer: ShellViewer = {
  displayName: 'Synthetic Manager Jodhpur',
  primaryRole: 'Manager',
  primaryBranch: 'Jodhpur',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeePurchaseTasks: true,
};

const act = (a: unknown) => a as DecisionAction;
const id = (n: number, prefix = 'd') => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ---------------------------------------------------------------------------
// Manager approvals (declutter DC5): three groups, one table each, Details drawer
// ---------------------------------------------------------------------------

const costRows: KeptApprovalsView['costsAboveBudget'] = [
  { taskId: id(24), dealReference: 'SYN-DEL-010', serviceTitle: 'Example Palace Hotel, Udaipur', supplierName: 'Example Palace Partners', versionNo: 3, amountPaise: '3840000', budgetPaise: '3600000', proposedAt: '2026-11-01T08:00:00Z', proposedByName: 'Synthetic Purchase Colleague', canApprove: true, contractState: 'differs', contractTotalPaise: '3520000', contractDeviationReason: 'Festival week: the hotel added a surcharge not in the contract.' },
  { taskId: id(27), dealReference: 'SYN-DEL-013', serviceTitle: 'Example desert camp, Jaisalmer', supplierName: 'Example Camps (example)', versionNo: 1, amountPaise: '1250000', budgetPaise: '1000000', proposedAt: '2026-11-02T05:30:00Z', proposedByName: 'Synthetic Manager Jodhpur', canApprove: false, contractState: 'matches', contractTotalPaise: '1250000', contractDeviationReason: null },
];

const cancellationDetails: ManagerCancellation[] = [
  {
    cancellationId: id(81),
    dealId: id(13),
    dealReference: 'SYN-DEL-012',
    branchName: 'Jodhpur',
    status: 'sent_to_manager',
    reason: 'The customer cancelled the trip after a family emergency.',
    openedAt: '2026-10-31T06:00:00Z',
    openedByName: 'Synthetic Manager Jodhpur',
    sentAt: '2026-11-01T10:00:00Z',
    sentByName: 'Synthetic Purchase Jodhpur',
    decidedAt: null,
    decidedByName: null,
    returnReason: null,
    rowVersion: 3,
    charges: [
      { taskId: id(25), itemTitle: 'Example Lake Hotel, Udaipur', revisionNo: 1, supplierId: id(46), supplierName: 'Example Lake Partners', committedCostPaise: '3000000', supplierKeepsPaise: '900000', supplierRefundPaise: '2100000', note: null, creditNoteEvidenceId: null, enteredAt: '2026-11-01T09:00:00Z', enteredByName: 'Synthetic Purchase Jodhpur' },
      { taskId: id(26), itemTitle: 'Example city tour, Udaipur', revisionNo: 1, supplierId: id(47), supplierName: 'Example Tours (example)', committedCostPaise: '1500000', supplierKeepsPaise: '300000', supplierRefundPaise: '1200000', note: null, creditNoteEvidenceId: null, enteredAt: '2026-11-01T09:10:00Z', enteredByName: 'Synthetic Purchase Jodhpur' },
    ],
    totalKeepsPaise: '1200000',
    totalRefundPaise: '3300000',
    canDecide: true,
  },
];

// Rows this Manager may decide: one cost, one fare, one cancellation and two changes (the removal waits for charges but counts).
const COUNTS = { costs: 1, fares: 1, cancellations: 1, changes: 2, total: 5 };
const NO_COUNTS = { costs: 0, fares: 0, cancellations: 0, changes: 0, total: 0 };

const managerActions: ManagerApprovalActions = {
  approveCost: pmPreviewDecideAction as unknown as DecisionAction,
  decideFares: act(FL.flDecideFaresAction),
  decideCancellation: pmPreviewDecideAction as unknown as DecisionAction,
  decideChange: act(CR.crDecideOk),
};

function manager(body: ReactNode) {
  return (
    <StaffShell viewer={managerViewer} currentPath="/app/approvals">
      {body}
    </StaffShell>
  );
}

type PageProps = Parameters<typeof ManagerApprovalsPage>[0];

function approvalsPage(over: Partial<PageProps> = {}) {
  return manager(
    <ManagerApprovalsPage
      counts={COUNTS}
      costs={costRows}
      fares={FARE_ROWS}
      cancellations={cancellationDetails}
      changes={[CF.ROW_CHANGE, CF.ROW_REMOVE_MISSING]}
      changeReviews={{ [CF.ROW_CHANGE.id]: CF.REVIEW_CHANGE }}
      removalCharges={{ [CF.ROW_REMOVE_MISSING.id]: CF.CHARGES_MISSING }}
      actions={managerActions}
      {...over}
    />,
  );
}

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

const STATES: Record<string, () => ReactNode> = {
  ...ACC_MONEY_OUT_STATES,
  'dc-approvals': () => approvalsPage(),
  // Only requests this Manager may not decide: every row shown with its reason, nothing counted.
  'dc-approvals-own': () =>
    approvalsPage({
      counts: NO_COUNTS,
      costs: [costRows[1]!],
      fares: [FARE_ROWS[1]!],
      cancellations: [{ ...cancellationDetails[0]!, canDecide: false }],
      changes: [CF.ROW_SELF],
      changeReviews: {},
      removalCharges: {},
    }),
  'dc-approvals-details-cost': () => approvalsPage({ preview: { open: `cost-${costRows[0]!.taskId}-${costRows[0]!.versionNo}` } }),
  'dc-approvals-details-cancel': () => approvalsPage({ preview: { open: `cancel-${cancellationDetails[0]!.cancellationId}` } }),
  'dc-approvals-details-change': () => approvalsPage({ preview: { open: `change-${CF.ROW_CHANGE.id}` } }),
  'dc-approvals-details-own': () => approvalsPage({ preview: { open: `cost-${costRows[1]!.taskId}-${costRows[1]!.versionNo}` } }),
  // A return with a too-short note: refused on the page, the typed text kept.
  'dc-approvals-return-short': () => approvalsPage({ preview: { open: `fare-${FARE_ROWS[0]!.approvalId}`, note: 'Too high', noteError: 'Not returned: say why, in 10 to 500 characters.' } }),
  // The server refused (someone changed it meanwhile): the typed note stays.
  'dc-approvals-refused': () =>
    approvalsPage({
      actions: { ...managerActions, decideChange: act(CR.crDecideVersionChanged) },
      preview: { open: `change-${CF.ROW_CHANGE.id}`, note: 'Approved after a call with the customer today.', result: { ok: false, code: 'version_changed', message: 'Someone changed this since you opened it. Reload the page and check again.' } },
    }),
  'dc-approvals-unknown': () => approvalsPage({ cancellations: 'error', changes: 'error' }),
  'dc-approvals-more': () => approvalsPage({ counts: { ...COUNTS, costs: 61, total: 65 } }),
  'dc-approvals-empty': () => approvalsPage({ counts: NO_COUNTS, costs: [], fares: [], cancellations: [], changes: [] }),
  'dc-approvals-loading': () => manager(<ApprovalsLoading />),
};

export const PURCHASE_MONEY_STATES = Object.keys(STATES);

export function renderPurchaseMoneyState(state: string): ReactNode | null {
  const render = STATES[state];
  return render ? render() : null;
}
