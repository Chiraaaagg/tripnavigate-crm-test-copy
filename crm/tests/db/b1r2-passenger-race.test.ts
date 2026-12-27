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
import { SQL, VISA_DESK, sha } from './acc-support';
import { ACC, DEAL, HOTEL, HOTEL_ITEM, type Item, OWNER, PURCHASE, REASON, SQLB, VISA_ITEM, rid } from './acc3-relb-support';
import { auditHelpers } from './audit-support';
import { TRAVELLERS } from './b1-support';
import { VISA_CLAIM_SQL } from './b11-support';
import { SQL as VSQL } from './visa-e-support';

/**
 * Batch 1 release 2 on a REAL local Postgres (TEST_DATABASE_URL): the
 * passengers, passport details and ID files of a draft that follows a
 * confirmed version, from two sessions, in both orders and started at once.
 * PGlite has one connection, so the races are skipped there; a job that
 * requires the real stack fails if the database is not configured. Setup, race
 * and exact clean-up follow b1r1-change-wait-race.test.ts: setup rows are
 * committed on fresh synthetic Deals (SYN-B1R2P-<run>-n), and afterAll removes
 * them, restores the shared rows and proves that the shared tables read as
 * before.
 */

const url = process.env.TEST_DATABASE_URL;
const RUNS = 3;
/** Runs of each pair started at once. */
const AT_ONCE = 8;
const TIMEOUT = 180_000;
const PREFIX = 'SYN-B1R2P-';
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
      await db.query('delete from authz.booking_draft_passenger_images where deal_id = any($1::uuid[])', [dealIds]);
      await db.query(`delete from public.integration_inbox where id in
        (select intake_inbox_id from public.deals where id = any($1::uuid[]) and intake_inbox_id is not null)`, [dealIds]);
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
     select d.legal_entity_id, d.branch_id, $1, 'Synthetic passenger draft deal', $2
     from public.deals d where d.id = $3 returning id`, [`${PREFIX}${runTag}-${seq}`, U.salesDelhiA, DEAL]);
  dealIds.push(deal!.id);
  return deal!.id;
}

type Outcome = { ok: boolean; result?: unknown; error?: string; code?: string; hint?: string; where?: string };
/** `actor` null: a step of the sync, which runs as the table owner. */
type Step = { actor: Actor | null; sql: string; params: unknown[] };
async function begin(client: pg.Client, actor: Actor | null): Promise<void> {
  await client.query('begin');
  if (!actor) return;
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

// ---------------------------------------------------------------------------
// The booking, its draft and the steps
// ---------------------------------------------------------------------------
const BEGIN = 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7) as r';
const FINISH = 'select public.traveller_id_proof_finish($1, $2) as r';
const SAVE = 'select public.deal_travellers_save($1, $2, $3::jsonb) as r';
const DISCARD = 'select public.booking_discard_draft($1, $2) as r';
const REMOVE_DEAL = `select authz.remove_bitrix_deals(array[$1]::uuid[], 'pipeline_not_eligible') as r`;
const RENAMED = 'Synthetic Person Renamed';
const DESK_NUMBER = 'SYNPASS77';
const SMALL_STAY = { adults: 2, children: 0 };
const SMALL_HOTEL: Item = { ...HOTEL_ITEM, facts: { ...HOTEL, ...SMALL_STAY } };

type Kind = 'fix' | 'change';
type Person = { fullName: string; type: string; seq: number; ageYears?: number; specialNeeds?: string };
type Row = Record<string, unknown>;
type Begun = { fileId: string; objectPath: string };
type Booking = { deal: string; versionId: string; itemIds: string[]; hotelTask: string };
type Draft = Booking & { kind: Kind; baseId: string; changeId: string; before: Row[] };

const people = (edits: Record<number, Partial<Person> | null>): Person[] =>
  TRAVELLERS.filter((t) => edits[t.seq] !== null).map((t) => ({ ...t, ...edits[t.seq] }));
/** Passengers with their passport rows, as stored. */
const stored = (deal: string) => q<{ j: Row }>(`select jsonb_build_object('seq', t.seq, 'passenger', to_jsonb(t), 'passport', to_jsonb(x)) as j
  from public.deal_travellers t left join public.traveller_identities x on x.traveller_id = t.id where t.deal_id = $1 order by t.seq`, [deal])
  .then((rows) => rows.map((r) => r.j));
const images = async (deal: string) =>
  (await q<{ seq: number }>('select seq from authz.booking_draft_passenger_images where deal_id = $1 order by seq', [deal])).map((r) => r.seq);
const fileOf = async (id: string) => (await q<{ status: string; draft: string | null }>(
  'select status, draft_version_id as draft from public.traveller_id_proofs where id = $1', [id]))[0];
const statusOf = async (versionId: string) =>
  (await q<{ status: string }>('select status from public.booking_versions where id = $1', [versionId]))[0]!.status;
const rvOf = async (versionId: string) => {
  await resetActor(db);
  return h.versionRv(versionId);
};

async function beginFile(deal: string, seqNo: number): Promise<Begun> {
  const file = await h.one<Begun>(OWNER, BEGIN, [deal, seqNo, rid(), 'id-file.jpg', 'image/jpeg', 2048, sha()]);
  await resetActor(db);
  await h.owner(`insert into storage.objects (bucket_id, name, metadata) values ('traveller-id-proofs', $1, jsonb_build_object('size', 2048::bigint))`,
    [file.objectPath]);
  return file;
}
async function attach(deal: string, seqNo: number): Promise<string> {
  const file = await beginFile(deal, seqNo);
  expect(await h.one(OWNER, FINISH, [file.fileId, true])).toMatchObject({ status: 'stored' });
  return file.fileId;
}
async function accepted(): Promise<Booking> {
  const deal = await freshDeal();
  const b = await h.approvedDeal([SMALL_HOTEL, VISA_ITEM], { deal });
  await h.addRole(VISA_DESK.userId!, 'visa');
  await h.one(VISA_DESK, VISA_CLAIM_SQL, [h.taskOf(b, 'visa')]);
  return { deal, versionId: b.versionId, itemIds: b.itemIds, hotelTask: h.taskOf(b, 'hotel') };
}
/** Opens the draft, then reads the state before its first edit. */
async function open(kind: Kind, b: Booking): Promise<Draft> {
  let versionId: string;
  let changeId = '';
  if (kind === 'fix') {
    await h.one(ACC, SQL.reviewReturn, [b.versionId, REASON, rid()]);
    versionId = (await h.one<{ versionId: string }>(OWNER, SQLB.openRevision, [b.versionId])).versionId;
  } else {
    await h.supplierBooked(b.hotelTask);
    changeId = (await h.requestChange({ itemIds: b.itemIds }, OWNER, b.deal)).changeRequestId;
    versionId = (await h.openChange(changeId)).versionId;
  }
  await resetActor(db);
  return { ...b, kind, versionId, baseId: b.versionId, changeId, before: await stored(b.deal) };
}
const save = async (d: Draft, edits: Record<number, Partial<Person> | null>) =>
  h.saveTravellers(OWNER, d.deal, await rvOf(d.versionId), people(edits));
/** An open draft with passenger 1 renamed and passenger 2 edited under the same name. */
const edited = async (kind: Kind): Promise<Draft> => {
  const d = await open(kind, await accepted());
  await save(d, { 1: { fullName: RENAMED }, 2: { specialNeeds: 'Synthetic: aisle seat' } });
  return d;
};

const saveStep = async (d: Draft, edits: Record<number, Partial<Person> | null>): Promise<Step> =>
  ({ actor: OWNER, sql: SAVE, params: [d.deal, await rvOf(d.versionId), JSON.stringify(people(edits))] });
const beginStep = (d: Draft, seqNo: number): Step =>
  ({ actor: OWNER, sql: BEGIN, params: [d.deal, seqNo, rid(), 'id-file.jpg', 'image/jpeg', 2048, sha()] });
const finishStep = (file: Begun): Step => ({ actor: OWNER, sql: FINISH, params: [file.fileId, true] });
/** The desk saves another passport number for a passenger whose accepted row it has read. */
const deskStep = (d: Draft, seqNo: number): Step => ({ actor: VISA_DESK, sql: VSQL.identity, params: [d.deal, seqNo, 1,
  JSON.stringify({ dateOfBirth: '1990-05-17', nationality: 'Indian', passportNumber: DESK_NUMBER, passportExpiry: '2030-01-31' })] });
async function giveUpStep(d: Draft): Promise<Step> {
  if (d.kind === 'fix') return { actor: OWNER, sql: DISCARD, params: [d.versionId, await rvOf(d.versionId)] };
  await resetActor(db);
  return { actor: OWNER, sql: SQLB.crWithdraw, params: [d.changeId, (await h.crRow(d.changeId)).row_version,
    'Synthetic reason: the customer changed the plan again', rid()] };
}
/** Everything done but the last command: the submit of a fix, or the supplier's last confirmation, which applies a change. */
async function goesThroughStep(d: Draft): Promise<Step> {
  await attach(d.deal, 1);
  if (d.kind === 'fix') {
    await h.one(OWNER, SQL.classify, [d.versionId, await rvOf(d.versionId), 'customer_material']);
    await h.storeEvidence(OWNER, d.versionId, 'acceptance_message', sha());
    const ready = await h.readiness(OWNER, d.versionId);
    expect(ready.issues, 'fix ready to submit').toEqual([]);
    return { actor: OWNER, sql: SQL.confirm, params: [d.versionId, ready.contentHash] };
  }
  await h.newTotal(d.versionId, await h.editHotel(d.itemIds[0]!, d.versionId, await rvOf(d.versionId), { ...SMALL_STAY, roomType: 'Synthetic Suite' }));
  await resetActor(db);
  const [changed] = await h.owner<{ ids: string[] }>('select authz.cr_changed_item_ids($1) as ids', [d.versionId]);
  await h.submitChange(d.changeId, changed!.ids);
  await h.decideChange(d.changeId, 'approve');
  await resetActor(db);
  const asked = await h.reconfirmations(d.changeId);
  expect(asked, 'one supplier is asked again').toHaveLength(1);
  const evidenceId = await h.reconfirmProof(asked[0]!.task_id);
  await resetActor(db);
  const fields = { newRatePaise: '12000000', supplierFeePaise: '0', newReference: 'SYN-CONF-0002', note: null, evidenceId };
  return { actor: PURCHASE, sql: SQLB.reconfirmRecord, params: [asked[0]!.id, await h.reconfRv(asked[0]!.id), JSON.stringify(fields), rid()] };
}

// ---------------------------------------------------------------------------
// A pair of commands: each first, then both at once
// ---------------------------------------------------------------------------
type Pair = { d: Draft; left: Step; right: Step; file?: string; during?: Row[] };
function pair(what: string, names: [string, string], make: () => Promise<Pair>, end: (p: Pair, left: Outcome, right: Outcome, atOnce: boolean) => Promise<void>): void {
  describe(what, () => {
    it.each([[names[0], 'left'], [names[1], 'right']])(`%s first (${RUNS} runs): the other waits, then ends as the rule says`, async (_name, first) => {
      for (let i = 0; i < RUNS; i += 1) {
        const p = await committed(make);
        const { a, b, secondWaited } = first === 'left' ? await race(p.left, p.right) : await race(p.right, p.left);
        noDeadlock(a, b);
        expect(a.ok, a.error).toBe(true);
        expect(secondWaited).toBe(true);
        await (first === 'left' ? end(p, a, b, false) : end(p, b, a, false));
      }
    }, TIMEOUT);

    it(`both started at once (${AT_ONCE} runs): a result the rule allows, never a deadlock`, async () => {
      for (let i = 0; i < AT_ONCE; i += 1) {
        const p = await committed(make);
        const [left, right] = await together(p.left, p.right);
        noDeadlock(left, right);
        await end(p, left, right, true);
      }
    }, TIMEOUT);
  });
}

describe('the real database', () => {
  it('is configured wherever the job requires it', () => {
    if (process.env.REQUIRE_REAL_STACK === '1') expect(url, 'TEST_DATABASE_URL').toBeTruthy();
  });
});

describe.skipIf(!url)('passengers of a revising draft, two sessions (skipped on PGlite)', () => {
  pair('two saves of the passenger list', ['a rename', 'a removal'], async () => {
    const d = await open('fix', await accepted());
    return { d, left: await saveStep(d, { 1: { fullName: RENAMED } }), right: await saveStep(d, { 3: null }) };
  }, async ({ d }, rename, removal) => {
    expect([rename.ok, removal.ok].sort()).toEqual([false, true]);
    expect(rename.ok ? removal : rename).toMatchObject({ error: 'version_changed', code: 'PT409' });
    expect(await images(d.deal)).toEqual([rename.ok ? 1 : 3]);
    const now = await stored(d.deal);
    expect(now.map((p) => p.seq)).toEqual(rename.ok ? [1, 2, 3, 4] : [1, 2, 4]);
    expect((now[0]!.passenger as Row).full_name).toBe(rename.ok ? RENAMED : TRAVELLERS[0]!.fullName);
  });

  for (const kind of ['fix', 'change'] as const) {
    const [ending, through] = kind === 'fix' ? ['the discard', 'the submit'] : ['the withdrawal', 'the apply'];

    pair(`${kind}: ${ending} and a passport save by the desk`, [ending, 'the passport save'], async () => {
      const d = await edited(kind);
      return { d, left: await giveUpStep(d), right: deskStep(d, 2) };
    }, async ({ d }, gone, desk) => {
      expect(gone.ok, gone.error).toBe(true);
      expect(desk.ok, desk.error).toBe(true);
      expect(await statusOf(d.versionId)).toBe('discarded');
      expect(await images(d.deal)).toEqual([]);
      // Everything is back, with the desk's entry on passenger 2.
      const now = await stored(d.deal);
      const entry = now.find((p) => p.seq === 2)!.passport as Row;
      expect(entry).toMatchObject({ passport_number: DESK_NUMBER, row_version: 2, updated_by: VISA_DESK.userId });
      expect(now).toEqual(d.before.map((p) => (p.seq === 2
        ? { ...p, passport: { ...(p.passport as Row), passport_number: DESK_NUMBER, row_version: 2, updated_by: VISA_DESK.userId, updated_at: entry.updated_at } }
        : p)));
    });

    pair(`${kind}: the start of an ID upload and ${through}`, ['the upload', through], async () => {
      const d = await edited(kind);
      return { d, left: beginStep(d, 2), right: await goesThroughStep(d) };
    }, async ({ d }, upload, gone) => {
      expect(upload.ok, upload.error).toBe(true);
      expect(gone.ok, gone.error).toBe(true);
      expect(await statusOf(d.versionId)).toBe('confirmed');
      expect(await images(d.deal)).toEqual([]);
      const file = upload.result as Begun;
      expect(await fileOf(file.fileId)).toEqual({ status: 'pending_upload', draft: null });
      // The upload that was open across the end of the draft is finished as an ordinary file.
      await committed(async () => {
        await h.owner(`insert into storage.objects (bucket_id, name, metadata) values ('traveller-id-proofs', $1, jsonb_build_object('size', 2048::bigint))`,
          [file.objectPath]);
        expect(await h.one(OWNER, FINISH, [file.fileId, true])).toMatchObject({ status: 'stored' });
      });
      expect(await fileOf(file.fileId)).toEqual({ status: 'stored', draft: null });
      expect(await q(`select 1 from public.traveller_id_proofs where deal_id = $1 and draft_version_id is not null and status <> 'removed'`, [d.deal]))
        .toEqual([]);
    });

    pair(`${kind}: the end of an ID upload and ${ending}`, ['the upload', ending], async () => {
      const d = await edited(kind);
      const file = await beginFile(d.deal, 2);
      return { d, left: finishStep(file), right: await giveUpStep(d), file: file.fileId };
    }, async ({ d, file }, upload, gone) => {
      expect(gone.ok, gone.error).toBe(true);
      if (!upload.ok) expect(upload).toMatchObject({ error: 'invalid_input', code: '22023' });
      expect((await fileOf(file!))!.status).toBe('removed');
      expect(await stored(d.deal)).toEqual(d.before);
    });
  }

  for (const [what, seqNo, edits] of [['removes', 3, { 3: null }], ['renames', 2, { 2: { fullName: RENAMED } }]] as
    Array<[string, number, Record<number, Partial<Person> | null>]>) {
    pair(`the end of an ID upload and a save that ${what} the passenger`, ['the upload', 'the save'], async () => {
      const d = await open('fix', await accepted());
      const file = await beginFile(d.deal, seqNo);
      return { d, left: finishStep(file), right: await saveStep(d, edits), file: file.fileId };
    }, async ({ file }, upload, saved) => {
      expect(saved.ok, saved.error).toBe(true);
      if (!upload.ok) expect(upload).toMatchObject({ error: 'invalid_input', code: '22023' });
      expect((await fileOf(file!))!.status).toBe('removed');
    });
  }

  pair('the end of an ID upload begun before the draft and a rename in the draft', ['the upload', 'the rename'], async () => {
    const b = await accepted();
    const file = await beginFile(b.deal, 2);
    const d = await open('fix', b);
    return { d, left: finishStep(file), right: await saveStep(d, { 2: { fullName: RENAMED } }), file: file.fileId };
  }, async ({ file }, upload, saved) => {
    expect(saved.ok, saved.error).toBe(true);
    expect(upload.ok, upload.error).toBe(true);
    // A file of the accepted passenger: it stays until the fix is submitted.
    expect(await fileOf(file!)).toEqual({ status: 'stored', draft: null });
  });

  /** The nightly step finds this one draft of a removed Deal and settles it. */
  async function nightly(): Promise<void> {
    const [night] = await committed(() => h.owner<{ r: Row }>('select authz.draft_passenger_images_sweep() as r'));
    expect(night!.r).toMatchObject({ restored: 1, failed: 0 });
  }
  /** The removal left the draft alone: its passengers and file are as they were, and no failure is recorded. */
  async function leftForTheNight(d: Draft, file: string, during: Row[]): Promise<void> {
    expect(await images(d.deal)).toEqual([1, 2]);
    expect(await stored(d.deal)).toEqual(during);
    expect(await fileOf(file)).toEqual({ status: 'stored', draft: d.versionId });
    expect(await q(`select 1 from public.audit_events where action = 'booking.passenger_restore_failed' and target_id = $1`, [d.versionId])).toEqual([]);
  }

  /** An edited fix with a file of its own, on a Deal that came from Bitrix (only such a Deal is removed by the sync). */
  async function imported(): Promise<Draft & { file: string; during: Row[] }> {
    const d = await edited('fix');
    const file = await attach(d.deal, 2);
    await h.liveDeal(d.deal);
    return { ...d, file, during: await stored(d.deal) };
  }

  pair('the removal of the Deal by the sync and a discard', ['the removal', 'the discard'], async () => {
    const d = await imported();
    return { d, left: { actor: null, sql: REMOVE_DEAL, params: [d.deal] }, right: await giveUpStep(d), file: d.file, during: d.during };
  }, async ({ d, file, during }, removal, discard, atOnce) => {
    expect(removal.ok, removal.error).toBe(true);
    expect(removal.result).toBe(1);
    if (!discard.ok) expect(discard).toMatchObject({ error: 'deal_removed', code: '55000' });
    expect(await statusOf(d.versionId)).toBe(discard.ok ? 'discarded' : 'draft');
    if (atOnce && !discard.ok && (await images(d.deal)).length > 0) {
      // The discard held the draft when the removal came, so the removal passed it by; the discard then found the Deal
      // removed and was refused. The draft is whole, and the nightly step settles it.
      await leftForTheNight(d, file!, during!);
      await nightly();
    }
    expect(await images(d.deal)).toEqual([]);
    expect((await fileOf(file!))!.status).toBe('removed');
    expect(await stored(d.deal)).toEqual(d.before);
  });

  it(`a Deal removed while another session holds its draft (${RUNS} runs): the removal does not wait, and the nightly step restores the passengers`, async () => {
    for (let i = 0; i < RUNS; i += 1) {
      const d = await committed(imported);
      let removal: Outcome | undefined;
      await c1.query('begin');
      try {
        await c1.query('select 1 from public.booking_versions where id = $1 for update', [d.versionId]);
        await c2.query('begin');
        // A wait for the held draft shows here as 55P03.
        await c2.query(`set local lock_timeout = '2s'`);
        removal = await attempt(c2, { actor: null, sql: REMOVE_DEAL, params: [d.deal] });
        await c2.query(removal.ok ? 'commit' : 'rollback');
      } finally {
        await c1.query('rollback');
      }
      expect(removal).toEqual({ ok: true, result: 1 });
      expect(await q('select removed_at is not null as removed from public.deals where id = $1', [d.deal])).toEqual([{ removed: true }]);
      await leftForTheNight(d, d.file, d.during);
      await nightly();
      expect(await images(d.deal)).toEqual([]);
      expect(await stored(d.deal)).toEqual(d.before);
      expect((await fileOf(d.file))!.status).toBe('removed');
      expect(await statusOf(d.versionId)).toBe('draft');
    }
  }, TIMEOUT);
});
