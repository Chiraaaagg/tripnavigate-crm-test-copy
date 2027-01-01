import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeAnnotation } from '../../scripts/ci/annotations.mjs';
import { type Actor, FIXTURE_USERS as U, type TestDb, amrAt, asOwner, claimsFor, createTestDb, resetActor, setActor } from '../helpers/db';
import { HOTEL, TRANSFER, rid } from '../db/b1-support';
import { IDENTITY } from '../db/b11-support';
import { formHelpers } from '../db/booking-form-support';
import { financeHelpers } from '../db/finance-support';
import { READERS, installPreviousReaders } from '../db/speed-book-readers-support';

/**
 * Speed work, part E (migrations 20270101000200, 0210, 0220): how long
 * booking_form_get, booking_panel and intake_checklist take, now and with their
 * earlier bodies, and which functions inside them take the time. Runs on the
 * disposable CI stack (job supabase-integration, project "supabase"); it skips
 * without TEST_DATABASE_URL and refuses a database that is not local.
 *
 * Made-up data, one transaction that is rolled back: a booking with 4 travellers
 * (identities and ID proofs), 4 services, evidence, a plan, two receipts and an
 * open revision, next to 300 other Deals with a booking each.
 *
 *   warm         the same connection calls the reader again and again
 *   plans gone   DISCARD PLANS before each call, near what the first call on a
 *                new connection pays (that one also loads the catalogue)
 *
 * Times are reported, never asserted: a CI machine is too uneven for a limit.
 * Asserted: equal answers; fewer session checks inside booking_form_get and
 * booking_panel. intake_checklist asked each permission once before too, so its
 * session checks may only stay the same; there authz.revision_changed_fields
 * must run fewer times. Calls are counted only if the role may set
 * track_functions; otherwise a note says so.
 * Output: a printed table, a CI notice and test-results/speed-book-readers.json.
 */

const url = process.env.TEST_DATABASE_URL?.trim() ?? '';
const RUNS = Number(process.env.SPEED_RUNS ?? 30);
const COLD_RUNS = 8;
const OTHER_DEALS = 300;

type Timing = { state: string; person: string; reader: string; body: string; warmMedianMs: number; warmP95Ms: number; plansGoneMedianMs: number };
type Inside = { state: string; reader: string; body: string; fn: string; calls: number; totalMs: number; selfMs: number };
const timings: Timing[] = [];
const inside: Inside[] = [];
const alone: Array<{ fn: string; warmMedianMs: number; plansGoneMedianMs: number }> = [];
const notes: string[] = [];

/**
 * Signed in when this file loads, not 60 seconds earlier as the shared actors:
 * an earlier suite may have just ended the sessions of a fixture person.
 */
const signedIn = (userId: string): Actor => ({ userId, amr: amrAt(1) });
const OWNER = signedIn(U.salesDelhiA);
const MANAGER = signedIn(U.managerDelhi);
const ACCOUNTS = signedIn(U.accountsJodhpur);

let db: TestDb;
/** The measured Deal: a new one, because other suites of this project leave bookings on the fixture Deals. */
let DEAL = '';
const h = formHelpers(() => db);
const fin = financeHelpers(() => db);
const { one, owner } = h;

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};
const round = (n: number) => Math.round(n * 100) / 100;

async function timed(sql: string, params: unknown[]): Promise<number> {
  const t0 = performance.now();
  await db.query(sql, params);
  return performance.now() - t0;
}
const callSql = (fn: string) => `select ${fn}($1::uuid)::text as r`;

/** The bodies to time, by turns, so that a slow moment of the machine hits both. */
async function timeReaders(state: string, person: string, actor: Actor, bodies: Array<[label: string, suffix: string]>): Promise<void> {
  await setActor(db, actor);
  for (const reader of READERS) {
    const warm = bodies.map((): number[] => []);
    const cold = bodies.map((): number[] => []);
    for (let i = 0; i <= RUNS; i += 1) {
      for (const [b, [, suffix]] of bodies.entries()) {
        const ms = await timed(callSql(reader + suffix), [DEAL]);
        if (i > 0) warm[b]!.push(ms);
      }
    }
    for (let i = 0; i < COLD_RUNS; i += 1) {
      for (const [b, [, suffix]] of bodies.entries()) {
        await db.exec('discard plans');
        cold[b]!.push(await timed(callSql(reader + suffix), [DEAL]));
      }
    }
    for (const [b, [body]] of bodies.entries()) {
      timings.push({ state, person, reader, body, warmMedianMs: round(pct(warm[b]!, 50)), warmP95Ms: round(pct(warm[b]!, 95)),
        plansGoneMedianMs: round(pct(cold[b]!, 50)) });
    }
  }
  await resetActor(db);
}

/** Old and new give the same answer here too (the full comparison is tests/db/speed-book-readers.test.ts). */
async function expectSame(actor: Actor): Promise<void> {
  await setActor(db, actor);
  for (const reader of READERS) {
    const [now] = await db.query<{ r: string | null }>(callSql(reader), [DEAL]);
    const [before] = await db.query<{ r: string | null }>(callSql(`${reader}_previous`), [DEAL]);
    expect(now!.r, reader).toMatch(/^\{/);
    expect(now!.r === before!.r, `${reader} answers as before`).toBe(true);
  }
  await resetActor(db);
}

let tracking: boolean | undefined;
/** Turns function statistics on for this transaction; false when this database role may not. */
async function trackFunctions(): Promise<boolean> {
  if (tracking !== undefined) return tracking;
  await db.exec('savepoint speed_track');
  try {
    await db.exec(`set local track_functions = 'all'`);
    await db.exec('release savepoint speed_track');
    tracking = true;
  } catch (error) {
    await db.exec('rollback to savepoint speed_track');
    notes.push(`calls per function not counted: ${(error as Error).message}`);
    tracking = false;
  }
  return tracking;
}
type Stat = { fn: string; calls: string; total: number; self: number };
const stats = async () =>
  new Map((await owner<Stat>(
    `select s.schemaname || '.' || s.funcname as fn, sum(s.calls)::text as calls, sum(s.total_time) as total, sum(s.self_time) as self
     from pg_stat_xact_user_functions s group by 1`)).map((s) => [s.fn, s]));

/** Calls and time of every function inside one reader call (average of 10). */
async function lookInside(state: string, actor: Actor): Promise<void> {
  if (!(await trackFunctions())) return;
  const times = 10;
  for (const reader of READERS) {
    for (const [body, suffix] of [['earlier', '_previous'], ['now', '']] as const) {
      await setActor(db, actor);
      await db.query(callSql(reader + suffix), [DEAL]);
      await resetActor(db);
      const before = await stats();
      await setActor(db, actor);
      for (let i = 0; i < times; i += 1) await db.query(callSql(reader + suffix), [DEAL]);
      await resetActor(db);
      const after = await stats();
      for (const [fn, s] of after) {
        const b = before.get(fn);
        const calls = (Number(s.calls) - Number(b?.calls ?? 0)) / times;
        if (calls <= 0) continue;
        inside.push({ state, reader, body, fn, calls, totalMs: round((s.total - (b?.total ?? 0)) / times), selfMs: round((s.self - (b?.self ?? 0)) / times) });
      }
    }
    const calls = (body: string, fn: string) =>
      inside.find((x) => x.state === state && x.reader === reader && x.body === body && x.fn === fn)?.calls ?? 0;
    const label = (fn: string) => `${reader}: ${fn} per call, now against earlier (${state})`;
    const [session, changed] = ['authz.session_ok', 'authz.revision_changed_fields'];
    expect(calls('now', session), `${reader} checks the session`).toBeGreaterThan(0);
    if (reader === 'public.intake_checklist') {
      // It asked each permission once before too: only the work on a revision's changes drops.
      expect(calls('now', session), label(session)).toBeLessThanOrEqual(calls('earlier', session));
      expect(calls('now', changed), label(changed)).toBeGreaterThan(0);
      expect(calls('now', changed), label(changed)).toBeLessThan(calls('earlier', changed));
    } else {
      expect(calls('now', session), label(session)).toBeLessThan(calls('earlier', session));
    }
  }
}

/** Each permission rule alone, as the Sales owner. */
async function timeRulesAlone(): Promise<void> {
  await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claimsFor(OWNER))]);
  for (const fn of ['can_read_deal', 'can_read_booking', 'can_read_service_rows', 'can_edit_booking_draft', 'can_confirm_booking', 'can_read_deal_commercial',
    'can_read_booking_evidence', 'deal_services_scope', 'id_proof_can_edit', 'id_proof_viewer_role', 'deal_progress_json', 'deal_current_version']) {
    // This one also takes the departments to count; null is every department, as the panel asks for a Sales owner.
    const sql = `select authz.${fn}($1::uuid${fn === 'deal_progress_json' ? ', null::text[]' : ''})`;
    const warm: number[] = [];
    const cold: number[] = [];
    for (let i = 0; i < 12; i += 1) warm.push(await timed(sql, [DEAL]));
    for (let i = 0; i < COLD_RUNS; i += 1) {
      await db.exec('discard plans');
      cold.push(await timed(sql, [DEAL]));
    }
    alone.push({ fn: `authz.${fn}`, warmMedianMs: round(pct(warm.slice(2), 50)), plansGoneMedianMs: round(pct(cold, 50)) });
  }
  await resetActor(db);
}

/** The permission rules that other rules call: candidates for keeping their plan. */
const RULES = ['is_active_staff', 'session_valid', 'session_ok', 'has_role_permission', 'has_grant', 'is_entity_member', 'is_owner_or_assignee', 'holds_role',
  'holds_active_role', 'is_branch_sales_manager', 'can_read_deal', 'can_read_booking', 'can_edit_booking_draft', 'can_confirm_booking', 'can_read_deal_commercial'];

/**
 * MEASUREMENT ONLY, undone at once, in no migration: the same rules with the
 * same text, written in plpgsql (which keeps its plan) and not in SQL (planned
 * again at each call from another function). Shows what a later step could win.
 */
async function timeWithKeptPlans(state: string): Promise<void> {
  await db.exec('savepoint speed_kept_plans');
  try {
    const rules = await owner<{ name: string; args: string; result: string; definer: boolean; src: string }>(
      `select p.proname as name, pg_get_function_arguments(p.oid) as args, pg_get_function_result(p.oid) as result, p.prosecdef as definer, p.prosrc as src
       from pg_proc p join pg_language l on l.oid = p.prolang
       where p.pronamespace = 'authz'::regnamespace and p.proname = any ($1::text[]) and l.lanname = 'sql'`, [RULES]);
    for (const r of rules) {
      await db.query(`create or replace function authz.${r.name}(${r.args}) returns ${r.result} language plpgsql stable ${r.definer ? 'security definer' : ''}
        set search_path = '' as $kept$ begin return (${r.src.trim().replace(/;$/, '')}\n); end $kept$`);
    }
    await expectSame(OWNER);
    await timeReaders(state, 'Sales owner', OWNER, [['now, rules keep their plan (not shipped)', '']]);
  } catch (error) {
    notes.push(`rules with kept plans not measured: ${(error as Error).message}`);
  } finally {
    await db.exec('rollback to savepoint speed_kept_plans');
    await resetActor(db);
  }
}

/** The measured Deal (still empty), and 300 other Deals of two Sales people in two branches, each with a booking of two services and two travellers. */
async function makeDeals(): Promise<void> {
  const insertDeal = `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id)
    select b.legal_entity_id, b.id, 'SYN-SPDM-0001', 'Synthetic speed booking, measured', $1
    from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
    where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL' returning id`;
  DEAL = (await owner<{ id: string }>(insertDeal, [OWNER.userId]))[0]!.id;
  // Not Sales Ahmedabad: session-recovery.real.test.ts (T10) deactivates that person for the rest of the run,
  // and a Deal owner needs a membership that is active. An owner may sit in another branch than the Deal.
  const people = [U.salesDelhiA, U.salesDelhiB];
  await owner(
    `insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id)
     select b.legal_entity_id, b.id, 'SYN-SPDR-' || lpad(g::text, 4, '0'), 'Synthetic speed booking ' || g, ($2::uuid[])[1 + g % 2]
     from generate_series(1, $1::integer) g
     join public.branches b on b.code = case when g % 3 = 2 then 'AMD' else 'DEL' end
     join public.legal_entities e on e.id = b.legal_entity_id and e.code = 'HOLIDAY_CHACHA'`, [OTHER_DEALS, people]);
  await owner(
    `insert into public.booking_versions (deal_id, legal_entity_id, branch_id, version_no, service_type, status, content_hash, created_by)
     select d.id, d.legal_entity_id, d.branch_id, 1, 'package', 'draft', repeat('a', 64), d.owner_user_id
     from public.deals d where d.reference like 'SYN-SPDR-%'`);
  await owner(
    `insert into public.service_items (deal_id, legal_entity_id, branch_id, item_no, service_type, department, created_by, request_id)
     select d.id, d.legal_entity_id, d.branch_id, t.no, t.type, 'purchase', d.owner_user_id, gen_random_uuid()
     from public.deals d cross join (values (1, 'hotel'), (2, 'transfer')) t(no, type) where d.reference like 'SYN-SPDR-%'`);
  await owner(
    `insert into public.service_item_facts (service_item_id, booking_version_id, legal_entity_id, facts, purchase_budget_paise, facts_hash)
     select i.id, v.id, i.legal_entity_id, case i.service_type when 'hotel' then $1::jsonb else $2::jsonb end, 100000, repeat('a', 64)
     from public.service_items i join public.booking_versions v on v.deal_id = i.deal_id
     join public.deals d on d.id = i.deal_id where d.reference like 'SYN-SPDR-%'`, [JSON.stringify(HOTEL), JSON.stringify(TRANSFER)]);
  await owner(
    `insert into public.deal_travellers (deal_id, legal_entity_id, seq, full_name, traveller_type)
     select d.id, d.legal_entity_id, s, 'Synthetic Traveller ' || s, 'adult'
     from public.deals d cross join generate_series(1, 2) s where d.reference like 'SYN-SPDR-%'`);
}

beforeAll(async () => {
  if (url) db = await createTestDb();
}, 120_000);

afterAll(async () => {
  await db?.close();
  if (!timings.length) return;
  mkdirSync('test-results', { recursive: true });
  writeFileSync(join('test-results', 'speed-book-readers.json'), JSON.stringify({ at: new Date().toISOString(), runs: RUNS, otherDeals: OTHER_DEALS,
    commit: process.env.GITHUB_SHA ?? null, notes, timings, inside, alone }, null, 2));
  const table = ['state | person | reader | body | warm median ms | warm p95 ms | plans gone median ms',
    ...timings.map((t) => [t.state, t.person, t.reader, t.body, t.warmMedianMs, t.warmP95Ms, t.plansGoneMedianMs].join(' | '))];
  const top = READERS.flatMap((reader) => (['earlier', 'now'] as const).flatMap((body) =>
    inside.filter((x) => x.state === 'open revision' && x.reader === reader && x.body === body && x.fn !== reader && x.fn !== `${reader}_previous`)
      .sort((a, b) => b.totalMs - a.totalMs).slice(0, 12).map((x) => `${reader} | ${body} | ${x.fn} | ${x.calls} | ${x.totalMs} | ${x.selfMs}`)));
  console.info([...table, '', 'reader | body | function inside | calls | total ms | self ms', ...top, '', 'rule alone | warm median ms | plans gone median ms',
    ...alone.map((a) => `${a.fn} | ${a.warmMedianMs} | ${a.plansGoneMedianMs}`), ...notes].join('\n'));
  // Written straight to the output: a workflow command must start its line.
  process.stdout.write(`\n::notice title=Book now readers, speed::${encodeAnnotation([...table, ...notes].join('\n'))}\n`);
});

describe.skipIf(!url)('Book now readers: time now and with the earlier bodies (speed part E)', () => {
  it('first draft and open revision of one booking among 300 others', async () => {
    await asOwner(db, async () => {
      await installPreviousReaders(db);
      await makeDeals();

      const p = await h.readyPackage(OWNER, DEAL);
      for (const seq of [1, 2, 3, 4]) {
        await h.saveIdentity(OWNER, DEAL, seq, 0, { ...IDENTITY, dateOfBirth: seq === 4 ? '2017-05-17' : IDENTITY.dateOfBirth, passportNumber: `SYNPASS${seq}` });
      }
      await owner(`analyze public.deals, public.booking_versions, public.service_items, public.service_item_facts, public.deal_travellers,
        public.service_item_travellers, public.traveller_identities, public.traveller_id_proofs, public.booking_evidence`);
      const both: Array<[string, string]> = [['earlier', '_previous'], ['now', '']];
      for (const [person, actor] of [['Sales owner', OWNER], ['Manager', MANAGER]] as const) {
        await expectSame(actor);
        await timeReaders('first draft', person, actor, both);
      }
      await timeWithKeptPlans('first draft');

      const ready = await h.readiness(OWNER, p.versionId);
      expect(ready.issues).toEqual([]);
      await h.confirm(OWNER, p.versionId, ready.contentHash);
      await fin.record(ACCOUNTS, DEAL, await fin.bankFields());
      await fin.record(ACCOUNTS, DEAL, await fin.bankFields({ amountPaise: '1500000' }));
      await one(ACCOUNTS, 'select public.accounts_review_return($1, $2, $3) as r', [p.versionId, 'Synthetic return: the check-out date is wrong', rid()]);
      const revision = await one<{ versionId: string; rowVersion: number }>(OWNER, 'select public.booking_open_revision($1) as r', [p.versionId]);
      const saved = await one<{ rowVersion: number }>(OWNER, 'select public.service_item_save($1, $2, $3, $4::jsonb, $5::bigint) as r',
        [p.items.hotel!.itemId, revision.versionId, revision.rowVersion, JSON.stringify({ ...HOTEL, checkOut: '2026-12-14' }), '4600000']);
      // Classified, as before sending: only then does the checklist compare the changes with the stored ones and the allowed classes.
      await one(OWNER, 'select public.booking_classify_revision($1, $2, $3) as r', [revision.versionId, saved.rowVersion, 'customer_material']);
      await h.storeEvidence(OWNER, revision.versionId, 'acceptance_message', 'd'.repeat(64));
      for (const [person, actor] of [['Sales owner', OWNER], ['Manager', MANAGER]] as const) {
        await expectSame(actor);
        await timeReaders('open revision', person, actor, both);
      }
      await timeWithKeptPlans('open revision');
      await timeRulesAlone();
      // Last: counting slows every call a little.
      await lookInside('open revision', OWNER);
    });
    expect(timings).toHaveLength(READERS.length * 2 * 2 * 2 + timings.filter((t) => t.body.startsWith('now,')).length);
  }, 900_000);
});
