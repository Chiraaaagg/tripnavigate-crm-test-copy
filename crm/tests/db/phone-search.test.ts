import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Actor,
  ACC2_FIXTURE_USERS as U2,
  FIXTURE_EMAILS,
  FIXTURE_USERS as U,
  type TestDb,
  activateAcc2People,
  asOwner,
  createTestDb,
  migrationFiles,
} from '../helpers/db';
import { ACCOUNTS, ANON, DEAL, MANAGER, OWNER, PURCHASE, REASON, SALES_AMD, SALES_B, SUPER, b1Helpers, rid } from './b1-support';

/**
 * Phone search, migration 20261211000200_phone_search (contract
 * redesign-leftovers-2026-11-28/phone-search-contract.md, sections 3.1, 4, 5,
 * 10, 11; tests T-DB-1 to T-DB-14, T-DB-16 and T-DB-17).
 *
 *   - authz.search_mobile: the shared number table (contract 3.1).
 *   - public.crm_search_phone: switch Off changes nothing; per role every hit is
 *     a row of that person's own Deals / Leads list and every list row with the
 *     number is found; Purchase, Flight and Visa find Deals of their list
 *     without reading any contact row, and no Lead; equality only; removed
 *     Deals never; the hourly limit; the count row holds no number; no error
 *     text carries the input; grants.
 *   - The prune of the count log (90 days) and its call from
 *     authz.prune_machine_logs.
 *   - The phone_search switch through the settings command and reads.
 *   - Volume (10,000 contacts of each kind on real Postgres) and plans: the
 *     look-ups use the indexes; answer time 50 ms p95 on real Postgres (PGlite
 *     time recorded only).
 *   - The restated functions are their earlier bodies plus the marked lines.
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic data and
 * synthetic numbers (9000000001 upward) only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = b1Helpers(() => db);
const { one, run, owner, refused, refusedWithHint } = h;

const SEARCH_SQL = 'select public.crm_search_phone($1, $2, $3) as r';
const ENABLED_SQL = 'select public.phone_search_enabled() as r';
const MOBILE_SQL = 'select authz.search_mobile($1) as r';
const PORTAL = 'synthetic-portal.example.test';
const MIGRATION = '20261211000200_phone_search.sql';

/** The searched number and two others (synthetic). */
const M = '9000000001';
const OTHER = '9000000002';
const UNUSED = '9000000099';

const FLIGHT_ONLY: Actor = { userId: U2.flightJodhpur };
const VISA: Actor = { userId: U.visaJodhpur };
const NO_ROLE: Actor = { userId: U.movedStaff };

type Kind = 'deal' | 'lead' | 'all';
type Hit = { id: string; reference: string };
type Ok = { status: 'ok'; deals: Hit[]; leads: Hit[]; dealsMore: boolean; leadsMore: boolean; leadLookup: boolean; remaining: number };
type Reply = Ok | { status: 'switched_off' } | { status: 'rate_limited'; retryAfterSeconds: number };

const search = (actor: Actor, phone: unknown, kind: unknown = 'all', limit: unknown = 20) =>
  one<Reply>(actor, SEARCH_SQL, [phone, kind, limit]);

async function ok(actor: Actor, phone: string = M, kind: Kind = 'all', limit = 20): Promise<Ok> {
  const r = await search(actor, phone, kind, limit);
  expect(r.status, `${actor.userId} ${kind}`).toBe('ok');
  const reply = r as Ok;
  expect(Object.keys(reply).sort()).toEqual(['dealsMore', 'deals', 'leadLookup', 'leads', 'leadsMore', 'remaining', 'status'].sort());
  for (const hit of [...reply.deals, ...reply.leads]) expect(Object.keys(hit).sort()).toEqual(['id', 'reference']);
  return reply;
}

/** Owner SQL: the switch (audited by the settings trigger as direct SQL) and an empty count log for this transaction. */
async function fresh(on = true): Promise<void> {
  await owner('delete from public.phone_search_log');
  await owner('update public.workflow_settings set phone_search = $1 where id', [on]);
}

let seq = 0;
/** Imported-style Deals (BX-<n>), optionally removed by the sync, as owner. */
async function addDeals(rows: Array<{ n: number; owner: string; branch?: string; removed?: boolean }>): Promise<Map<number, string>> {
  const spec = rows.map((r) => ({ ...r, branch: r.branch ?? 'DEL', removed: r.removed ?? false, tag: `ps-deal-${r.n}-${seq++}-${crypto.randomUUID()}` }));
  const out = await owner<{ id: string; n: string }>(
    `with spec as (
       select * from jsonb_to_recordset($1::jsonb) as s (n bigint, owner uuid, branch text, removed boolean, tag text)
     ), inbox as (
       insert into public.integration_inbox (portal_member_id, event_type, source_deal_id, source_ts, dedupe_key, status,
                                             next_attempt_at, processed_at, origin, source_object)
       select 'SYNTHETIC_MEMBER_0001', 'ONCRMDEALADD', s.n, 1790000000 + s.n, encode(sha256(convert_to(s.tag, 'UTF8')), 'hex'),
              'processed', null, now(), 'event', 'deal'
       from spec s
       returning id, source_deal_id
     )
     insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic,
       source_system, source_portal, source_deal_id, source_stage_id, source_category_id, source_created_at,
       source_modified_at, last_synced_at, last_verified_at, intake_inbox_id, source_assigned_by_id, removed_at, removed_reason)
     select b.legal_entity_id, b.id, 'BX-' || s.n, 'Synthetic phone search deal ' || s.n, s.owner, false,
            'bitrix', $2, s.n, 'C7:NEW', 7, now() - interval '1 day', now(), now(), now(), i.id, 1,
            case when s.removed then now() end, case when s.removed then 'stage_not_eligible' end
     from spec s
     join inbox i on i.source_deal_id = s.n
     join public.legal_entities e on e.code = 'HOLIDAY_CHACHA'
     join public.branches b on b.legal_entity_id = e.id and b.code = s.branch
     returning id, source_deal_id::text as n`,
    [JSON.stringify(spec), PORTAL],
  );
  return new Map(out.map((r) => [Number(r.n), r.id]));
}

/** Imported-style Leads (BXL-<n>), as owner. */
async function addLeads(rows: Array<{ n: number; owner: string; branch?: string }>): Promise<Map<number, string>> {
  const spec = rows.map((r) => ({ ...r, branch: r.branch ?? 'DEL', tag: `ps-lead-${r.n}-${seq++}-${crypto.randomUUID()}` }));
  const out = await owner<{ id: string; n: string }>(
    `with spec as (
       select * from jsonb_to_recordset($1::jsonb) as s (n bigint, owner uuid, branch text, tag text)
     ), inbox as (
       insert into public.integration_inbox (portal_member_id, event_type, source_deal_id, source_ts, dedupe_key, status,
                                             next_attempt_at, processed_at, origin, source_object)
       select 'SYNTHETIC_MEMBER_0001', 'ONCRMLEADADD', s.n, 1790000000 + s.n, encode(sha256(convert_to(s.tag, 'UTF8')), 'hex'),
              'processed', null, now(), 'event', 'lead'
       from spec s
       returning id, source_deal_id
     )
     insert into public.crm_leads (legal_entity_id, branch_id, reference, title, owner_user_id, source_portal, source_lead_id,
       source_status_id, source_id_code, source_created_at, source_modified_at, last_synced_at, last_verified_at,
       intake_inbox_id, intake_mode)
     select b.legal_entity_id, b.id, 'BXL-' || s.n, 'Synthetic phone search lead ' || s.n, s.owner, $2, s.n, 'NEW', 'WEB',
            now() - interval '1 day', now(), now(), now(), i.id, 'scope'
     from spec s
     join inbox i on i.source_deal_id = s.n
     join public.legal_entities e on e.code = 'HOLIDAY_CHACHA'
     join public.branches b on b.legal_entity_id = e.id and b.code = s.branch
     returning id, source_lead_id::text as n`,
    [JSON.stringify(spec), PORTAL],
  );
  return new Map(out.map((r) => [Number(r.n), r.id]));
}

/**
 * A new booking version of the Deal (draft, or discarded = an old version) with this contact mobile.
 * Contact rows may be written only while the version is a draft (authz.b11_version_child_guard), so an
 * old version is made as a draft, given its contact, then discarded (draft to discarded is allowed).
 */
async function bookingContact(deal: string, mobile: string, status: 'draft' | 'discarded' = 'draft'): Promise<void> {
  const [v] = await owner<{ id: string }>(
    `insert into public.booking_versions (deal_id, legal_entity_id, branch_id, version_no, created_by, status)
     select d.id, d.legal_entity_id, d.branch_id,
            coalesce((select max(x.version_no) from public.booking_versions x where x.deal_id = d.id), 0) + 1,
            d.owner_user_id, 'draft'
     from public.deals d where d.id = $1
     returning id`,
    [deal],
  );
  await owner(
    `insert into public.booking_version_contacts (booking_version_id, legal_entity_id, deal_id, contact_name, mobile, booking_for, updated_by)
     select v.id, v.legal_entity_id, v.deal_id, 'Synthetic Contact', $2, 'individual', v.created_by
     from public.booking_versions v where v.id = $1`,
    [v!.id, mobile],
  );
  if (status === 'discarded') {
    await owner(
      `update public.booking_versions set status = 'discarded', discarded_at = now(), discarded_by = created_by where id = $1`,
      [v!.id],
    );
  }
}

/** The Deal's WhatsApp number (customer message preferences). */
const whatsapp = (deal: string, mobile: string) =>
  owner(
    `insert into public.deal_message_prefs (deal_id, legal_entity_id, branch_id, whatsapp_mobile)
     select d.id, d.legal_entity_id, d.branch_id, $2 from public.deals d where d.id = $1`,
    [deal, mobile],
  );

let quoteNo = 880_000;
/** A quotation on a Lead or a Deal whose first version holds this contact mobile; optionally discarded or linked to a Deal. */
async function quotation(subject: { lead: string } | { deal: string }, mobile: string, opts: { discarded?: boolean; linkedDeal?: string } = {}) {
  quoteNo += 1;
  const [q] = 'lead' in subject
    ? await owner<{ id: string; entity: string; by: string }>(
      `insert into public.quotations (legal_entity_id, branch_id, quote_no, reference, lead_id, title, owner_user_id, request_id, created_by)
       select l.legal_entity_id, l.branch_id, $2::integer, 'TQ-' || $2::integer, l.id, 'Synthetic phone search quote', l.owner_user_id,
              gen_random_uuid(), l.owner_user_id
       from public.crm_leads l where l.id = $1
       returning id, legal_entity_id as entity, created_by as by`,
      [subject.lead, quoteNo],
    )
    : await owner<{ id: string; entity: string; by: string }>(
      `insert into public.quotations (legal_entity_id, branch_id, quote_no, reference, deal_id, title, owner_user_id, request_id, created_by)
       select d.legal_entity_id, d.branch_id, $2::integer, 'TQ-' || $2::integer, d.id, 'Synthetic phone search quote', d.owner_user_id,
              gen_random_uuid(), d.owner_user_id
       from public.deals d where d.id = $1
       returning id, legal_entity_id as entity, created_by as by`,
      [subject.deal, quoteNo],
    );
  const [v] = await owner<{ id: string }>(
    `insert into public.quotation_versions (quotation_id, legal_entity_id, version_no, created_by, updated_by)
     values ($1, $2, 1, $3, $3) returning id`,
    [q!.id, q!.entity, q!.by],
  );
  await owner(
    `insert into public.quotation_version_contacts (quotation_version_id, legal_entity_id, contact_name, mobile, updated_by)
     values ($1, $2, 'Synthetic Quote Contact', $3, $4)`,
    [v!.id, q!.entity, mobile, q!.by],
  );
  if (opts.discarded) {
    await owner(`update public.quotation_versions set status = 'discarded', discarded_at = now(), discarded_by = $2 where id = $1`, [v!.id, q!.by]);
  }
  if (opts.linkedDeal) {
    await owner('update public.quotations set linked_deal_id = $2, linked_by = $3, linked_at = now() where id = $1', [q!.id, opts.linkedDeal, q!.by]);
  }
}

const assign = (deal: string, user: string, kind: 'sales' | 'purchase' | 'flight' | 'visa') =>
  owner(
    `insert into public.deal_assignments (deal_id, legal_entity_id, user_id, assignment_kind, assigned_by)
     select id, legal_entity_id, $2, $3, $4 from public.deals where id = $1`,
    [deal, user, kind, U.adminJodhpur],
  );

/**
 * Delhi / Ahmedabad scenario. The number M is on:
 *   D1 an old (discarded) booking version (the draft holds OTHER), D2 the WhatsApp number (booking contact OTHER),
 *   D3 Ahmedabad booking contact, D4 a removed Deal, D5 booking contact (Purchase, Flight and Visa assigned),
 *   D6 a Deal quotation, D7 the Deal linked to Lead L3's quotation;
 *   L1, L2 (colleague), L3 (linked to D7), L4 (Ahmedabad) Lead quotations.
 * Not found: D8 discarded Deal quotation, L5 discarded Lead quotation, D9 traveller phone only.
 */
async function scenario() {
  await activateAcc2People(db, ['flightJodhpur']);
  const deals = await addDeals([
    { n: 720001, owner: U.salesDelhiA },
    { n: 720002, owner: U.salesDelhiB },
    { n: 720003, owner: U.salesAhmedabad, branch: 'AMD' },
    { n: 720004, owner: U.salesDelhiA, removed: true },
    { n: 720005, owner: U.salesDelhiA },
    { n: 720006, owner: U.salesDelhiB },
    { n: 720007, owner: U.salesDelhiA },
    { n: 720008, owner: U.salesDelhiA },
    { n: 720009, owner: U.salesDelhiA },
  ]);
  const leads = await addLeads([
    { n: 730001, owner: U.salesDelhiA },
    { n: 730002, owner: U.salesDelhiB },
    { n: 730003, owner: U.salesDelhiA },
    { n: 730004, owner: U.salesAhmedabad, branch: 'AMD' },
    { n: 730005, owner: U.salesDelhiA },
  ]);
  const d = (n: number) => deals.get(720000 + n)!;
  const l = (n: number) => leads.get(730000 + n)!;
  await bookingContact(d(1), M, 'discarded');
  await bookingContact(d(1), OTHER);
  await bookingContact(d(2), OTHER);
  await whatsapp(d(2), M);
  await bookingContact(d(3), M);
  await bookingContact(d(4), M);
  await bookingContact(d(5), M);
  await assign(d(5), U.purchaseJodhpur, 'purchase');
  await assign(d(5), U2.flightJodhpur, 'flight');
  await assign(d(5), U.visaJodhpur, 'visa');
  await quotation({ deal: d(6) }, M);
  await quotation({ lead: l(1) }, M);
  await quotation({ lead: l(2) }, M);
  await quotation({ lead: l(3) }, M, { linkedDeal: d(7) });
  await quotation({ lead: l(4) }, M);
  await quotation({ deal: d(8) }, M, { discarded: true });
  await quotation({ lead: l(5) }, M, { discarded: true });
  // D9: the number only as a traveller's phone (not searched).
  await owner(
    `insert into public.deal_travellers (deal_id, legal_entity_id, seq, full_name, traveller_type)
     select id, legal_entity_id, 1, 'Synthetic Traveller', 'adult' from public.deals where id = $1`,
    [d(9)],
  );
  await owner(
    `insert into public.traveller_identities (traveller_id, deal_id, legal_entity_id, nationality, updated_by, phone)
     select t.id, t.deal_id, t.legal_entity_id, 'Indian', $2, $3 from public.deal_travellers t where t.deal_id = $1`,
    [d(9), U.salesDelhiA, M],
  );
  return {
    d,
    l,
    /** Every Deal and Lead whose searched sources hold M (D4 is removed: never readable). */
    dealCarriers: [d(1), d(2), d(3), d(4), d(5), d(6), d(7)],
    leadCarriers: [l(1), l(2), l(3), l(4)],
  };
}

/** The role's own list rows among `ids`, in list order (the same tables under row-level security). */
async function listed(actor: Actor, kind: 'deal' | 'lead', ids: string[]): Promise<string[]> {
  const sql = kind === 'deal'
    ? 'select id from public.deals where id = any ($1::uuid[]) order by source_deal_id desc nulls last, id'
    : 'select id from public.crm_leads where id = any ($1::uuid[]) order by source_lead_id desc, id';
  return (await run<{ id: string }>(actor, sql, [ids])).map((r) => r.id);
}

/** The error a statement raises (inside a savepoint), or a test failure when it succeeds. */
async function errorOf(actor: Actor, sql: string, params: unknown[]): Promise<{ code?: string; message?: string; hint?: string; detail?: string }> {
  await db.exec('savepoint ps_error');
  try {
    await run(actor, sql, params);
  } catch (e) {
    await db.exec('rollback to savepoint ps_error');
    return e as { code?: string; message?: string; hint?: string; detail?: string };
  }
  throw new Error('expected a database error, but the statement succeeded');
}

const ROLES: Array<[string, Actor, boolean]> = [
  // label, actor, leadLookup expected for kind 'all'
  ['Sales own', OWNER, true],
  ['other Sales same branch', SALES_B, true],
  ['Sales other branch', SALES_AMD, true],
  ['Manager', MANAGER, true],
  ['Accounts', ACCOUNTS, false],
  ['Purchase', PURCHASE, false],
  ['Flight', FLIGHT_ONLY, false],
  ['Visa', VISA, false],
  ['Super Admin', SUPER, true],
  ['no active role', NO_ROLE, false],
];

// ===========================================================================
// T-DB-1: the number rule
// ===========================================================================

describe('authz.search_mobile (contract 3.1)', () => {
  it('the shared input table', async () => {
    await asOwner(db, async () => {
      const mobile = async (input: string | null) => (await owner<{ r: string | null }>(MOBILE_SQL, [input]))[0]!.r;
      for (const input of ['+91 98765 43210', '09876543210', '98765-43210', '(98765) 43210', '919876543210', '9876543210',
        '+919876543210', '98765.43210', ' 9876543210 ']) {
        expect(await mobile(input), input).toBe('9876543210');
      }
      for (const input of [
        '987654321', // 9 digits
        '98765432101', // 11 digits not starting 0
        '929876543210', // 12 digits not starting 91
        '5876543210', // starts with 5
        '0091 98765 43210', // 0091 is not supported
        '98765abc10', 'abcdefghij', '9876%43210', '98765_3210', '%', '_', '', ' ', '9876543210123456789012',
      ]) {
        expect(await mobile(input), input).toBeNull();
      }
      expect(await mobile(null)).toBeNull();
    });
  });

  it('is immutable, not definer, with an empty search path', async () => {
    const [fn] = await db.query<{ provolatile: string; proconfig: string[]; prosecdef: boolean }>(
      `select p.provolatile, p.proconfig, p.prosecdef from pg_proc p where p.oid = 'authz.search_mobile(text)'::regprocedure`);
    expect(fn).toMatchObject({ provolatile: 'i', prosecdef: false });
    expect(fn!.proconfig).toEqual(['search_path=""']);
  });
});

// ===========================================================================
// T-DB-2: switch Off
// ===========================================================================

describe('switch Off', () => {
  it('replies switched_off, counts nothing and writes nothing; refusals still come first', async () => {
    await asOwner(db, async () => {
      await scenario();
      await fresh(false);
      const audit = async () => Number((await owner<{ n: number }>('select count(*)::int as n from public.audit_events'))[0]!.n);
      const before = await audit();
      for (const [, actor] of ROLES) {
        for (const kind of ['deal', 'lead', 'all'] as const) expect(await search(actor, M, kind)).toEqual({ status: 'switched_off' });
      }
      expect(await owner('select * from public.phone_search_log')).toEqual([]);
      expect(await audit()).toBe(before);
      // The number rule and the inputs are checked before the switch.
      await refusedWithHint(MANAGER, SEARCH_SQL, ['98765', 'all', 20], /^phone$/);
      await refusedWithHint(MANAGER, SEARCH_SQL, [M, 'deals', 20], /^kind$/);
      expect(await one<boolean>(MANAGER, ENABLED_SQL)).toBe(false);
    });
  });
});

// ===========================================================================
// T-DB-3 to T-DB-7: who gets what
// ===========================================================================

describe('scope: every hit is in the person list, every list row with the number is found', () => {
  it.each(ROLES)('%s', async (_label, actor, leadLookup) => {
    await asOwner(db, async () => {
      const s = await scenario();
      await fresh();
      const expectedDeals = await listed(actor, 'deal', s.dealCarriers);
      const expectedLeads = await listed(actor, 'lead', s.leadCarriers);
      const all = await ok(actor);
      expect(all.deals.map((x) => x.id)).toEqual(expectedDeals);
      expect(all.leads.map((x) => x.id)).toEqual(expectedLeads);
      expect(all).toMatchObject({ dealsMore: false, leadsMore: false, leadLookup });
      expect(all.deals).not.toContainEqual(expect.objectContaining({ id: s.d(4) }));
      // References are the list references.
      const refs = await run<{ id: string; reference: string }>(actor,
        'select id, reference from public.deals where id = any ($1::uuid[]) union all select id, reference from public.crm_leads where id = any ($1::uuid[])',
        [[...expectedDeals, ...expectedLeads]]);
      expect(new Map([...all.deals, ...all.leads].map((x) => [x.id, x.reference]))).toEqual(new Map(refs.map((r) => [r.id, r.reference])));
      // One kind at a time: the other list is empty and no Bitrix look-up for Deals only.
      const deals = await ok(actor, M, 'deal');
      expect(deals).toMatchObject({ leads: [], leadsMore: false, leadLookup: false });
      expect(deals.deals.map((x) => x.id)).toEqual(expectedDeals);
      const leads = await ok(actor, M, 'lead');
      expect(leads).toMatchObject({ deals: [], dealsMore: false, leadLookup });
      expect(leads.leads.map((x) => x.id)).toEqual(expectedLeads);
      // Formatted forms of the same number give the same answer.
      expect((await ok(actor, '+91 90000-00001')).deals).toEqual(all.deals);
    });
  });

  it('the scopes really differ', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await fresh();
      const ids = (r: Ok) => ({ deals: r.deals.map((x) => x.id), leads: r.leads.map((x) => x.id) });
      // Sales own: own Deals (D1 old version, D5, D7 linked) and own Leads (L1, L3).
      expect(ids(await ok(OWNER))).toEqual({ deals: [s.d(7), s.d(5), s.d(1)], leads: [s.l(3), s.l(1)] });
      expect(ids(await ok(SALES_B))).toEqual({ deals: [s.d(6), s.d(2)], leads: [s.l(2)] });
      // Manager Delhi: Delhi Deals through the branch grant, Delhi Leads; never Ahmedabad.
      const mgr = ids(await ok(MANAGER));
      expect(mgr.leads).toEqual([s.l(3), s.l(2), s.l(1)]);
      expect(mgr.deals).not.toContain(s.d(3));
      // Accounts (entity-wide Deal grant): every Deal with the number but the removed one; no Lead.
      expect(ids(await ok(ACCOUNTS))).toEqual({ deals: [s.d(7), s.d(6), s.d(5), s.d(3), s.d(2), s.d(1)], leads: [] });
    });
  });

  it('desks: Purchase, Flight and Visa find the Deal they can open although they read no contact row; no Lead; no Bitrix look-up', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await fresh();
      // A number held only on Deals outside the desks' lists (D6 has no booking version yet).
      await bookingContact(s.d(6), '9000000077');
      for (const actor of [PURCHASE, FLIGHT_ONLY, VISA]) {
        const contacts = await run<{ n: number }>(actor, 'select count(*)::int as n from public.booking_version_contacts where deal_id = $1', [s.d(5)]);
        expect(contacts[0]!.n).toBe(0);
        const r = await ok(actor);
        expect(r.deals.map((x) => x.id)).toEqual([s.d(5)]);
        expect(r).toMatchObject({ leads: [], leadLookup: false });
        expect((await ok(actor, M, 'lead'))).toMatchObject({ leads: [], leadLookup: false });
        // A number on Deals outside their list finds nothing.
        expect((await ok(actor, '9000000077')).deals).toEqual([]);
      }
    });
  });

  it('a person holding Purchase together with Sales gets exactly what can_read_deal / can_read_lead give (recorded, not changed)', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await fresh();
      await owner(
        `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
         select $1, b.legal_entity_id, b.id, 'purchase', 'active'
         from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
         where e.code = 'HOLIDAY_CHACHA' and b.code = 'JDH'`,
        [U.salesDelhiB],
      );
      const r = await ok(SALES_B);
      expect(r.deals.map((x) => x.id)).toEqual(await listed(SALES_B, 'deal', s.dealCarriers));
      expect(r.deals.map((x) => x.id)).toEqual([s.d(6), s.d(2)]);
      // Purchase held anywhere blocks every Lead, and so the Bitrix look-up.
      expect(await listed(SALES_B, 'lead', s.leadCarriers)).toEqual([]);
      expect(r).toMatchObject({ leads: [], leadLookup: false });
    });
  });

  it('sources: old booking version, WhatsApp number, quotation on a Lead / a Deal / a Lead with a linked Deal; not discarded quotations, travellers or the register', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await fresh();
      // The register (bill-to party) holds the number too: never searched here.
      await one(OWNER, 'select public.customer_party_create($1, $2::jsonb, $3) as r', [DEAL, JSON.stringify({
        partyType: 'personal', name: 'Synthetic Phone Party', phone: M, email: 'phone.party@example.test', addressLine1: '1 Synthetic Lane', addressLine2: null,
        city: 'Jodhpur', stateCode: '08', postalCode: '342001' }), rid()]);
      // Deals through Accounts (an entity-wide Deal grant opens every scenario Deal; the Super Admin here
      // opens none of these Delhi and Ahmedabad Deals), Leads through the Super Admin (integration.manage).
      const deals = (await ok(ACCOUNTS)).deals.map((x) => x.id);
      const leads = (await ok(SUPER)).leads.map((x) => x.id);
      for (const n of [1, 2, 3, 5, 6, 7]) expect(deals, `D${n}`).toContain(s.d(n));
      for (const n of [4, 8, 9]) expect(deals, `D${n}`).not.toContain(s.d(n));
      expect(deals).not.toContain(DEAL);
      expect(leads).toEqual([s.l(4), s.l(3), s.l(2), s.l(1)]);
      // The current booking contact of D1 and D2 is OTHER: that number finds them too.
      expect((await ok(ACCOUNTS, OTHER)).deals.map((x) => x.id)).toEqual([s.d(2), s.d(1)]);
    });
  });

  it('the function body reads only the three contact sources and the open rules', async () => {
    const [fn] = await db.query<{ src: string }>(`select p.prosrc as src from pg_proc p where p.oid = 'public.crm_search_phone(text, text, integer)'::regprocedure`);
    const src = fn!.src;
    for (const table of ['booking_version_contacts', 'deal_message_prefs', 'quotation_version_contacts']) expect(src).toContain(`public.${table}`);
    for (const never of ['payer_mobile', 'customer_receipts', 'traveller_identities', 'deal_travellers', 'customer_billing_profiles',
      'customer_parties', 'audit_events', 'phone_digits']) {
      expect(src, never).not.toContain(never);
    }
    expect(src).toMatch(/authz\.can_read_deal\(d\.id\)/);
    expect(src).toMatch(/authz\.can_read_lead\(l\.id\)/);
  });

  it('removed Deals never match, for anyone', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await fresh();
      for (const [, actor] of ROLES) expect((await ok(actor, M, 'deal')).deals.map((x) => x.id)).not.toContain(s.d(4));
    });
  });

  it('anonymous is refused; a session without the second factor is refused', async () => {
    await asOwner(db, async () => {
      await scenario();
      await fresh();
      await refused(ANON, SEARCH_SQL, [M, 'all', 20], '42501');
      await refused(ANON, ENABLED_SQL, [], '42501');
      await refused({ userId: U.managerDelhi, aal: 'aal1' }, SEARCH_SQL, [M, 'all', 20], '42501', 'not_authorized');
      await refused({ userId: U.managerDelhi, aal: 'aal1' }, ENABLED_SQL, [], '42501', 'not_authorized');
      expect(await owner('select * from public.phone_search_log')).toEqual([]);
    });
  });
});

// ===========================================================================
// T-DB-8: exactness
// ===========================================================================

describe('exact numbers only', () => {
  it('parts, wildcards and letters are refused with hint phone; another full number finds nothing', async () => {
    await asOwner(db, async () => {
      await scenario();
      await fresh();
      for (const input of ['900000000', '0001', '00001', '9000', '90000%', '9000_00001', '90000000O1', '9000000001x', '%', '_',
        '%%%%%%%%%%', '__________', '9000000001%', null, '']) {
        await refusedWithHint(MANAGER, SEARCH_SQL, [input, 'all', 20], /^phone$/);
      }
      expect(await ok(MANAGER, UNUSED)).toMatchObject({ deals: [], leads: [], dealsMore: false, leadsMore: false });
      for (const kind of [null, 'deals', 'Lead', 'quotation', '']) await refusedWithHint(MANAGER, SEARCH_SQL, [M, kind, 20], /^kind$/);
      for (const limit of [null, 0, -1, 21, 1000]) await refusedWithHint(MANAGER, SEARCH_SQL, [M, 'all', limit], /^limit$/);
      // Default kind and limit.
      const dflt = await one<Ok>(MANAGER, 'select public.crm_search_phone($1) as r', [M]);
      expect(dflt.status).toBe('ok');
      // Only accepted searches were counted.
      expect(Number((await owner<{ n: number }>('select count(*)::int as n from public.phone_search_log'))[0]!.n)).toBe(2);
    });
  });

  it('p_limit caps each list and reports more', async () => {
    await asOwner(db, async () => {
      await fresh();
      const deals = await addDeals(Array.from({ length: 5 }, (_, i) => ({ n: 740001 + i, owner: U.salesDelhiA })));
      for (const id of deals.values()) await bookingContact(id, '9000000050');
      const two = await ok(OWNER, '9000000050', 'deal', 2);
      expect(two.deals.map((x) => x.reference)).toEqual(['BX-740005', 'BX-740004']);
      expect(two.dealsMore).toBe(true);
      const all = await ok(OWNER, '9000000050', 'deal', 5);
      expect(all.deals).toHaveLength(5);
      expect(all.dealsMore).toBe(false);
      // crm_hits counts what was returned.
      expect(await owner('select kind, crm_hits from public.phone_search_log order by id')).toEqual([
        { kind: 'deal', crm_hits: 2 }, { kind: 'deal', crm_hits: 5 }]);
    });
  });
});

// ===========================================================================
// T-DB-9: the hourly limit
// ===========================================================================

describe('30 searches per person per hour', () => {
  it('30 accepted, the 31st refused without a row; remaining counts down; another person is not affected', async () => {
    await asOwner(db, async () => {
      await scenario();
      await fresh();
      for (let i = 0; i < 30; i++) {
        const r = await ok(MANAGER, i % 2 === 0 ? M : UNUSED);
        expect(r.remaining).toBe(29 - i);
      }
      const limited = await search(MANAGER, M);
      expect(limited).toEqual({ status: 'rate_limited', retryAfterSeconds: 3600 });
      expect(await search(MANAGER, UNUSED, 'deal')).toMatchObject({ status: 'rate_limited' });
      const count = async (user: string) =>
        Number((await owner<{ n: number }>('select count(*)::int as n from public.phone_search_log where user_id = $1', [user]))[0]!.n);
      expect(await count(U.managerDelhi)).toBe(30);
      // Refusals of bad input are not counted and still refused.
      await refusedWithHint(MANAGER, SEARCH_SQL, ['98765', 'all', 20], /^phone$/);
      expect(await ok(OWNER)).toMatchObject({ remaining: 29 });
    });
  });

  it('rows older than an hour do not count; retryAfterSeconds is the wait until the oldest row leaves the hour', async () => {
    await asOwner(db, async () => {
      await fresh();
      await owner(
        `insert into public.phone_search_log (user_id, kind, crm_hits, searched_at)
         select $1, 'all', 0, now() - interval '61 minutes' - make_interval(secs => g) from generate_series(1, 40) g`,
        [U.salesDelhiB],
      );
      expect(await ok(SALES_B, UNUSED)).toMatchObject({ remaining: 29 });
      await owner(
        `insert into public.phone_search_log (user_id, kind, crm_hits, searched_at)
         select $1, 'deal', 0, now() - interval '50 minutes' + make_interval(secs => g) from generate_series(0, 29) g`,
        [U.salesAhmedabad],
      );
      expect(await search(SALES_AMD, UNUSED)).toEqual({ status: 'rate_limited', retryAfterSeconds: 600 });
      await owner(
        `insert into public.phone_search_log (user_id, kind, crm_hits, searched_at)
         select $1, 'lead', 0, now() - interval '59 minutes 59.5 seconds' from generate_series(1, 30)`,
        [U.salesDelhiA],
      );
      expect(await search(OWNER, UNUSED)).toEqual({ status: 'rate_limited', retryAfterSeconds: 1 });
    });
  });
});

// ===========================================================================
// T-DB-10, T-DB-11: what is written, what errors say
// ===========================================================================

describe('privacy', () => {
  it('one count row per accepted search: user, kind, hits, time; never the number or a part of it; no audit row', async () => {
    await asOwner(db, async () => {
      await scenario();
      await fresh();
      const audit = async () => Number((await owner<{ n: number }>('select count(*)::int as n from public.audit_events'))[0]!.n);
      const before = await audit();
      const r = await ok(OWNER);
      await ok(OWNER, UNUSED, 'lead');
      expect(await audit()).toBe(before);
      const rows = await owner<Record<string, unknown>>('select * from public.phone_search_log order by id');
      expect(rows).toHaveLength(2);
      expect(Object.keys(rows[0]!).sort()).toEqual(['crm_hits', 'id', 'kind', 'searched_at', 'user_id']);
      expect(rows[0]).toMatchObject({ user_id: U.salesDelhiA, kind: 'all', crm_hits: r.deals.length + r.leads.length });
      expect(rows[1]).toMatchObject({ user_id: U.salesDelhiA, kind: 'lead', crm_hits: 0 });
      // (user_id is a fixture id full of zeros and id a sequence number, so the short check leaves them out.)
      const text = JSON.stringify(rows);
      const values = JSON.stringify(rows.map((r) => ({ kind: r.kind, crm_hits: r.crm_hits, searched_at: r.searched_at })));
      for (const n of [M, UNUSED]) {
        expect(text).not.toContain(n);
        expect(values).not.toContain(n.slice(-6));
      }
      // Columns and comments name no number either; the table comment says it never holds one.
      const [meta] = await owner<{ comments: string }>(
        `select coalesce(obj_description('public.phone_search_log'::regclass, 'pg_class'), '') || ' ' ||
                coalesce((select string_agg(coalesce(col_description('public.phone_search_log'::regclass, a.attnum), ''), ' ')
                          from pg_attribute a where a.attrelid = 'public.phone_search_log'::regclass and a.attnum > 0), '') as comments`);
      expect(meta!.comments).toContain('Never holds a phone number, any part of one, or any value derived from one.');
      expect(meta!.comments).not.toMatch(/[0-9]{4}/);
    });
  });

  it('no error message, hint or detail carries the input', async () => {
    await asOwner(db, async () => {
      await scenario();
      await fresh();
      const cases: Array<[Actor, unknown[]]> = [
        [MANAGER, ['987654321', 'all', 20]],
        [MANAGER, ['98765 4321', 'all', 20]],
        [MANAGER, ['5876543210', 'all', 20]],
        [MANAGER, ['9000000001%', 'all', 20]],
        [MANAGER, [`9000000001' or '1'='1`, 'all', 20]],
        [MANAGER, [M, 'Deals-9000000001', 20]],
        [MANAGER, [M, 'all', 99]],
        [ANON, [M, 'all', 20]],
        [{ userId: U.managerDelhi, aal: 'aal1' }, [M, 'all', 20]],
      ];
      for (const [actor, params] of cases) {
        const e = await errorOf(actor, SEARCH_SQL, params);
        const said = `${e.message ?? ''} ${e.hint ?? ''} ${e.detail ?? ''}`;
        for (const p of params) {
          if (typeof p !== 'string' || !/[0-9]/.test(p)) continue;
          const digits = p.replace(/[^0-9]/g, '');
          if (digits.length >= 4) expect(said, String(p)).not.toContain(digits.slice(0, 4));
          expect(said).not.toContain(p);
        }
      }
    });
  });

  it('the bodies raise no notice and only the frozen refusals; no dynamic SQL; no pattern match on a number', async () => {
    const rows = await db.query<{ name: string; src: string }>(
      `select p.proname as name, p.prosrc as src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where (n.nspname, p.proname) in (('public', 'crm_search_phone'), ('public', 'phone_search_enabled'), ('authz', 'search_mobile'),
         ('authz', 'phone_search_enabled'), ('authz', 'phone_search_lead_reader'), ('authz', 'prune_phone_search_log'))`);
    expect(rows).toHaveLength(6);
    for (const { name, src } of rows) {
      expect(src, name).not.toMatch(/raise\s+(notice|log|info|debug|warning)/i);
      expect(src, name).not.toMatch(/\bexecute\b/i);
      for (const line of src.split('\n').filter((l) => /raise/i.test(l))) {
        expect(line, name).toMatch(/raise exception '(not_authorized' using errcode = '42501'|invalid_input' using errcode = '22023', hint = '(kind|limit|phone)');/);
      }
    }
    const body = rows.find((r) => r.name === 'crm_search_phone')!.src;
    expect(body).not.toMatch(/\blike\b|\bsimilar\b|~/i);
    expect(body.match(/= v_m\b/g)).toHaveLength(4);
  });
});

// ===========================================================================
// T-DB-12: privileges
// ===========================================================================

describe('privileges', () => {
  it('authenticated may run only the two reads; no API role reads the log table or runs the helpers', async () => {
    const fns = [
      'authz.search_mobile(text)', 'authz.phone_search_enabled()', 'authz.phone_search_lead_reader()', 'authz.prune_phone_search_log(integer)',
      'public.phone_search_enabled()', 'public.crm_search_phone(text, text, integer)',
    ];
    const rows = await db.query<{ fn: string; role: string; ok: boolean }>(
      `select f as fn, r as role, has_function_privilege(r, f, 'execute') as ok
       from unnest($1::text[]) f, unnest(array['anon', 'authenticated', 'service_role']) r`,
      [fns],
    );
    expect(rows.filter((r) => r.ok).map((r) => `${r.fn} ${r.role}`).sort()).toEqual([
      'public.crm_search_phone(text, text, integer) authenticated', 'public.phone_search_enabled() authenticated']);
    const pub = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_proc p, aclexplode(p.proacl) a where p.oid = any ($1::regprocedure[]) and a.grantee = 0`, [fns]);
    expect(pub[0]!.n).toBe(0);
    const table = await db.query<{ role: string; priv: string; ok: boolean }>(
      `select r as role, p as priv, has_table_privilege(r, 'public.phone_search_log', p) as ok
       from unnest(array['anon', 'authenticated', 'service_role']) r, unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p`);
    expect(table.filter((r) => r.ok)).toEqual([]);
    const [rls] = await db.query<{ on: boolean; policies: string[] }>(
      `select c.relrowsecurity as on, (select array_agg(p.polname::text order by p.polname) from pg_policy p where p.polrelid = c.oid) as policies
       from pg_class c where c.oid = 'public.phone_search_log'::regclass`);
    expect(rls).toEqual({ on: true, policies: ['require_valid_session'] });
    await asOwner(db, async () => {
      await refused(OWNER, 'select * from public.phone_search_log', [], '42501');
      await refused(OWNER, 'select authz.search_mobile($1)', [M], '42501');
      await refused(OWNER, 'select authz.prune_phone_search_log()', [], '42501');
    });
  });
});

// ===========================================================================
// T-DB-13: prune
// ===========================================================================

describe('prune of the count log', () => {
  const aged = (n: number, days: number, user: string = U.salesDelhiA) =>
    owner(
      `insert into public.phone_search_log (user_id, kind, crm_hits, searched_at)
       select $1, 'all', 1, now() - make_interval(days => $2) - make_interval(secs => g) from generate_series(1, $3) g`,
      [user, days, n],
    );
  const left = async () => Number((await owner<{ n: number }>('select count(*)::int as n from public.phone_search_log'))[0]!.n);

  it('removes rows older than 90 days, keeps newer ones; bounded rounds', async () => {
    await asOwner(db, async () => {
      await fresh();
      await aged(5, 91);
      await aged(3, 89);
      expect((await owner<{ r: number }>('select authz.prune_phone_search_log() as r'))[0]!.r).toBe(5);
      expect(await left()).toBe(3);
      // p_batch is clamped to 100..10,000; at most 10 rounds per call.
      await aged(250, 120);
      expect((await owner<{ r: number }>('select authz.prune_phone_search_log(1) as r'))[0]!.r).toBe(250);
      await aged(1200, 100);
      expect((await owner<{ r: number }>('select authz.prune_phone_search_log(100) as r'))[0]!.r).toBe(1000);
      expect((await owner<{ r: number }>('select authz.prune_phone_search_log(100) as r'))[0]!.r).toBe(200);
      expect(await left()).toBe(3);
    });
  });

  it('prune_machine_logs prunes it too and reports phoneSearches; with no schedule row it still prunes the log', async () => {
    await asOwner(db, async () => {
      await fresh();
      await aged(4, 95);
      await aged(2, 10);
      const r = (await owner<{ r: Record<string, unknown> }>('select authz.prune_machine_logs() as r'))[0]!.r;
      expect(r).toMatchObject({ status: 'ok', phoneSearches: 4 });
      expect(Object.keys(r).sort()).toEqual(['cronRuns', 'cutoff', 'dispatches', 'more', 'phoneSearches', 'retentionDays', 'status', 'workerRuns']);
      expect(await left()).toBe(2);
      await aged(3, 200);
      await owner('delete from public.integration_sync_schedule');
      expect((await owner<{ r: unknown }>('select authz.prune_machine_logs() as r'))[0]!.r).toEqual({ status: 'no_policy' });
      expect(await left()).toBe(2);
    });
  });

  it('the new prune deletes only from the count log; prune_machine_logs still deletes from exactly its three logs', () => {
    const code = readFileSync(migrationFiles().find((f) => basename(f) === MIGRATION)!, 'utf8')
      .split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');
    const bodyOf = (head: string) => {
      const start = code.indexOf(head);
      expect(start, head).toBeGreaterThan(-1);
      return code.slice(start, code.indexOf('\n$$;', start) + 4);
    };
    const targets = (body: string) => [...body.matchAll(/\bdelete\s+from\s+([a-z_]+\.[a-z_]+)/gi)].map((m) => m[1]!.toLowerCase());
    const phone = bodyOf('create function authz.prune_phone_search_log(');
    const machine = bodyOf('create or replace function authz.prune_machine_logs(');
    expect(targets(phone)).toEqual(['public.phone_search_log']);
    expect(targets(machine)).toEqual(['public.integration_worker_runs', 'public.integration_sync_dispatches', 'cron.job_run_details']);
    expect(machine.match(/authz\.prune_phone_search_log\(v_batch\)/g)).toHaveLength(1);
    expect(code.replace(phone, '').replace(machine, '')).not.toMatch(/\bdelete\s+from\b|\btruncate\b/i);
  });
});

// ===========================================================================
// T-DB-14: the switch
// ===========================================================================

type Setting = { key: string; changed: boolean; before: boolean; after: boolean; updatedAt: string };
type SwitchStates = { workflow: { switches: Array<{ key: string; state: string }> } | null };

describe('the phone_search switch', () => {
  it('Super Admin switches it with a reason (audited); others are refused; the reads show it; older keys still work', async () => {
    await asOwner(db, async () => {
      await owner('delete from public.phone_search_log');
      expect(await one<boolean>(OWNER, ENABLED_SQL)).toBe(false);
      expect(await one<Record<string, unknown>>(OWNER, 'select public.workflow_settings_get() as r')).toMatchObject({ phoneSearch: false });
      for (const actor of [MANAGER, OWNER, ACCOUNTS, PURCHASE]) {
        await refused(actor, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['phone_search', true, REASON], '42501', 'not_authorized');
      }
      const on = await one<Setting>(SUPER, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['phone_search', true, REASON]);
      expect(on).toMatchObject({ key: 'phone_search', changed: true, before: false, after: true });
      const [audit] = await owner<{ details: Record<string, unknown>; reason: string | null; actor_user_id: string | null }>(
        `select details, reason, actor_user_id from public.audit_events
         where action = 'settings.workflow_changed' and (details -> 'changes') ? 'phone_search'`);
      expect(audit).toMatchObject({ reason: REASON, actor_user_id: U.adminJodhpur, details: { changes: { phone_search: { from: false, to: true } } } });
      expect(await one<boolean>(OWNER, ENABLED_SQL)).toBe(true);
      expect(await one<Record<string, unknown>>(OWNER, 'select public.workflow_settings_get() as r')).toMatchObject({ phoneSearch: true, dealsWorkFilters: false });
      const states = await one<SwitchStates>(SUPER, 'select public.settings_switch_states() as r');
      const keys = states.workflow!.switches.map((x) => x.key);
      // Seventh, after the earlier six; staff walkthrough (20261211000300) follows it.
      expect(keys.slice(0, 7)).toEqual(['service_items_enabled', 'intake_prompt_enabled', 'visa_passport_tasks_enabled', 'prefill_auto_fill',
        'referral_drafts', 'deals_work_filters', 'phone_search']);
      expect(states.workflow!.switches.find((x) => x.key === 'phone_search')).toMatchObject({ state: 'on' });
      // Switched on: a search is answered.
      expect((await search(OWNER, UNUSED)).status).toBe('ok');
      const off = await one<Setting>(SUPER, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['phone_search', false, REASON]);
      expect(off).toMatchObject({ changed: true, before: true, after: false });
      expect(await search(OWNER, UNUSED)).toEqual({ status: 'switched_off' });
      // Every older key still works through the same command.
      for (const key of ['service_items_enabled', 'intake_prompt_enabled', 'prefill_auto_fill', 'referral_drafts', 'deals_work_filters']) {
        expect(await one<Setting>(SUPER, 'select public.admin_set_workflow_setting($1, $2, $3) as r', [key, true, REASON]), key)
          .toMatchObject({ key, after: true });
        expect(await one<Setting>(SUPER, 'select public.admin_set_workflow_setting($1, $2, $3) as r', [key, false, REASON]), key)
          .toMatchObject({ key, after: false });
      }
    });
  });

  it('the settings audit trigger lists every earlier column and phone_search', async () => {
    const [trigger] = await db.query<{ def: string }>(`select pg_get_triggerdef(t.oid) as def from pg_trigger t
      where t.tgrelid = 'public.workflow_settings'::regclass and t.tgname = 'workflow_settings_audit'`);
    for (const col of ['intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled', 'prefill_auto_fill', 'referral_drafts',
      'referral_auto_close_resumed_at', 'deals_work_filters', 'phone_search']) {
      expect(trigger!.def).toContain(`'${col}'`);
    }
    await asOwner(db, async () => {
      await owner('update public.workflow_settings set phone_search = true where id');
      const [last] = await owner<{ details: Record<string, unknown> }>(
        `select details from public.audit_events where action = 'settings.workflow_changed' and (details -> 'changes') ? 'phone_search'`);
      expect(last!.details).toMatchObject({ via: 'direct_sql', changes: { phone_search: { from: false, to: true } } });
    });
  });
});

// ===========================================================================
// T-DB-16: volume, answer time and plans (S1 to S4)
// ===========================================================================

/** Budget on real Postgres (contract S1): 50 ms p95. PGlite is recorded only. */
const BUDGET_P95_MS = 50;

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

describe('volume and plans', () => {
  it('10,000 booking contacts, 10,000 quotation contacts, 5,000 WhatsApp numbers: index look-ups and answer time', { timeout: 900_000 }, async () => {
    await asOwner(db, async () => {
      await fresh();
      // PGlite runs a smaller set (time recorded only; its plans are not evidence).
      const n = db.mode === 'postgres' ? 10_000 : 2_000;
      await owner(
        `with spec as (
           select g as n, gen_random_uuid() as inbox_id from generate_series(1, $1::integer) g
         ), inbox as (
           insert into public.integration_inbox (id, portal_member_id, event_type, source_deal_id, source_ts, dedupe_key, status,
                                                 next_attempt_at, processed_at, origin, source_object)
           select inbox_id, 'SYNTHETIC_MEMBER_0001', 'ONCRMDEALADD', 9100000 + n, 1790000000 + n,
                  encode(sha256(convert_to('ps-volume-deal-' || n || '-' || gen_random_uuid(), 'UTF8')), 'hex'), 'processed', null, now(), 'event', 'deal'
           from spec returning id
         )
         insert into public.deals (legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic,
           source_system, source_portal, source_deal_id, source_stage_id, source_category_id, source_created_at,
           source_modified_at, last_synced_at, last_verified_at, intake_inbox_id, source_assigned_by_id)
         select b.legal_entity_id, b.id, 'BX-' || (9100000 + s.n), 'Synthetic phone volume deal ' || s.n,
                case when s.n % 2 = 0 then $2::uuid else $3::uuid end, false,
                'bitrix', $4, 9100000 + s.n, 'C7:NEW', 7, now() - interval '1 day', now(), now(), now(), s.inbox_id, 1
         from spec s
         join public.legal_entities e on e.code = 'HOLIDAY_CHACHA'
         join public.branches b on b.legal_entity_id = e.id and b.code = 'DEL'
         where exists (select 1 from inbox i where i.id = s.inbox_id)`,
        [n, U.salesDelhiA, U.salesDelhiB, PORTAL],
      );
      const vol = `d.source_portal = '${PORTAL}' and d.source_deal_id between 9100001 and ${9100000 + n}`;
      await owner(
        `insert into public.booking_versions (deal_id, legal_entity_id, branch_id, version_no, created_by)
         select d.id, d.legal_entity_id, d.branch_id, 1, d.owner_user_id from public.deals d where ${vol}`);
      await owner(
        `insert into public.booking_version_contacts (booking_version_id, legal_entity_id, deal_id, contact_name, mobile, booking_for, updated_by)
         select v.id, v.legal_entity_id, v.deal_id, 'Synthetic Contact', (7000000000 + d.source_deal_id - 9100000)::text, 'individual', v.created_by
         from public.booking_versions v join public.deals d on d.id = v.deal_id where ${vol}`);
      await owner(
        `insert into public.quotations (legal_entity_id, branch_id, quote_no, reference, deal_id, title, owner_user_id, request_id, created_by)
         select d.legal_entity_id, d.branch_id, (500000 + d.source_deal_id - 9100000)::integer, 'TQ-' || (500000 + d.source_deal_id - 9100000),
                d.id, 'Synthetic volume quote', d.owner_user_id, gen_random_uuid(), d.owner_user_id
         from public.deals d where ${vol}`);
      await owner(
        `insert into public.quotation_versions (quotation_id, legal_entity_id, version_no, created_by, updated_by)
         select q.id, q.legal_entity_id, 1, q.created_by, q.created_by
         from public.quotations q join public.deals d on d.id = q.deal_id where ${vol}`);
      await owner(
        `insert into public.quotation_version_contacts (quotation_version_id, legal_entity_id, contact_name, mobile, updated_by)
         select v.id, v.legal_entity_id, 'Synthetic Quote Contact', (8000000000 + d.source_deal_id - 9100000)::text, v.created_by
         from public.quotation_versions v join public.quotations q on q.id = v.quotation_id join public.deals d on d.id = q.deal_id
         where ${vol}`);
      await owner(
        `insert into public.deal_message_prefs (deal_id, legal_entity_id, branch_id, whatsapp_mobile)
         select d.id, d.legal_entity_id, d.branch_id, (6000000000 + d.source_deal_id - 9100000)::text
         from public.deals d where ${vol} and d.source_deal_id % 2 = 0`);
      // Count log volume for the rate-limit plan: every fixture person, old rows.
      await owner(
        `insert into public.phone_search_log (user_id, kind, crm_hits, searched_at)
         select p.user_id, 'all', 0, now() - interval '2 hours' - make_interval(mins => g)
         from public.staff_profiles p, generate_series(1, 1000) g`);
      await owner('analyze public.deals, public.booking_versions, public.booking_version_contacts, public.quotations, public.quotation_versions, ' +
        'public.quotation_version_contacts, public.deal_message_prefs, public.phone_search_log');

      // Correctness at volume: one number per source finds its Deal for its owner.
      const k = 1234;
      const bookingNo = String(7000000000 + k);
      const quoteMobile = String(8000000000 + k);
      const prefsNo = String(6000000000 + k);
      const expectRef = `BX-${9100000 + k}`;
      for (const no of [bookingNo, quoteMobile, prefsNo]) {
        expect((await ok(OWNER, no, 'deal')).deals.map((x) => x.reference), no).toEqual([expectRef]);
        expect((await ok(SALES_B, no, 'deal')).deals, no).toEqual([]);
      }

      // S1: answer time (Deals and Leads; Manager and Sales own), 4 accepted searches per sample set, log cleared in between.
      const report: string[] = [];
      let worst = 0;
      for (const [label, actor] of [['Manager', MANAGER], ['Sales own', OWNER]] as const) {
        for (const no of [bookingNo, quoteMobile, prefsNo, UNUSED]) {
          await owner('delete from public.phone_search_log where searched_at > now() - interval \'1 hour\'');
          await search(actor, no); // warm-up
          const samples: number[] = [];
          for (let i = 0; i < 20; i++) {
            if (i % 10 === 0) await owner('delete from public.phone_search_log where searched_at > now() - interval \'1 hour\'');
            const t0 = performance.now();
            const r = await search(actor, no);
            samples.push(performance.now() - t0);
            expect(r.status).toBe('ok');
          }
          const value = p95(samples);
          worst = Math.max(worst, value);
          report.push(`${db.mode} ${label} ${no === UNUSED ? 'no match' : 'match'}: p95 ${value.toFixed(1)} ms`);
        }
      }

      // S2 to S4: plans (real Postgres only is evidence). Synthetic numbers only.
      const plan = async (sql: string) =>
        (await owner<{ 'QUERY PLAN': string }>(`explain (analyze, buffers, costs off) ${sql}`)).map((r) => r['QUERY PLAN']).join('\n');
      const plans = {
        booking: await plan(`select c.deal_id from public.booking_version_contacts c where c.mobile = '${bookingNo}'`),
        quotation: await plan(
          `select coalesce(q.deal_id, q.linked_deal_id), q.lead_id from public.quotation_version_contacts c
           join public.quotation_versions v on v.id = c.quotation_version_id join public.quotations q on q.id = v.quotation_id
           where c.mobile = '${quoteMobile}' and v.status <> 'discarded'`),
        whatsapp: await plan(`select p.deal_id from public.deal_message_prefs p where p.whatsapp_mobile = '${prefsNo}'`),
        rateLimit: await plan(
          `select count(*), min(l.searched_at) from public.phone_search_log l
           where l.user_id = '${U.managerDelhi}' and l.searched_at > now() - interval '1 hour'`),
        openRule: await plan(
          `select d.id from public.deals d
           where d.id = any (array(select c.deal_id from public.booking_version_contacts c where c.mobile = '${bookingNo}'))
             and d.removed_at is null`),
      };
      console.info(`[phone-search volume] budget p95 ${BUDGET_P95_MS} ms (real Postgres); worst p95 ${worst.toFixed(1)} ms; rows per source ${n}\n` +
        `${report.join('\n')}\n${Object.entries(plans).map(([k2, v]) => `--- plan ${k2}\n${v}`).join('\n')}`);
      if (db.mode === 'postgres') {
        expect(worst).toBeLessThan(BUDGET_P95_MS);
        expect(plans.booking).toContain('booking_version_contacts_mobile_any_idx');
        expect(plans.booking).not.toMatch(/Seq Scan on booking_version_contacts/);
        expect(plans.quotation).toContain('quotation_version_contacts_mobile_idx');
        expect(plans.quotation).not.toMatch(/Seq Scan on quotation_version_contacts/);
        expect(plans.whatsapp).toContain('deal_message_prefs_whatsapp_idx');
        expect(plans.whatsapp).not.toMatch(/Seq Scan on deal_message_prefs/);
        // S3: an index look-up, never a scan. With few rows inside the hour the planner may prefer the time index
        // (phone_search_log_time_idx, then a filter on the person) over the person-and-time index; both are bounded.
        expect(plans.rateLimit).toMatch(/Index (Only )?Scan using phone_search_log_(user_time|time)_idx|Bitmap Index Scan on phone_search_log_(user_time|time)_idx/);
        expect(plans.rateLimit).not.toMatch(/Seq Scan on phone_search_log/);
        // The open rule runs on the candidate ids, looked up by primary key.
        expect(plans.openRule).toContain('deals_pkey');
        expect(plans.openRule).not.toMatch(/Seq Scan on deals/);
      }
    });
  });
});

// ===========================================================================
// T-DB-17: the migration file and the restated functions
// ===========================================================================

describe('migration file', () => {
  const files = migrationFiles().map((f) => basename(f));

  it('exists once, after the Deals filters migration, as one transaction with a lock timeout', () => {
    expect(files.filter((f) => f.startsWith('20261211000200'))).toEqual([MIGRATION]);
    const at = files.indexOf(MIGRATION);
    const filters = files.indexOf('20261211000100_deals_work_filters_switch.sql');
    expect(filters).toBeGreaterThan(-1);
    expect(filters).toBeLessThan(at);
    const code = readFileSync(migrationFiles()[at]!, 'utf8');
    const sql = code.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n').trim();
    expect(sql.startsWith("begin;\nset local lock_timeout = '15s';")).toBe(true);
    expect(sql.endsWith('commit;')).toBe(true);
    expect(sql.match(/^(begin|commit);$/gm)).toEqual(['begin;', 'commit;']);
    expect(sql).not.toMatch(/\bdrop\s+(table|column|function|index|schema|policy)\b/i);
  });
});

/**
 * The five restated functions are their earlier definitions plus the lines
 * marked "Phone search" (contract 4.1 rows 3, 12 and 13): put the change back
 * and the body is byte for byte the previous one; attributes, grants and owner
 * unchanged. PGlite only (one database built twice).
 */
const url = process.env.TEST_DATABASE_URL;
type Row = { sig: string; def: string; src: string; attrs: string };
const SNAPSHOT_SQL = `
  select n.nspname || '.' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')' as sig,
         pg_get_functiondef(p.oid) as def, p.prosrc as src,
         json_build_object('secdef', p.prosecdef, 'config', p.proconfig, 'volatile', p.provolatile::text, 'strict', p.proisstrict,
           'lang', p.prolang, 'rettype', p.prorettype::regtype::text, 'acl', p.proacl::text, 'owner', pg_get_userbyid(p.proowner),
           'comment', obj_description(p.oid, 'pg_proc'))::text as attrs
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%' and p.prokind in ('f', 'p')`;

const ADMIN = 'public.admin_set_workflow_setting(text, boolean, text)';
const GET = 'public.workflow_settings_get()';
const STATES = 'public.settings_switch_states()';
const PRUNE = 'authz.prune_machine_logs(integer, integer)';
const PARTY = 'public.customer_party_search(text, uuid, integer, integer)';
const NEW_FUNCTIONS = [
  'authz.phone_search_enabled()',
  'authz.phone_search_lead_reader()',
  'authz.prune_phone_search_log(integer)',
  'authz.search_mobile(text)',
  'public.crm_search_phone(text, text, integer)',
  'public.phone_search_enabled()',
];

/** [text after this migration, text before it]; each must occur exactly once. */
const SWAPS: Record<string, Array<[string, string]>> = {
  [ADMIN]: [
    [
      `                                    'deals_work_filters',  -- Deals work filters (20261211000100)\n                                    'phone_search')  -- Phone search (20261211000200)\n`,
      `                                    'deals_work_filters')  -- Deals work filters (20261211000100)\n`,
    ],
    [
      `      deals_work_filters = case when p_key = 'deals_work_filters' then p_value else s.deals_work_filters end,  -- Deals work filters\n      phone_search = case when p_key = 'phone_search' then p_value else s.phone_search end  -- Phone search\n`,
      `      deals_work_filters = case when p_key = 'deals_work_filters' then p_value else s.deals_work_filters end  -- Deals work filters\n`,
    ],
    [`                      when 'phone_search' then v_before.phone_search  -- Phone search\n`, ''],
    [`                      when 'phone_search' then v_after.phone_search  -- Phone search\n`, ''],
  ],
  [GET]: [[`    -- Phone search (20261211000200)\n    'phoneSearch', s.phone_search,\n`, '']],
  [STATES]: [
    [
      `                             'deals_work_filters' /* Deals work filters */,\n                             'phone_search' /* Phone search */] loop\n`,
      `                             'deals_work_filters' /* Deals work filters */] loop\n`,
    ],
  ],
  [PRUNE]: [
    [`  v_phone integer := 0;  -- Phone search (20261211000200)\n`, ''],
    [
      `\n  -- Phone search (20261211000200): the search count log keeps 90 days (its own rule, not the\n  -- schedule's retention), so it is pruned before the policy is read, even without a schedule row.\n  v_phone := authz.prune_phone_search_log(v_batch);\n`,
      '',
    ],
    [`    'more', v_more,\n    'phoneSearches', v_phone);  -- Phone search\n`, `    'more', v_more);\n`],
  ],
  [PARTY]: [
    [`  v_mobile text;  -- Phone search (20261211000200)\n  v_intl text;  -- Phone search\n`, `  v_digits text;\n`],
    [
      `  -- Phone search (20261211000200, owner answer O5): a full number only, never a part of one.\n  v_mobile := authz.search_mobile(v_q);\n  v_intl := regexp_replace(v_q, '[ ()-]', '', 'g');\n  v_intl := case when v_intl ~ '^\\+[1-9][0-9]{6,14}$' then v_intl end;\n`,
      `  v_digits := regexp_replace(v_q, '[^0-9]', '', 'g');\n  v_digits := case when char_length(v_digits) >= 4 then v_digits end;\n`,
    ],
    [
      `           or (v_mobile is not null and (p.phone = v_mobile or p.phone = '+91' || v_mobile))\n           or (v_intl is not null and p.phone = v_intl)\n`,
      `           or (v_digits is not null and p.phone_digits like '%' || v_digits || '%')\n`,
    ],
  ],
};

function undo(sig: string, text: string): string {
  let s = text;
  for (const [after, before] of SWAPS[sig]!) {
    expect(s.split(after).length - 1, `${sig}: ${after}`).toBe(1);
    s = s.replace(after, before);
  }
  return s;
}

describe.skipIf(!!url)('restated functions: definition diff (PGlite)', () => {
  let pg: PGlite;
  let before: Map<string, Row>;
  let after: Map<string, Row>;
  let triggerBefore: string;
  let triggerAfter: string;
  const root = join(import.meta.dirname, '..', '..');
  const snapshot = async () => new Map((await pg.query<Row>(SNAPSHOT_SQL)).rows.map((r) => [r.sig, r]));
  const trigger = async () =>
    (await pg.query<{ def: string }>(`select pg_get_triggerdef(t.oid) as def from pg_trigger t
      where t.tgrelid = 'public.workflow_settings'::regclass and t.tgname = 'workflow_settings_audit'`)).rows[0]!.def;

  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(readFileSync(join(root, 'tests', 'helpers', 'supabase-shim.sql'), 'utf8'));
    const users = Object.entries(U).map(([key, id]) => `('${id}', '${FIXTURE_EMAILS[key as keyof typeof U]}')`).join(',\n');
    await pg.exec(`insert into auth.users (id, email) values ${users};`);
    const all = migrationFiles();
    for (const f of all.filter((x) => basename(x) < MIGRATION)) await pg.exec(readFileSync(f, 'utf8'));
    before = await snapshot();
    triggerBefore = await trigger();
    await pg.exec(readFileSync(all.find((x) => basename(x) === MIGRATION)!, 'utf8'));
    after = await snapshot();
    triggerAfter = await trigger();
  }, 300_000);
  afterAll(async () => {
    await pg?.close();
  });

  it('adds exactly the six new functions and removes none', () => {
    expect([...after.keys()].filter((k) => !before.has(k)).sort()).toEqual([...NEW_FUNCTIONS].sort());
    expect([...before.keys()].filter((k) => !after.has(k))).toEqual([]);
  });

  it('changes only the five restated functions', () => {
    const changed = [...before.keys()].filter((k) => JSON.stringify(before.get(k)) !== JSON.stringify(after.get(k))).sort();
    expect(changed).toEqual([ADMIN, GET, STATES, PRUNE, PARTY].sort());
  });

  it.each([ADMIN, GET, STATES, PRUNE, PARTY])('%s: identical to its earlier definition once the marked lines are put back; attributes and grants unchanged', (sig) => {
    const b = before.get(sig)!;
    const a = after.get(sig)!;
    expect(a.src).not.toBe(b.src);
    expect(undo(sig, a.src)).toBe(b.src);
    expect(undo(sig, a.def)).toBe(b.def);
    expect(a.attrs).toBe(b.attrs);
  });

  it('the audit trigger gains phone_search only', () => {
    expect(triggerAfter.split(", 'phone_search')").length - 1).toBe(1);
    expect(triggerAfter.replace(", 'phone_search')", ')')).toBe(triggerBefore);
  });
});
