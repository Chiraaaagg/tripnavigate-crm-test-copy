import Link from 'next/link';
import { StatusBadge } from '@/components/ui/badge';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import { dayText } from '@/views/accounts-desk/labels';
import { billCompletedLine, billName, BILLS_PATH, billsQuery, billStatusWords, completedLine, discountLine, INSTALMENT_STATE_WORD, nextStepText, rupees } from './bill-labels';
import type { DealBillSummary } from './bill-types';
import { NoValue } from './no-value';

/*
 * Deal bills card (billing plan 3.2 "Deal bill summary", prototype
 * dealBillsPage + dealSummaryCard; bl-brief item 8: "Money received on this
 * Deal", the payment plan line, no Dues links). Issues batch 6 (contract
 * 10.6): each bill carries "Deal completed on 21 Dec" or "Waiting for the
 * trip work to finish", and its discount line (staff screen only). For the
 * Accounts Deal page (lead mounts it); the Sales owner and the branch
 * Manager read the same card. public.deal_bill_summary returns null for
 * Purchase, Flight and Visa, so the card is never drawn for them.
 */

export function DealBillsCard({ summary, headingLevel = 2 }: { summary: DealBillSummary | 'error'; headingLevel?: 2 | 3 }) {
  if (summary === 'error') {
    return (
      <Notice tone="warning" role="status" title="The bills of this Deal did not load">
        <p>Nothing was changed. Reload the page.</p>
      </Notice>
    );
  }
  const s = summary;
  const viewer = s.viewer;
  const staff = viewer === 'accounts' || viewer === 'manager';
  const dealLine = completedLine(s.dealCompleted, s.dealCompletedAt);
  const Sub = headingLevel === 2 ? 'h3' : 'h4';
  return (
    <Card>
      <CardHeader>
        <CardTitle level={headingLevel}>Bills</CardTitle>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        {viewer === 'sales' ? <p className="m-0 text-sm text-quiet">You see released bills only. Accounts makes and changes bills.</p> : null}
        {viewer === 'manager' ? <p className="m-0 text-sm text-quiet">You can view this. Accounts can change it.</p> : null}
        {dealLine ? <p className="m-0 text-sm text-copy">{dealLine}</p> : null}
        {s.bills.length ? (
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0" aria-label={`Bills of ${s.dealReference}`}>
            {s.bills.map((b) => {
              const w = billStatusWords(b, viewer);
              const line = billCompletedLine(b);
              const discount = staff ? discountLine(b.discountPaise) : null;
              return (
                <li key={b.documentId} className="m-0 flex flex-wrap items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
                  <span className="flex min-w-0 flex-col gap-0.5">
                    {staff ? (
                      <Link href={`${BILLS_PATH}${billsQuery({ q: s.dealReference }, { doc: b.documentId })}`} className="font-semibold text-brand-strong underline-offset-4 hover:underline">
                        {billName(b)}
                      </Link>
                    ) : (
                      <span className="font-semibold text-ink">{billName(b)}</span>
                    )}
                    <span className="text-sm text-quiet">
                      {b.forText ?? <NoValue words="Not set" />}
                      {b.issueDate ? ` · ${dayText(b.issueDate)}` : ''}
                    </span>
                    {line ? <span className="text-sm text-copy">{line}</span> : null}
                    {staff ? <span className="text-sm text-copy">{nextStepText(b, viewer)}</span> : null}
                  </span>
                  <span className="flex flex-col items-end gap-1">
                    <span className="font-medium text-ink tabular-nums">{b.kind === 'credit_note' ? `minus ${rupees(b.totalPaise)}` : rupees(b.totalPaise)}</span>
                    {discount ? <span className="text-sm text-quiet">{discount}</span> : null}
                    <StatusBadge tone={w.tone} wrap>
                      <span className="sr-only">Status: </span>
                      {w.word}
                    </StatusBadge>
                    {w.second ? <span className="text-sm text-quiet">{w.second}</span> : null}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="m-0 text-copy">
            No bill yet. <span className="text-quiet">The bill is made when Accounts approves the package.</span>
          </p>
        )}
        {viewer === 'accounts' && s.missing?.length ? (
          <div>
            <p className="m-0 text-sm font-semibold text-ink">No bill yet for</p>
            <ul className="m-0 mt-1 flex list-disc flex-col gap-1 pl-5 text-sm text-copy">
              {s.missing.map((m) => (
                <li key={m.billGroupId}>
                  {m.forText}
                  {m.totalPaise ? ` · ${rupees(m.totalPaise)}` : ''}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <SummaryList>
          <SummaryRow label="Billed total" numeric>
            {rupees(s.billedPaise)}
          </SummaryRow>
          <SummaryRow label="Money received on this Deal" numeric>
            {rupees(s.receivedPaise)}
          </SummaryRow>
          <SummaryRow label="Balance" numeric total>
            {rupees(s.balancePaise)}
          </SummaryRow>
        </SummaryList>
        <div>
          <Sub className="m-0 text-base font-semibold text-ink">Payment plan</Sub>
          {s.plan.instalments.length ? (
            <ul className="m-0 mt-2 flex list-none flex-col gap-1.5 p-0">
              {s.plan.instalments.map((i) => (
                <li key={i.seq} className="m-0 flex flex-wrap justify-between gap-2 text-sm">
                  <span className="text-copy">
                    {i.label} · due {dayText(i.dueDate)}
                  </span>
                  <span className="text-ink tabular-nums">
                    {rupees(i.amountPaise)} · {INSTALMENT_STATE_WORD[i.state]}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 mt-1 text-sm text-quiet">No payment plan.</p>
          )}
        </div>
      </CardBody>
    </Card>
  );
}
