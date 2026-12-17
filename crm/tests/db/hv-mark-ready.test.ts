import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { DEAL, OWNER, PURCHASE, SELLING, rid } from './acc-support';
import { SQL3, acc3Helpers } from './acc3-support';

/**
 * Hotel voucher sent by Sales (issues batch 6, item 25): Purchase "Ready for
 * customer" (public.purchase_voucher_mark_ready, replaced in 20261221000300;
 * contract 4 and 6.8).
 *
 *   - switch sales_sends_voucher Off: exactly as before (queues hotel_voucher;
 *     a second press returns existing);
 *   - switch On: the file is marked ready, nothing is queued, the audit row
 *     says sentBy sales;
 *   - drain rule: a file marked ready while On and never sent is queued when
 *     Purchase presses again after the switch is turned Off (outcome updated,
 *     audit drained true); a further press returns existing; with the
 *     message switch Off a drain press queues nothing and writes no audit
 *     row (review minor 9);
 *   - refusals unchanged (file, not_confirmed, not_authorized);
 *   - integration (lead, 17 December 2026): the drain is limited to files
 *     marked ready while the switch was On (audit sentBy sales). A file marked
 *     ready with the switch Off while the hotel_voucher message switch was Off
 *     has no message row; a later press still returns existing and queues
 *     nothing, as today. task_vouchers_held_for_sales lists only held files.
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

async function salesSends(on: boolean): Promise<void> {
  await resetActor(db);
  await owner('update public.workflow_settings set sales_sends_voucher = $1 where id', [on]);
}

async function voucherFile(taskId: string, finish = true): Promise<string> {
  const ev = await one<{ evidenceId: string; objectPath: string }>(PURCHASE, 'select public.purchase_evidence_begin($1, $2, $3, $4, $5, $6) as r',
    [taskId, 'customer_voucher', 'voucher.pdf', 'application/pdf', 2048, 'c'.repeat(64)]);
  if (!finish) return ev.evidenceId;
  await owner(`insert into storage.objects (bucket_id, name, metadata) values ('purchase-evidence', $1, jsonb_build_object('size', 2048::bigint))`,
    [ev.objectPath]);
  await one(PURCHASE, 'select public.purchase_evidence_finish($1, true) as r', [ev.evidenceId]);
  return ev.evidenceId;
}

async function confirmedHotel() {
  const b = await h.approvedBooking();
  await h.messagesOn();
  const task = h.taskOf(b, 'hotel');
  await h.supplierConfirmed(task);
  // Then a live (imported) Deal: messages to a synthetic Deal are skipped (test_deal), never queued. Money and the
  // go-ahead ran first, while the Deal was synthetic (the test environment's finance gate refuses a live Deal:
  // not_configured). The voucher upload on a live Deal needs live supplier confirmation On (procurement_disabled).
  await h.liveDeal();
  await resetActor(db);
  await owner('update public.procurement_settings set live_supplier_confirmation_enabled = true where id');
  return task;
}

const HELD_SQL = 'select public.task_vouchers_held_for_sales($1) as r';
const mark = (ev: string) => one<{ outcome: string; evidenceId: string }>(PURCHASE, SQL3.voucherReady, [ev, rid()]);
const voucherAudits = async (ev: string) =>
  (await h.audits('messages.voucher_ready')).filter((a) => (a.details as { evidenceId?: string }).evidenceId === ev);

describe('switch Off: unchanged', () => {
  it('queues hotel_voucher on the first press; the second returns existing and queues nothing more', async () => {
    await asOwner(db, async () => {
      const task = await confirmedHotel();
      await salesSends(false);
      const ev = await voucherFile(task);
      expect((await mark(ev)).outcome).toBe('created');
      const rows = await h.messages(DEAL, 'hotel_voucher');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.event_key === `voucher:${ev}`)).toBe(true);
      expect((await mark(ev)).outcome).toBe('existing');
      expect((await h.messages(DEAL, 'hotel_voucher')).length).toBe(rows.length);
      const audits = await voucherAudits(ev);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.details).toEqual({ taskId: task, evidenceId: ev });
    });
  });

  it('a file marked ready while the message switch was Off is never queued late (today: existing, nothing queued)', async () => {
    await asOwner(db, async () => {
      const task = await confirmedHotel();
      await salesSends(false);
      await h.switchOff('hotel_voucher', 'email');
      await h.switchOff('hotel_voucher', 'whatsapp');
      const ev = await voucherFile(task);
      expect((await mark(ev)).outcome).toBe('created');
      expect(await h.messages(DEAL, 'hotel_voucher')).toEqual([]);
      await h.messagesOn(['hotel_voucher']);
      expect((await mark(ev)).outcome).toBe('existing');
      expect(await h.messages(DEAL, 'hotel_voucher')).toEqual([]);
      const audits = await voucherAudits(ev);
      expect(audits.map((a) => a.details)).toEqual([{ taskId: task, evidenceId: ev }]);
      expect(await one<string[]>(PURCHASE, HELD_SQL, [task])).toEqual([]);
    });
  });

  it('refusals unchanged: a file not stored (file), another staff member (not_authorized)', async () => {
    await asOwner(db, async () => {
      const task = await confirmedHotel();
      await salesSends(false);
      const notStored = await voucherFile(task, false);
      await refusedHint(PURCHASE, SQL3.voucherReady, [notStored, rid()], 'not_ready', /file/);
      const ev = await voucherFile(task);
      await refused(h.ACC, SQL3.voucherReady, [ev, rid()], 'not_authorized', '42501');
      await refusedHint(PURCHASE, SQL3.voucherReady, [ev, null], 'invalid_input', /^requestId$/);
    });
  });
});

describe('switch On: Sales sends', () => {
  it('marks the file ready, queues nothing, and the audit row says sentBy sales', async () => {
    await asOwner(db, async () => {
      const task = await confirmedHotel();
      await salesSends(true);
      const ev = await voucherFile(task);
      expect((await mark(ev)).outcome).toBe('created');
      expect(await h.messages(DEAL, 'hotel_voucher')).toEqual([]);
      const ready = await owner<{ at: string | null }>('select customer_ready_at::text as at from public.purchase_evidence where id = $1', [ev]);
      expect(ready[0]!.at).not.toBeNull();
      expect((await voucherAudits(ev))[0]!.details).toEqual({ taskId: task, evidenceId: ev, sentBy: 'sales' });
      expect((await mark(ev)).outcome).toBe('existing');
      expect(await h.messages(DEAL, 'hotel_voucher')).toEqual([]);
    });
  });

  it('drain: switched Off later, the next press queues the file once (updated, drained true); then existing', async () => {
    await asOwner(db, async () => {
      const task = await confirmedHotel();
      await salesSends(true);
      const ev = await voucherFile(task);
      await mark(ev);
      await salesSends(false);
      // The held list names the file for the person who works the task only.
      expect(await one<string[]>(PURCHASE, HELD_SQL, [task])).toEqual([ev]);
      expect(await one<string[]>(h.ACC, HELD_SQL, [task])).toEqual([]);
      expect((await mark(ev)).outcome).toBe('updated');
      expect(await one<string[]>(PURCHASE, HELD_SQL, [task])).toEqual([]);
      const rows = await h.messages(DEAL, 'hotel_voucher');
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.event_key === `voucher:${ev}`)).toBe(true);
      const audits = await voucherAudits(ev);
      expect(audits.map((a) => a.details)).toEqual(expect.arrayContaining([{ taskId: task, evidenceId: ev, drained: true }]));
      expect((await mark(ev)).outcome).toBe('existing');
      expect((await h.messages(DEAL, 'hotel_voucher')).length).toBe(rows.length);
    });
  });

  it('review minor 9: a drain press while the hotel_voucher message is Off queues nothing and writes no audit row', async () => {
    await asOwner(db, async () => {
      const task = await confirmedHotel();
      await salesSends(true);
      const ev = await voucherFile(task);
      await mark(ev);
      await salesSends(false);
      await owner(`update public.customer_message_switches set enabled = false where message_type = 'hotel_voucher'`);
      await mark(ev);
      await mark(ev);
      expect(await h.messages(DEAL, 'hotel_voucher')).toEqual([]);
      expect((await voucherAudits(ev)).map((a) => a.details)).toEqual([{ taskId: task, evidenceId: ev, sentBy: 'sales' }]);
    });
  });

  it('a file already sent by Sales is not queued again by the drain', async () => {
    await asOwner(db, async () => {
      const task = await confirmedHotel();
      await salesSends(true);
      const ev = await voucherFile(task);
      await mark(ev);
      await h.receipt(DEAL, SELLING);
      const sent = await one<{ queued: number }>(OWNER, 'select public.deal_hotel_voucher_send($1, $2::uuid[], $3) as r', [DEAL, [ev], rid()]);
      expect(sent.queued).toBeGreaterThan(0);
      await salesSends(false);
      expect((await mark(ev)).outcome).toBe('existing');
      expect((await h.messages(DEAL, 'hotel_voucher')).filter((m) => m.status === 'queued').length).toBe(sent.queued);
    });
  });
});
