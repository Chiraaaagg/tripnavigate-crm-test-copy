import { ChevronRight } from 'lucide-react';
import type React from 'react';
import { cn, focusRing } from '@/components/ui/cn';
import { JumpLinks } from '@/components/ui/jump-links';
import { PA_FLIGHT_TEXT } from '@/modules/payment-approval/contracts';
import type { PaymentsMadeForTask } from '@/modules/payments-made/contracts';
import { PaymentsMadeCard, type PaymentMadePayeeOption, type PaymentsMadeActions } from '../department/payments-made';
import type { FlightWorkActions } from './actions';
import { ConfirmTicketsBar } from './confirm-tickets';
import { FinishCard } from './finish';
import { ItineraryCard } from './itinerary';
import { FLIGHT_TEXT, PROGRESS_LABEL } from './labels';
import { CostAndPaymentCard, FARE_BREAKUP_TITLE, MARGINS_BLOCKED_TEXT, marginsBlocked } from './money';
import { SelectionProvider } from './selection';
import { FlightSuppliersCard } from './suppliers';
import { ConfirmedTicketsCard } from './tickets';
import { cancelledBatches } from '../cancellations/flight-model';
import { FlightTripCancelledCard } from './trip-cancelled';
import type { FareApprovalSet, FlightMoney, FlightSupplierOption, FlightWorkspace, ProgressKey, ProgressStep } from './types';
import { BookingChangedCard, ChangesCard, ScreenshotSectorsCard } from './work-parts';

/*
 * Work tab of the Flight workspace (contract 11.1), in working order: per
 * flight its "Booking changed" review, screenshot sectors and itinerary with
 * its changes; then Confirm tickets (the tab's one primary action), the
 * confirmed tickets by PNR, cost and payment, and Finish this flight.
 * Anything that changes a flight whose booking changed is held back with one
 * reason ("Review the booking change first").
 *
 * O9 (owner, 16 November 2026; design plan 2.4): the tracker steps are jump
 * links at the top of the tab, and a finished step folds to one line
 * ("Show details" opens it): the itinerary once every ticket is confirmed and
 * nothing waits on a flight, and Cost and payment once the supplier is paid.
 * Nothing that still needs someone folds.
 *
 * Declutter DC3 (owner, 3 December 2026): the fare is paid outside the CRM
 * and recorded under the shared "Payments made" card, once per Deal, right
 * after Cost and payment and never folded. Its agreed figure is the Deal's
 * approved flight budget. The "Payments" step links to that card. While the
 * switch payments_tracking is On, the step is done once every ticket is
 * confirmed and the database reports no fare payment missing (a payment made
 * on the Deal counts, migration 0340); the old batch count in its sub-line is
 * not shown, since it counts only the old payment records.
 *
 * Payment approval batch, item 24 (owner, 16 December 2026; contract batch 3
 * section 8.5): the Payments made content moves inside "Finish this flight"
 * as its "Fare payment" column (the anchor stays `payments`, so the
 * "Payments" step and the "fare payment" word still jump to it). "Cost and
 * payment" becomes "Fare breakup and supplier invoices", always folded to one
 * line; it opens by itself when the money read failed, the supplier cost is
 * above budget or a ticket batch is cancelled. Its content and data entry
 * are unchanged (billing reads them). No database, action or data change.
 */

const STEP_STATE_TEXT = { done: 'done', current: 'current step', todo: 'not started' } as const;

/** Anchor of the Payments made card (the "Payments" step and the "Still to do" line jump here). */
export const PAYMENTS_MADE_ID = 'payments';

/** PA item 24: the one line of the folded fare breakup card (and its card title). */
export const FARE_FOLD_ID = 'step-payment';
export const FARE_FOLD_TITLE = FARE_BREAKUP_TITLE;

/**
 * PA item 24 (pure; unit-tested): the folded "Fare breakup and supplier invoices" opens by itself when
 * something there needs a look: the money read failed, the supplier cost is above budget, or a ticket
 * batch is cancelled (its charges are entered there).
 */
export function fareFoldOpen(money: FlightMoney | null | 'error'): boolean {
  if (money === 'error') return true;
  if (!money) return false;
  return !!money.overBudget || cancelledBatches(money).length > 0;
}

/** What the work tab needs to mount the shared "Payments made" card. */
export interface FlightPaymentsMade {
  /** payments_made_for_task for a flight task of the Deal (the Deal's flights); null = refused or failed (the card says so). */
  data: PaymentsMadeForTask | null;
  actions: PaymentsMadeActions;
}

/**
 * DC3: the progress steps with the "Payments" step read from the new rule
 * while the switch is On (see the comment above). Steps after it keep their
 * own state; "current" moves to the first step not done.
 */
/**
 * A step as shown. `doneWord`: the word after a finished step. The "Payments" step under the new rule
 * reads "recorded", not "done": one payment made is enough to finish the flight (owner answer 10,
 * migration 0340), while the Payments made card may still say "Part paid" with an amount still to pay.
 */
export type ShownStep = ProgressStep & { doneWord?: 'done' | 'recorded' };

export function progressWithPaymentsMade(ws: FlightWorkspace, paymentsMade: FlightPaymentsMade | undefined): ShownStep[] {
  // A failed or refused Payments made read: the payment state is unknown, so the step is never shown as
  // done (the card below says it could not be loaded). "current" moves as for any step not done.
  if (paymentsMade && paymentsMade.data === null) return withStepNotDone(ws.progress, 'payment');
  if (!paymentsMade?.data?.switchOn) return ws.progress;
  const ticketsDone = ws.progress.find((p) => p.key === 'tickets')?.state === 'done';
  const paymentDone = ws.status.code === 'done' || (ticketsDone && !ws.doneIssues.includes('payment_missing') && !ws.doneIssues.includes('payment_returned'));
  let currentSet = false;
  return ws.progress.map((step) => {
    const done = step.key === 'payment' ? paymentDone : step.state === 'done';
    const state: ProgressStep['state'] = done ? 'done' : currentSet ? 'todo' : 'current';
    if (!done) currentSet = true;
    return step.key === 'payment' ? { ...step, state, sub: null, doneWord: 'recorded' as const } : { ...step, state };
  });
}

/** The steps with one step not done; "current" moves to the first step not done. */
function withStepNotDone(steps: readonly ProgressStep[], key: ProgressKey): ShownStep[] {
  let currentSet = false;
  return steps.map((step) => {
    const done = step.key !== key && step.state === 'done';
    const state: ProgressStep['state'] = done ? 'done' : currentSet ? 'todo' : 'current';
    if (!done) currentSet = true;
    return step.key === key ? { ...step, state, sub: null } : { ...step, state };
  });
}

/** "Paid to" choices: the Deal's ticket batch suppliers first, then the other active flight suppliers. */
function payeesOf(money: FlightMoney | null, suppliers: FlightSupplierOption[]): PaymentMadePayeeOption[] {
  const out: PaymentMadePayeeOption[] = [];
  const seen = new Set<string>();
  for (const b of money?.batches ?? []) {
    if (!seen.has(b.supplierId)) {
      seen.add(b.supplierId);
      out.push({ id: b.supplierId, name: b.supplierName });
    }
  }
  for (const s of suppliers) {
    if (s.status !== 'archived' && !seen.has(s.supplierId)) {
      seen.add(s.supplierId);
      out.push({ id: s.supplierId, name: s.name });
    }
  }
  return out;
}

/**
 * The tracker steps as in-page links (shared JumpLinks): a jump opens a folded
 * block and moves focus to it; the current step is marked aria-current="step".
 */
function StepJumpLinks({ links }: { links: Array<{ step: ShownStep; targetId: string }> }) {
  return (
    <JumpLinks
      label="Flight steps on this page"
      className="mb-0"
      links={links.map(({ step, targetId }) => ({
        targetId,
        current: step.state === 'current',
        label: (
          <>
            {PROGRESS_LABEL[step.key]}
            {step.state === 'done' ? <span className="font-normal text-quiet"> ({step.doneWord ?? 'done'})</span> : <span className="sr-only">, {STEP_STATE_TEXT[step.state]}</span>}
          </>
        ),
      }))}
    />
  );
}

/**
 * PA item 24: the fare breakup and supplier invoices as one line, always folded unless `open` (native
 * <details>, no script, no height animation). The card inside keeps its id `cost-payment`.
 */
function FareFold({ open, children }: { open: boolean; children: React.ReactNode }) {
  return (
    <details id={FARE_FOLD_ID} className="group/fold flex flex-col" data-slot="fold" open={open || undefined}>
      <summary
        className={cn(
          'flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2.5 gap-y-1 rounded-card border border-line bg-card px-4.5 py-2.5 font-medium text-ink shadow-card hover:bg-wash [&::-webkit-details-marker]:hidden',
          focusRing,
          'focus-visible:-outline-offset-2',
        )}
      >
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-quiet group-open/fold:rotate-90" />
        <span className="min-w-0 flex-1">{FARE_FOLD_TITLE}</span>
        <span className="sr-only">. Show details</span>
      </summary>
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </details>
  );
}

/** A finished step as one line; its blocks open below it (native <details>, no script, no height animation). */
function StepFold({ id, title, step, children }: { id: string; title: string; step: ShownStep; children: React.ReactNode }) {
  return (
    <details id={id} className="group/fold flex flex-col" data-slot="fold">
      <summary
        className={cn(
          'flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2.5 gap-y-1 rounded-card border border-line bg-card px-4.5 py-2.5 font-medium text-ink shadow-card hover:bg-wash [&::-webkit-details-marker]:hidden',
          focusRing,
          'focus-visible:-outline-offset-2',
        )}
      >
        <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-quiet group-open/fold:rotate-90" />
        <span className="min-w-0 flex-1">{title}</span>
        <span className="text-sm font-normal text-quiet">
          {PROGRESS_LABEL[step.key]}: {step.doneWord ?? 'done'}{step.sub ? ` · ${step.sub}` : ''}
          <span className="sr-only">. Show details</span>
        </span>
      </summary>
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </details>
  );
}

export function FlightWorkTab({
  ws,
  actions,
  money,
  suppliers,
  paymentsMade,
  eTicketBase,
  focusTaskId,
  approvalSets,
}: {
  approvalSets?: FareApprovalSet[];
  ws: FlightWorkspace;
  actions: FlightWorkActions;
  money: FlightMoney | null | 'error';
  suppliers: FlightSupplierOption[];
  /** DC3: the shared "Payments made" card (data and actions). Absent = no card (nothing loaded it). */
  paymentsMade?: FlightPaymentsMade;
  eTicketBase?: string;
  focusTaskId: string | null;
}) {
  const working = ws.canWork && ws.status.code !== 'done';
  const anyChanged = ws.flights.some((f) => f.bookingChanged);
  const deciderWord = 'Sales';
  const moneyOk = money && money !== 'error' ? money : null;
  const flights = focusTaskId ? [...ws.flights].sort((a, b) => (a.taskId === focusTaskId ? -1 : b.taskId === focusTaskId ? 1 : 0)) : ws.flights;
  const progress = progressWithPaymentsMade(ws, paymentsMade);
  const stepOf = (key: ProgressKey) => progress.find((p) => p.key === key);
  const ticketsStep = stepOf('tickets');
  // O9: fold only what nobody needs any more. PA item 24: the fare payment is recorded inside "Finish this
  // flight" (never folded); the fare breakup and supplier invoices are always one folded line unless they need a look.
  const flightsWaiting = ws.flights.some((f) => f.bookingChanged || f.changes.some((c) => c.status === 'pending' || c.needsAck));
  const foldItinerary = ticketsStep?.state === 'done' && !flightsWaiting && !focusTaskId;
  const firstChanges = flights.find((f) => f.changes.some((c) => c.status === 'pending' || c.status === 'rejected' || c.needsAck || c.status === 'approved'));
  const target: Partial<Record<ProgressKey, string>> = {
    approvals: foldItinerary ? 'step-itinerary' : firstChanges ? `changes-${firstChanges.taskId}` : working ? 'confirm-tickets' : undefined,
    tickets: working && ticketsStep?.state !== 'done' ? 'confirm-tickets' : 'tickets',
    payment: paymentsMade ? PAYMENTS_MADE_ID : 'cost-payment',
    etickets: 'finish',
    done: 'finish',
  };
  const links = ws.assignee.name || ws.assignee.isYou ? progress.flatMap((step) => (target[step.key] ? [{ step, targetId: target[step.key]! }] : [])) : [];
  const flightBlocks = flights.map((f) => {
    const blocked = f.bookingChanged ? FLIGHT_TEXT.reviewFirst : null;
    return (
      <div key={f.taskId} id={`flight-${f.taskId}`} className="flex flex-col gap-4">
        {f.bookingChanged ? <BookingChangedCard f={f} diff={f.bookingChanged} canWork={working} action={actions.applyBookingChange} /> : null}
        {f.entryMode === 'screenshot' && (working || f.sectors.length > 0) ? (
          <ScreenshotSectorsCard f={f} canWork={working} blockedReason={blocked} action={actions.saveScreenshotSectors} />
        ) : null}
        <ItineraryCard f={f} dealKind={ws.dealKind} canWork={working} blockedReason={blocked} actions={actions} deciderWord={deciderWord} />
        <ChangesCard f={f} dealKind={ws.dealKind} canWork={working} actions={actions} />
      </div>
    );
  });
  const costCard = <CostAndPaymentCard money={money} canUploadInvoice={ws.assignee.isYou} dealId={ws.dealId} actions={actions} />;
  const firstTaskId = ws.flights[0]?.taskId;
  // The "Fare payment" title comes from the contracts module, not finish.tsx: this is a server module and
  // finish.tsx is a client module, whose non-component exports reach the server only as client references.
  const paymentsCard =
    paymentsMade && firstTaskId ? (
      <PaymentsMadeCard
        id={PAYMENTS_MADE_ID}
        embedded
        title={PA_FLIGHT_TEXT.farePayment}
        taskId={firstTaskId}
        data={paymentsMade.data}
        agreedLabel="Approved budget"
        context={`Flights · ${ws.dealReference}`}
        payees={payeesOf(moneyOk, suppliers)}
        defaultSupplierId={moneyOk?.batches[0]?.supplierId ?? null}
        flightBatches={moneyOk?.batches.map((b) => ({ id: b.batchId, label: `Batch ${b.batchNo} · ${b.supplierName}` }))}
        actions={paymentsMade.actions}
        viewerHolds={ws.assignee.isYou}
      />
    ) : null;
  return (
    <SelectionProvider>
      <div className="flex flex-col gap-5" id="itinerary" tabIndex={-1}>
        <StepJumpLinks links={links} />
        {/* Accounts phase 2 (contract 7.4 C9): the trip-cancelled charges come first while they are open. */}
        {cancelledBatches(money).length > 0 ? <FlightTripCancelledCard money={money} dealId={ws.dealId} action={actions.setCancellationCharge} /> : null}
        {ws.assignee.name || ws.assignee.isYou ? null : (
          <p className="m-0 text-copy">The itinerary opens for work after a Flight colleague takes these flights.</p>
        )}
        {foldItinerary && ticketsStep ? (
          <StepFold id="step-itinerary" title="Itinerary and flight changes" step={ticketsStep}>
            {flightBlocks}
          </StepFold>
        ) : (
          flightBlocks
        )}
        {working ? (
          <ConfirmTicketsBar ws={ws} actions={actions} suppliers={suppliers} approvals={moneyOk?.approvals ?? []} approvalSets={approvalSets} blockedReason={anyChanged ? FLIGHT_TEXT.reviewFirst : marginsBlocked(moneyOk) ? MARGINS_BLOCKED_TEXT : null} />
        ) : null}
        <ConfirmedTicketsCard ws={ws} actions={actions} />
        <FareFold open={fareFoldOpen(money)}>{costCard}</FareFold>
        {working && actions.suppliers ? <FlightSuppliersCard suppliers={suppliers} actions={actions.suppliers} /> : null}
        <FinishCard
          ws={ws}
          actions={actions}
          eTicketBase={eTicketBase}
          paymentTarget={paymentsMade ? PAYMENTS_MADE_ID : 'cost-payment'}
          payment={paymentsCard}
        />
      </div>
    </SelectionProvider>
  );
}
