import { FileSearch, FileText, Inbox } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { StatusBadge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { EmptyState } from '@/components/ui/empty-state';
import { Field } from '@/components/ui/field';
import { Fold } from '@/components/ui/fold';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { PageHeader } from '@/components/ui/page-header';
import { Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { StateBlock } from '@/components/ui/state-block';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs } from '@/components/ui/tabs';
import { dayText } from '@/views/accounts-desk/labels';
import {
  BILL_QUICK,
  billAttention,
  billCompletedLine,
  billName,
  BILLS_PATH,
  billsQuery,
  billStatusWords,
  isEmptyBillsFilter,
  nextStepText,
  PILOT_PATH,
  quickOf,
  rupees,
  sumPaise,
} from './bill-labels';
import type { BillDealGroup, BillRow, BillsByDealPage, BillsFilter } from './bill-types';
import { NoValue } from './no-value';

/*
 * Accounts › Bills (issues batch 6, contract 10.6; billing plan 3.2,
 * prototype billsPage / dealGroup as revised by bl-brief item 8): replaces
 * the Customer documents list at /app/accounts/documents. One row per bill,
 * grouped by Deal; the Deal line carries billed, received and balance once.
 * Quick views as chip links ("Ready to release" is batch 6), a GET search,
 * Deal groups as plain folds (open while a search or a quick view is on, or
 * when one of their bills is open in the panel). Each bill name opens the
 * bill panel (`?doc=`); the Next step cell says what Accounts must do. The
 * branch Manager reads it (no drafts, no buttons). Everything is in the
 * address, so it works without script.
 */

export type BillsViewer = { kind: 'accounts'; entityName: string } | { kind: 'manager'; branchNames: string[] };

/** Bills · Pilot check tabs (the menu's Bills section; drawn by the page so the shared section list stays the lead's). */
export function BillsTabs({ current }: { current: 'bills' | 'pilot' }) {
  return (
    <Tabs
      variant="pill"
      label="Bills sections"
      className="mb-4"
      items={[
        { href: BILLS_PATH, label: 'Bills', current: current === 'bills' },
        { href: PILOT_PATH, label: 'Pilot check', current: current === 'pilot' },
      ]}
    />
  );
}

export function BillsListView({
  viewer,
  filter,
  page,
  branches = [],
  after = null,
  openDoc = null,
  panel,
}: {
  viewer: BillsViewer;
  filter: BillsFilter;
  page: BillsByDealPage | 'error';
  branches?: Array<{ id: string; name: string }>;
  after?: string | null;
  /** The bill open in the panel (its Deal group starts open). */
  openDoc?: string | null;
  /** The bill panel (BillDrawer + BillPanelBody), when `?doc=` names a bill. */
  panel?: ReactNode;
}) {
  const manager = viewer.kind === 'manager';
  const quick = quickOf(filter);
  const keep = { ...(filter.q ? { q: filter.q } : {}), ...(filter.branchId ? { branchId: filter.branchId } : {}) };
  const filtered = !isEmptyBillsFilter(filter);
  return (
    <div className="flex flex-col gap-5 font-sans">
      <PageHeader
        eyebrow="Accounts"
        title="Bills"
        description="One row per bill, grouped by Deal."
        status={
          manager ? (
            <StatusBadge tone="neutral" wrap>
              View only
            </StatusBadge>
          ) : null
        }
      />
      <BillsTabs current="bills" />
      {manager ? (
        <StateBlock kind="readOnly" text="You can view this. Accounts can change it." card={false} />
      ) : null}

      <nav aria-label="Quick views">
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
          {BILL_QUICK.filter((q) => !(manager && q.accountsOnly)).map((q) => (
            <li key={q.id} className="m-0">
              <Link
                href={`${BILLS_PATH}${billsQuery({ ...q.filter, ...keep })}`}
                aria-current={quick === q.id ? 'page' : undefined}
                className={cn(
                  'inline-flex min-h-9 items-center rounded-control border px-3 py-1 text-sm font-medium no-underline',
                  quick === q.id ? 'border-brand-strong bg-brand-strong text-white hover:bg-brand-deep hover:text-white' : 'border-line-strong bg-card text-ink hover:bg-wash hover:text-ink',
                  focusRing,
                )}
              >
                {quick === q.id ? <span className="sr-only">Current view: </span> : null}
                {q.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <form method="get" action={BILLS_PATH} role="search" aria-label="Find a bill" className="flex flex-col gap-3 sm:flex-row sm:items-end">
        {filter.show ? <input type="hidden" name="show" value={filter.show} /> : null}
        {filter.ready ? <input type="hidden" name="ready" value="1" /> : null}
        <Field htmlFor="bills-q" label="Find a bill" className="min-w-0 flex-1">
          <Input id="bills-q" name="q" type="search" defaultValue={filter.q ?? ''} maxLength={60} placeholder="Bill number, official number or Deal" autoComplete="off" spellCheck={false} />
        </Field>
        {branches.length > 1 ? (
          <Field htmlFor="bills-branch" label="Branch">
            <Select id="bills-branch" name="branch" defaultValue={filter.branchId ?? ''}>
              <option value="">Every branch</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="secondary">
            Find
          </Button>
          {filter.q || filter.branchId ? (
            <Link href={`${BILLS_PATH}${billsQuery({ ...(filter.show ? { show: filter.show } : {}), ...(filter.ready ? { ready: true as const } : {}) })}`} className={buttonVariants({ variant: 'ghost' })}>
              Clear search
            </Link>
          ) : null}
        </div>
      </form>

      {page === 'error' ? (
        <Notice tone="warning" role="status" title="The bills did not load">
          <p>Nothing was changed. Reload the page. If it keeps happening, tell the CRM team.</p>
        </Notice>
      ) : page.items.length === 0 ? (
        <Card>
          <EmptyState
            headingLevel={2}
            icon={filter.q ? FileSearch : filtered ? Inbox : FileText}
            title={filter.q ? 'No bill matches' : filtered ? 'Nothing needs you' : 'No bills yet'}
            description={
              filter.q
                ? `Nothing matches “${filter.q}”.`
                : filter.ready
                  ? 'No bill is ready to release. A bill is released once the trip work of its Deal is finished.'
                  : filtered
                    ? manager
                      ? 'No bill of your branches is in this view.'
                      : 'No bill waits for Accounts in this view.'
                    : 'The bill is made when Accounts approves the package.'
            }
            action={
              filtered ? (
                <Link href={filter.q ? `${BILLS_PATH}${billsQuery({ ...(filter.show ? { show: filter.show } : {}), ...(filter.ready ? { ready: true as const } : {}) })}` : BILLS_PATH} className={buttonVariants({ variant: 'secondary' })}>
                  {filter.q ? 'Clear search' : 'Show all bills'}
                </Link>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <>
          <div className="flex flex-col gap-3">
            {page.items.map((g) => (
              <DealGroup key={g.dealId} g={g} viewer={viewer} filter={filter} after={after} open={filtered || g.bills.some((b) => b.documentId === openDoc)} />
            ))}
          </div>
          {page.hasMore || after ? (
            <nav aria-label="More bills" className="flex flex-wrap gap-2">
              {after ? (
                <Link href={`${BILLS_PATH}${billsQuery(filter)}`} className={buttonVariants({ variant: 'ghost' })}>
                  Back to the newest
                </Link>
              ) : null}
              {page.hasMore && page.nextAfter ? (
                <Link href={`${BILLS_PATH}${billsQuery(filter, { after: page.nextAfter })}`} className={buttonVariants({ variant: 'secondary' })}>
                  Show older Deals
                </Link>
              ) : null}
            </nav>
          ) : null}
        </>
      )}
      {panel}
    </div>
  );
}

function DealGroup({ g, viewer, filter, after, open }: { g: BillDealGroup; viewer: BillsViewer; filter: BillsFilter; after: string | null; open: boolean }) {
  const accounts = viewer.kind === 'accounts';
  const bills = g.bills;
  const invoices = bills.filter((b) => b.kind === 'invoice' && b.status !== 'discarded');
  const meta = invoices.length ? `${invoices.length} bill${invoices.length === 1 ? '' : 's'} · ${rupees(sumPaise(invoices.map((b) => b.totalPaise)))}` : 'No bill yet';
  const dealHref = accounts ? `/app/accounts/deals/${g.dealId}` : `/app/deals/${g.dealId}`;
  const docHref = (b: BillRow, focus?: string) => `${BILLS_PATH}${billsQuery(filter, { after, doc: b.documentId })}${focus ? `&focus=${focus}` : ''}`;
  return (
    <Fold
      id={`deal-${g.dealId}`}
      open={open}
      summary={
        <span className="flex flex-col">
          <span className="font-semibold text-ink">{g.dealReference}</span>
          <span className="text-sm font-normal text-quiet">{g.branchName}</span>
        </span>
      }
      meta={meta}
      bodyClassName="flex flex-col gap-3 px-0 py-0"
    >
      <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1 px-4.5 pt-3 text-sm text-copy">
        <span>
          Billed {rupees(g.billedPaise)} · received {rupees(g.receivedPaise)} · balance {rupees(g.balancePaise)}
        </span>
        <Link href={dealHref} className="font-semibold text-brand-strong underline-offset-4 hover:underline">
          Open the Deal
        </Link>
      </p>
      {bills.length === 0 ? (
        <p className="m-0 px-4.5 pb-3 text-copy">
          No bill yet. <span className="text-quiet">The bill is made when Accounts approves the package.</span>
        </p>
      ) : (
        <Table label={`Bills of ${g.dealReference}`} stackOnMobile>
          <TableHeader>
            <TableRow>
              <TableHead>For</TableHead>
              <TableHead>Bill</TableHead>
              <TableHead>Dated</TableHead>
              <TableHead numeric>Amount</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Next step</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {bills.map((b) => {
              const w = billStatusWords(b, viewer.kind);
              const att = billAttention(b);
              const completed = billCompletedLine(b);
              return (
                <TableRow key={b.documentId}>
                  <TableCell label="For" className="min-w-44">
                    {b.forText ?? <NoValue words="Not set" />}
                  </TableCell>
                  <TableCell label="Bill" className="min-w-36">
                    <Link href={docHref(b)} scroll={false} className={cn('font-semibold text-brand-strong underline-offset-4 hover:underline', focusRing)} aria-label={`Open ${billName(b)}`}>
                      {billName(b)}
                    </Link>
                  </TableCell>
                  <TableCell label="Dated">{b.issueDate ? dayText(b.issueDate) : <NoValue words="Not released yet" />}</TableCell>
                  <TableCell label="Amount" numeric>
                    {b.kind === 'credit_note' ? `minus ${rupees(b.totalPaise)}` : rupees(b.totalPaise)}
                  </TableCell>
                  <TableCell label="Status" className="min-w-40">
                    <span className="inline-flex flex-col items-end gap-1 sm:items-start">
                      <StatusBadge tone={w.tone} wrap>
                        <span className="sr-only">Status: </span>
                        {w.word}
                      </StatusBadge>
                      {w.second ? <span className="text-sm text-quiet">{w.second}</span> : null}
                      {completed ? <span className="text-sm text-copy">{completed}</span> : null}
                    </span>
                  </TableCell>
                  <TableCell label="Next step" className="min-w-44">
                    {att && accounts && att.button ? (
                      <span className="inline-flex flex-col items-end gap-1.5 sm:items-start">
                        <span className="text-sm text-copy">{att.text}</span>
                        <Link href={docHref(b, att.focus)} scroll={false} className={buttonVariants({ variant: 'secondary', size: 'sm' })} aria-label={`${att.button}: ${billName(b)}`}>
                          {att.button}
                        </Link>
                      </span>
                    ) : (
                      <span className={cn('text-sm', att ? 'text-copy' : 'text-quiet')}>{nextStepText(b, viewer.kind)}</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {accounts && g.missing?.length ? (
        <div className="px-4.5 pb-3">
          <p className="m-0 text-sm font-semibold text-ink">No bill yet for</p>
          <ul className="m-0 mt-1 flex list-disc flex-col gap-1 pl-5 text-sm text-copy">
            {g.missing.map((m) => (
              <li key={m.billGroupId}>
                {m.forText}
                {m.totalPaise ? ` · ${rupees(m.totalPaise)}` : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Fold>
  );
}

export function BillsListLoading() {
  return (
    <div className="flex flex-col gap-5 font-sans" aria-busy="true">
      {/* The page's one heading while it loads (the loaded page's PageHeader replaces it). */}
      <h1 className="sr-only">Bills</h1>
      <span role="status" className="sr-only">
        Loading bills…
      </span>
      <Skeleton className="h-10 w-40" />
      <Skeleton className="h-9 w-80 max-w-full" />
      <Skeleton className="h-11 w-full" />
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-28 w-full" />
    </div>
  );
}

/** Purchase, Flight, Visa and anyone the read refuses: the page is not theirs (no bill number, no amount). */
export function BillsNoAccess() {
  return (
    <div className="flex flex-col gap-5 font-sans">
      <PageHeader title="Bills" />
      <Notice tone="restricted" title="Page not available">
        <p>Bills are for Accounts and the branch Manager.</p>
      </Notice>
    </div>
  );
}
