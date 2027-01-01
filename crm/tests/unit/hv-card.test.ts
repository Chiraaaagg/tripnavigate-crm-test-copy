import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HV_GATE_CODES, NOT_READY_HINT_TEXT, VOUCHER_READY_TEXT, VOUCHER_SEND_TEXT, voucherSendMessage, type DealHotelVoucherRow, type DealHotelVouchers } from '@/modules/customer-messages/contracts';
import type { ServicePriceRow } from '@/modules/fulfilment/service-prices';
import {
  HV_CARD_TEXT,
  HV_GATE_TEXT,
  channelState,
  dayMonthText,
  hvClosedReason,
  hvConfirmTitle,
  hvOutcomeLine,
  inQuietHours,
  stayText,
  voucherSendable,
} from '@/views/customer-messages/deal-vouchers';
import { TYPE_WHEN } from '@/views/customer-messages/labels';
import { CustomerVoucherPanel, VOUCHER_PANEL_TEXT, voucherReadyNotSent } from '@/views/customer-messages/task-panels';
import type { TaskCustomerMessageStatus } from '@/views/customer-messages/types';
import { completedText } from '@/views/deal-workspace/completed-chip';
import { serviceShortName, servicePriceRowLabel, shownMarkupPaise } from '@/views/deal-workspace/service-prices-table';
import { DealHotelVoucherSendResultSchema } from '@/modules/customer-messages/dto';

/**
 * Issues batch 6, contract-batch6-billing.md 10.3 and 10.4 (frozen
 * 16 December 2026): the pure helpers behind the Deal page "Hotel vouchers"
 * card, the Purchase "Customer voucher" panel words per state of the
 * `sales_sends_voucher` switch, the read-only price-per-service table and the
 * "Completed" chip. Synthetic values only.
 */

const hotel = (over: Partial<DealHotelVoucherRow> = {}): DealHotelVoucherRow => ({
  taskId: 't1',
  itemNo: 1,
  hotelName: 'Sample Hill Resort, Mount Abu',
  checkIn: '2026-12-20',
  checkOut: '2026-12-22',
  taskStatus: 'supplier_confirmed',
  voucher: { evidenceId: 'e1', fileName: 'synthetic.pdf', readyAt: '2026-12-18T06:30:00Z', readyByName: 'Synthetic Purchase' },
  message: { email: 'not_sent', whatsapp: 'not_sent' },
  sentAt: null,
  ...over,
});
const card = (over: Partial<DealHotelVouchers> = {}): DealHotelVouchers => ({ switchOn: true, canSend: true, gate: null, hotels: [hotel()], ...over });

describe('Hotel vouchers card: frozen words (contract 10.3)', () => {
  it('has one closed-button reason per gate code, matching the database hint text', () => {
    expect(Object.keys(HV_GATE_TEXT).sort()).toEqual([...HV_GATE_CODES].sort());
    for (const code of HV_GATE_CODES) expect(HV_GATE_TEXT[code]).toBe(NOT_READY_HINT_TEXT[code]);
    expect(HV_GATE_TEXT.balance_due).toBe('Balance still due. The voucher can be sent when the Deal is fully paid.');
    expect(HV_GATE_TEXT.payment_to_check).toBe('A payment is waiting for Accounts to check.');
    expect(HV_GATE_TEXT.cheque_not_cleared).toBe('A cheque has not cleared yet.');
    expect(HV_GATE_TEXT.not_approved).toBe('Accounts has not approved this package yet.');
    expect(HV_GATE_TEXT.cancelled).toBe('This booking is being cancelled.');
  });

  it('uses the contract texts for the card, the dialog and the outcomes', () => {
    expect(HV_CARD_TEXT.title).toBe('Hotel vouchers');
    expect(HV_CARD_TEXT.button).toBe('Send to customer');
    expect(HV_CARD_TEXT.confirmYes).toBe('Send');
    expect(HV_CARD_TEXT.confirmNo).toBe('Not now');
    expect(HV_CARD_TEXT.notUploaded).toBe('Purchase has not uploaded the voucher yet');
    expect(HV_CARD_TEXT.messageOff).toBe('The hotel voucher message is switched Off in Settings. Nothing was sent.');
    expect(HV_CARD_TEXT.quietHours).toBe('Queued. It goes out at 8:00 in the morning.');
    expect(hvConfirmTitle(2)).toBe('Send 2 hotel vouchers to the customer by e-mail and WhatsApp?');
    expect(hvConfirmTitle(1)).toBe('Send 1 hotel voucher to the customer by e-mail and WhatsApp?');
  });

  it('carries no amount or money word', () => {
    const words = [...Object.values(HV_CARD_TEXT), ...Object.values(HV_GATE_TEXT).filter((t) => !t.startsWith('Balance'))].join(' ');
    // "Rs" as a word only: without the boundary the pattern matched the end of "vouchers " and "others ".
    expect(words).not.toMatch(/₹|\bRs\.?\s|selling|margin|markup|cost/i);
  });
});

describe('Hotel vouchers card: dates', () => {
  it('writes the stay as "20 to 22 Dec", across months and with no check-out', () => {
    expect(stayText('2026-12-20', '2026-12-22')).toBe('20 to 22 Dec');
    expect(stayText('2026-12-30', '2027-01-02')).toBe('30 Dec to 2 Jan');
    expect(stayText('2026-12-20', null)).toBe('20 Dec');
    expect(stayText(null, '2026-12-22')).toBeNull();
    expect(stayText('not a date', null)).toBeNull();
  });

  it('writes the ready day in India time', () => {
    expect(dayMonthText('2026-12-18T06:30:00Z')).toMatch(/^18 Dec$/);
    // 19:00 UTC on 17 December is 00:30 on 18 December in India.
    expect(dayMonthText('2026-12-17T19:00:00Z')).toMatch(/^18 Dec$/);
    expect(dayMonthText(null)).toBeNull();
  });

  it('knows the quiet hours 21:00 to 08:00 India time', () => {
    expect(inQuietHours(new Date('2026-12-19T05:12:00Z'))).toBe(false); // 10:42
    expect(inQuietHours(new Date('2026-12-19T15:29:00Z'))).toBe(false); // 20:59
    expect(inQuietHours(new Date('2026-12-19T15:30:00Z'))).toBe(true); // 21:00
    expect(inQuietHours(new Date('2026-12-19T17:00:00Z'))).toBe(true); // 22:30
    expect(inQuietHours(new Date('2026-12-19T02:29:00Z'))).toBe(true); // 07:59
    expect(inQuietHours(new Date('2026-12-19T02:30:00Z'))).toBe(false); // 08:00
  });
});

describe('Hotel vouchers card: what "Send to customer" sends', () => {
  it('reads a channel state as text or as { state }', () => {
    expect(channelState('sent')).toBe('sent');
    expect(channelState({ state: 'waiting' })).toBe('waiting');
    expect(channelState(null)).toBe('not_sent');
  });

  it('sends a ready voucher of a confirmed or completed task that has not gone and is not waiting', () => {
    expect(voucherSendable(hotel())).toBe(true);
    expect(voucherSendable(hotel({ taskStatus: 'completed' }))).toBe(true);
    expect(voucherSendable(hotel({ message: null }))).toBe(true);
    expect(voucherSendable(hotel({ message: { email: 'off', whatsapp: 'not_sent' } }))).toBe(true);
    expect(voucherSendable(hotel({ voucher: null, message: null }))).toBe(false);
    expect(voucherSendable(hotel({ taskStatus: 'in_progress' }))).toBe(false);
    expect(voucherSendable(hotel({ message: { email: 'sent', whatsapp: 'not_sent' } }))).toBe(false);
    expect(voucherSendable(hotel({ message: { email: 'not_sent', whatsapp: 'waiting' } }))).toBe(false);
    expect(voucherSendable(hotel({ message: { email: 'failed', whatsapp: 'not_sent' } }))).toBe(false);
  });

  it('switch Off: no button at all', () => {
    expect(hvClosedReason(card({ switchOn: false }))).toBeUndefined();
  });

  it('open only for a sender, with no gate and something to send', () => {
    expect(hvClosedReason(card())).toBeNull();
    expect(hvClosedReason(card({ canSend: false }))).toBe('Only the Deal’s Sales person or the branch Manager sends vouchers.');
    for (const gate of HV_GATE_CODES) expect(hvClosedReason(card({ gate }))).toBe(HV_GATE_TEXT[gate]);
    expect(hvClosedReason(card({ hotels: [hotel({ voucher: null, message: null })] }))).toBe('Purchase has not marked a voucher ready yet.');
    expect(hvClosedReason(card({ hotels: [hotel({ message: { email: 'sent', whatsapp: 'sent' } })] }))).toBe('Every voucher that is ready has been sent.');
  });

  it('review M3: a failed send and a reopened hotel task each say so, never "has been sent"', () => {
    const failed = hotel({ message: { email: 'failed', whatsapp: 'failed' } });
    const sent = hotel({ taskId: 't2', message: { email: 'sent', whatsapp: 'sent' } });
    const none = hotel({ taskId: 't3', voucher: null, message: null });
    expect(hvClosedReason(card({ hotels: [failed, sent, none] }))).toBe('The last send failed. Use “Send again” on the Messages to customer card.');
    expect(hvClosedReason(card({ hotels: [hotel({ message: { email: 'sent', whatsapp: 'failed' } })] }))).toBe(HV_CARD_TEXT.sendFailed);
    expect(hvClosedReason(card({ hotels: [hotel({ taskStatus: 'in_progress' }), none] }))).toBe('Purchase reopened this hotel booking. The voucher can be sent once the supplier confirms it again.');
    expect(hvClosedReason(card({ hotels: [hotel({ taskStatus: 'in_progress', message: { email: 'sent', whatsapp: 'sent' } }), none] }))).toBe(HV_CARD_TEXT.allSent);
    // A sendable voucher opens the button whatever the other rows say.
    expect(hvClosedReason(card({ hotels: [failed, hotel({ taskId: 't4' })] }))).toBeNull();
  });

  it('says what happened after a send', () => {
    const day = new Date('2026-12-19T05:12:00Z');
    const night = new Date('2026-12-19T17:00:00Z');
    expect(hvOutcomeLine({ outcome: 'queued', queued: 2, reason: null }, day)).toEqual({ tone: 'success', text: HV_CARD_TEXT.queued });
    expect(hvOutcomeLine({ outcome: 'queued', queued: 2, reason: null }, night)).toEqual({ tone: 'success', text: 'Queued. It goes out at 8:00 in the morning.' });
    expect(hvOutcomeLine({ outcome: 'nothing_queued', queued: 0, reason: 'message_off' }, day)).toEqual({ tone: 'warning', text: HV_CARD_TEXT.messageOff });
    expect(hvOutcomeLine({ outcome: 'nothing_queued', queued: 0, reason: 'already_sent' }, day)).toEqual({ tone: 'warning', text: HV_CARD_TEXT.alreadySent });
  });

  it('says "Sent" only when a message was really queued; not deliverable and failed say why (migration 20261221000300)', () => {
    const day = new Date('2026-12-19T05:12:00Z');
    const notDeliverable = { outcome: 'nothing_queued', queued: 0, skipped: 1, stopped: 1, reason: 'not_deliverable' } as const;
    const failed = { outcome: 'nothing_queued', queued: 0, skipped: 0, stopped: 0, reason: 'failed' } as const;
    expect(VOUCHER_SEND_TEXT.not_deliverable).toBe('Not sent: the customer has no usable email or WhatsApp, or has opted out.');
    expect(VOUCHER_SEND_TEXT.failed).toBe('Not sent: the message could not be queued. Try again.');
    // The action's message.
    expect(voucherSendMessage({ queued: 2, reason: null })).toBe('Sent to the customer.');
    expect(voucherSendMessage(notDeliverable)).toBe(VOUCHER_SEND_TEXT.not_deliverable);
    expect(voucherSendMessage(failed)).toBe(VOUCHER_SEND_TEXT.failed);
    expect(voucherSendMessage({ queued: 0, reason: 'message_off' })).toBe(VOUCHER_SEND_TEXT.message_off);
    expect(voucherSendMessage({ queued: 0, reason: 'already_sent' })).toBe(VOUCHER_SEND_TEXT.already_sent);
    // The card's line after the send.
    expect(hvOutcomeLine(notDeliverable, day)).toEqual({ tone: 'warning', text: VOUCHER_SEND_TEXT.not_deliverable });
    expect(hvOutcomeLine(failed, day)).toEqual({ tone: 'warning', text: VOUCHER_SEND_TEXT.failed });
    // The read accepts the new reasons and counts; an older database without the counts reads them as 0.
    expect(DealHotelVoucherSendResultSchema.parse(notDeliverable)).toEqual(notDeliverable);
    expect(DealHotelVoucherSendResultSchema.parse({ outcome: 'queued', queued: 1, reason: null })).toEqual({ outcome: 'queued', queued: 1, skipped: 0, stopped: 0, reason: null });
  });
});

describe('Purchase "Customer voucher" panel (contract 10.4)', () => {
  it('switch On words say Sales sends it', () => {
    expect(VOUCHER_PANEL_TEXT.on.description).toBe('The hotel voucher Sales sends to the customer once the Deal is fully paid. Upload it, check it, then press “Ready for customer”.');
    expect(VOUCHER_PANEL_TEXT.on.fold).toBe('The file is private. Sales sends it to the customer after you press “Ready for customer”.');
    expect(VOUCHER_PANEL_TEXT.on.okText).toBe('Voucher marked ready. Sales will send it.');
  });

  it('review M2: switch On, a press shows the frozen line exactly once (no title, no server message)', () => {
    const files = [{ evidenceId: 'e2', fileName: 'synthetic-voucher.pdf', storedAt: '2026-12-18T06:00:00Z', readyAt: null, readyByName: null }];
    const markReady = async () => ({ ok: true as const, message: VOUCHER_READY_TEXT.created });
    const html = renderToStaticMarkup(createElement(CustomerVoucherPanel, {
      taskId: 't1', supplierConfirmed: true, canWork: true, files, status: null, actions: { markReady } as never, salesSends: true,
      preview: { ready: { evidenceId: 'e2', state: { ok: true, message: VOUCHER_READY_TEXT.created } as never } },
    }));
    const text = html.replace(/<[^>]+>/g, '');
    expect(text).toContain('Voucher marked ready. Sales will send it.');
    expect(text.split('Voucher marked ready').length - 1).toBe(1);
    expect(text).not.toContain(VOUCHER_READY_TEXT.created);
    expect(text).not.toContain('Queued for the customer');
  });

  it('review M2: switch Off keeps today’s line; the drain says it is queued, without a doubled title', () => {
    const files = [
      { evidenceId: 'e1', fileName: 'synthetic-voucher.pdf', storedAt: '2026-12-18T06:00:00Z', readyAt: '2026-12-18T06:30:00Z', readyByName: null },
      { evidenceId: 'e2', fileName: 'synthetic-voucher-2.pdf', storedAt: '2026-12-18T06:00:00Z', readyAt: null, readyByName: null },
    ];
    const status: TaskCustomerMessageStatus = { taskId: 't1', items: [{ evidenceId: 'e1', messageType: 'hotel_voucher', email: { state: 'not_sent' }, whatsapp: { state: 'not_sent' } }] };
    const markReady = async () => ({ ok: true as const });
    const panel = (evidenceId: string, message: string) =>
      renderToStaticMarkup(createElement(CustomerVoucherPanel, {
        taskId: 't1', supplierConfirmed: true, canWork: true, files, status, actions: { markReady } as never, heldForSales: ['e1'],
        preview: { ready: { evidenceId, state: { ok: true, message } as never } },
      })).replace(/<[^>]+>/g, '');
    expect(panel('e2', VOUCHER_READY_TEXT.created)).toContain('Queued for the customer: Voucher marked ready for the customer.');
    const drained = panel('e1', VOUCHER_READY_TEXT.drained);
    expect(drained).toContain('Queued for the customer.');
    expect(drained).not.toContain('Queued for the customer: ');
  });

  it('switch Off keeps today’s words', () => {
    expect(VOUCHER_PANEL_TEXT.off.description).toMatch(/^The hotel voucher the customer receives by e-mail and WhatsApp\./);
    expect(VOUCHER_PANEL_TEXT.off.okTitle).toBe('Queued for the customer');
  });

  it('Off drain: a ready file with no message on either channel is "Ready, not sent"', () => {
    const status = (email: 'not_sent' | 'sent' | 'off', whatsapp: 'not_sent' | 'waiting' | 'off'): TaskCustomerMessageStatus => ({ taskId: 't1', items: [{ evidenceId: 'e1', messageType: 'hotel_voucher', email: { state: email }, whatsapp: { state: whatsapp } }] });
    const ready = { evidenceId: 'e1', readyAt: '2026-12-18T06:30:00Z' };
    expect(VOUCHER_PANEL_TEXT.notSent).toBe('Ready, not sent');
    expect(VOUCHER_PANEL_TEXT.sendNow).toBe('Send to customer');
    expect(voucherReadyNotSent(ready, status('not_sent', 'not_sent'))).toBe(true);
    expect(voucherReadyNotSent(ready, status('sent', 'not_sent'))).toBe(false);
    expect(voucherReadyNotSent(ready, status('not_sent', 'waiting'))).toBe(false);
    expect(voucherReadyNotSent(ready, status('off', 'off'))).toBe(false);
    expect(voucherReadyNotSent({ evidenceId: 'e1', readyAt: null }, status('not_sent', 'not_sent'))).toBe(false);
    expect(voucherReadyNotSent({ evidenceId: 'e2', readyAt: ready.readyAt }, status('not_sent', 'not_sent'))).toBe(false);
    expect(voucherReadyNotSent(ready, null)).toBe(false);
    expect(voucherReadyNotSent(ready, 'error')).toBe(false);
  });

  it('Off: only a file the database says was held for Sales gets "Send to customer"; without the list, today’s panel', async () => {
    const status: TaskCustomerMessageStatus = { taskId: 't1', items: [{ evidenceId: 'e1', messageType: 'hotel_voucher', email: { state: 'not_sent' }, whatsapp: { state: 'not_sent' } }] };
    const files = [{ evidenceId: 'e1', fileName: 'synthetic-voucher.pdf', storedAt: '2026-12-18T06:00:00Z', readyAt: '2026-12-18T06:30:00Z', readyByName: null }];
    const markReady = async () => ({ ok: true as const });
    const panel = (heldForSales?: string[]) =>
      renderToStaticMarkup(createElement(CustomerVoucherPanel, {
        taskId: 't1', supplierConfirmed: true, canWork: true, files, status, actions: { markReady } as never, ...(heldForSales ? { heldForSales } : {}),
      }));
    expect(panel()).not.toContain(VOUCHER_PANEL_TEXT.notSent);
    expect(panel([])).not.toContain(VOUCHER_PANEL_TEXT.notSent);
    expect(panel(['e1'])).toContain(VOUCHER_PANEL_TEXT.notSent);
  });

  it('Settings timing line names the send', () => {
    expect(TYPE_WHEN.hotel_voucher).toBe('When the hotel voucher is sent to the customer.');
  });
});

describe('Price per service table and Completed chip', () => {
  const row = (over: Partial<ServicePriceRow>): Pick<ServicePriceRow, 'basis' | 'serviceType' | 'costPaise' | 'markupPaise' | 'sellingPaise'> => ({
    basis: 'service',
    serviceType: 'hotel',
    costPaise: '2400000',
    markupPaise: '600000',
    sellingPaise: '3000000',
    ...over,
  });

  it('labels each row by its basis', () => {
    expect(servicePriceRowLabel(row({}))).toBe('Whole stay');
    expect(servicePriceRowLabel(row({ serviceType: 'transfer' }))).toBe('Whole booking');
    expect(servicePriceRowLabel(row({ serviceType: 'activity' }))).toBe('Whole service');
    expect(servicePriceRowLabel(row({ serviceType: 'activity', basis: 'adult' }))).toBe('Adult');
    expect(servicePriceRowLabel(row({ serviceType: 'activity', basis: 'child' }))).toBe('Child');
    expect(servicePriceRowLabel(row({ serviceType: 'activity', basis: 'infant' }))).toBe('Infant');
  });

  it('shows the stored markup with a cost, the selling price without one', () => {
    expect(shownMarkupPaise(row({}))).toBe('600000');
    expect(shownMarkupPaise(row({ costPaise: null, markupPaise: null }))).toBe('3000000');
    expect(shownMarkupPaise(row({ costPaise: null, markupPaise: null, sellingPaise: null }))).toBeNull();
  });

  it('names a discount by the service’s short name', () => {
    expect(serviceShortName('Sample Hill Resort · Mount Abu · 2 nights')).toBe('Sample Hill Resort');
    expect(serviceShortName('Sample cab')).toBe('Sample cab');
  });

  it('writes the completed date, or just "Completed"', () => {
    expect(completedText({ completedAt: '2026-12-26T09:00:00Z' })).toMatch(/^Completed on .*26.*Dec/);
    expect(completedText({ completedAt: null })).toBe('Completed');
  });
});
