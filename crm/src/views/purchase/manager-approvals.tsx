import { BadgeCheck, CircleCheck, History, SearchX } from 'lucide-react';
import Link from 'next/link';
import { CountBadge, StatusBadge } from '@/components/ui/badge';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { PageHeader } from '@/components/ui/page-header';
import { QueueToolbar } from '@/components/ui/queue-toolbar';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs } from '@/components/ui/tabs';
import {
  APPROVAL_GROUP_ORDER,
  APPROVAL_GROUP_TEXT,
  DECIDED_KIND_LABEL,
  approvalsHref,
  groupCount,
  type ApprovalGroupKey,
  type ApprovalsView,
  type DecidedApprovalRow,
  type DecidedApprovalsView,
  type KeptApprovalsCounts,
} from '@/modules/approvals/contracts';
import { PURCHASE_BUILD_TEXT, A1_TEXT, type ManagerCancellationRow } from '@/modules/procurement/contracts';
import { PA_UNKNOWN_OUTCOME_TEXT, type ManagerSupplierPaymentRow } from '@/modules/payment-approval/contracts';
import { PFIELD } from '@/modules/procurement/forms';
import type { ManagerCostAboveBudgetRow } from '@/modules/supplier-money/contracts';
import { dayText } from '../accounts-desk/labels';
import { matchesSearch } from '../department/queue-show';
import { CostContractNotice } from '../accounts/contract-compare';
import type { DecisionAction } from '../accounts/supplier-forms';
import { byText, inr, whenText } from '../accounts/supplier-kit';
import { changeApprovalRow } from '../booking-changes/approvals';
import type { ChangeRequestListRow, ChangeReviewView, RemovalChargesView } from '../booking-changes/types';
import type { ManagerCancellationKeys } from '../cancellations/types';
import { fareApprovalRow } from '../flight/manager-fares';
import type { ManagerFlightFareRow } from '../flight/types';
import { ApprovalDecisionCell, type ApprovalDrawerPreview, type ApprovalRowInput } from './manager-approval-forms';
import { ManagerSupplierPaymentsGroup } from './manager-supplier-payments';

/*
 * Manager · Approvals, declutter DC5 (owner, 3 December 2026; prototype
 * 80-manager.js `waitingView`, `groupSection`, `decisionCell`). One view,
 * "Waiting for you", with three groups in this order: costs above budget
 * (hotel and service costs and flight fares together), trip cancellation
 * charges and changes after confirmation. One table per group: Request ·
 * Deal · Amount · Decision, with Approve, Return and Details on the row. A
 * group with nothing waiting is not shown; the empty ones are named in one
 * closing line. Supplier payments, company funding, refunds, write-offs,
 * rate contracts, bank details and supplier checks are no longer here.
 *
 * Payment approval (contract batch 3, section 8.2; owner, 16 December 2026):
 * while supplier payment approval is On (or a request still waits), a
 * "Supplier payments" group comes second, after costs above budget, with its
 * own columns (manager-supplier-payments.tsx). A Branch Manager may approve
 * on Deals they sell, never their own request.
 *
 * The counts come from manager_approvals_kept() (own requests left out), the
 * same numbers as the menu badge and the Home row. Who may decide stays with
 * the database: the screen follows canApprove / canDecide / can per row, and
 * every decision command checks again and refuses a person's own request.
 */

export interface ManagerApprovalActions {
  /** approveOverBudgetAction (taskId, versionNo; approve only). */
  approveCost: DecisionAction;
  /** decideFlightFareApprovalAction. */
  decideFares: DecisionAction;
  /** decideCancellationAction. */
  decideCancellation: DecisionAction;
  /** decideChangeAction. */
  decideChange: DecisionAction;
  /** PA: decideSupplierPaymentAction (approve or return a supplier payment request). */
  decideSupplierPayment?: DecisionAction;
}

/** Stand-in when a caller passes no supplier payment action (old preview fixtures): every press is refused in words. */
const noSupplierPaymentAction: DecisionAction = async () => ({ ok: false, code: 'unexpected', message: PA_UNKNOWN_OUTCOME_TEXT }) as never;

const DESCRIPTION = 'Costs above budget, cancellation charges and changes after confirmation.';
const DESCRIPTION_PA = 'Costs above budget, supplier payments, cancellation charges and changes after confirmation.';

/** QU5: the page description (both tabs). */
export const APPROVALS_PAGE_DESCRIPTION = 'Requests that need your decision, and what was decided in the last 30 days.';

/** QU5 (contract 5.2): the words of the two tabs, the search and the Decided tab. */
export const QU5_APPROVALS_TEXT = {
  tabsLabel: 'Approvals views',
  toApprove: 'To approve',
  decided: 'Decided',
  searchLabel: 'Search by Deal reference',
  searchPlaceholder: 'Deal reference',
  nothingTitle: 'Nothing to approve',
  waitingYou: 'Waiting on: you',
  waitingOther: 'Waiting on: another Manager',
  noMatch: (q: string) => `No request waiting for a Deal reference containing “${q}”.`,
  decidedCaption: 'Decided in the last 30 days, newest first',
  decidedTruncated: 'Showing the newest 200. Search by Deal reference to find an older one.',
  decidedEmptyTitle: 'Nothing decided in the last 30 days',
  decidedEmptyText: 'Approved and returned requests appear here for 30 days.',
  decidedNoMatch: (q: string) => `No decision in the last 30 days for a Deal reference containing “${q}”.`,
  decidedFailedTitle: 'Decided requests could not be loaded',
  decidedFailedText: 'Nothing was changed. Reload the page.',
  clearSearch: 'Clear search',
} as const;

/** QU5: the "Waiting on" words of a To approve row (the viewer may decide it, or another Manager does). */
export function waitingOnText(decidable: boolean): string {
  return decidable ? QU5_APPROVALS_TEXT.waitingYou : QU5_APPROVALS_TEXT.waitingOther;
}

/** QU5: rows whose Deal reference contains every search word (empty search keeps every row). */
export function filterByDealReference<T extends { dealReference: string }>(rows: readonly T[], q: string): T[] {
  return q ? rows.filter((r) => matchesSearch(q, [r.dealReference])) : [...rows];
}

export type ManagerCancellation = ManagerCancellationRow & ManagerCancellationKeys;

const linkClass = cn('rounded-chip font-semibold text-brand-strong underline-offset-4 hover:text-brand-deep hover:underline', focusRing);

const countText = (n: number) => n.toLocaleString('en-IN');
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Where the rest of a long list can be worked (only lists with such a page). */
export interface MoreLink {
  href: string;
  label: string;
}

/**
 * The reads send at most 50 rows per list. When the waiting count is larger
 * than the rows this person may decide on the page, say so (and point to the
 * page that lists them all, if there is one).
 */
export function ShowingLine({ shown, total, more }: { shown: number; total: number; more?: MoreLink }) {
  if (total <= shown) return null;
  return (
    <p className="m-0 text-sm text-quiet" data-testid="approvals-showing">
      Showing {countText(shown)} of {countText(total)}.{' '}
      {more ? (
        <Link href={more.href} className={linkClass}>
          {more.label}
        </Link>
      ) : (
        'The next ones appear here as these are decided.'
      )}
    </p>
  );
}

/* ---------------------------------------------------------------------------
 * Rows per kind (fares: flight/manager-fares.tsx; changes:
 * booking-changes/approvals.tsx).
 * ------------------------------------------------------------------------- */

function aboveBudgetPaise(amountPaise: string, budgetPaise: string): string | null {
  try {
    const above = BigInt(amountPaise) - BigInt(budgetPaise);
    return above > 0n ? above.toString() : null;
  } catch {
    return null;
  }
}

/** A hotel or service cost above the Sales budget: approve only (there is no return command for it). */
export function costApprovalRow(c: ManagerCostAboveBudgetRow, approveCost: DecisionAction): ApprovalRowInput {
  const above = aboveBudgetPaise(c.amountPaise, c.budgetPaise);
  return {
    key: `cost-${c.taskId}-${c.versionNo}`,
    decidable: c.canApprove,
    recordName: `${c.serviceTitle}, rate version ${c.versionNo}`,
    request: {
      title: c.serviceTitle,
      href: `/app/purchase/${c.taskId}?tab=work`,
      sub: `${c.supplierName ?? 'Supplier not recorded'} · rate version ${c.versionNo}`,
      raisedBy: c.proposedByName,
      raisedAt: c.proposedAt,
    },
    deal: { reference: c.dealReference },
    amount: { paise: c.amountPaise, lines: [above ? `${inr(above)} above budget` : null, c.contractState === 'differs' ? 'Differs from contract' : null].filter((x): x is string => !!x) },
    decision: {
      action: approveCost,
      fields: { [PFIELD.taskId]: c.taskId, [PFIELD.versionNo]: c.versionNo },
      decisionField: null,
      reasonField: PFIELD.reason,
      requestIdField: null,
      disabledReason: c.canApprove ? null : 'You can’t approve your own price. Another Manager decides.',
      noteOnApprove: false,
    },
    details: {
      title: `Cost above budget · ${c.serviceTitle}`,
      description: `Cost above budget · ${inr(c.amountPaise)}`,
      approveEffect: A1_TEXT.approveCostHelp,
      body: (
        <div className="flex flex-col gap-4">
          <SummaryList>
            <SummaryRow label="Deal">{c.dealReference}</SummaryRow>
            <SummaryRow label="Supplier">{c.supplierName ?? 'Not recorded'}</SummaryRow>
            <SummaryRow label="Rate version">{String(c.versionNo)}</SummaryRow>
            <SummaryRow label="Final rate" numeric>
              {inr(c.amountPaise)}
            </SummaryRow>
            <SummaryRow label="Sales budget" numeric>
              {inr(c.budgetPaise)}
            </SummaryRow>
            {above ? (
              <SummaryRow label="Above budget" numeric>
                {inr(above)}
              </SummaryRow>
            ) : null}
            <SummaryRow label="Proposed">
              {whenText(c.proposedAt)} {byText(c.proposedByName)}
            </SummaryRow>
            {c.contractState === 'matches' ? <SummaryRow label="Rate contract">Matches the rate contract</SummaryRow> : null}
          </SummaryList>
          <CostContractNotice row={c} />
        </div>
      ),
    },
  };
}

/** Trip cancellation charges sent to the Manager (procurement's manager cancellation list). */
export function cancellationApprovalRow(c: ManagerCancellation, decideCancellation: DecisionAction): ApprovalRowInput {
  const services = c.charges.length;
  const batches = c.flightCharges?.length ?? 0;
  const kept = c.chargesKeptPaise ?? c.totalKeepsPaise;
  const what = [services > 0 ? plural(services, 'service', 'services') : null, batches > 0 ? plural(batches, 'ticket batch', 'ticket batches') : null].filter(Boolean).join(' · ');
  return {
    key: `cancel-${c.cancellationId}`,
    decidable: c.canDecide,
    recordName: `cancellation charges for ${c.dealReference}`,
    request: { title: 'Trip cancelled', sub: what || 'Nothing to charge', raisedBy: c.sentByName, raisedAt: c.sentAt },
    deal: { reference: c.dealReference, href: `/app/deals/${c.dealId}`, sub: c.branchName },
    amount: { paise: kept, lines: ['Charges kept'] },
    decision: {
      action: decideCancellation,
      fields: { [PFIELD.cancellationId]: c.cancellationId, [PFIELD.rowVersion]: c.rowVersion },
      decisionField: PFIELD.decision,
      reasonField: PFIELD.reason,
      requestIdField: PFIELD.requestId,
      ret: {
        title: `Return the cancellation charges for ${c.dealReference}?`,
        effect: `They go back to ${c.sentByName ?? 'Purchase'} with your reason. Nothing is approved, paid or refunded.`,
        confirmLabel: PURCHASE_BUILD_TEXT.chargesReturnLabel,
      },
      disabledReason: c.canDecide ? null : 'You entered a charge on this trip, so another Manager decides.',
      noteOnApprove: false,
    },
    details: {
      title: `Trip cancellation charges · ${c.dealReference}`,
      description: `Trip cancellation charges · ${inr(kept)} kept`,
      body: (
        <div className="flex flex-col gap-4">
          <SummaryList>
            <SummaryRow label="Deal">
              {c.dealReference} · {c.branchName}
            </SummaryRow>
            <SummaryRow label="Reason">
              <span className="whitespace-pre-wrap">{c.reason}</span>
            </SummaryRow>
            {c.sentAt ? (
              <SummaryRow label="Sent">
                {whenText(c.sentAt)} {byText(c.sentByName)}
              </SummaryRow>
            ) : null}
            <SummaryRow label="Charges kept (suppliers and airlines)" numeric>
              {inr(kept)}
            </SummaryRow>
            <SummaryRow label="Suppliers refund" numeric>
              {inr(c.totalRefundPaise)}
            </SummaryRow>
          </SummaryList>
          {services > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-sm" aria-label="Charges per service">
              {c.charges.map((ch) => (
                <li key={ch.taskId} className="m-0 wrap-break-word">
                  <BadgeCheck aria-hidden="true" className="mr-1 inline size-3.5 text-faint" />
                  <span className="font-semibold text-ink">{ch.itemTitle}</span> · {ch.supplierName} · cost {inr(ch.committedCostPaise)} · keeps {inr(ch.supplierKeepsPaise)} · refunds {inr(ch.supplierRefundPaise)}
                </li>
              ))}
            </ul>
          ) : null}
          {batches > 0 ? <FlightChargesTable dealReference={c.dealReference} rows={c.flightCharges!} /> : null}
          {c.canDecide && services === 0 && batches === 0 ? (
            <p className="m-0 text-sm text-copy">Nothing to charge: no Purchase cost and no ticket batch on this trip. You can approve the cancellation directly.</p>
          ) : null}
        </div>
      ),
    },
  };
}

/* ---------------------------------------------------------------------------
 * Groups
 * ------------------------------------------------------------------------- */

export interface ApprovalGroupInput {
  key: ApprovalGroupKey;
  rows: ApprovalRowInput[];
  /** Waiting count from manager_approvals_kept (own requests left out). */
  count: number;
  /** The rows could not be read (the count may still be known). */
  failed?: boolean;
}

/** Which groups to show (in page order) and which to name as empty (pure; unit-tested). */
export function planApprovalGroups(groups: readonly ApprovalGroupInput[]): { shown: ApprovalGroupInput[]; empty: ApprovalGroupKey[] } {
  const ordered = APPROVAL_GROUP_ORDER.map((k) => groups.find((g) => g.key === k)).filter((g): g is ApprovalGroupInput => !!g);
  const shown = ordered.filter((g) => g.rows.length > 0 || g.count > 0 || g.failed);
  const empty = ordered.filter((g) => !shown.includes(g)).map((g) => g.key);
  return { shown, empty };
}

/** "Nothing waiting: cancellation charges, changes after confirmation." */
export function nothingWaitingText(keys: readonly ApprovalGroupKey[]): string | null {
  if (keys.length === 0) return null;
  return `Nothing waiting: ${keys.map((k) => APPROVAL_GROUP_TEXT[k].nothing).join(', ')}.`;
}

export function ManagerApprovalsPage({
  counts,
  costs,
  fares,
  cancellations,
  changes,
  changeReviews = {},
  removalCharges = {},
  supplierPayments = [],
  supplierPaymentsOn = false,
  actions,
  preview,
  view = 'to_approve',
  q = '',
  decided,
}: {
  /** manager_approvals_kept().counts: the menu badge, the Home row and this page show these. */
  counts: KeptApprovalsCounts;
  costs: ManagerCostAboveBudgetRow[];
  fares: ManagerFlightFareRow[];
  /** loadManagerCancellations; 'error' when the read failed. */
  cancellations: ManagerCancellation[] | 'error';
  /** loadChangeRequests (to_approve) with the removal route and customer charge merged in; 'error' when the read failed. */
  changes: ChangeRequestListRow[] | 'error';
  /** The old and new booking per waiting change (an unreadable one blocks its Approve). */
  changeReviews?: Record<string, ChangeReviewView | 'error'>;
  /** Supplier charges per booked removal. */
  removalCharges?: Record<string, RemovalChargesView | 'error'>;
  /** PA: manager_approvals_kept().supplierPayments (pending requests in the Manager's branch). */
  supplierPayments?: ManagerSupplierPaymentRow[];
  /** PA: supplier payment approval is On; the group is then named even when nothing waits. */
  supplierPaymentsOn?: boolean;
  actions: ManagerApprovalActions;
  /** Preview gallery only: one row's Details drawer open on first load. */
  preview?: { open: string } & ApprovalDrawerPreview;
  /** QU5: the open tab (`?view=`). On Decided the counts are not read, so the To approve tab shows no count. */
  view?: ApprovalsView;
  /** QU5: the Deal reference search (`?q=`, trimmed, at most 60 characters); '' = no search. */
  q?: string;
  /** QU5: the Decided tab's read (only read when that tab is open); 'error' when it failed. */
  decided?: DecidedApprovalsView | 'error';
}) {
  return (
    <div className="font-sans text-base text-copy">
      <PageHeader eyebrow="Branch Manager" title="Approvals" tour="approvals-heading" description={APPROVALS_PAGE_DESCRIPTION} />
      <Tabs
        label={QU5_APPROVALS_TEXT.tabsLabel}
        className="mb-4"
        items={[
          { href: approvalsHref('to_approve', q), label: QU5_APPROVALS_TEXT.toApprove, current: view === 'to_approve', count: view === 'to_approve' ? counts.total : undefined },
          { href: approvalsHref('decided', q), label: QU5_APPROVALS_TEXT.decided, current: view === 'decided' },
        ]}
      />
      <QueueToolbar
        action="/app/approvals"
        label={QU5_APPROVALS_TEXT.searchLabel}
        search={{ name: 'q', value: q, label: QU5_APPROVALS_TEXT.searchLabel, placeholder: QU5_APPROVALS_TEXT.searchPlaceholder }}
        keep={view === 'decided' ? { view: 'decided' } : undefined}
      />
      {view === 'decided' ? (
        <DecidedApprovals decided={decided ?? 'error'} q={q} />
      ) : (
        <ToApprove
          counts={counts}
          costs={costs}
          fares={fares}
          cancellations={cancellations}
          changes={changes}
          changeReviews={changeReviews}
          removalCharges={removalCharges}
          supplierPayments={supplierPayments}
          supplierPaymentsOn={supplierPaymentsOn}
          actions={actions}
          preview={preview}
          q={q}
        />
      )}
    </div>
  );
}

function ToApprove({
  counts,
  costs,
  fares,
  cancellations,
  changes,
  changeReviews,
  removalCharges,
  supplierPayments,
  supplierPaymentsOn,
  actions,
  preview,
  q,
}: {
  counts: KeptApprovalsCounts;
  costs: ManagerCostAboveBudgetRow[];
  fares: ManagerFlightFareRow[];
  cancellations: ManagerCancellation[] | 'error';
  changes: ChangeRequestListRow[] | 'error';
  changeReviews: Record<string, ChangeReviewView | 'error'>;
  removalCharges: Record<string, RemovalChargesView | 'error'>;
  supplierPayments: ManagerSupplierPaymentRow[];
  supplierPaymentsOn: boolean;
  actions: ManagerApprovalActions;
  preview?: { open: string } & ApprovalDrawerPreview;
  q: string;
}) {
  const searching = q !== '';
  // QU5: the search narrows the rows already read; the counts (tab badge, group badges) stay the unfiltered totals.
  const shownCosts = filterByDealReference(costs, q);
  const shownFares = filterByDealReference(fares, q);
  const shownCancellations = cancellations === 'error' ? 'error' : filterByDealReference(cancellations, q);
  const shownChanges = changes === 'error' ? 'error' : filterByDealReference(changes, q);
  const shownPayments = filterByDealReference(supplierPayments, q);
  const groups: ApprovalGroupInput[] = [
    {
      key: 'costs',
      count: groupCount(counts, 'costs'),
      rows: [...shownCosts.map((c) => costApprovalRow(c, actions.approveCost)), ...shownFares.map((f) => fareApprovalRow(f, actions.decideFares))],
    },
    {
      key: 'cancellations',
      count: groupCount(counts, 'cancellations'),
      failed: shownCancellations === 'error',
      rows: shownCancellations === 'error' ? [] : shownCancellations.map((c) => cancellationApprovalRow(c, actions.decideCancellation)),
    },
    {
      key: 'changes',
      count: groupCount(counts, 'changes'),
      failed: shownChanges === 'error',
      rows: shownChanges === 'error' ? [] : shownChanges.map((r) => changeApprovalRow(r, actions.decideChange, changeReviews[r.id], removalCharges[r.id])),
    },
  ];
  const supplierCount = groupCount(counts, 'supplier_payments');
  // PA: only while approval is On or a request still waits; otherwise the page is exactly as before.
  if (supplierPaymentsOn || supplierPayments.length > 0 || supplierCount > 0) {
    // Rows are drawn by ManagerSupplierPaymentsGroup; the plan only needs to know the group has work
    // (own requests are listed without buttons but are not counted as waiting for this Manager).
    groups.splice(1, 0, {
      key: 'supplier_payments',
      count: searching ? shownPayments.length : Math.max(supplierCount, supplierPayments.length),
      rows: [],
    });
  }
  const supplierDecidable = supplierPayments.filter((r) => r.canDecide).length;
  // QU5: while searching, a group shows only when it has a matching row (or its read failed).
  const plan = searching
    ? planApprovalGroups(groups.map((g) => (g.key === 'supplier_payments' ? g : { ...g, count: g.failed ? g.count : g.rows.length })))
    : planApprovalGroups(groups);
  const closing = searching ? null : nothingWaitingText(plan.empty);
  const description = supplierPaymentsOn ? DESCRIPTION_PA : DESCRIPTION;

  if (plan.shown.length === 0) {
    if (searching) {
      return (
        <NoMatch text={QU5_APPROVALS_TEXT.noMatch(q)} clearHref={approvalsHref('to_approve')} />
      );
    }
    return (
      <Card role="status">
        <EmptyState icon={CircleCheck} headingLevel={2} title={QU5_APPROVALS_TEXT.nothingTitle} description={`${description.slice(0, -1)} appear here.`} />
      </Card>
    );
  }
  return (
    <section aria-labelledby="ap-waiting" className="flex flex-col gap-5">
      <h2 id="ap-waiting" className="m-0 flex items-center gap-2 text-lg font-semibold text-ink">
        Waiting for you{' '}
        <CountBadge aria-label={`${counts.total} waiting`} data-testid="approvals-total">
          {countText(counts.total)}
        </CountBadge>
      </h2>
      <div className="flex flex-col gap-5" data-tour="approvals-sections">
        {plan.shown.map((g) =>
          g.key === 'supplier_payments' ? (
            <ManagerSupplierPaymentsGroup
              key={g.key}
              rows={shownPayments}
              count={supplierCount}
              action={actions.decideSupplierPayment ?? noSupplierPaymentAction}
              top={!searching && supplierCount > supplierDecidable ? <ShowingLine shown={supplierDecidable} total={supplierCount} /> : null}
            />
          ) : (
            <ApprovalGroup key={g.key} group={groups.find((x) => x.key === g.key)!} searching={searching} preview={preview} />
          ),
        )}
      </div>
      {closing ? (
        <p className="m-0 text-sm text-quiet" data-testid="approvals-nothing-waiting">
          {closing}
        </p>
      ) : null}
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * QU5: the Decided tab (read only)
 * ------------------------------------------------------------------------- */

/** A search with no match: the sentence and "Clear search" (keeps the tab). */
function NoMatch({ text, clearHref }: { text: string; clearHref: string }) {
  return (
    <Card role="status" data-slot="approvals-no-match">
      <div className="flex flex-col items-start gap-2 px-4.5 py-5">
        <p className="m-0 flex items-start gap-2 text-base text-copy">
          <SearchX aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-quiet" />
          <span className="wrap-anywhere">{text}</span>
        </p>
        <Link href={clearHref} className={linkClass}>
          {QU5_APPROVALS_TEXT.clearSearch}
        </Link>
      </div>
    </Card>
  );
}

/** The Decided rows matching the search (the Deal reference). */
export function filterDecided(rows: readonly DecidedApprovalRow[], q: string): DecidedApprovalRow[] {
  return filterByDealReference(rows, q);
}

/** Request cell lines of one decided row: the kind, the title when it differs, the reference, who raised it. */
export function decidedRequestLines(r: DecidedApprovalRow): { label: string; title: string | null; refNo: string | null; raised: string | null } {
  const label = DECIDED_KIND_LABEL[r.kind];
  const raised = r.raisedByYou ? 'Raised by you' : r.raisedByName ? `Raised by ${r.raisedByName}` : null;
  return { label, title: r.title && r.title !== label ? r.title : null, refNo: r.refNo, raised };
}

/** "You" when the viewer decided it, else the name. */
export function decidedByText(r: DecidedApprovalRow): string {
  if (r.decidedByYou) return 'You';
  return r.decidedByName ?? 'Another Manager';
}

function DecidedApprovals({ decided, q }: { decided: DecidedApprovalsView | 'error'; q: string }) {
  const T = QU5_APPROVALS_TEXT;
  if (decided === 'error') {
    return (
      <Notice tone="warning" role="alert" title={T.decidedFailedTitle}>
        <p>{T.decidedFailedText}</p>
      </Notice>
    );
  }
  const rows = filterDecided(decided.items, q);
  if (rows.length === 0) {
    if (q) {
      return (
        <NoMatch text={T.decidedNoMatch(q)} clearHref={approvalsHref('decided')} />
      );
    }
    return (
      <Card role="status">
        <EmptyState icon={History} headingLevel={2} title={T.decidedEmptyTitle} description={T.decidedEmptyText} />
      </Card>
    );
  }
  return (
    <section aria-labelledby="ap-decided" className="flex flex-col gap-3" data-slot="approvals-decided">
      <h2 id="ap-decided" className="sr-only">
        {T.decided}
      </h2>
      <Card>
        <Table label={T.decidedCaption} stackOnMobile wrapperClassName="rounded-card">
          <TableCaption className="caption-top">{T.decidedCaption}</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead>Request</TableHead>
              <TableHead>Deal</TableHead>
              <TableHead>Decision</TableHead>
              <TableHead>Decided by</TableHead>
              <TableHead>When</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => {
              const lines = decidedRequestLines(r);
              return (
                <TableRow key={`${r.kind}-${r.id}`} data-row={`decided-${r.kind}-${r.id}`}>
                  <TableCell label="Request">
                    <span className="font-semibold text-ink">{lines.label}</span>
                    {lines.title ? <span className="block text-sm wrap-anywhere text-copy">{lines.title}</span> : null}
                    {lines.refNo ? <span className="block text-sm whitespace-nowrap text-copy">{lines.refNo}</span> : null}
                    {lines.raised ? <span className="block text-sm text-quiet">{lines.raised}</span> : null}
                  </TableCell>
                  <TableCell label="Deal">
                    <Link href={`/app/deals/${r.dealId}`} className={cn(linkClass, 'whitespace-nowrap')}>
                      {r.dealReference}
                    </Link>
                  </TableCell>
                  <TableCell label="Decision">
                    {r.decision === 'approved' ? (
                      <StatusBadge tone="success">Approved</StatusBadge>
                    ) : (
                      <StatusBadge tone="warning">Returned</StatusBadge>
                    )}
                  </TableCell>
                  <TableCell label="Decided by">{decidedByText(r)}</TableCell>
                  <TableCell label="When">
                    <span className="whitespace-nowrap">{whenText(r.decidedAt)}</span>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Card>
      {decided.truncated ? (
        <p className="m-0 text-sm text-quiet" data-testid="approvals-decided-truncated">
          {T.decidedTruncated}
        </p>
      ) : null}
    </section>
  );
}

function ApprovalGroup({ group, searching = false, preview }: { group: ApprovalGroupInput; searching?: boolean; preview?: { open: string } & ApprovalDrawerPreview }) {
  const text = APPROVAL_GROUP_TEXT[group.key];
  const decidable = group.rows.filter((r) => r.decidable).length;
  return (
    <section aria-labelledby={text.headingId} data-group={group.key}>
      <Card>
        <CardHeader>
          <CardTitle level={3} id={text.headingId} className="flex scroll-mt-18 items-center gap-2">
            {text.title}{' '}
            <CountBadge aria-label={`${group.count} waiting`}>{countText(group.count)}</CountBadge>
          </CardTitle>
        </CardHeader>
        {group.failed || (!searching && group.count > decidable) ? (
          <div className="flex flex-col gap-3 px-4.5 pt-4">
            {group.failed ? (
              <Notice tone="warning" role="status" title={`${text.title} could not be loaded`}>
                <p>Nothing was changed. Reload the page.</p>
              </Notice>
            ) : (
              <ShowingLine shown={decidable} total={group.count} />
            )}
          </div>
        ) : null}
        {group.rows.length > 0 ? (
          <Table label={text.title} stackOnMobile wrapperClassName="rounded-b-card">
            <TableHeader>
              <TableRow>
                <TableHead>Request</TableHead>
                <TableHead>Deal</TableHead>
                <TableHead numeric>Amount</TableHead>
                <TableHead>Decision</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {group.rows.map((r) => (
                <ApprovalTableRow key={r.key} row={r} preview={preview?.open === r.key ? preview : undefined} />
              ))}
            </TableBody>
          </Table>
        ) : null}
      </Card>
    </section>
  );
}

function raisedText(by: string | null, at: string | null): string | null {
  if (by && at) return `Raised by ${by}, ${dayText(at)}`;
  if (by) return `Raised by ${by}`;
  if (at) return `Raised ${dayText(at)}`;
  return null;
}

function ApprovalTableRow({ row, preview }: { row: ApprovalRowInput; preview?: ApprovalDrawerPreview }) {
  const raised = raisedText(row.request.raisedBy, row.request.raisedAt);
  return (
    <TableRow data-row={row.key}>
      <TableCell label="Request">
        {row.request.href ? (
          <Link href={row.request.href} className={linkClass}>
            {row.request.title}
          </Link>
        ) : (
          <span className="font-semibold text-ink">{row.request.title}</span>
        )}
        {row.request.sub ? <span className="block text-sm wrap-anywhere text-copy">{row.request.sub}</span> : null}
        {raised ? <span className="block text-sm text-quiet">{raised}</span> : null}
        <span className="block text-sm text-quiet" data-slot="waiting-on">
          {waitingOnText(row.decidable)}
        </span>
      </TableCell>
      <TableCell label="Deal">
        {row.deal.href ? (
          <Link href={row.deal.href} className={cn(linkClass, 'whitespace-nowrap')}>
            {row.deal.reference}
          </Link>
        ) : (
          <span className="whitespace-nowrap text-ink">{row.deal.reference}</span>
        )}
        {row.deal.sub ? <span className="block text-sm wrap-anywhere text-quiet">{row.deal.sub}</span> : null}
      </TableCell>
      <TableCell label="Amount" numeric>
        {row.amount.paise === null ? (
          <>
            <span aria-hidden="true">—</span>
            <span className="sr-only">No amount</span>
          </>
        ) : (
          <span className="whitespace-nowrap">{inr(row.amount.paise)}</span>
        )}
        {(row.amount.lines ?? []).map((line) => (
          <span key={line} className="block text-sm font-normal text-quiet">
            {line}
          </span>
        ))}
      </TableCell>
      <TableCell label="Decision">
        <ApprovalDecisionCell recordName={row.recordName} decision={row.decision} details={row.details} preview={preview} />
      </TableCell>
    </TableRow>
  );
}

/**
 * Accounts phase 2 (contract 7.4): the airline charges per ticket batch the
 * Flight team entered, approved together with the cancellation.
 */
function FlightChargesTable({ dealReference, rows }: { dealReference: string; rows: NonNullable<ManagerCancellationKeys['flightCharges']> }) {
  return (
    <Table label={`Airline charges per ticket batch, ${dealReference}`} stackOnMobile wrapperClassName="rounded-control border border-line">
      <TableHeader>
        <TableRow>
          <TableHead>Ticket batch</TableHead>
          <TableHead numeric>Supplier cost</TableHead>
          <TableHead numeric>Airline keeps</TableHead>
          <TableHead numeric>Refund expected</TableHead>
          <TableHead numeric>Refund reported</TableHead>
          <TableHead>Entered</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => (
          <TableRow key={r.batchId}>
            <TableCell label="Ticket batch">
              <span className="font-semibold wrap-anywhere text-ink">
                Batch {r.batchNo} · {r.supplierName}
              </span>
            </TableCell>
            <TableCell label="Supplier cost" numeric>
              {inr(r.supplierCostPaise)}
            </TableCell>
            <TableCell label="Airline keeps" numeric>
              {r.airlineChargePaise === null ? 'Not entered yet' : inr(r.airlineChargePaise)}
            </TableCell>
            <TableCell label="Refund expected" numeric>
              {r.refundExpectedPaise === null ? 'Not entered yet' : inr(r.refundExpectedPaise)}
            </TableCell>
            <TableCell label="Refund reported" numeric>
              {r.refundReportedPaise ? inr(r.refundReportedPaise) : 'Not reported'}
            </TableCell>
            <TableCell label="Entered">
              {r.airlineChargePaise === null ? 'Waiting for Flight' : `Revision ${r.revisionNo} ${byText(r.enteredByName)}`}
              {r.note ? <span className="block text-sm whitespace-pre-wrap text-quiet">Note: {r.note}</span> : null}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** Anyone without the Manager role who opens /app/approvals. */
export function ApprovalsNotForYouView() {
  return (
    <div className="font-sans text-base text-copy">
      <PageHeader eyebrow="Branch Manager" title="Approvals" />
      <Notice tone="locked" role="status">
        Only a branch Manager approves here. Your own requests are on your task and Accounts pages.
      </Notice>
    </div>
  );
}
