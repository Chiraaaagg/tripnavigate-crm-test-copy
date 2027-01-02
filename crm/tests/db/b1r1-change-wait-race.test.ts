import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Actor,
  FIXTURE_USERS as U,
  type TestDb,
  assertDatabaseUrlNotOperational,
  claimsFor,
  createTestDb,
  resetActor,
} from '../helpers/db';
import { SQL, sha } from './acc-support';
import { DEAL, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, SQLB, rid } from './acc3-relb-support';
import { SECOND_HOTEL, auditHelpers } from './audit-support';

/**
 * Batch 1 release 1 (20261227000200) on a REAL local Postgres
 * (TEST_DATABASE_URL): a supplier confirmation and the approval of a change of
 * the same service, from two sessions, in both orders and started at once, and
 * the neighbouring commands on the same Deal. PGlite has one
 * connection, so the races are skipped there; a job that requires the real
 * stack fails if the database is not configured. Setup, race and exact
 * clean-up follow acc3-concurrency.test.ts: setup rows are committed on fresh
 * synthetic Deals (SYN-B1R1C-<run>-n), and afterAll removes them, restores the
 * shared rows and proves that the shared tables read as before.
 */

const url = process.env.TEST_DATABASE_URL;
const RUNS = 5;
const TIMEOUT = 180_000;
const PREFIX = 'SYN-B1R1C-';
const runTag = Math.random().toString(36).slice(2, 8).toUpperCase();

let db: TestDb;
let c1: pg.Client;
let c2: pg.Client;
let monitor: pg.Client;
let c2Pid = 0;
let auditStart = '0';
let noticeStart = '0';
let runStart = new Date(0).toISOString();
/** Shared tables the committed steps may touch outside the run's Deals: restored exactly. */
const SHARED_TABLES = ['workflow_settings', 'notice_settings', 'accounts_settings', 'booking_change_settings', 'booking_change_counters',
  'timer_settings', 'finance_receipt_counters', 'tally_export_counters', 'customer_refund_counters', 'supplier_payment_counters',
  'customer_document_counters', 'write_off_counters', 'customer_message_switches', 'customer_message_settings', 'memberships', 'suppliers'];
const before: Record<string, string[]> = {};
const dealIds: string[] = [];
let seq = 0;

const h = auditHelpers(() => db);

async function connect(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}
const rowsOf = async (table: string) =>
  (await db.query<{ j: string }>(`select to_jsonb(x)::text as j from public.${table} x order by 1`)).map((r) => r.j);

beforeAll(async () => {
  if (!url) return;
  await assertDatabaseUrlNotOperational(url);
  db = await createTestDb();
  c1 = await connect();
  c2 = await connect();
  monitor = await connect();
  c2Pid = (await c2.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
  auditStart = (await db.query<{ m: string }>('select coalesce(max(id), 0)::text as m from public.audit_events'))[0]!.m;
  noticeStart = (await db.query<{ m: string }>('select coalesce(max(seq), 0)::text as m from public.staff_notices'))[0]!.m;
  runStart = (await db.query<{ t: string }>('select now()::text as t'))[0]!.t;
  for (const t of SHARED_TABLES) {
    const [found] = await db.query<{ ok: boolean }>(`select to_regclass('public.' || $1) is not null as ok`, [t]);
    if (found!.ok) before[t] = await rowsOf(t);
  }
});

afterAll(async () => {
  if (!url || !db) return;
  try {
    await cleanup();
    for (const t of Object.keys(before)) expect(await rowsOf(t), `shared table ${t}`).toEqual(before[t]);
    expect(await db.query(`select id from public.deals where reference like '${PREFIX}%'`)).toEqual([]);
  } finally {
    await Promise.allSettled([c1?.end(), c2?.end(), monitor?.end()]);
    await db.close();
  }
});

async function cleanup(): Promise<void> {
  await db.exec('begin');
  try {
    await db.exec('set local session_replication_role = replica');
    const swept = await db.query<{ id: string }>(`select id from public.deals where reference like '${PREFIX}%'`);
    for (const { id } of swept) if (!dealIds.includes(id)) dealIds.push(id);
    if (dealIds.length > 0) {
      const ids = async (table: string) =>
        (await db.query<{ id: string }>(`select id from public.${table} where deal_id = any($1::uuid[])`, [dealIds])).map((r) => r.id);
      const versions = await ids('booking_versions');
      const tasks = await ids('fulfilment_tasks');
      const items = await ids('service_items');
      const changes = await ids('booking_change_requests');
      const docs = await ids('customer_documents');
      const byColumn: Record<string, string[]> = { deal_id: dealIds, task_id: tasks, booking_version_id: versions, version_id: versions,
        service_item_id: items, change_request_id: changes, document_id: docs };
      const cols = await db.query<{ t: string; c: string }>(
        `select table_name as t, column_name as c from information_schema.columns
         where table_schema = 'public' and column_name = any($1::text[])
           and table_name in (select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE')`,
        [Object.keys(byColumn)]);
      for (let pass = 0; pass < 2; pass += 1) {
        for (const { t, c } of cols) {
          const values = byColumn[c]!;
          if (values.length > 0) await db.query(`delete from public.${t} where ${c} = any($1::uuid[])`, [values]);
        }
      }
      const all = [...dealIds, ...versions, ...tasks, ...items, ...changes, ...docs];
      await db.query('delete from public.deals where id = any($1::uuid[])', [dealIds]);
      await db.query('delete from public.outbox_events where aggregate_id = any($1::uuid[])', [all]);
      await db.query('delete from storage.objects where name ~ $1', [all.join('|')]);
    }
    // Suppliers made by the run, with every row that names them.
    const suppliers = (await db.query<{ id: string }>('select id from public.suppliers where created_at >= $1::timestamptz', [runStart])).map((r) => r.id);
    if (suppliers.length > 0) {
      const supplierCols = await db.query<{ t: string }>(
        `select table_name as t from information_schema.columns where table_schema = 'public' and column_name = 'supplier_id'
           and table_name in (select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE')`);
      for (const { t } of supplierCols) await db.query(`delete from public.${t} where supplier_id = any($1::uuid[])`, [suppliers]);
      await db.query('delete from public.outbox_events where aggregate_id = any($1::uuid[])', [suppliers]);
    }
    for (const [t, rows] of Object.entries(before)) {
      await db.query(`delete from public.${t}`);
      for (const row of rows) await db.query(`insert into public.${t} select (jsonb_populate_record(null::public.${t}, $1::jsonb)).*`, [row]);
    }
    await db.query('delete from public.finance_command_results where created_at >= $1::timestamptz', [runStart]);
    await db.query('delete from public.audit_events where id > $1::bigint', [auditStart]);
    await db.query('delete from public.staff_notices where seq > $1::bigint', [noticeStart]);
    await db.exec('commit');
  } catch (error) {
    await db.exec('rollback');
    throw error;
  }
}

async function committed<T>(fn: () => Promise<T>): Promise<T> {
  await db.exec('begin');
  try {
    const out = await fn();
    await resetActor(db);
    await db.exec('commit');
    return out;
  } catch (error) {
    await db.exec('rollback');
    throw error;
  }
}
async function freshDeal(): Promise<string> {
  seq += 1;
  const [deal] = await db.query<{ id: string }>(
    `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id)
     select d.legal_entity_id, d.branch_id, $1, 'Synthetic change and confirmation deal', $2
     from public.deals d where d.id = $3 returning id`, [`${PREFIX}${runTag}-${seq}`, U.salesDelhiA, DEAL]);
  dealIds.push(deal!.id);
  return deal!.id;
}

type Outcome = { ok: boolean; result?: unknown; error?: string; code?: string; hint?: string; where?: string };
type Step = { actor: Actor; sql: string; params: unknown[] };
async function begin(client: pg.Client, actor: Actor): Promise<void> {
  await client.query('begin');
  await client.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claimsFor(actor))]);
  await client.query('set local role authenticated');
}
async function attempt(client: pg.Client, step: Step): Promise<Outcome> {
  try {
    const { rows } = await client.query<{ r: unknown }>(step.sql, step.params);
    return { ok: true, result: rows[0]?.r };
  } catch (error) {
    const e = error as { message: string; code?: string; hint?: string; where?: string };
    return { ok: false, error: e.message, code: e.code, hint: e.hint, where: e.where };
  }
}
async function waitsOnLock(): Promise<boolean> {
  for (let i = 0; i < 50; i += 1) {
    const { rows } = await monitor.query<{ w: string | null }>('select wait_event_type as w from pg_stat_activity where pid = $1', [c2Pid]);
    if (rows[0]?.w === 'Lock') return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}
/** c1 runs `first` in an open transaction, c2 starts `second`, then c1 commits; both end. */
async function race(first: Step, second: Step): Promise<{ a: Outcome; b: Outcome; secondWaited: boolean }> {
  await begin(c1, first.actor);
  const a = await attempt(c1, first);
  await begin(c2, second.actor);
  const pending = attempt(c2, second);
  const secondWaited = await waitsOnLock();
  await c1.query(a.ok ? 'commit' : 'rollback');
  const b = await pending;
  await c2.query(b.ok ? 'commit' : 'rollback');
  return { a, b, secondWaited };
}
const q = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => db.query<T>(sql, params);
const noDeadlock = (...o: Outcome[]) => { for (const x of o) expect(x.code === '40P01' ? `deadlock: ${x.where ?? ''}` : 'none').toBe('none'); };

/** Both sessions start their step at the same moment; each ends its own transaction. */
async function together(first: Step, second: Step): Promise<[Outcome, Outcome]> {
  const run = async (client: pg.Client, step: Step) => {
    await begin(client, step.actor);
    const o = await attempt(client, step);
    await client.query(o.ok ? 'commit' : 'rollback');
    return o;
  };
  return Promise.all([run(c1, first), run(c2, second)]);
}

/**
 * Committed: two hotels on a fresh Deal, the first booked, the second with its
 * confirmation proof stored; a change of both (or of the named one) sent to the Manager.
 */
async function sentChange(changes: 'both' | 'first' | 'second' = 'both') {
  return committed(async () => {
    const deal = await freshDeal();
    const b = await h.approvedDeal([HOTEL_ITEM, SECOND_HOTEL], { deal });
    const [first, second] = b.tasks.filter((t) => t.serviceType === 'hotel');
    await h.supplierBooked(first!.id);
    await h.readyToConfirm(second!.id);
    const ev = await h.one<{ evidenceId: string; objectPath: string }>(PURCHASE, 'select public.purchase_evidence_begin($1, $2, $3, $4, $5, $6) as r',
      [second!.id, 'supplier_confirmation', 'supplier.pdf', 'application/pdf', 2048, sha()]);
    await h.owner(`insert into storage.objects (bucket_id, name, metadata) values ('purchase-evidence', $1, jsonb_build_object('size', 2048::bigint))`,
      [ev.objectPath]);
    await h.one(PURCHASE, 'select public.purchase_evidence_finish($1, true) as r', [ev.evidenceId]);
    const itemIds = [...(changes === 'second' ? [] : [first!.itemId]), ...(changes === 'first' ? [] : [second!.itemId])];
    const cr = await h.requestChange({ itemIds, changeSummary: 'Synthetic change: hotel suites' }, OWNER, deal);
    const v = await h.openChange(cr.changeRequestId);
    let rv = v.rowVersion;
    if (changes !== 'second') rv = await h.editHotel(first!.itemId, v.versionId, rv);
    if (changes !== 'first') rv = await h.editHotel(second!.itemId, v.versionId, rv, { roomType: 'Synthetic Suite', hotelName: 'Synthetic Second Hotel (fixture)' });
    await h.newTotal(v.versionId, rv);
    await h.submitChange(cr.changeRequestId, itemIds);
    await resetActor(db);
    const change = cr.changeRequestId;
    const approve: Step = { actor: MANAGER, sql: SQLB.crDecide, params: [change, 'approve', null, (await h.crRow(change)).row_version, rid()] };
    const confirm: Step = { actor: PURCHASE, sql: SQL.supplierConfirm, params: [second!.id, 1, 'SYN-CONF-RACE'] };
    return { change, first: first!.id, second: second!.id, approve, confirm };
  });
}
/** The change, the second hotel's task, and which hotels were asked to confirm again. */
async function after(s: { change: string; first: string; second: string }) {
  const [change] = await q<{ status: string }>('select status from public.booking_change_requests where id = $1', [s.change]);
  const [task] = await q<{ status: string }>('select status from public.fulfilment_tasks where id = $1', [s.second]);
  const asked = await q<{ who: string }>(`select case task_id when $2::uuid then 'first' else 'second' end as who from public.task_reconfirmations
    where change_request_id = $1 and status = 'pending' order by 1`, [s.change, s.first]);
  return { change: change!.status, second: task!.status, asked: asked.map((r) => r.who) };
}

describe('the real database', () => {
  it('is configured wherever the job requires it', () => {
    if (process.env.REQUIRE_REAL_STACK === '1') expect(url, 'TEST_DATABASE_URL').toBeTruthy();
  });
});

describe.skipIf(!url)('a supplier confirmation and the approval of a change, two sessions (skipped on PGlite)', () => {
  it(`confirmation first (${RUNS} runs): the approval waits and asks that supplier to confirm again`, async () => {
    for (let i = 0; i < RUNS; i += 1) {
      const s = await sentChange();
      const { a, b, secondWaited } = await race(s.confirm, s.approve);
      noDeadlock(a, b);
      expect(a.ok, a.error).toBe(true);
      expect(b.ok, b.error).toBe(true);
      expect(secondWaited).toBe(true);
      expect(await after(s)).toEqual({ change: 'approved', second: 'supplier_confirmed', asked: ['first', 'second'] });
    }
  }, TIMEOUT);

  it(`approval first (${RUNS} runs): the confirmation waits and is refused`, async () => {
    for (let i = 0; i < RUNS; i += 1) {
      const s = await sentChange();
      const { a, b, secondWaited } = await race(s.approve, s.confirm);
      noDeadlock(a, b);
      expect(a.ok, a.error).toBe(true);
      expect(b).toMatchObject({ ok: false, error: 'not_ready', code: '55000', hint: 'change_waiting' });
      expect(secondWaited).toBe(true);
      expect(await after(s)).toEqual({ change: 'approved', second: 'in_progress', asked: ['first'] });
    }
  }, TIMEOUT);

  it(`an approval that applies at once first (${RUNS} runs): the confirmation waits and needs a new booking request`, async () => {
    for (let i = 0; i < RUNS; i += 1) {
      const s = await sentChange('second');
      const { a, b, secondWaited } = await race(s.approve, s.confirm);
      noDeadlock(a, b);
      expect(a.ok, a.error).toBe(true);
      expect(a.result).toMatchObject({ applied: true, reconfirmations: 0 });
      expect(secondWaited).toBe(true);
      expect(b).toMatchObject({ ok: false, error: 'booking_request_not_sent', code: '55000' });
      expect(await after(s)).toEqual({ change: 'applied', second: 'in_progress', asked: [] });
    }
  }, TIMEOUT);

  it('both started at once, unordered: exactly one of the two results, never a deadlock', async () => {
    const seen: string[] = [];
    for (let i = 0; i < RUNS * 4; i += 1) {
      const s = await sentChange();
      const [confirm, approve] = await together(s.confirm, s.approve);
      noDeadlock(confirm, approve);
      expect(approve.ok, approve.error).toBe(true);
      const end = await after(s);
      if (confirm.ok) expect(end).toEqual({ change: 'approved', second: 'supplier_confirmed', asked: ['first', 'second'] });
      else {
        expect(confirm).toMatchObject({ error: 'not_ready', hint: 'change_waiting' });
        expect(end).toEqual({ change: 'approved', second: 'in_progress', asked: ['first'] });
      }
      seen.push(confirm.ok ? 'confirmed' : 'refused');
    }
    console.info(`[b1r1] unordered results: ${seen.join(', ')}`);
  }, TIMEOUT);

  it('while the approval waits for an open task, the holder of that task still adds a row that names the version', async () => {
    const s = await sentChange();
    const [versions] = await q<{ base: string; change: string }>(
      'select base_version_id as base, change_version_id as change from public.booking_change_requests where id = $1', [s.change]);
    await c1.query('begin');
    let approve: Outcome | undefined;
    let waited = false;
    const named: Outcome[] = [];
    try {
      // Shorter than the server's deadlock check, so a wait shows here as 55P03.
      await c1.query(`set local lock_timeout = '300ms'`);
      await c1.query('select 1 from public.fulfilment_tasks where id = $1 for update', [s.second]);
      await begin(c2, s.approve.actor);
      const pending = attempt(c2, s.approve);
      waited = await waitsOnLock();
      // The lock a foreign key takes on the version when a row that names it is added.
      for (const id of [versions!.base, versions!.change]) {
        await c1.query('savepoint named');
        try {
          await c1.query('select 1 from public.booking_versions where id = $1 for key share', [id]);
          named.push({ ok: true });
        } catch (error) {
          const e = error as { message: string; code?: string };
          await c1.query('rollback to savepoint named');
          named.push({ ok: false, error: e.message, code: e.code });
        }
      }
      await c1.query('commit');
      approve = await pending;
    } finally {
      await c1.query('rollback');
      await c2.query(approve?.ok ? 'commit' : 'rollback');
    }
    expect(waited).toBe(true);
    expect(named).toEqual([{ ok: true }, { ok: true }]);
    noDeadlock(approve!);
    expect(approve!.ok, approve!.error).toBe(true);
    expect(await after(s)).toEqual({ change: 'approved', second: 'in_progress', asked: ['first'] });
  }, TIMEOUT);

  // A guard of the lock order: a new cost takes the task and the Deal, and its row names no version.
  it('a new cost of an open task and the approval, started at once: both succeed, never a deadlock', async () => {
    for (let i = 0; i < RUNS * 4; i += 1) {
      const s = await sentChange();
      const [quote] = await q<{ id: string }>(`select id from public.purchase_quotes where task_id = $1 and status = 'open'`, [s.second]);
      const propose: Step = { actor: PURCHASE, sql: SQL.costPropose, params: [s.second, quote!.id, 1, '10500000', null, null, rid()] };
      const [cost, approve] = await together(propose, s.approve);
      noDeadlock(cost, approve);
      expect(cost.ok, cost.error).toBe(true);
      expect(approve.ok, approve.error).toBe(true);
      expect(cost.result).toMatchObject({ versionNo: 2, created: true });
      expect(await after(s)).toEqual({ change: 'approved', second: 'in_progress', asked: ['first'] });
    }
  }, TIMEOUT);

  it('an approval that applies at once and a confirmation of the changed service, started at once: one of the two results, never a deadlock', async () => {
    const seen: string[] = [];
    for (let i = 0; i < RUNS * 4; i += 1) {
      const s = await sentChange('second');
      const [confirm, approve] = await together(s.confirm, s.approve);
      noDeadlock(confirm, approve);
      expect(approve.ok, approve.error).toBe(true);
      const end = await after(s);
      if (confirm.ok) expect(end).toEqual({ change: 'approved', second: 'supplier_confirmed', asked: ['second'] });
      else {
        // The change is applied: the booking request sent before it no longer counts.
        expect(confirm).toMatchObject({ error: 'booking_request_not_sent', code: '55000' });
        expect(end).toEqual({ change: 'applied', second: 'in_progress', asked: [] });
      }
      seen.push(confirm.ok ? 'confirmed' : 'refused');
    }
    console.info(`[b1r1] applied at once, results: ${seen.join(', ')}`);
  }, TIMEOUT);

  it('the last reconfirmation, which applies the change, and a confirmation of an unchanged service, started at once: both succeed, never a deadlock', async () => {
    for (let i = 0; i < RUNS * 4; i += 1) {
      const s = await sentChange('first');
      await committed(() => h.one(s.approve.actor, s.approve.sql, s.approve.params));
      const record = await committed(async (): Promise<Step> => {
        const [asked] = await h.reconfirmations(s.change);
        const evidenceId = await h.reconfirmProof(s.first);
        await resetActor(db);
        const fields = { newRatePaise: '12000000', supplierFeePaise: '0', newReference: 'SYN-CONF-0002', note: null, evidenceId };
        return { actor: PURCHASE, sql: SQLB.reconfirmRecord, params: [asked!.id, await h.reconfRv(asked!.id), JSON.stringify(fields), rid()] };
      });
      expect(await after(s)).toEqual({ change: 'approved', second: 'in_progress', asked: ['first'] });
      const [confirm, recorded] = await together(s.confirm, record);
      noDeadlock(confirm, recorded);
      expect(recorded.ok, recorded.error).toBe(true);
      expect(confirm.ok, confirm.error).toBe(true);
      expect(await after(s)).toEqual({ change: 'applied', second: 'supplier_confirmed', asked: [] });
    }
  }, TIMEOUT);

  it('separate transactions: after the apply the earlier booking request does not count, a new one does', async () => {
    const s = await sentChange();
    await committed(() => h.one(s.approve.actor, s.approve.sql, s.approve.params));
    await committed(async () => {
      const [asked] = await h.reconfirmations(s.change);
      await h.recordReconfirm(asked!.id, s.first, { newRatePaise: '12000000' });
    });
    expect((await after(s)).change).toBe('applied');
    const confirm = async () => {
      await begin(c1, PURCHASE);
      const o = await attempt(c1, s.confirm);
      await c1.query(o.ok ? 'commit' : 'rollback');
      return o;
    };
    expect(await confirm()).toMatchObject({ ok: false, error: 'booking_request_not_sent' });
    await committed(() => h.goAhead(s.second, false));
    const late = await confirm();
    expect(late.ok, late.error).toBe(true);
    expect((await after(s)).second).toBe('supplier_confirmed');
  }, TIMEOUT);
});
