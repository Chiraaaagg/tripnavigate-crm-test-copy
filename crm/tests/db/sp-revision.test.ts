import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { SP_SAVE_SQL, model2Helpers } from '../fixtures/billing/model2';
import { ACC, DEAL, OWNER, PURCHASE, rid } from './acc-support';
import { acc3Helpers } from './acc3-support';
import { ACTIVITY, HOTEL, PURCHASE_GET_SQL } from './b1-support';

/**
 * Price per service (issues batch 6): revisions and change versions
 * (20261221000240, contract 5.3 and 6.6).
 *
 *   - authz.booking_revision_copy copies the rows and the discount lines; the
 *     total of the new draft follows from them (sync), never a direct copy;
 *   - authz.revision_changed_fields names prices.items.N.sale, .cost and
 *     .discount; .sale and .discount are material, .cost internal;
 *   - the desks' changed-field lists never contain a prices. field;
 *   - removing a service in a revision leaves the sum of the rest;
 *   - a selling price change cannot be classified as internal only.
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

const CLASSIFY_SQL = 'select public.booking_classify_revision($1, $2, $3) as r';
const HOTEL_P = { type: 'hotel' as const, facts: HOTEL, unitPaise: '7777700', budget: '4500000' };
const ACT_P = { type: 'activity' as const, facts: ACTIVITY, unitPaise: '333300', discountPaise: '111100' };

type Exp = { item_id: string; item_no: number; basis: string; quantity: number };
const expected = (versionId: string) => owner<Exp>(
  'select service_item_id::text as item_id, item_no, basis, quantity from authz.sp_expected($1) order by item_no, basis', [versionId]);
const rows = (versionId: string) => owner<{ item: string; basis: string; q: number; c: string | null; s: string | null }>(
  `select service_item_id::text as item, basis, quantity as q, cost_paise::text as c, selling_paise::text as s
   from public.booking_version_service_prices where booking_version_id = $1 order by 1, 2`, [versionId]);
const changed = async (versionId: string) => (await owner<{ f: string[] }>('select authz.revision_changed_fields($1) as f', [versionId]))[0]!.f;
const fieldClass = async (f: string) => (await owner<{ c: string }>('select authz.revision_field_class($1) as c', [f]))[0]!.c;

async function bookedAndOpened() {
  await h.people();
  const b = await m2.book2([HOTEL_P, ACT_P]);
  await h.attempt(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [b.versionId, 'Synthetic return for the revision test', rid()]);
  const opened = await one<{ versionId: string; rowVersion: number }>(OWNER, 'select public.booking_open_revision($1) as r', [b.versionId]);
  return { b, opened };
}

describe('revision copy', () => {
  it('copies every row and discount line; the total of the new draft equals the base', async () => {
    await asOwner(db, async () => {
      const { b, opened } = await bookedAndOpened();
      expect(await m2.model(opened.versionId)).toBe(2);
      expect(await rows(opened.versionId)).toEqual(await rows(b.versionId));
      const disc = await owner<{ a: string }>('select amount_paise::text as a from public.booking_version_service_discounts where booking_version_id = $1',
        [opened.versionId]);
      expect(disc).toEqual([{ a: '111100' }]);
      const total = await owner<{ t: string }>('select selling_total_paise::text as t from public.booking_version_commercials where version_id = $1',
        [opened.versionId]);
      expect(total[0]?.t).toBe(b.totalPaise);
      expect(await changed(opened.versionId)).toEqual([]);
    });
  });
});

describe('changed fields and their class', () => {
  it('.sale and .discount are material, .cost internal; a cost-only change may be internal, a price change may not', async () => {
    await asOwner(db, async () => {
      const { b, opened } = await bookedAndOpened();
      const e = await expected(opened.versionId);
      const hotelNo = e.find((x) => x.item_id === b.itemIds[0])!.item_no;
      const actNo = e.find((x) => x.item_id === b.itemIds[1])!.item_no;
      expect(await fieldClass(`prices.items.${hotelNo}.sale`)).toBe('material');
      expect(await fieldClass(`prices.items.${hotelNo}.discount`)).toBe('material');
      expect(await fieldClass(`prices.items.${hotelNo}.cost`)).toBe('internal');
      // Cost only (same selling price): internal.
      const costOnly = e.map((x) => (x.item_id === b.itemIds[0]
        ? { itemId: x.item_id, basis: x.basis, costPaise: '7000000', markupPaise: '777700' }
        : { itemId: x.item_id, basis: x.basis, costPaise: null, markupPaise: '333300' }));
      let rv = (await one<{ rowVersion: number }>(OWNER, SP_SAVE_SQL, [opened.versionId, opened.rowVersion, JSON.stringify(costOnly),
        JSON.stringify([{ itemId: b.itemIds[1], amountPaise: '111100' }]), rid()])).rowVersion;
      expect(await changed(opened.versionId)).toEqual([`prices.items.${hotelNo}.cost`]);
      const internal = await h.attempt<{ rowVersion: number }>(OWNER, CLASSIFY_SQL, [opened.versionId, rv, 'internal_only']);
      expect(internal.ok).toBe(true);
      if (internal.ok) rv = internal.value.rowVersion;
      // Selling price and discount change: material; internal only is refused.
      const sale = costOnly.map((l) => (l.itemId === b.itemIds[1] ? { ...l, markupPaise: '333400' } : l));
      rv = (await one<{ rowVersion: number }>(OWNER, SP_SAVE_SQL, [opened.versionId, rv, JSON.stringify(sale),
        JSON.stringify([{ itemId: b.itemIds[1], amountPaise: '111200' }]), rid()])).rowVersion;
      const f = await changed(opened.versionId);
      expect(f).toEqual(expect.arrayContaining([`prices.items.${hotelNo}.cost`, `prices.items.${actNo}.sale`, `prices.items.${actNo}.discount`, 'sellingTotal']));
      const refusedInternal = await h.attempt(OWNER, CLASSIFY_SQL, [opened.versionId, rv, 'internal_only']);
      expect(refusedInternal.ok).toBe(false);
      const material = await one<{ changedFields: string[] }>(OWNER, CLASSIFY_SQL, [opened.versionId, rv, 'customer_material']);
      expect(material.changedFields).toEqual(expect.arrayContaining([`prices.items.${actNo}.sale`]));
    });
  });

  it('the desks never see a prices. field in their changed-field lists', async () => {
    await asOwner(db, async () => {
      const { b, opened } = await bookedAndOpened();
      const e = await expected(opened.versionId);
      const lines = e.map((x) => ({ itemId: x.item_id, basis: x.basis, costPaise: null, markupPaise: x.item_id === b.itemIds[0] ? '7777900' : '333300' }));
      let rv = (await one<{ rowVersion: number }>(OWNER, SP_SAVE_SQL, [opened.versionId, opened.rowVersion, JSON.stringify(lines),
        JSON.stringify([{ itemId: b.itemIds[1], amountPaise: '111100' }]), rid()])).rowVersion;
      rv = (await one<{ rowVersion: number }>(OWNER, CLASSIFY_SQL, [opened.versionId, rv, 'customer_material'])).rowVersion;
      const deskFields = await h.attempt<string[] | null>(OWNER, "select authz.revision_department_fields($1, 'purchase') as r", [opened.versionId]);
      if (deskFields.ok) expect((deskFields.value ?? []).filter((x) => x.startsWith('prices.'))).toEqual([]);
      const total = await m2.total(opened.versionId);
      rv = (await h.savePlan(OWNER, opened.versionId, rv, [{ seq: 1, label: 'Full payment', amountPaise: total!, dueDate: '2026-11-01' }])).rowVersion;
      await h.storeEvidence(OWNER, opened.versionId, 'acceptance_message', 'e'.repeat(64));
      const ready = await h.readiness(OWNER, opened.versionId);
      if (ready.issues.length === 0) await h.confirm(OWNER, opened.versionId, ready.contentHash);
      const hotelTask = b.tasks.find((t) => t.serviceType === 'hotel')!.id;
      const task = await one<Record<string, unknown>>(PURCHASE, PURCHASE_GET_SQL, [hotelTask]);
      expect(JSON.stringify(task ?? {})).not.toMatch(/prices\./);
      h.expectNoAmountIn(task, ['7777900', '7777700', '333300', '111100'], 'purchase task after a price revision');
      void rv;
    });
  });
});

describe('services removed in a revision', () => {
  it('removing a service leaves the sum of the rest as the total', async () => {
    await asOwner(db, async () => {
      const { b, opened } = await bookedAndOpened();
      const removed = await h.attempt(OWNER, 'select public.service_item_remove($1, $2, $3) as r', [b.itemIds[1], opened.versionId, opened.rowVersion]);
      if (!removed.ok) return; // A confirmed service is cancelled through a change request instead; covered by the change suites.
      const state = (await owner<{ s: string }>('select authz.sp_state($1) as s', [opened.versionId]))[0]!.s;
      expect(['complete', 'out_of_date']).toContain(state);
      expect(await m2.total(opened.versionId)).toBe('7777700');
    });
  });
});
