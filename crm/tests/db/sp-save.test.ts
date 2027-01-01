import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { CONFLICT_STATE } from '../helpers/sqlstates';
import { SP_SAVE_SQL, model2Helpers } from '../fixtures/billing/model2';
import { DEAL, OWNER, PURCHASE, SALES_B, SUPER, TRAVELLERS, TRIP, rid } from './acc-support';
import { FLIGHT_J, VISA_J2 } from './acc2c-support';
import { acc3Helpers } from './acc3-support';
import { ACTIVITY, HOTEL } from './b1-support';
import { PARTY } from './booking-form-support';

/**
 * Price per service (issues batch 6, items 09 and 10): the save command
 * public.booking_service_prices_save (20261221000220, contract 6.4; owner Q1:
 * the cost is optional).
 *
 *   - markup alone prices a row and stores no cost; cost alone is refused;
 *     cost plus markup gives the selling price; a negative markup without a
 *     cost is refused; selling below zero is refused; belowCostItemNos lists
 *     only rows with a typed cost;
 *   - authorization: the owner Sales yes; other Sales, Purchase, Flight, the
 *     Visa desk and Super Admin no;
 *   - replay returns the stored result and re-reads the total; a different
 *     payload under the same request id is refused; row version; exact key
 *     set; quantities come from the server;
 *   - one audit row without amounts.
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic data only
 * (unmistakable amounts: 7,777,700 and 333,300 paise).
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
const { one, owner, refused, refusedHint } = h;

const START_SQL = 'select public.booking_form_start($1) as r';
const SERVICE_SQL = 'select public.booking_service_save($1, $2, $3, $4, $5::jsonb, $6::bigint, $7::jsonb, $8::integer[], $9) as r';
const READ_SQL = 'select public.booking_service_prices($1) as r';
const HOTEL_RATE = { kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null };

type Exp = { item_id: string; item_no: number; basis: string; quantity: number };
type Line = { itemId: string; basis: string; costPaise: string | null; markupPaise: string | null };
type SaveResult = { rowVersion: number; contentHash: string; state: string; sellingTotalPaise: string | null; belowCostItemNos: number[] };

/** A model 2 booking form draft with a hotel and an activity for the four travellers, not priced yet. */
async function draft() {
  await m2.servicePricesOn(true);
  const s = await one<{ versionId: string; rowVersion: number; formRules: number }>(OWNER, START_SQL, [DEAL]);
  let rv = (await h.saveTravellers(OWNER, DEAL, s.rowVersion, TRAVELLERS)).rowVersion;
  const itemIds: string[] = [];
  for (const [type, facts] of [['hotel', HOTEL], ['activity', ACTIVITY]] as const) {
    const saved = await one<{ rowVersion: number; itemId: string }>(OWNER, SERVICE_SQL, [s.versionId, rv, null, type, JSON.stringify(facts),
      type === 'hotel' ? '4500000' : null, type === 'hotel' ? JSON.stringify(HOTEL_RATE) : null, [1, 2, 3, 4], rid()]);
    rv = saved.rowVersion;
    itemIds.push(saved.itemId);
  }
  rv = (await one<{ rowVersion: number }>(OWNER, 'select public.booking_trip_save($1, $2, $3::jsonb) as r',
    [s.versionId, rv, JSON.stringify({ ...TRIP, ...PARTY })])).rowVersion;
  return { versionId: s.versionId, rowVersion: rv, hotelId: itemIds[0]!, activityId: itemIds[1]! };
}

const expected = (versionId: string) => owner<Exp>(
  'select service_item_id::text as item_id, item_no, basis, quantity from authz.sp_expected($1) order by item_no, basis', [versionId]);

/** Every expected row, amounts from `f` (default: not priced). */
async function lines(versionId: string, f: (e: Exp) => Pick<Line, 'costPaise' | 'markupPaise'> = () => ({ costPaise: null, markupPaise: null })) {
  return (await expected(versionId)).map((e) => ({ itemId: e.item_id, basis: e.basis, ...f(e) }));
}

const save = (actor: typeof OWNER, versionId: string, rv: number, l: unknown, discounts: unknown = [], requestId = rid()) =>
  one<SaveResult>(actor, SP_SAVE_SQL, [versionId, rv, JSON.stringify(l), JSON.stringify(discounts), requestId]);

const stored = (versionId: string) => owner<{ item_id: string; basis: string; quantity: number; cost: string | null; selling: string | null;
  markup: string | null; source: string | null }>(
  `select service_item_id::text as item_id, basis, quantity, cost_paise::text as cost, selling_paise::text as selling,
          markup_paise::text as markup, cost_source as source
   from public.booking_version_service_prices where booking_version_id = $1 order by service_item_id, basis`, [versionId]);

describe('booking_service_prices_save: amounts (owner Q1)', () => {
  it('the server decides the rows: a hotel is one row, an activity one row per traveller type with server quantities', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const e = await expected(d.versionId);
      expect(e.map((x) => [x.item_id === d.hotelId ? 'hotel' : 'activity', x.basis, x.quantity])).toEqual([
        ['hotel', 'service', 1], ['activity', 'adult', 3], ['activity', 'child', 1]]);
      expect(await m2.model(d.versionId)).toBe(2);
    });
  });

  it('markup alone prices a row and stores no cost; cost plus markup stores both; the total is the sum of the rows', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const l = await lines(d.versionId, (x) => x.item_id === d.hotelId
        ? { costPaise: null, markupPaise: '7777700' }
        : { costPaise: '300000', markupPaise: '33300' });
      const r = await save(OWNER, d.versionId, d.rowVersion, l);
      expect(r.state).toBe('complete');
      expect(r.sellingTotalPaise).toBe(String(7777700 + 4 * 333300));
      expect(r.belowCostItemNos).toEqual([]);
      const rows = await stored(d.versionId);
      const hotel = rows.find((x) => x.item_id === d.hotelId)!;
      expect(hotel).toMatchObject({ cost: null, selling: '7777700', markup: null, source: null, quantity: 1 });
      const adult = rows.find((x) => x.item_id === d.activityId && x.basis === 'adult')!;
      expect(adult).toMatchObject({ cost: '300000', selling: '333300', markup: '33300', source: 'typed', quantity: 3 });
      const commercials = await owner<{ t: string }>('select selling_total_paise::text as t from public.booking_version_commercials where version_id = $1',
        [d.versionId]);
      expect(commercials[0]?.t).toBe(r.sellingTotalPaise);
    });
  });

  it('a cost alone is refused; a negative markup without a cost is refused; selling below zero is refused (hints per row)', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const hotelNo = (await expected(d.versionId)).find((x) => x.item_id === d.hotelId)!.item_no;
      const actNo = (await expected(d.versionId)).find((x) => x.item_id === d.activityId)!.item_no;
      const costAlone = await lines(d.versionId, (x) => (x.item_id === d.hotelId ? { costPaise: '500000', markupPaise: null } : { costPaise: null, markupPaise: null }));
      await refusedHint(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(costAlone), '[]', rid()], 'invalid_input',
        new RegExp(`^lines\\[${hotelNo}\\.service\\]\\.markupPaise$`), '22023');
      const negativeAlone = await lines(d.versionId, (x) => (x.item_id === d.hotelId ? { costPaise: null, markupPaise: '-100' } : { costPaise: null, markupPaise: null }));
      await refusedHint(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(negativeAlone), '[]', rid()], 'invalid_input',
        /markupPaise/, '22023');
      const belowZero = await lines(d.versionId, (x) => (x.item_id === d.activityId && x.basis === 'child'
        ? { costPaise: '100', markupPaise: '-200' } : { costPaise: null, markupPaise: null }));
      await refusedHint(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(belowZero), '[]', rid()], 'invalid_input',
        new RegExp(`^lines\\[${actNo}\\.child\\]\\.markupPaise$`), '22023');
      // Several bad rows: every hint, sorted, comma separated.
      const both = await lines(d.versionId, (x) => (x.basis === 'child' ? { costPaise: 'abc', markupPaise: null } : { costPaise: '1', markupPaise: null }));
      const hint = await refusedHint(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(both), '[]', rid()], 'invalid_input', undefined, '22023');
      expect(hint.split(',')).toEqual([...hint.split(',')].sort());
      expect(hint.split(',').length).toBeGreaterThan(1);
      expect(await stored(d.versionId)).toEqual([]);
    });
  });

  it('below cost: only rows with a typed cost are flagged (belowCostItemNos), and the row is still saved', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const actNo = (await expected(d.versionId)).find((x) => x.item_id === d.activityId)!.item_no;
      const l = await lines(d.versionId, (x) => (x.item_id === d.hotelId
        ? { costPaise: null, markupPaise: '7777700' } : { costPaise: '400000', markupPaise: '-66700' }));
      const r = await save(OWNER, d.versionId, d.rowVersion, l);
      expect(r.belowCostItemNos).toEqual([actNo]);
      expect(r.state).toBe('complete');
      expect((await stored(d.versionId)).filter((x) => x.item_id === d.activityId).every((x) => x.selling === '333300')).toBe(true);
    });
  });

  it('a cost equal to the suggestion is stored as "services", any other cost as "typed"', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const sugg = await owner<{ s: string | null }>(
        `select suggested_cost_paise::text as s from authz.sp_expected($1) where service_item_id = $2`, [d.versionId, d.hotelId]);
      const s = sugg[0]?.s ?? null;
      if (s === null) return; // No estimate gives no suggestion: nothing to compare.
      const l = await lines(d.versionId, (x) => (x.item_id === d.hotelId ? { costPaise: s, markupPaise: '100' } : { costPaise: null, markupPaise: '333300' }));
      await save(OWNER, d.versionId, d.rowVersion, l);
      expect((await stored(d.versionId)).find((x) => x.item_id === d.hotelId)!.source).toBe('services');
    });
  });
});

describe('booking_service_prices_save: shape, replay and version', () => {
  it('exact key set: a missing row, an extra row, a duplicate row, an unknown key or a quantity sent by the client is refused (hint lines)', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const full = await lines(d.versionId, () => ({ costPaise: null, markupPaise: '100' }));
      const cases: unknown[] = [
        full.slice(1),
        [...full, { itemId: rid(), basis: 'service', costPaise: null, markupPaise: '1' }],
        [...full, full[0]],
        full.map((l, i) => (i === 0 ? { ...l, quantity: 9 } : l)),
        full.map((l, i) => (i === 0 ? { itemId: l.itemId, basis: l.basis, markupPaise: '1' } : l)),
        { lines: full },
      ];
      for (const c of cases) {
        await refusedHint(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(c), '[]', rid()], 'invalid_input', /^lines$/, '22023');
      }
      await refusedHint(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(full), 'null', rid()], 'invalid_input', /^discounts$/, '22023');
      await refusedHint(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(full), '[]', null], 'invalid_input', /^requestId$/, '22023');
    });
  });

  it('row version: a stale expected version is refused (version_changed)', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const l = await lines(d.versionId, () => ({ costPaise: null, markupPaise: '100' }));
      await refused(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion - 1, JSON.stringify(l), '[]', rid()], 'version_changed', CONFLICT_STATE);
    });
  });

  it('replay: the same request returns the stored result and re-reads the total; another payload under it is refused', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const l = await lines(d.versionId, (x) => ({ costPaise: null, markupPaise: x.item_id === d.hotelId ? '7777700' : '333300' }));
      const req = rid();
      const first = await save(OWNER, d.versionId, d.rowVersion, l, [], req);
      const again = await save(OWNER, d.versionId, d.rowVersion, l, [], req);
      expect(again).toMatchObject({ rowVersion: first.rowVersion, contentHash: first.contentHash, sellingTotalPaise: first.sellingTotalPaise });
      expect(await m2.versionRv(d.versionId)).toBe(first.rowVersion);
      const other = l.map((x) => ({ ...x, markupPaise: '1' }));
      const r = await h.attempt(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(other), '[]', req]);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe('request_conflict');
      // The stored command result has no amount (review A L8 pattern).
      const remembered = await owner<{ result: unknown }>(
        `select result from public.finance_command_results where command = 'booking_service_prices_save' and request_id = $1`, [req]);
      expect(JSON.stringify(remembered)).not.toMatch(/7777700|333300|9111000/);
    });
  });

  it('a model 1 version is refused (wrong_state, hint pricingModel)', async () => {
    await asOwner(db, async () => {
      await m2.servicePricesOn(false);
      const s = await one<{ versionId: string; rowVersion: number }>(OWNER, START_SQL, [DEAL]);
      expect(await m2.model(s.versionId)).toBe(1);
      await refusedHint(OWNER, SP_SAVE_SQL, [s.versionId, s.rowVersion, '[]', '[]', rid()], 'wrong_state', /^pricingModel$/, '55000');
    });
  });
});

describe('booking_service_prices_save: who may save', () => {
  it('owner Sales saves; other Sales, Purchase, Flight, the Visa desk and Super Admin are refused (not_authorized), nothing written', async () => {
    await asOwner(db, async () => {
      await h.people();
      const d = await draft();
      const l = await lines(d.versionId, () => ({ costPaise: null, markupPaise: '100' }));
      for (const actor of [SALES_B, PURCHASE, FLIGHT_J, VISA_J2, SUPER]) {
        await refused(actor, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(l), '[]', rid()], 'not_authorized', '42501');
      }
      expect(await stored(d.versionId)).toEqual([]);
      await resetActor(db);
      const r = await save(OWNER, d.versionId, d.rowVersion, l);
      expect(r.rowVersion).toBeGreaterThan(d.rowVersion);
    });
  });

  it('no table privilege: authenticated cannot read or write the rows directly', async () => {
    await asOwner(db, async () => {
      for (const t of ['booking_version_service_prices', 'booking_version_service_discounts']) {
        for (const p of ['select', 'insert', 'update', 'delete']) {
          const ok = await owner<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', ['authenticated', `public.${t}`, p]);
          expect(ok[0]!.ok, `${t} ${p}`).toBe(false);
        }
      }
      expect(await h.canExecute('authenticated', 'public.booking_service_prices_save(uuid,integer,jsonb,jsonb,uuid)')).toBe(true);
      expect(await h.canExecute('anon', 'public.booking_service_prices_save(uuid,integer,jsonb,jsonb,uuid)')).toBe(false);
    });
  });
});

describe('booking_service_prices_save: audit', () => {
  it('one booking.service_prices_saved row per save with counts and item numbers, never an amount', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const before = await h.lastAuditId();
      const e = await expected(d.versionId);
      const l = await lines(d.versionId, (x) => (x.item_id === d.hotelId ? { costPaise: null, markupPaise: '7777700' } : { costPaise: '300000', markupPaise: '33300' }));
      const hotelNo = e.find((x) => x.item_id === d.hotelId)!.item_no;
      const r = await save(OWNER, d.versionId, d.rowVersion, l, [{ itemId: d.hotelId, amountPaise: '111100' }]);
      const rows = (await h.auditsSince(before)).filter((a) => a.action === 'booking.service_prices_saved');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toEqual({ dealId: DEAL, versionNo: expect.any(Number), rowVersion: r.rowVersion, lineCount: 3, pricedCount: 3,
        costCount: 2, discountCount: 1, discountItemNos: [hotelNo] });
      h.expectNoAmountIn(await h.auditsSince(before), ['7777700', '300000', '33300', '333300', '111100', r.sellingTotalPaise!], 'audit');
    });
  });
});
