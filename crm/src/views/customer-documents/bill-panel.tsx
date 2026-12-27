import Link from 'next/link';
import { StatusBadge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/card';
import { Fold } from '@/components/ui/fold';
import { Notice } from '@/components/ui/notice';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { CommandButton, DialogAction, ReasonField } from '@/views/accounts-desk/acc2-kit';
import { dayText, whenText } from '@/views/accounts-desk/labels';
import { FlightSplitForm, OfficialInvoiceForm } from './bill-forms';
import {
  billAttention,
  billCompletedLine,
  billName,
  billStatusWords,
  changedCostLine,
  costFacts,
  discountLine,
  isReadyToRelease,
  officialTotalCompare,
  resultWords,
  rupees,
} from './bill-labels';
import type { BillPanelDetail, BillRow, FlightSplitsView, OfficialRefsView } from './bill-types';
import { holdReasonWords } from './labels';
import { NoValue } from './no-value';

/*
 * The bill panel (billing plan 3.2 "bill side panel", prototype panelBody,
 * officialBlock; fixes-accounts.md: one Next line, no "Made by" / "Released
 * by" rows, cost facts by state, "Total from" on a flight-only bill;
 * bl-brief item 8: no credit notes card while there is none). Issues batch
 * 6 (contract 10.6): "Includes a discount of ₹2,000" under the total (staff
 * screen only, never printed), the completed line, the "Split ticket cost"
 * card and the held reasons in the billing contract's wording. Rendered on
 * the server inside BillDrawer; the forms are client islands. Purchase,
 * Flight and Visa never reach it (the reads return null for them).
 */

export interface BillPanelActions {
  addOfficial: DecisionAction;
  markNoOfficial: DecisionAction;
  withdrawOfficial: DecisionAction;
  markCostChecked: DecisionAction;
  saveFlightSplit: DecisionAction;
}

const SECTION = 'scroll-mt-4 outline-none';

export function BillPanelBody({
  detail,
  viewer,
  official,
  splits,
  otherBills,
  actions,
  printHref,
  dealHref,
}: {
  detail: BillPanelDetail;
  viewer: 'accounts' | 'manager';
  /** The official invoice read (released bills; null = could not be read or not released). */
  official: OfficialRefsView | null | 'error';
  /** Flight splits of the Deal (flight bills only). */
  splits?: FlightSplitsView | null;
  otherBills: BillRow[];
  /** null = read only (the branch Manager). */
  actions: BillPanelActions | null;
  /** The staff print view of a released bill (no discount, no cost). */
  printHref: string | null;
  dealHref: string;
}) {
  const b = detail.bill;
  const accounts = viewer === 'accounts' && !!actions;
  const att = billAttention(b);
  const status = billStatusWords(b, viewer);
  const completed = billCompletedLine(b);
  const discount = discountLine(b.discountPaise);
  const facts = costFacts(b);
  const splitBatches = (splits?.batches ?? []).filter((x) => x.groups.some((g) => g.billGroupId === b.billGroupId || g.documentId === b.documentId));
  const held = b.status === 'draft' && (b.holdReasons?.length ?? 0) > 0;

  const nextText = att ? (att.focus === 'cost' ? changedCostLine(b, detail.recordedCostPaise) : att.text) : null;
  return (
    <>
      <section aria-label="Next step" className="flex flex-col gap-2">
        <p className="m-0 text-copy">
          <span className="font-semibold text-ink">Next:</span> {nextText ? `${accounts ? '' : 'Accounts: '}${nextText}` : 'nothing to do.'}
        </p>
        {att?.focus === 'cost' && accounts ? (
          <div id="bill-cost" tabIndex={-1} className={SECTION}>
            <CommandButton
              action={actions.markCostChecked}
              fields={{ documentId: b.documentId, expectedRowVersion: detail.rowVersion }}
              label="Mark cost as checked"
              pendingLabel="Saving…"
              variant="primary"
              blockedReason={detail.rowVersion === null ? 'The bill could not be read in full. Reload the page.' : null}
              okTitle="Checked"
            />
          </div>
        ) : null}
        {isReadyToRelease(b) && accounts ? (
          <p className="m-0 text-sm text-copy">
            Release it on the Deal’s Customer documents card: check its preview, then press “Release”.{' '}
            <Link href={`${dealHref}?tab=documents#customer-documents`} className="font-semibold text-brand-strong underline-offset-4 hover:underline">
              Open Customer documents
            </Link>
          </p>
        ) : null}
      </section>

      {held ? (
        <div id="bill-held" tabIndex={-1} className={SECTION}>
          <Notice tone="warning" title="Held: the CRM did not release this draft">
            <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
              {(b.holdReasons ?? []).map((code) => (
                <li key={code}>{holdReasonWords(code)}</li>
              ))}
            </ul>
          </Notice>
        </div>
      ) : isReadyToRelease(b) ? <div id="bill-held" tabIndex={-1} className={SECTION} /> : null}

      <Card>
        <CardHeader>
          <CardTitle level={3}>Bill</CardTitle>
        </CardHeader>
        <CardBody>
          <SummaryList>
            <SummaryRow label="Status">
              <span className="flex flex-col items-start gap-1">
                <StatusBadge tone={status.tone} wrap>
                  <span className="sr-only">Status: </span>
                  {status.word}
                </StatusBadge>
                {status.second ? <span className="text-sm text-quiet">{status.second}</span> : null}
                {completed ? <span className="text-sm text-copy">{completed}</span> : null}
              </span>
            </SummaryRow>
            <SummaryRow label="Deal">
              <Link href={dealHref} className="font-semibold text-brand-strong underline-offset-4 hover:underline">
                {detail.dealReference}
              </Link>
            </SummaryRow>
            <SummaryRow label="For">{b.forText ?? <NoValue words="Not set" />}</SummaryRow>
            {detail.billToName ? <SummaryRow label="Bill To">{detail.billToName}</SummaryRow> : null}
            <SummaryRow label="Dated">{b.issueDate ? dayText(b.issueDate) : 'Not released yet'}</SummaryRow>
            {facts.map((f, i) => (
              <SummaryRow key={f.label} label={f.label} numeric>
                <span className={f.quiet ? 'text-quiet italic' : undefined}>{f.value}</span>
                {i === 0 && discount ? <span className="block text-sm font-normal text-quiet">{discount}</span> : null}
              </SummaryRow>
            ))}
            {detail.totalFromFlightDesk ? <SummaryRow label="Total from">The Flight desk’s ticket total</SummaryRow> : null}
          </SummaryList>
        </CardBody>
      </Card>

      {detail.lines.length ? (
        <Card>
          <CardHeader>
            <CardTitle level={3}>Lines</CardTitle>
          </CardHeader>
          <CardBody>
            <ul className="m-0 flex list-none flex-col divide-y divide-line p-0">
              {detail.lines.map((l, i) => (
                <li key={i} className="m-0 flex flex-wrap items-start justify-between gap-2 py-2 first:pt-0 last:pb-0">
                  <span className="min-w-0">
                    <span className="block font-semibold text-ink">{l.label}</span>
                    {l.detail ? <span className="block text-sm text-quiet">{l.detail}</span> : null}
                  </span>
                  {l.amountPaise ? <span className="tabular-nums">{rupees(l.amountPaise)}</span> : null}
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      ) : null}

      {splitBatches.length ? (
        <div id="bill-split" tabIndex={-1} className={SECTION}>
          <Card>
            <CardHeader>
              <CardTitle level={3}>Split ticket cost</CardTitle>
            </CardHeader>
            <CardBody className="flex flex-col gap-4">
              <p className="m-0 text-copy">One ticket confirmation covers more than one flight bill. Accounts splits its cost between the bills.</p>
              {splitBatches.map((batch) => (
                <div key={batch.batchId} className="flex flex-col gap-3">
                  <p className="m-0 text-sm text-quiet">
                    Ticket confirmation {batch.batchNo} · {dayText(batch.confirmedAt)} · cost {rupees(batch.costPaise)}
                    {batch.split ? ` · split saved ${whenText(batch.split.savedAt)}` : ''}
                  </p>
                  {accounts && splits?.canEdit ? (
                    <FlightSplitForm action={actions.saveFlightSplit} dealId={detail.dealId} batch={batch} />
                  ) : batch.split ? (
                    <SummaryList>
                      {batch.split.lines.map((l) => {
                        const g = batch.groups.find((x) => x.billGroupId === l.billGroupId);
                        return (
                          <SummaryRow key={l.billGroupId} label={g ? `Flight bill ${g.groupNo} · ${g.forText}` : 'Flight bill'} numeric>
                            {rupees(l.costPaise)}
                          </SummaryRow>
                        );
                      })}
                    </SummaryList>
                  ) : (
                    <p className="m-0 text-sm text-quiet">Not split yet. Accounts splits it.</p>
                  )}
                </div>
              ))}
            </CardBody>
          </Card>
        </div>
      ) : null}

      {b.kind === 'invoice' && b.status === 'released' ? <OfficialCard b={b} detail={detail} official={official} accounts={accounts} actions={actions} /> : null}

      <Card>
        <CardHeader>
          <CardTitle level={3}>Other bills of this Deal</CardTitle>
        </CardHeader>
        <CardBody>
          {otherBills.length ? (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {otherBills.map((o) => {
                const w = billStatusWords(o, viewer);
                return (
                  <li key={o.documentId} className="m-0 flex flex-wrap items-start justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block font-semibold text-ink">{billName(o)}</span>
                      <span className="block text-sm text-quiet">{o.forText ?? <NoValue words="Not set" />}</span>
                    </span>
                    <span className="flex flex-col items-end gap-1">
                      <span className="tabular-nums">{rupees(o.totalPaise)}</span>
                      <StatusBadge tone={w.tone}>{w.word}</StatusBadge>
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="m-0 text-quiet">This is the only bill of this Deal.</p>
          )}
        </CardBody>
      </Card>

      {official && official !== 'error' && official.history.length ? (
        <Fold summary="History" meta={`${official.history.length}`}>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {official.history.map((h) => (
              <li key={h.refId} className="m-0 text-sm">
                <span className="block text-ink">
                  {h.kind === 'no_official' ? 'Marked as no official invoice' : `Official invoice ${h.invoiceRef ?? ''} linked`}
                  {h.reason ? `: ${h.reason}` : ''}
                </span>
                <span className="block text-quiet">
                  {h.createdByName ?? 'Accounts'}, {whenText(h.createdAt)}
                  {h.withdrawnAt ? ` · withdrawn by ${h.withdrawnByName ?? 'Accounts'}, ${whenText(h.withdrawnAt)}${h.withdrawReason ? `: ${h.withdrawReason}` : ''}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </Fold>
      ) : null}

      {printHref ? (
        <p className="m-0">
          <Link href={printHref} className={buttonVariants({ variant: 'secondary', size: 'sm' })}>
            Print view
          </Link>
        </p>
      ) : null}
    </>
  );
}

function OfficialCard({ b, detail, official, accounts, actions }: { b: BillRow; detail: BillPanelDetail; official: OfficialRefsView | null | 'error'; accounts: boolean; actions: BillPanelActions | null }) {
  const state = official && official !== 'error' ? official.state : null;
  const canEdit = accounts && !!actions && !!official && official !== 'error' && official.canEdit;
  const links = state?.links ?? [];
  const none = state?.noOfficial ?? null;
  return (
    <Card>
      <CardHeader>
        <CardTitle level={3} id="bill-official-heading">
          Official invoice
        </CardTitle>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {official === 'error' ? (
          <Notice tone="warning" role="status" title="The official invoice could not be loaded">
            <p>Nothing was changed. Reload the page.</p>
          </Notice>
        ) : null}
        {state?.result ? (
          <p className="m-0 text-sm text-quiet">
            {(() => {
              const w = resultWords({ result: state.result, invoiceRefs: links.map((l) => l.invoiceRef), differencePaise: state.differencePaise, daysWaiting: state.daysWaiting, reason: state.reason });
              return `${w.word}${w.second ? ` · ${w.second}` : ''}`;
            })()}
          </p>
        ) : null}
        {links.length ? (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {links.map((l) => {
              const cmp = l.officialTotalPaise === null ? null : officialTotalCompare(rupeesText(l.officialTotalPaise), b.totalPaise);
              const totalWords = cmp === null ? 'total not typed' : cmp.state === 'matches' ? 'total matches' : cmp.state === 'differs' ? `differs by ${rupees(cmp.differencePaise)}` : 'total not typed';
              return (
                <li key={l.refId} className="m-0 flex flex-col gap-1">
                  <span className="font-semibold text-ink">
                    Official invoice {l.invoiceRef} · {dayText(l.invoiceDate)} · {totalWords}
                  </span>
                  {l.differenceReason ? <span className="text-sm text-copy">Reason: {l.differenceReason}</span> : null}
                  <span className="text-sm text-quiet">
                    Linked by {l.createdByName ?? 'Accounts'}, {whenText(l.createdAt)}
                  </span>
                  {canEdit ? (
                    <DialogAction
                      buttonLabel="Withdraw link"
                      ariaLabel={`Withdraw the link to ${l.invoiceRef}`}
                      title={`Withdraw the link to ${l.invoiceRef}?`}
                      description="The link is kept in the history with your reason; it is never erased. The Pilot check counts this bill as not paired again."
                      primaryLabel="Withdraw link"
                      pendingLabel="Withdrawing…"
                      danger
                      action={actions!.withdrawOfficial}
                      fields={{ refId: l.refId, expectedRowVersion: l.rowVersion, dealId: detail.dealId }}
                      okTitle="Withdrawn"
                    >
                      <ReasonField id={`bill-withdraw-${l.refId}`} />
                    </DialogAction>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : none ? (
          <div className="flex flex-col gap-1">
            <span className="font-semibold text-ink">No official invoice for this bill</span>
            <span className="text-sm text-copy">Reason: {none.reason}</span>
            <span className="text-sm text-quiet">
              Marked by {none.createdByName ?? 'Accounts'}, {whenText(none.createdAt)}
            </span>
            {canEdit ? (
              <DialogAction
                buttonLabel="Withdraw"
                ariaLabel="Withdraw “no official invoice”"
                title="Withdraw “no official invoice”?"
                description="The mark is kept in the history with your reason. The Pilot check counts this bill as not paired again."
                primaryLabel="Withdraw"
                pendingLabel="Withdrawing…"
                danger
                action={actions!.withdrawOfficial}
                fields={{ refId: none.refId, expectedRowVersion: none.rowVersion, dealId: detail.dealId }}
                okTitle="Withdrawn"
              >
                <ReasonField id="bill-withdraw-none" />
              </DialogAction>
            ) : null}
          </div>
        ) : official !== 'error' ? (
          <p className="m-0 text-quiet">No official invoice linked yet.</p>
        ) : null}

        {canEdit && !none ? (
          <div className="flex flex-col gap-3 border-t border-line pt-3">
            <OfficialInvoiceForm action={actions!.addOfficial} documentId={b.documentId} dealId={detail.dealId} crmTotalPaise={b.totalPaise} />
            {!links.length ? (
              <DialogAction
                buttonLabel="No official invoice for this bill"
                buttonVariant="ghost"
                title="No official invoice for this bill?"
                description={`${b.number ?? 'This bill'} is marked as having no official invoice. The Pilot check lists it with your reason. Accounts and the branch Manager see it.`}
                primaryLabel="Mark as no official invoice"
                pendingLabel="Saving…"
                action={actions!.markNoOfficial}
                fields={{ documentId: b.documentId, dealId: detail.dealId }}
                okTitle="Saved"
              >
                <ReasonField id="bill-none-reason" />
              </DialogAction>
            ) : null}
          </div>
        ) : null}
        {!accounts ? <p className="m-0 text-sm text-quiet">Accounts types the official number.</p> : null}
        {accounts && official === null ? <p className="m-0 text-sm text-quiet">The official invoice could not be read for this bill.</p> : null}
      </CardBody>
    </Card>
  );
}

/** Whole paise to the rupee text the compare helper reads ("1234.5" style). */
function rupeesText(paise: string): string {
  if (!/^\d+$/.test(paise)) return paise;
  const p = BigInt(paise);
  return `${p / 100n}.${(p % 100n).toString().padStart(2, '0')}`;
}
