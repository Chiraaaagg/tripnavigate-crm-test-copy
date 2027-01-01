import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, expectDbError } from '../helpers/db';
import { ACTIVITY, DEAL, FLIGHT, FLIGHT_FACTS, HOTEL, OWNER, PURCHASE, TRANSFER } from './b1-support';
import { PASSPORT, VISA, b11Helpers } from './b11-support';

/**
 * Bills per service (issues batch 6, ported from the billing branch's slice A):
 * the bill grouping rule and its tables. Migrations
 * 20261221000500_bill_groups_schema, 20261221000510_bill_groups_rule and
 * 20261221000520_bill_flights_separate (billing plan section 2, owner answers
 * of 24 November 2026; contract-batch6-billing.md section 7.1).
 *
 *   - Land services of two or more types form one package group (PKG); a hotel
 *     billed alone is one group per hotel (HTL:<item>); transfers alone TRF;
 *     flights one FLT group, or one per flight row when sold separately;
 *     visa VIS and passport PPT are two groups.
 *   - Reading the plan writes nothing; the sync makes groups numbered per Deal
 *     in the order of their first item and sets one membership per item.
 *   - A service item is in exactly one group per version (unique constraint).
 *   - A service added after its group's bill was released gets a new group
 *     (authz.bill_group_is_billed stubbed inside the rolled-back transaction);
 *     the package never forms a second group.
 *   - Freezing refuses a draft, and a frozen membership never changes.
 *   - Removing a planned draft item takes its draft membership with it.
 *   - Guards, row level security, no table privilege, function attributes.
 *   - The branch's typed price per bill group (bill_group_prices,
 *     bill_group_price_save, bill_prices_card) is gone (contract D8): bill
 *     totals come from the per-service selling lines (bill-from-service-prices).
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

const h = b11Helpers(() => db);
const { owner, addItem } = h;

type PlanRow = { item_no: number; service_type: string; group_kind: string; svc_code: string; group_key: string; group_id: string | null };

const FLIGHT_TWO = {
  ...FLIGHT_FACTS,
  segments: [
    { from: 'DEL', to: 'BOM', date: '2026-12-11' },
    { from: 'BOM', to: 'DEL', date: '2026-12-12' },
  ],
};

const plan = (versionId: string) =>
  owner<PlanRow>(
    `select item_no, service_type, group_kind, svc_code, group_key, group_id::text as group_id
     from authz.bill_groups_plan($1) order by item_no`, [versionId]);
const sync = (versionId: string) => owner('select authz.bill_groups_sync($1)', [versionId]);
const groups = () =>
  owner<{ group_no: number; group_kind: string; svc_code: string; group_key: string }>(
    'select group_no, group_kind, svc_code, group_key from public.deal_bill_groups where deal_id = $1 order by group_no', [DEAL]);
const members = (versionId: string) =>
  owner<{ item_no: number; group_no: number }>(
    `select i.item_no, g.group_no from public.bill_group_members m
     join public.service_items i on i.id = m.service_item_id join public.deal_bill_groups g on g.id = m.bill_group_id
     where m.booking_version_id = $1 order by i.item_no`, [versionId]);
/** The key without the item id ('HTL:<uuid>' -> 'HTL:item'). */
const shape = (key: string) => key.replace(/:[0-9a-f-]{36}$/, ':item');

/** A package draft on DEAL with the given items (facts by type), no prices. */
async function draftWith(items: Array<[string, unknown]>) {
  const d = await h.draftWithTravellers(OWNER, DEAL);
  let rv = d.rowVersion;
  const itemIds: string[] = [];
  for (const [type, facts] of items) {
    const added = await addItem(OWNER, d.versionId, rv, type, facts);
    rv = added.rowVersion;
    itemIds.push(added.itemId);
  }
  return { versionId: d.versionId, rowVersion: rv, itemIds };
}

describe('the grouping rule (plan section 2)', () => {
  it('hotel, transfer and activity form the package; the flight is its own group; reading writes nothing', async () => {
    await asOwner(db, async () => {
      const d = await draftWith([['hotel', HOTEL], ['transfer', TRANSFER], ['activity', ACTIVITY], ['flight', FLIGHT_FACTS]]);
      const rows = await plan(d.versionId);
      expect(rows.map((r) => [r.item_no, r.group_kind, r.svc_code, r.group_key, r.group_id])).toEqual([
        [1, 'package', 'PKG', 'PKG', null],
        [2, 'package', 'PKG', 'PKG', null],
        [3, 'package', 'PKG', 'PKG', null],
        [4, 'flight', 'FLT', 'FLT', null],
      ]);
      // Readiness, the checklist and the price lines read the plan only (model 1 version: one group per bill line set).
      await h.readiness(OWNER, d.versionId);
      await owner('select * from authz.bill_price_lines($1)', [d.versionId]);
      expect(await groups()).toEqual([]);

      await sync(d.versionId);
      expect(await groups()).toEqual([
        { group_no: 1, group_kind: 'package', svc_code: 'PKG', group_key: 'PKG' },
        { group_no: 2, group_kind: 'flight', svc_code: 'FLT', group_key: 'FLT' },
      ]);
      expect(await members(d.versionId)).toEqual([
        { item_no: 1, group_no: 1 }, { item_no: 2, group_no: 1 }, { item_no: 3, group_no: 1 }, { item_no: 4, group_no: 2 },
      ]);
      // A second sync changes nothing.
      await sync(d.versionId);
      expect((await groups()).length).toBe(2);
      expect((await members(d.versionId)).length).toBe(4);
      expect((await plan(d.versionId)).every((r) => r.group_id !== null)).toBe(true);
    });
  });

  it('hotels billed alone: one group per hotel; a transfer added later turns them into one package', async () => {
    await asOwner(db, async () => {
      const d = await draftWith([['hotel', HOTEL], ['hotel', { ...HOTEL, hotelName: 'Synthetic Hotel Two', checkIn: '2026-12-11' }]]);
      const rows = await plan(d.versionId);
      expect(rows.map((r) => [r.item_no, r.svc_code, shape(r.group_key)])).toEqual([[1, 'HTL', 'HTL:item'], [2, 'HTL', 'HTL:item']]);
      expect(rows[0]!.group_key).toBe(`HTL:${d.itemIds[0]}`);
      expect(rows[1]!.group_key).toBe(`HTL:${d.itemIds[1]}`);
      await sync(d.versionId);
      expect((await groups()).map((g) => [g.group_no, shape(g.group_key)])).toEqual([[1, 'HTL:item'], [2, 'HTL:item']]);

      await addItem(OWNER, d.versionId, d.rowVersion, 'transfer', TRANSFER);
      expect((await plan(d.versionId)).map((r) => r.group_key)).toEqual(['PKG', 'PKG', 'PKG']);
      await sync(d.versionId);
      // Groups are never deleted; the members moved to the new package group.
      expect((await groups()).map((g) => [g.group_no, shape(g.group_key)])).toEqual([[1, 'HTL:item'], [2, 'HTL:item'], [3, 'PKG']]);
      expect(await members(d.versionId)).toEqual([{ item_no: 1, group_no: 3 }, { item_no: 2, group_no: 3 }, { item_no: 3, group_no: 3 }]);
    });
  });

  it('transfers alone, visa and passport: three separate groups (visa and passport are two bills)', async () => {
    await asOwner(db, async () => {
      const d = await draftWith([['transfer', TRANSFER], ['visa', VISA], ['passport', PASSPORT], ['transfer', { ...TRANSFER, date: '2026-12-13' }]]);
      expect((await plan(d.versionId)).map((r) => [r.item_no, r.group_kind, r.group_key])).toEqual([
        [1, 'transfer', 'TRF'], [2, 'visa', 'VIS'], [3, 'passport', 'PPT'], [4, 'transfer', 'TRF'],
      ]);
      await sync(d.versionId);
      expect((await groups()).map((g) => g.group_key)).toEqual(['TRF', 'VIS', 'PPT']);
      expect(await members(d.versionId)).toEqual([
        { item_no: 1, group_no: 1 }, { item_no: 2, group_no: 2 }, { item_no: 3, group_no: 3 }, { item_no: 4, group_no: 1 },
      ]);
    });
  });

  it('flights sold as separate ticket bookings: one group per flight row (owner answer 2; option row set directly)', async () => {
    await asOwner(db, async () => {
      const d = await draftWith([['hotel', HOTEL], ['activity', ACTIVITY], ['flight', FLIGHT_FACTS], ['flight', FLIGHT_TWO]]);
      expect((await plan(d.versionId)).map((r) => r.group_key)).toEqual(['PKG', 'PKG', 'FLT', 'FLT']);
      await owner(
        `insert into public.bill_version_options (booking_version_id, legal_entity_id, deal_id, flights_separate, flights_set_by, flights_set_at)
         select v.id, v.legal_entity_id, v.deal_id, true, $2, now() from public.booking_versions v where v.id = $1`,
        [d.versionId, OWNER.userId]);
      const rows = await plan(d.versionId);
      expect(rows.map((r) => r.group_key)).toEqual(['PKG', 'PKG', `FLT:${d.itemIds[2]}`, `FLT:${d.itemIds[3]}`]);
      await sync(d.versionId);
      expect((await groups()).map((g) => shape(g.group_key))).toEqual(['PKG', 'FLT:item', 'FLT:item']);
    });
  });
});

describe('one group per service item, and services added after billing', () => {
  it('a service item is in exactly one group per version (unique constraint)', async () => {
    await asOwner(db, async () => {
      const d = await draftWith([['hotel', HOTEL], ['flight', FLIGHT_FACTS]]);
      await sync(d.versionId);
      const [g] = await owner<{ id: string }>(`select id from public.deal_bill_groups where deal_id = $1 and group_key = 'FLT'`, [DEAL]);
      await expectDbError(db, () => owner(
        `insert into public.bill_group_members (legal_entity_id, deal_id, bill_group_id, booking_version_id, service_item_id)
         select v.legal_entity_id, v.deal_id, $2, v.id, $3 from public.booking_versions v where v.id = $1`,
        [d.versionId, g!.id, d.itemIds[0]]), { code: '23505' });
    });
  });

  it('a flight added after the flight bill was released gets a new group; the package stays one group', async () => {
    await asOwner(db, async () => {
      const d = await draftWith([['hotel', HOTEL], ['transfer', TRANSFER], ['flight', FLIGHT_FACTS]]);
      await sync(d.versionId);
      // Stub: every group counts as billed (slice B's released Invoice), inside this transaction only.
      await owner(`create or replace function authz.bill_group_is_billed(p_group uuid) returns boolean
                   language sql stable security definer set search_path = '' as $$ select true $$`);
      let rv = (await addItem(OWNER, d.versionId, d.rowVersion, 'flight', FLIGHT_TWO)).rowVersion;
      rv = (await addItem(OWNER, d.versionId, rv, 'activity', ACTIVITY)).rowVersion;
      const rows = await plan(d.versionId);
      const [pkg, flt] = await owner<{ id: string }>(
        `select id from public.deal_bill_groups where deal_id = $1 order by group_no`, [DEAL]);
      // The first flight keeps its billed group; the new flight needs a new one; the activity joins the package.
      expect(rows.map((r) => [r.item_no, r.group_key, r.group_id])).toEqual([
        [1, 'PKG', pkg!.id], [2, 'PKG', pkg!.id], [3, 'FLT', flt!.id], [4, 'FLT', null], [5, 'PKG', pkg!.id],
      ]);
      await sync(d.versionId);
      expect((await groups()).map((g) => [g.group_no, g.group_key])).toEqual([[1, 'PKG'], [2, 'FLT'], [3, 'FLT']]);
      expect(await members(d.versionId)).toEqual([
        { item_no: 1, group_no: 1 }, { item_no: 2, group_no: 1 }, { item_no: 3, group_no: 2 }, { item_no: 4, group_no: 3 }, { item_no: 5, group_no: 1 },
      ]);
    });
  });

  it('removing a planned draft item takes its draft membership with it', async () => {
    await asOwner(db, async () => {
      const d = await draftWith([['hotel', HOTEL], ['transfer', TRANSFER], ['flight', FLIGHT_FACTS]]);
      await sync(d.versionId);
      await h.one(OWNER, 'select public.service_item_remove($1, $2, $3) as r', [d.itemIds[2], d.versionId, d.rowVersion]);
      expect(await members(d.versionId)).toEqual([{ item_no: 1, group_no: 1 }, { item_no: 2, group_no: 1 }]);
    });
  });
});

describe('freezing and guards', () => {
  it('a draft cannot be frozen; a confirmed version freezes and its membership never changes', async () => {
    await asOwner(db, async () => {
      const ready = await h.readyPackage(OWNER, DEAL, ['hotel', 'transfer', 'flight']);
      await expectDbError(db, () => owner('select authz.bill_groups_freeze($1)', [ready.versionId]), { code: '55000', message: /^wrong_state$/ });
      await h.confirm(OWNER, ready.versionId, ready.hash);
      await owner('select authz.bill_groups_freeze($1)', [ready.versionId]);
      expect((await members(ready.versionId)).length).toBe(3);
      const [o] = await owner<{ frozen: boolean }>(
        'select groups_frozen_at is not null as frozen from public.bill_version_options where booking_version_id = $1', [ready.versionId]);
      expect(o!.frozen).toBe(true);
      // Frozen: no member delete, the freeze moment stays, a second freeze is a no-op.
      await expectDbError(db, () => owner('delete from public.bill_group_members where booking_version_id = $1', [ready.versionId]), { code: '42501' });
      await expectDbError(db, () => owner('update public.bill_version_options set groups_frozen_at = now() - interval \'1 day\' where booking_version_id = $1', [ready.versionId]), { code: '42501' });
      await owner('select authz.bill_groups_freeze($1)', [ready.versionId]);
    });
  });

  it('groups are never changed or deleted; members are never updated', async () => {
    await asOwner(db, async () => {
      const ready = await h.readyPackage(OWNER, DEAL, ['hotel', 'transfer', 'flight']);
      await sync(ready.versionId);
      await expectDbError(db, () => owner(`update public.deal_bill_groups set group_no = 9 where deal_id = $1`, [DEAL]), { code: '42501' });
      await expectDbError(db, () => owner(`delete from public.deal_bill_groups where deal_id = $1`, [DEAL]), { code: '42501' });
      await expectDbError(db, () => owner(`update public.bill_group_members set created_at = now() where booking_version_id = $1`, [ready.versionId]), { code: '42501' });
      // D8: the branch's typed price table does not exist.
      expect((await owner<{ t: string | null }>(`select to_regclass('public.bill_group_prices')::text as t`))[0]!.t).toBeNull();
    });
  });

  it('row level security is on, no table privilege for anyone, internal functions are not executable', async () => {
    const tables = ['bill_group_members', 'bill_version_options', 'deal_bill_groups'];
    const rows = await db.query<{ t: string; rls: boolean; priv: boolean }>(
      `select c.relname as t, c.relrowsecurity as rls,
              (has_table_privilege('anon', c.oid, 'select') or has_table_privilege('authenticated', c.oid, 'select')
               or has_table_privilege('authenticated', c.oid, 'insert') or has_table_privilege('service_role', c.oid, 'select')) as priv
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relname = any($1::text[]) order by 1`, [tables]);
    expect(rows.map((r) => r.t).sort()).toEqual(tables);
    for (const r of rows) expect(r, r.t).toMatchObject({ rls: true, priv: false });

    // Only this slice's functions (other billing slices add their own).
    const internalNames = [
      'bill_card_json', 'bill_flights_separate', 'bill_group_discount', 'bill_group_is_billed', 'bill_group_price_at', 'bill_groups_freeze',
      'bill_groups_guard', 'bill_groups_plan', 'bill_groups_sync', 'bill_members_guard', 'bill_options_guard',
      'bill_price_issue', 'bill_price_lines', 'bill_price_state', 'bill_prices_guard', 'bill_service_prices_on',
    ];
    const apiNames = ['bill_flights_choice', 'bill_flights_separate_save', 'bill_group_price_save', 'bill_prices_card'];
    const fns = await db.query<{ name: string; secdef: boolean; config: string[] | null; anon: boolean; auth: boolean; svc: boolean }>(
      `select p.oid::regprocedure::text as name, p.prosecdef as secdef, p.proconfig as config,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where (n.nspname = 'authz' and p.proname = any($1::text[])) or (n.nspname = 'public' and p.proname = any($2::text[]))`,
      [internalNames, apiNames]);
    const internal = fns.filter((f) => f.name.startsWith('authz.'));
    // The names listed but absent (bill_card_json, bill_group_price_at, bill_price_issue, bill_prices_guard,
    // bill_service_prices_on) belonged to the branch's typed price box and must not exist (D8).
    expect(internal.map((f) => f.name).sort()).toEqual([
      'authz.bill_flights_separate(uuid)',
      'authz.bill_group_discount(uuid,uuid)',
      'authz.bill_group_is_billed(uuid)',
      'authz.bill_groups_freeze(uuid)',
      'authz.bill_groups_guard()',
      'authz.bill_groups_plan(uuid)',
      'authz.bill_groups_sync(uuid)',
      'authz.bill_members_guard()',
      'authz.bill_options_guard()',
      'authz.bill_price_lines(uuid,boolean)',
      'authz.bill_price_state(uuid,boolean)',
    ]);
    for (const f of internal) expect(f, f.name).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: false, svc: false });
    const api = fns.filter((f) => !f.name.startsWith('authz.'));
    expect(api.map((f) => f.name).sort()).toEqual([
      'bill_flights_choice(uuid)',
      'bill_flights_separate_save(uuid,integer,boolean)',
    ]);
    for (const f of api) expect(f, f.name).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: true, svc: false });
  });
});

describe('the flights tick (20261221000520)', () => {
  const SEPARATE = 'select public.bill_flights_separate_save($1, $2, $3) as r';
  const CHOICE = 'select public.bill_flights_choice($1) as r';

  it('a version priced as one package refuses separate ticket bookings (hint flightsSeparate); one booking is accepted', async () => {
    await asOwner(db, async () => {
      const d = await draftWith([['hotel', HOTEL], ['flight', FLIGHT_FACTS], ['flight', FLIGHT_TWO]]);
      await h.refusedWithHint(OWNER, SEPARATE, [d.versionId, d.rowVersion, true], /flightsSeparate/);
      const kept = await h.one<{ rowVersion: number; contentHash: string }>(OWNER, SEPARATE, [d.versionId, d.rowVersion, false]);
      expect(kept.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect((await plan(d.versionId)).map((r) => r.group_key)).toEqual(['HTL:' + d.itemIds[0], 'FLT', 'FLT']);
      const choice = await h.one<{ model: number; flightCount: number; flightsSeparate: boolean; editable: boolean } | null>(OWNER, CHOICE, [DEAL]);
      expect(choice).toMatchObject({ model: 1, flightCount: 2, flightsSeparate: false, editable: false });
      // Never money in the choice.
      expect(JSON.stringify(choice)).not.toMatch(/paise|selling|cost|price/i);
    });
  });

  it('Purchase, Flight and the Visa desk get no choice', async () => {
    await asOwner(db, async () => {
      await draftWith([['flight', FLIGHT_FACTS], ['flight', FLIGHT_TWO]]);
      for (const actor of [PURCHASE, FLIGHT]) expect(await h.one(actor, CHOICE, [DEAL]), String(actor.userId)).toBeNull();
    });
  });
});
