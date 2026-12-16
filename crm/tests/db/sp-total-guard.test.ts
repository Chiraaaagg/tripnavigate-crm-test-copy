import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { SP_SAVE_SQL, model2Helpers } from '../fixtures/billing/model2';
import { DEAL, OWNER, TRAVELLERS, TRIP, rid } from './acc-support';
import { acc3Helpers } from './acc3-support';
import { ACTIVITY, HOTEL, TRANSFER } from './b1-support';
import { LINES, PARTY, PRICES_SQL } from './booking-form-support';

/**
 * Price per service (issues batch 6): the Deal total of a model 2 version
 * (20261221000210, contract 3 D3 and 6.3).
 *
 *   - booking_version_commercials.selling_total_paise equals authz.sp_total
 *     (rows less discounts) after every save, written by the statement sync;
 *   - booking_commercials_save, booking_save_draft with a total and
 *     booking_prices_save on a model 2 draft fail with priced_per_service and
 *     leave no row (the deferred check is forced to run here with SET
 *     CONSTRAINTS ... IMMEDIATE: every test is one rolled-back transaction, so
 *     a commit never happens);
 *   - review minor 1: booking_save_draft(..., null, true) cannot remove the
 *     total of a priced model 2 draft (priced_per_service, at once); on a
 *     model 1 draft it still clears the total as before;
 *   - a new service removes the total; removing a service leaves the sum of the rest;
 *   - property test over random line sets: the total is the exact sum, whole
 *     paise, never negative.
 *
 * Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = acc3Helpers(() => db);
const m2 = model2Helpers(h, () => db);
const { one, owner } = h;

const START_SQL = 'select public.booking_form_start($1) as r';
const SERVICE_SQL = 'select public.booking_service_save($1, $2, $3, $4, $5::jsonb, $6::bigint, $7::jsonb, $8::integer[], $9) as r';
const HOTEL_RATE = { kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null };
const CHECKS = 'booking_version_commercials_sp_check, booking_version_service_prices_sp_check, booking_version_service_discounts_sp_check';

type Exp = { item_id: string; item_no: number; basis: string; quantity: number };
type SaveResult = { rowVersion: number; state: string; sellingTotalPaise: string | null };

async function draft(items: Array<[string, unknown]> = [['hotel', HOTEL], ['activity', ACTIVITY]], model2 = true) {
  await m2.servicePricesOn(model2);
  const s = await one<{ versionId: string; rowVersion: number }>(OWNER, START_SQL, [DEAL]);
  let rv = (await h.saveTravellers(OWNER, DEAL, s.rowVersion, TRAVELLERS)).rowVersion;
  const itemIds: string[] = [];
  for (const [type, facts] of items) {
    const saved = await one<{ rowVersion: number; itemId: string }>(OWNER, SERVICE_SQL, [s.versionId, rv, null, type, JSON.stringify(facts),
      type === 'hotel' ? '4500000' : null, type === 'hotel' ? JSON.stringify(HOTEL_RATE) : null, [1, 2, 3, 4], rid()]);
    rv = saved.rowVersion;
    itemIds.push(saved.itemId);
  }
  rv = (await one<{ rowVersion: number }>(OWNER, 'select public.booking_trip_save($1, $2, $3::jsonb) as r',
    [s.versionId, rv, JSON.stringify({ ...TRIP, ...PARTY })])).rowVersion;
  return { versionId: s.versionId, rowVersion: rv, itemIds };
}

const expected = (versionId: string) => owner<Exp>(
  'select service_item_id::text as item_id, item_no, basis, quantity from authz.sp_expected($1) order by item_no, basis', [versionId]);
const save = (versionId: string, rv: number, lines: unknown, discounts: unknown = []) =>
  one<SaveResult>(OWNER, SP_SAVE_SQL, [versionId, rv, JSON.stringify(lines), JSON.stringify(discounts), rid()]);
const commercials = async (versionId: string) => (await owner<{ t: string; l: string | null; d: string | null }>(
  'select selling_total_paise::text as t, list_price_paise::text as l, discount_paise::text as d from public.booking_version_commercials where version_id = $1',
  [versionId]))[0] ?? null;
const spTotal = async (versionId: string) =>
  (await owner<{ t: string | null }>('select authz.sp_total($1)::text as t', [versionId]))[0]!.t;

/** Runs `sql`, then forces the deferred checks; returns the error (the savepoint is rolled back either way). */
async function atCommit(actor: Actor, sql: string, params: unknown[]): Promise<{ message?: string; code?: string } | null> {
  await db.exec('savepoint sp_commit');
  let error: { message?: string; code?: string } | null = null;
  try {
    await h.run(actor, sql, params);
    await resetActor(db);
    await db.exec(`set constraints ${CHECKS} immediate`);
  } catch (e) {
    error = e as { message?: string; code?: string };
  }
  await db.exec('rollback to savepoint sp_commit');
  await resetActor(db);
  await db.exec(`set constraints ${CHECKS} deferred`);
  return error;
}

describe('the Deal total follows the rows', () => {
  it('total = rows less discounts after every save; list price and discount stay null; the deferred check passes', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const e = await expected(d.versionId);
      let rv = d.rowVersion;
      for (const [hotelP, actP, disc] of [['7777700', '333300', null], ['100', '200', '50'], ['999999', '1', '999999']] as const) {
        const lines = e.map((x) => ({ itemId: x.item_id, basis: x.basis, costPaise: null, markupPaise: x.item_id === d.itemIds[0] ? hotelP : actP }));
        const r = await save(d.versionId, rv, lines, disc ? [{ itemId: d.itemIds[0], amountPaise: disc }] : []);
        rv = r.rowVersion;
        const want = BigInt(hotelP) + 4n * BigInt(actP) - BigInt(disc ?? '0');
        expect(r.sellingTotalPaise).toBe(want.toString());
        expect(await commercials(d.versionId)).toEqual({ t: want.toString(), l: null, d: null });
        expect(await spTotal(d.versionId)).toBe(want.toString());
      }
      await db.exec(`set constraints ${CHECKS} immediate`);
      await db.exec(`set constraints ${CHECKS} deferred`);
    });
  });

  it('old total and package price commands on a model 2 draft fail with priced_per_service and leave no row', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const rv = await m2.versionRv(d.versionId);
      const commercialsSave = await atCommit(OWNER, 'select public.booking_commercials_save($1, $2, $3::bigint, $4::bigint, $5::bigint) as r',
        [d.versionId, rv, null, null, '9900000']);
      expect(commercialsSave).toMatchObject({ message: 'priced_per_service', code: '55000' });
      const saveDraft = await atCommit(OWNER, 'select public.booking_save_draft($1, $2, $3::jsonb, $4::bigint, true) as r', [d.versionId, rv,
        JSON.stringify({ hotelName: null, city: null, checkIn: null, checkOut: null, rooms: null, roomType: null, mealPlan: null, adults: null,
          children: null, inclusions: null, specialRequests: null, purchaseBudgetPaise: null }), '9900000']);
      expect(saveDraft).toMatchObject({ message: 'priced_per_service', code: '55000' });
      const prices = await atCommit(OWNER, PRICES_SQL, [d.versionId, rv, JSON.stringify(LINES), rid()]);
      expect(prices).toMatchObject({ message: 'priced_per_service', code: '55000' });
      expect(await commercials(d.versionId)).toBeNull();
      expect(await owner('select 1 from public.booking_version_price_lines where booking_version_id = $1', [d.versionId])).toEqual([]);
    });
  });

  const NO_FACTS = JSON.stringify({ hotelName: null, city: null, checkIn: null, checkOut: null, rooms: null, roomType: null, mealPlan: null,
    adults: null, children: null, inclusions: null, specialRequests: null, purchaseBudgetPaise: null });
  const SAVE_DRAFT = 'select public.booking_save_draft($1, $2, $3::jsonb, $4::bigint, true) as r';

  it('review minor 1: the old "no total" path cannot empty a priced model 2 draft (priced_per_service, at once)', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const e = await expected(d.versionId);
      const r = await save(d.versionId, d.rowVersion, e.map((x) => ({ itemId: x.item_id, basis: x.basis, costPaise: null, markupPaise: '100000' })));
      const before = await commercials(d.versionId);
      expect(before?.t).toBe(r.sellingTotalPaise);
      const refused = await atCommit(OWNER, SAVE_DRAFT, [d.versionId, r.rowVersion, NO_FACTS, null]);
      expect(refused).toMatchObject({ message: 'priced_per_service', code: '55000' });
      expect(await commercials(d.versionId)).toEqual(before);
    });
  });

  it('review minor 1: on a model 1 draft the old command still sets, then clears, the total; the checks pass', async () => {
    await asOwner(db, async () => {
      const one1 = await draft([['hotel', HOTEL]], false);
      expect((await owner<{ m: number }>('select pricing_model as m from public.booking_versions where id = $1', [one1.versionId]))[0]!.m).toBe(1);
      await h.run(OWNER, SAVE_DRAFT, [one1.versionId, one1.rowVersion, NO_FACTS, '9900000']);
      await resetActor(db);
      expect((await commercials(one1.versionId))?.t).toBe('9900000');
      await h.run(OWNER, SAVE_DRAFT, [one1.versionId, await m2.versionRv(one1.versionId), NO_FACTS, null]);
      await resetActor(db);
      expect(await commercials(one1.versionId)).toBeNull();
      await db.exec(`set constraints ${CHECKS} immediate`);
      await db.exec(`set constraints ${CHECKS} deferred`);
    });
  });

  it('a new service removes the total until it is priced; removing a service leaves the sum of the rest', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const e = await expected(d.versionId);
      const r = await save(d.versionId, d.rowVersion, e.map((x) => ({ itemId: x.item_id, basis: x.basis, costPaise: null,
        markupPaise: x.item_id === d.itemIds[0] ? '7777700' : '333300' })));
      expect(r.sellingTotalPaise).toBe(String(7777700 + 4 * 333300));
      const added = await one<{ rowVersion: number; itemId: string }>(OWNER, SERVICE_SQL, [d.versionId, r.rowVersion, null, 'transfer',
        JSON.stringify(TRANSFER), null, null, [1, 2, 3, 4], rid()]);
      expect((await owner<{ s: string }>('select authz.sp_state($1) as s', [d.versionId]))[0]!.s).toBe('missing');
      expect(await commercials(d.versionId)).toBeNull();
      await one(OWNER, 'select public.service_item_remove($1, $2, $3) as r', [d.itemIds[1], d.versionId, added.rowVersion]);
      const rv = await m2.versionRv(d.versionId);
      await one(OWNER, 'select public.service_item_remove($1, $2, $3) as r', [added.itemId, d.versionId, rv]);
      expect((await owner<{ s: string }>('select authz.sp_state($1) as s', [d.versionId]))[0]!.s).toBe('complete');
      expect((await commercials(d.versionId))?.t).toBe('7777700');
    });
  });
});

describe('property: the total is the exact sum', () => {
  it('random line sets and discounts: whole paise, never negative, equal to the BigInt sum', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const e = await expected(d.versionId);
      let rv = d.rowVersion;
      let seed = 20261217;
      const rnd = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed % n;
      };
      for (let i = 0; i < 12; i += 1) {
        const prices = new Map<string, bigint>();
        const lines = e.map((x) => {
          const sell = BigInt(rnd(5_000_000) + 1);
          const cost = rnd(3) === 0 ? null : BigInt(rnd(Number(sell) + 1));
          prices.set(`${x.item_id}.${x.basis}`, sell);
          return { itemId: x.item_id, basis: x.basis, costPaise: cost === null ? null : cost.toString(), markupPaise: (cost === null ? sell : sell - cost).toString() };
        });
        const byItem = new Map<string, bigint>();
        for (const x of e) byItem.set(x.item_id, (byItem.get(x.item_id) ?? 0n) + prices.get(`${x.item_id}.${x.basis}`)! * BigInt(x.quantity));
        const gross = [...byItem.values()].reduce((a, b) => a + b, 0n);
        const discounts = rnd(2) === 0 ? [] : [{ itemId: e[0]!.item_id, amountPaise: (BigInt(rnd(Number(byItem.get(e[0]!.item_id)! - 1n)) + 1n)).toString() }];
        const off = discounts.reduce((a, x) => a + BigInt(x.amountPaise), 0n);
        const r = await save(d.versionId, rv, lines, discounts);
        rv = r.rowVersion;
        const want = gross - off;
        expect(want > 0n).toBe(true);
        expect(r.sellingTotalPaise).toBe(want.toString());
        expect(r.sellingTotalPaise).toMatch(/^[1-9][0-9]*$/);
        expect(await spTotal(d.versionId)).toBe(want.toString());
      }
      await db.exec(`set constraints ${CHECKS} immediate`);
      await db.exec(`set constraints ${CHECKS} deferred`);
    });
  });
});
