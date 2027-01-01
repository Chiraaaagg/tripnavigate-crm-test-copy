import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACTIVITY, HOTEL, TRANSFER } from './b1-support';
import { ACC, DEAL, OWNER, REASON, SUPER, rid } from './acc-support';
import { SQL3, acc3Helpers } from './acc3-support';
import { LEG_JDH_DEL, typedFlight } from './flight-support';
import { type PricedItem, model2Helpers, sumPaise } from '../fixtures/billing/model2';

/**
 * Issues batch 6 (bills, implementer B): bill totals from the per-service
 * selling lines (contract-batch6-billing.md section 7.1; migrations
 * 20261221000510 and 0610).
 *
 *   - A group's bill total = the sum of its member services' selling lines
 *     less their discounts (authz.sp_item_net).
 *   - The bills of a Deal add up to the Deal total (property test over
 *     random line sets, exact whole paise).
 *   - The package bill holds its hotels, transfers and activities.
 *   - A revision that changes one service's price changes that bill only.
 *
 * Every scenario runs inside ONE rolled-back owner transaction. Synthetic data
 * only; amounts are unmistakable synthetic values.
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

const SQL = {
  setPilot: 'select public.admin_set_bill_pilot_branches($1, $2::uuid[], $3) as r',
  sync: 'select count(*) as r from (select authz.bill_groups_sync($1::uuid)) x',
};

const HOTEL_TWO = { ...HOTEL, hotelName: 'Synthetic Hotel Two' };
const FLIGHT = typedFlight([LEG_JDH_DEL]);

type Line = { group_key: string; group_kind: string; item_ids: string[]; total_paise: string | null };
const lines = (versionId: string, persisted = false) => owner<Line>(
  'select group_key, group_kind, item_ids::text[] as item_ids, total_paise::text from authz.bill_price_lines($1, $2) order by group_key',
  [versionId, persisted]);
const totals = (versionId: string) => owner<{ group_id: string; total_paise: string; hold_code: string | null }>(
  'select group_id, total_paise::text, hold_code from authz.cdoc_group_totals($1, $2)', [DEAL, versionId]);
const shape = (key: string) => key.replace(/:[0-9a-f-]{36}$/, ':item');

async function pilotOn(): Promise<void> {
  const [d] = await owner<{ e: string; b: string }>('select legal_entity_id as e, branch_id as b from public.deals where id = $1', [DEAL]);
  await one(SUPER, SQL.setPilot, [d!.e, [d!.b], REASON]);
}

/** Deterministic pseudo-random generator (no flaky runs). */
function prng(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

describe('group totals are the sums of their member lines', () => {
  it('two hotels billed alone: each bill is its hotel net; together they are the Deal total', async () => {
    await asOwner(db, async () => {
      const items: PricedItem[] = [
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700' },
        { type: 'hotel', facts: HOTEL_TWO, unitPaise: '3333301' },
      ];
      const d = await m2.draft2(items);
      const ls = await lines(d.versionId);
      expect(ls.map((l) => shape(l.group_key))).toEqual(['HTL:item', 'HTL:item']);
      for (const l of ls) {
        expect(l.item_ids).toHaveLength(1);
        expect(l.total_paise).toBe(await m2.net(d.versionId, l.item_ids[0]!));
      }
      expect(sumPaise(ls.map((l) => l.total_paise))).toBe(d.totalPaise);
      expect((await owner<{ s: string }>('select authz.bill_price_state($1) as s', [d.versionId]))[0]!.s).toBe('complete');
    });
  });

  it('the package bill holds its hotel, transfer and activity; the flight is its own bill; the bills add up to the Deal total', async () => {
    await asOwner(db, async () => {
      const items: PricedItem[] = [
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700' },
        { type: 'transfer', facts: TRANSFER, unitPaise: '1111100' },
        { type: 'activity', facts: ACTIVITY, unitPaise: '222201' },
        { type: 'flight', facts: FLIGHT, unitPaise: '555503', budget: '3000000' },
      ];
      const d = await m2.draft2(items);
      const ls = await lines(d.versionId);
      const pkg = ls.find((l) => l.group_key === 'PKG')!;
      const flt = ls.find((l) => l.group_key === 'FLT')!;
      expect(ls).toHaveLength(2);
      expect([...pkg.item_ids].sort()).toEqual([d.itemIds[0], d.itemIds[1], d.itemIds[2]].sort());
      const nets = await Promise.all(d.itemIds.map((id) => m2.net(d.versionId, id)));
      expect(pkg.total_paise).toBe(sumPaise(nets.slice(0, 3)));
      expect(flt.total_paise).toBe(nets[3]);
      expect(sumPaise([pkg.total_paise, flt.total_paise])).toBe(d.totalPaise);
    });
  });

  it('property: for random line sets the bills always add up to the Deal total, in whole paise, never negative', async () => {
    await asOwner(db, async () => {
      const items: PricedItem[] = [
        { type: 'hotel', facts: HOTEL, unitPaise: '100' },
        { type: 'hotel', facts: HOTEL_TWO, unitPaise: '100' },
        { type: 'hotel', facts: { ...HOTEL, hotelName: 'Synthetic Hotel Three' }, unitPaise: '100' },
      ];
      const d = await m2.draft2(items);
      const rnd = prng(20261217);
      for (let run = 0; run < 12; run += 1) {
        const priced = items.map((it) => ({ ...it, unitPaise: String(1 + Math.floor(rnd() * 99_999_999)) }));
        await m2.savePrices(OWNER, d.versionId, d.itemIds, priced);
        const ls = await lines(d.versionId);
        const total = await m2.total(d.versionId);
        expect(total, `run ${run}`).not.toBeNull();
        for (const l of ls) {
          expect(l.total_paise, `run ${run}`).toMatch(/^\d+$/);
          expect(BigInt(l.total_paise!) >= 0n, `run ${run}`).toBe(true);
        }
        expect(sumPaise(ls.map((l) => l.total_paise)), `run ${run}`).toBe(total);
        expect(ls.map((l) => l.total_paise), `run ${run}`).toEqual(
          await Promise.all(ls.map((l) => m2.net(d.versionId, l.item_ids[0]!))));
      }
    });
  });

  it('a service without a price: its bill has no total and the state is service_price_missing (no prices_do_not_add_up)', async () => {
    await asOwner(db, async () => {
      const items: PricedItem[] = [
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700' },
        { type: 'hotel', facts: HOTEL_TWO, unitPaise: '3333301' },
      ];
      const d = await m2.draft2(items);
      // Clear the second hotel's price (both amounts null: not priced yet).
      const expected = await owner<{ item_id: string; basis: string }>(
        'select service_item_id::text as item_id, basis from authz.sp_expected($1)', [d.versionId]);
      await one(OWNER, 'select public.booking_service_prices_save($1, $2, $3::jsonb, $4::jsonb, $5) as r', [d.versionId, await m2.versionRv(d.versionId),
        JSON.stringify(expected.map((e) => ({ itemId: e.item_id, basis: e.basis, costPaise: null,
          markupPaise: e.item_id === d.itemIds[0] ? '7777700' : null }))), '[]', rid()]);
      const ls = await lines(d.versionId);
      expect(ls.find((l) => l.item_ids[0] === d.itemIds[1])!.total_paise).toBeNull();
      expect(ls.find((l) => l.item_ids[0] === d.itemIds[0])!.total_paise).toBe('7777700');
      expect((await owner<{ s: string }>('select authz.bill_price_state($1) as s', [d.versionId]))[0]!.s).toBe('service_price_missing');
    });
  });
});

describe('bills drafted from the lines', () => {
  it('Accounts drafts one bill per group; each bill total is its group total and the printed content carries it', async () => {
    await asOwner(db, async () => {
      await h.docsOn();
      await pilotOn();
      const b = await m2.approved2([
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700' },
        { type: 'hotel', facts: HOTEL_TWO, unitPaise: '3333301' },
      ]);
      const t = await totals(b.versionId);
      expect(t).toHaveLength(2);
      for (const g of t) expect(g.hold_code, g.group_id).toBeNull();
      expect(sumPaise(t.map((g) => g.total_paise))).toBe(b.totalPaise);
      for (const g of t) {
        const d = await one<{ documentId: string }>(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: g.group_id }), rid()]);
        const [doc] = await owner<{ total: string; content_total: string; schema: string }>(
          `select total_paise::text as total, content ->> 'totalPaise' as content_total, content ->> 'schema' as schema
           from public.customer_documents where id = $1`, [d.documentId]);
        expect(doc).toEqual({ total: g.total_paise, content_total: g.total_paise, schema: 'cdoc-2' });
      }
    });
  });

  it('automatic bills: one ready draft per group at approval, no hold, totals adding up to the Deal total', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, true);
      await pilotOn();
      const b = await m2.approved2([
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700' },
        { type: 'hotel', facts: HOTEL_TWO, unitPaise: '3333301' },
      ]);
      const docs = (await h.documents()).filter((x) => x.kind === 'invoice');
      expect(docs).toHaveLength(2);
      for (const x of docs) expect(x).toMatchObject({ status: 'draft', auto_state: 'ready', hold_reasons: [] });
      expect(sumPaise(docs.map((x) => x.total_paise))).toBe(b.totalPaise);
    });
  });
});

describe('a revision changes the right bill only', () => {
  it('re-pricing one hotel in a revision moves that hotel bill; the other bill stays the same', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      const items: PricedItem[] = [
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700' },
        { type: 'hotel', facts: HOTEL_TWO, unitPaise: '3333301' },
      ];
      const b = await m2.book2(items);
      await owner(SQL.sync, [b.versionId]);
      const before = await lines(b.versionId, true);
      const revised = await h.revise(b.versionId, async (versionId, rowVersion) => {
        expect(await m2.model(versionId), 'a revision inherits model 2').toBe(2);
        let rv = await m2.savePrices(OWNER, versionId, b.itemIds, [items[0]!, { ...items[1]!, unitPaise: '4444402' }], rowVersion);
        const total = await m2.total(versionId);
        rv = (await h.savePlan(OWNER, versionId, rv, [{ seq: 1, label: 'Full payment', amountPaise: total, dueDate: '2026-11-01' }])).rowVersion;
        return rv;
      });
      await owner(SQL.sync, [revised]);
      const after = await lines(revised, true);
      const byItem = (ls: Line[], item: string) => ls.find((l) => l.item_ids.includes(item))!;
      expect(byItem(after, b.itemIds[0]!).total_paise).toBe(byItem(before, b.itemIds[0]!).total_paise);
      expect(byItem(after, b.itemIds[1]!).total_paise).not.toBe(byItem(before, b.itemIds[1]!).total_paise);
      expect(byItem(after, b.itemIds[1]!).total_paise).toBe(await m2.net(revised, b.itemIds[1]!));
      expect(sumPaise(after.map((l) => l.total_paise))).toBe(await m2.total(revised));
    });
  });
});
