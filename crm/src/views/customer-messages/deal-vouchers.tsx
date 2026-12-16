'use client';

import { FileCheck, Hotel, Send } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { Notice } from '@/components/ui/notice';
import { VOUCHER_SEND_TEXT, type DealHotelVoucherRow, type DealHotelVouchers, type DealHotelVoucherSendResult, type HvGateCode } from '@/modules/customer-messages/contracts';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { BlockedButton } from '@/views/accounts-desk/acc2-kit';
import { DeskDialog, type DeskResult } from '@/views/accounts-desk/desk-kit';
import { CHANNEL_LABEL, SEND_STATE_WORD } from './labels';
import type { ChannelSendState } from './types';

/*
 * Deal page, Documents tab: "Hotel vouchers" (issues batch 6, contract 10.3;
 * owner Q11 b, 16 December 2026). Each hotel of the Deal with whether
 * Purchase has made its voucher available, a link to open the file, and the
 * e-mail and WhatsApp state of the voucher message. One "Send to customer"
 * sends every voucher that is ready and not sent, after a confirmation. The
 * button is open only when the Deal is fully paid and every payment is
 * checked (the database gate, public.deal_hotel_vouchers `gate`); otherwise it
 * stays visible, aria-disabled, with one line saying why.
 *
 * With the `sales_sends_voucher` switch Off the card shows the files and their
 * message state only, no button. No amount is shown anywhere on this card.
 *
 * Pattern: the CRM's own Purchase voucher panel (file line, send state per
 * channel) and the Accounts desk dialog (one form, one request id renewed
 * only after a confirmed success, refusals keep the dialog open). 21st.dev
 * calls are recorded in DESIGN-NOTES.md.
 */

type VoucherHotel = DealHotelVoucherRow;

/** Why "Send to customer" is closed, per database gate code (contract 10.3). */
export const HV_GATE_TEXT: Record<HvGateCode, string> = {
  balance_due: 'Balance still due. The voucher can be sent when the Deal is fully paid.',
  payment_to_check: 'A payment is waiting for Accounts to check.',
  cheque_not_cleared: 'A cheque has not cleared yet.',
  not_approved: 'Accounts has not approved this package yet.',
  cancelled: 'This booking is being cancelled.',
};

export const HV_CARD_TEXT = {
  title: 'Hotel vouchers',
  button: 'Send to customer',
  confirmYes: 'Send',
  confirmNo: 'Not now',
  pending: 'Sending…',
  notUploaded: 'Purchase has not uploaded the voucher yet',
  notReady: 'Purchase has uploaded the voucher and is still checking it',
  allSent: 'Every voucher that is ready has been sent.',
  /*
   * Closed reasons the contract has no line for (review M3; plain words for the owner's picture review). The read
   * lists only vouchers Purchase marked ready, so "not uploaded" and "uploaded, still being checked" look the same
   * here: the line is true for both.
   */
  noneReady: 'Purchase has not marked a voucher ready yet.',
  sendFailed: 'The last send failed. Use “Send again” on the Messages to customer card.',
  reopened: 'Purchase reopened this hotel booking. The voucher can be sent once the supplier confirms it again.',
  notSender: 'Only the Deal’s Sales person or the branch Manager sends vouchers.',
  messageOff: 'The hotel voucher message is switched Off in Settings. Nothing was sent.',
  alreadySent: 'These vouchers were already sent. Nothing was sent again. “Send again” is on the Messages to customer card.',
  // Nothing went out (migration 20261221000300 reasons; owner's picture review list).
  notDeliverable: VOUCHER_SEND_TEXT.not_deliverable,
  notQueued: VOUCHER_SEND_TEXT.failed,
  queued: 'Queued for the customer. The state of each voucher shows below.',
  quietHours: 'Queued. It goes out at 8:00 in the morning.',
  loadError: 'The hotel vouchers could not be loaded just now. Nothing was changed. Reload the page.',
  open: 'Open',
} as const;

/** "Send 2 hotel vouchers to the customer by e-mail and WhatsApp?" */
export function hvConfirmTitle(n: number): string {
  return `Send ${n} hotel ${n === 1 ? 'voucher' : 'vouchers'} to the customer by e-mail and WhatsApp?`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function ymd(iso: string | null | undefined): { y: number; m: number; d: number } | null {
  const hit = iso ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null;
  if (!hit) return null;
  const m = Number(hit[2]);
  if (m < 1 || m > 12) return null;
  return { y: Number(hit[1]), m, d: Number(hit[3]) };
}

/** "20 to 22 Dec", "30 Dec to 2 Jan", "20 Dec" (check-out unknown), or null. */
export function stayText(checkIn: string | null | undefined, checkOut: string | null | undefined): string | null {
  const a = ymd(checkIn);
  const b = ymd(checkOut);
  if (!a) return null;
  const aText = `${a.d} ${MONTHS[a.m - 1]}`;
  if (!b) return aText;
  if (a.y === b.y && a.m === b.m) return `${a.d} to ${b.d} ${MONTHS[b.m - 1]}`;
  return `${aText} to ${b.d} ${MONTHS[b.m - 1]}`;
}

const DAY = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Kolkata' });

/**
 * "Sent by e-mail on 19 Dec, 10:42" (contract 10.3), from the optional
 * `sentAt` of the read (lead note, 17 December 2026: implementer A adds it to
 * each hotel row). Null when the read has no time, so the line is left out.
 */
export function sentLine(sentAt: string | null | undefined, emailState: ChannelSendState): string | null {
  if (!sentAt) return null;
  const t = Date.parse(sentAt);
  if (Number.isNaN(t)) return null;
  const when = `${DAY.format(t)}, ${TIME.format(t)}`;
  return emailState === 'sent' ? `Sent by e-mail on ${when}` : `Sent on ${when}`;
}

/** "18 Dec" for a timestamp, in India time. */
export function dayMonthText(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : DAY.format(t);
}

/** A channel state from the read (the words of authz.cmsg_send_state), as text or as `{ state }`. */
export function channelState(v: ChannelSendState | { state: ChannelSendState } | null | undefined): ChannelSendState {
  if (!v) return 'not_sent';
  return typeof v === 'string' ? v : v.state;
}

const STARTED: readonly ChannelSendState[] = ['waiting', 'sent', 'failed'];

/** The voucher of this hotel is ready, its task is confirmed, and no message has gone or is waiting. */
export function voucherSendable(h: Pick<VoucherHotel, 'voucher' | 'message' | 'taskStatus'>): boolean {
  if (!h.voucher?.readyAt) return false;
  if (h.taskStatus !== 'supplier_confirmed' && h.taskStatus !== 'completed') return false;
  if (!h.message) return true;
  return !STARTED.includes(channelState(h.message.email)) && !STARTED.includes(channelState(h.message.whatsapp));
}

/** Quiet hours 21:00 to 08:00 India time (authz.cmsg_not_before): a voucher queued now waits for 8:00. */
export function inQuietHours(now: Date): boolean {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).format(now));
  return hour >= 21 || hour < 8;
}

/** A ready voucher whose message could not be sent on a channel (not sendable again here; "Send again" is elsewhere). */
function sendFailed(h: Pick<VoucherHotel, 'voucher' | 'message'>): boolean {
  return Boolean(h.voucher?.readyAt) && (channelState(h.message?.email) === 'failed' || channelState(h.message?.whatsapp) === 'failed');
}

/** A ready voucher never sent whose hotel task is no longer supplier confirmed (Purchase reopened it). */
function waitsForConfirmation(h: Pick<VoucherHotel, 'voucher' | 'message' | 'taskStatus'>): boolean {
  if (!h.voucher?.readyAt || h.taskStatus === 'supplier_confirmed' || h.taskStatus === 'completed') return false;
  return !STARTED.includes(channelState(h.message?.email)) && !STARTED.includes(channelState(h.message?.whatsapp));
}

/**
 * Why the button is closed, or null when it may be pressed. Switch Off: no button at all (undefined). After the
 * sender and gate checks (review M3): a failed send, a voucher waiting for the supplier's confirmation again,
 * no voucher marked ready, then everything ready already sent.
 */
export function hvClosedReason(data: Pick<DealHotelVouchers, 'switchOn' | 'canSend' | 'gate' | 'hotels'>): string | null | undefined {
  if (!data.switchOn) return undefined;
  if (!data.canSend) return HV_CARD_TEXT.notSender;
  if (data.gate) return HV_GATE_TEXT[data.gate] ?? HV_GATE_TEXT.not_approved;
  if (data.hotels.some(voucherSendable)) return null;
  if (data.hotels.some(sendFailed)) return HV_CARD_TEXT.sendFailed;
  if (data.hotels.some(waitsForConfirmation)) return HV_CARD_TEXT.reopened;
  if (data.hotels.every((h) => !h.voucher?.readyAt)) return HV_CARD_TEXT.noneReady;
  return HV_CARD_TEXT.allSent;
}

type SendOutcome = Partial<DealHotelVoucherSendResult>;

/** The line shown after a confirmed send (contract 10.3), from the command's result. */
export function hvOutcomeLine(data: unknown, now: Date): { tone: 'success' | 'warning'; text: string } {
  const r = (data && typeof data === 'object' ? data : {}) as SendOutcome;
  // "Queued" only when a message was really queued (skipped and stopped rows are not counted in `queued`).
  const queued = typeof r.queued === 'number' ? r.queued : r.outcome === 'queued' ? 1 : 0;
  if (queued > 0) return { tone: 'success', text: inQuietHours(now) ? HV_CARD_TEXT.quietHours : HV_CARD_TEXT.queued };
  if (r.reason === 'message_off') return { tone: 'warning', text: HV_CARD_TEXT.messageOff };
  if (r.reason === 'not_deliverable') return { tone: 'warning', text: HV_CARD_TEXT.notDeliverable };
  if (r.reason === 'failed') return { tone: 'warning', text: HV_CARD_TEXT.notQueued };
  return { tone: 'warning', text: HV_CARD_TEXT.alreadySent };
}

function ChannelLine({ message }: { message: VoucherHotel['message'] }) {
  const rows: [string, ChannelSendState][] = [
    [CHANNEL_LABEL.email, channelState(message?.email)],
    [CHANNEL_LABEL.whatsapp, channelState(message?.whatsapp)],
  ];
  return (
    <dl className="m-0 flex flex-wrap gap-x-4 gap-y-2" aria-label="Sent to the customer">
      {rows.map(([label, state]) => (
        <div key={label} className="flex items-center gap-2">
          <dt className="text-sm text-quiet">{label}</dt>
          <dd className="m-0">
            <StatusBadge tone={SEND_STATE_WORD[state].tone}>{SEND_STATE_WORD[state].label}</StatusBadge>
          </dd>
        </div>
      ))}
    </dl>
  );
}

function HotelRow({ hotel, fileHrefBase }: { hotel: VoucherHotel; fileHrefBase: string | null }) {
  const stay = stayText(hotel.checkIn, hotel.checkOut);
  const v = hotel.voucher;
  const readyOn = dayMonthText(v?.readyAt);
  return (
    <li className="m-0 flex flex-col gap-2 py-3 first:pt-0 last:pb-0" data-item-no={hotel.itemNo}>
      <p className="m-0 font-semibold wrap-anywhere text-ink">
        {hotel.hotelName || `Hotel ${hotel.itemNo}`}
        {stay ? <span className="font-normal text-quiet"> · {stay}</span> : null}
      </p>
      {v?.readyAt ? (
        <>
          <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <FileCheck aria-hidden="true" className="size-4 shrink-0 text-faint" />
            <span className="text-copy">Voucher marked ready by Purchase{readyOn ? ` on ${readyOn}` : ''}</span>
            {fileHrefBase ? (
              <a href={`${fileHrefBase}${v.evidenceId}`} target="_blank" rel="noopener noreferrer" className={cn('font-semibold text-brand-strong underline underline-offset-4', focusRing)}>
                {HV_CARD_TEXT.open}
                <span className="sr-only">
                  {' '}
                  {v.fileName} (opens in a new tab)
                </span>
              </a>
            ) : null}
          </p>
          {(() => {
            const line = sentLine(hotel.sentAt, channelState(hotel.message?.email));
            return line ? <p className="m-0 text-sm text-copy">{line}</p> : null;
          })()}
          <ChannelLine message={hotel.message} />
        </>
      ) : (
        <p className="m-0 text-sm text-quiet">{v ? HV_CARD_TEXT.notReady : HV_CARD_TEXT.notUploaded}</p>
      )}
    </li>
  );
}

export function DealHotelVouchersCard({
  dealId,
  data,
  action,
  fileHrefBase = null,
  preview,
}: {
  dealId: string;
  /** public.deal_hotel_vouchers; null = not for this reader (the card is hidden). */
  data: DealHotelVouchers | null | 'error';
  /** sendDealHotelVouchersAction. FormData: dealId, evidenceIds (one entry per file), requestId. */
  action: DecisionAction | null;
  /** Where "Open" points, followed by the evidence id; null hides the link. */
  fileHrefBase?: string | null;
  /** Preview gallery: start with the dialog open, a refusal in it, or a result line. */
  preview?: { open?: boolean; state?: DeskResult | null; done?: { data: unknown; at: string } };
}) {
  const [open, setOpen] = useState(preview?.open ?? false);
  const [done, setDone] = useState<{ data: unknown; at: Date } | null>(preview?.done ? { data: preview.done.data, at: new Date(preview.done.at) } : null);
  const opener = useRef<HTMLButtonElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  if (data === null) return null;
  if (data === 'error') {
    return (
      <VoucherCard description="Could not load">
        <Notice tone="warning" role="status">
          <p>{HV_CARD_TEXT.loadError}</p>
        </Notice>
      </VoucherCard>
    );
  }
  if (data.hotels.length === 0) return null;
  const sendable = data.hotels.filter(voucherSendable);
  const closed = hvClosedReason(data);
  const ready = data.hotels.filter((h) => h.voucher?.readyAt).length;
  const outcome = done ? hvOutcomeLine(done.data, done.at) : null;
  return (
    <VoucherCard description={`${ready} of ${data.hotels.length} ${data.hotels.length === 1 ? 'voucher' : 'vouchers'} ready`}>
      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0" aria-label="Hotels of this Deal">
        {data.hotels.map((h) => (
          <HotelRow key={h.taskId} hotel={h} fileHrefBase={fileHrefBase} />
        ))}
      </ul>
      {closed === undefined ? null : closed !== null || !action ? (
        <BlockedButton label={HV_CARD_TEXT.button} reason={closed ?? 'Not available to you.'} variant="primary" />
      ) : (
        <span className="inline-flex max-w-full flex-col items-start gap-2">
          <Button ref={opener} type="button" variant="primary" size="sm" className="h-auto min-h-8 max-w-full py-1 whitespace-normal text-left" aria-haspopup="dialog" onClick={() => setOpen(true)}>
            <Send aria-hidden="true" />
            {HV_CARD_TEXT.button}
          </Button>
          {open ? (
            <DeskDialog
              open={open}
              onOpenChange={setOpen}
              title={hvConfirmTitle(sendable.length)}
              description={
                <>
                  {sendable.map((h) => h.hotelName || `Hotel ${h.itemNo}`).join(', ')}. The customer gets the file Purchase uploaded.
                </>
              }
              primaryLabel={HV_CARD_TEXT.confirmYes}
              pendingLabel={HV_CARD_TEXT.pending}
              cancelLabel={HV_CARD_TEXT.confirmNo}
              action={action}
              initialState={preview?.state ?? null}
              returnFocus={opener}
              onDone={(r) => {
                setOpen(false);
                setDone({ data: r.ok ? (r as { data?: unknown }).data : null, at: new Date() });
                requestAnimationFrame(() => resultRef.current?.focus());
              }}
            >
              {({ requestId }) => (
                <>
                  <input type="hidden" name="dealId" value={dealId} />
                  {sendable.map((h) => (h.voucher ? <input key={h.voucher.evidenceId} type="hidden" name="evidenceIds" value={h.voucher.evidenceId} /> : null))}
                  <input type="hidden" name="requestId" value={requestId} />
                </>
              )}
            </DeskDialog>
          ) : null}
        </span>
      )}
      <div ref={resultRef} tabIndex={-1} className="outline-none" role="status">
        {outcome ? (
          <Notice tone={outcome.tone} role="none">
            <p>{outcome.text}</p>
          </Notice>
        ) : null}
      </div>
    </VoucherCard>
  );
}

function VoucherCard({ description, children }: { description: string; children: ReactNode }) {
  return (
    <Card id="hotel-vouchers">
      <section aria-labelledby="hotel-vouchers-heading">
        <CardHeader>
          <div className="min-w-0">
            <CardTitle id="hotel-vouchers-heading">{HV_CARD_TEXT.title}</CardTitle>
            <CardDescription>{description}</CardDescription>
          </div>
          <Hotel aria-hidden="true" className="size-4 text-faint" />
        </CardHeader>
        <CardBody className="flex flex-col gap-4">{children}</CardBody>
      </section>
    </Card>
  );
}
