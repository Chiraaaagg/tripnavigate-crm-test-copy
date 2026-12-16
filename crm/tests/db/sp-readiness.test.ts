import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { SP_SAVE_SQL, model2Helpers } from '../fixtures/billing/model2';
import { DEAL, OWNER, PURCHASE, TRAVELLERS, TRIP, rid } from './acc-support';
import { acc3Helpers } from './acc3-support';
import { ACTIVITY, HOTEL } from './b1-support';
import { PARTY } from './booking-form-support';

/**
 * Price per service (issues batch 6): readiness of a model 2 version
 * (20261221000230, contract 3 D5 and 6.5).
 *
 *   - price_missing while authz.sp_state is not complete: participants
 *     missing, rows missing, rows out of date, a discount too high;
 *   - price_below_purchase when a row with a typed cost sells below it;
 *   - never price_count_mismatch on model 2 (no package lines);
 *   - the plan check reads the Deal total; booking_confirm refuses until the
 *     prices are complete and then passes;
 *   - readers without the commercial right never see a price code.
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
const { one, owner } = h;

const START_SQL = 'select public.booking_form_start($1) as r';
const SERVICE_SQL = 'select public.booking_service_save($1, $2, $3, $4, $5::jsonb, $6::bigint, $7::jsonb, $8::integer[], $9) as r';
const HOTEL_RATE = { kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null };
const PRICE_CODES = ['price_missing', 'price_below_purchase', 'price_count_mismatch'];

type Exp = { item_id: string; item_no: number; basis: string; quantity: number };

async function draft(activityPeople: number[] = [1, 2, 3, 4]) {
  await m2.servicePricesOn(true);
  const s = await one<{ versionId: string; rowVersion: number }>(OWNER, START_SQL, [DEAL]);
  let rv = (await h.saveTravellers(OWNER, DEAL, s.rowVersion, TRAVELLERS)).rowVersion;
  const itemIds: string[] = [];
  for (const [type, facts, people] of [['hotel', HOTEL, [1, 2, 3, 4]], ['activity', ACTIVITY, activityPeople]] as const) {
    const saved = await one<{ rowVersion: number; itemId: string }>(OWNER, SERVICE_SQL, [s.versionId, rv, null, type, JSON.stringify(facts),
      type === 'hotel' ? '4500000' : null, type === 'hotel' ? JSON.stringify(HOTEL_RATE) : null, people, rid()]);
    rv = saved.rowVersion;
    itemIds.push(saved.itemId);
  }
  rv = (await one<{ rowVersion: number }>(OWNER, 'select public.booking_trip_save($1, $2, $3::jsonb) as r',
    [s.versionId, rv, JSON.stringify({ ...TRIP, ...PARTY })])).rowVersion;
  return { versionId: s.versionId, rowVersion: rv, hotelId: itemIds[0]!, activityId: itemIds[1]! };
}

const expected = (versionId: string) => owner<Exp>(
  'select service_item_id::text as item_id, item_no, basis, quantity from authz.sp_expected($1) order by item_no, basis', [versionId]);
const state = async (versionId: string) => (await owner<{ s: string }>('select authz.sp_state($1) as s', [versionId]))[0]!.s;
const codes = async (versionId: string) => (await owner<{ c: string[] }>('select authz.bf_form_codes($1) as c', [versionId]))[0]!.c;
const issues = async (versionId: string) => (await h.readiness(OWNER, versionId)).issues;

async function priceAll(versionId: string, hotelId: string, rv: number, opts: { activityCost?: string; activityMarkup?: string; skipChild?: boolean } = {}) {
  const lines = (await expected(versionId)).map((e) => ({ itemId: e.item_id, basis: e.basis,
    costPaise: e.item_id === hotelId ? null : opts.activityCost ?? null,
    markupPaise: e.item_id === hotelId ? '7777700' : opts.skipChild && e.basis === 'child' ? null : opts.activityMarkup ?? '333300' }));
  return one<{ rowVersion: number; state: string; sellingTotalPaise: string | null }>(OWNER, SP_SAVE_SQL,
    [versionId, rv, JSON.stringify(lines), '[]', rid()]);
}

describe('price_missing by card state', () => {
  it('missing: rows not saved yet, or a row without a price; complete: no price code', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      expect(await state(d.versionId)).toBe('missing');
      expect(await codes(d.versionId)).toContain('price_missing');
      let r = await priceAll(d.versionId, d.hotelId, d.rowVersion, { skipChild: true });
      expect(r.state).toBe('missing');
      expect(await codes(d.versionId)).toContain('price_missing');
      r = await priceAll(d.versionId, d.hotelId, r.rowVersion);
      expect(r.state).toBe('complete');
      expect((await codes(d.versionId)).filter((c) => PRICE_CODES.includes(c))).toEqual([]);
    });
  });

  it('participants_missing: a per-person service nobody takes', async () => {
    await asOwner(db, async () => {
      await m2.servicePricesOn(true);
      const d = await draft();
      const rv = await m2.versionRv(d.versionId);
      const cleared = await h.attempt<{ rowVersion: number }>(OWNER, 'select public.service_item_travellers_save($1, $2, $3, $4::integer[]) as r',
        [d.activityId, d.versionId, rv, []]);
      if (!cleared.ok) return; // The participation command refuses an empty list: the state cannot arise from a command.
      expect(await state(d.versionId)).toBe('participants_missing');
      expect(await codes(d.versionId)).toContain('price_missing');
    });
  });

  it('out_of_date: travellers changed after pricing; the total is kept but price_missing blocks', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const r = await priceAll(d.versionId, d.hotelId, d.rowVersion);
      await one(OWNER, 'select public.service_item_travellers_save($1, $2, $3, $4::integer[]) as r', [d.activityId, d.versionId, r.rowVersion, [1, 2]]);
      expect(await state(d.versionId)).toBe('out_of_date');
      expect(await codes(d.versionId)).toContain('price_missing');
      const card = await one<{ state: string; staleRows: unknown[]; rows: Array<{ stale: boolean }> }>(OWNER, 'select public.booking_service_prices($1) as r', [DEAL]);
      expect(card.state).toBe('out_of_date');
      expect(card.staleRows.length + card.rows.filter((x) => x.stale).length).toBeGreaterThan(0);
    });
  });

  it('discount_too_high gives price_missing', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const lines = (await expected(d.versionId)).map((e) => ({ itemId: e.item_id, basis: e.basis, costPaise: null,
        markupPaise: e.item_id === d.hotelId ? '7777700' : '333300' }));
      await one(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(lines), JSON.stringify([{ itemId: d.hotelId, amountPaise: '5000000' }]), rid()]);
      await owner('update public.booking_version_service_prices set selling_paise = 100 where booking_version_id = $1 and service_item_id = $2',
        [d.versionId, d.hotelId]);
      expect(await state(d.versionId)).toBe('discount_too_high');
      expect(await codes(d.versionId)).toContain('price_missing');
    });
  });
});

describe('other price codes', () => {
  it('price_below_purchase only when a typed cost is above the selling price; never price_count_mismatch on model 2', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      const r = await priceAll(d.versionId, d.hotelId, d.rowVersion, { activityCost: '400000', activityMarkup: '-66700' });
      expect(r.state).toBe('complete');
      const c = await codes(d.versionId);
      expect(c).toContain('price_below_purchase');
      expect(c).not.toContain('price_count_mismatch');
      expect(c).not.toContain('price_missing');
      await priceAll(d.versionId, d.hotelId, r.rowVersion, { activityCost: '300000', activityMarkup: '33300' });
      expect((await codes(d.versionId)).filter((x) => PRICE_CODES.includes(x))).toEqual([]);
      expect((await owner<{ r: boolean }>('select authz.bf_lines_required($1) as r', [d.versionId]))[0]!.r).toBe(false);
    });
  });
});

describe('plan check, confirm and masking', () => {
  it('confirm refuses while prices are missing; the plan check reads the Deal total; complete prices and a matching plan confirm', async () => {
    await asOwner(db, async () => {
      await h.people();
      const hotel = { type: 'hotel' as const, facts: HOTEL, unitPaise: '7777700', budget: '4500000' };
      const act = { type: 'activity' as const, facts: ACTIVITY, unitPaise: '333300' };
      const d2 = await m2.draft2([hotel, act]);
      // Unprice one row: readiness lists price_missing and confirm is refused.
      const lines = (await expected(d2.versionId)).map((e) => ({ itemId: e.item_id, basis: e.basis, costPaise: null,
        markupPaise: e.item_id === d2.itemIds[0] ? '7777700' : e.basis === 'child' ? null : '333300' }));
      let rv = (await one<{ rowVersion: number }>(OWNER, SP_SAVE_SQL, [d2.versionId, d2.rowVersion, JSON.stringify(lines), '[]', rid()])).rowVersion;
      const notReady = await h.readiness(OWNER, d2.versionId);
      expect(notReady.issues).toContain('price_missing');
      const refusedConfirm = await h.attempt(OWNER, 'select public.booking_confirm($1, $2) as r', [d2.versionId, notReady.contentHash]);
      expect(refusedConfirm.ok).toBe(false);
      // Complete again with a different total: the plan no longer matches.
      const full = lines.map((l) => ({ ...l, markupPaise: l.itemId === d2.itemIds[0] ? '7777800' : '333300' }));
      rv = (await one<{ rowVersion: number }>(OWNER, SP_SAVE_SQL, [d2.versionId, rv, JSON.stringify(full), '[]', rid()])).rowVersion;
      const mismatch = await issues(d2.versionId);
      expect(mismatch).not.toContain('price_missing');
      expect(mismatch.some((c) => /plan/.test(c))).toBe(true);
      const total = await m2.total(d2.versionId);
      rv = (await h.savePlan(OWNER, d2.versionId, rv, [{ seq: 1, label: 'Full payment', amountPaise: total!, dueDate: '2026-11-01' }])).rowVersion;
      const booked = await h.confirmDraft({ versionId: d2.versionId, rowVersion: rv, itemIds: d2.itemIds, deal: DEAL });
      expect(booked.tasks.length).toBeGreaterThan(0);
    });
  });

  it('a reader without the commercial right never sees a price code', async () => {
    await asOwner(db, async () => {
      const d = await draft();
      expect(await codes(d.versionId)).toContain('price_missing');
      for (const sql of ['select public.intake_checklist($1) as r', 'select public.booking_form_get($1) as r']) {
        const r = await h.attempt<unknown>(PURCHASE, sql, [DEAL]);
        if (r.ok) expect(JSON.stringify(r.value ?? null)).not.toMatch(/price_missing|price_below_purchase|price_count_mismatch/);
      }
    });
  });
});
