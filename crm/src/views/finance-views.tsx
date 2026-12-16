import { CircleCheck, FileText, FlaskConical, ListEnd, Lock, ReceiptText, SearchX } from 'lucide-react';
import Link from 'next/link';
import { AccountsClaimsSection, type ClaimActions } from './b11/accounts-claims';
import { AccountsPackageReview } from './b11/accounts-review';
import type { ServicePricesCard } from '@/modules/fulfilment/service-prices';
import type { ReactNode } from 'react';
import { StatusBadge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { EmptyState } from '@/components/ui/empty-state';
import { Fold } from '@/components/ui/fold';
import { Notice } from '@/components/ui/notice';
import { QueueToolbar } from '@/components/ui/queue-toolbar';
import { RecordHeader, type NextButton } from '@/components/ui/record-header';
import { StateBlock } from '@/components/ui/state-block';
import { Tabs } from '@/components/ui/tabs';
import {
  type AccountsDealDetail,
  type AccountsDealLookup,
  type AccountsQueueFilter,
  type AccountsQueueItem,
  DESTINATION_KIND_LABEL,
  type DestinationOption,
  FINANCE_ERROR_TEXT,
  type FinanceErrorCode,
  RECEIPT_MODE_LABEL,
  receiptProofSummary,
  type ReceiptView,
  REVIEW_RETURN_BLOCK_TEXT,
} from '@/modules/finance/contracts';
import {
  ACCOUNTS_DEAL_PAGE_TAB_LABEL,
  ACCOUNTS_DEAL_PAGE_TABS,
  accountsDealNextTab,
  type AccountsDealPageTab,
  BillingPill,
  billingText,
  DC_SWITCHES_ON,
  type DcAccountsSwitches,
  EvidenceList,
  FinanceDisclaimer,
  FinanceHeader,
  finDate,
  finDateTime,
  formatInr,
  isZero,
  maskedDestination,
  MoneyFigures,
  parseAccountsDealPageTab,
  ReceiptStatusPill,
  REVIEW_STATUS_LABEL,
  ReviewPill,
  verifyButtonId,
} from './finance-common';
import { ApproveReviewForm, BillingForm, EvidenceUploadForm, type FinanceActions, ReceiptActionsPanel, ReturnReviewForm } from './finance-forms';
import { ReceiptRowAction, RecordReceiptDrawer } from './finance-receipt-forms';
import { KeepTabInAddress } from './finance-tab-address';
import { SettingsSectionHeading } from './settings/settings-frame';

/*
 * Phase 5A Accounts screens (contract §14–§15). Pure views over the
 * contracts.ts shapes; pages pass real data and server actions, the preview
 * gallery passes synthetic data and a stub action.
 *
 * Design (see docs/implementation/next/phase-5a-design.md): queue rows from
 * 21st.dev "Invoice History Table" (22187) without its total footer, because
 * the three money figures are never added together; filters as a
 * link-based segmented control after "Segmented Control" (23552).
 *
 * Declutter DC4 (dc4-brief.md, fixes-accounts.md): "Packages to approve"
 * (one approval per package, covering every hotel and the billing check) and
 * the Accounts view of a Deal with the tabs Package · Receipts · Documents.
 * The readiness checklist, the Dues and plan tab and the Refunds tab are
 * gone. No new UI pattern: existing components only (no 21st.dev pick).
 */

/**
 * Filters of Packages to approve (declutter DC4). Waiting, Returned and All
 * are the chips. accounts_queue has no "approved" filter, so there is no
 * Approved chip (finding for the lead). The two receipt filters stay valid
 * addresses (`?filter=` values unchanged; Home links to one) and show as a
 * chip only while open.
 */
export const QUEUE_FILTERS: Array<{ value: AccountsQueueFilter; label: string; tab: boolean }> = [
  { value: 'needs_review', label: 'Waiting for approval', tab: true },
  { value: 'returned', label: 'Returned to Sales', tab: true },
  { value: 'all', label: 'All', tab: true },
  { value: 'awaiting_verification', label: 'Receipts not checked', tab: false },
  { value: 'cheques_pending', label: 'Cheques waiting for the bank', tab: false },
];

/** The queue opens on the packages waiting for approval; `?filter=all` lists everything. */
export const DEFAULT_QUEUE_FILTER: AccountsQueueFilter = 'needs_review';

export function parseQueueFilter(value: string | string[] | undefined): AccountsQueueFilter {
  const v = Array.isArray(value) ? value[0] : value;
  return QUEUE_FILTERS.some((f) => f.value === v) ? (v as AccountsQueueFilter) : DEFAULT_QUEUE_FILTER;
}

// ---------------------------------------------------------------------------
// Access and unavailable states
// ---------------------------------------------------------------------------

export function FinanceNoAccessView({ area }: { area: 'accounts' | 'policy' }) {
  return (
    <>
      {/* Money rules sits inside the Settings frame (its h1 is "Settings"): a section heading here. */}
      {area === 'accounts' ? (
        <FinanceHeader eyebrow="Accounts" title="Accounts" />
      ) : (
        <>
          <SettingsSectionHeading>Finance policy</SettingsSectionHeading>
          <FinanceDisclaimer />
        </>
      )}
      <Card>
        <EmptyState
          icon={Lock}
          headingLevel={area === 'accounts' ? 2 : 3}
          title="You do not have access to this page"
          description={
            area === 'accounts'
              ? 'Only Accounts staff of a company with finance switched on can open Accounts. People who also hold the Purchase role cannot, because Purchase never sees selling prices. Ask a Super Admin if you think this is wrong.'
              : 'Only a Super Admin who does not also handle cash as Accounts can change the finance policy. Ask the owner if you think this is wrong.'
          }
        />
      </Card>
    </>
  );
}

/** Finance switched off or not set up: honest text, nothing pretends to work. */
export function FinanceUnavailableView({ code, title, inSettings = false }: { code: FinanceErrorCode; title: string; /** Money rules (Settings frame): a section heading, not a page title. */ inSettings?: boolean }) {
  return (
    <>
      {inSettings ? (
        <>
          <SettingsSectionHeading>{title}</SettingsSectionHeading>
          <FinanceDisclaimer />
        </>
      ) : (
        <FinanceHeader eyebrow="Accounts" title={title} />
      )}
      <Notice tone="warning" title={FINANCE_ERROR_TEXT[code]}>
        <p>Nothing can be recorded or read here until the owner sets it up.</p>
      </Notice>
    </>
  );
}

export function AccountsDealNotFoundView() {
  return (
    <>
      <FinanceHeader eyebrow="Accounts" title="Deal not found" />
      <Card>
        <EmptyState
          icon={SearchX}
          headingLevel={2}
          title={FINANCE_ERROR_TEXT.not_found}
          description="Look the deal up by its exact reference on Packages to approve."
          action={
            <Link href="/app/accounts" className={buttonVariants({ variant: 'secondary' })}>
              Back to Packages to approve
            </Link>
          }
        />
      </Card>
    </>
  );
}

// ---------------------------------------------------------------------------
// Packages to approve (the Accounts queue)
// ---------------------------------------------------------------------------

/**
 * QU5 (contract 4.5, 5.3): the one search finds a Deal by part of its
 * reference (accounts_deal_search): `results` (at most 10, exact match
 * first) and `more` (more than 10 match). A text shorter than 2 characters
 * is not searched.
 */
export type LookupOutcome = { reference: string; results: AccountsDealLookup[]; more: boolean } | null;

/** QU5: the words of the Packages to approve search (contract 5.3). */
export const ACCOUNTS_SEARCH_TEXT = {
  label: 'Find a deal by its reference',
  placeholder: 'Deal reference, for example 12345',
  more: 'More than 10 deals match. Type more of the reference.',
  tooShort: 'Type at least 2 characters of the reference.',
  none: (text: string) => `No deal with a reference containing “${text}” in your companies. Check the reference and try again.`,
} as const;

/**
 * The result of the one search (R4, QU5): the queue's search box asks the
 * server for Deals whose reference contains the typed text, so a deal that
 * is not in the list can still be opened, for example to record a receipt.
 */
function LookupResult({ lookup }: { lookup: LookupOutcome }) {
  if (!lookup) return null;
  const tooShort = lookup.reference.length < 2;
  return (
    <div className="mb-4 rounded-control border border-line bg-card px-3.5 py-3 font-sans" role="status" data-slot="accounts-lookup">
      {tooShort ? (
        <p className="m-0">{ACCOUNTS_SEARCH_TEXT.tooShort}</p>
      ) : lookup.results.length > 0 ? (
        <div className="flex flex-col gap-3">
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {lookup.results.map((r) => (
              <li key={r.dealId} className="m-0 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="m-0 font-semibold text-ink wrap-anywhere">
                    {r.dealReference} · {r.dealTitle}
                  </p>
                  <p className="m-0 text-sm text-quiet">
                    {r.branchName} · {r.hasConfirmedBooking ? 'Package submitted' : 'No package submitted yet'}
                  </p>
                </div>
                <Link href={`/app/accounts/deals/${r.dealId}`} className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'shrink-0')}>
                  Open {r.dealReference}
                </Link>
              </li>
            ))}
          </ul>
          {lookup.more ? <p className="m-0 text-sm text-quiet">{ACCOUNTS_SEARCH_TEXT.more}</p> : null}
        </div>
      ) : (
        <p className="m-0">{ACCOUNTS_SEARCH_TEXT.none(lookup.reference)}</p>
      )}
    </div>
  );
}

/** `/app/accounts` with the filter and, for a later page, the opaque cursor from accounts_queue. */
export function accountsQueueHref(filter: AccountsQueueFilter, after: string | null = null): string {
  const params = new URLSearchParams();
  if (filter !== DEFAULT_QUEUE_FILTER) params.set('filter', filter);
  if (after) params.set('after', after);
  const query = params.toString();
  return query ? `/app/accounts?${query}` : '/app/accounts';
}

/**
 * The filters are chips of one toolbar with the one search. The count shows
 * on the open filter only (lead ruling D7: accounts_queue counts the current
 * filter; no extra read for the others). The search (`?ref=`) finds a Deal
 * by part of its reference (QU5).
 */
function QueueBar({ current, total, reference }: { current: AccountsQueueFilter; total: number; reference: string }) {
  return (
    <QueueToolbar
      action="/app/accounts"
      label="Find a deal"
      chipsLabel="Package filters"
      chipsTour="to-check-chips"
      search={{ name: 'ref', value: reference, label: ACCOUNTS_SEARCH_TEXT.label, placeholder: ACCOUNTS_SEARCH_TEXT.placeholder }}
      keep={current === DEFAULT_QUEUE_FILTER ? undefined : { filter: current }}
      chips={QUEUE_FILTERS.filter((f) => f.tab || f.value === current).map((f) => ({
        href: accountsQueueHref(f.value),
        label: f.label,
        current: f.value === current,
        count: f.value === current ? total : undefined,
      }))}
    />
  );
}

/** What a queue row asks next, with its one row button (declutter DC4: the package comes first). */
export function queueRowNext(i: AccountsQueueItem): { text: string; button: { label: string; tab: AccountsDealPageTab } | null } {
  if (i.reviewStatus === 'pending') {
    return { text: i.billingStatus ? 'Approve or return the package' : 'Add the billing details, then approve', button: { label: 'Open package', tab: 'package' } };
  }
  if (!isZero(i.money.awaitingVerificationPaise)) return { text: 'A receipt is not checked yet', button: { label: 'Verify', tab: 'receipts' } };
  if (i.reviewStatus === 'returned') return { text: 'Sales fixes it and sends it again', button: null };
  if (!isZero(i.money.chequesAwaitingClearancePaise)) return { text: 'A cheque waits for the bank', button: { label: 'Open receipts', tab: 'receipts' } };
  return { text: 'Nothing waiting', button: null };
}

export interface AccountsQueuePaging {
  /** Every deal matching the filter, not just this page. */
  totalCount: number;
  hasMore: boolean;
  /** Cursor for the next page; null when hasMore is false. */
  nextAfter: string | null;
  /** True when this page was opened with ?after=. */
  laterPage: boolean;
}

function QueuePager({ filter, paging }: { filter: AccountsQueueFilter; paging: AccountsQueuePaging }) {
  const next = paging.hasMore ? paging.nextAfter : null;
  if (!next && !paging.laterPage) return null;
  return (
    <nav className="mt-3 flex flex-wrap gap-2" aria-label="Accounts queue pages">
      {paging.laterPage ? (
        <Link className={buttonVariants({ variant: 'secondary', size: 'sm' })} href={accountsQueueHref(filter)}>
          First page
        </Link>
      ) : null}
      {next ? (
        <Link className={buttonVariants({ variant: 'secondary', size: 'sm' })} href={accountsQueueHref(filter, next)}>
          Next page
        </Link>
      ) : null}
    </nav>
  );
}

const EMPTY_TEXT: Record<AccountsQueueFilter, { title: string; text: string }> = {
  needs_review: { title: 'No packages waiting', text: 'A package appears here when Sales submits it.' },
  awaiting_verification: { title: 'No receipts left unchecked', text: 'No deal matches this filter right now. Choose “All” to see every deal.' },
  all: {
    title: 'Nothing here yet',
    text: 'A deal appears here when Sales submits a package or a receipt is recorded. To record a receipt for another deal, find it by reference above.',
  },
  returned: { title: 'No packages returned to Sales', text: 'No deal matches this filter right now. Choose “All” to see every deal.' },
  cheques_pending: { title: 'No cheques waiting for the bank', text: 'No deal matches this filter right now. Choose “All” to see every deal.' },
};

export function AccountsQueueView({
  items,
  filter,
  lookup = null,
  paging,
  sectionTabs,
  packageSingleApproval = DC_SWITCHES_ON.packageSingleApproval,
}: {
  items: AccountsQueueItem[];
  filter: AccountsQueueFilter;
  lookup?: LookupOutcome;
  /** Omitted only by callers that already hold the whole queue (totalCount = items.length). */
  paging?: AccountsQueuePaging;
  /** D5: the section tabs, placed under the page header (the page builds them for the viewer). */
  sectionTabs?: ReactNode;
  /** package_single_approval: On says the approval gives the go-ahead for every hotel. */
  packageSingleApproval?: boolean;
}) {
  const label = QUEUE_FILTERS.find((f) => f.value === filter)?.label ?? 'All';
  const page: AccountsQueuePaging = paging ?? { totalCount: items.length, hasMore: false, nextAfter: null, laterPage: false };
  const total = Math.max(page.totalCount, items.length);
  const partial = page.hasMore || page.laterPage || total > items.length;
  const empty = EMPTY_TEXT[filter];
  return (
    <>
      <FinanceHeader eyebrow="Accounts" title="Packages to approve">
        <p>{packageSingleApproval ? 'Approve each package once. That gives the go-ahead for all its hotels.' : 'Approve each package once.'}</p>
      </FinanceHeader>
      {sectionTabs}
      <QueueBar current={filter} total={total} reference={lookup?.reference ?? ''} />
      <LookupResult lookup={lookup} />
      {page.hasMore ? (
        <Notice tone="warning" role="status" className="mb-3">
          <p>
            Showing {items.length} of {total} {total === 1 ? 'deal' : 'deals'} under “{label}”. More deals are waiting: use Next page below the list.
          </p>
        </Notice>
      ) : null}
      {items.length === 0 && page.laterPage ? (
        <Card>
          <EmptyState
            icon={ListEnd}
            headingLevel={2}
            title="No more deals after this point"
            description={`${total > 0 ? `The queue holds ${total} ${total === 1 ? 'deal' : 'deals'} under “${label}”. ` : ''}Go back to the first page to see them.`}
          />
        </Card>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState icon={CircleCheck} headingLevel={2} title={empty.title} description={empty.text} />
        </Card>
      ) : (
        <div className="table-scroll" role="region" aria-label={`Packages to approve · ${label}`} tabIndex={0}>
          <table className="stack-table fin-queue">
            <caption>
              {partial ? `Showing ${items.length} of ${total} ${total === 1 ? 'deal' : 'deals'}` : `${items.length} ${items.length === 1 ? 'deal' : 'deals'}`} · {label}
            </caption>
            <thead>
              <tr>
                <th scope="col">Deal</th>
                <th scope="col">Hotels</th>
                <th scope="col">Customer money in</th>
                <th scope="col">Status</th>
                <th scope="col">Next step</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => {
                const next = queueRowNext(i);
                return (
                  <tr key={i.dealId}>
                    <td data-label="Deal">
                      <Link href={`/app/accounts/deals/${i.dealId}`}>
                        <strong>{i.dealReference}</strong>
                        <span className="visually-hidden"> — open in Accounts</span>
                      </Link>
                      <span className="fin-sub">{i.dealTitle}</span>
                      <span className="fin-sub">
                        {i.branchName} · {i.hasConfirmedBooking ? 'Package submitted' : 'No package submitted yet'}
                      </span>
                    </td>
                    {/* hotelCount comes only while package_single_approval is On (20261214000430); "—" otherwise. */}
                    <td data-label="Hotels" className="fin-num">
                      {typeof i.hotelCount === 'number' ? i.hotelCount : '—'}
                    </td>
                    <td data-label="Customer money in" className="fin-num">
                      {formatInr(i.money.availablePaise)}
                    </td>
                    <td data-label="Status">
                      <ReviewPill status={i.reviewStatus} />
                      <span className="fin-sub">{billingText(i.billingStatus)}</span>
                    </td>
                    <td data-label="Next step">
                      <div className="flex flex-col items-start gap-1.5">
                        <span className="text-sm text-copy">{next.text}</span>
                        {next.button ? (
                          <Link href={`/app/accounts/deals/${i.dealId}?tab=${next.button.tab}`} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
                            {next.button.label}
                            <span className="visually-hidden"> {i.dealReference}</span>
                          </Link>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <QueuePager filter={filter} paging={page} />
    </>
  );
}

/**
 * Customer payments (declutter DC4): deals with a receipt recorded but not
 * checked yet (accounts_queue, filter awaiting_verification), for example
 * after a proof upload failed. The menu count of Customer payments counts
 * these receipts too, so the page lists them. Nothing when there are none.
 */
export function UncheckedReceiptsList({ items, hasMore = false }: { items: AccountsQueueItem[]; hasMore?: boolean }) {
  if (items.length === 0) return null;
  return (
    <section className="fin-card mt-6" aria-labelledby="fin-unchecked">
      <h2 id="fin-unchecked">Receipts left unchecked</h2>
      <p className="hint">Recorded, not checked yet. They count as money once someone presses Verify.</p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Deals with receipts left unchecked">
        {items.map((i) => (
          <li key={i.dealId} className="m-0 flex flex-col gap-2 border-t border-line pt-2 first:border-t-0 first:pt-0 sm:flex-row sm:items-center sm:justify-between">
            <span className="min-w-0">
              <span className="font-semibold text-ink">{i.dealReference}</span> <span className="wrap-anywhere text-copy">· {i.dealTitle}</span>
              <span className="fin-sub">Not checked yet: {formatInr(i.money.awaitingVerificationPaise)}</span>
            </span>
            <Link href={`/app/accounts/deals/${i.dealId}?tab=receipts`} className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'shrink-0')}>
              Verify<span className="visually-hidden"> the receipts of {i.dealReference}</span>
            </Link>
          </li>
        ))}
      </ul>
      {hasMore ? (
        <p className="m-0 mt-3">
          <Link href="/app/accounts?filter=awaiting_verification" className={cn('rounded-chip font-semibold text-brand-strong underline underline-offset-4 hover:text-brand-deep', focusRing)}>
            See every deal with a receipt left unchecked
          </Link>
        </p>
      ) : null}
    </section>
  );
}

/** Accounts route loading state: says what is loading; never shows figures before they arrive. */
export function FinanceLoadingView({ title = 'Accounts' }: { title?: string }) {
  return (
    <>
      <FinanceHeader eyebrow="Accounts" title={title} />
      <div className="loading-block">
        <p role="status" aria-live="polite" className="m-0">
          Loading Accounts work…
        </p>
        <div className="skeleton" aria-hidden="true" />
        <div className="skeleton wide" aria-hidden="true" />
        <div className="skeleton" aria-hidden="true" />
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Deal detail
// ---------------------------------------------------------------------------

/**
 * The package Accounts approves: the confirmed booking version (declutter
 * DC4, fixes-accounts.md "Package tab"). No readiness checklist, no second
 * status pill, no read-only note and no selling-total sub-note: the header
 * already shows the status. One "Approve package" covers every hotel and
 * marks the billing details as checked (owner answers 4 and 5).
 */
function PackageSection({ d, actions, switchOn, servicePrices }: { d: AccountsDealDetail; actions: FinanceActions; switchOn: boolean; servicePrices?: ServicePricesCard | null }) {
  const b = d.booking;
  if (!b) {
    return (
      <section id="fin-booking-section" className="fin-card" aria-labelledby="fin-booking">
        <h2 id="fin-booking">Package</h2>
        <p className="m-0">No package submitted yet. Receipts can still be recorded on the Receipts tab.</p>
      </section>
    );
  }
  const travellers = b.adults === null ? '—' : `${b.adults} ${b.adults === 1 ? 'adult' : 'adults'}${b.children ? `, ${b.children} ${b.children === 1 ? 'child' : 'children'}` : ''}`;
  return (
    <section id="fin-booking-section" className="fin-card" aria-labelledby="fin-booking">
      <h2 id="fin-booking">Package</h2>
      <dl className="facts">
        {b.serviceType === 'package' ? null : (
          <>
            <dt>Hotel</dt>
            <dd>
              {b.hotelName ?? '—'}
              {b.city ? `, ${b.city}` : ''}
            </dd>
            <dt>Stay</dt>
            <dd>
              {finDate(b.checkIn)} to {finDate(b.checkOut)}
            </dd>
            <dt>Rooms and travellers</dt>
            <dd>
              {b.rooms ?? '—'} {b.rooms === 1 ? 'room' : 'rooms'} · {travellers}
            </dd>
          </>
        )}
        <dt>Selling total</dt>
        <dd>
          <strong>{b.sellingTotalPaise ? formatInr(b.sellingTotalPaise) : 'Not recorded'}</strong>
        </dd>
        <dt>Submitted</dt>
        <dd>
          {finDateTime(b.confirmedAt)}
          {b.confirmedByName ? ` by ${b.confirmedByName}` : ''} · version {b.versionNo}
        </dd>
        {b.reviewedAt && b.reviewStatus !== 'pending' ? (
          <>
            <dt>Decision</dt>
            <dd>
              {REVIEW_STATUS_LABEL[b.reviewStatus]} · {finDateTime(b.reviewedAt)}
              {b.reviewedByName ? ` by ${b.reviewedByName}` : ''}
            </dd>
          </>
        ) : null}
      </dl>
      {/* Issues batch 6 (contract 10.2): the read-only Price per service table, for bookings priced per service only. */}
      {b.serviceType === 'package' || b.paymentPlan || b.revision || servicePrices?.model === 2 ? <AccountsPackageReview booking={b} servicePrices={servicePrices} /> : null}
      {b.reviewStatus === 'returned' && b.returnReason ? (
        <div className="note warn" role="note">
          <p>
            <strong>Return reason:</strong> <span className="prewrap">{b.returnReason}</span>
          </p>
        </div>
      ) : null}
      {!b.canReturn && b.returnBlock ? (
        <Notice tone="locked" className="mb-3" title="Return package is not possible">
          <p>{REVIEW_RETURN_BLOCK_TEXT[b.returnBlock]}</p>
        </Notice>
      ) : null}
      {b.reviewStatus === 'pending' && b.reviewedAt ? <p className="hint">Waiting again since the last decision.</p> : null}
      {b.reviewStatus !== 'approved' ? (
        <div className="fin-review-actions">
          <ApproveReviewForm dealId={d.dealId} booking={b} action={actions.approveReviewAction} switchOn={switchOn} />
          {/* Accounts phase 0 (contract 5.2, 11.4): Return is hidden once the Deal is committed; the reason says what to do instead. */}
          {b.canReturn ? <ReturnReviewForm dealId={d.dealId} booking={b} action={actions.returnReviewAction} /> : null}
        </div>
      ) : (
        <p className="m-0">{switchOn ? 'Approved. Purchase has the go-ahead for every hotel in it.' : 'Approved.'}</p>
      )}
    </section>
  );
}

/** The customer billing details. DC4: no separate check button; "Approve package" marks them as checked. */
function BillingSection({ d, actions }: { d: AccountsDealDetail; actions: FinanceActions }) {
  const b = d.billing;
  return (
    <section id="fin-billing-section" className="fin-card" aria-labelledby="fin-billing">
      <div className="panel-header m-0">
        <h2 id="fin-billing" className="m-0">
          Billing details
        </h2>
        <BillingPill status={b?.status ?? null} />
      </div>
      {b ? (
        <dl className="facts">
          {b.billToType !== undefined ? (
            <>
              <dt>Bill To type</dt>
              <dd>{b.billToType === 'business' ? 'Business' : b.billToType === 'personal' ? 'Personal' : 'Not recorded (older booking)'}</dd>
            </>
          ) : null}
          <dt>{b.billToType === 'business' ? 'Company name' : 'Billing name'}</dt>
          <dd>{b.billingName}</dd>
          {b.billToType === 'business' ? (
            <>
              <dt>Contact name</dt>
              <dd>{b.contactPerson ?? 'Not given'}</dd>
            </>
          ) : null}
          {b.billToType !== undefined ? (
            <>
              <dt>Phone · Email</dt>
              <dd>{[b.phone, b.email].filter(Boolean).join(' · ') || 'Not given'}</dd>
            </>
          ) : null}
          <dt>Address</dt>
          <dd>
            {b.addressLine1}
            {b.addressLine2 ? `, ${b.addressLine2}` : ''}, {b.city} {b.postalCode} (state code {b.stateCode})
          </dd>
          {b.billToType === 'business' ? (
            <>
              <dt>GST registration</dt>
              <dd>{b.gstStatus === 'registered' ? 'GST registered' : b.gstStatus === 'unregistered' ? `Not GST registered. Reason: ${b.gstReason ?? 'not given'}` : 'Not chosen yet'}</dd>
            </>
          ) : null}
          <dt>GSTIN</dt>
          <dd>{b.gstin ?? 'None given'}</dd>
          <dt>Last saved</dt>
          <dd>
            {finDateTime(b.updatedAt)}
            {b.updatedByName ? ` by ${b.updatedByName}` : ''}
          </dd>
          {b.verifiedAt ? (
            <>
              <dt>Checked</dt>
              <dd>
                {finDateTime(b.verifiedAt)}
                {b.verifiedByName ? ` by ${b.verifiedByName}` : ''}
              </dd>
            </>
          ) : null}
        </dl>
      ) : (
        <p>No billing details yet.</p>
      )}
      <details className="form-section work-form" open={!b || undefined}>
        <summary>
          <span className="form-section-title">{b ? 'Edit billing details' : 'Enter billing details'}</span>
        </summary>
        <BillingForm dealId={d.dealId} billing={b} action={actions.saveBillingAction} />
      </details>
    </section>
  );
}

/** Package tab: billing details first while they are not checked, the package first once they are. */
function PackageTab({ d, actions, switchOn, servicePrices }: { d: AccountsDealDetail; actions: FinanceActions; switchOn: boolean; servicePrices?: ServicePricesCard | null }) {
  const pkg = <PackageSection d={d} actions={actions} switchOn={switchOn} servicePrices={servicePrices} />;
  const billing = <BillingSection d={d} actions={actions} />;
  return d.billing?.status === 'verified' ? (
    <>
      {pkg}
      {billing}
    </>
  ) : (
    <>
      {billing}
      {pkg}
    </>
  );
}

/** Where a bank-transfer or UPI receipt was paid into: the masked snapshot kept on the receipt, or "Unmapped" for older receipts. */
function ReceiptDestination({ r }: { r: ReceiptView }) {
  const dest = r.destination;
  if (!dest) return null;
  return (
    <>
      <dt>Paid into</dt>
      {dest.unmapped ? (
        <dd>
          Unmapped
          <span className="fin-sub">Recorded before company accounts were tracked. No account is guessed for it.</span>
        </dd>
      ) : (
        <dd>
          {dest.label} · {DESTINATION_KIND_LABEL[dest.kind]} · {maskedDestination({ kind: dest.kind, bankName: dest.bankName, accountMasked: dest.accountMasked, upiMasked: dest.upiMasked })}
        </dd>
      )}
    </>
  );
}

const AWAITING: ReceiptView['status'][] = ['recorded', 'pending_clearance', 'bounced'];

/** Receipts as rows (design plan 2.3): awaiting receipts first, otherwise the order the database gives (newest first). */
export function orderReceipts(receipts: ReceiptView[]): ReceiptView[] {
  const awaiting = receipts.filter((r) => AWAITING.includes(r.status));
  return [...awaiting, ...receipts.filter((r) => !AWAITING.includes(r.status))];
}

function ReceiptFacts({ r }: { r: ReceiptView }) {
  return (
    <dl className="facts fin-receipt-facts">
      <dt>Received</dt>
      <dd>
        {finDate(r.receivedOn)} at {r.branchName}
        {r.collectorName ? ` · collected by ${r.collectorName}` : ''}
      </dd>
      <dt>Payer</dt>
      <dd>
        {r.payerName}
        {r.payerPanMasked ? ` · PAN ${r.payerPanMasked}` : ''}
        {r.payerMobileMasked ? ` · mobile ${r.payerMobileMasked}` : ''}
      </dd>
      {r.reference ? (
        <>
          <dt>Reference</dt>
          <dd className="fin-mono">{r.reference}</dd>
        </>
      ) : null}
      <ReceiptDestination r={r} />
      {r.mode === 'cheque' ? (
        <>
          <dt>Cheque</dt>
          <dd>
            No. <span className="fin-mono">{r.chequeNumber ?? '—'}</span> · MICR <span className="fin-mono">{r.micrCode ?? '—'}</span> · dated {finDate(r.chequeDate)}
            {r.outcomeDate ? ` · outcome on ${finDate(r.outcomeDate)}` : ''}
          </dd>
        </>
      ) : null}
      <dt>Recorded</dt>
      <dd>
        {finDateTime(r.recordedAt)}
        {r.recordedByName ? ` by ${r.recordedByName}` : ''}
      </dd>
      {r.verifiedAt ? (
        <>
          <dt>Checked</dt>
          <dd>
            {finDateTime(r.verifiedAt)}
            {r.verifiedByName ? ` by ${r.verifiedByName}` : ''}
          </dd>
        </>
      ) : null}
      {r.reason ? (
        <>
          <dt>Reason</dt>
          <dd className="prewrap">{r.reason}</dd>
        </>
      ) : null}
      {r.correctsReceiptNo ? (
        <>
          <dt>Corrects</dt>
          <dd>{r.correctsReceiptNo}</dd>
        </>
      ) : null}
      {r.correctedByReceiptNo ? (
        <>
          <dt>Corrected by</dt>
          <dd>{r.correctedByReceiptNo}</dd>
        </>
      ) : null}
    </dl>
  );
}

function ReceiptRows({
  d,
  actions,
  destinationOptions,
  destinationOptionsUnavailable,
  onePerson,
}: {
  d: AccountsDealDetail;
  actions: FinanceActions;
  destinationOptions: DestinationOption[];
  destinationOptionsUnavailable: boolean;
  /** receipt_one_person (the correction form follows it). */
  onePerson: boolean;
}) {
  if (d.receipts.length === 0) {
    return <StateBlock kind="empty" icon={ReceiptText} headingLevel={3} title="No receipts yet" text="Record one when the customer’s money arrives." />;
  }
  return (
    <div className="table-scroll" role="region" aria-label={`Receipts of ${d.dealReference}`} tabIndex={0}>
      <table className="stack-table fin-receipt-rows">
        <caption className="visually-hidden">Customer receipts, not checked first, then newest</caption>
        <thead>
          <tr>
            <th scope="col">Receipt</th>
            <th scope="col">Received</th>
            <th scope="col">Amount</th>
            <th scope="col">Status</th>
            <th scope="col">Proof</th>
            <th scope="col">Next step</th>
          </tr>
        </thead>
        {orderReceipts(d.receipts).map((r) => {
          const files = r.evidence.filter((e) => e.status !== 'removed').length;
          return (
            <tbody key={r.receiptId} id={`rcpt-${r.receiptId}`} className={`fin-receipt is-${r.status}`}>
              <tr>
                <td data-label="Receipt">
                  <span className="font-semibold whitespace-nowrap text-ink">{r.receiptNo}</span> <span className="text-copy">· {RECEIPT_MODE_LABEL[r.mode]}</span>
                </td>
                <td data-label="Received">
                  <span className="whitespace-nowrap">{finDate(r.receivedOn)}</span>
                </td>
                <td data-label="Amount" className="fin-num">
                  {formatInr(r.amountPaise)}
                </td>
                <td data-label="Status">
                  <ReceiptStatusPill status={r.status} isCheque={r.mode === 'cheque'} rejection={r.rejectionKind} reversal={r.reversalKind} />
                  <span className="fin-sub">{r.verifiedByName ? `Checked by ${r.verifiedByName}` : r.recordedByName ? `Recorded by ${r.recordedByName}` : 'Recorded'}</span>
                </td>
                <td data-label="Proof">{receiptProofSummary(files, r.hasPaymentReference) ?? <span className="text-quiet">No proof</span>}</td>
                <td data-label="Next step">
                  <ReceiptRowAction dealId={d.dealId} receipt={r} actions={actions} />
                </td>
              </tr>
              <tr className="fin-receipt-details">
                <td colSpan={6}>
                  <Fold flat summary={<>Details<span className="visually-hidden"> of receipt {r.receiptNo}</span></>} meta="Facts, proof files and other actions">
                    <ReceiptFacts r={r} />
                    <EvidenceList evidence={r.evidence} label={`Proof files of ${r.receiptNo}`} receiptMode={r.mode} hasPaymentReference={r.hasPaymentReference} />
                    {AWAITING.includes(r.status) ? <EvidenceUploadForm dealId={d.dealId} receipt={r} action={actions.uploadEvidenceAction} /> : null}
                    <ReceiptActionsPanel
                      dealId={d.dealId}
                      receipt={r}
                      detail={d}
                      actions={actions}
                      destinationOptions={destinationOptions}
                      destinationOptionsUnavailable={destinationOptionsUnavailable}
                      inRow
                      onePerson={onePerson}
                    />
                  </Fold>
                </td>
              </tr>
            </tbody>
          );
        })}
      </table>
    </div>
  );
}

/**
 * The open tab: `?tab=` when it is one of the three, an old value through its
 * alias (`review` opens Package; `money`, `dues` and `refunds` open Receipts),
 * otherwise the tab of the next action. `fromAddress` false = the address did
 * not name the open tab exactly.
 */
export function accountsDealTabOf(d: AccountsDealDetail, tabParam: string | string[] | undefined): { tab: AccountsDealPageTab; fromAddress: boolean } {
  const next = accountsDealNextTab({
    receiptsNotChecked: d.receipts.filter((r) => r.status === 'recorded').length,
    packageWaiting: d.booking?.reviewStatus === 'pending',
  });
  return parseAccountsDealPageTab(tabParam, next);
}

type HeaderNext = { text: ReactNode; button?: NextButton } | null;

/**
 * "Next:" in the record header, in the same order as the default tab. A
 * receipt this person may verify comes first (the button jumps to its row on
 * Receipts); then the package waiting for approval. When nothing waits,
 * "Record receipt" at the top is the one primary action and the line says
 * "nothing waiting." (fixes-accounts.md, Header).
 */
export function accountsDealNext(d: AccountsDealDetail, tab: AccountsDealPageTab, hrefOf: (t: AccountsDealPageTab) => string): HeaderNext {
  const waiting = orderReceipts(d.receipts).filter((r) => r.status === 'recorded');
  const mine = waiting.find((r) => (r.actions.verify ?? null) === null);
  if (mine) {
    return {
      text: `verify receipt ${mine.receiptNo} (${formatInr(mine.amountPaise)}, ${RECEIPT_MODE_LABEL[mine.mode]})`,
      button: tab === 'receipts' ? { label: 'Verify receipt', jumpTo: verifyButtonId(mine.receiptId) } : { label: 'Verify receipt', href: hrefOf('receipts') },
    };
  }
  if (waiting.length > 0) {
    // The Deal's owner or seller never checks its money; with receipt_one_person Off, nor does the recorder.
    const otherPerson = waiting.every((r) => r.actions.verify === 'own_record' || r.actions.verify === 'deal_conflict');
    if (otherPerson) return { text: `another Accounts person checks ${waiting.length === 1 ? 'the receipt' : 'the receipts'} waiting on this deal.` };
    return {
      text: `${waiting.length === 1 ? 'the receipt waiting here cannot' : 'the receipts waiting here cannot'} be verified yet; each row says why.`,
      button: tab === 'receipts' ? undefined : { label: 'Open the receipts', href: hrefOf('receipts') },
    };
  }
  if (d.booking?.reviewStatus === 'pending') {
    if (!d.billing) {
      return {
        text: 'add the billing details, then approve the package',
        button: tab === 'package' ? { label: 'Add billing details', jumpTo: 'fin-billing-section' } : { label: 'Add billing details', href: hrefOf('package') },
      };
    }
    return { text: 'approve or return the package', button: tab === 'package' ? { label: 'Open the package', jumpTo: 'fin-booking-section' } : { label: 'Open the package', href: hrefOf('package') } };
  }
  if (d.booking?.reviewStatus === 'returned') return { text: 'Sales fixes the package and sends it again.' };
  return { text: 'nothing waiting.' };
}

function ReceiptsTab({
  d,
  actions,
  claimActions,
  destinationOptions,
  destinationOptionsUnavailable,
  openClaimId,
  onePerson,
}: {
  d: AccountsDealDetail;
  actions: FinanceActions;
  claimActions?: ClaimActions;
  destinationOptions: DestinationOption[];
  destinationOptionsUnavailable: boolean;
  openClaimId?: string;
  onePerson: boolean;
}) {
  return (
    <>
      <section className="mb-5" aria-labelledby="fin-money-heading">
        <h2 id="fin-money-heading" className="visually-hidden">
          Money for this deal
        </h2>
        <MoneyFigures money={d.money} headingId="fin-money-heading" />
      </section>
      <section className="fin-card" aria-labelledby="fin-receipts">
        <h2 id="fin-receipts">Receipts</h2>
        <p className="hint">Record each payment once the money has arrived.</p>
        <ReceiptRows d={d} actions={actions} destinationOptions={destinationOptions} destinationOptionsUnavailable={destinationOptionsUnavailable} onePerson={onePerson} />
      </section>
      {claimActions && d.claims ? (
        <AccountsClaimsSection
          detail={d}
          actions={claimActions}
          destinationOptions={destinationOptions}
          destinationOptionsUnavailable={destinationOptionsUnavailable}
          openClaimId={openClaimId}
          onePerson={onePerson}
        />
      ) : null}
    </>
  );
}

/**
 * Documents tab: the traveller ID proofs (route slot) and the private proof
 * files of this deal's receipts, each listed once. Accounts only (the page
 * refuses everyone else). Nothing submitted and no files: one empty state.
 */
function DocumentsTab({ d, documents }: { d: AccountsDealDetail; documents?: ReactNode }) {
  const withFiles = d.receipts.filter((r) => r.evidence.some((e) => e.status !== 'removed'));
  if (!d.booking && withFiles.length === 0 && !documents) {
    return <StateBlock kind="empty" icon={FileText} headingLevel={2} title="No documents yet" text="Documents appear here once Sales submits the package." />;
  }
  return (
    <>
      {documents}
      <section className="fin-card" aria-labelledby="fin-documents">
        <h2 id="fin-documents">Receipt proof files</h2>
        <p id="fin-documents-hint" className="hint">
          Private. Only Accounts can open them, and every opening is recorded.
        </p>
        {withFiles.length === 0 ? (
          <p className="m-0">No receipt proof files yet.</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Proof files by receipt">
            {withFiles.map((r) => (
              <li key={r.receiptId} className="m-0">
                <p className="m-0 font-semibold text-ink">
                  {r.receiptNo} · {RECEIPT_MODE_LABEL[r.mode]}
                </p>
                <EvidenceList evidence={r.evidence} label={`Proof files of ${r.receiptNo}`} describedBy="fin-documents-hint" receiptMode={r.mode} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

export function AccountsDealView({
  detail,
  actions,
  recordCheckedAction,
  switches = DC_SWITCHES_ON,
  destinationOptions = [],
  destinationOptionsUnavailable = false,
  claimActions,
  openClaimId,
  tabParam,
  documents,
  tabHref,
  recordOpen = false,
  servicePrices,
}: {
  detail: AccountsDealDetail;
  actions: FinanceActions;
  /**
   * DC4: "Record receipt" records, uploads the proof and checks in one step
   * (recordCheckedReceiptAction). Routes always pass it; the preview gallery
   * may leave it out and then uses its stub record action.
   */
  recordCheckedAction?: FinanceActions['recordReceiptAction'];
  /** DC4 changeover switches (dc_switches_get). Off = the new action is shown disabled with one plain line. */
  switches?: DcAccountsSwitches;
  /** B1.1: Sales advance claims (present when the claims commands exist). */
  claimActions?: ClaimActions;
  /** Preview gallery only. */
  openClaimId?: string;
  /** Approved current company accounts a new bank-transfer or UPI receipt may select (masked). */
  destinationOptions?: DestinationOption[];
  /** The company-accounts read was refused; the receipt form says so instead of "none set up". */
  destinationOptionsUnavailable?: boolean;
  /** Raw `?tab=` from the address; allowlisted here (old values through their alias), else the tab of the next action. */
  tabParam?: string | string[];
  /** Documents tab content from the route (traveller ID proofs). */
  documents?: ReactNode;
  /** No longer shown: Dues is a closed area (3 December 2026). Kept so older preview callers still type-check. */
  dues?: ReactNode;
  /** No longer shown: Refunds is a closed area (3 December 2026). Kept so older preview callers still type-check. */
  refunds?: ReactNode;
  /** Preview gallery only: where each tab link points. Routes omit it. */
  tabHref?: (tab: AccountsDealPageTab) => string;
  /** Preview gallery only: the receipt drawer starts open. */
  recordOpen?: boolean;
  /** Issues batch 6 (contract 10.2): public.booking_service_prices of the Deal, read on the Package tab (model 2 only; null = nothing). */
  servicePrices?: ServicePricesCard | null;
}) {
  const d = detail;
  const { tab, fromAddress } = accountsDealTabOf(d, tabParam);
  const base = `/app/accounts/deals/${d.dealId}`;
  const hrefOf = (t: AccountsDealPageTab) => tabHref?.(t) ?? `${base}?tab=${t}`;
  const next = accountsDealNext(d, tab, hrefOf);
  const waiting = d.receipts.filter((r) => r.status === 'recorded').length;
  const b = d.booking;
  return (
    <>
      {fromAddress || tabHref ? null : <KeepTabInAddress tab={tab} />}
      <RecordHeader
        back={{ href: '/app/accounts', label: 'Packages to approve' }}
        // The reference stays in the one h1 (as before), so the page name says which deal it is.
        title={<span className="block wrap-anywhere">{`${d.dealReference} · ${d.dealTitle}`}</span>}
        status={
          <>
            {b ? <ReviewPill status={b.reviewStatus} /> : null}
            <BillingPill status={d.billing?.status ?? null} />
            {d.isSynthetic ? (
              <StatusBadge tone="warning" icon={FlaskConical}>
                Synthetic test deal
              </StatusBadge>
            ) : null}
          </>
        }
        next={next}
        actions={
          <div data-slot="accounts-deal-primary">
            <RecordReceiptDrawer
              detail={d}
              action={recordCheckedAction ?? actions.recordReceiptAction}
              switchOn={switches.receiptOnePerson}
              destinationOptions={destinationOptions}
              destinationOptionsUnavailable={destinationOptionsUnavailable}
              primary={!next?.button}
              defaultOpen={recordOpen}
            />
          </div>
        }
        details={
          <dl className="facts m-0">
            <dt>Branch</dt>
            <dd>{d.branchName}</dd>
            <dt>Package</dt>
            <dd>{b ? `Submitted ${finDateTime(b.confirmedAt)}${b.confirmedByName ? ` by ${b.confirmedByName}` : ''} · version ${b.versionNo}` : 'No package submitted yet'}</dd>
          </dl>
        }
        className="mb-3"
      />
      <div className="mb-4">
        <FinanceDisclaimer />
      </div>

      <Tabs
        variant="pill"
        label="Accounts deal sections"
        className="mb-4"
        items={ACCOUNTS_DEAL_PAGE_TABS.map((t) => ({ href: hrefOf(t), label: ACCOUNTS_DEAL_PAGE_TAB_LABEL[t], current: t === tab, count: t === 'receipts' && waiting > 0 ? waiting : undefined }))}
      />

      <div data-slot="accounts-deal-tab" data-tab={tab}>
        {tab === 'package' ? (
          <PackageTab d={d} actions={actions} switchOn={switches.packageSingleApproval} servicePrices={servicePrices} />
        ) : tab === 'receipts' ? (
          <ReceiptsTab
            d={d}
            actions={actions}
            claimActions={claimActions}
            destinationOptions={destinationOptions}
            destinationOptionsUnavailable={destinationOptionsUnavailable}
            openClaimId={openClaimId}
            onePerson={switches.receiptOnePerson}
          />
        ) : (
          <DocumentsTab d={d} documents={documents} />
        )}
      </div>
    </>
  );
}
