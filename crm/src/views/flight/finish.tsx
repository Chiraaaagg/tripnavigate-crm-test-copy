'use client';

import { CheckCheck, FileCheck } from 'lucide-react';
import { useId, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { StatItem, StatList } from '@/components/ui/stat-card';
import { PA_FLIGHT_TEXT } from '@/modules/payment-approval/contracts';
import { Submit, type UiResult } from '@/views/accounts/supplier-forms';
import { formatIst } from '../deal-labels';
import { FF, type FlightWorkActions } from './actions';
import { bySchedule, flightLabel, plural, routeText, shortDate, sizeText } from './format';
import { ActionForm, messageOf } from './kit';
import { DONE_CHECKLIST, FLIGHT_TEXT } from './labels';
import type { FlightWorkspace } from './types';

/*
 * Finish this flight (contract 7 and 11.1; prototype finishCard FV:1588,
 * flightChecklist FV:771, fv-done FV:2471): stats, the server's checklist
 * (each open item says why, in words), e-ticket upload, and "Mark flight
 * done" (enabled only when the server reports no open item) with a
 * confirmation dialog listing flights (date-sorted, airline code once, no
 * sector numbers), PNRs and the ticket count. The text never claims costs
 * are locked (fixes FV:2480).
 *
 * Declutter DC3 (fixes-desks, Flight desk; prototype finishCard, 3 December
 * 2026): the "Before you mark it done" checklist with its progress bar is one
 * line under the button, "Still to do: tickets, e-tickets, fare payment.";
 * each word is a link that jumps to its field. The button still blocks:
 * pressing it while something is open shows "The flight cannot be marked done
 * yet." with every open item and why, and the database refuses with the full
 * list too. No card description while work is open (the dialog keeps its text).
 *
 * Payment approval batch, item 24 (owner, 16 December 2026; contract batch 3
 * section 8.5): the fare payment is recorded inside this card. From lg the
 * card has two columns: "Ticket details" (the three figures and the
 * e-tickets) and "Fare payment" (the shared Payments made section, passed in
 * as `payment`). Below both, full width: the "Still to do" line and "Mark
 * flight done". Recording a payment and marking done stay two presses.
 */

const E_TICKET_ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp';

/** DC3 (fixes-desks): the title when "Mark flight done" cannot go ahead (the press while items are open, or a refusal). */
export const FINISH_BLOCKED_TITLE = 'The flight cannot be marked done yet.';

/** PA item 24 (contract batch 3, 8.5): the headings of the two columns and the open-item line of a missing fare payment. */
export const FINISH_TEXT = {
  ticketDetails: PA_FLIGHT_TEXT.ticketDetails,
  farePayment: PA_FLIGHT_TEXT.farePayment,
} as const;
export const FARE_PAYMENT_WHY = PA_FLIGHT_TEXT.whyPayment;

function whyTexts(ws: FlightWorkspace): Record<string, string> {
  const flights = ws.flights;
  const name = (seq: number) => flights.flatMap((f) => f.travellers).find((t) => t.seq === seq)?.fullName ?? `Traveller ${seq}`;
  const pendingPairs = flights.flatMap((f) =>
    f.sectors
      .filter((s) => s.displayState === 'active')
      .flatMap((s) => s.travellers.filter((t) => !t.ticket && !t.held).map((t) => `${name(t.seq)} on ${flightLabel(s.airline, s.flightNo)} ${routeText(s.from, s.to)}`)),
  );
  const without = flights.flatMap((f) => f.travellers.filter((t) => !f.sectors.some((s) => (s.displayState === 'active' || s.displayState === 'pending') && s.travellers.some((x) => x.seq === t.seq))).map((t) => `${t.fullName} (${f.title})`));
  const pending = flights.flatMap((f) => f.changes.filter((c) => c.status === 'pending'));
  const changedNames = flights.flatMap((f) => f.sectors.flatMap((s) => s.travellers.filter((t) => t.ticket?.travellerChanged).map((t) => name(t.seq))));
  return {
    booking_changed: `Sales sent a new booking for ${flights.filter((f) => f.bookingChanged).map((f) => f.title).join(', ') || 'a flight'}. Review it.`,
    travellers_unnamed: `${plural(flights.reduce((n, f) => n + f.unnamedCount, 0), 'traveller')} not named yet. Sales has been told.`,
    traveller_without_flight: `Not on a flight yet: ${without.join(', ') || 'a traveller'}.`,
    change_pending: pending.length ? pending.map((c) => `${c.deciderKind === 'flight_owner' ? 'You' : (c.deciderName ?? (c.deciderKind === 'sales_owner' ? 'Sales' : 'The Manager'))} still has to decide change ${c.changeNo}`).join('; ') + '.' : 'A change is waiting for a decision.',
    tickets_pending: pendingPairs.length ? `Still pending: ${pendingPairs.slice(0, 6).join(', ')}${pendingPairs.length > 6 ? ` and ${pendingPairs.length - 6} more` : ''}.` : 'Every flight needs its travellers ticketed.',
    traveller_changed: `${[...new Set(changedNames)].join(', ') || 'A traveller'} changed in the booking after ticketing. Correct the ticket.`,
    fare_approval_pending: 'The Manager still has to approve the fares.',
    // DC3: one payment made on the Deal counts. PA item 24: it is recorded under "Fare payment" in this card.
    payment_missing: FARE_PAYMENT_WHY,
    payment_returned: FARE_PAYMENT_WHY,
    eticket_missing: 'Attach the issued e-tickets.',
  };
}

/** The short word for each open item on the "Still to do" line (fixes-desks: "Still to do: PNR, e-ticket, fare payment."). */
const TODO_WORD: Record<string, string> = {
  booking_changed: 'booking change',
  travellers_unnamed: 'traveller names',
  traveller_without_flight: 'travellers without a flight',
  change_pending: 'change decision',
  tickets_pending: 'tickets',
  traveller_changed: 'ticket names',
  fare_approval_pending: 'fare approval',
  payment_missing: 'fare payment',
  payment_returned: 'fare payment',
  eticket_missing: 'e-tickets',
};

const TARGET: Record<string, string> = {
  booking_changed: 'itinerary',
  travellers_unnamed: 'itinerary',
  traveller_without_flight: 'itinerary',
  change_pending: 'itinerary',
  tickets_pending: 'confirm-tickets-heading',
  traveller_changed: 'tickets',
  fare_approval_pending: 'confirm-tickets-heading',
  payment_missing: 'cost-payment',
  payment_returned: 'cost-payment',
  eticket_missing: 'eticket',
};

/**
 * Jump to a field: open a folded step that holds it, scroll to it and move
 * focus there (a card or heading without its own focus gets tabindex -1).
 */
function jumpTo(id: string) {
  const el = document.getElementById(id);
  if (!(el instanceof HTMLElement)) return;
  const fold = el.closest('details');
  if (fold && !fold.open) fold.open = true;
  if (!el.hasAttribute('tabindex') && !/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) el.setAttribute('tabindex', '-1');
  el.scrollIntoView({ block: 'start' });
  el.focus({ preventScroll: true });
}

export interface OpenItem {
  token: string;
  label: string;
  word: string;
  why: string;
  target: string;
}

export function FinishCard({
  ws,
  actions,
  eTicketBase,
  paymentTarget = 'cost-payment',
  payment,
}: {
  ws: FlightWorkspace;
  actions: FlightWorkActions;
  eTicketBase?: string;
  /** DC3: where "fare payment" jumps (the Payments made card when it is shown). */
  paymentTarget?: string;
  /** PA item 24: the embedded Payments made section ("Fare payment"), shown beside the ticket details from lg. */
  payment?: ReactNode;
}) {
  const done = ws.status.code === 'done';
  const confirmed = ws.flights.reduce((n, f) => n + f.status.confirmed, 0);
  const required = ws.flights.reduce((n, f) => n + f.status.required, 0);
  const why = whyTexts(ws);
  const target = (token: string) => (token === 'payment_missing' || token === 'payment_returned' ? paymentTarget : (TARGET[token] ?? 'itinerary'));
  const openItems: OpenItem[] = DONE_CHECKLIST.filter((i) => ws.doneIssues.includes(i.token)).map((i) => ({
    token: i.token,
    label: i.label,
    word: TODO_WORD[i.token] ?? i.label.toLowerCase(),
    why: why[i.token] ?? '',
    target: target(i.token),
  }));
  return (
    <Card id="finish" tabIndex={-1}>
      <section aria-labelledby="finish-heading">
        <CardHeader>
          <div className="min-w-0">
            <CardTitle id="finish-heading">Finish this flight</CardTitle>
            {done ? <CardDescription>Done · ticket issued.</CardDescription> : null}
          </div>
        </CardHeader>
        <CardBody className="flex flex-col gap-5">
          <div className={payment ? 'grid grid-cols-1 gap-5 lg:grid-cols-2 lg:gap-6' : 'flex flex-col'} data-slot="finish-columns">
            <section aria-labelledby="finish-tickets-heading" className="flex min-w-0 flex-col gap-4">
              <h3 id="finish-tickets-heading" className="m-0 text-base font-semibold text-ink">
                {FINISH_TEXT.ticketDetails}
              </h3>
              <StatList>
                <StatItem label="Tickets confirmed" value={String(confirmed)} />
                <StatItem label="Tickets pending" value={String(Math.max(0, required - confirmed))} />
                <StatItem label="E-tickets attached" value={String(ws.eTickets.length)} />
              </StatList>
              <ETicketSection ws={ws} actions={actions} eTicketBase={eTicketBase} />
            </section>
            {payment ? <div className="min-w-0 border-t border-line pt-5 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-6">{payment}</div> : null}
          </div>
          {done ? (
            <Notice tone="success" title="Done · ticket issued">
              <p>
                {ws.completedAt ? `Marked done ${formatIst(ws.completedAt)}` : 'Marked done'}
                {ws.completedByName ? ` by ${ws.completedByName}` : ''}. Ticket details stay correctable with a reason.
              </p>
            </Notice>
          ) : ws.canWork ? (
            <MarkDone ws={ws} action={actions.complete} openItems={openItems} />
          ) : (
            <p className="m-0 text-sm text-quiet">The Flight colleague on these flights marks them done.</p>
          )}
        </CardBody>
      </section>
    </Card>
  );
}

function ETicketSection({ ws, actions, eTicketBase }: { ws: FlightWorkspace; actions: FlightWorkActions; eTicketBase?: string }) {
  const base = useId();
  const file = useRef<HTMLInputElement | null>(null);
  const [results, setResults] = useState<Array<{ name: string; state: UiResult }>>([]);
  const [pending, setPending] = useState(false);
  const target = ws.flights.find((f) => f.status.code !== 'done')?.taskId ?? ws.flights[0]?.taskId;
  const send = async () => {
    const files = Array.from(file.current?.files ?? []);
    if (!files.length || pending || !target) {
      if (!files.length) setResults([{ name: '', state: { ok: false, code: 'invalid_input', message: 'Choose one or more files first.' } }]);
      return;
    }
    setPending(true);
    const out: Array<{ name: string; state: UiResult }> = [];
    for (const f of files) {
      if (f.size > 4 * 1024 * 1024) {
        out.push({ name: f.name, state: { ok: false, code: 'invalid_input', message: 'Larger than 4 MB.' } });
        continue;
      }
      const fd = new FormData();
      fd.set(FF.taskId, target);
      fd.set(FF.kind, 'e_ticket');
      fd.set(FF.file, f);
      fd.set(FF.requestId, crypto.randomUUID());
      try {
        out.push({ name: f.name, state: await actions.uploadFile(null as never, fd) });
      } catch {
        out.push({ name: f.name, state: { ok: false, code: 'unexpected', message: FLIGHT_TEXT.unknownOutcome } });
      }
    }
    setResults(out);
    if (out.every((r) => r.state.ok) && file.current) file.current.value = '';
    setPending(false);
  };
  return (
    <section id="eticket" tabIndex={-1} aria-labelledby={`${base}-h`} className={cn('flex flex-col gap-2 rounded-card', focusRing)}>
      <h4 id={`${base}-h`} className="m-0 text-sm font-semibold text-ink">
        E-ticket documents
      </h4>
      {ws.eTickets.length ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
          {ws.eTickets.map((e) => (
            <li key={e.evidenceId} className="m-0 flex flex-wrap items-center gap-x-2 wrap-anywhere">
              <FileCheck aria-hidden="true" className="size-4 shrink-0 text-faint" />
              {eTicketBase ? (
                <a href={`${eTicketBase}/${e.evidenceId}`} className={cn('rounded-chip font-medium text-brand-strong underline underline-offset-4', focusRing)}>
                  {e.fileName}
                </a>
              ) : (
                <span className="font-medium">{e.fileName}</span>
              )}
              <span className="text-quiet">
                {sizeText(e.sizeBytes)} · {formatIst(e.storedAt)}
                {e.uploadedByName ? ` · ${e.uploadedByName}` : ''}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-0 text-sm text-quiet">No e-ticket attached yet.</p>
      )}
      {ws.canUploadETicket ? (
        <div className="flex flex-col gap-2">
          <label htmlFor={`${base}-file`} className="text-sm font-semibold text-ink">
            Attach e-tickets
          </label>
          <input id={`${base}-file`} ref={file} type="file" multiple accept={E_TICKET_ACCEPT} aria-describedby={`${base}-hint`} className="text-sm" />
          <p id={`${base}-hint`} className="m-0 text-sm text-quiet">
            One or more PDF, JPG, PNG or WebP files. Maximum 4 MB per file.
          </p>
          <div>
            <Button variant="secondary" size="sm" onClick={send} aria-disabled={pending || undefined}>
              {pending ? 'Attaching…' : 'Attach selected files'}
            </Button>
          </div>
          <div role="status" aria-live="polite">
            {results.length ? (
              <ul className="m-0 flex list-none flex-col gap-1 p-0 text-sm">
                {results.map((r, i) => (
                  <li key={i} className={r.state.ok ? 'text-ink' : 'font-medium text-status-danger'}>
                    {r.name ? `${r.name}: ` : ''}
                    {r.state.ok ? 'attached. Reload to see it in the list.' : messageOf(r.state)}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}

/** The word list "tickets, e-tickets and fare payment" (each word once, in checklist order). */
function uniqueWords(items: OpenItem[]): OpenItem[] {
  const seen = new Set<string>();
  return items.filter((i) => {
    if (seen.has(i.word)) return false;
    seen.add(i.word);
    return true;
  });
}

function MarkDone({ ws, action, openItems }: { ws: FlightWorkspace; action: FlightWorkActions['complete']; openItems: OpenItem[] }) {
  const base = useId();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const summary = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [showBlocked, setShowBlocked] = useState(false);
  const blocked = openItems.length > 0 || !ws.canComplete;
  const words = uniqueWords(openItems);
  const sectors = ws.flights.flatMap((f) => f.sectors.filter((s) => s.displayState === 'active')).sort(bySchedule);
  const pnrs = ws.ticketsByPnr.filter((g) => g.active).map((g) => g.airlinePnr);
  const tickets = ws.flights.reduce((n, f) => n + f.status.confirmed, 0);
  const expected = ws.flights.filter((f) => f.status.code !== 'done').map((f) => f.taskId);
  return (
    <div className="flex flex-col items-start gap-2">
      {blocked && showBlocked ? (
        <div ref={summary} tabIndex={-1} className="w-full outline-none" id={`${base}-blocked`}>
          <Notice tone="danger" role="alert" title={FINISH_BLOCKED_TITLE}>
            {openItems.length ? (
              <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
                {openItems.map((i) => (
                  <li key={i.token}>
                    {i.label}: {i.why}
                  </li>
                ))}
              </ul>
            ) : (
              <p>{plural(1, 'step')} is still open. Reload the page to see it.</p>
            )}
          </Notice>
        </div>
      ) : null}
      <Button
        ref={trigger}
        variant="primary"
        size="lg"
        aria-disabled={blocked ? 'true' : undefined}
        aria-describedby={`${base}-why`}
        onClick={(e) => {
          if (blocked) {
            // The button stays focusable and says what is missing (no silent disabled button).
            e.preventDefault();
            setShowBlocked(true);
            requestAnimationFrame(() => summary.current?.focus());
            return;
          }
          setOpen(true);
        }}
      >
        <CheckCheck aria-hidden="true" />
        Mark flight done
      </Button>
      {words.length ? (
        <p id={`${base}-why`} className="m-0 text-sm text-copy">
          Still to do:{' '}
          {words.map((i, n) => (
            <span key={i.token}>
              <a
                href={`#${i.target}`}
                className={cn('rounded-chip font-medium text-brand-strong underline underline-offset-4 hover:text-brand-deep', focusRing)}
                onClick={(e) => {
                  e.preventDefault();
                  jumpTo(i.target);
                }}
              >
                {i.word}
              </a>
              {n < words.length - 2 ? ', ' : n === words.length - 2 ? ' and ' : '.'}
            </span>
          ))}
        </p>
      ) : (
        <p id={`${base}-why`} className="m-0 text-sm text-quiet">
          {FLIGHT_TEXT.doneDialog}
        </p>
      )}
      <Dialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) requestAnimationFrame(() => trigger.current?.focus());
        }}
      >
        <DialogContent
          aria-describedby={`${base}-desc`}
          onOpenAutoFocus={(e) => {
            // Never start on the irreversible button: start on Cancel.
            e.preventDefault();
            document.getElementById(`${base}-cancel`)?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Mark the flight done?</DialogTitle>
            <DialogDescription id={`${base}-desc`}>{FLIGHT_TEXT.doneDialog}</DialogDescription>
          </DialogHeader>
          <ActionForm
            action={action}
            fields={{ [FF.dealId]: ws.dealId, [FF.expectedTaskIds]: expected.join(',') }}
            label="Mark flight done"
            className="flex flex-col"
            // FlightResult adds ": " after the title.
            failTitle={FINISH_BLOCKED_TITLE.replace(/\.$/, '')}
            onDone={() => setOpen(false)}
          >
            <DialogBody className="flex flex-col gap-3 text-sm">
              <p className="m-0">Deal {ws.dealReference}</p>
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {sectors.map((s) => (
                  <li key={s.sectorId}>
                    {shortDate(s.departDate)} · {flightLabel(s.airline, s.flightNo)} · {routeText(s.from, s.to)}
                  </li>
                ))}
              </ul>
              <p className="m-0">
                {pnrs.length ? `PNR ${pnrs.join(', ')}` : 'No PNR'} · {plural(tickets, 'ticket')}
              </p>
            </DialogBody>
            <DialogFooter>
              <DialogClose asChild>
                <Button id={`${base}-cancel`} variant="secondary">
                  Cancel
                </Button>
              </DialogClose>
              <Submit label="Mark flight done" pendingLabel="Saving…" />
            </DialogFooter>
          </ActionForm>
        </DialogContent>
      </Dialog>
    </div>
  );
}
