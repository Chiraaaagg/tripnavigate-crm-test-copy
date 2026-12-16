import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACTIVITY, HOTEL, TRANSFER } from './b1-support';
import { ACC, DEAL, MANAGER, OWNER, PURCHASE, REASON, SALES_B, SUPER, rid } from './acc-support';
import { SQL3, acc3Helpers } from './acc3-support';
import { type PricedItem, model2Helpers, sumPaise } from '../fixtures/billing/model2';

/**
 * Issues batch 6 (bills, implementer B): discounts on bills (contract-batch6-
 * billing.md sections 3 D13 and D14, 7.1; migrations 20261221000510, 0610 and
 * 0750).
 *
 *   - A discount lowers only the bill of its service's group: the service's
 *     own bill, or the package bill for a service inside the package. The
 *     other bills are unchanged, and the bills still add up to the Deal total.
 *   - The staff bill reads carry discountPaise ("Includes a discount of ...")
 *     only for the viewers who get totalPaise; desks get nothing.
 *   - The printed content carries the net total and no discount line
 *     (template cdoc-2).
 *   - The Deal total (dues and the plan check) is the net total.
 *
 * Every scenario runs inside ONE rolled-back owner transaction. Synthetic data only.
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
  summary: 'select public.deal_bill_summary($1) as r',
};

const HOTEL_TWO = { ...HOTEL, hotelName: 'Synthetic Hotel Two' };
const DISCOUNT = '777701';

type Line = { group_key: string; item_ids: string[]; total_paise: string | null };
const lines = (versionId: string) => owner<Line>(
  'select group_key, item_ids::text[] as item_ids, total_paise::text from authz.bill_price_lines($1) order by group_key', [versionId]);
const gross = async (versionId: string, itemId: string) =>
  (await owner<{ g: string | null }>('select authz.sp_item_gross($1, $2)::text as g', [versionId, itemId]))[0]!.g;
const commercials = async (versionId: string) =>
  (await owner<{ t: string | null }>('select selling_total_paise::text as t from public.booking_version_commercials where version_id = $1', [versionId]))[0]?.t ?? null;

async function pilotOn(): Promise<void> {
  const [d] = await owner<{ e: string; b: string }>('select legal_entity_id as e, branch_id as b from public.deals where id = $1', [DEAL]);
  await one(SUPER, SQL.setPilot, [d!.e, [d!.b], REASON]);
}

describe('a discount lowers only its own bill', () => {
  it('two hotels billed alone: the discounted hotel bill is gross less the discount; the other is unchanged; the sum is the Deal total', async () => {
    await asOwner(db, async () => {
      const items: PricedItem[] = [
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700', discountPaise: DISCOUNT },
        { type: 'hotel', facts: HOTEL_TWO, unitPaise: '3333301' },
      ];
      const d = await m2.draft2(items);
      const ls = await lines(d.versionId);
      const a = ls.find((l) => l.item_ids[0] === d.itemIds[0])!;
      const b = ls.find((l) => l.item_ids[0] === d.itemIds[1])!;
      expect(a.total_paise).toBe((BigInt((await gross(d.versionId, d.itemIds[0]!))!) - BigInt(DISCOUNT)).toString());
      expect(b.total_paise).toBe(await gross(d.versionId, d.itemIds[1]!));
      expect(sumPaise([a.total_paise, b.total_paise])).toBe(d.totalPaise);
      // The Deal total (what dues and the plan check read) is the net total.
      expect(await commercials(d.versionId)).toBe(d.totalPaise);
    });
  });

  it('a discount on the transfer inside the package lowers the package bill only', async () => {
    await asOwner(db, async () => {
      const items: PricedItem[] = [
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700' },
        { type: 'transfer', facts: TRANSFER, unitPaise: '1111100', discountPaise: DISCOUNT },
        { type: 'activity', facts: ACTIVITY, unitPaise: '222201' },
      ];
      const d = await m2.draft2(items);
      const [pkg] = await lines(d.versionId);
      expect(pkg).toMatchObject({ group_key: 'PKG' });
      const grossSum = sumPaise(await Promise.all(d.itemIds.map((id) => gross(d.versionId, id))));
      expect(pkg!.total_paise).toBe((BigInt(grossSum) - BigInt(DISCOUNT)).toString());
      expect(pkg!.total_paise).toBe(d.totalPaise);
    });
  });
});

describe('bills, reads and the printed content', () => {
  it('the released bill: net total, no discount line in the content; discountPaise for Accounts, Manager and Sales; desks get nothing', async () => {
    await asOwner(db, async () => {
      await h.docsOn();
      await pilotOn();
      const b = await m2.approved2([
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700', discountPaise: DISCOUNT },
        { type: 'hotel', facts: HOTEL_TWO, unitPaise: '3333301' },
      ]);
      const groups = await owner<{ group_id: string; total_paise: string }>(
        'select group_id, total_paise::text from authz.cdoc_group_totals($1, $2)', [DEAL, b.versionId]);
      expect(sumPaise(groups.map((g) => g.total_paise))).toBe(b.totalPaise);
      const released: Record<string, string> = {};
      for (const g of groups) {
        const d = await one<{ documentId: string; rowVersion: number; contentSha256: string }>(ACC, SQL3.docDraft,
          [DEAL, 'invoice', JSON.stringify({ billGroupId: g.group_id }), rid()]);
        await one(ACC, SQL3.docRelease, [d.documentId, d.rowVersion, d.contentSha256, rid()]);
        released[d.documentId] = g.total_paise;
        const [doc] = await owner<{ c: Record<string, unknown>; total: string }>(
          'select content as c, total_paise::text as total from public.customer_documents where id = $1', [d.documentId]);
        expect(doc!.total).toBe(g.total_paise);
        expect(String(doc!.c.totalPaise)).toBe(g.total_paise);
        // D14: the printed bill shows the net total only; no discount line and no gross amount.
        expect(JSON.stringify(doc!.c)).not.toMatch(/discount/i);
        expect(JSON.stringify(doc!.c)).not.toContain(DISCOUNT);
      }
      type Summary = { billedPaise: string; bills: Array<{ documentId: string; totalPaise: string; discountPaise: string }> };
      const acc = await one<Summary>(ACC, SQL.summary, [DEAL]);
      expect(acc.billedPaise).toBe(b.totalPaise);
      const discounted = acc.bills.find((x) => x.discountPaise !== '0')!;
      expect(discounted).toBeDefined();
      expect(discounted.discountPaise).toBe(DISCOUNT);
      expect(acc.bills.filter((x) => x.discountPaise === '0')).toHaveLength(1);
      for (const x of acc.bills) expect(x.totalPaise).toBe(released[x.documentId]);
      for (const actor of [MANAGER, OWNER]) {
        const s = await one<Summary>(actor, SQL.summary, [DEAL]);
        expect(s.bills.map((x) => x.discountPaise).sort(), String(actor.userId)).toEqual(['0', DISCOUNT].sort());
      }
      for (const actor of [PURCHASE, SALES_B]) expect(await one(actor, SQL.summary, [DEAL]), String(actor.userId)).toBeNull();
    });
  });

  it('the audit rows of the bill commands carry no discount amount', async () => {
    await asOwner(db, async () => {
      await h.docsOn();
      await pilotOn();
      const from = await h.lastAuditId();
      const b = await m2.approved2([
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700', discountPaise: DISCOUNT },
        { type: 'hotel', facts: HOTEL_TWO, unitPaise: '3333301' },
      ]);
      for (const g of await owner<{ group_id: string }>('select group_id from authz.cdoc_group_totals($1, $2)', [DEAL, b.versionId])) {
        await one(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: g.group_id }), rid()]);
      }
      const rows = (await h.auditsSince(from)).filter((r) => /customer_document|bill/.test(r.action));
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) h.expectNoAmountIn(r.details, [DISCOUNT], r.action);
    });
  });
});
