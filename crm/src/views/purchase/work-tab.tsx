import { Ban, Check, ChevronRight, CircleCheck, CircleDot, FileCheck2, Hourglass, Lock, Mail, MinusCircle, TriangleAlert } from 'lucide-react';
import type React from 'react';
import { StatusBadge } from '@/components/ui/badge';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { JumpLinks } from '@/components/ui/jump-links';
import { Tabs } from '@/components/ui/tabs';
import { Notice } from '@/components/ui/notice';
import { formatPaise } from '@/modules/deals/dto';
import { formatEmailRupees } from '@/modules/procurement/email-draft';
import {
  A1_TEXT,
  CANCELLATION_STATUS_LABEL,
  changeWaitingText,
  PROCUREMENT_ISSUE_TEXT,
  PURCHASE_BUILD_TEXT,
  PURCHASE_EVIDENCE_KIND_LABEL,
  PU2_TEXT,
  SERVICE_TYPE_LABEL,
  SUPPLIER_EMAIL_KIND_LABEL,
  SUPPLIER_EMAIL_STATUS_LABEL,
  type CostVersionView,
  type PurchaseWorkspaceView,
  type QuoteView,
  type SupplierEmailView,
} from '@/modules/procurement/contracts';
import { latestCostVersionNo } from '@/modules/procurement/dto';
import { budgetText } from '../department/task-frame';
import {
  ApproveOverBudgetForm,
  ConfirmSupplierForm,
  MoveFinishedTaskForm,
  ReassignTaskForm,
  ReleaseTaskForm,
  RemovePurchaseFileForm,
  UploadPurchaseFileForm,
  WithdrawQuoteForm,
  type ProcUiResult,
} from '../procurement-forms';
import { formatIst } from '../staff-views';
import { UnavailableAction, type DecisionAction } from '../accounts/supplier-forms';
import { SupplierEmailDrawer } from './email-drawer';
import { WorkFlashProvider } from './work-flash';
import { bookingWaitsForPackage, GO_AHEAD_MISSING_TEXT } from './go-ahead';
import { budgetDelta, budgetDeltaText, lowestPaise, type BudgetDelta } from './purchase-vm';
import { BookedFacts, bookedLineText, SpecialRequestNotice } from './what-sales-booked';
import type { CatalogueHotelSearch } from '../suppliers/types';
import { CancellationChargeForm, OnePressForm, UseFinalRateForm, AddRateForm } from './work-forms';
import type { RawRateLookupAction } from '@/views/rate-contracts/offer-block';

/*
 * Purchase Work tab (declutter DC3, prototype 40-purchase.js workTab, 3 Dec
 * 2026). Order: jump links (Rates · Payments · Files), the trip-cancellation
 * card, tabs for the Deal's other Purchase services, progress steps (a hint,
 * never a gate), the service as Sales booked it, Rate negotiation, the
 * supplier confirmation, Payments made (a slot the route fills with the
 * shared card), Purchase files, hand back, reassign. The final tile carries
 * the one primary action: "Send booking request" (for a hotel only after the
 * package approval), then "Record supplier confirmation". Each unavailable
 * action stays visible and focusable with one short reason. Purchase never
 * sees a selling price, margin or customer payment.
 */

/** Server actions for the Work tab. The route passes the real ones; the preview gallery passes stubs. */
export interface PurchaseWorkActions {
  addRate: DecisionAction;
  useFinalRate: DecisionAction;
  rateRequest: DecisionAction;
  bookingRequest: DecisionAction;
  cancellationCharge: DecisionAction;
  sendCharges: DecisionAction;
  /** Credit notes on the cancellation charge form (the supplier-money upload stays open). */
  uploadSupplierFile: DecisionAction;
  /** Preview only: a stub for the confirmation dialog (same signature as confirmSupplierAction). */
  confirmSupplier?: Parameters<typeof ConfirmSupplierForm>[0]['action'];
  /** Accounts phase 2 (13.4): hotel list type-ahead for the rate form's hotel picker. */
  searchHotels?: CatalogueHotelSearch;
  /** Accounts phase 3 (contract 9.2, 9.3 E9): rate contracts switch and track E's lookup action; absent = no contract block. */
  rateContract?: { enabled: boolean; rawLookup: RawRateLookupAction } | null;
}

const metaClass = 'm-0 text-sm text-quiet';

/**
 * O5, O6, O7 (owner, 16 November 2026; design plan 2.4): a plain fold-out
 * inside a card, the same native <details> as the shared Fold (no script, no
 * height animation, find-in-page opens it), drawn here so the approved form
 * imports no new shared part (frozen-forms guard). Without `open` the browser
 * keeps the person's own open or closed choice across re-renders.
 */
function WorkFold({ id, summary, meta, children }: { id?: string; summary: React.ReactNode; meta?: React.ReactNode; children: React.ReactNode }) {
  return (
    <details id={id} className="group/fold rounded-control border border-line bg-canvas" data-slot="fold">
      <summary
        className={cn(
          'flex min-h-11 cursor-pointer list-none items-center gap-2.5 rounded-control px-3.5 py-2 font-medium text-ink hover:bg-wash group-open/fold:rounded-b-none [&::-webkit-details-marker]:hidden',
          focusRing,
          'focus-visible:-outline-offset-2',
        )}
      >
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-quiet group-open/fold:rotate-90" />
        <span className="min-w-0 flex-1">{summary}</span>
        {meta ? <span className="text-sm font-normal text-quiet">{meta}</span> : null}
      </summary>
      <div className="flex flex-col gap-4 border-t border-line px-3.5 py-3">{children}</div>
    </details>
  );
}

/**
 * O6: ids of the controls the task header's "Next:" button (helper C1,
 * purchaseNextStep in purchase-views.tsx) jumps to and focuses, one per step
 * of purchaseNextText. Only these ids were added to the form for O6.
 */
const NEXT_TARGET = {
  charges: 'purchase-next-charges',
  addRate: 'purchase-next-add-rate',
  finalRate: 'purchase-next-final-rate',
  bookingRequest: 'purchase-next-booking-request',
  confirmation: 'purchase-next-confirmation',
} as const;

function WorkCard({ id, title, description, actions, children }: { id: string; title: React.ReactNode; description?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Card>
      <section aria-labelledby={id}>
        <CardHeader className="max-sm:flex-col max-sm:items-start">
          <div className="min-w-0">
            <CardTitle id={id}>{title}</CardTitle>
            {description ? <CardDescription>{description}</CardDescription> : null}
          </div>
          {actions}
        </CardHeader>
        <CardBody className="flex flex-col gap-4">{children}</CardBody>
      </section>
    </Card>
  );
}

function DeltaBadge({ delta }: { delta: BudgetDelta }) {
  if (delta.kind === 'no_budget') return null;
  const over = delta.kind === 'over';
  return (
    <StatusBadge tone={over ? 'warning' : 'success'} icon={over ? TriangleAlert : CircleCheck} wrap>
      <span className="sr-only">Budget: </span>
      {budgetDeltaText(delta)}
    </StatusBadge>
  );
}

function byNames(c: { createdByName: string | null }, viewerIsAssignee: boolean, isMine: boolean): string {
  if (isMine && viewerIsAssignee) return 'you';
  return c.createdByName ?? 'a Purchase colleague';
}

// ---------------------------------------------------------------------------
// Next line (header)
// ---------------------------------------------------------------------------

/** The "Next:" text from the workspace (lower case after "Next:"). */
export function purchaseNextText(ws: PurchaseWorkspaceView): string {
  const t = ws.task;
  if (t.status === 'supplier_confirmed') return 'Nothing waiting.';
  if (ws.cancellation) return ws.canWork || ws.cancellation.canEnter ? 'enter what the supplier keeps and refunds' : 'Purchase enters the supplier’s cancellation charges';
  if (!t.assignedToYou) return t.assigneeName ? `${t.assigneeName} works on this task` : t.canClaim ? 'take this task' : 'Purchase takes this task';
  const latestNo = latestCostVersionNo(ws);
  if (ws.quotes.filter((q) => q.status !== 'withdrawn').length === 0) return 'ask the supplier for rates, then add each rate you get';
  if (latestNo === 0) return 'choose the final rate';
  if (ws.issues.includes('over_budget')) return 'wait for the branch Manager to approve the final rate above budget';
  if (t.serviceType === 'hotel' && bookingWaitsForPackage(ws.goAhead.state)) {
    return ws.issues.includes('booking_request_not_sent')
      ? 'wait for Accounts to approve the package, then send the booking request'
      : 'wait for Accounts to approve the package, then record the supplier’s confirmation';
  }
  if (ws.issues.includes('booking_request_not_sent')) return 'send the booking request from the final rate, then record the supplier’s confirmation';
  return 'record the supplier’s confirmation';
}

// ---------------------------------------------------------------------------
// Rate negotiation
// ---------------------------------------------------------------------------

function bookingRequestFor(ws: PurchaseWorkspaceView, versionNo: number): SupplierEmailView | null {
  return ws.emails.find((e) => e.kind === 'booking_request' && e.costVersionNo === versionNo && !e.failed) ?? null;
}

/** PU2: who the supplier e-mails are from (the server's fixed mailbox) and where replies go (the signed-in person). */
export interface PurchaseSender {
  /** The viewer's name, used to sign e-mail drafts. */
  senderName: string;
  /** Server value SUPPLIER_EMAIL_FROM (never typed into a view). */
  senderMailbox: string;
  /** The signed-in person's own e-mail. */
  replyTo: string;
}

/** PU2 (5.3): the booking request's "Rate per night" line, only when the final cost is exactly the per-night quote's total. */
function nightRatesFor(quote: QuoteView, latest: CostVersionView): { roomPaise: string; extraBedPaise: string | null; noBedPaise: string | null } | null {
  if (!quote.roomNightPaise || latest.amountPaise !== quote.quotedCostPaise) return null;
  return { roomPaise: quote.roomNightPaise, extraBedPaise: quote.extraBedNightPaise ?? null, noBedPaise: quote.noBedNightPaise ?? null };
}

/** PU2 (5.3): the suppliers who sell the booked hotel, listed first in the rate request picker. */
function firstSupplierIdsOf(ws: PurchaseWorkspaceView): string[] {
  return (ws.hotelSuppliers ?? []).map((s) => s.supplierId);
}

function FinalTileActions({ ws, latest, quote, actions, sender, confirmState }: { ws: PurchaseWorkspaceView; latest: CostVersionView; quote: QuoteView; actions: PurchaseWorkActions; sender: PurchaseSender; confirmState?: ProcUiResult | null }) {
  const T = PURCHASE_BUILD_TEXT;
  const hotel = ws.task.serviceType === 'hotel';
  const overBudget = BigInt(latest.amountPaise) > BigInt(ws.task.purchaseBudgetPaise || '0') && BigInt(ws.task.purchaseBudgetPaise || '0') > 0n;
  const waitingManager = overBudget && !latest.overBudgetApprovedAt;
  const sent = bookingRequestFor(ws, latest.versionNo);
  // DC3: a hotel books only after the package approval (contract section 5). Rates and the final rate stay open.
  const waitingPackage = hotel && bookingWaitsForPackage(ws.goAhead.state);
  const drawer = (label: string, variant: 'primary' | 'secondary') => (
    <SupplierEmailDrawer
      kind="booking_request"
      taskId={ws.task.taskId}
      dealReference={ws.task.dealReference}
      task={ws.task}
      suppliers={ws.supplierChoices.filter((s) => s.supplierId === quote.supplierId).length > 0 ? ws.supplierChoices.filter((s) => s.supplierId === quote.supplierId) : [{ supplierId: quote.supplierId, name: quote.supplierName, verificationStatus: quote.supplierVerification, email: null, city: null }]}
      supplierId={quote.supplierId}
      senderName={sender.senderName}
      senderMailbox={sender.senderMailbox}
      replyTo={sender.replyTo}
      firstSupplierIds={firstSupplierIdsOf(ws)}
      nightRates={nightRatesFor(quote, latest)}
      amountPaise={latest.amountPaise}
      offerRoomType={quote.roomType}
      offerMealPlan={quote.mealPlan}
      expectedVersionNo={latest.versionNo}
      sendingEnabled={ws.emailSendingEnabled}
      action={actions.bookingRequest}
      triggerLabel={label}
      triggerVariant={variant}
    />
  );
  const parts: React.ReactNode[] = [];
  if (waitingManager) {
    parts.push(
      <Notice key="mgr" tone="warning" title="Above the approved budget">
        <p>The branch Manager must approve this final rate before the booking request.</p>
        {ws.canApproveOverBudget ? <ApproveOverBudgetForm taskId={ws.task.taskId} versionNo={latest.versionNo} /> : null}
      </Notice>,
    );
  } else if (latest.overBudgetApprovedAt) {
    parts.push(
      <p key="mgr-ok" className={metaClass}>
        Approved above budget{latest.overBudgetApprovedByName ? ` by ${latest.overBudgetApprovedByName}` : ''} · {formatIst(latest.overBudgetApprovedAt)}
      </p>,
    );
  }
  if (!ws.canWork) return parts.length > 0 ? <>{parts}</> : null;
  if (ws.cancellation) {
    parts.push(<UnavailableAction key="cx" label={T.bookingRequestLabel} reason={PROCUREMENT_ISSUE_TEXT.trip_cancelled} />);
    return <>{parts}</>;
  }
  if (waitingManager) {
    parts.push(<UnavailableAction key="wait" label={T.bookingRequestLabel} reason="Waiting for the branch Manager to approve this rate above budget." />);
    return <>{parts}</>;
  }
  if (!sent && waitingPackage) {
    parts.push(<UnavailableAction key="pkg" label={T.bookingRequestLabel} reason={GO_AHEAD_MISSING_TEXT} />);
    return <>{parts}</>;
  }
  if (!sent) {
    parts.push(
      <div key="send" id={NEXT_TARGET.bookingRequest}>
        {drawer(T.bookingRequestLabel, 'primary')}
      </div>,
    );
    return <>{parts}</>;
  }
  parts.push(
    <p key="sent" className={metaClass}>
      <Mail aria-hidden="true" className="mr-1 inline size-3.5 align-[-2px]" />
      Booking request {sent.status === 'marked_sent' ? 'marked as sent' : SUPPLIER_EMAIL_STATUS_LABEL[sent.status].toLowerCase()} · {formatIst(sent.sentAt)}
      {sent.sentByName ? ` by ${sent.sentByName}` : ''}
    </p>,
  );
  const requestNeeded = !ws.changeWaiting && ws.issues.includes('booking_request_not_sent');
  const blockers = ws.issues.filter((i) => i !== 'booking_request_not_sent' && i !== 'go_ahead_missing');
  if (waitingPackage) {
    // A booking request sent before the package rule: the confirmation still waits for the package approval.
    parts.push(<UnavailableAction key="conf" label="Record supplier confirmation" reason={GO_AHEAD_MISSING_TEXT} />);
    return <>{parts}</>;
  } else if (ws.changeWaiting) {
    // An approved change waits for this service: the confirmation follows it.
    parts.push(
      <div key="chg" id={NEXT_TARGET.confirmation}>
        <UnavailableAction label="Record supplier confirmation" reason={changeWaitingText(ws.changeWaiting.refNo)} />
      </div>,
    );
  } else if (requestNeeded) {
    // The request above does not count for the latest details (a change was applied after it): a new one comes first.
    parts.push(<UnavailableAction key="conf" label="Record supplier confirmation" reason={PROCUREMENT_ISSUE_TEXT.booking_request_not_sent} />);
  } else {
    parts.push(
      <div key="conf" id={NEXT_TARGET.confirmation} data-slot="work-primary">
        <ConfirmSupplierForm taskId={ws.task.taskId} latestVersionNo={latest.versionNo} issues={blockers} initialState={confirmState ?? null} action={actions.confirmSupplier} />
        {blockers.length > 0 ? (
          <ul className="m-0 mt-2.5 flex list-disc flex-col gap-1 pl-5 text-sm text-quiet" aria-label="Still needed before the confirmation">
            {blockers.map((code) => (
              <li key={code}>{PROCUREMENT_ISSUE_TEXT[code]}</li>
            ))}
          </ul>
        ) : null}
      </div>,
    );
  }
  parts.push(
    <div key="again" id={requestNeeded ? NEXT_TARGET.bookingRequest : undefined}>
      {drawer(T.bookingRequestAgainLabel, 'secondary')}
    </div>,
  );
  return <>{parts}</>;
}

function RateTile({
  ws,
  quote,
  final,
  latest,
  actions,
  sender,
  confirmState,
  nextTargetId,
}: {
  ws: PurchaseWorkspaceView;
  quote: QuoteView;
  final: boolean;
  /** O6: the first rate that can become the final rate carries the "Next:" target. */
  nextTargetId?: string;
  latest: CostVersionView | null;
  actions: PurchaseWorkActions;
  sender: PurchaseSender;
  confirmState?: ProcUiResult | null;
}) {
  const confirmed = ws.task.status === 'supplier_confirmed';
  const withdrawn = quote.status === 'withdrawn';
  const amount = final && latest ? latest.amountPaise : quote.quotedCostPaise;
  const delta = budgetDelta(amount, ws.task.purchaseBudgetPaise);
  const latestNo = latest?.versionNo ?? 0;
  const mine = ws.task.assignedToYou;
  return (
    <li
      className={cn(
        'm-0 flex min-w-0 flex-col gap-2 rounded-control border px-3.5 py-3',
        final ? 'border-brand-line bg-brand-tint/40' : withdrawn ? 'border-dashed border-line bg-wash' : 'border-line bg-canvas',
      )}
      aria-label={`${quote.supplierName}${final ? ', final rate' : withdrawn ? ', withdrawn' : ''}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h4 className="m-0 min-w-0 text-base font-semibold wrap-anywhere text-ink">{quote.supplierName}</h4>
        {final ? (
          <StatusBadge tone={confirmed ? 'success' : 'brand'} icon={confirmed ? CircleCheck : CircleDot}>
            <span className="sr-only">Rate: </span>
            {confirmed ? 'Final rate · confirmed' : 'Final rate'}
          </StatusBadge>
        ) : withdrawn ? (
          <StatusBadge tone="neutral" icon={MinusCircle}>
            <span className="sr-only">Rate: </span>Withdrawn
          </StatusBadge>
        ) : null}
      </div>
      <p className="m-0 text-lg font-semibold text-ink tabular-nums">{formatPaise(amount)}</p>
      {final && latest && latest.amountPaise !== quote.quotedCostPaise ? <p className={metaClass}>The supplier first gave {formatPaise(quote.quotedCostPaise)}.</p> : null}
      {quote.roomNightPaise ? (
        // PU2 (5.2): the per-night split and the counts it was worked out from.
        <>
          <p className={metaClass}>
            {PU2_TEXT.rateTileSplit({
              room: formatEmailRupees(quote.roomNightPaise),
              extraBed: quote.extraBedNightPaise != null ? formatEmailRupees(quote.extraBedNightPaise) : null,
              noBed: quote.noBedNightPaise != null ? formatEmailRupees(quote.noBedNightPaise) : null,
            })}
          </p>
          {quote.nightCounts ? <p className={metaClass}>{PU2_TEXT.rateTileCounts(quote.nightCounts.rooms, quote.nightCounts.nights)}</p> : null}
        </>
      ) : quote.perRoomNightPaise ? (
        <p className={metaClass}>{formatPaise(quote.perRoomNightPaise)} per room per night</p>
      ) : null}
      {withdrawn ? null : (
        <div>
          <DeltaBadge delta={delta} />
        </div>
      )}
      {quote.note ? <p className="m-0 text-sm whitespace-pre-wrap wrap-break-word text-copy">{quote.note}</p> : null}
      <p className={metaClass}>
        Added by {byNames(quote, mine, quote.createdByName === ws.task.assigneeName)} · {formatIst(quote.createdAt)}
      </p>
      {final && latest ? (
        <div className="mt-1.5 flex flex-col items-start gap-2">
          <FinalTileActions ws={ws} latest={latest} quote={quote} actions={actions} sender={sender} confirmState={confirmState} />
        </div>
      ) : ws.canWork && !confirmed && !withdrawn && !ws.cancellation ? (
        <div id={nextTargetId} className="mt-1.5 flex flex-wrap items-start gap-2">
          <UseFinalRateForm taskId={ws.task.taskId} quoteId={quote.quoteId} amountPaise={quote.quotedCostPaise} latestVersionNo={latestNo} supplierName={quote.supplierName} action={actions.useFinalRate} />
          <WithdrawQuoteForm taskId={ws.task.taskId} quoteId={quote.quoteId} label={quote.supplierName} />
        </div>
      ) : null}
    </li>
  );
}

function SentEmails({ emails }: { emails: SupplierEmailView[] }) {
  if (emails.length === 0) return null;
  return (
    <details className="rounded-control border border-line bg-canvas px-3.5 py-2.5">
      <summary className={cn('cursor-pointer rounded-chip font-medium text-ink', focusRing)}>E-mails to the supplier ({emails.length})</summary>
      <ul className="m-0 mt-3 flex list-none flex-col gap-3 p-0" aria-label="E-mails to the supplier, newest first">
        {emails.map((e) => (
          <li key={e.emailId} className="m-0 flex flex-col gap-1 border-t border-line pt-3 first:border-t-0 first:pt-0">
            <p className="m-0 flex flex-wrap items-center gap-2 font-medium text-ink">
              {SUPPLIER_EMAIL_KIND_LABEL[e.kind]} · {e.supplierName}
              <StatusBadge tone={e.failed ? 'danger' : e.status === 'queued' ? 'info' : 'success'} icon={e.failed ? Ban : e.status === 'queued' ? Hourglass : CircleCheck}>
                <span className="sr-only">E-mail: </span>
                {SUPPLIER_EMAIL_STATUS_LABEL[e.status]}
              </StatusBadge>
            </p>
            <p className={metaClass}>
              To {e.toEmail}
              {e.ccEmails.length > 0 ? ` · Cc ${e.ccEmails.join(', ')}` : ''} · {formatIst(e.sentAt)}
              {e.sentByName ? ` by ${e.sentByName}` : ''}
            </p>
            {e.failed ? <p className="m-0 text-sm text-status-danger">{PURCHASE_BUILD_TEXT.emailSendFailed}</p> : null}
            <details>
              <summary className={cn('cursor-pointer rounded-chip text-sm text-brand-strong', focusRing)}>View e-mail</summary>
              <p className="m-0 mt-1.5 text-sm font-medium text-ink wrap-anywhere">{e.subject}</p>
              <pre className="m-0 mt-1.5 max-w-full font-sans text-sm whitespace-pre-wrap wrap-break-word text-copy">{e.body}</pre>
            </details>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function RateNegotiationCard({
  ws,
  actions,
  senderName,
  senderMailbox,
  replyTo,
  confirmState,
}: {
  ws: PurchaseWorkspaceView;
  actions: PurchaseWorkActions;
  senderName: string;
  /** PU2: server value SUPPLIER_EMAIL_FROM. */
  senderMailbox: string;
  /** PU2: the signed-in person's own e-mail (where supplier replies go). */
  replyTo: string;
  confirmState?: ProcUiResult | null;
}) {
  const sender: PurchaseSender = { senderName, senderMailbox, replyTo };
  const firstSupplierIds = firstSupplierIdsOf(ws);
  // PU2 (5.3): the final rate's supplier, else the first who sells the booked hotel, else the only supplier.
  const firstSeller = firstSupplierIds.find((id) => ws.supplierChoices.some((s) => s.supplierId === id)) ?? null;
  const latestNo = latestCostVersionNo(ws);
  const latest = ws.costVersions.find((c) => c.versionNo === latestNo) ?? null;
  const finalQuote = latest ? (ws.quotes.find((q) => q.quoteId === latest.quoteId) ?? null) : null;
  const live = ws.quotes.filter((q) => q.status !== 'withdrawn');
  const lowest = lowestPaise(live.map((q) => q.quotedCostPaise));
  const lowestQuote = lowest ? live.find((q) => q.quotedCostPaise === lowest) : null;
  // Newest last, like a conversation; the final tile keeps its place.
  const tiles = [...ws.quotes].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const confirmed = ws.task.status === 'supplier_confirmed';
  const hotel = ws.task.serviceType === 'hotel';
  // O6: "Choose the final rate" jumps to the first rate that can become the final rate.
  const firstChoosable = !latest && ws.canWork && !ws.cancellation ? tiles.find((q) => q.status !== 'withdrawn') : undefined;
  const addRateForm = (
    <AddRateForm
      taskId={ws.task.taskId}
      action={actions.addRate}
      suppliers={ws.supplierChoices}
      serviceName={ws.task.hotelName ?? ws.task.itemTitle}
      rooms={ws.task.rooms}
      nights={ws.task.nights}
      hotel={hotel}
      stayCounts={ws.stayCounts ?? null}
      catalogue={hotel ? { catalogueHotelId: ws.catalogueHotelId ?? null, catalogueHotelName: ws.catalogueHotelName ?? null, hotelSuppliers: ws.hotelSuppliers ?? [] } : null}
      searchHotels={hotel ? (actions.searchHotels ?? null) : null}
      contract={
        hotel && actions.rateContract?.enabled && ws.task.checkIn && ws.task.checkOut
          ? { enabled: true, rawLookup: actions.rateContract.rawLookup, stay: { checkIn: ws.task.checkIn, checkOut: ws.task.checkOut, rooms: ws.task.rooms } }
          : null
      }
    />
  );
  const askButton =
    ws.canWork && !confirmed ? (
      ws.cancellation ? (
        <UnavailableAction label={PURCHASE_BUILD_TEXT.rateRequestLabel} reason={PROCUREMENT_ISSUE_TEXT.trip_cancelled} />
      ) : (
        <SupplierEmailDrawer
          kind="rate_request"
          taskId={ws.task.taskId}
          dealReference={ws.task.dealReference}
          task={ws.task}
          suppliers={ws.supplierChoices}
          supplierId={finalQuote?.supplierId ?? firstSeller ?? (ws.supplierChoices.length === 1 ? ws.supplierChoices[0]!.supplierId : null)}
          senderName={senderName}
          senderMailbox={senderMailbox}
          replyTo={replyTo}
          firstSupplierIds={firstSupplierIds}
          sendingEnabled={ws.emailSendingEnabled}
          action={actions.rateRequest}
          triggerLabel={PURCHASE_BUILD_TEXT.rateRequestLabel}
        />
      )
    ) : null;
  return (
    <WorkCard
      id="work-rates"
      title="Rate negotiation"
      description="Add each rate, then choose the final one."
    >
      <dl className="m-0 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="flex flex-col gap-0.5">
          <dt className="text-sm font-medium text-quiet">Budget</dt>
          <dd className="m-0 font-semibold text-ink tabular-nums">{budgetText(ws.task.purchaseBudgetPaise)}</dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-sm font-medium text-quiet">Lowest rate</dt>
          <dd className="m-0 font-semibold text-ink tabular-nums">
            {lowest ? formatPaise(lowest) : <span className="font-normal text-quiet">No rates yet</span>}
            {lowestQuote ? <span className="block text-sm font-normal text-quiet">{lowestQuote.supplierName}</span> : null}
          </dd>
        </div>
        <div className="flex flex-col gap-0.5">
          <dt className="text-sm font-medium text-quiet">Final rate</dt>
          <dd className="m-0 font-semibold text-ink tabular-nums">
            {latest ? formatPaise(latest.amountPaise) : <span className="font-normal text-quiet">Not chosen yet</span>}
            {finalQuote ? <span className="block text-sm font-normal text-quiet">{finalQuote.supplierName}</span> : null}
          </dd>
        </div>
      </dl>
      {latest ? (
        <div>
          <DeltaBadge delta={budgetDelta(latest.amountPaise, ws.task.purchaseBudgetPaise)} />
        </div>
      ) : null}
      {askButton ? <div>{askButton}</div> : null}
      {tiles.length === 0 ? (
        <p className="m-0 text-quiet">No rates yet. Ask the supplier for rates, then add each rate you get below.</p>
      ) : (
        <ul className="m-0 grid list-none grid-cols-1 gap-3 p-0 md:grid-cols-2 xl:grid-cols-3" aria-label="Rates from suppliers">
          {tiles.map((q) => (
            <RateTile
              key={q.quoteId}
              ws={ws}
              quote={q}
              final={!!finalQuote && q.quoteId === finalQuote.quoteId}
              latest={latest}
              actions={actions}
              sender={sender}
              confirmState={confirmState}
              nextTargetId={q === firstChoosable ? NEXT_TARGET.finalRate : undefined}
            />
          ))}
        </ul>
      )}
      {ws.canWork && !confirmed && !ws.cancellation ? (
        latest ? (
          // O7: once a final rate is chosen, "Add a rate" folds to one line (one click opens it).
          <WorkFold summary="Add a rate">{addRateForm}</WorkFold>
        ) : (
          <section id={NEXT_TARGET.addRate} aria-labelledby="work-add-rate" className="flex flex-col gap-2 border-t border-line pt-4">
            <h3 id="work-add-rate" className="m-0 text-base font-semibold text-ink">
              Add a rate
            </h3>
            {addRateForm}
          </section>
        )
      ) : null}
      <SentEmails emails={ws.emails} />
    </WorkCard>
  );
}

// ---------------------------------------------------------------------------
// Trip cancelled: supplier charges
// ---------------------------------------------------------------------------

export function CancellationCard({ ws, latestCostPaise, actions }: { ws: PurchaseWorkspaceView; latestCostPaise: string | null; actions: PurchaseWorkActions }) {
  const c = ws.cancellation;
  if (!c) return null;
  const T = PURCHASE_BUILD_TEXT;
  const charge = c.myCharge;
  // Track H (11.3): a booked service being removed uses the same charge form; it has no trip cancellation
  // and no send step (the branch Manager decides the removal request on Approvals).
  const removal = Boolean(c.changeRequestId) || !c.cancellationId;
  return (
    <WorkCard
      id="work-cancellation"
      title={removal ? 'Service being removed: supplier charges' : 'Trip cancelled: supplier charges'}
      description={removal ? 'Enter what this supplier keeps and refunds for this service. The branch Manager decides the removal once every charge is entered. The customer side is handled separately; it is not shown here.' : 'Enter what this supplier keeps and refunds. The customer side is handled separately; it is not shown here.'}
    >
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge tone={c.status === 'approved' ? 'success' : c.status === 'sent_to_manager' ? 'info' : 'warning'} icon={c.status === 'approved' ? CircleCheck : c.status === 'sent_to_manager' ? Hourglass : TriangleAlert} wrap>
          <span className="sr-only">Cancellation: </span>
          {CANCELLATION_STATUS_LABEL[c.status]}
        </StatusBadge>
      </div>
      <p className="m-0 text-copy">
        <span className="font-semibold text-ink">Reason from the Manager:</span> <span className="whitespace-pre-wrap wrap-break-word">{c.reason}</span>
      </p>
      <p className={metaClass}>
        Opened {formatIst(c.openedAt)}
        {c.openedByName ? ` by ${c.openedByName}` : ''}
      </p>
      {c.returnReason && c.status !== 'approved' ? (
        <Notice tone="danger" title="The Manager sent the charges back">
          <p className="whitespace-pre-wrap wrap-break-word">{c.returnReason}</p>
        </Notice>
      ) : null}
      {charge ? (
        <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-[minmax(9rem,13rem)_1fr]">
          <dt className="text-sm font-medium text-quiet">Agreed cost</dt>
          <dd className="m-0 tabular-nums text-ink">{formatPaise(charge.committedCostPaise)}</dd>
          <dt className="text-sm font-medium text-quiet">Supplier keeps</dt>
          <dd className="m-0 tabular-nums text-ink">{formatPaise(charge.supplierKeepsPaise)}</dd>
          <dt className="text-sm font-medium text-quiet">Supplier refunds</dt>
          <dd className="m-0 tabular-nums text-ink">{formatPaise(charge.supplierRefundPaise)}</dd>
          {charge.note ? (
            <>
              <dt className="text-sm font-medium text-quiet">Note</dt>
              <dd className="m-0 whitespace-pre-wrap wrap-break-word text-ink">{charge.note}</dd>
            </>
          ) : null}
          <dt className="text-sm font-medium text-quiet">Credit note</dt>
          <dd className="m-0 text-ink">{charge.creditNoteEvidenceId ? 'Uploaded' : 'Not uploaded'}</dd>
          <dt className="text-sm font-medium text-quiet">Entered</dt>
          <dd className="m-0 text-ink">
            {formatIst(charge.enteredAt)}
            {charge.enteredByName ? ` by ${charge.enteredByName}` : ''} · revision {charge.revisionNo}
          </dd>
        </dl>
      ) : (
        <p className="m-0 text-quiet">No charges entered for this service yet.</p>
      )}
      {c.canEnter ? (
        <details className="rounded-control border border-line px-3.5 py-2.5" open={!charge}>
          <summary id={NEXT_TARGET.charges} className={cn('cursor-pointer rounded-chip font-medium text-ink', focusRing)}>
            {charge ? 'Change charges' : 'Enter charges'}
          </summary>
          <div className="mt-3">
            {charge && c.status === 'sent_to_manager' ? <p className="m-0 mb-2 text-sm text-quiet">Changing a charge takes the case back from the Manager until you send it again.</p> : null}
            <CancellationChargeForm
              taskId={ws.task.taskId}
              expectedRevisionNo={charge?.revisionNo ?? 0}
              committedCostPaise={charge?.committedCostPaise ?? latestCostPaise}
              defaults={{ keepsPaise: charge?.supplierKeepsPaise ?? null, refundPaise: charge?.supplierRefundPaise ?? null, note: charge?.note ?? null }}
              action={actions.cancellationCharge}
              uploadAction={actions.uploadSupplierFile}
            />
          </div>
        </details>
      ) : null}
      {!removal && (c.status === 'open' || c.status === 'charges_entered') ? (
        c.canSend && c.cancellationId ? (
          <OnePressForm fields={{ cancellationId: c.cancellationId, rowVersion: c.rowVersion, taskId: ws.task.taskId }} action={actions.sendCharges} label={T.sendChargesLabel} pendingLabel="Sending…" variant="primary" formLabel={T.sendChargesLabel} />
        ) : ws.canWork || c.canEnter ? (
          <UnavailableAction
            label={T.sendChargesLabel}
            reason={c.chargesMissing > 0 ? `${c.chargesMissing} ${c.chargesMissing === 1 ? 'service of this Deal still needs' : 'services of this Deal still need'} charges first.` : 'Enter this service’s charges first.'}
          />
        ) : null
      ) : null}
    </WorkCard>
  );
}

// ---------------------------------------------------------------------------
// The tab
// ---------------------------------------------------------------------------

function sizeLabel(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** One of the Deal's Purchase services, for the tabs above the progress steps. */
export interface PurchaseServiceTab {
  taskId: string;
  /** "Hotel · Taj Palace" or "Transfer · Airport pick-up"; " · confirmed" is added by the tab. */
  label: string;
  confirmed?: boolean;
}

type StepKey = 'take' | 'rates' | 'final' | 'confirm' | 'pay';

export interface PurchaseProgressStep {
  key: StepKey;
  label: string;
  state: 'done' | 'current' | 'blocked' | 'pending';
  /** Why a step is blocked (one short line), for example "Waiting for package approval". */
  reason?: string;
}

const STEP_LABEL: Record<StepKey, string> = {
  take: 'Take task',
  rates: 'Get rates',
  final: 'Final rate',
  confirm: 'Booking confirmed',
  pay: 'Payment',
};

const STEP_STATE_TEXT: Record<PurchaseProgressStep['state'], string> = {
  done: 'Completed',
  current: 'Current step',
  blocked: 'Blocked',
  pending: 'Pending',
};

/**
 * Progress steps (prototype purchaseProgress): Take task · Get rates · Final
 * rate · Booking confirmed · Payment. A hint only: no step blocks an action.
 * `paidInFull` comes from the Payments made read (paid at or above the agreed cost).
 */
export function purchaseProgress(ws: PurchaseWorkspaceView, paidInFull: boolean): PurchaseProgressStep[] {
  const t = ws.task;
  const latestNo = latestCostVersionNo(ws);
  const latest = ws.costVersions.find((c) => c.versionNo === latestNo) ?? null;
  const take = !!t.assigneeName || t.status === 'supplier_confirmed';
  const rates = take && ws.quotes.some((q) => q.status !== 'withdrawn');
  const final = rates && !!latest && !ws.issues.includes('over_budget');
  const confirm = final && t.status === 'supplier_confirmed';
  const pay = confirm && paidInFull;
  const done: Record<StepKey, boolean> = { take, rates, final, confirm, pay };
  const keys: StepKey[] = ['take', 'rates', 'final', 'confirm', 'pay'];
  const current = keys.find((k) => !done[k]);
  const cancelled = !!ws.cancellation;
  return keys.map((key) => {
    if (done[key]) return { key, label: STEP_LABEL[key], state: 'done' };
    const reason = cancelled
      ? 'Trip cancelled'
      : key === 'confirm' && t.serviceType === 'hotel' && bookingWaitsForPackage(ws.goAhead.state)
        ? 'Waiting for package approval'
        : undefined;
    if (reason) return { key, label: STEP_LABEL[key], state: 'blocked', reason };
    return { key, label: STEP_LABEL[key], state: key === current ? 'current' : 'pending' };
  });
}

function ProgressSteps({ steps }: { steps: PurchaseProgressStep[] }) {
  return (
    <Card>
      <ol aria-label="Purchase progress" className="m-0 grid list-none grid-cols-1 gap-3 p-4 sm:grid-cols-5 sm:gap-2" data-slot="purchase-progress">
        {steps.map((step, i) => (
          <li key={step.key} aria-current={step.state === 'current' ? 'step' : undefined} className="m-0 flex min-w-0 items-start gap-2.5 sm:flex-col sm:items-center sm:text-center">
            <span
              aria-hidden="true"
              className={cn(
                'flex size-7 shrink-0 items-center justify-center rounded-full border text-sm font-semibold tabular-nums',
                step.state === 'done'
                  ? 'border-status-success-line bg-status-success-tint text-status-success'
                  : step.state === 'blocked'
                    ? 'border-status-warning-line bg-status-warning-tint text-status-warning'
                    : step.state === 'current'
                      ? 'border-brand-strong bg-brand-tint text-brand-deep'
                      : 'border-line bg-canvas text-quiet',
              )}
            >
              {step.state === 'done' ? <Check className="size-4" /> : step.state === 'blocked' ? <Lock className="size-4" /> : i + 1}
            </span>
            <span className="flex min-w-0 flex-col">
              <span className={cn('text-sm font-medium', step.state === 'current' ? 'text-ink' : 'text-copy')}>{step.label}</span>
              <span className="text-sm text-quiet">{STEP_STATE_TEXT[step.state]}</span>
              {step.reason ? <span className="text-sm text-copy">{step.reason}</span> : null}
            </span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

export function PurchaseWorkTab({
  ws,
  actions,
  senderName,
  senderMailbox,
  replyTo,
  confirmState,
  paymentsMade,
  paidInFull = false,
  otherServices,
}: {
  ws: PurchaseWorkspaceView;
  actions: PurchaseWorkActions;
  /** The viewer's name, used to sign e-mail drafts. */
  senderName: string;
  /** PU2: who supplier e-mails are from (server value SUPPLIER_EMAIL_FROM). */
  senderMailbox: string;
  /** PU2: where supplier replies go (the signed-in person's own e-mail). */
  replyTo: string;
  confirmState?: ProcUiResult | null;
  /** The shared Payments made card (the route mounts it with id "work-payments"); absent = no card, no jump link. */
  paymentsMade?: React.ReactNode;
  /** From the Payments made read: paid at or above the agreed cost (the last progress step). */
  paidInFull?: boolean;
  /** The Deal's Purchase services including this one; tabs show only with two or more. */
  otherServices?: PurchaseServiceTab[];
}) {
  const t = ws.task;
  const confirmed = t.status === 'supplier_confirmed';
  const latestNo = latestCostVersionNo(ws);
  const latest = ws.costVersions.find((c) => c.versionNo === latestNo) ?? null;
  const taskId = t.taskId;
  const services = otherServices && otherServices.length > 1 ? otherServices : null;
  return (
    <section className="flex flex-col gap-5" aria-label="Purchase work">
      <WorkFlashProvider>
      {/* O7: "Jump to: Rates · Payments · Files" under the tabs; a jump opens a folded card and moves focus (shared JumpLinks). */}
      <JumpLinks
        className="mb-0"
        links={[
          { targetId: 'work-rates', label: 'Rates' },
          ...(paymentsMade ? [{ targetId: 'work-payments', label: 'Payments' }] : []),
          { targetId: 'work-files', label: 'Files' },
        ]}
      />
      {ws.gateIssue ? <Notice tone="warning">{PROCUREMENT_ISSUE_TEXT[ws.gateIssue]}</Notice> : null}
      {!ws.canWork && !ws.canApproveOverBudget && !confirmed ? (
        <Notice tone="locked" role="status">
          <p>{t.status === 'not_started' ? 'Take this task first. Only the person who takes it can add rates and send e-mails.' : `${t.assigneeName ?? 'A colleague'} is working on this. You can read it.`}</p>
        </Notice>
      ) : null}

      {ws.cancellation ? <CancellationCard ws={ws} latestCostPaise={latest?.amountPaise ?? null} actions={actions} /> : null}

      {services ? (
        <Tabs
          variant="pill"
          label={`Purchase services in ${t.dealReference}`}
          className="mb-0"
          items={services.map((x) => ({ href: `/app/purchase/${x.taskId}?tab=work`, label: `${x.label}${x.confirmed ? ' · confirmed' : ''}`, current: x.taskId === taskId }))}
        />
      ) : null}

      <ProgressSteps steps={purchaseProgress(ws, paidInFull)} />

      <Card>
        <section aria-labelledby="work-summary">
          <CardHeader>
            <div className="min-w-0">
              <CardTitle id="work-summary">{t.serviceType === 'hotel' ? `${t.hotelName ?? t.itemTitle}${t.city ? ` · ${t.city}` : ''}` : t.itemTitle}</CardTitle>
              <CardDescription>
                {SERVICE_TYPE_LABEL[t.serviceType as keyof typeof SERVICE_TYPE_LABEL] ?? 'Service'} for {t.dealReference}
              </CardDescription>
            </div>
            {confirmed ? (
              <StatusBadge tone="success" icon={CircleCheck} wrap>
                <span className="sr-only">Booking: </span>Booked and confirmed
              </StatusBadge>
            ) : null}
          </CardHeader>
          <CardBody className="flex flex-col gap-4">
            {/* O5: one line, the special request in full, and everything Sales entered one click away. */}
            <p className="m-0 text-copy tabular-nums" data-slot="booked-line">
              {bookedLineText(t)}
            </p>
            <SpecialRequestNotice task={t} />
            <WorkFold id="work-booked" summary="Show what Sales booked">
              <BookedFacts task={t} idPrefix="work-booked" withSpecialRequest={false} />
            </WorkFold>
          </CardBody>
        </section>
      </Card>

      <RateNegotiationCard ws={ws} actions={actions} senderName={senderName} senderMailbox={senderMailbox} replyTo={replyTo} confirmState={confirmState} />

      {confirmed ? (
        <WorkCard id="work-confirmation" title="Supplier confirmation">
          <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-[minmax(9rem,13rem)_1fr]">
            <dt className="text-sm font-medium text-quiet">Reference</dt>
            <dd className="m-0 text-ink wrap-anywhere">{ws.supplierReference}</dd>
            <dt className="text-sm font-medium text-quiet">Recorded</dt>
            <dd className="m-0 text-ink">
              {t.supplierConfirmedAt ? formatIst(t.supplierConfirmedAt) : 'Recorded'}
              {ws.supplierConfirmedByName ? ` by ${ws.supplierConfirmedByName}` : ''}
            </dd>
          </dl>
          <p className={metaClass}>The confirmation locked the final rate.</p>
        </WorkCard>
      ) : null}

      {paymentsMade ?? null}

      <WorkCard id="work-files" title="Purchase files" description="Supplier quotes and confirmations.">
        {ws.evidence.length === 0 ? (
          <p className="m-0 text-quiet">No files yet.</p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Purchase files">
            {ws.evidence.map((f) => {
              const problem = f.status !== 'stored';
              return (
                <li key={f.id} className={cn('m-0 flex flex-wrap items-start gap-3 rounded-control border px-3.5 py-2.5', problem ? 'border-status-warning-line bg-status-warning-tint' : 'border-line bg-canvas')}>
                  {problem ? <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-status-warning" /> : <FileCheck2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-status-success" />}
                  <div className="min-w-40 flex-1">
                    <p className="m-0 font-medium wrap-anywhere text-ink">
                      {f.status === 'stored' ? (
                        <a href={`/app/purchase/files/${f.id}`} className={cn('rounded-chip text-brand-strong underline underline-offset-4 hover:text-brand-deep', focusRing)}>
                          {f.fileName}
                        </a>
                      ) : (
                        f.fileName
                      )}
                    </p>
                    <p className={metaClass}>
                      {PURCHASE_EVIDENCE_KIND_LABEL[f.kind]} · {sizeLabel(f.sizeBytes)} ·{' '}
                      {f.status === 'stored' ? 'Stored' : f.status === 'failed' ? 'Upload failed — does not count. Remove it and upload again.' : 'Upload not finished — does not count yet.'}
                    </p>
                  </div>
                  {ws.canWork && !confirmed ? (
                    <div className="shrink-0">
                      <RemovePurchaseFileForm taskId={taskId} evidenceId={f.id} fileName={f.fileName} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {ws.canWork && !confirmed ? <UploadPurchaseFileForm taskId={taskId} fileCount={ws.evidence.length} /> : null}
      </WorkCard>

      {ws.canRelease ? (
        <WorkCard id="work-release" title={A1_TEXT.releaseLabel}>
          <ReleaseTaskForm taskId={taskId} />
        </WorkCard>
      ) : null}

      {ws.canReassign && ws.assigneeUserId ? (
        <WorkCard id="work-reassign" title={A1_TEXT.reassignLabel} description={`Currently with ${t.assigneeName ?? 'a Purchase colleague'}.`}>
          <ReassignTaskForm taskId={taskId} expectedAssigneeId={ws.assigneeUserId} candidates={ws.reassignCandidates} />
        </WorkCard>
      ) : null}

      {ws.canMoveFinished && ws.assigneeUserId ? (
        <WorkCard id="work-move" title={A1_TEXT.moveLabel} description={`Currently with ${t.assigneeName ?? 'a Purchase colleague'}.`}>
          <MoveFinishedTaskForm taskId={taskId} expectedAssigneeId={ws.assigneeUserId} candidates={ws.moveCandidates} />
        </WorkCard>
      ) : null}
      </WorkFlashProvider>
    </section>
  );
}

/** Spacing between the Work tab and the shared cost block below it. */
export function WorkStack({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col gap-5">{children}</div>;
}
