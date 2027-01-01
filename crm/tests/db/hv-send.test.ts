import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { DEAL, MANAGER, OWNER, PURCHASE, SELLING, rid } from './acc-support';
import { SQL3, acc3Helpers } from './acc3-support';

/**
 * Hotel voucher sent by Sales (issues batch 6, item 25): the read
 * deal_hotel_vouchers and the command deal_hotel_voucher_send
 * (20261221000300, contract 3 D11, 4 and 6.8).
 *
 *   - with the workflow switch sales_sends_voucher On, Purchase marks the file
 *     ready and nothing is queued; the Sales owner (or the branch Manager)
 *     sends it once the gate is open;
 *   - the send queues hotel_voucher under event key voucher:<evidence id>
 *     (never twice), all or nothing over the chosen files;
 *   - refusals: invalid_input (requestId, evidenceIds), feature_off,
 *     not_ready (hint = gate code, or file);
 *   - each hotel row carries sentAt: the latest sent time of the voucher's
 *     message, null when never sent;
 *   - audit messages.voucher_sent_by_sales with ids and a count, no amount.
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const base = acc3Helpers(() => db);
/** The receipt is a money command: run it on the synthetic Deal (see onSyntheticDeal). */
const h = { ...base, receipt: (...args: Parameters<typeof base.receipt>) => onSyntheticDeal(() => base.receipt(...args)) };
const { one, owner, refused, refusedHint } = h;

const LIVE_COLUMNS = ['source_system', 'source_portal', 'source_deal_id', 'source_stage_id', 'source_category_id', 'source_created_at',
  'source_modified_at', 'last_synced_at', 'last_verified_at', 'intake_inbox_id', 'source_assigned_by_id'];
/**
 * SYNTHETIC FIXTURE STEP (rolled back with the test): in the test environment the finance gate refuses money commands on
 * a live Deal (not_configured), so the Deal is relabelled synthetic for `fn` (a receipt) and live again afterwards,
 * with the same provenance (deals_provenance needs all or none of the source columns, and
 * deals_source_assigned_by_provenance ties source_assigned_by_id to is_synthetic).
 */
async function onSyntheticDeal<T>(fn: () => Promise<T>): Promise<T> {
  await resetActor(db);
  const [deal] = await owner<{ row: Record<string, unknown> & { is_synthetic: boolean } }>('select to_jsonb(d) as row from public.deals d where d.id = $1', [DEAL]);
  if (!deal || deal.row.is_synthetic) return fn();
  await owner(`update public.deals set is_synthetic = true, ${LIVE_COLUMNS.map((c) => `${c} = null`).join(', ')} where id = $1`, [DEAL]);
  try {
    return await fn();
  } finally {
    await resetActor(db);
    await owner(`update public.deals d set is_synthetic = false, ${LIVE_COLUMNS.map((c) => `${c} = j.${c}`).join(', ')}
                 from jsonb_populate_record(null::public.deals, $2::jsonb) j where d.id = $1`, [DEAL, JSON.stringify(deal.row)]);
  }
}

const READ_SQL = 'select public.deal_hotel_vouchers($1) as r';
const SEND_SQL = 'select public.deal_hotel_voucher_send($1, $2::uuid[], $3) as r';

type HotelRow = { taskId: string; itemNo: number; hotelName: string; voucher: { evidenceId: string; fileName: string; readyAt: string } | null;
  message: { email: unknown; whatsapp: unknown } | null; sentAt: string | null };
type Read = { switchOn: boolean; canSend: boolean; gate: string | null; hotels: HotelRow[] };
type SendResult = { outcome: 'queued' | 'nothing_queued'; queued: number; skipped: number; stopped: number; reason: string | null };

async function salesSends(on: boolean): Promise<void> {
  await resetActor(db);
  await owner('update public.workflow_settings set sales_sends_voucher = $1 where id', [on]);
}

async function voucherFile(taskId: string, finish = true, sha = 'c'): Promise<string> {
  const ev = await one<{ evidenceId: string; objectPath: string }>(PURCHASE, 'select public.purchase_evidence_begin($1, $2, $3, $4, $5, $6) as r',
    [taskId, 'customer_voucher', 'voucher.pdf', 'application/pdf', 2048, sha.repeat(64)]);
  if (!finish) return ev.evidenceId;
  await owner(`insert into storage.objects (bucket_id, name, metadata) values ('purchase-evidence', $1, jsonb_build_object('size', 2048::bigint))`,
    [ev.objectPath]);
  await one(PURCHASE, 'select public.purchase_evidence_finish($1, true) as r', [ev.evidenceId]);
  return ev.evidenceId;
}

/** Approved hotel booking on DEAL (live, messages On), supplier confirmed, one voucher marked ready with the switch On. */
async function readyVoucher() {
  const b = await h.approvedBooking();
  await h.messagesOn();
  await salesSends(true);
  const task = h.taskOf(b, 'hotel');
  await h.supplierConfirmed(task);
  // Then a live (imported) Deal: messages to a synthetic Deal are skipped (test_deal), never queued. Money and the
  // go-ahead ran first, while the Deal was synthetic (the test environment's finance gate refuses a live Deal:
  // not_configured). The voucher upload on a live Deal needs live supplier confirmation On (procurement_disabled).
  await h.liveDeal();
  await resetActor(db);
  await owner('update public.procurement_settings set live_supplier_confirmation_enabled = true where id');
  const ev = await voucherFile(task);
  const marked = await one<{ outcome: string }>(PURCHASE, SQL3.voucherReady, [ev, rid()]);
  expect(marked.outcome).toBe('created');
  return { b, task, ev };
}

const send = (actor: Actor, ids: string[], requestId: string | null = rid()) => one<SendResult>(actor, SEND_SQL, [DEAL, ids, requestId]);

describe('read', () => {
  it('the Sales owner sees the hotel, the ready file, the gate and sentAt null; nothing is queued while the switch is On', async () => {
    await asOwner(db, async () => {
      const { task, ev } = await readyVoucher();
      expect(await h.messages(DEAL, 'hotel_voucher')).toEqual([]);
      const read = await one<Read>(OWNER, READ_SQL, [DEAL]);
      expect(read).toMatchObject({ switchOn: true, canSend: true, gate: 'balance_due' });
      expect(read.hotels).toEqual([expect.objectContaining({ taskId: task, voucher: expect.objectContaining({ evidenceId: ev, fileName: 'voucher.pdf' }),
        sentAt: null })]);
      expect(read.hotels[0]!.message).not.toBeNull();
    });
  });
});

describe('send', () => {
  it('refused until the gate opens (hint = code); then queues once per file; a second send queues nothing (already_sent)', async () => {
    await asOwner(db, async () => {
      const { ev } = await readyVoucher();
      await refusedHint(OWNER, SEND_SQL, [DEAL, [ev], rid()], 'not_ready', /^balance_due$/, '55000');
      await h.receipt(DEAL, SELLING);
      const first = await send(OWNER, [ev]);
      expect(first.outcome).toBe('queued');
      expect(first.queued).toBeGreaterThan(0);
      expect(first.reason).toBeNull();
      const rows = await h.messages(DEAL, 'hotel_voucher');
      expect(rows.filter((r) => r.status === 'queued').length).toBe(first.queued);
      expect(rows.length).toBe(first.queued + first.skipped + first.stopped);
      expect(rows.every((r) => r.event_key === `voucher:${ev}` && r.resend_of === null && r.rule === 'cmsg_hotel_voucher_sales')).toBe(true);
      expect(rows[0]!.attachment).toMatchObject({ source: 'purchase_evidence', id: ev });
      const again = await send(OWNER, [ev]);
      expect(again).toEqual({ outcome: 'nothing_queued', queued: 0, skipped: 0, stopped: 0, reason: 'already_sent' });
      expect((await h.messages(DEAL, 'hotel_voucher')).length).toBe(rows.length);
    });
  });

  it('the branch Manager may send; the audit row names the ids and the count, never an amount', async () => {
    await asOwner(db, async () => {
      const { ev } = await readyVoucher();
      await h.receipt(DEAL, SELLING);
      const before = await h.lastAuditId();
      const r = await send(MANAGER, [ev]);
      expect(r.outcome).toBe('queued');
      const rows = (await h.auditsSince(before)).filter((a) => a.action === 'messages.voucher_sent_by_sales');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toEqual({ dealId: DEAL, evidenceIds: [ev], queued: r.queued });
      h.expectNoAmountIn(await h.auditsSince(before), [SELLING], 'audit rows');
    });
  });

  it('message switches Off: nothing queued, reason message_off', async () => {
    await asOwner(db, async () => {
      const { ev } = await readyVoucher();
      await h.receipt(DEAL, SELLING);
      await resetActor(db);
      await owner(`update public.customer_message_switches set enabled = false where message_type = 'hotel_voucher'`);
      expect(await send(OWNER, [ev])).toEqual({ outcome: 'nothing_queued', queued: 0, skipped: 0, stopped: 0, reason: 'message_off' });
    });
  });

  it('review minor 3: only the file the card offers is sent (newest ready file of an open hotel task); an older ready file is refused (file)', async () => {
    await asOwner(db, async () => {
      const { task, ev } = await readyVoucher();
      await h.receipt(DEAL, SELLING);
      const second = await voucherFile(task, true, 'e');
      expect((await one<{ outcome: string }>(PURCHASE, SQL3.voucherReady, [second, rid()])).outcome).toBe('created');
      const offered = (await one<Read>(OWNER, READ_SQL, [DEAL])).hotels[0]!.voucher!.evidenceId;
      const older = offered === ev ? second : ev;
      await refusedHint(OWNER, SEND_SQL, [DEAL, [older], rid()], 'not_ready', /^file$/, '55000');
      await refusedHint(OWNER, SEND_SQL, [DEAL, [offered, older], rid()], 'not_ready', /^file$/, '55000');
      expect(await h.messages(DEAL, 'hotel_voucher')).toEqual([]);
      expect((await send(OWNER, [offered])).outcome).toBe('queued');
    });
  });

  it('review minor 2: rows that cannot go out are not counted as queued (skipped count, reason not_deliverable)', async () => {
    await asOwner(db, async () => {
      const { ev } = await readyVoucher();
      await h.receipt(DEAL, SELLING);
      // Pilot mode with the Deal outside the pilot: every channel row is inserted as skipped (not_in_pilot).
      await owner('update public.customer_message_settings set pilot_only = true');
      const r = await send(OWNER, [ev]);
      const rows = await h.messages(DEAL, 'hotel_voucher');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((m) => m.status === 'skipped')).toBe(true);
      expect(r).toEqual({ outcome: 'nothing_queued', queued: 0, skipped: rows.length, stopped: 0, reason: 'not_deliverable' });
    });
  });

  it('review minor 4: the same request id replays the first result; no second message or audit row; another person is refused', async () => {
    await asOwner(db, async () => {
      const { ev } = await readyVoucher();
      await h.receipt(DEAL, SELLING);
      const before = await h.lastAuditId();
      const requestId = rid();
      const first = await send(OWNER, [ev], requestId);
      expect(first.outcome).toBe('queued');
      const rows = (await h.messages(DEAL, 'hotel_voucher')).length;
      expect(await send(OWNER, [ev], requestId)).toEqual(first);
      expect((await h.messages(DEAL, 'hotel_voucher')).length).toBe(rows);
      expect((await h.auditsSince(before)).filter((a) => a.action === 'messages.voucher_sent_by_sales')).toHaveLength(1);
      await refused(MANAGER, SEND_SQL, [DEAL, [ev], requestId], 'request_conflict', 'PT409');
    });
  });

  it('input and state refusals: requestId, evidenceIds, feature_off, file (all or nothing)', async () => {
    await asOwner(db, async () => {
      const { task, ev } = await readyVoucher();
      await h.receipt(DEAL, SELLING);
      await refusedHint(OWNER, SEND_SQL, [DEAL, [ev], null], 'invalid_input', /^requestId$/, '22023');
      await refusedHint(OWNER, SEND_SQL, [DEAL, [], rid()], 'invalid_input', /^evidenceIds$/, '22023');
      await refusedHint(OWNER, SEND_SQL, [DEAL, [ev, ev], rid()], 'invalid_input', /^evidenceIds$/, '22023');
      await refusedHint(OWNER, SEND_SQL, [DEAL, Array.from({ length: 21 }, () => rid()), rid()], 'invalid_input', /^evidenceIds$/, '22023');
      // A stored file not yet marked ready, and an unknown id: the whole send is refused and nothing is queued.
      const notReady = await voucherFile(task, true, 'd');
      await refusedHint(OWNER, SEND_SQL, [DEAL, [ev, notReady], rid()], 'not_ready', /^file$/, '55000');
      await refusedHint(OWNER, SEND_SQL, [DEAL, [ev, rid()], rid()], 'not_ready', /^file$/, '55000');
      expect(await h.messages(DEAL, 'hotel_voucher')).toEqual([]);
      await salesSends(false);
      await refused(OWNER, SEND_SQL, [DEAL, [ev], rid()], 'feature_off', '55000');
    });
  });
});

describe('sentAt', () => {
  it('is the latest sent time of the voucher\'s messages (resends included), null before any is sent', async () => {
    await asOwner(db, async () => {
      const { ev } = await readyVoucher();
      await h.receipt(DEAL, SELLING);
      await send(OWNER, [ev]);
      expect((await one<Read>(OWNER, READ_SQL, [DEAL])).hotels[0]!.sentAt).toBeNull();
      await resetActor(db);
      await owner(`update public.customer_messages set status = 'sent', skip_reason = null, sent_at = timestamptz '2026-12-18 10:00:00+05:30'
                   where deal_id = $1 and message_type = 'hotel_voucher' and channel = 'email'`, [DEAL]);
      const sentAt = (await one<Read>(OWNER, READ_SQL, [DEAL])).hotels[0]!.sentAt;
      expect(sentAt).not.toBeNull();
      expect(new Date(sentAt!).toISOString()).toBe('2026-12-18T04:30:00.000Z');
    });
  });
});
