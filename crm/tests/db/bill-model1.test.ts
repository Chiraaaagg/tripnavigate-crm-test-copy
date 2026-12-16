import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, DEAL, HOTEL_ITEM, REASON, SUPER, TRANSFER_ITEM, rid } from './acc-support';
import { SQL3, acc3Helpers } from './acc3-support';

/**
 * Issues batch 6 (bills, implementer B): bookings priced as one package
 * (model 1: every booking made before the switch service_prices, and every
 * booking while it is Off) under the bill engine (contract-batch6-billing.md
 * section 3 D9 and 7.1; migrations 20261221000510, 0610, 0630 and 0640).
 *
 *   - One bill group: the bill is the Deal total.
 *   - Several groups: the total is never split. No automatic draft, no hold,
 *     nothing in the retry list; the manual draft is not ready (servicePrice);
 *     the bill candidates are empty.
 *   - The bill reads never show a discount on a model 1 bill.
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
const { one, owner } = h;

const SQL = {
  setPilot: 'select public.admin_set_bill_pilot_branches($1, $2::uuid[], $3) as r',
  candidates: 'select authz.cdoc_bill_candidates($1) as r',
  documents: 'select public.deal_customer_documents($1) as r',
};
const SELLING = '9876501';

const model = async (versionId: string) => (await owner<{ m: number }>('select authz.sp_model($1) as m', [versionId]))[0]!.m;
const state = async (versionId: string) => (await owner<{ s: string }>('select authz.bill_price_state($1, true) as s', [versionId]))[0]!.s;
const invoices = () => owner<{ id: string; status: string; total_paise: string; hold_reasons: string[] }>(
  `select id, status, total_paise::text, hold_reasons from public.customer_documents where deal_id = $1 and kind = 'invoice' order by created_at`, [DEAL]);
const groups = () => owner<{ id: string; svc_code: string }>('select id, svc_code from public.deal_bill_groups where deal_id = $1 order by group_no', [DEAL]);

async function pilotOn(): Promise<void> {
  const [d] = await owner<{ e: string; b: string }>('select legal_entity_id as e, branch_id as b from public.deals where id = $1', [DEAL]);
  await one(SUPER, SQL.setPilot, [d!.e, [d!.b], REASON]);
}

describe('model 1, one bill group', () => {
  it('the bill is the Deal total (automatic draft ready, no hold)', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, false);
      await pilotOn();
      const b = await h.approvedBooking(DEAL, { items: [HOTEL_ITEM], selling: SELLING });
      expect(await model(b.versionId)).toBe(1);
      expect(await state(b.versionId)).toBe('not_needed');
      const [inv] = await invoices();
      expect(inv).toMatchObject({ status: 'draft', total_paise: SELLING, hold_reasons: [] });
      const [discount] = await owner<{ d: string }>(
        `select authz.bill_group_discount(bill_group_id, basis_version_id)::text as d from public.customer_documents where id = $1`, [inv!.id]);
      expect(discount!.d).toBe('0');
    });
  });
});

describe('model 1, several bill groups: never split', () => {
  it('no automatic draft, no hold, nothing pending; the manual draft is not ready (servicePrice); no candidates', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, true);
      await pilotOn();
      // Two hotel bookings: two hotel groups (each hotel billed alone).
      const b = await h.approvedBooking(DEAL, { items: [HOTEL_ITEM, HOTEL_ITEM], selling: SELLING });
      expect(await model(b.versionId)).toBe(1);
      const gs = await groups();
      expect(gs.map((g) => g.svc_code)).toEqual(['HTL', 'HTL']);
      expect(await state(b.versionId)).toBe('not_priced_per_service');
      const lines = await owner<{ total_paise: string | null }>('select total_paise::text from authz.bill_price_lines($1, true)', [b.versionId]);
      expect(lines.map((l) => l.total_paise)).toEqual([null, null]);

      expect(await invoices()).toEqual([]);
      await owner(SQL3.autoRun, [DEAL, 'inv_on_approval']);
      expect(await invoices()).toEqual([]);
      expect((await h.pending()).filter((p) => p.deal_id === DEAL)).toEqual([]);
      for (const g of gs) {
        await h.refusedHint(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: g.id }), rid()], 'not_ready', /servicePrice/, '55000');
      }
      expect((await owner<{ r: unknown }>(SQL.candidates, [DEAL]))[0]!.r).toEqual([]);
      const read = await one<{ candidates: { bills: unknown[] } }>(ACC, SQL.documents, [DEAL]);
      expect(read.candidates.bills).toEqual([]);
    });
  });

  it('a package with a hotel and a transfer is one group: billed as the Deal total, as before', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await pilotOn();
      const b = await h.approvedBooking(DEAL, { items: [HOTEL_ITEM, TRANSFER_ITEM], selling: SELLING });
      expect((await groups()).map((g) => g.svc_code)).toEqual(['PKG']);
      const [g] = await groups();
      const d = await one<{ documentId: string }>(ACC, SQL3.docDraft, [DEAL, 'invoice', JSON.stringify({ billGroupId: g!.id }), rid()]);
      const [doc] = await owner<{ total: string }>('select total_paise::text as total from public.customer_documents where id = $1', [d.documentId]);
      expect(doc!.total).toBe(SELLING);
      void b;
    });
  });
});
