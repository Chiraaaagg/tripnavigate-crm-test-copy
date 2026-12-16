import { Banknote } from 'lucide-react';
import { StatusPill } from '@/components/StatusPill';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import {
  type CashBranchView,
  type CashOverview,
  UNRESOLVED_CASH_KINDS,
  type UnresolvedCashItem,
  type UnresolvedCashKind,
} from '@/modules/finance/contracts';
import { EvidenceList, FinanceHeader, finDate, formatInr, isZero } from './finance-common';
import { SectionTabs } from '@/components/ui/section-tabs';
import { Tabs } from '@/components/ui/tabs';
import type { AccountsSectionViewer } from './accounts-desk/sections';
import { DepositDecisionForms, RecordDepositForm, RecordReconciliationForm, VerifyReconciliationForm } from './finance-cash-forms';
import type { FinanceActions, FinanceActionState } from './finance-forms';

/*
 * Phase 5A cash custody and finance policy screens (contract §6, §12).
 * Cash per branch: verified cash not yet deposited, unresolved work,
 * deposits and daily counts. Phase 5B Milestone A §2: unresolved work is
 * grouped by kind with complete totals and the oldest date; a daily count is
 * missing, awaiting verification, out of date or verified, never ambiguous. The finance policy page
 * that lived here is gone with the declutter: Settings · Money rules is
 * MoneyRulesView (src/views/settings/money-rules-view.tsx), which keeps its
 * timeline (adapted from 21st.dev "Changelog Timeline" 28356).
 */

const UNRESOLVED_TEXT: Record<UnresolvedCashKind, { title: string; next: string; unit: [string, string]; tone: 'warn' | 'danger'; glyph: string }> = {
  deposit_overdue: {
    title: 'Verified cash not deposited in time',
    next: 'Deposit it at the bank and record the deposit with the slip.',
    unit: ['receipt', 'receipts'],
    tone: 'danger',
    glyph: '!',
  },
  verification_overdue: {
    title: 'Cash recorded but not verified in time',
    next: 'Another Accounts person must verify or reject the receipt.',
    unit: ['receipt', 'receipts'],
    tone: 'danger',
    glyph: '!',
  },
  reversed_undeposited: {
    title: 'Reversed cash still at the branch',
    next: 'Cash for a reversed receipt is still at the branch. Settle it with the branch and the owner; it stays listed here.',
    unit: ['receipt', 'receipts'],
    tone: 'danger',
    glyph: '!',
  },
  reconciliation_missing: {
    title: 'Daily cash count missing',
    next: 'Record the cash count for this business date. A missing count stays listed until a count is recorded and verified, however old it is.',
    unit: ['date', 'dates'],
    tone: 'warn',
    glyph: '!',
  },
  reconciliation_awaiting_verification: {
    title: 'Daily cash count awaiting verification',
    next: 'A count is recorded but not verified, so the date is not cleared yet. Another Accounts person must verify it.',
    unit: ['date', 'dates'],
    tone: 'warn',
    glyph: '◐',
  },
  reconciliation_stale: {
    title: 'Verified cash count is out of date',
    next: 'An entry was posted on or before this date after the count was verified. Count again and record a new count.',
    unit: ['date', 'dates'],
    tone: 'danger',
    glyph: '!',
  },
};

/** Every unresolved item across kinds, from the complete per-kind totals (never from the listed items alone). */
export function unresolvedTotal(b: Pick<CashBranchView, 'unresolvedTotals'>): number {
  return UNRESOLVED_CASH_KINDS.reduce((sum, kind) => sum + (b.unresolvedTotals[kind] ?? 0), 0);
}

function itemLine(u: UnresolvedCashItem): string {
  return [u.receiptNo, u.businessDate ? finDate(u.businessDate) : null, u.amountPaise ? formatInr(u.amountPaise) : null].filter(Boolean).join(' · ');
}

/**
 * Unresolved cash work grouped by kind. Counts and the oldest date come from
 * the complete totals, so a list bounded to the oldest items never hides how
 * much work exists. "Nothing unresolved" appears only when every total is zero.
 */
function UnresolvedList({ b }: { b: CashBranchView }) {
  const total = unresolvedTotal(b);
  const kinds = UNRESOLVED_CASH_KINDS.filter((kind) => (b.unresolvedTotals[kind] ?? 0) > 0 || b.unresolved.some((u) => u.kind === kind));
  if (total === 0 && kinds.length === 0) {
    return (
      <p className="fin-all-clear">
        <span aria-hidden="true">✓ </span>Nothing unresolved at this branch.
      </p>
    );
  }
  return (
    <>
      {b.unresolvedTruncated ? (
        <Notice tone="warning" className="mb-3">
          <p>Long lists show only their oldest items. The counts below include every unresolved item at this branch.</p>
        </Notice>
      ) : null}
      <ul className="problem-list" aria-label={`Unresolved cash work at ${b.branchName}`}>
        {kinds.map((kind) => {
          const t = UNRESOLVED_TEXT[kind];
          const items = b.unresolved.filter((u) => u.kind === kind);
          const count = Math.max(b.unresolvedTotals[kind] ?? 0, items.length);
          const oldest = b.oldestUnresolvedDate[kind];
          return (
            <li key={kind} className={`problem problem-${t.tone}`}>
              <span className="problem-glyph" aria-hidden="true">
                {t.glyph}
              </span>
              <div className="problem-body">
                <p className="problem-title m-0">{t.title}</p>
                <p className="problem-sentence m-0">
                  {count} {count === 1 ? t.unit[0] : t.unit[1]}
                  {oldest ? ` · oldest ${finDate(oldest)}` : ''}
                </p>
                <p className="m-0">{t.next}</p>
                {items.length < count ? (
                  <p className="hint m-0">
                    Showing the {items.length} oldest of {count}.
                  </p>
                ) : null}
                {items.length > 0 ? (
                  <ul className="mt-4 m-0" aria-label={`${t.title}: listed items`}>
                    {items.map((u, i) => (
                      <li key={`${u.receiptId ?? u.businessDate ?? 'item'}-${i}`}>{itemLine(u)}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function BranchCash({ entityId, b, actions }: { entityId: string; b: CashBranchView; actions: FinanceActions }) {
  const h = `cash-${b.branchId}`;
  // Defensive: listed items always count, even if a total were to arrive lower.
  const total = Math.max(unresolvedTotal(b), b.unresolved.length);
  return (
    <section className="fin-card" aria-labelledby={h}>
      <div className="panel-header m-0">
        <h2 id={h} className="m-0">
          {b.branchName}
        </h2>
        {total > 0 ? (
          <StatusPill tone="danger" glyph="!" label="Branch cash:">
            {total} unresolved
          </StatusPill>
        ) : (
          <StatusPill tone="ok" glyph="●" label="Branch cash:">
            Up to date
          </StatusPill>
        )}
      </div>
      <dl className="fin-money is-two">
        <div className="fin-money-item is-available">
          <dt>Verified cash in hand</dt>
          <dd>{formatInr(b.cashInHandPaise)}</dd>
          <dd className="fin-money-hint">Verified cash receipts not yet in a verified bank deposit. Physical cash held for reversed receipts is not included; it is listed as a custody item under Unresolved.</dd>
        </div>
        <div className="fin-money-item is-waiting">
          <dt>Cash recorded, not verified</dt>
          <dd>{formatInr(b.recordedUnverifiedCashPaise)}</dd>
          <dd className="fin-money-hint">Shown separately; not part of cash in hand.</dd>
        </div>
      </dl>

      <h3>Unresolved</h3>
      <UnresolvedList b={b} />

      <h3>Verified cash waiting for deposit</h3>
      {b.undepositedVerified.length === 0 ? (
        <p className="hint">No verified cash is waiting to be deposited at {b.branchName}.</p>
      ) : (
        <div className="table-scroll">
          <table className="stack-table">
            <caption className="visually-hidden">Verified cash waiting for deposit at {b.branchName}</caption>
            <thead>
              <tr>
                <th scope="col">Receipt</th>
                <th scope="col">Deal</th>
                <th scope="col">Received</th>
                <th scope="col">Amount</th>
              </tr>
            </thead>
            <tbody>
              {b.undepositedVerified.map((r) => (
                <tr key={r.receiptId}>
                  <td data-label="Receipt">{r.receiptNo}</td>
                  <td data-label="Deal">{r.dealReference}</td>
                  <td data-label="Received">{finDate(r.receivedOn)}</td>
                  <td data-label="Amount" className="fin-num">
                    {formatInr(r.amountPaise)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <h3>Bank deposits</h3>
      {b.deposits.length === 0 ? (
        <p className="hint">No deposits recorded.</p>
      ) : (
        <ul className="fin-plain-list" aria-label={`Bank deposits at ${b.branchName}`}>
          {b.deposits.map((dep) => (
            <li key={dep.depositId} className="fin-row-card">
              <div className="panel-header m-0">
                <p className="m-0">
                  <strong>{formatInr(dep.totalPaise)}</strong> on {finDate(dep.depositedOn)} · ref <span className="fin-mono">{dep.bankReference}</span>
                </p>
                <StatusPill tone={dep.status === 'verified' ? 'ok' : dep.status === 'rejected' ? 'danger' : 'info'} glyph={dep.status === 'verified' ? '●' : dep.status === 'rejected' ? '✕' : '◐'} label="Deposit:">
                  {dep.status === 'verified' ? 'Verified' : dep.status === 'rejected' ? 'Rejected' : 'Awaiting verification'}
                </StatusPill>
              </div>
              <p className="offer-meta">
                Receipts {dep.receiptNos.join(', ')}
                {dep.recordedByName ? ` · recorded by ${dep.recordedByName}` : ''}
                {dep.verifiedByName ? ` · verified by ${dep.verifiedByName}` : ''}
              </p>
              <EvidenceList
                evidence={dep.evidence}
                label={`Deposit slip for ${dep.bankReference}`}
                emptyText="No stored deposit slip for this deposit."
                describedBy={`slip-hint-${dep.depositId}`}
              />
              {dep.evidence.some((e) => e.status === 'stored') ? (
                <p className="hint" id={`slip-hint-${dep.depositId}`}>
                  The slip opens through a private link that works for 60 seconds. If it has expired, open it again from here.
                </p>
              ) : null}
              {dep.rejectReason ? <p className="offer-meta prewrap">Rejected: {dep.rejectReason}</p> : null}
              <DepositDecisionForms entityId={entityId} deposit={dep} actions={actions} />
            </li>
          ))}
        </ul>
      )}

      <h3>Daily cash counts</h3>
      {b.reconciliations.length === 0 ? (
        <p className="hint">No cash counts recorded.</p>
      ) : (
        <ul className="fin-plain-list" aria-label={`Daily cash counts at ${b.branchName}`}>
          {b.reconciliations.map((rec) => (
            <li key={rec.reconciliationId} className={`fin-row-card${rec.stale ? ' is-stale' : ''}`}>
              <div className="panel-header m-0">
                <p className="m-0">
                  <strong>{finDate(rec.businessDate)}</strong>
                </p>
                {rec.stale ? (
                  <StatusPill tone="danger" glyph="!" label="Cash count:">
                    Out of date: count again
                  </StatusPill>
                ) : (
                  <StatusPill tone={rec.status === 'verified' ? 'ok' : 'info'} glyph={rec.status === 'verified' ? '●' : '◐'} label="Cash count:">
                    {rec.status === 'verified' ? 'Verified' : 'Awaiting verification'}
                  </StatusPill>
                )}
              </div>
              <dl className="facts fin-rec-facts">
                <dt>Counted</dt>
                <dd>{formatInr(rec.countedPaise)}</dd>
                <dt>Expected (verified cash in hand)</dt>
                <dd>{formatInr(rec.expectedPaise)}</dd>
                <dt>Difference</dt>
                <dd>
                  <strong>{isZero(rec.differencePaise) ? 'None' : formatInr(rec.differencePaise)}</strong>
                </dd>
                <dt>Recorded, unverified cash up to that date</dt>
                <dd>{formatInr(rec.unverifiedCashPaise)} (shown so a difference can be explained)</dd>
                {rec.note ? (
                  <>
                    <dt>Note</dt>
                    <dd className="prewrap">{rec.note}</dd>
                  </>
                ) : null}
              </dl>
              <p className="offer-meta">
                {rec.recordedByName ? `Recorded by ${rec.recordedByName}` : ''}
                {rec.verifiedByName ? ` · verified by ${rec.verifiedByName}` : ''}
              </p>
              <VerifyReconciliationForm entityId={entityId} rec={rec} action={actions.verifyReconciliationAction} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Something at this branch needs an Accounts person: unresolved items, cash to deposit, or a deposit or count to verify. */
export function cashBranchHasWork(b: CashBranchView): boolean {
  return (
    unresolvedTotal(b) > 0 ||
    b.unresolved.length > 0 ||
    b.undepositedVerified.length > 0 ||
    b.deposits.some((d) => d.status === 'recorded') ||
    b.reconciliations.some((r) => r.status === 'recorded')
  );
}

/**
 * The branch shown on Branch cash (A8 branch tabs): the one named by ?branch=
 * when it is listed, otherwise the first branch with work, otherwise the
 * first branch (head office first, then by name, as the database orders them).
 */
export function pickCashBranch(branches: readonly CashBranchView[], requested: string | null | undefined): CashBranchView | null {
  return branches.find((b) => b.branchId === requested) ?? branches.find(cashBranchHasWork) ?? branches[0] ?? null;
}

/** Address of one branch tab. The company is kept when the page was opened for a named company (?entity=). */
export function cashBranchHref(branchId: string, entityId: string | null): string {
  const q = new URLSearchParams();
  if (entityId) q.set('entity', entityId);
  q.set('branch', branchId);
  return `/app/accounts/cash?${q.toString()}`;
}

/**
 * Accounts › Branch cash (UX redesign R4, A8): the Cash and bank section tabs
 * under the header, one tab per branch when there are several, and the
 * branch's "Record deposit" (primary while verified cash waits) and "Record
 * cash count" at the top, each opening the existing form in a side drawer.
 * The figures, unresolved list, deposits and daily counts of the branch are
 * unchanged. Two different Accounts people, whole paise, cash caps and
 * reversals stay with the server.
 */
export function CashOverviewView({
  overview,
  actions,
  viewer = null,
  branchId = null,
  keepEntity = false,
  depositInitialState = null,
  countInitialState = null,
}: {
  overview: CashOverview;
  actions: FinanceActions;
  /** Menu flags for the section tabs; without them no section tabs are shown. */
  viewer?: AccountsSectionViewer | null;
  /** ?branch= of the address. */
  branchId?: string | null;
  /** The page was opened with ?entity=: branch tabs keep it. */
  keepEntity?: boolean;
  /** Design previews only: open a drawer with a refusal already shown. */
  depositInitialState?: FinanceActionState | null;
  countInitialState?: FinanceActionState | null;
}) {
  const p = overview.policy;
  const branch = pickCashBranch(overview.branches, branchId);
  const total = overview.branches.reduce((sum, b) => sum + Math.max(unresolvedTotal(b), b.unresolved.length), 0);
  const waiting = !!branch && branch.undepositedVerified.length > 0;
  return (
    <>
      <FinanceHeader
        eyebrow="Accounts"
        title="Branch cash"
        actions={
          branch ? (
            <>
              <RecordDepositForm key={`dep-${branch.branchId}`} entityId={overview.legalEntityId} branch={branch} action={actions.recordDepositAction} initialState={depositInitialState} />
              <RecordReconciliationForm
                key={`rec-${branch.branchId}`}
                entityId={overview.legalEntityId}
                branch={branch}
                action={actions.recordReconciliationAction}
                primary={!waiting}
                initialState={countInitialState}
              />
            </>
          ) : null
        }
      >
        <p>
          Cash must be deposited within {p.cashDepositDays} working {p.cashDepositDays === 1 ? 'day' : 'days'} (Monday to Saturday).{' '}
          {p.reconciliationRequired ? 'A daily cash count is required for each business date with cash activity.' : 'A daily cash count is not required by the current policy.'}
        </p>
      </FinanceHeader>
      {viewer ? <SectionTabs section="cash-bank" currentHref="/app/accounts/cash" viewer={viewer} counts={{ '/app/accounts/cash': total }} /> : null}
      {!branch ? (
        <Card>
          <EmptyState icon={Banknote} headingLevel={2} title="No branch cash yet" description="Branches appear here once a cash receipt is recorded." />
        </Card>
      ) : (
        <>
          {overview.branches.length > 1 ? (
            <Tabs
              variant="pill"
              label="Branches"
              className="mb-4"
              items={overview.branches.map((b) => ({
                href: cashBranchHref(b.branchId, keepEntity ? overview.legalEntityId : null),
                label: b.branchName,
                current: b.branchId === branch.branchId,
                count: Math.max(unresolvedTotal(b), b.unresolved.length),
              }))}
            />
          ) : null}
          <BranchCash key={branch.branchId} entityId={overview.legalEntityId} b={branch} actions={actions} />
        </>
      )}
    </>
  );
}
