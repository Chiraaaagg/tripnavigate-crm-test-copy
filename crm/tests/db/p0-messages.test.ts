import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sendWhatsAppTemplate } from '@/lib/whatsapp/interakt';
import { type DispatchDeps, dispatchCustomerMessages } from '@/modules/customer-messages/server/dispatch';
import { type TestDb, asOwner, createTestDb, expectDbError, resetActor } from '../helpers/db';
import { HOTEL_ITEM, dayFrom } from './acc-support';
import { DEAL, OWNER, SQL3, WORKER, acc3Helpers, rid } from './acc3-support';

/**
 * Phase 0, track 2: customer messages.
 *   S-08 (20270103000200): a trip reminder never says the wrong number of days.
 *   S-07: a WhatsApp message is not sent a second time by itself after a 5xx answer (the real sender and
 *   adapter with a stubbed provider, on the real queue).
 * Synthetic data only; every case is rolled back.
 */

let db: TestDb;
const h = acc3Helpers(() => db);
const { one, owner } = h;

/**
 * The database clock. now() cannot be set, so the functions that read it are replaced, inside the
 * rolled-back transaction, by their own definition with now() swapped for the wanted time.
 */
const CLOCKED = [
  'authz.finance_today()', 'authz.customer_trip_reminders()', 'authz.cmsg_enqueue_core(uuid,text,text,jsonb,jsonb,text[],text,uuid,uuid,uuid)',
  'public.customer_message_claim(text,integer,integer)', 'public.customer_message_complete(uuid,text,boolean,text,text)',
];
const originals = new Map<string, string>();

beforeAll(async () => {
  db = await createTestDb();
  await asOwner(db, async () => {
    for (const sig of CLOCKED) {
      const [row] = await owner<{ d: string }>('select pg_get_functiondef($1::regprocedure) as d', [sig]);
      expect(row!.d, sig).toContain('now()');
      originals.set(sig, row!.d);
    }
  });
});
afterAll(async () => {
  await db?.close();
});

/** Sets the clock to `time` India time, `days` from today. */
async function clock(days: number, time: string): Promise<void> {
  await resetActor(db);
  const at = `${dayFrom(days)} ${time}+05:30`;
  for (const def of originals.values()) await owner(def.replaceAll('now()', `'${at}'::timestamptz`));
}

/** A live Deal with a confirmed, approved booking that starts `days` from today; trip reminders On. */
async function tripIn(days: number): Promise<string> {
  const trip = { start: dayFrom(days), end: dayFrom(days + 2) };
  const facts = { ...(HOTEL_ITEM.facts as Record<string, unknown>), checkIn: trip.start, checkOut: trip.end };
  await h.approvedBooking(DEAL, { items: [{ ...HOTEL_ITEM, facts }], trip });
  await h.liveDeal();
  await h.messagesOn(['trip_reminder']);
  return trip.start;
}

type Result = { beforeTen: number; rows: number; missed: number };
const runTask = async () => {
  await resetActor(db);
  return (await owner<{ r: Result }>('select authz.customer_trip_reminders() as r'))[0]!.r;
};
const reminders = () => h.messages(DEAL, 'trip_reminder');
const states = async () => (await reminders()).map((m) => `${m.event_key}:${m.status}/${m.skip_reason ?? ''}`);
const ofDeal = async (lease = 60) => (await h.msgClaim(25, 'p0-test', lease)).filter((m) => m.dealId === DEAL);
const complete = (id: string, ok: boolean, error: string | null) =>
  one<{ status: string }>(WORKER, SQL3.complete, [id, 'p0-test', ok, ok ? `p0-${id}` : null, error]);

describe('when reminders are queued', () => {
  it('from 10:00 to 20:59 India time; never into the quiet hours', async () => {
    await asOwner(db, async () => {
      const start = await tripIn(1);
      await clock(0, '09:59:59');
      expect(await runTask()).toEqual({ beforeTen: 1, rows: 0, missed: 0 });
      for (const time of ['21:00:00', '21:30:00', '23:59:59']) {
        await clock(0, time);
        const r = await runTask();
        expect(r, time).toMatchObject({ beforeTen: 0, rows: 0 });
        expect(r.missed, time).toBeGreaterThanOrEqual(1);
      }
      expect(await reminders()).toEqual([]);

      await clock(0, '20:59:59');
      const r = await runTask();
      expect(r).toMatchObject({ beforeTen: 0, missed: 0 });
      expect(r.rows).toBeGreaterThanOrEqual(2);
      expect(await states()).toEqual([`d1:${start}:queued/`, `d1:${start}:queued/`]);
      // Due at once, not held until 08:00.
      expect(await ofDeal()).toHaveLength(2);
    });
  });

  it('missed counts a trip of the day without a reminder row, only while a trip reminder switch is On', async () => {
    await asOwner(db, async () => {
      const start = await tripIn(3);
      await clock(0, '21:15:00');
      const before = (await runTask()).missed;
      await h.enqueue(DEAL, 'trip_reminder', `d3:${start}`, { daysLeft: '3' });
      expect((await runTask()).missed).toBe(before - 1);
    });
    await asOwner(db, async () => {
      await tripIn(3);
      await h.switchOff('trip_reminder', 'email');
      await h.switchOff('trip_reminder', 'whatsapp');
      await clock(0, '21:15:00');
      expect((await runTask()).missed).toBe(0);
    });
  });
});

describe('the audit cases end with no wrong message', () => {
  it('(a) booked at 21:30 for a trip tomorrow: nothing is queued, and nothing goes out on the travel day', async () => {
    await asOwner(db, async () => {
      await tripIn(1);
      await clock(0, '21:30:00');
      await runTask();
      for (const time of ['08:00:00', '10:00:00']) {
        await clock(1, time);
        await runTask();
        expect(await ofDeal(), time).toEqual([]);
      }
      expect(await reminders()).toEqual([]);
    });
  });

  it('(b) a retry held until 08:00 the next day is skipped as too_late, on both channels', async () => {
    await asOwner(db, async () => {
      const start = await tripIn(3);
      await clock(0, '20:58:00');
      await runTask();
      const claimed = await ofDeal();
      expect(claimed).toHaveLength(2);
      for (const m of claimed) expect(await complete(m.id, false, 'provider_error')).toMatchObject({ status: 'queued' });
      await clock(1, '08:00:00');
      expect(await ofDeal()).toEqual([]);
      expect(await states()).toEqual([`d3:${start}:skipped/too_late`, `d3:${start}:skipped/too_late`]);
      // Nothing brings it back.
      await clock(1, '12:00:00');
      await runTask();
      expect(await ofDeal()).toEqual([]);
    });
  });

  it('(c) the timer did not run on the day: no late reminder with a wrong count the day after', async () => {
    await asOwner(db, async () => {
      await tripIn(3);
      await clock(1, '10:00:00');
      await runTask();
      expect(await reminders()).toEqual([]);
      expect(await ofDeal()).toEqual([]);
    });
  });
});

describe('the day is checked again at send time', () => {
  it.each([[3, 'd3'], [1, 'd1']] as const)('%i day(s) before: sent, with the right count', async (days, prefix) => {
    await asOwner(db, async () => {
      const start = await tripIn(days);
      await clock(0, '10:00:00');
      await runTask();
      const claimed = await ofDeal();
      expect(claimed.map((m) => (m.params as { daysLeft: string }).daysLeft)).toEqual([String(days), String(days)]);
      for (const m of claimed) expect(await complete(m.id, true, null)).toMatchObject({ status: 'sent' });
      expect(await states()).toEqual([`${prefix}:${start}:sent/`, `${prefix}:${start}:sent/`]);
    });
  });

  it('a d3 row claimed with 2 days left is skipped as too_late', async () => {
    await asOwner(db, async () => {
      const start = await tripIn(2);
      await clock(0, '12:00:00');
      await h.enqueue(DEAL, 'trip_reminder', `d3:${start}`, { daysLeft: '3' });
      expect(await ofDeal()).toEqual([]);
      expect(await states()).toEqual([`d3:${start}:skipped/too_late`, `d3:${start}:skipped/too_late`]);
    });
  });

  it('a reminder for a date the trip no longer starts on is not sent', async () => {
    await asOwner(db, async () => {
      await tripIn(6);
      await clock(0, '12:00:00');
      await h.enqueue(DEAL, 'trip_reminder', `d1:${dayFrom(1)}`, { daysLeft: '1' });
      expect(await ofDeal()).toEqual([]);
      expect((await reminders()).map((m) => m.skip_reason)).toEqual(['too_late', 'too_late']);
    });
  });

  it('a claim whose lease runs past midnight does not take it', async () => {
    await asOwner(db, async () => {
      const start = await tripIn(1);
      await clock(0, '20:00:00');
      await runTask();
      await clock(0, '23:59:30');
      expect(await ofDeal(120)).toEqual([]);
      expect(await states()).toEqual([`d1:${start}:skipped/too_late`, `d1:${start}:skipped/too_late`]);
    });
  });

  it('a worker that died after sending: the e-mail is tried again on the same day, and is unknown (not skipped) the day after', async () => {
    await asOwner(db, async () => {
      const start = await tripIn(1);
      await clock(0, '20:00:00');
      await runTask();
      const email = (await ofDeal()).find((m) => m.channel === 'email')!;
      // Lease over, still the right day: the e-mail goes again under its own id (Resend stops a double).
      await clock(0, '20:30:00');
      expect((await ofDeal()).map((m) => m.id)).toEqual([email.id]);

      // The day after: it may have gone out, so it is not "skipped".
      await clock(1, '08:00:00');
      expect(await ofDeal()).toEqual([]);
      expect(await states()).toEqual([`d1:${start}:unknown/`, `d1:${start}:unknown/`]);
      expect(await h.messageRow(email.id)).toMatchObject({ status: 'unknown', last_error_code: 'unknown_outcome', skip_reason: null });
      expect((await h.alerts('customer_message_alerts')).filter((a) => a.message_id === email.id)).toHaveLength(1);
      expect((await h.audits('messages.failed')).filter((a) => (a.details as { messageId: string }).messageId === email.id).map((a) => a.details))
        .toEqual([expect.objectContaining({ channel: 'email', type: 'trip_reminder', errorCode: 'unknown_outcome' })]);

      // Never sent again by itself; a late delivery report puts it right.
      await clock(1, '12:00:00');
      await runTask();
      expect(await ofDeal()).toEqual([]);
      await one(WORKER, SQL3.eventRecord, ['resend', 'p0-delivered-1', email.id, 'delivered', null, null]);
      expect(await h.messageRow(email.id)).toMatchObject({ status: 'delivered', last_error_code: null });
    });
  });

  it('the same after the last allowed attempt: unknown, not "failed"', async () => {
    await asOwner(db, async () => {
      await tripIn(1);
      await h.switchOff('trip_reminder', 'whatsapp');
      await clock(0, '12:00:00');
      await runTask();
      const times = ['12:00:00', '12:10:00', '12:20:00', '12:30:00'];
      for (const time of times) {
        await clock(0, time);
        expect(await ofDeal(), time).toHaveLength(1);
      }
      await clock(1, '08:00:00');
      expect(await ofDeal()).toEqual([]);
      expect((await reminders()).map((m) => `${m.status}/${m.attempts}/${m.last_error_code}`)).toEqual(['unknown/4/unknown_outcome']);
    });
  });

  it('Send again: goes out on the same day, is skipped the day after', async () => {
    await asOwner(db, async () => {
      const start = await tripIn(1);
      await clock(0, '11:00:00');
      await runTask();
      const email = (await ofDeal()).find((m) => m.channel === 'email')!;
      await complete(email.id, false, 'rejected');
      await one(OWNER, SQL3.resend, [email.id, rid()]);
      const again = (await ofDeal())[0]!;
      expect((await h.messageRow(again.id)).event_key).toBe(`d1:${start}:r1`);
      await complete(again.id, false, 'rejected');
      await clock(1, '11:00:00');
      await one(OWNER, SQL3.resend, [email.id, rid()]);
      expect(await ofDeal()).toEqual([]);
      expect((await reminders()).filter((m) => m.resend_of === email.id).map((m) => `${m.status}/${m.skip_reason ?? ''}`))
        .toEqual(['failed/', 'skipped/too_late']);
    });
  });

  it('an unreadable key is never right and never an error; other message types keep waiting for 08:00 and go', async () => {
    await asOwner(db, async () => {
      const start = await tripIn(1);
      await h.messagesOn(['booking_changed']);
      await clock(0, '12:00:00');
      const keys = ['perf', 'd1:', 'd1:2026-99-99', `d2:${start}`, `d1:${start}x`, `x\nd1:${start}`];
      for (const key of keys) await h.enqueue(DEAL, 'trip_reminder', key, { daysLeft: '1' });
      expect(await ofDeal()).toEqual([]);
      const rows = await reminders();
      expect(rows).toHaveLength(keys.length * 2);
      expect(rows.every((m) => m.skip_reason === 'too_late')).toBe(true);

      await clock(0, '21:30:00');
      await h.enqueue(DEAL, 'booking_changed', 'cr:p0');
      expect(await ofDeal()).toEqual([]);
      await clock(1, '08:00:00');
      expect((await ofDeal()).map((m) => m.type)).toEqual(['booking_changed', 'booking_changed']);
    });
  });
});

describe('WhatsApp after a provider error', () => {
  /** The real sender and adapter on the real queue; Interakt answers with each status in turn. */
  async function sendWith(statuses: number[], passes: number) {
    const fetchImpl = vi.fn(async () => {
      const status = statuses.shift() ?? 200;
      return { ok: status < 300, status, json: async () => ({ result: status < 300, id: 'wa-p0' }) };
    });
    const deps: DispatchDeps = {
      worker: 'p0-sender',
      claim: (worker, limit, lease) => one(WORKER, SQL3.claim, [worker, limit, lease]),
      complete: async (id, worker, ok, providerId, code) => { await one(WORKER, SQL3.complete, [id, worker, ok, providerId, code]); },
      release: async () => { throw new Error('nothing to release'); },
      sleep: async () => undefined,
      sendEmail: async () => { throw new Error('no e-mail here'); },
      sendWhatsApp: (message) => sendWhatsAppTemplate(message, { apiKey: 'synthetic', fetchImpl }),
      readFile: async () => null,
      signedUrl: async () => null,
    };
    await h.approvedBooking();
    await h.liveDeal();
    await h.messagesOn(['payment_received'], ['whatsapp']);
    await h.enqueue(DEAL, 'payment_received', 'receipt:p0', { amountPaise: '100', balancePaise: '0' });
    for (let i = 0; i < passes; i += 1) {
      await h.dueNow();
      await dispatchCustomerMessages(deps);
    }
    const [row] = await h.messages(DEAL, 'payment_received');
    return { requests: fetchImpl.mock.calls.length, row: row! };
  }

  it('504 then 200: one request only, status unknown, staff are told and may send again', async () => {
    await asOwner(db, async () => {
      const { requests, row } = await sendWith([504, 200], 5);
      expect(requests).toBe(1);
      expect(row).toMatchObject({ status: 'unknown', last_error_code: 'unknown_outcome' });
      expect((await h.alerts('customer_message_alerts')).filter((a) => a.message_id === row.id)).toHaveLength(1);
      await one(OWNER, SQL3.resend, [row.id, rid()]);
      expect((await h.messages(DEAL, 'payment_received')).map((m) => m.status)).toEqual(['unknown', 'queued']);
    });
  });

  it('429 then 200: not taken the first time, so it is tried again and sent', async () => {
    await asOwner(db, async () => {
      const { requests, row } = await sendWith([429, 200], 3);
      expect(requests).toBe(2);
      expect(row).toMatchObject({ status: 'sent', attempts: 2 });
    });
  });

  it('400: refused for good', async () => {
    await asOwner(db, async () => {
      const { requests, row } = await sendWith([400, 200], 3);
      expect(requests).toBe(1);
      expect(row).toMatchObject({ status: 'failed', last_error_code: 'rejected' });
    });
  });
});

describe('fences', () => {
  it('claim stays worker only; the task and the new check are for no API role; definer with an empty search path', async () => {
    await asOwner(db, async () => {
      const claim = 'public.customer_message_claim(text,integer,integer)';
      const inner = ['authz.customer_trip_reminders()', 'authz.cmsg_reminder_day_ok(uuid,text,timestamp with time zone)'];
      expect(await h.canExecute('service_role', claim)).toBe(true);
      for (const role of ['anon', 'authenticated']) expect(await h.canExecute(role, claim), role).toBe(false);
      for (const sig of inner) for (const role of ['anon', 'authenticated', 'service_role']) expect(await h.canExecute(role, sig), `${role} ${sig}`).toBe(false);
      for (const sig of [claim, ...inner]) {
        const [p] = await owner<{ prosecdef: boolean; proconfig: string[] }>('select prosecdef, proconfig from pg_proc where oid = $1::regprocedure', [sig]);
        expect(p, sig).toEqual({ prosecdef: true, proconfig: ['search_path=""'] });
      }
    });
  });

  it('the list of skip reasons still refuses an unknown one', async () => {
    await asOwner(db, async () => {
      await tripIn(1);
      await h.enqueue(DEAL, 'trip_reminder', 'd1:x');
      await expectDbError(db, () => owner(`update public.customer_messages set status = 'skipped', skip_reason = 'later' where deal_id = $1`, [DEAL]),
        { code: '23514' });
    });
  });
});
