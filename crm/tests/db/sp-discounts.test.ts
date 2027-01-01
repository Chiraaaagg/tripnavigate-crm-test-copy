import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { SP_SAVE_SQL, model2Helpers } from '../fixtures/billing/model2';
import { ACC, DEAL, OWNER, PURCHASE, TRAVELLERS, TRIP, rid } from './acc-support';
import { acc3Helpers } from './acc3-support';
import { ACTIVITY, HOTEL, PURCHASE_GET_SQL } from './b1-support';
import { PARTY } from './booking-form-support';

/**
 * Price per service (issues batch 6): discount lines (owner Q2, contract 3 D4
 * and 6.3, 6.4, 6.6). A discount names one service and lowers that service's
 * bill; it is its own line, never a negative price.
 *
 *   - at most one discount per service; the service must be fully priced; the
 *     amount may not exceed the service's rows total; the Deal total after
 *     discounts stays above zero; the lines are replaced as a whole;
 *   - total = rows - discounts (authz.sp_total, on booking_version_commercials);
 *   - removing the service takes its discount with it;
 *   - stored rows changed so a discount no longer fits: state
 *     discount_too_high, no total, price_missing;
 *   - a revision copies the discounts; prices.items.N.discount is material and
 *     never shown to a desk;
 *   - the audit row has counts and item numbers, no amount.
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

const h = acc3Helpers(() => db);
const m2 = model2Helpers(h, () => db);
const { one, owner, refusedHint } = h;

const START_SQL = 'select public.booking_form_start($1) as r';
const SERVICE_SQL = 'select public.booking_service_save($1, $2, $3, $4, $5::jsonb, $6::bigint, $7::jsonb, $8::integer[], $9) as r';
const READ_SQL = 'select public.booking_service_prices($1) as r';
const HOTEL_RATE = { kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null };
const HOTEL_PRICE = '7777700';
const ACTIVITY_PRICE = '333300';
const GROSS = 7777700 + 4 * 333300;

type Exp = { item_id: string; item_no: number; basis: string; quantity: number };
type SaveResult = { rowVersion: number; contentHash: string; state: string; sellingTotalPaise: string | null; belowCostItemNos: number[] };

async function draft() {
  await m2.servicePricesOn(true);
  const s = await one<{ versionId: string; rowVersion: number }>(OWNER, START_SQL, [DEAL]);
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
  const e = await expected(s.versionId);
  return { versionId: s.versionId, rowVersion: rv, hotelId: itemIds[0]!, activityId: itemIds[1]!,
    hotelNo: e.find((x) => x.item_id === itemIds[0])!.item_no, activityNo: e.find((x) => x.item_id === itemIds[1])!.item_no };
}

const expected = (versionId: string) => owner<Exp>(
  'select service_item_id::text as item_id, item_no, basis, quantity from authz.sp_expected($1) order by item_no, basis', [versionId]);

/** Every expected row priced (hotel 7,777,700; activity 333,300 per traveller), or the activity left unpriced. */
async function priced(versionId: string, hotelId: string, activityPriced = true) {
  return (await expected(versionId)).map((e) => ({ itemId: e.item_id, basis: e.basis, costPaise: null,
    markupPaise: e.item_id === hotelId ? HOTEL_PRICE : activityPriced ? ACTIVITY_PRICE : null }));
}

const save = (versionId: string, rv: number, lines: unknown, discounts: unknown, requestId = rid()) =>
  one<SaveResult>(OWNER, SP_SAVE_SQL, [versionId, rv, JSON.stringify(lines), JSON.stringify(discounts), requestId]);
const discountRows = (versionId: string) => owner<{ item_id: string; amount: string }>(
  'select service_item_id::text as item_id, amount_paise::text as amount from public.booking_version_service_discounts where booking_version_id = $1 order by 1',
  [versionId]);

describe('discount lines: rules', () => {
  it('a discount lowers the total by its amount; the read shows the line, the gross and the discount total', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const r = await save(d.versionId, d.rowVersion, await priced(d.versionId, d.hotelId), [{ itemId: d.hotelId, amountPaise: '1111100' }]);
      expect(r.state).toBe('complete');
      expect(r.sellingTotalPaise).toBe(String(GROSS - 1111100));
      expect((await owner<{ t: string }>('select authz.sp_total($1)::text as t', [d.versionId]))[0]!.t).toBe(String(GROSS - 1111100));
      expect(await m2.net(d.versionId, d.hotelId)).toBe(String(7777700 - 1111100));
      expect(await m2.net(d.versionId, d.activityId)).toBe(String(4 * 333300));
      const card = await one<Record<string, unknown>>(OWNER, READ_SQL, [DEAL]);
      expect(card).toMatchObject({ model: 2, state: 'complete', grossTotalPaise: String(GROSS), discountTotalPaise: '1111100',
        sellingTotalPaise: String(GROSS - 1111100) });
      expect(card.discounts).toEqual([expect.objectContaining({ itemId: d.hotelId, itemNo: d.hotelNo, amountPaise: '1111100',
        itemGrossPaise: HOTEL_PRICE, tooHigh: false })]);
    });
  });

  it('one discount per service; the service fully priced; not above its rows total; Deal total above zero', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const all = await priced(d.versionId, d.hotelId);
      const params = (lines: unknown, disc: unknown) => [d.versionId, d.rowVersion, JSON.stringify(lines), JSON.stringify(disc), rid()];
      await refusedHint(OWNER, SP_SAVE_SQL, params(all, [{ itemId: d.hotelId, amountPaise: '1' }, { itemId: d.hotelId, amountPaise: '2' }]),
        'invalid_input', /discounts/, '22023');
      await refusedHint(OWNER, SP_SAVE_SQL, params(await priced(d.versionId, d.hotelId, false), [{ itemId: d.activityId, amountPaise: '100' }]),
        'invalid_input', new RegExp(`^discounts\\[${d.activityNo}\\]\\.itemId$`), '22023');
      await refusedHint(OWNER, SP_SAVE_SQL, params(all, [{ itemId: d.activityId, amountPaise: String(4 * 333300 + 1) }]),
        'invalid_input', new RegExp(`^discounts\\[${d.activityNo}\\]\\.amountPaise$`), '22023');
      await refusedHint(OWNER, SP_SAVE_SQL, params(all, [{ itemId: d.hotelId, amountPaise: '0' }]),
        'invalid_input', new RegExp(`^discounts\\[${d.hotelNo}\\]\\.amountPaise$`), '22023');
      await refusedHint(OWNER, SP_SAVE_SQL, params(all, [{ itemId: rid(), amountPaise: '100' }]), 'invalid_input', /^discounts$/, '22023');
      await refusedHint(OWNER, SP_SAVE_SQL, params(all, [{ itemId: d.hotelId, amountPaise: '100', note: 'x' }]), 'invalid_input', /^discounts$/, '22023');
      await refusedHint(OWNER, SP_SAVE_SQL,
        params(all, [{ itemId: d.hotelId, amountPaise: HOTEL_PRICE }, { itemId: d.activityId, amountPaise: String(4 * 333300) }]),
        'invalid_input', /^discounts$/, '22023');
      expect(await discountRows(d.versionId)).toEqual([]);
      // The whole service may be given free when something else is still paid.
      const r = await save(d.versionId, d.rowVersion, all, [{ itemId: d.activityId, amountPaise: String(4 * 333300) }]);
      expect(r.sellingTotalPaise).toBe(HOTEL_PRICE);
    });
  });

  it('replace-all: the next save sets the lines it sends (an empty list removes every discount)', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const all = await priced(d.versionId, d.hotelId);
      let r = await save(d.versionId, d.rowVersion, all, [{ itemId: d.hotelId, amountPaise: '100' }, { itemId: d.activityId, amountPaise: '200' }]);
      expect((await discountRows(d.versionId)).length).toBe(2);
      r = await save(d.versionId, r.rowVersion, all, [{ itemId: d.activityId, amountPaise: '300' }]);
      expect(await discountRows(d.versionId)).toEqual([{ item_id: d.activityId, amount: '300' }]);
      r = await save(d.versionId, r.rowVersion, all, []);
      expect(await discountRows(d.versionId)).toEqual([]);
      expect(r.sellingTotalPaise).toBe(String(GROSS));
    });
  });

  it('removing the service takes its discount with it; the total is the rest', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const r = await save(d.versionId, d.rowVersion, await priced(d.versionId, d.hotelId), [{ itemId: d.activityId, amountPaise: '200' }]);
      await one(OWNER, 'select public.service_item_remove($1, $2, $3) as r', [d.activityId, d.versionId, r.rowVersion]);
      expect(await discountRows(d.versionId)).toEqual([]);
      expect((await owner<{ n: number }>('select count(*)::int as n from public.booking_version_service_prices where service_item_id = $1',
        [d.activityId]))[0]!.n).toBe(0);
      expect((await owner<{ t: string | null }>('select authz.sp_total($1)::text as t', [d.versionId]))[0]!.t).toBe(HOTEL_PRICE);
    });
  });

  it('stored rows changed so a discount no longer fits: discount_too_high, no total, price_missing', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      await save(d.versionId, d.rowVersion, await priced(d.versionId, d.hotelId), [{ itemId: d.hotelId, amountPaise: '5000000' }]);
      // Owner SQL stands in for any later change of the stored rows (the save itself never lets this through).
      await owner('update public.booking_version_service_prices set selling_paise = 1111100 where booking_version_id = $1 and service_item_id = $2',
        [d.versionId, d.hotelId]);
      expect((await owner<{ s: string }>('select authz.sp_state($1) as s', [d.versionId]))[0]!.s).toBe('discount_too_high');
      expect(await owner('select 1 from public.booking_version_commercials where version_id = $1', [d.versionId])).toEqual([]);
      const card = await one<{ state: string; sellingTotalPaise: string | null; discounts: Array<{ tooHigh: boolean }> }>(OWNER, READ_SQL, [DEAL]);
      expect(card.state).toBe('discount_too_high');
      expect(card.sellingTotalPaise).toBeNull();
      expect(card.discounts[0]!.tooHigh).toBe(true);
      expect((await owner<{ c: string[] }>('select authz.bf_form_codes($1) as c', [d.versionId]))[0]!.c).toContain('price_missing');
    });
  });
});

describe('discount lines: revisions and desks', () => {
  it('a revision copies the discount; a changed discount is material (prices.items.N.discount) and never reaches Purchase', async () => {
    await asOwner(db, async () => {
      await h.people();
      const b = await m2.book2([
        { type: 'hotel', facts: HOTEL, unitPaise: HOTEL_PRICE, discountPaise: '1111100', budget: '4500000' },
        { type: 'activity', facts: ACTIVITY, unitPaise: ACTIVITY_PRICE },
      ]);
      const hotelTask = b.tasks.find((t) => t.serviceType === 'hotel')!.id;
      await h.attempt(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [b.versionId, 'Synthetic return for the discount test', rid()]);
      const opened = await one<{ versionId: string; rowVersion: number }>(OWNER, 'select public.booking_open_revision($1) as r', [b.versionId]);
      const copied = await owner<{ amount: string }>(
        'select amount_paise::text as amount from public.booking_version_service_discounts where booking_version_id = $1', [opened.versionId]);
      expect(copied).toEqual([{ amount: '1111100' }]);
      expect((await owner<{ t: string | null }>('select authz.sp_total($1)::text as t', [opened.versionId]))[0]!.t).toBe(b.totalPaise);
      const hotelItem = b.itemIds[0]!;
      const lines = (await expected(opened.versionId)).map((e) => ({ itemId: e.item_id, basis: e.basis, costPaise: null,
        markupPaise: e.item_id === hotelItem ? HOTEL_PRICE : ACTIVITY_PRICE }));
      const r = await save(opened.versionId, opened.rowVersion, lines, [{ itemId: hotelItem, amountPaise: '2222200' }]);
      const changed = (await owner<{ f: string[] }>('select authz.revision_changed_fields($1) as f', [opened.versionId]))[0]!.f;
      const hotelNo = (await expected(opened.versionId)).find((x) => x.item_id === hotelItem)!.item_no;
      expect(changed).toContain(`prices.items.${hotelNo}.discount`);
      expect((await owner<{ c: string }>('select authz.revision_field_class($1) as c', [`prices.items.${hotelNo}.discount`]))[0]!.c).toBe('material');
      expect(changed).toContain('sellingTotal');
      void r;
      const task = await one<Record<string, unknown>>(PURCHASE, PURCHASE_GET_SQL, [hotelTask]);
      const text = JSON.stringify(task ?? {});
      expect(text).not.toMatch(/prices\.items|discount/i);
      h.expectNoAmountIn(task, [HOTEL_PRICE, ACTIVITY_PRICE, '1111100', '2222200'], 'purchase task');
    });
  });
});
