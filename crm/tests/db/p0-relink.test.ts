import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApplyResult, ClaimedInboxItem } from '@/modules/integration/contracts';
import {
  type Actor,
  FIXTURE_USERS as U,
  SYNTHETIC_INTAKE_CONFIG as CONFIG,
  type TestDb,
  asOwner,
  createTestDb,
  migrationFiles,
  resetActor,
  setActor,
} from '../helpers/db';

/**
 * Phase 0, track 3 (audit S-01), migration 20270103000300: after a Bitrix owner is
 * linked to an active Sales person of the branch, the Deals parked as "owner not
 * linked" are read again by the scheduled sync, at most 50 open at a time and least
 * recently tried first, so every Deal of that owner comes in by itself.
 *
 * The worker is played by drain(): the same claim (25 at a time, until fewer come
 * back) and the same apply function as the app; "Bitrix" is a map from Deal id to
 * owner. A test is one rolled-back transaction, in which now() stands still, so
 * later() moves the stored times back instead. Synthetic fixtures only (portal
 * SYNTHETIC_MEMBER_0001, pilot branch Delhi, Deal ids 5000-9999 of 2026-09-15).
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
const BATCH = 25;
const OPEN_LIMIT = 50;
const MODIFIED = Date.parse('2026-09-15T10:00:00+05:30') / 1000;
let ts = 1_805_000_000;

async function run<T>(actor: Actor, sql: string, params: unknown[] = []): Promise<T[]> {
  await setActor(db, actor);
  const rows = await db.query<{ r: T }>(sql, params);
  await resetActor(db);
  return rows.map((x) => x.r);
}
const owner = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await db.query<{ r: T }>(sql, params))[0]!.r;
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

/** A rolled-back case that starts with no open queue row (a shared CI database may hold some). */
const scenario = (fn: () => Promise<void>) =>
  asOwner(db, async () => {
    await db.query(
      `update public.integration_inbox set status = 'ignored', lock_token = null, locked_until = null, next_attempt_at = null, processed_at = now()
       where status in ('pending', 'processing', 'failed')`,
    );
    await db.query(
      `update public.integration_inbox set reason_code = 'scope_changed'
       where reason_code in ('unmapped_owner', 'owner_not_in_pilot_branch')`,
    );
    await fn();
  });

/** The stored times move back: "minutes" have passed. */
async function later(minutes: number): Promise<void> {
  await db.query(
    `update public.integration_inbox i set received_at = i.received_at - d.v, processed_at = i.processed_at - d.v, last_error_at = i.last_error_at - d.v,
       updated_at = i.updated_at - d.v, next_attempt_at = i.next_attempt_at - d.v, locked_until = i.locked_until - d.v
     from (select make_interval(mins => $1::integer) as v) d`,
    [minutes],
  );
  await db.query('update public.integration_sync_schedule set parked_recheck_at = parked_recheck_at - make_interval(mins => $1::integer)', [minutes]);
}

const reconcile = async (id: number, modified = MODIFIED) =>
  (await run<{ inboxId: string | null; duplicate?: boolean }>(SVC, 'select public.integration_enqueue_reconcile($1, $2, $3) as r', [MEMBER, id, modified]))[0]!;
const event = async (id: number) =>
  (await run<{ inboxId: string }>(SVC, 'select public.integration_record_bitrix_event($1, $2, $3, $4) as r', [MEMBER, 'ONCRMDEALUPDATE', id, (ts += 1)]))[0]!;
const claim = (limit = BATCH) => run<ClaimedInboxItem>(SVC, 'select r from public.integration_claim_inbox($1, 60) as r', [limit]);
const apply = async (item: ClaimedInboxItem, assignedById: number) =>
  (
    await run<ApplyResult>(SVC, 'select public.integration_apply_bitrix_deal($1, $2, $3::jsonb) as r', [
      item.inboxId,
      item.lockToken,
      JSON.stringify({
        id: item.sourceDealId,
        sourceId: 'SYNTHETIC_SRC',
        title: `Synthetic relink deal ${item.sourceDealId}`,
        stageId: 'C7:NEW',
        categoryId: '7',
        assignedById: String(assignedById),
        dateCreate: '2026-09-15T10:00:00+05:30',
        dateModify: '2026-09-15T10:00:00+05:30',
      }),
    ])
  )[0]!;

type Bitrix = Map<number, number>;
/** One worker run: claims until fewer than a full batch comes back. Returns the Deal ids it read, in order. */
async function drain(bitrix: Bitrix): Promise<number[]> {
  const read: number[] = [];
  for (;;) {
    const items = await claim();
    for (const item of items) {
      read.push(Number(item.sourceDealId));
      await apply(item, bitrix.get(Number(item.sourceDealId))!);
    }
    if (items.length < BATCH) return read;
  }
}
const requeue = () => owner<number>('select authz.requeue_parked_owner_deals() as r');
const asked = () => owner<string | null>('select parked_recheck_at::text as r from public.integration_sync_schedule');
/** Scheduled runs, 5 minutes apart, until the pass is over. Returns the Deal ids read per run. */
async function runPass(bitrix: Bitrix, limit = 60): Promise<number[][]> {
  const runs: number[][] = [];
  while ((await asked()) !== null) {
    if (runs.length >= limit) throw new Error('the pass does not end');
    await later(5);
    await requeue();
    runs.push(await drain(bitrix));
  }
  return runs;
}
/** Deals of these owners arrive from the daily check and park. */
async function park(bitrix: Bitrix): Promise<void> {
  for (const id of bitrix.keys()) await reconcile(id);
  await drain(bitrix);
  await later(24 * 60);
}
const stored = async (ids: number[]) =>
  (
    await db.query<{ id: string }>('select source_deal_id::text as id from public.deals where source_portal = $1 and source_deal_id = any($2::bigint[]) order by source_deal_id', [
      MEMBER,
      ids,
    ])
  ).map((r) => Number(r.id));
const inbox = (id: number) =>
  db.query<{ status: string; reason_code: string | null; attempts: number }>(
    'select status, reason_code, attempts from public.integration_inbox where source_deal_id = $1 order by received_at, id',
    [id],
  );
const open = () => owner<number>(`select count(*)::int as r from public.integration_inbox where status in ('pending', 'processing', 'failed')`);
const link = (staff: string, bitrix: number) => run<{ dealsChanged: number }>(ADMIN, 'select public.integration_link_bitrix_user($1, $2) as r', [staff, bitrix]);
const unlink = (staff: string) => run(ADMIN, 'select public.integration_unlink_bitrix_user($1) as r', [staff]);
/** Sales Delhi B (linked to 102 in the fixture) becomes the person for another Bitrix user. */
async function relink(bitrix: number, staff: string = U.salesDelhiB): Promise<void> {
  await unlink(staff);
  await link(staff, bitrix);
}

describe('the audit case', () => {
  it('a Deal parked before the link comes in on the next scheduled run, although the daily check skips it', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[8201, 777]]);
      await park(bitrix);
      expect(await inbox(8201)).toEqual([{ status: 'needs_review', reason_code: 'unmapped_owner', attempts: 1 }]);
      // The daily check sees the same Bitrix version again: nothing is queued (the original fault).
      expect(await reconcile(8201)).toMatchObject({ duplicate: true });
      expect(await open()).toBe(0);

      await relink(777);
      expect(await reconcile(8201)).toMatchObject({ duplicate: true });
      await later(5);
      expect(await requeue()).toBe(1);
      expect(await drain(bitrix)).toEqual([8201]);
      expect(await stored([8201])).toEqual([8201]);
      expect(await owner('select owner_user_id as r from public.deals where source_deal_id = 8201 and source_portal = $1', [MEMBER])).toBe(U.salesDelhiB);
      expect(await inbox(8201)).toMatchObject([{ status: 'processed', attempts: 1 }]);
    });
  });

  it('the scheduled run itself hands the Deals over, and keeps running when that step fails', async () => {
    if (db.mode !== 'pglite') return; // a real stack would call the worker address
    await scenario(async () => {
      await park(new Map([[8202, 777]]));
      await relink(777);
      await later(5);
      await db.query('update public.integration_sync_schedule set enabled = false');
      await db.query('select authz.run_scheduled_bitrix_sync()');
      expect(await open()).toBe(0); // paused: nothing moves
      // The call to the worker is replaced: this database has no pg_net.
      await db.exec(`create schema if not exists net; create table net._http_response (id bigint, created timestamptz, status_code integer, timed_out boolean, error_msg text, content text);
        create table public.p0_calls (n integer);
        create or replace function authz.dispatch_bitrix_sync(p_url_secret text default 'x', p_bearer_secret text default 'x', p_bypass_secret text default 'x') returns bigint
        language plpgsql security definer set search_path = '' as $$ begin insert into public.p0_calls values (1); return null; end $$;`);
      await db.query('update public.integration_sync_schedule set enabled = true');
      await db.exec('savepoint before_run');
      await db.query('select authz.run_scheduled_bitrix_sync()');
      expect(await inbox(8202)).toMatchObject([{ status: 'pending' }]);
      expect(await owner('select count(*)::int as r from public.p0_calls')).toBe(1);

      await db.exec('rollback to savepoint before_run');
      await db.exec(`create or replace function authz.requeue_parked_owner_deals() returns integer
        language plpgsql security definer set search_path = '' as $$ begin raise exception 'synthetic failure'; end $$;`);
      await db.query('select authz.run_scheduled_bitrix_sync()');
      expect(await inbox(8202)).toMatchObject([{ status: 'needs_review' }]);
      expect(await owner('select count(*)::int as r from public.p0_calls')).toBe(1);
    });
  });
});

describe('more parked Deals than one batch', () => {
  it('every Deal of the linked owner arrives, each parked Deal is read once, and the pass ends', async () => {
    await scenario(async () => {
      // 130 Deals of two owners who stay unlinked come first in every order; the linked owner's 30 come last.
      const others = range(7000, 130);
      const mine = range(9000, 30);
      const bitrix: Bitrix = new Map([...others.map((id, i) => [id, i % 2 ? 778 : 779] as const), ...mine.map((id) => [id, 777] as const)]);
      await park(bitrix);
      expect(await owner('select count(*)::int as r from authz.parked_owner_deals($1)', [MEMBER])).toBe(160);

      await relink(777);
      const [audit] = await db.query<{ details: Record<string, unknown> }>(
        `select details from public.audit_events where action = 'integration.bitrix_user_linked' order by id desc limit 1`,
      );
      expect(audit!.details).toEqual({ bitrixUserId: 777, parkedDealsToCheck: 160 });

      const runs = await runPass(bitrix);
      expect(runs.map((r) => r.length)).toEqual([50, 50, 50, 10]); // 160 / 50
      expect(runs.flat().sort((a, b) => a - b)).toEqual([...others, ...mine]); // each Deal once
      expect(await stored(mine)).toEqual(mine);
      expect(await stored(others)).toEqual([]);
      for (const id of [others[0]!, others[129]!]) {
        expect(await inbox(id)).toEqual([{ status: 'needs_review', reason_code: 'unmapped_owner', attempts: 1 }]);
      }
      // Nothing more happens until somebody is linked again.
      await later(5);
      expect(await requeue()).toBe(0);
    });
  });

  it('a second owner linked in the middle of a pass: both owners are complete, and the Deals not tried yet go first', async () => {
    await scenario(async () => {
      const first = range(7000, 60);
      const second = range(7100, 60); // half of them is tried before the second link
      const rest = range(7200, 30);
      const bitrix: Bitrix = new Map([...first.map((id) => [id, 777] as const), ...second.map((id) => [id, 778] as const), ...rest.map((id) => [id, 779] as const)]);
      await park(bitrix);
      await relink(777);
      await later(5);
      await requeue();
      await drain(bitrix);
      await later(5);
      await requeue();
      expect(await drain(bitrix)).toEqual([...first.slice(50), ...second.slice(0, 40)]);

      await relink(778, U.salesDelhiA);
      const runs = await runPass(bitrix);
      expect(runs[0]).toEqual([...second.slice(40), ...rest]); // not tried yet, before the 40 tried minutes ago
      expect(runs.map((r) => r.length)).toEqual([50, 40]);
      expect(await stored([...first, ...second, ...rest])).toEqual([...first, ...second]);
    });
  });

  it('never more than 50 rows are open: a queue that is behind gets nothing added', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map(range(7000, 80).map((id) => [id, 778] as const));
      await park(bitrix);
      await relink(777);
      await later(5);
      for (const id of range(8000, 20)) await event(id);
      expect(await requeue()).toBe(OPEN_LIMIT - 20);
      expect(await requeue()).toBe(0);
      expect(await open()).toBe(OPEN_LIMIT);
    });
  });
});

describe('the rest of the queue', () => {
  it('a new Bitrix event and a changed Deal are claimed before the re-queued Deals', async () => {
    await scenario(async () => {
      await park(new Map(range(7000, 40).map((id) => [id, 778] as const)));
      await relink(777);
      await later(5);
      expect(await requeue()).toBe(40);
      await later(1); // the re-queued rows are due for longer
      await event(8001);
      await reconcile(8002);
      const items = await claim();
      expect(items).toHaveLength(BATCH);
      expect(items.map((i) => Number(i.sourceDealId))).toEqual(expect.arrayContaining([8001, 8002]));
    });
  });

  it('an event that joins a re-queued Deal moves that Deal out of the last group', async () => {
    await scenario(async () => {
      await park(new Map(range(7000, 40).map((id) => [id, 778] as const)));
      await relink(777);
      await later(5);
      await requeue();
      expect(await event(7039)).toMatchObject({ duplicate: true }); // joins the waiting row
      await event(8001);
      const ids = (await claim()).map((i) => Number(i.sourceDealId));
      expect(ids).toHaveLength(BATCH);
      expect(ids).toEqual(expect.arrayContaining([7039, 8001]));
    });
  });

  it('a pass marks its rows differently from staff "Try again"', async () => {
    await scenario(async () => {
      await park(new Map([[7001, 778], [7002, 778]]));
      await relink(777);
      const id = await owner<string>('select id as r from public.integration_inbox where source_deal_id = 7002');
      await run(ADMIN, 'select public.integration_retry_inbox($1) as r', [id]);
      await later(5);
      await requeue();
      expect(
        await db.query('select source_deal_id::int as id, origin, reason_code from public.integration_inbox where source_deal_id in (7001, 7002) order by 1'),
      ).toEqual([
        { id: 7001, origin: 'reconcile', reason_code: 'unmapped_owner' },
        { id: 7002, origin: 'manual_retry', reason_code: null },
      ]);
    });
  });

  it('a newer row that failed for good does not hide the parked Deal, and is itself never tried again', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[7001, 777], [7002, 778], [7003, 777]]);
      await park(new Map([[7001, 777], [7002, 778]]));
      for (const id of [7001, 7002, 7003]) await event(id); // 7003 was never parked
      for (const item of await claim()) {
        await run(SVC, `select public.integration_fail_inbox($1, $2, 'provider_bad_response', false) as r`, [item.inboxId, item.lockToken]);
      }
      await relink(777);
      const runs = await runPass(bitrix);
      expect(runs.flat()).toEqual([7001, 7002]); // once each
      expect(await stored([7001, 7002, 7003])).toEqual([7001]);
      expect(await inbox(7002)).toEqual([
        { status: 'needs_review', reason_code: 'unmapped_owner', attempts: 1 },
        { status: 'dead_letter', reason_code: null, attempts: 1 },
      ]);
      expect(await inbox(7003)).toEqual([{ status: 'dead_letter', reason_code: null, attempts: 1 }]);
    });
  });

  it('a row that waits for its next try does not keep the request alive', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[7001, 777]]);
      await park(bitrix);
      await relink(777);
      await event(8001);
      const [item] = await claim();
      await run(SVC, `select public.integration_fail_inbox($1, $2, 'provider_timeout', true) as r`, [item!.inboxId, item!.lockToken]);
      await db.query(`update public.integration_inbox set next_attempt_at = now() + interval '1 day' where source_deal_id = 8001`);
      await later(5);
      expect(await requeue()).toBe(1);
      await drain(bitrix);
      await later(5);
      await requeue();
      expect(await asked()).toBeNull();
      expect(await inbox(8001)).toMatchObject([{ status: 'failed' }]);
    });
  });

  it('a parked Deal whose own event row still waits for a try keeps the request alive until that row is settled', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[7001, 777], [7002, 778]]);
      await park(bitrix);
      await relink(777);
      await event(7001);
      // Bitrix does not answer for 7001: its event row uses up all its tries, one per hour here.
      let tries = 0;
      while ((await inbox(7001))[1]!.status !== 'dead_letter') {
        if (tries >= 8) throw new Error('the tries do not end');
        const items = await claim();
        for (const other of items.filter((i) => i.sourceDealId !== '7001')) await apply(other, 778);
        const item = items.find((i) => i.sourceDealId === '7001')!;
        await run(SVC, `select public.integration_fail_inbox($1, $2, 'provider_timeout', true) as r`, [item.inboxId, item.lockToken]);
        tries += 1;
        if (tries === 8) break; // all used
        await later(5);
        await requeue();
        if (tries === 1) expect(await inbox(7002)).toMatchObject([{ status: 'pending' }]); // the others go on
        expect((await inbox(7001))[0], `after try ${tries}`).toMatchObject({ status: 'needs_review' });
        expect(await asked(), `after try ${tries}`).not.toBeNull();
        await later(60);
      }
      expect(tries).toBe(8);
      expect(await inbox(7001)).toMatchObject([{ status: 'needs_review' }, { status: 'dead_letter', attempts: 8 }]);
      const runs = await runPass(bitrix); // ends, and only now reads the parked row
      expect(runs).toEqual([[7001]]);
      expect(await stored([7001, 7002])).toEqual([7001]);
    });
  });

  it('a parked Deal with an older open row is not re-queued beside it', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[7001, 777]]);
      await event(7001);
      const [older] = await claim();
      await run(SVC, `select public.integration_fail_inbox($1, $2, 'provider_timeout', true) as r`, [older!.inboxId, older!.lockToken]);
      await db.query(`update public.integration_inbox set next_attempt_at = now() + interval '1 day' where source_deal_id = 7001`);
      await later(1);
      await event(7001);
      await drain(bitrix); // the newer event parks
      await relink(777);
      await later(5);
      expect(await requeue()).toBe(0);
      expect(await inbox(7001)).toMatchObject([{ status: 'failed' }, { status: 'needs_review', reason_code: 'unmapped_owner' }]);
      expect(await asked()).not.toBeNull();
      // The older row is read at last: the parked row is then checked once, and the pass ends.
      await later(24 * 60);
      await drain(bitrix);
      expect(await stored([7001])).toEqual([7001]);
      await runPass(bitrix);
      expect((await inbox(7001)).map((i) => i.status)).not.toContain('needs_review');
    });
  });

  it('a Deal with an open or a newer row is left alone; other review reasons are never re-queued', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([7001, 7002, 7003].map((id) => [id, 778] as const));
      await park(bitrix);
      await relink(777);
      await later(5);
      await event(7001); // open row
      await db.query(
        `insert into public.integration_inbox (portal_member_id, source_object, event_type, source_deal_id, source_ts, dedupe_key, status, reason_code, processed_at)
         values ($1, 'deal', 'RECONCILE', 7002, 1, encode(sha256('p0-relink-newer'::bytea), 'hex'), 'ignored', 'not_eligible_category', now())`,
        [MEMBER],
      );
      await db.query(`update public.integration_inbox set reason_code = 'scope_changed' where source_deal_id = 7003`);
      expect(await requeue()).toBe(0);
      expect(await inbox(7003)).toMatchObject([{ status: 'needs_review', reason_code: 'scope_changed' }]);
    });
  });

  it('tries start again at 0; a Deal that fails for good is not tried again in the same pass, but is after the next link', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[7001, 777]]);
      await park(bitrix);
      await db.query('update public.integration_inbox set attempts = 7 where source_deal_id = 7001');
      await relink(777);
      await later(5);
      expect(await requeue()).toBe(1);
      const [item] = await claim();
      expect(item).toMatchObject({ sourceId: '7001', attempts: 1, origin: 'reconcile' });
      await run(SVC, `select public.integration_fail_inbox($1, $2, 'provider_bad_response', false) as r`, [item!.inboxId, item!.lockToken]);
      expect(await inbox(7001)).toMatchObject([{ status: 'dead_letter', attempts: 1 }]);
      await later(5);
      expect(await requeue()).toBe(0);
      expect(await asked()).toBeNull();

      await relink(777);
      await runPass(bitrix);
      expect(await stored([7001])).toEqual([7001]);
    });
  });

  it('the nightly inbox clean-up keeps parked, re-queued and re-read Deals', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[7001, 777], [7002, 778], [7003, 778]]);
      await park(bitrix);
      await later(40 * 24 * 60);
      await relink(777);
      await later(5);
      await requeue();
      const [mine] = await claim(1);
      await apply(mine!, bitrix.get(Number(mine!.sourceDealId))!);
      await db.query('update public.integration_sync_schedule set inbox_retention_days = 30');
      const before = await owner('select count(*)::int as r from public.integration_inbox where source_deal_id between 7001 and 7003');
      await db.query('select authz.prune_machine_logs()');
      expect(await owner('select count(*)::int as r from public.integration_inbox where source_deal_id between 7001 and 7003')).toBe(before);
      expect(await stored([7001])).toEqual([7001]);
    });
  });
});

describe('speed', () => {
  it('finds the parked Deals among 27,000 rows within 2 seconds, without planner statistics', async () => {
    await scenario(async () => {
      // 5,400 Deals with 5 rows each; the newest row of 1,191 of them is parked.
      await db.query(
        `insert into public.integration_inbox (portal_member_id, source_object, event_type, source_deal_id, source_ts, dedupe_key, status, reason_code,
           received_at, processed_at, updated_at, next_attempt_at)
         select $1, 'deal', 'ONCRMDEALUPDATE', 1000000 + d, 1700000000 + n, encode(sha256(convert_to('p0-speed-' || d || '-' || n, 'UTF8')), 'hex'),
           case when d <= 1191 then 'needs_review' else 'processed' end, case when d <= 1191 then 'unmapped_owner' end,
           t.at, t.at, t.at, null
         from generate_series(1, 5400) d, generate_series(1, 5) n, lateral (select now() - make_interval(days => 40 - n) as at) t`,
        [MEMBER],
      );
      const timed = async () => {
        const start = performance.now();
        expect(await owner('select count(*)::int as r from authz.parked_owner_deals($1)', [MEMBER])).toBe(1191); // the 50 in the queue again still count (waiting)
        return Math.round(performance.now() - start);
      };
      const without = await timed();
      await db.query('select authz.request_parked_deals_recheck()');
      await later(5);
      const start = performance.now();
      expect(await requeue()).toBe(OPEN_LIMIT);
      const handOver = Math.round(performance.now() - start);
      await db.exec('analyze public.integration_inbox');
      const withStatistics = await timed();
      expect(Math.max(without, withStatistics, handOver)).toBeLessThan(2000);
    });
  });
});

describe('who starts a pass', () => {
  const salesRole = (status: string) =>
    db.query(
      `update public.memberships m set status = $2 from public.integration_intake_config c
       where c.id = $3 and m.user_id = $1 and m.branch_id = c.pilot_branch_id and m.role_code = 'sales'`,
      [U.salesDelhiB, status, CONFIG],
    );

  it('linking somebody without an active Sales role starts nothing; the Sales role then does', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[7001, 777]]);
      await park(bitrix);
      await unlink(U.salesDelhiB);
      await salesRole('inactive');
      await link(U.salesDelhiB, 777);
      expect(await asked()).toBeNull();

      await salesRole('active');
      expect(await asked()).not.toBeNull();
      const [audit] = await db.query<{ details: Record<string, unknown> }>(
        `select details from public.audit_events where action = 'integration.parked_deals_recheck_asked' order by id desc limit 1`,
      );
      expect(audit!.details).toEqual({ bitrixUserId: 777, cause: 'sales_role_active', parkedDealsToCheck: 1 });
      await runPass(bitrix);
      expect(await stored([7001])).toEqual([7001]);
    });
  });

  it('linking a pair that is already linked asks for no pass; the owner can ask for one by SQL', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[7001, 777]]);
      await park(bitrix);
      await relink(777);
      await db.query('update public.integration_sync_schedule set parked_recheck_at = null');
      await link(U.salesDelhiB, 777);
      expect(await asked()).toBeNull();
      const links = await db.query<{ details: Record<string, unknown> }>(
        `select details from public.audit_events where action = 'integration.bitrix_user_linked' and target_id = $1 order by id`,
        [U.salesDelhiB],
      );
      // The second row is what every link command wrote before this change.
      expect(links.slice(-2).map((l) => l.details)).toEqual([{ bitrixUserId: 777, parkedDealsToCheck: 1 }, { bitrixUserId: 777 }]);

      await db.query('select authz.request_parked_deals_recheck()');
      await runPass(bitrix);
      expect(await stored([7001])).toEqual([7001]);
    });
  });

  it('a save of a linked person that changes neither status, role nor branch starts nothing', async () => {
    await scenario(async () => {
      await relink(777);
      await db.query('update public.integration_sync_schedule set parked_recheck_at = null');
      await salesRole('active');
      expect(await asked()).toBeNull();
    });
  });

  it('the Sales role of somebody who is not linked starts nothing', async () => {
    await scenario(async () => {
      await unlink(U.salesDelhiB);
      await salesRole('inactive');
      await salesRole('active');
      expect(await asked()).toBeNull();
    });
  });

  it('a Deal that parked while the link was being saved is still read again', async () => {
    await scenario(async () => {
      const bitrix: Bitrix = new Map([[7001, 777]]);
      await relink(777);
      // Its check started before the link was visible and finished a moment after.
      await reconcile(7001);
      await unlink(U.salesDelhiB);
      await drain(bitrix);
      await link(U.salesDelhiB, 777);
      await db.query(`update public.integration_inbox set processed_at = now() + interval '20 seconds' where source_deal_id = 7001`);
      await runPass(bitrix);
      expect(await stored([7001])).toEqual([7001]);
    });
  });
});

describe('the migration', () => {
  it('starts with nothing asked, and no API role can call the new functions or see the new column as staff', async () => {
    expect(await asked()).toBeNull();
    for (const role of ['anon', 'authenticated', 'service_role']) {
      for (const f of ['parked_owner_deals(text, timestamptz)', 'request_parked_deals_recheck()', 'requeue_parked_owner_deals()', 'on_sales_membership_active()']) {
        expect(await owner('select has_function_privilege($1, $2, $3) as r', [role, `authz.${f}`, 'execute']), `${role} ${f}`).toBe(false);
      }
    }
    for (const role of ['anon', 'authenticated']) {
      expect(await owner(`select has_column_privilege($1, 'public.integration_sync_schedule', 'parked_recheck_at', 'select') as r`, [role])).toBe(false);
    }
  });

  it('keeps who may call the four replaced functions', async () => {
    const may = (role: string, f: string) => owner<boolean>('select has_function_privilege($1, $2, $3) as r', [role, f, 'execute']);
    for (const [f, allowed] of [
      ['public.integration_claim_inbox(integer, integer)', ['service_role']],
      ['public.integration_link_bitrix_user(uuid, bigint)', ['authenticated']],
      ['public.integration_record_bitrix_event(text, text, bigint, bigint)', ['service_role']],
      ['authz.run_scheduled_bitrix_sync()', []],
    ] as Array<[string, string[]]>) {
      for (const role of ['anon', 'authenticated', 'service_role']) expect(await may(role, f), `${role} ${f}`).toBe(allowed.includes(role));
    }
  });

  it('changes only the marked lines of the four functions', () => {
    const files = migrationFiles();
    const at = files.findIndex((f) => basename(f) === '20270103000300_p0_relink_requeue.sql');
    const bodyOf = (sql: string, name: string) => {
      // A file may replace a function more than once: the last one counts.
      const start = [...sql.matchAll(new RegExp(`create (or replace )?function ${name.replace('.', '\\.')}\\(`, 'gi'))].at(-1)?.index;
      if (start === undefined) return null;
      const quote = sql.slice(start).match(/as (\$\w*\$)/i)![1]!;
      const open = sql.indexOf(quote, start) + quote.length;
      return sql.slice(open, sql.indexOf(quote, open)).split('\n').map((l) => l.trim());
    };
    const now = readFileSync(files[at]!, 'utf8');
    for (const name of ['public.integration_claim_inbox', 'public.integration_link_bitrix_user', 'public.integration_record_bitrix_event', 'authz.run_scheduled_bitrix_sync']) {
      const older = files.slice(0, at).map((f) => bodyOf(readFileSync(f, 'utf8'), name)).filter((b) => b !== null).at(-1)!;
      const newer = bodyOf(now, name)!;
      // Every old line is still there, in order, except the order line and the audit line, which were extended.
      const gone = older.filter((l) => !newer.includes(l));
      expect(gone, name).toEqual(
        {
          'public.integration_claim_inbox': ['order by coalesce(i.next_attempt_at, i.received_at), i.received_at, i.source_deal_id'],
          'public.integration_link_bitrix_user': [`'staff_profile', p_staff_user_id, null, jsonb_build_object('bitrixUserId', p_bitrix_user_id));`],
          'public.integration_record_bitrix_event': [],
          'authz.run_scheduled_bitrix_sync': [],
        }[name],
      );
    }
  });
});
