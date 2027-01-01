import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDatabaseUrlNotOperational } from '../helpers/db';

/**
 * Nightly clean-up of old Bitrix inbox rows (20270101000300) on REAL Postgres only (TEST_DATABASE_URL = a
 * disposable local or CI stack; skipped on PGlite, which has one session and no statement timer):
 *   - a row another session holds is left, without waiting, and the answer says there is more;
 *   - a statement timeout inside the step keeps the other clean-ups;
 *   - about 26,000 rows, the size of the live table, are done inside the time budget.
 * Only the first case commits rows (two sessions must see them); they are removed again. Synthetic rows only.
 */

const url = process.env.TEST_DATABASE_URL?.trim();
const REASON = 'Owner approval APPROVE, synthetic test run';

type Inbox = { status: string; code?: string; processed?: number; ignored?: number; more?: boolean };

async function connect(): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url! });
  await c.connect();
  return c;
}
async function one<T>(c: pg.Client, sql: string, params: unknown[] = []): Promise<T> {
  return (await c.query<{ r: T }>(sql, params)).rows[0]!.r;
}
/** `n` processed rows spread over `records` Bitrix Deals, `days` old and one minute apart. */
const rows = (c: pg.Client, key: string, firstRecord: number, records: number, n: number, days: number) =>
  c.query<{ id: string }>(
    `insert into public.integration_inbox (portal_member_id, event_type, source_deal_id, source_ts, dedupe_key, status, received_at, updated_at,
       processed_at, next_attempt_at)
     select 'SYNTHETIC_MEMBER_0001', 'ONCRMDEALUPDATE', $2::bigint + (g % $3::integer), g, encode(sha256(convert_to($1::text || g, 'UTF8')), 'hex'), 'processed', t, t, t, null
     from generate_series(0, $4::integer - 1) g, lateral (select now() - make_interval(days => $5::integer) + make_interval(mins => g) as t) x
     order by g returning id`,
    [key, firstRecord, records, n, days],
  ).then((r) => r.rows.map((x) => x.id));
const switchOn = (c: pg.Client) =>
  c.query(`select authz.set_inbox_prune(30, (authz.inbox_prune_preview(30) ->> 'wouldDelete')::integer, $1)`, [REASON]);

describe.skipIf(!url)('inbox clean-up (real Postgres)', () => {
  let db: pg.Client;
  beforeAll(async () => {
    await assertDatabaseUrlNotOperational(url!);
    db = await connect();
  });
  afterAll(async () => {
    await db?.end();
  });

  it('leaves a row another session holds, does not wait for it, and answers that there is more', async () => {
    const holder = await connect();
    const ids = [...(await rows(db, 'spd-real-held-', 42001, 1, 3, 90)), ...(await rows(db, 'spd-real-held-new-', 42001, 1, 1, 1))];
    try {
      await holder.query('begin');
      // What a settings change or the Lead link repair does to a finished row.
      await holder.query(`update public.integration_inbox set status = 'pending', next_attempt_at = now(), updated_at = now() where id = $1`, [ids[0]]);
      await db.query('begin');
      await switchOn(db);
      const started = Date.now();
      const r = await one<Inbox>(db, 'select authz.prune_integration_inbox() as r');
      expect(Date.now() - started).toBeLessThan(4_500); // under the 5 s lock limit: it skipped the row
      expect(r).toMatchObject({ status: 'ok', more: true });
      const left = (await db.query<{ id: string }>('select id from public.integration_inbox where id = any($1::uuid[])', [ids])).rows.map((x) => x.id);
      expect(left.sort()).toEqual([ids[0]!, ids[3]!].sort());
    } finally {
      await db.query('rollback');
      await holder.query('rollback');
      await holder.end();
      await db.query('delete from public.integration_inbox where id = any($1::uuid[])', [ids]);
    }
  });

  it('a statement timeout inside the step keeps the other clean-ups and leaves one audit row', async () => {
    await db.query('begin');
    try {
      const ids = [...(await rows(db, 'spd-real-slow-', 42002, 1, 1, 90)), ...(await rows(db, 'spd-real-slow-new-', 42002, 1, 1, 1))];
      await db.query(`insert into public.integration_worker_runs (kind, started_at, finished_at, outcome)
        values ('worker', now() - interval '40 days', now() - interval '40 days', 'ok')`);
      await switchOn(db);
      await db.query(`create function public.spd_synthetic_sleep() returns trigger language plpgsql as $$ begin perform pg_sleep(60); return old; end; $$`);
      await db.query('create trigger spd_synthetic_sleep before delete on public.integration_inbox for each row execute function public.spd_synthetic_sleep()');
      await db.query(`set local statement_timeout = '5s'`);
      const r = await one<{ status: string; workerRuns: number; inbox: Inbox }>(db, 'select authz.prune_machine_logs() as r');
      await db.query('set local statement_timeout = 0');
      expect(r).toMatchObject({ status: 'ok', inbox: { status: 'failed', code: '57014' } });
      expect(r.workerRuns).toBeGreaterThanOrEqual(1);
      expect(await one(db, `select count(*)::int as r from public.integration_worker_runs where finished_at < now() - interval '39 days'`)).toBe(0);
      expect(await one(db, 'select count(*)::int as r from public.integration_inbox where id = any($1::uuid[])', [ids])).toBe(2);
      expect(await one(db, `select count(*)::int as r from public.audit_events where action = 'integration.inbox_prune_failed' and details = '{"code": "57014"}'`)).toBe(1);
    } finally {
      await db.query('rollback');
    }
  });

  it('26,000 rows are done in one night, inside the time budget', async () => {
    await db.query('begin');
    try {
      // 5,200 Deals with five rows each: four of each may go.
      await rows(db, 'spd-real-volume-', 43000, 5_200, 26_000, 100);
      await rows(db, 'spd-real-volume-new-', 42003, 1, 1, 1);
      await db.query('analyze public.integration_inbox');
      await switchOn(db);
      const started = Date.now();
      const r = await one<Inbox>(db, 'select authz.prune_integration_inbox() as r');
      const took = Date.now() - started;
      expect(r).toMatchObject({ status: 'ok', more: false });
      expect(r.processed).toBeGreaterThanOrEqual(20_800);
      expect(await one(db, 'select count(*)::int as r from public.integration_inbox where source_deal_id between 43000 and 48199')).toBe(5_200);
      expect(took).toBeLessThan(30_000);
      console.info(`inbox clean-up: ${r.processed} rows in ${took} ms`);
    } finally {
      await db.query('rollback');
    }
  }, 120_000);
});
