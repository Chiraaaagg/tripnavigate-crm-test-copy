'use client';

import { CircleAlert, CircleCheck } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { CountBadge, StatusBadge } from '@/components/ui/badge';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { Notice } from '@/components/ui/notice';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { dayText } from '@/lib/format';
import { APPROVAL_GROUP_TEXT, waitingOnText } from '@/modules/approvals/contracts';
import { formatPaise } from '@/modules/deals/dto';
import {
  PA_FIELD,
  PA_MANAGER_TEXT,
  PA_PART_LABEL,
  paBillHref,
  paTaskHref,
  type ManagerSupplierPaymentRow,
} from '@/modules/payment-approval/contracts';
import type { DecisionAction } from '../accounts/supplier-forms';
import { FileLink } from '../accounts/supplier-kit';
import { RowDecision } from '../department/row-decision';

/*
 * Payment approval (contract batch 3, section 8.2; owner, 16 December 2026):
 * the "Supplier payments" group on Manager · Approvals, second after costs
 * above budget. One row per payment request waiting in the Manager's branch
 * (manager_approvals_kept().supplierPayments, oldest first): what is asked,
 * the agreed cost, what is already paid and, as information only, whether the
 * customer's money covers it (words and an icon, never a figure). Approve and
 * Return (with a reason for Purchase) sit on the row. A Manager never decides
 * their own request (the owner: a Branch Manager may approve on Deals they
 * sell, never their own request); the read's canDecide says so and the
 * database refuses it anyway. Approving sends the request to Accounts, who pay
 * the supplier and record it. The CRM never sends money.
 */

const linkClass = cn('rounded-chip font-semibold text-brand-strong underline-offset-4 hover:text-brand-deep hover:underline', focusRing);
const countText = (n: number) => n.toLocaleString('en-IN');

/** "Covers this" / "Does not cover this yet", with an icon (pure; unit-tested). */
export function CustomerMoneyCell({ covers }: { covers: boolean }) {
  return covers ? (
    <StatusBadge tone="success" icon={CircleCheck} wrap>
      {PA_MANAGER_TEXT.covers}
    </StatusBadge>
  ) : (
    <StatusBadge tone="warning" icon={CircleAlert} wrap>
      {PA_MANAGER_TEXT.notCovers}
    </StatusBadge>
  );
}

/** The decision fields one row posts (pure; unit-tested). */
export function supplierPaymentDecisionFields(r: ManagerSupplierPaymentRow): Record<string, string | number> {
  return { [PA_FIELD.paymentId]: r.id, [PA_FIELD.rowVersion]: r.rowVersion };
}

export function ManagerSupplierPaymentsGroup({
  rows,
  count,
  action,
  top,
}: {
  rows: ManagerSupplierPaymentRow[];
  /** Waiting count from manager_approvals_kept (own requests left out). */
  count: number;
  /** decideSupplierPaymentAction. */
  action: DecisionAction;
  /** The group's notice or "Showing N of M" line (from the Approvals page). */
  top?: ReactNode;
}) {
  const text = APPROVAL_GROUP_TEXT.supplier_payments;
  const M = PA_MANAGER_TEXT;
  // Review fix: the page refresh after a decision removes the decided row (and its own "Done" line) in the
  // same commit as the result, so the group reads the result from the action itself, keeps the message in
  // its own live region and moves focus to the group heading. A new object per decision, so a second
  // identical message still moves focus.
  const [done, setDone] = useState<{ message: string } | null>(null);
  const decide = useCallback<DecisionAction>(
    async (prev, formData) => {
      const result = await action(prev, formData);
      if (result.ok) setDone({ message: result.message });
      return result;
    },
    [action],
  );
  useEffect(() => {
    if (done) document.getElementById(text.headingId)?.focus();
  }, [done, text.headingId]);
  const [cRequest, cDeal, cSupplier, cPart, cAmount, cAgreed, cPaid, cCustomer, cAsked, cDecision] = M.columns;
  return (
    <section aria-labelledby={text.headingId} data-group="supplier_payments">
      <Card>
        <CardHeader>
          <CardTitle level={3} id={text.headingId} tabIndex={-1} className="flex scroll-mt-18 items-center gap-2 outline-none">
            {M.heading} <CountBadge aria-label={`${count} waiting`}>{countText(count)}</CountBadge>
          </CardTitle>
        </CardHeader>
        {top ? <div className="flex flex-col gap-3 px-4.5 pt-4">{top}</div> : null}
        {/* One live region that stays in the group, so the done message is announced and kept. */}
        <div role="status" className={done ? 'px-4.5 pt-4' : 'sr-only'} data-slot="supplier-payments-done">
          {done ? (
            <Notice tone="success" role="none">
              <p>
                <strong>Done: </strong>
                {done.message}
              </p>
            </Notice>
          ) : null}
        </div>
        {rows.length > 0 ? (
          <Table label={M.heading} stackOnMobile wrapperClassName="rounded-b-card">
            <TableHeader>
              <TableRow>
                <TableHead>{cRequest}</TableHead>
                <TableHead>{cDeal}</TableHead>
                <TableHead>{cSupplier}</TableHead>
                <TableHead>{cPart}</TableHead>
                <TableHead numeric>{cAmount}</TableHead>
                <TableHead numeric>{cAgreed}</TableHead>
                <TableHead numeric>{cPaid}</TableHead>
                <TableHead>{cCustomer}</TableHead>
                <TableHead>{cAsked}</TableHead>
                <TableHead>{cDecision}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.id} data-row={`sp-${r.id}`}>
                  <TableCell label={cRequest}>
                    <Link href={paTaskHref(r.taskId)} className={cn(linkClass, 'whitespace-nowrap')}>
                      {r.refNo}
                    </Link>
                    {r.dueDate ? <span className="block text-sm text-quiet">Pay by {dayText(r.dueDate)}</span> : null}
                    {r.billEvidenceId ? (
                      <span className="mt-1 block text-sm">
                        <FileLink href={paBillHref(r.billEvidenceId)}>{M.bill}</FileLink>
                      </span>
                    ) : null}
                    {r.note ? <span className="mt-1 block max-w-[24rem] text-sm whitespace-pre-wrap wrap-break-word text-copy">Remarks: {r.note}</span> : null}
                    {/* QU5 (contract 5.2): who the request waits on, as on the other To approve groups. */}
                    <span className="block text-sm text-quiet" data-slot="waiting-on">
                      {waitingOnText(r.canDecide)}
                    </span>
                  </TableCell>
                  <TableCell label={cDeal}>
                    <Link href={`/app/deals/${r.dealId}`} className={cn(linkClass, 'whitespace-nowrap')}>
                      {r.dealReference}
                    </Link>
                  </TableCell>
                  <TableCell label={cSupplier}>
                    <span className="block font-semibold wrap-anywhere text-ink">{r.supplierName}</span>
                    <span className="block text-sm wrap-anywhere text-copy">{r.serviceTitle}</span>
                  </TableCell>
                  <TableCell label={cPart}>{PA_PART_LABEL[r.part]}</TableCell>
                  <TableCell label={cAmount} numeric>
                    <span className="whitespace-nowrap font-semibold text-ink">{formatPaise(r.amountPaise)}</span>
                  </TableCell>
                  <TableCell label={cAgreed} numeric>
                    <span className="whitespace-nowrap">{r.agreedCostPaise === null ? 'Not known yet' : formatPaise(r.agreedCostPaise)}</span>
                  </TableCell>
                  <TableCell label={cPaid} numeric>
                    <span className="whitespace-nowrap">{formatPaise(r.alreadyPaidPaise)}</span>
                  </TableCell>
                  <TableCell label={cCustomer}>
                    <CustomerMoneyCell covers={r.customerMoneyCovers} />
                  </TableCell>
                  <TableCell label={cAsked}>
                    <span className="block wrap-anywhere text-ink">{r.requestedByName ?? 'A colleague'}</span>
                    <span className="block text-sm text-quiet">{dayText(r.requestedAt)}</span>
                  </TableCell>
                  <TableCell label={cDecision}>
                    <RowDecision
                      recordName={r.refNo}
                      action={decide}
                      fields={supplierPaymentDecisionFields(r)}
                      approveLabel={M.approve}
                      decisionField={PA_FIELD.decision}
                      requestIdField={PA_FIELD.requestId}
                      reasonField={PA_FIELD.reason}
                      ret={{
                        // Contract 8.2 (lead integration): "Return", "Reason for Purchase", "Return request".
                        label: M.ret,
                        reasonLabel: M.returnReason,
                        title: M.returnTitle,
                        effect: `${r.refNo} goes back to ${r.requestedByName ?? 'Purchase'} with your reason. Nothing is paid.`,
                        confirmLabel: M.returnConfirm,
                      }}
                      disabledReason={
                        r.canDecide ? undefined : r.cannotDecideReason ? M.cannotDecide[r.cannotDecideReason] : M.cannotDecideOther
                      }
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : null}
      </Card>
    </section>
  );
}
