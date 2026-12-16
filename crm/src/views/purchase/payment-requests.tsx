'use client';

import { Ban, CircleCheck, CircleDot, Clock, Landmark, Undo2, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { StatusBadge, type StatusTone } from '@/components/ui/badge';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { Notice } from '@/components/ui/notice';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import { dayText } from '@/lib/format';
import { formatPaise } from '@/modules/deals/dto';
import {
  PA_CANNOT_ASK_TEXT,
  PA_STATUS_TEXT,
  PA_TASK_CARD_ID,
  PA_TASK_TEXT,
  paDrawerDescription,
  paRequestLine,
  paSupplierBankHref,
  type PaTaskRequest,
  type PaTaskRequests,
} from '@/modules/payment-approval/contracts';
import { type DecisionAction, UnavailableAction } from '../accounts/supplier-forms';
import { AskPaymentDrawer, CancelRequestButton, type PaymentRequestActions } from './payment-request-form';

/*
 * Payment approval (contract batch 3, section 8.1; owner, 16 December 2026):
 * the "Payment requests" card on a Purchase task's Work tab, mounted by the
 * route directly above "Payments made" when the read says `show`. The task
 * holder asks for each payment; the branch Manager approves or returns it;
 * Accounts pays the supplier from the bank and records it. The card shows the
 * agreed cost, what is asked or paid so far and what is left, and one row per
 * request with its state in words and an icon (never by colour alone). It
 * never shows a selling price, margin, customer payment or bank value. The
 * database decides who may ask, cancel or send again; the screen follows the
 * read's canAsk, canCancel and canResubmit.
 */

const linkClass = cn('rounded-chip font-medium text-brand-strong underline underline-offset-4 hover:text-brand-deep', focusRing);

/** The badge, icon and one line of a request row (pure; unit-tested). */
export function paRequestState(r: PaTaskRequest): { tone: StatusTone; icon: LucideIcon; badge: string; line: string | null } {
  const S = PA_STATUS_TEXT;
  const who = (name: string | null) => name ?? 'a colleague';
  switch (r.status) {
    case 'pending':
      return { tone: 'warning', icon: Clock, badge: S.pending.badge, line: S.pending.line(who(r.requestedByName), dayText(r.requestedAt)) };
    case 'approved':
      return r.bankToCheck
        ? { tone: 'warning', icon: Landmark, badge: S.approvedBankToCheck.badge, line: S.approvedBankToCheck.line }
        : {
            tone: 'info',
            icon: CircleDot,
            badge: S.approved.badge,
            line: r.decidedAt ? S.approved.line(who(r.decidedByName), dayText(r.decidedAt)) : null,
          };
    case 'paid':
      return { tone: 'success', icon: CircleCheck, badge: r.paidOn ? S.paid.badge(dayText(r.paidOn)) : 'Paid', line: S.paid.line };
    case 'returned':
      return { tone: 'danger', icon: Undo2, badge: S.returned.badge, line: r.returnReason ? S.returned.line(r.returnReason) : null };
    case 'cancelled':
    default:
      return {
        tone: 'neutral',
        icon: Ban,
        badge: S.cancelled.badge,
        line: r.cancelledAt ? S.cancelled.line(who(r.cancelledByName ?? null), dayText(r.cancelledAt)) : null,
      };
  }
}

/** Why "Ask for payment" is not open now (null: open, or not this person's task). Pure; unit-tested. */
export function paAskBlockedText(data: PaTaskRequests): string | null {
  if (!data.approvalOn) return PA_TASK_TEXT.switchedOff;
  if (data.canAsk) return null;
  return data.cannotAskReason ? PA_CANNOT_ASK_TEXT[data.cannotAskReason] : null;
}

const money = (paise: string | null) => (paise === null ? PA_TASK_TEXT.notKnown : formatPaise(paise));

export function PaymentRequestsCard({
  id = PA_TASK_CARD_ID,
  taskId,
  data,
  serviceTitle,
  dealReference,
  actions,
  headingLevel = 2,
  preview,
}: {
  /** Anchor for the Home row and the notices ("payment-requests"). */
  id?: string;
  taskId: string;
  /** loadTaskPaymentRequests; 'error' when the read failed. */
  data: PaTaskRequests | 'error';
  serviceTitle: string;
  dealReference: string;
  actions: PaymentRequestActions;
  headingLevel?: 2 | 3;
  /** Preview gallery only: open the ask drawer, or one request's cancel dialog, on load. */
  preview?: { ask?: boolean; cancel?: string };
}) {
  const T = PA_TASK_TEXT;
  const headingId = `${id}-title`;
  const context = paDrawerDescription(serviceTitle, dealReference);
  // Review fix: the refresh after asking, sending again or cancelling can remove the button that was used (and
  // the line it showed) in the same commit as the result. The card reads each result from the action itself and
  // keeps the confirmation in its own live region.
  const [done, setDone] = useState<string | null>(null);
  const keep = (action: DecisionAction): DecisionAction => async (prev, formData) => {
    const result = await action(prev, formData);
    if (result.ok) setDone(result.message);
    return result;
  };
  const kept: PaymentRequestActions = { ...actions, ask: keep(actions.ask), resubmit: keep(actions.resubmit), cancel: keep(actions.cancel) };

  if (data === 'error') {
    return (
      <Card id={id} aria-labelledby={headingId} role="region">
        <CardHeader>
          <CardTitle id={headingId} level={headingLevel}>
            {T.title}
          </CardTitle>
        </CardHeader>
        <CardBody>
          <Notice tone="warning" role="status">
            <p>Payment requests could not be loaded. Nothing was changed. Reload the page.</p>
          </Notice>
        </CardBody>
      </Card>
    );
  }

  const blocked = paAskBlockedText(data);
  const canOpenDrawer = data.approvalOn && data.canAsk && data.costVersionNo !== null;

  return (
    <Card id={id} aria-labelledby={headingId} role="region" className="scroll-mt-18">
      <CardHeader>
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle id={headingId} level={headingLevel}>
            {T.title}
          </CardTitle>
          <CardDescription>{T.description}</CardDescription>
        </div>
      </CardHeader>
      <CardBody className="flex flex-col gap-4">
        <p role="status" className={done ? 'm-0 text-sm text-copy' : 'sr-only'} data-slot="requests-done">
          {done}
        </p>
        <SummaryList aria-label="Payment request figures">
          <SummaryRow label={T.agreed} numeric>
            {money(data.agreedPaise)}
          </SummaryRow>
          <SummaryRow label={T.committed} numeric>
            {formatPaise(data.committedPaise)}
          </SummaryRow>
          <SummaryRow label={T.left} numeric>
            {money(data.leftToAskPaise)}
          </SummaryRow>
        </SummaryList>

        {canOpenDrawer ? (
          <div>
            <AskPaymentDrawer
              taskId={taskId}
              costVersionNo={data.costVersionNo!}
              supplierName={data.supplierName}
              context={context}
              leftToAskPaise={data.leftToAskPaise}
              confirmed={data.confirmed}
              action={kept.ask}
              upload={actions.upload}
              initialOpen={preview?.ask}
            />
          </div>
        ) : blocked ? (
          <UnavailableAction label={T.ask} reason={blocked} />
        ) : null}

        {data.requests.length === 0 ? (
          <p className="m-0 text-sm text-quiet">{T.empty}</p>
        ) : (
          <ul className="m-0 flex list-none flex-col divide-y divide-line p-0" aria-label={T.title}>
            {data.requests.map((r) => (
              <RequestRow key={r.id} r={r} taskId={taskId} data={data} context={context} actions={kept} cancelOpen={preview?.cancel === r.id} />
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

function RequestRow({
  r,
  taskId,
  data,
  context,
  actions,
  cancelOpen,
}: {
  r: PaTaskRequest;
  taskId: string;
  data: PaTaskRequests;
  context: string;
  actions: PaymentRequestActions;
  cancelOpen: boolean;
}) {
  const S = PA_STATUS_TEXT;
  const state = paRequestState(r);
  const Icon = state.icon;
  const line = paRequestLine(r.refNo, r.part, formatPaise(r.amountPaise), r.dueDate ? dayText(r.dueDate) : null);
  const showResubmit = r.status === 'returned' && !r.resubmittedAs && r.canResubmit && data.approvalOn && data.costVersionNo !== null;
  return (
    <li className="m-0 flex flex-col gap-2 py-3 first:pt-0 last:pb-0" data-request={r.refNo} data-status={r.status}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="m-0 min-w-0 font-semibold wrap-anywhere text-ink tabular-nums">{line}</p>
        <StatusBadge tone={state.tone} icon={Icon} wrap>
          {state.badge}
        </StatusBadge>
      </div>
      {state.line ? <p className="m-0 text-sm whitespace-pre-wrap text-copy">{state.line}</p> : null}
      {r.status === 'approved' && r.bankToCheck && data.supplierId ? (
        <p className="m-0 text-sm">
          <Link href={paSupplierBankHref(data.supplierId)} className={linkClass}>
            {PA_TASK_TEXT.openSupplier}
          </Link>
        </p>
      ) : null}
      {r.status === 'returned' && r.resubmittedAs ? <p className="m-0 text-sm text-quiet">{S.returned.sentAgain(r.resubmittedAs)}</p> : null}
      {r.note ? <p className="m-0 text-sm whitespace-pre-wrap text-quiet">Note: {r.note}</p> : null}
      {(r.status === 'pending' && r.canCancel) || showResubmit ? (
        <div className="flex flex-wrap gap-2">
          {r.status === 'pending' && r.canCancel ? (
            <CancelRequestButton paymentId={r.id} rowVersion={r.rowVersion} taskId={taskId} refNo={r.refNo} action={actions.cancel} initialOpen={cancelOpen} />
          ) : null}
          {showResubmit ? (
            <AskPaymentDrawer
              taskId={taskId}
              paymentId={r.id}
              costVersionNo={data.costVersionNo!}
              supplierName={data.supplierName}
              context={`${r.refNo} · ${context}`}
              leftToAskPaise={data.leftToAskPaise}
              confirmed={data.confirmed}
              initial={{ part: r.part, amountPaise: r.amountPaise, dueDate: r.dueDate, note: r.note }}
              action={actions.resubmit}
              upload={actions.upload}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
