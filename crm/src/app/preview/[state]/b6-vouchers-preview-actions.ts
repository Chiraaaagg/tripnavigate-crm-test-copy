'use server';

/*
 * LOCAL DESIGN-REVIEW GALLERY ONLY. Stand-in server actions for the issues
 * batch 6 hotel vouchers states (b6-vouchers-*), so a press shows the real
 * success or refusal path without a database. They read nothing and write
 * nothing; the gallery is a 404 outside the local preview mode. Result shapes
 * follow contract 6.8 (public.deal_hotel_voucher_send) and the refusal texts
 * of src/modules/customer-messages/contracts.ts.
 */

import { VOUCHER_READY_TEXT } from '@/modules/customer-messages/contracts';

type Result = { ok: true; data?: unknown; message: string } | { ok: false; code: string; message: string; field?: string };

async function settle<T>(value: T): Promise<T> {
  await new Promise((resolve) => setTimeout(resolve, 60));
  return value;
}

export async function hvSendQueued(): Promise<Result> {
  return settle({ ok: true, message: 'Synthetic preview: vouchers queued.', data: { outcome: 'queued', queued: 2, skipped: 0, stopped: 0, reason: null } });
}
export async function hvSendMessageOff(): Promise<Result> {
  return settle({ ok: true, message: 'Synthetic preview: nothing queued.', data: { outcome: 'nothing_queued', queued: 0, skipped: 0, stopped: 0, reason: 'message_off' } });
}
export async function hvSendBalanceDue(): Promise<Result> {
  return settle({ ok: false, code: 'not_ready', message: 'Balance still due. The voucher can be sent when the Deal is fully paid.' });
}
/** "Send to customer" on a file held for Sales (switch Off drain): the action's 'updated' line. */
export async function hvReadyAgainOk(): Promise<Result> {
  return settle({ ok: true, message: VOUCHER_READY_TEXT.drained });
}
/** "Ready for customer" on a file not yet ready: the action's 'created' line (switch On shows its own frozen line). */
export async function hvMarkReadyOk(): Promise<Result> {
  return settle({ ok: true, message: VOUCHER_READY_TEXT.created });
}
