import { CircleCheck, CircleHelp, CircleMinus, Download, Hourglass, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { StatusBadge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Field } from '@/components/ui/field';
import { Fold } from '@/components/ui/fold';
import { Notice } from '@/components/ui/notice';
import { PageHeader } from '@/components/ui/page-header';
import { Select } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { StatCard } from '@/components/ui/stat-card';
import { StateBlock } from '@/components/ui/state-block';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { DialogAction, ReasonField } from '@/views/accounts-desk/acc2-kit';
import { dayText } from '@/views/accounts-desk/labels';
import { PilotExtraForm } from './bill-forms';
import { BILLS_PATH, billsQuery, PILOT_CSV_PATH, PILOT_EXTRA_REASON_WORDS, PILOT_PATH, pilotPaired, pilotTiles, resultWords, rupees } from './bill-labels';
import type { OfficialResult, PilotCheckView } from './bill-types';
import { BillsTabs } from './bills-list';
import { NoValue } from './no-value';

/*
 * Accounts › Bills › Pilot check (billing plan 3.4, prototype pilotPage;
 * fixes-accounts.md: short description, zero tiles hidden, the add form in
 * an "Add an official invoice" fold). One branch and one month: CRM bills
 * beside the official invoices, the paired share, a row per released bill
 * and the official invoices that have no CRM bill. Month and branch are a
 * GET form, so the address keeps them. The CSV is a plain download link
 * (route handler, same fence as the read). The branch Manager reads it.
 */

export interface PilotActions {
  addExtra: DecisionAction;
  withdrawExtra: DecisionAction;
}

const RESULT_ICON: Record<OfficialResult, LucideIcon> = {
  matched: CircleCheck,
  total_differs: TriangleAlert,
  not_paired: Hourglass,
  grouped_differently: Info,
  no_official: CircleMinus,
  total_not_typed: CircleHelp,
};

export function PilotCheckScreen({
  check,
  months,
  branches,
  actions,
}: {
  check: PilotCheckView | 'error';
  months: Array<{ value: string; label: string }>;
  /** Branches the viewer may pick (their own memberships). */
  branches: Array<{ id: string; name: string }>;
  /** null = read only (the branch Manager). */
  actions: PilotActions | null;
}) {
  const manager = check !== 'error' ? check.viewer === 'manager' : !actions;
  const csvHref = check === 'error' ? null : `${PILOT_CSV_PATH}?${new URLSearchParams({ branch: check.branchId, month: check.month }).toString()}`;
  return (
    <div className="flex flex-col gap-5 font-sans">
      <PageHeader
        eyebrow="Accounts"
        title="Pilot check"
        description={check === 'error' ? 'CRM bills beside the official invoices.' : `${check.branchName} branch · CRM bills beside the official invoices.`}
        actions={
          csvHref ? (
            <a href={csvHref} download className={buttonVariants({ variant: 'secondary' })}>
              <Download aria-hidden="true" className="size-4" />
              Download CSV
            </a>
          ) : null
        }
      />
      <BillsTabs current="pilot" />
      {manager ? <StateBlock kind="readOnly" text="You can view this. Accounts can change it." card={false} /> : null}

      <form method="get" action={PILOT_PATH} className="flex flex-col gap-3 sm:flex-row sm:items-end" aria-label="Choose the month">
        {branches.length > 1 ? (
          <Field htmlFor="pilot-branch" label="Branch">
            <Select id="pilot-branch" name="branch" defaultValue={check === 'error' ? '' : check.branchId}>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : check !== 'error' ? (
          <input type="hidden" name="branch" value={check.branchId} />
        ) : null}
        <Field htmlFor="pilot-month" label="Month">
          <Select id="pilot-month" name="month" defaultValue={check === 'error' ? months[0]?.value : check.month}>
            {months.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </Select>
        </Field>
        <div>
          <Button type="submit" variant="secondary">
            Show
          </Button>
        </div>
      </form>

      {check === 'error' ? (
        <Notice tone="warning" role="status" title="The Pilot check did not load">
          <p>Nothing was changed. Reload the page. If it keeps happening, tell the CRM team.</p>
        </Notice>
      ) : (
        <PilotBody check={check} actions={manager ? null : actions} />
      )}
    </div>
  );
}

function PilotBody({ check, actions }: { check: PilotCheckView; actions: PilotActions | null }) {
  const paired = pilotPaired(check);
  const tiles = pilotTiles(check.counts);
  const editable = !!actions && check.canEdit;
  return (
    <>
      {!check.isPilotBranch ? (
        <Notice tone="info" title="This branch is not in the billing pilot">
          <p>Bills are made only for pilot branches. Released bills of earlier months still show here.</p>
        </Notice>
      ) : null}
      <section aria-label="Results this month" className="grid grid-cols-2 gap-3 lg:grid-cols-3 lg:gap-4">
        <StatCard label="Paired or marked" value={paired.value} note={paired.note} icon={CircleCheck} />
        {tiles.map((t) => (
          <StatCard key={t.key} label={t.label} value={String(t.value)} icon={RESULT_ICON[t.key]} />
        ))}
      </section>

      {check.rows.length ? (
        <Table label="Released bills and their official invoices" stackOnMobile wrapperClassName="rounded-card border border-line bg-card">
          <TableHeader>
            <TableRow>
              <TableHead>CRM bill number</TableHead>
              <TableHead>For</TableHead>
              <TableHead numeric>CRM total</TableHead>
              <TableHead>Official number(s)</TableHead>
              <TableHead numeric>Official total</TableHead>
              <TableHead>Result</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {check.rows.map((r) => {
              const w = resultWords({ result: r.result, invoiceRefs: r.officialRefs.map((o) => o.invoiceRef), differencePaise: r.differencePaise, daysWaiting: r.daysWaiting, reason: r.reason });
              return (
                <TableRow key={r.documentId}>
                  <TableCell label="CRM bill number" className="min-w-36">
                    <Link href={`${BILLS_PATH}${billsQuery({ q: r.dealReference }, { doc: r.documentId })}`} className="font-semibold text-brand-strong underline-offset-4 hover:underline">
                      {r.number ?? 'Bill'}
                    </Link>
                  </TableCell>
                  <TableCell label="For" className="min-w-44">
                    <span className="block">{r.forText ?? <NoValue words="Not set" />}</span>
                    <span className="block text-sm text-quiet">{r.dealReference}</span>
                  </TableCell>
                  <TableCell label="CRM total" numeric>
                    {rupees(r.totalPaise)}
                  </TableCell>
                  <TableCell label="Official number(s)">
                    {r.officialRefs.length ? (
                      r.officialRefs.map((o) => (
                        <span key={o.refId} className="block">
                          {o.invoiceRef}
                          <span className="block text-sm text-quiet">{dayText(o.invoiceDate)}</span>
                        </span>
                      ))
                    ) : (
                      <span className="text-quiet">
                        <NoValue words="None linked" />
                      </span>
                    )}
                  </TableCell>
                  <TableCell label="Official total" numeric>
                    {r.officialTotalPaise ? rupees(r.officialTotalPaise) : <span className="text-quiet"><NoValue words="Not known" /></span>}
                  </TableCell>
                  <TableCell label="Result" className="min-w-40">
                    <span className="inline-flex flex-col items-end gap-1 sm:items-start">
                      <StatusBadge tone={w.tone} wrap>
                        {w.word}
                      </StatusBadge>
                      {w.second ? <span className="text-sm text-quiet">{w.second}</span> : null}
                    </span>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      ) : (
        <Card>
          <EmptyState headingLevel={2} icon={CircleMinus} title="No released bill this month" description="Released bills of the pilot branch appear here." />
        </Card>
      )}
      {check.truncated ? <p className="m-0 text-sm text-quiet">Only the first bills of this month are listed here. The CSV has every bill.</p> : null}

      <Card>
        <CardHeader>
          <CardTitle>Official invoices without a CRM bill</CardTitle>
        </CardHeader>
        <CardBody className="flex flex-col gap-3 px-0 py-0">
          {check.extras.length ? (
            <Table label="Official invoices without a CRM bill" stackOnMobile>
              <TableHeader>
                <TableRow>
                  <TableHead>Official number</TableHead>
                  <TableHead>Date</TableHead>
                  <TableHead numeric>Total</TableHead>
                  <TableHead>Reason</TableHead>
                  {editable ? <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {check.extras.map((x) => (
                  <TableRow key={x.id}>
                    <TableCell label="Official number">{x.invoiceRef}</TableCell>
                    <TableCell label="Date">{dayText(x.invoiceDate)}</TableCell>
                    <TableCell label="Total" numeric>
                      {rupees(x.totalPaise)}
                    </TableCell>
                    <TableCell label="Reason">
                      {PILOT_EXTRA_REASON_WORDS[x.reasonCode] ?? 'Other'}
                      {x.note ? <span className="block text-sm text-quiet">{x.note}</span> : null}
                    </TableCell>
                    {editable ? (
                      <TableCell label="Actions">
                        <DialogAction
                          buttonLabel="Remove"
                          ariaLabel={`Remove ${x.invoiceRef} from the list`}
                          title={`Remove ${x.invoiceRef} from the list?`}
                          description="It is kept in the history with your reason. The CSV no longer lists it."
                          primaryLabel="Remove"
                          pendingLabel="Removing…"
                          danger
                          action={actions!.withdrawExtra}
                          fields={{ id: x.id, expectedRowVersion: x.rowVersion }}
                          okTitle="Removed"
                        >
                          <ReasonField id={`pilot-remove-${x.id}`} />
                        </DialogAction>
                      </TableCell>
                    ) : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <p className="m-0 px-4.5 py-3 text-quiet">None this month.</p>
          )}
          {editable ? (
            <Fold flat summary="Add an official invoice">
              <PilotExtraForm action={actions!.addExtra} branchId={check.branchId} />
            </Fold>
          ) : null}
        </CardBody>
      </Card>
    </>
  );
}

export function PilotCheckLoading() {
  return (
    <div className="flex flex-col gap-5 font-sans" aria-busy="true">
      {/* The page's one heading while it loads (the loaded page's PageHeader replaces it). */}
      <h1 className="sr-only">Pilot check</h1>
      <span role="status" className="sr-only">
        Loading the Pilot check…
      </span>
      <Skeleton className="h-10 w-48" />
      <Skeleton className="h-11 w-72 max-w-full" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
      </div>
      <Skeleton className="h-40 w-full" />
    </div>
  );
}
