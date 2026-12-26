import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SP_SAVE_SQL, model2Helpers } from '../fixtures/billing/model2';
import {
  type Actor,
  FIXTURE_USERS as U,
  type TestDb,
  assertDatabaseUrlNotOperational,
  claimsFor,
  createTestDb,
  resetActor,
} from '../helpers/db';
import { ACC, HOTEL_ITEM, OWNER, PURCHASE, SQL, TRANSFER_ITEM, TRAVELLERS, TRIP, rid } from './acc-support';
import { acc3Helpers } from './acc3-support';
import { ACTIVITY, HOTEL } from './b1-support';
import { claimHelpers } from './b11-claims-support';
import { PARTY } from './booking-form-support';

/**
 * Audit races (branch claude/bug-audit-tests) on a REAL local Postgres
 * (TEST_DATABASE_URL); skipped on PGlite, which has one connection. Only pairs
 * the existing *concurrency* suites do not race: the prices of a booking, a
 * payment reported by Sales, and a corrected package confirmed while a
 * supplier confirms. Setup, race and exact clean-up follow
 * acc-concurrency.test.ts. Setup rows are committed on fresh synthetic Deals
 * (SYN-AUD-<run>-n) and removed in afterAll.
 */

const url = process.env.TEST_DATABASE_URL;
const runTag = Math.random().toString(36).slice(2, 8).toUpperCase();

let db: TestDb;
let c1: pg.Client;
let c2: pg.Client;
let monitor: pg.Client;
let c2Pid = 0;
let auditStart = '0';
let exportStart = new Date(0).toISOString();
let switches: Record<string, unknown> = {};
let settingsRow = false;
let exportWasOn = false;
/** Accounts phase 2 (Track F, 12.6 setup): exact restore of shared rows the committed steps touch outside the run's Deals. */
const COUNTER_TABLES = ['finance_receipt_counters', 'tally_export_counters', 'customer_refund_counters', 'supplier_payment_counters'];
const countersBefore: Record<string, Array<Record<string, unknown>>> = {};
let settingsBefore: Array<Record<string, unknown>> = [];
let noticeSeqStart = '0';
const addedMemberships: string[] = [];
const dealIds: string[] = [];
let seq = 0;

const h = acc3Helpers(() => db);
const cl = claimHelpers(() => db);
const m2 = model2Helpers(h, () => db);
let pricesWereOn = false;

async function connect(): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}

beforeAll(async () => {
  if (!url) return;
  await assertDatabaseUrlNotOperational(url);
  db = await createTestDb();
  c1 = await connect();
  c2 = await connect();
  monitor = await connect();
  c2Pid = (await c2.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
  auditStart = (await db.query<{ m: string }>('select coalesce(max(id), 0)::text as m from public.audit_events'))[0]!.m;
  exportStart = (await db.query<{ t: string }>('select now()::text as t'))[0]!.t;
  noticeSeqStart = (await db.query<{ m: string }>('select coalesce(max(seq), 0)::text as m from public.staff_notices'))[0]!.m;
  for (const t of COUNTER_TABLES) countersBefore[t] = await db.query(`select * from public.${t}`);
  settingsBefore = await db.query('select * from public.accounts_settings');
  switches = (await db.query<Record<string, unknown>>(
    `select w.service_items_enabled, w.visa_passport_tasks_enabled, n.notices_enabled
     from public.workflow_settings w, public.notice_settings n where w.id and n.id`))[0]!;
  for (const [user, role, branch] of [[U.movedStaff, 'flight', 'JDH'], [U.salesAhmedabad, 'flight', 'JDH'], [U.visaJodhpur, 'accounts', 'JDH']]) {
    const rows = await db.query<{ id: string }>(
      `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
       select $1, b.legal_entity_id, b.id, $2, 'active' from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
       where e.code = 'HOLIDAY_CHACHA' and b.code = $3 on conflict do nothing returning id`, [user, role, branch]);
    addedMemberships.push(...rows.map((r) => r.id));
  }
  pricesWereOn = (await db.query<{ on: boolean }>('select service_prices as on from public.workflow_settings where id'))[0]!.on;
  await db.query('update public.notice_settings set notices_enabled = true where id');
  const entity = (await db.query<{ id: string }>(`select id from public.legal_entities where code = 'HOLIDAY_CHACHA'`))[0]!.id;
  settingsRow = (await db.query<{ n: number }>('select count(*)::int as n from public.accounts_settings where legal_entity_id = $1', [entity]))[0]!.n > 0;
  exportWasOn = (await db.query<{ on: boolean }>('select tally_export_enabled as on from public.accounts_settings where legal_entity_id = $1', [entity]))[0]?.on ?? false;
});

afterAll(async () => {
  if (!url || !db) return;
  try {
    await cleanup();
  } finally {
    await Promise.allSettled([c1?.end(), c2?.end(), monitor?.end()]);
    await db.close();
  }
});

async function cleanup(): Promise<void> {
  await db.exec('begin');
  try {
    await db.exec('set local session_replication_role = replica');
    const swept = await db.query<{ id: string }>(`select id from public.deals where reference like 'SYN-AUD-%'`);
    for (const { id } of swept) if (!dealIds.includes(id)) dealIds.push(id);
    // Exports of this run, and any left by an interrupted earlier run on SYN-ACC Deals.
    const exports = (await db.query<{ id: string }>(
      `select id from public.tally_exports where created_at >= $1::timestamptz
       union select l.export_id from public.tally_export_lines l join public.tally_records t on t.id = l.tally_record_id
       join public.deals d on d.id = t.deal_id where d.reference like 'SYN-AUD-%'`, [exportStart])).map((r) => r.id);
    if (exports.length) {
      await db.query('delete from public.tally_export_lines where export_id = any($1::uuid[])', [exports]);
      // tally_records rows that point at these exports belong to the run's Deals: removed with them (no update: row checks).
      await db.query('delete from public.tally_records where last_export_id = any($1::uuid[])', [exports]);
      await db.query('delete from public.tally_exports where id = any($1::uuid[])', [exports]);
    }
    if (dealIds.length > 0) {
      const ids = async (sql: string) => (await db.query<{ id: string }>(sql, [dealIds])).map((r) => r.id);
      const versions = await ids('select id from public.booking_versions where deal_id = any($1::uuid[])');
      const tasks = await ids('select id from public.fulfilment_tasks where deal_id = any($1::uuid[])');
      const items = await ids('select id from public.service_items where deal_id = any($1::uuid[])');
      const receipts = await ids('select id from public.customer_receipts where deal_id = any($1::uuid[])');
      const entries = await ids('select id from public.finance_journal_entries where deal_id = any($1::uuid[])');
      const docs = await ids('select id from public.supplier_documents where deal_id = any($1::uuid[])');
      const payments = await ids('select id from public.supplier_payment_requests where deal_id = any($1::uuid[])');
      const suppliers = (await db.query<{ id: string }>(
        `select distinct q.supplier_id as id from public.purchase_quotes q where q.task_id = any($1::uuid[])
         union select distinct supplier_id from public.flight_ticket_batches where deal_id = any($2::uuid[])`, [tasks, dealIds])).map((r) => r.id);
      // Track B (20261203000310/0320): touches point at the Tally rows removed below.
      await db.query(`delete from public.tally_source_touches where tally_record_id in (select id from public.tally_records where record_id = any($1::uuid[]))`,
        [[...entries, ...docs, ...payments]]);
      await db.query('delete from public.tally_records where record_id = any($1::uuid[])', [[...entries, ...docs, ...payments]]);
      const byColumn: Record<string, string[]> = { deal_id: dealIds, task_id: tasks, booking_version_id: versions, version_id: versions,
        service_item_id: items, receipt_id: receipts, payment_request_id: payments, document_id: docs };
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
      if (suppliers.length > 0) {
        const supplierCols = await db.query<{ t: string }>(
          `select table_name as t from information_schema.columns where table_schema = 'public' and column_name = 'supplier_id'
             and table_name in (select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE')`);
        for (const { t } of supplierCols) await db.query(`delete from public.${t} where supplier_id = any($1::uuid[])`, [suppliers]);
        await db.query('delete from public.suppliers where id = any($1::uuid[])', [suppliers]);
      }
      const all = [...dealIds, ...versions, ...tasks, ...items, ...receipts, ...payments, ...docs, ...suppliers];
      await db.query('delete from public.deals where id = any($1::uuid[])', [dealIds]);
      await db.query('delete from public.outbox_events where aggregate_id = any($1::uuid[])', [all]);
      await db.query(`delete from storage.objects where name ~ $1`, [all.join('|') || '^$']);
    }
    if (addedMemberships.length > 0) await db.query('delete from public.memberships where id = any($1::uuid[])', [addedMemberships]);
    await db.query('update public.workflow_settings set service_items_enabled = $1, visa_passport_tasks_enabled = $2 where id',
      [switches.service_items_enabled, switches.visa_passport_tasks_enabled]);
    await db.query('update public.workflow_settings set service_prices = $1 where id', [pricesWereOn]);
    await db.query('update public.notice_settings set notices_enabled = $1 where id', [switches.notices_enabled]);
    if (!settingsRow) await db.query(`delete from public.accounts_settings where legal_entity_id = (select id from public.legal_entities where code = 'HOLIDAY_CHACHA')`);
    else await db.query(`update public.accounts_settings set tally_export_enabled = $1 where legal_entity_id = (select id from public.legal_entities where code = 'HOLIDAY_CHACHA')`, [exportWasOn]);
    // Exact restore of the settings row, number counters, the run's notices (incl. bank-detail notices with no Deal),
    // the synthetic destinations its receipts added and suppliers no Deal row pointed at any more.
    await db.query('delete from public.accounts_settings');
    for (const row of settingsBefore) {
      const cols = Object.keys(row);
      await db.query(`insert into public.accounts_settings (${cols.join(', ')}) select ${cols.map((c) => `r.${c}`).join(', ')}
        from jsonb_populate_record(null::public.accounts_settings, $1::jsonb) r`, [JSON.stringify(row)]);
    }
    for (const t of COUNTER_TABLES) {
      await db.query(`delete from public.${t}`);
      for (const row of countersBefore[t] ?? []) {
        const cols = Object.keys(row);
        await db.query(`insert into public.${t} (${cols.join(', ')}) select ${cols.map((c) => `r.${c}`).join(', ')}
          from jsonb_populate_record(null::public.${t}, $1::jsonb) r`, [JSON.stringify(row)]);
      }
    }
    await db.query('delete from public.staff_notices where seq > $1::bigint', [noticeSeqStart]);
    const dests = (await db.query<{ id: string }>(`select id from public.company_destinations where created_at >= $1::timestamptz
      and label = 'Synthetic fixture destination'`, [exportStart])).map((r) => r.id);
    if (dests.length) {
      await db.query('update public.company_destinations set current_version_id = null where id = any($1::uuid[])', [dests]);
      await db.query('delete from public.company_destination_versions where destination_id = any($1::uuid[])', [dests]);
      await db.query('delete from public.company_destinations where id = any($1::uuid[])', [dests]);
    }
    const strays = (await db.query<{ id: string }>('select id from public.suppliers where created_at >= $1::timestamptz', [exportStart])).map((r) => r.id);
    if (strays.length) {
      const supplierCols = await db.query<{ t: string }>(`select table_name as t from information_schema.columns where table_schema = 'public'
        and column_name = 'supplier_id' and table_name in (select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE')`);
      for (const { t } of supplierCols) await db.query(`delete from public.${t} where supplier_id = any($1::uuid[])`, [strays]);
      await db.query('delete from public.suppliers where id = any($1::uuid[])', [strays]);
    }
    await db.query('delete from public.audit_events where id > $1::bigint', [auditStart]);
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
     select b.legal_entity_id, b.id, $1, 'Synthetic audit concurrency deal', $2
     from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
     where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL' returning id`, [`SYN-AUD-${runTag}-${seq}`, U.salesDelhiA]);
  dealIds.push(deal!.id);
  return deal!.id;
}

type Outcome = { ok: boolean; result?: unknown; error?: string };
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
    return { ok: false, error: (error as Error).message };
  }
}
async function waitsOnLock(): Promise<boolean> {
  for (let i = 0; i < 15; i += 1) {
    const { rows } = await monitor.query<{ w: string | null }>('select wait_event_type as w from pg_stat_activity where pid = $1', [c2Pid]);
    if (rows[0]?.w === 'Lock') return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}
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
const noDeadlock = (...o: Outcome[]) => { for (const x of o) expect(x.error ?? '').not.toMatch(/deadlock/i); };

const see = (name: string, value: unknown) => console.info(`[audit] race ${name} | ${JSON.stringify(value)}`);

const START_SQL = 'select public.booking_form_start($1) as r';
const SERVICE_SQL = 'select public.booking_service_save($1, $2, $3, $4, $5::jsonb, $6::bigint, $7::jsonb, $8::integer[], $9) as r';
const TRIP_SQL = 'select public.booking_trip_save($1, $2, $3::jsonb) as r';
const CLASSIFY_SQL = 'select public.booking_classify_revision($1, $2, $3) as r';
const REPORT_SQL = 'select public.payment_claim_report($1, $2::jsonb, $3) as r';
const WITHDRAW_SQL = 'select public.payment_claim_withdraw($1, $2, $3, $4) as r';
const FROM_CLAIM_SQL = 'select public.receipt_record_from_claim($1, $2::jsonb, $3) as r';

/** Committed: a booking form draft with a hotel and an activity, prices per service On, nothing priced. */
async function priceDraft() {
  return committed(async () => {
    const deal = await freshDeal();
    await m2.servicePricesOn(true);
    const s = await h.one<{ versionId: string; rowVersion: number }>(OWNER, START_SQL, [deal]);
    let rv = (await h.saveTravellers(OWNER, deal, s.rowVersion, TRAVELLERS)).rowVersion;
    for (const [type, facts] of [['hotel', HOTEL], ['activity', ACTIVITY]] as const) {
      rv = (await h.one<{ rowVersion: number }>(OWNER, SERVICE_SQL, [s.versionId, rv, null, type, JSON.stringify(facts), type === 'hotel' ? '4500000' : null,
        type === 'hotel' ? JSON.stringify({ kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null }) : null, [1, 2, 3, 4], rid()])).rowVersion;
    }
    rv = (await h.one<{ rowVersion: number }>(OWNER, TRIP_SQL, [s.versionId, rv, JSON.stringify({ ...TRIP, ...PARTY })])).rowVersion;
    await resetActor(db);
    const rows = await q<{ item_id: string; basis: string }>('select service_item_id::text as item_id, basis from authz.sp_expected($1) order by item_no, basis', [s.versionId]);
    const lines = (paise: string) => JSON.stringify(rows.map((r) => ({ itemId: r.item_id, basis: r.basis, costPaise: null, markupPaise: paise })));
    return { deal, versionId: s.versionId, rv, lines };
  });
}
const priceState = async (versionId: string) => (await q<{ rv: number; selling: string; audits: number }>(
  `select v.row_version as rv,
          (select string_agg(distinct p.selling_paise::text, ',') from public.booking_version_service_prices p where p.booking_version_id = v.id) as selling,
          (select count(*)::int from public.audit_events a where a.target_id = v.id and a.action like '%price%') as audits
   from public.booking_versions v where v.id = $1`, [versionId]))[0]!;

describe.skipIf(!url)('Audit: races on local Postgres (skipped on PGlite: one connection)', () => {
  it('prices of one booking saved twice from the same version: one is stored, the other is refused', async () => {
    const d = await priceDraft();
    const step = (paise: string): Step => ({ actor: OWNER, sql: SP_SAVE_SQL, params: [d.versionId, d.rv, d.lines(paise), '[]', rid()] });
    const { a, b, secondWaited } = await race(step('111100'), step('222200'));
    const after = await priceState(d.versionId);
    see('prices, two requests', { a: a.ok, b: b.error ?? 'ok', secondWaited, after });
    expect(a.ok, a.error).toBe(true);
    expect(b).toMatchObject({ ok: false, error: 'version_changed' });
    expect(after).toMatchObject({ rv: d.rv + 1, selling: '111100', audits: 1 });
  });

  it('the same price request sent twice at once: one effect, the same answer', async () => {
    const d = await priceDraft();
    const step: Step = { actor: OWNER, sql: SP_SAVE_SQL, params: [d.versionId, d.rv, d.lines('333300'), '[]', rid()] };
    const { a, b } = await race(step, step);
    const after = await priceState(d.versionId);
    see('prices, same request', { a, b, after });
    expect(a.ok, a.error).toBe(true);
    expect(b.ok, b.error).toBe(true);
    expect((b.result as { rowVersion: number }).rowVersion).toBe((a.result as { rowVersion: number }).rowVersion);
    expect(after).toMatchObject({ rv: d.rv + 1, selling: '333300', audits: 1 });
  });

  /** Committed: a confirmed booking on a fresh Deal and the fields of one reported bank payment. */
  async function paidDeal() {
    return committed(async () => {
      const deal = await freshDeal();
      await h.book([HOTEL_ITEM], { deal });
      return { deal, claim: await cl.bankClaim({}, deal) };
    });
  }

  it('the same reported payment sent twice at once: one report', async () => {
    const { deal, claim } = await paidDeal();
    const step: Step = { actor: OWNER, sql: REPORT_SQL, params: [deal, JSON.stringify(claim), rid()] };
    const { a, b } = await race(step, step);
    const [n] = await q<{ n: number }>('select count(*)::int as n from public.customer_payment_claims where deal_id = $1', [deal]);
    see('payment report, same request', { a: a.ok, b: b.error ?? 'ok', reports: n!.n });
    expect(a.ok, a.error).toBe(true);
    expect(b.ok, b.error).toBe(true);
    expect((b.result as { id: string }).id).toBe((a.result as { id: string }).id);
    expect(n!.n).toBe(1);
  });

  it('a report withdrawn while Accounts records it: exactly one of the two happens', async () => {
    for (const order of ['withdraw-first', 'record-first'] as const) {
      const { deal, claim } = await paidDeal();
      const { claimId, fields } = await committed(async () => ({
        claimId: (await cl.report(OWNER, claim, deal)).id, fields: await cl.receiptFieldsFor(claim) }));
      const withdraw: Step = { actor: OWNER, sql: WITHDRAW_SQL, params: [claimId, 1, 'Synthetic withdrawal reason', rid()] };
      const rec: Step = { actor: ACC, sql: FROM_CLAIM_SQL, params: [claimId, JSON.stringify(fields), rid()] };
      const { a, b } = order === 'withdraw-first' ? await race(withdraw, rec) : await race(rec, withdraw);
      const [n] = await q<{ n: number }>('select count(*)::int as n from public.customer_receipts where deal_id = $1', [deal]);
      see(`report ${order}`, { a: a.error ?? 'ok', b: b.error ?? 'ok', receipts: n!.n });
      noDeadlock(a, b);
      expect(a.ok, a.error).toBe(true);
      expect(b.ok).toBe(false);
      expect(n!.n).toBe(order === 'withdraw-first' ? 0 : 1);
    }
  });

  /** Committed: a transfer ready for the supplier's confirmation, the package returned and its correction ready to submit. */
  async function correctionReady() {
    return committed(async () => {
      const deal = await freshDeal();
      const b = await h.book([TRANSFER_ITEM], { deal });
      await h.approve(b.versionId);
      const task = h.taskOf(b, 'transfer');
      await h.purchaseCost(task, await h.purchaseSupplier(), '5000000');
      await h.goAhead(task, false);
      const ev = await h.one<{ evidenceId: string; objectPath: string }>(PURCHASE, 'select public.purchase_evidence_begin($1, $2, $3, $4, $5, $6) as r',
        [task, 'supplier_confirmation', 'supplier.pdf', 'application/pdf', 2048, 'e'.repeat(64)]);
      await q(`insert into storage.objects (bucket_id, name, metadata) values ('purchase-evidence', $1, jsonb_build_object('size', 2048::bigint))`, [ev.objectPath]);
      await h.one(PURCHASE, 'select public.purchase_evidence_finish($1, true) as r', [ev.evidenceId]);
      await h.one(ACC, SQL.reviewReturn, [b.versionId, 'Synthetic return: correct the destination text', rid()]);
      const d = await h.one<{ versionId: string; rowVersion: number }>(OWNER, SQL.openRevision, [b.versionId]);
      const rv = (await h.one<{ rowVersion: number }>(OWNER, TRIP_SQL,
        [d.versionId, d.rowVersion, JSON.stringify({ ...TRIP, destination: 'Synthetic City, Rajasthan, India' })])).rowVersion;
      await h.one(OWNER, CLASSIFY_SQL, [d.versionId, rv, 'format_only']);
      const ready = await h.readiness(OWNER, d.versionId);
      expect(ready.issues).toEqual([]);
      return { base: b.versionId, draft: d.versionId, hash: ready.contentHash, task };
    });
  }
  const CONFIRM_SQL = 'select public.booking_confirm($1, $2) as r';
  /** Which booking version the supplier's confirmation names, and the state of the first version. */
  async function named(r: { task: string; base: string }) {
    const [x] = await q<{ version: string; first: string }>(
      `select coalesce((select case when c.booking_version_id = $2 then 'first' else 'corrected' end from public.task_confirmations c where c.task_id = $1), 'none') as version,
              (select status from public.booking_versions where id = $2) as first`, [r.task, r.base]);
    return x!;
  }
  it('one after the other: a correction is refused once a supplier confirmed', async () => {
    const r = await correctionReady();
    await committed(() => h.one(PURCHASE, SQL.supplierConfirm, [r.task, 1, 'SYN-CONF-FIRST']));
    await begin(c1, OWNER);
    const late = await attempt(c1, { actor: OWNER, sql: CONFIRM_SQL, params: [r.draft, r.hash] });
    await c1.query('rollback');
    expect(late).toMatchObject({ ok: false, error: 'already_committed' });
  });
  it('at the same moment, supplier first: the correction waits and is refused', async () => {
    const r = await correctionReady();
    const { a, b, secondWaited } = await race(
      { actor: PURCHASE, sql: SQL.supplierConfirm, params: [r.task, 1, 'SYN-CONF-RACE'] }, { actor: OWNER, sql: CONFIRM_SQL, params: [r.draft, r.hash] });
    const out = { supplier: a.error ?? 'ok', correction: b.error ?? 'ok', ...(await named(r)) };
    see('supplier then correction', { ...out, secondWaited });
    expect(out).toEqual({ supplier: 'ok', correction: 'already_committed', version: 'first', first: 'confirmed' });
  });
  it('one after the other: after a correction the supplier confirmation names the corrected version', async () => {
    const r = await correctionReady();
    await committed(() => h.one(OWNER, CONFIRM_SQL, [r.draft, r.hash]));
    await begin(c1, PURCHASE);
    const late = await attempt(c1, { actor: PURCHASE, sql: SQL.supplierConfirm, params: [r.task, 1, 'SYN-CONF-AFTER'] });
    await c1.query(late.ok ? 'commit' : 'rollback');
    const out = { supplier: late.error ?? 'ok', ...(await named(r)) };
    see('correction, later supplier', out);
    expect(out).toEqual({ supplier: 'ok', version: 'corrected', first: 'superseded' });
  });
  let seen: Promise<{ correction: string; supplier: string; version: string; first: string }> | undefined;
  const correctionThenSupplier = () => (seen ??= (async () => {
    const r = await correctionReady();
    const { a, b, secondWaited } = await race(
      { actor: OWNER, sql: CONFIRM_SQL, params: [r.draft, r.hash] }, { actor: PURCHASE, sql: SQL.supplierConfirm, params: [r.task, 1, 'SYN-CONF-RACE-2'] });
    const out = { correction: a.error ?? 'ok', supplier: b.error ?? 'ok', ...(await named(r)) };
    see('correction then supplier', { ...out, secondWaited });
    return out;
  })());
  it('today: at the same moment, correction first: both are accepted and the supplier confirmation names the replaced version', async () => {
    expect(await correctionThenSupplier()).toEqual({ correction: 'ok', supplier: 'ok', version: 'first', first: 'superseded' });
  });
  it.fails('expected: a supplier confirmation never names a replaced version', async () => {
    const o = await correctionThenSupplier();
    expect(o.version === 'first' && o.first === 'superseded').toBe(false);
  });
});
