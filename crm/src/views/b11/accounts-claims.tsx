'use client';

import { Inbox } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useState } from 'react';
import { HandForm } from '@/components/hand-form';
import { StatusBadge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn, focusRing } from '@/components/ui/cn';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import { Tabs } from '@/components/ui/tabs';
import {
  CLAIM_ACTION_BLOCK_TEXT,
  CLAIM_TEXT,
  type AccountsClaimsFilter,
  type AccountsClaimsPage,
  type AccountsClaimView,
  type AccountsDealDetail,
  type DestinationOption,
  type PaymentClaimDisplayStatus,
} from '@/modules/finance/contracts';
import { DC_OFF_TEXT } from '../finance-common';
import { RecordReceiptForm, UnavailableButton, type FinanceAction } from '../finance-forms';
import { CLAIM_TONE } from './book-claims';
import { RECEIPT_MODE_TEXT, dateText, inr } from './book-fields';
import { AreaField, SelectField, problemFor } from './controls';
import { AccountsClaimProofs } from './claim-proofs';
import { newRequestId, PendingButton, refusedFields, ResultBox, useB11Action } from './form-kit';

/*
 * Accounts side of reported payments (B1.1b): the "Payments reported by
 * Sales" section on the Accounts deal page and the Customer payments page
 * (/app/accounts/claims). A reported payment is never money; Accounts records
 * the real receipt from it (the existing receipt form, prefilled), links a
 * receipt already recorded, or says the money was not found.
 *
 * Declutter DC4 (fixes-accounts.md, "Customer payments and receipts"): one
 * Accounts person records and checks the receipt in one step while
 * `receipt_one_person` is On; Off shows "Record receipt" disabled with one
 * plain line. Status "To check"; the section is hidden when Sales reported
 * nothing.
 */

export interface ClaimActions {
  record: FinanceAction;
  link: FinanceAction;
  notReceived: FinanceAction;
}

/** DC4: the Accounts words of a reported payment. The Sales words (CLAIM_DISPLAY_STATUS_LABEL.sales) do not change. */
export const ACCOUNTS_CLAIM_STATUS_LABEL: Record<PaymentClaimDisplayStatus, string> = {
  reported: 'To check',
  recorded: 'Recorded, not checked yet',
  verified: 'Checked',
  pending_clearance: 'Cheque waiting for the bank',
  cleared: 'Checked',
  bounced: 'Cheque not paid',
  rejected: 'Receipt rejected',
  reversed: 'Receipt reversed',
  not_received: 'Money not found',
  withdrawn: 'Withdrawn by Sales',
};

export function AccountsClaimStatus({ status }: { status: AccountsClaimView['displayStatus'] }) {
  return (
    <StatusBadge tone={CLAIM_TONE[status]} wrap>
      <span className="sr-only">Payment status: </span>
      {ACCOUNTS_CLAIM_STATUS_LABEL[status]}
    </StatusBadge>
  );
}

/** Sum of whole-paise digit strings with BigInt (never a JS number). */
function sumPaise(values: string[]): string {
  return values.reduce((total, v) => (/^\d+$/.test(v) ? total + BigInt(v) : total), BigInt(0)).toString();
}

export function AccountsClaimsSection({
  detail,
  actions,
  destinationOptions = [],
  destinationOptionsUnavailable = false,
  openClaimId,
  onePerson = true,
}: {
  detail: AccountsDealDetail;
  actions: ClaimActions;
  destinationOptions?: DestinationOption[];
  destinationOptionsUnavailable?: boolean;
  /** Preview gallery: start with this claim's record form open. */
  openClaimId?: string;
  /** receipt_one_person: `actions.record` records and checks in one step; Off shows "Record receipt" disabled. */
  onePerson?: boolean;
}) {
  const claims = detail.claims ?? [];
  if (claims.length === 0) return null;
  const toCheck = sumPaise(claims.filter((c) => c.status === 'reported').map((c) => c.amountPaise));
  return (
    <section aria-labelledby="fin-claims-heading" className="rounded-card border border-line bg-card px-4.5 py-4 font-sans text-base text-copy shadow-card">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 id="fin-claims-heading" className="m-0 text-lg font-semibold text-ink">
          Payments reported by Sales
        </h2>
        {toCheck !== '0' ? (
          <span className="text-sm text-quiet">
            To check: <span className="font-semibold text-ink tabular-nums">{inr(toCheck)}</span>
          </span>
        ) : null}
      </div>
      <ol className="m-0 flex list-none flex-col gap-4 p-0" aria-label="Payments reported by Sales, newest first">
        {claims.map((c) => (
          <li key={c.claimId} id={`claim-${c.claimId}`} className="m-0">
            <ClaimCard
              claim={c}
              detail={detail}
              actions={actions}
              destinationOptions={destinationOptions}
              destinationOptionsUnavailable={destinationOptionsUnavailable}
              startOpen={openClaimId === c.claimId}
              onePerson={onePerson}
            />
          </li>
        ))}
      </ol>
    </section>
  );
}

function ClaimCard({
  claim,
  detail,
  actions,
  destinationOptions,
  destinationOptionsUnavailable,
  startOpen,
  onePerson,
}: {
  claim: AccountsClaimView;
  detail: AccountsDealDetail;
  actions: ClaimActions;
  destinationOptions: DestinationOption[];
  destinationOptionsUnavailable: boolean;
  startOpen: boolean;
  onePerson: boolean;
}) {
  const [panel, setPanel] = useState<'record' | 'link' | 'not_received' | null>(startOpen && onePerson ? 'record' : null);
  const linkable = detail.receipts.filter((r) => claim.possibleReceiptIds.includes(r.receiptId));
  const blocks = claim.actions;
  const open = claim.status === 'reported';
  return (
    <article aria-label={`Payment of ${inr(claim.amountPaise)} reported ${dateText(claim.reportedAt)}`} className="flex flex-col gap-3 rounded-control border border-line bg-canvas px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-base font-semibold text-ink tabular-nums">
          {inr(claim.amountPaise)} · {RECEIPT_MODE_TEXT[claim.mode]}
        </p>
        <AccountsClaimStatus status={claim.displayStatus} />
      </div>
      <SummaryList>
        <SummaryRow label="Paid on, by">
          {dateText(claim.paidOn)} · {claim.payerName}
        </SummaryRow>
        {claim.reference ? <SummaryRow label="Reference">{claim.reference}</SummaryRow> : null}
        {claim.chequeNumber ? (
          <SummaryRow label="Cheque">
            {claim.chequeNumber}
            {claim.chequeDate ? ` dated ${dateText(claim.chequeDate)}` : ''}
          </SummaryRow>
        ) : null}
        {claim.destination ? (
          <SummaryRow label="Into company account">
            {claim.destination.label}
            {claim.destination.isCurrent ? '' : ' (no longer in use)'}
          </SummaryRow>
        ) : null}
        <SummaryRow label="Reported">
          {claim.reportedByName ?? 'Sales'} · {dateText(claim.reportedAt)}
        </SummaryRow>
        {claim.note ? <SummaryRow label="Note from Sales">{claim.note}</SummaryRow> : null}
        {claim.linkedReceiptNo ? (
          <SummaryRow label="Receipt">
            {claim.linkedReceiptNo} · {claim.linkKind === 'recorded_from_claim' ? 'recorded from this payment' : 'existing receipt linked'}
            {claim.linkedByName ? ` by ${claim.linkedByName}` : ''}
            {claim.linkReason ? ` · reason: ${claim.linkReason}` : ''}
          </SummaryRow>
        ) : null}
        {claim.closedReason ? (
          <SummaryRow label={claim.status === 'withdrawn' ? 'Withdrawn by Sales' : 'Money not found'}>
            {claim.closedReason}
            {claim.closedByName ? ` · ${claim.closedByName}` : ''}
          </SummaryRow>
        ) : null}
        <SummaryRow label="Proof from Sales">
          <AccountsClaimProofs proofs={claim.proofs} />
        </SummaryRow>
      </SummaryList>

      {open ? (
        <>
          <div className="flex flex-wrap gap-2" role="group" aria-label="What to do with this payment">
            {blocks.recordReceipt ? null : onePerson ? (
              <Button variant={panel === 'record' ? 'primary' : 'secondary'} aria-expanded={panel === 'record'} onClick={() => setPanel(panel === 'record' ? null : 'record')}>
                Record receipt
              </Button>
            ) : (
              <UnavailableButton label="Record receipt" reason={DC_OFF_TEXT} />
            )}
            {blocks.linkReceipt || linkable.length === 0 ? null : (
              <Button variant={panel === 'link' ? 'primary' : 'secondary'} aria-expanded={panel === 'link'} onClick={() => setPanel(panel === 'link' ? null : 'link')}>
                {CLAIM_TEXT.linkLabel}
              </Button>
            )}
            {blocks.markNotReceived ? null : (
              <Button variant="ghost" aria-expanded={panel === 'not_received'} onClick={() => setPanel(panel === 'not_received' ? null : 'not_received')}>
                {CLAIM_TEXT.notReceivedLabel}
              </Button>
            )}
          </div>
          {[blocks.recordReceipt, blocks.linkReceipt, blocks.markNotReceived].filter(Boolean).length > 0 ? (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm text-quiet">
              {[...new Set([blocks.recordReceipt, blocks.linkReceipt, blocks.markNotReceived].filter((b): b is NonNullable<typeof b> => Boolean(b)))].map((b) => (
                <li key={b}>{CLAIM_ACTION_BLOCK_TEXT[b]}</li>
              ))}
            </ul>
          ) : null}
          {panel === 'record' && onePerson ? (
            <div className="rounded-control border border-line bg-card px-3.5 py-3">
              <RecordReceiptForm
                detail={detail}
                action={actions.record}
                fromClaim={claim}
                idPrefix={`claim-${claim.claimId}`}
                destinationOptions={destinationOptions}
                destinationOptionsUnavailable={destinationOptionsUnavailable}
                onePerson
              />
            </div>
          ) : null}
          {panel === 'link' ? <LinkReceiptForm claim={claim} receipts={linkable} action={actions.link} /> : null}
          {panel === 'not_received' ? <NotReceivedForm claim={claim} action={actions.notReceived} /> : null}
        </>
      ) : null}
    </article>
  );
}

function LinkReceiptForm({ claim, receipts, action }: { claim: AccountsClaimView; receipts: AccountsDealDetail['receipts']; action: FinanceAction }) {
  const [receiptId, setReceiptId] = useState(receipts[0]?.receiptId ?? '');
  const [reason, setReason] = useState('');
  const [requestId] = useState(() => newRequestId());
  const [state, formAction] = useB11Action(action);
  const chosen = receipts.find((r) => r.receiptId === receiptId);
  const differs = chosen ? chosen.amountPaise !== claim.amountPaise || chosen.mode !== claim.mode : false;
  const fields = refusedFields(state);
  return (
    <HandForm action={formAction} noValidate aria-label="Link an existing receipt to this payment" className="flex flex-col gap-3 rounded-control border border-line bg-card px-3.5 py-3">
      <ResultBox result={state} successText="Linked to the existing receipt. No new money record was created." />
      <input type="hidden" name="claimId" value={claim.claimId} />
      <input type="hidden" name="requestId" value={requestId} />
      <SelectField
        id={`claim-${claim.claimId}-receipt`}
        name="receiptId"
        label="Receipt on this deal"
        value={receiptId}
        onChange={setReceiptId}
        options={receipts.map((r) => ({ value: r.receiptId, label: `${r.receiptNo} · ${inr(r.amountPaise)} · ${RECEIPT_MODE_TEXT[r.mode]}${r.reference ? ` · ${r.reference}` : ''}` }))}
        error={problemFor(fields, 'receiptId', 'Choose a receipt on this deal that is not linked to another claim.')}
      />
      <AreaField
        id={`claim-${claim.claimId}-link-reason`}
        name="mismatchReason"
        label="Reason for the difference"
        optional={!differs}
        hint={differs ? 'The receipt differs from the reported payment (amount or mode): 10 to 500 characters.' : 'Only needed when the receipt differs from the reported payment.'}
        value={reason}
        onChange={setReason}
        rows={2}
        maxLength={500}
        error={problemFor(fields, 'mismatchReason', 'Write 10 to 500 characters about the difference.')}
      />
      <div>
        <PendingButton pendingLabel="Linking…" variant="primary">
          Link this receipt
        </PendingButton>
      </div>
    </HandForm>
  );
}

function NotReceivedForm({ claim, action }: { claim: AccountsClaimView; action: FinanceAction }) {
  const [reason, setReason] = useState('');
  const [requestId] = useState(() => newRequestId());
  const [state, formAction] = useB11Action(action);
  return (
    <form action={formAction} noValidate aria-label="Money not found for this payment" className="flex flex-col gap-3 rounded-control border border-line bg-card px-3.5 py-3">
      <ResultBox result={state} successText="Marked “money not found”. Sales sees this status and your reason." />
      <input type="hidden" name="claimId" value={claim.claimId} />
      <input type="hidden" name="requestId" value={requestId} />
      <AreaField
        id={`claim-${claim.claimId}-nf-reason`}
        name="reason"
        label="What did you check?"
        hint={`${CLAIM_TEXT.notReceivedReasonNote} 10 to 500 characters.`}
        value={reason}
        onChange={setReason}
        rows={2}
        maxLength={500}
        error={problemFor(refusedFields(state), 'reason', 'Write 10 to 500 characters.')}
      />
      <div>
        <PendingButton pendingLabel="Saving…" variant="danger">
          Mark money not found
        </PendingButton>
      </div>
    </form>
  );
}

/** DC4: the Customer payments filters (`?filter=` values unchanged). "Money not found" lists closed payments, which include those Sales withdrew. */
export const CUSTOMER_PAYMENTS_FILTER_LABEL: Record<AccountsClaimsFilter, string> = {
  reported: 'To check',
  linked: 'Checked',
  closed: 'Money not found',
  all: 'All',
};

const linkClass = cn('rounded-chip font-semibold text-brand-strong underline underline-offset-4 hover:text-brand-deep', focusRing);

/** Where a reported payment is handled: the Receipts tab of the Accounts deal page, at the payment. */
export const claimHref = (c: { dealId: string; claimId: string }) => `/app/accounts/deals/${c.dealId}?tab=receipts#claim-${c.claimId}`;

/**
 * Customer payments (/app/accounts/claims; DC4, fixes-accounts.md): the
 * payments Sales reported, as one table (Payment · Paid on · Amount · Status
 * · Next step · Reported by). `unchecked` is the route's list of receipts
 * recorded but not checked yet, so the page holds everything the menu count
 * counts.
 */
export function AccountsClaimsListView({
  page,
  filter,
  hrefs,
  moreHref,
  unchecked,
  search,
}: {
  page: AccountsClaimsPage;
  filter: AccountsClaimsFilter;
  hrefs: Record<AccountsClaimsFilter, string>;
  moreHref: string | null;
  unchecked?: ReactNode;
  /** QU5: the Deal reference search (value '' = no search; the form shows whenever this is passed). */
  search?: { value: string; clearHref: string };
}) {
  const label = CUSTOMER_PAYMENTS_FILTER_LABEL[filter];
  const searched = search?.value ?? '';
  return (
    <div className="font-sans text-base text-copy">
      <PageHeader eyebrow="Accounts" title="Customer payments" description="Payments Sales reported, for you to check." />
      {search ? <ClaimsSearchForm filter={filter} search={search} /> : null}
      <Tabs
        label="Customer payment filters"
        items={(Object.keys(CUSTOMER_PAYMENTS_FILTER_LABEL) as AccountsClaimsFilter[]).map((f) => ({ href: hrefs[f], label: CUSTOMER_PAYMENTS_FILTER_LABEL[f], current: f === filter, count: f === filter ? page.totalCount : undefined }))}
        className="mb-4"
      />
      {page.items.length === 0 ? (
        <div className="rounded-card border border-line bg-card shadow-card">
          {searched ? (
            <EmptyState icon={Inbox} title={CLAIMS_SEARCH_TEXT.noneTitle} description={CLAIMS_SEARCH_TEXT.noneText(searched)} headingLevel={2} />
          ) : (
            <EmptyState
              icon={Inbox}
              title={filter === 'reported' ? 'Nothing to check' : 'Nothing here'}
              description={filter === 'reported' ? 'A payment appears here when Sales reports one.' : 'Nothing matches this filter.'}
              headingLevel={2}
            />
          )}
        </div>
      ) : (
        <div className="table-scroll" role="region" aria-label={`Customer payments · ${label}`} tabIndex={0}>
          <table className="stack-table">
            <caption className="visually-hidden">
              {searched
                ? CLAIMS_SEARCH_TEXT.caption(page.items.length, label, searched)
                : `${page.items.length} ${page.items.length === 1 ? 'payment' : 'payments'} · ${label}, oldest first`}
            </caption>
            <thead>
              <tr>
                <th scope="col">Payment</th>
                <th scope="col">Paid on</th>
                <th scope="col">Amount</th>
                <th scope="col">Status</th>
                <th scope="col">Next step</th>
                <th scope="col">Waiting on</th>
                <th scope="col">Reported by</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((c) => (
                <tr key={c.claimId}>
                  <td data-label="Payment">
                    <Link href={claimHref(c)} className={linkClass}>
                      {c.dealReference}
                    </Link>
                    <span className="block wrap-anywhere text-sm text-copy">{c.dealTitle}</span>
                    <span className="block text-sm text-quiet">
                      {RECEIPT_MODE_TEXT[c.mode]}
                      {c.reference ? ` · ${c.reference}` : ''}
                      {c.chequeNumber ? ` · cheque ${c.chequeNumber}` : ''}
                    </span>
                  </td>
                  <td data-label="Paid on">
                    <span className="whitespace-nowrap">{dateText(c.paidOn)}</span>
                    <span className="block text-sm text-quiet wrap-anywhere">by {c.payerName}</span>
                  </td>
                  <td data-label="Amount" className="tabular-nums">
                    {inr(c.amountPaise)}
                  </td>
                  <td data-label="Status">
                    <AccountsClaimStatus status={c.displayStatus} />
                    {c.linkedReceiptNo ? <span className="block text-sm text-quiet">Receipt {c.linkedReceiptNo}</span> : null}
                  </td>
                  <td data-label="Next step">
                    {c.status === 'reported' ? (
                      <Link href={claimHref(c)} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
                        Check<span className="sr-only"> the payment on {c.dealReference}</span>
                      </Link>
                    ) : (
                      <span className="text-sm text-quiet">Nothing waiting</span>
                    )}
                  </td>
                  <td data-label="Waiting on">{CLAIM_WAITING_ON[c.status]}</td>
                  <td data-label="Reported by">
                    {c.reportedByName ?? 'Sales'}
                    <span className="block text-sm text-quiet">
                      {c.branchName} · {dateText(c.reportedAt)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {page.hasMore && moreHref ? (
        <p className="m-0 mt-4">
          <Link href={moreHref} className={buttonVariants({ variant: 'secondary' })}>
            Show more payments
          </Link>
        </p>
      ) : null}
      {unchecked}
    </div>
  );
}

/** QU5 (contract 5.4): who acts next on a reported payment, in words. */
export const CLAIM_WAITING_ON: Record<AccountsClaimsPage['items'][number]['status'], string> = {
  reported: 'Accounts',
  linked: 'Nobody, checked',
  not_received: 'Sales',
  withdrawn: 'Nobody, withdrawn',
};

/** QU5 (contract 5.4): the words of the Deal reference search on Customer payments. */
export const CLAIMS_SEARCH_TEXT = {
  label: 'Find a payment by Deal reference',
  placeholder: 'Deal reference, for example 12345',
  button: 'Search',
  clear: 'Clear search',
  noneTitle: 'No payment found',
  noneText: (text: string) => `No reported payment on a Deal reference containing “${text}” under this filter.`,
  caption: (n: number, filterLabel: string, text: string) => `${n} ${n === 1 ? 'payment' : 'payments'} · ${filterLabel}, reference containing “${text}”`,
} as const;

/**
 * QU5: a GET form to the page's own address (works without script); the open
 * filter is kept. A plain form on purpose: this frozen file adds no import.
 */
function ClaimsSearchForm({ filter, search }: { filter: AccountsClaimsFilter; search: { value: string; clearHref: string } }) {
  const T = CLAIMS_SEARCH_TEXT;
  return (
    <form method="get" action="/app/accounts/claims" role="search" aria-label={T.label} className="m-0 mb-4 flex flex-col gap-1.5 font-sans sm:max-w-md" data-slot="claims-search">
      <input type="hidden" name="filter" value={filter} />
      <label htmlFor="claims-search-ref" className="text-sm font-medium text-ink">
        {T.label}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id="claims-search-ref"
          type="search"
          name="ref"
          defaultValue={search.value}
          placeholder={T.placeholder}
          maxLength={60}
          autoComplete="off"
          enterKeyHint="search"
          className={cn(
            'block min-h-10 min-w-0 flex-1 rounded-control border border-control bg-card px-3 py-2 font-sans text-lg text-ink sm:text-base',
            'placeholder:text-faint hover:border-quiet',
            'outline-none focus:border-brand-strong focus:outline-2 focus:outline-offset-1 focus:outline-solid focus:outline-brand-strong',
          )}
        />
        <Button type="submit" variant="secondary">
          {T.button}
        </Button>
      </div>
      {search.value ? (
        <p className="m-0 text-sm text-quiet">
          <Link href={search.clearHref} className={linkClass}>
            {T.clear}
          </Link>
        </p>
      ) : null}
    </form>
  );
}
