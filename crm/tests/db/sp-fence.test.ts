import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { SP_SAVE_SQL, model2Helpers } from '../fixtures/billing/model2';
import { DEAL, OWNER, PURCHASE, SALES_B, SUPER, rid } from './acc-support';
import { FLIGHT_J, VISA_J2 } from './acc2c-support';
import { acc3Helpers } from './acc3-support';
import { ACTIVITY, HOTEL, allKeys } from './b1-support';

/**
 * Price per service and hotel vouchers (issues batch 6, contract 13.5): Purchase,
 * Flight and the Visa desk never see selling prices, markups or discounts;
 * neither do Super Admin and a Sales person who does not own the Deal.
 *
 *   1. booking_service_prices and deal_hotel_vouchers return null for them;
 *      booking_service_prices_save and deal_hotel_voucher_send refuse
 *      not_authorized;
 *   2. a sweep over the desk reads of a Deal with model 2 rows and a discount:
 *      no price key and none of the synthetic amounts;
 *   3. no API role holds a privilege on the two tables;
 *   4. audit rows and error hints of the new commands carry no amount.
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic amounts
 * are unmistakable (7,777,700 / 333,300 / 1,111,100 / 6,666,600 paise).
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
const { one, owner, refused } = h;

const AMOUNTS = ['7777700', '333300', '1111100', '6666600'];
// costPaise is left out: a desk may see its own purchase cost (e.g. a cancellation charge).
const PRICE_KEYS = ['markupPaise', 'sellingPaise', 'lineTotalPaise', 'sellingTotalPaise', 'suggestedCostPaise', 'discounts',
  'discountPaise', 'discountTotalPaise', 'grossTotalPaise'];
const OUTSIDERS: Array<[string, Actor]> = [['Purchase', PURCHASE], ['Flight', FLIGHT_J], ['Visa desk', VISA_J2], ['Super Admin', SUPER],
  ['other Sales', SALES_B]];

async function booked() {
  await h.people();
  const b = await m2.book2([
    { type: 'hotel', facts: HOTEL, unitPaise: '7777700', budget: '4500000', discountPaise: '1111100' },
    { type: 'activity', facts: ACTIVITY, unitPaise: '333300' },
  ]);
  return b;
}

describe('fence 1: the reads and commands refuse every outsider', () => {
  it('booking_service_prices and deal_hotel_vouchers are null; the save and the send refuse not_authorized', async () => {
    await asOwner(db, async () => {
      const b = await booked();
      expect(await one(OWNER, 'select public.booking_service_prices($1) as r', [DEAL])).toMatchObject({ model: 2 });
      // The save is tried on the confirmed version: an outsider is refused before any state check.
      for (const [name, actor] of OUTSIDERS) {
        expect(await one(actor, 'select public.booking_service_prices($1) as r', [DEAL]), name).toBeNull();
        expect(await one(actor, 'select public.deal_hotel_vouchers($1) as r', [DEAL]), name).toBeNull();
        await refused(actor, SP_SAVE_SQL, [b.versionId, 1, '[]', '[]', rid()], 'not_authorized', '42501');
        await refused(actor, 'select public.deal_hotel_voucher_send($1, $2::uuid[], $3) as r', [DEAL, [rid()], rid()], 'not_authorized', '42501');
      }
    });
  });
});

describe('fence 2: desk reads carry no price key and no synthetic amount', () => {
  it('purchase, flight and visa task reads, the booking form, the checklist and the history', async () => {
    await asOwner(db, async () => {
      const b = await booked();
      const hotelTask = b.tasks.find((t) => t.serviceType === 'hotel')?.id ?? null;
      const reads: Array<[string, unknown[]]> = [
        ['select public.booking_form_get($1) as r', [DEAL]],
        ['select public.intake_checklist($1) as r', [DEAL]],
        ['select public.booking_version_history($1) as r', [DEAL]],
        ['select public.deal_services($1) as r', [DEAL]],
        ...(hotelTask ? [['select public.purchase_task_get($1) as r', [hotelTask]] as [string, unknown[]],
          ['select public.task_customer_files($1) as r', [hotelTask]] as [string, unknown[]],
          ['select public.task_customer_message_status($1) as r', [hotelTask]] as [string, unknown[]]] : []),
      ];
      let checked = 0;
      for (const [name, actor] of OUTSIDERS) {
        for (const [sql, params] of reads) {
          const r = await h.attempt<unknown>(actor, sql, params);
          if (!r.ok || r.value === null) continue;
          checked += 1;
          const keys = [...allKeys(r.value)];
          expect(keys.filter((k) => PRICE_KEYS.includes(k)), `${name}: ${sql}`).toEqual([]);
          h.expectNoAmountIn(r.value, AMOUNTS, `${name}: ${sql}`);
        }
      }
      expect(checked, 'at least the Purchase task read answered').toBeGreaterThan(0);
    });
  });
});

describe('fence 3 and 4: tables, audit and hints', () => {
  it('no API role holds a privilege on the price tables', async () => {
    await asOwner(db, async () => {
      for (const t of ['booking_version_service_prices', 'booking_version_service_discounts']) {
        for (const role of ['anon', 'authenticated', 'service_role']) {
          for (const p of ['select', 'insert', 'update', 'delete']) {
            const ok = await owner<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [role, `public.${t}`, p]);
            expect(ok[0]!.ok, `${role} ${p} ${t}`).toBe(false);
          }
        }
      }
    });
  });

  it('audit rows and refusal hints of the new commands carry no amount', async () => {
    await asOwner(db, async () => {
      const before = await h.lastAuditId();
      await h.people();
      const d = await m2.draft2([
        { type: 'hotel', facts: HOTEL, unitPaise: '7777700', budget: '4500000', discountPaise: '1111100' },
        { type: 'activity', facts: ACTIVITY, unitPaise: '333300' },
      ]);
      h.expectNoAmountIn(await h.auditsSince(before), AMOUNTS, 'audit rows');
      const rows = await owner<{ item_id: string; basis: string }>(
        'select service_item_id::text as item_id, basis from authz.sp_expected($1) order by item_no, basis', [d.versionId]);
      const tooHigh = rows.map((x) => ({ itemId: x.item_id, basis: x.basis, costPaise: null, markupPaise: x.item_id === d.itemIds[0] ? '7777700' : '333300' }));
      const hint = await h.refusedHint(OWNER, SP_SAVE_SQL, [d.versionId, d.rowVersion, JSON.stringify(tooHigh),
        JSON.stringify([{ itemId: d.itemIds[0], amountPaise: '6666600' }, { itemId: d.itemIds[1], amountPaise: '6666600' }]), rid()], 'invalid_input');
      expect(hint).not.toMatch(/[0-9]{4,}/);
      h.expectNoAmountIn(hint, AMOUNTS, 'hint');
    });
  });
});
