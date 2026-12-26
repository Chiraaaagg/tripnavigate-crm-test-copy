import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isLeadStale } from '@/modules/leads/dto';
import { type Actor, FIXTURE_USERS as U, SYNTHETIC_INTAKE_CONFIG as CONFIG, type TestDb, createTestDb, resetActor, setActor } from '../helpers/db';
import { observed } from './audit-support';

/**
 * Audit scenarios of the Bitrix intake (branch claude/bug-audit-tests): what a
 * full check, a re-read and a reminder do to stored rows over time. Time passes
 * by moving stored timestamps back. Synthetic portal and records only; every
 * scenario is rolled back.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const SVC: Actor = { userId: null, role: 'service_role' };
const ADMIN: Actor = { userId: U.adminJodhpur };
const MEMBER = 'SYNTHETIC_MEMBER_0001';
const WON = 'C7:WON';
const see = <T>(name: string, scenario: () => Promise<T>) => observed(name, () => db, scenario);

async function one<T>(actor: Actor, sql: string, params: unknown[] = []): Promise<T> {
  await setActor(db, actor);
  const rows = await db.query<{ r: T }>(sql, params);
  await resetActor(db);
  return rows[0]!.r;
}
interface Item { inboxId: string; lockToken: string }
interface Queued { inboxId: string | null; duplicate: boolean; upToDate: boolean }
let ts = 1_812_000_000;
const event = async (kind: 'DEAL' | 'LEAD', id: number) =>
  (await one<{ inboxId: string }>(SVC, 'select public.integration_record_bitrix_event($1, $2, $3, $4) as r', [MEMBER, `ONCRM${kind}UPDATE`, id, (ts += 1)])).inboxId;
async function claim(inboxId: string): Promise<Item> {
  await setActor(db, SVC);
  const rows = await db.query<{ r: Item }>('select r from public.integration_claim_inbox(100, 60) as r');
  await resetActor(db);
  const item = rows.map((x) => x.r).find((x) => x.inboxId === inboxId);
  if (!item) throw new Error('row was not claimed');
  return item;
}
const apply = (item: Item, snapshot: Record<string, unknown>, kind: 'deal' | 'lead' = 'deal') =>
  one<{ outcome: string; reasonCode: string | null }>(SVC, `select public.integration_apply_bitrix_${kind}($1, $2, $3::jsonb) as r`,
    [item.inboxId, item.lockToken, JSON.stringify(snapshot)]);
const MODIFIED = '2026-10-03T10:00:00+05:30';
const VERSION = Date.parse(MODIFIED) / 1000;
const deal = (id: number, o: Record<string, unknown> = {}) => ({
  id: String(id), title: `Synthetic audit deal ${id}`, stageId: WON, categoryId: '7', assignedById: '101',
  dateCreate: '2026-10-02T09:00:00+05:30', dateModify: MODIFIED, leadId: '', ...o,
});
const importDeal = async (snapshot: { id: string }) => apply(await claim(await event('DEAL', Number(snapshot.id))), snapshot);
const enqueue = (id: number) => one<Queued>(SVC, 'select public.integration_enqueue_reconcile($1, $2, $3) as r', [MEMBER, id, VERSION]);
const stored = async (id: number) =>
  (await db.query<{ stage: string; title: string; late: boolean }>(
    `select source_stage_id as stage, title, last_verified_at < now() - interval '24 hours' as late
     from public.deals where source_portal = $1 and source_deal_id = $2`, [MEMBER, id]))[0] ?? null;
const openRows = async (id: number) =>
  Number((await db.query<{ n: string }>(
    `select count(*)::text as n from public.integration_inbox where source_object = 'deal' and source_deal_id = $1
       and status in ('pending', 'processing', 'failed')`, [id]))[0]!.n);
/** Deal scope mode with Won as the only entry stage, and an empty queue. */
async function wonOnly() {
  await db.query(`update public.integration_intake_config set deal_intake_mode = 'scope', lead_intake_mode = 'scope',
    deal_entry_stage_ids = array['${WON}'] where id = $1`, [CONFIG]);
  await db.exec(`delete from public.integration_inbox where status in ('pending', 'processing', 'failed')`);
}
/** One complete daily full check that lists these Deals at VERSION. */
async function fullCheck(ids: number[]) {
  const job = await one<{ jobId: string; lockToken: string }>(SVC, 'select public.integration_resync_next($1, 60) as r', [MEMBER]);
  await one(SVC, 'select public.integration_resync_page($1, $2, $3::jsonb, $4, true) as r',
    [job.jobId, job.lockToken, JSON.stringify(ids.map((id) => ({ id, modified: VERSION }))), ids.length]);
  return one<{ done: boolean; result?: { missing: number; keptAfterStageMove: number } }>(SVC, 'select public.integration_resync_finish($1, $2) as r', [job.jobId, job.lockToken]);
}

describe('a Deal that waited for its owner to be linked', () => {
  const scenario = see('deal waits for a linked owner', async () => {
    await wonOnly();
    await db.query('delete from public.bitrix_user_mappings where portal_member_id = $1 and bitrix_user_id = 102', [MEMBER]);
    const dayOne = await enqueue(32001);
    const first = await apply(await claim(dayOne.inboxId!), deal(32001, { assignedById: '102' }));
    await one(ADMIN, 'select public.integration_link_bitrix_user($1, 102) as r', [U.salesDelhiB]);
    const check = await fullCheck([32001]);
    return { first: first.reasonCode, stored: await stored(32001), waiting: await openRows(32001), missing: check.result?.missing ?? null, done: check.done };
  });
  it('today: the next full check does not bring it in', async () => {
    expect(await scenario()).toEqual({ first: 'unmapped_owner', stored: null, waiting: 0, missing: 1, done: true });
  });
  it.fails('expected: after the link the next full check reads it again', async () => {
    const o = await scenario();
    expect(o.stored !== null || o.waiting > 0).toBe(true);
  });
});

describe('the daily full check and the 24-hour rule', () => {
  const scenario = see('daily check spacing', async () => {
    await wonOnly();
    await importDeal(deal(32011));
    await fullCheck([32011]);
    // The 5-minute tick comes one second before the last daily job is 24 hours old.
    await db.exec(`update public.integration_resync_jobs set created_at = now() - interval '23 hours 59 minutes 59 seconds'`);
    const tick = await one<unknown>(SVC, 'select public.integration_resync_next($1, 60) as r', [MEMBER]);
    // One minute later, four minutes before the next tick: the Deal was verified five seconds after that job began.
    await db.query(`update public.deals set last_verified_at = now() - interval '24 hours 54 seconds' where source_deal_id = 32011`);
    return { queuedAtTick: tick !== null, late: (await stored(32011))!.late };
  });
  it('today: until the next tick the Deal counts as not verified for 24 hours', async () => {
    expect(await scenario()).toEqual({ queuedAtTick: false, late: true });
  });
  it.fails('expected: a healthy daily check keeps every listed Deal inside the 24-hour rule', async () => {
    const o = await scenario();
    expect(o.queuedAtTick || !o.late).toBe(true);
  });
});

describe('stored rows the full check does not list', () => {
  const scenario = see('stored deal after a stage move, and an unchanged lead', async () => {
    await wonOnly();
    await importDeal(deal(32021));
    await importDeal(deal(32021, { stageId: 'C7:EXECUTING', dateModify: '2026-10-03T11:00:00+05:30' }));
    const lead = await apply(await claim(await event('LEAD', 42021)), {
      id: '42021', title: 'Synthetic audit lead', statusId: 'NEW', sourceId: 'WEBFORM', assignedById: '101',
      dateCreate: '2026-10-04T11:00:00+05:30', dateModify: '2026-10-04T11:00:00+05:30',
    }, 'lead');
    await db.query(`update public.deals set last_verified_at = now() - interval '25 hours' where source_deal_id = 32021`);
    await db.query(`update public.crm_leads set last_verified_at = now() - interval '25 hours' where source_lead_id = 42021`);
    const check = await fullCheck([]);
    const [l] = await db.query<{ v: string }>('select last_verified_at::text as v from public.crm_leads where source_lead_id = 42021');
    return { stage: (await stored(32021))!.stage, kept: (check.result?.keptAfterStageMove ?? 0) >= 1, dealLate: (await stored(32021))!.late,
      dealWaiting: await openRows(32021), lead: lead.outcome, leadLate: isLeadStale(new Date(l!.v).toISOString()) };
  });
  it('today: after a full check the moved Deal and the unchanged Lead still count as late', async () => {
    expect(await scenario()).toEqual({ stage: 'C7:EXECUTING', kept: true, dealLate: true, dealWaiting: 0, lead: 'created', leadLate: true });
  });
  it.fails('expected: a full check verifies a stored Deal that left the entry stage', async () => {
    const o = await scenario();
    expect(!o.dealLate || o.dealWaiting > 0).toBe(true);
  });
  it.fails('expected: an unchanged Lead is not late while the sync is healthy', async () => {
    expect((await scenario()).leadLate).toBe(false);
  });
});

describe('re-reading one Deal', () => {
  const sameSecond = see('two reads of one second, applied in the other order', async () => {
    await wonOnly();
    await importDeal(deal(32031, { dateModify: '2026-10-03T09:00:00+05:30' }));
    const older = await claim(await event('DEAL', 32031));
    // The second event waits for the first in one queue; a second worker holds its own row.
    const newer = await claim(await event('DEAL', 32031));
    await apply(newer, deal(32031, { title: 'Second edit' }));
    const late = await apply(older, deal(32031, { title: 'First edit' }));
    return { title: (await stored(32031))!.title, late: late.outcome, next: await enqueue(32031) };
  });
  it('today: the older read wins and the next check answers "up to date"', async () => {
    expect(await sameSecond()).toMatchObject({ title: 'First edit', late: 'updated', next: { upToDate: true, inboxId: null } });
  });
  it.fails('expected: the later content stays, or the Deal is read again', async () => {
    const o = await sameSecond();
    expect(o.title === 'Second edit' || !o.next.upToDate).toBe(true);
  });

  const factsMissing = see('deal stored, trip facts step failed', async () => {
    await wonOnly();
    await importDeal(deal(32041)); // the worker's separate facts step never ran (it failed once)
    const next = await enqueue(32041);
    const check = await fullCheck([32041]);
    return { upToDate: next.upToDate, waiting: await openRows(32041), done: check.done };
  });
  it('today: neither the next pull nor the full check reads the Deal again', async () => {
    expect(await factsMissing()).toEqual({ upToDate: true, waiting: 0, done: true });
  });
  it.fails('expected: a missing facts step is repeated by a later read', async () => {
    const o = await factsMissing();
    expect(!o.upToDate || o.waiting > 0).toBe(true);
  });
});

describe('a trip reminder in the quiet hours', () => {
  const held = see('one-day reminder queued at 21:30', async () => {
    const [r] = await db.query<{ at: string }>(
      `select to_char(authz.cmsg_not_before('trip_reminder', '2027-01-10 21:30+05:30') at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') as at`);
    return r!.at;
  });
  it('today: a "1 day to go" reminder of a trip on 11 January goes out on the travel day', async () => {
    expect(await held()).toBe('2027-01-11 08:00');
  });
});
