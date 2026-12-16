import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import {
  ACC,
  ANON,
  FLIGHT,
  HOTEL,
  HOTEL_ITEM,
  MANAGER,
  MANAGER_AMD,
  OTHER_ENTITY,
  OWNER,
  PURCHASE,
  SALES_B,
  SELLING,
  SQL,
  VISA,
  accHelpers,
  allKeys,
  containsToken,
  rid,
} from './acc-support';

/**
 * Issues batch 2 (PU2), fence sweep for the rate changes (contract section
 * 9.1 "pu2-rate-fence"; migrations 20261217000110 to 20261217000130).
 *
 *   - purchase_workspace (now with the per-night split and the stay counts)
 *     is read by Purchase of the company and the Deal's branch Manager only.
 *     Flight-only, Visa-only, Sales (owner and not owner), Accounts-only,
 *     another branch's Manager, another company and anonymous callers get
 *     null or a refusal, never a rate.
 *   - purchase_quote_add with a hotel as the supplier and purchase_email_record
 *     refuse everyone but the task holder, before any supplier is created.
 *   - No changed read carries a selling price, margin or customer payment
 *     (key sweep and the selling-price sentinel).
 *   - The new helpers are not callable by any API role; the changed
 *     functions keep security definer, an empty search_path and execute for
 *     authenticated only (never anon).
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

const h = accHelpers(() => db);
const { one, owner } = h;

const WORKSPACE = 'select public.purchase_workspace($1) as r';
const EMAIL_RECORD = 'select public.purchase_email_record($1, $2, $3, $4, $5::text[], $6, $7, $8) as r';
const CUSTOMER_MONEY_KEY = /sell|margin|customer|receipt|payer|markup|profit|advance/i;

/** A hotel task held by PURCHASE with one per-night rate (2 rooms, 3 nights, 1 extra bed) from a hotel-made supplier. */
async function scenario() {
  const b = await h.book([{ ...HOTEL_ITEM, facts: { ...HOTEL, extraBeds: 1 } }]);
  const task = h.taskOf(b, 'hotel');
  await one(PURCHASE, SQL.purchaseClaim, [task]);
  await resetActor(db);
  const [hotel] = await owner<{ id: string }>(
    `insert into public.hotel_catalogue (legal_entity_id, name, city, source_ref, created_by, updated_by)
     select e.id, 'Synthetic Fence Palace', 'Synthetic Town', $1, $2, $2 from public.legal_entities e where e.code = 'HOLIDAY_CHACHA' returning id`,
    [`SYN-HF-${rid().slice(0, 8)}`, U.adminJodhpur]);
  const quote = await one<{ quoteId: string; supplierId: string; quotedCostPaise: string }>(PURCHASE, SQL.quoteAdd, [task, rid(), JSON.stringify({
    supplierHotelId: hotel!.id, hotelName: 'Synthetic Fence Palace', roomType: null, mealPlan: null, holdUntil: null, cancellationTerms: null,
    roomNightPaise: '600000', extraBedNightPaise: '100000' })]);
  return { task, hotel: hotel!.id, ...quote };
}

describe('purchase_workspace', () => {
  it('Purchase and the branch Manager read the split and the stay counts; nothing about customer money', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      expect(s.quotedCostPaise).toBe(String((600000 * 2 + 100000) * 3));
      for (const actor of [PURCHASE, MANAGER]) {
        const ws = await one<{ quotes: Array<Record<string, unknown>>; stayCounts: unknown }>(actor, WORKSPACE, [s.task]);
        expect(ws.stayCounts).toEqual({ rooms: 2, nights: 3, extraBeds: 1, childrenWithoutBed: 0 });
        expect(ws.quotes).toEqual([expect.objectContaining({ quoteId: s.quoteId, supplierId: s.supplierId, roomNightPaise: '600000',
          extraBedNightPaise: '100000', noBedNightPaise: null, nightCounts: { rooms: 2, nights: 3, extraBeds: 1, childrenWithoutBed: 0 } })]);
        expect([...allKeys(ws)].filter((k) => CUSTOMER_MONEY_KEY.test(k))).toEqual([]);
        expect(containsToken(JSON.stringify(ws), SELLING)).toBe(false);
      }
    });
  });

  it('Flight-only, Visa-only, Sales, Accounts-only, another branch Manager and another company get null; anonymous is refused', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await h.addFlightPeople();
      for (const actor of [FLIGHT, VISA, OWNER, SALES_B, ACC, MANAGER_AMD, OTHER_ENTITY]) {
        const got = await h.attempt(actor, WORKSPACE, [s.task]);
        expect(got, actor.userId ?? 'anon').toEqual({ ok: true, value: null });
      }
      expect(await h.attempt(ANON, WORKSPACE, [s.task])).toMatchObject({ ok: false, code: '42501' });
      // Direct table reads of the stored split: nothing for any of them.
      for (const actor of [FLIGHT, VISA, OWNER, SALES_B, ACC, MANAGER_AMD, OTHER_ENTITY]) {
        const direct = await h.attempt<Array<Record<string, unknown>>>(actor,
          'select coalesce(jsonb_agg(to_jsonb(q)), \'[]\'::jsonb) as r from public.purchase_quotes q where q.task_id = $1', [s.task]);
        if (direct.ok) expect(direct.value, actor.userId ?? 'anon').toEqual([]);
        else expect(direct.code).toBe('42501');
      }
    });
  });
});

describe('commands: only the task holder', () => {
  it('nobody else adds a rate from a hotel or records a rate request; no supplier is created for them', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await h.addFlightPeople();
      await resetActor(db);
      const [hotel] = await owner<{ id: string }>(
        `insert into public.hotel_catalogue (legal_entity_id, name, city, source_ref, created_by, updated_by)
         select e.id, 'Synthetic Fence Annexe', 'Synthetic Town', $1, $2, $2 from public.legal_entities e where e.code = 'HOLIDAY_CHACHA' returning id`,
        [`SYN-HF-${rid().slice(0, 8)}`, U.adminJodhpur]);
      const body = JSON.stringify({ supplierHotelId: hotel!.id, hotelName: 'Synthetic Fence Annexe', roomType: null, mealPlan: null, holdUntil: null,
        cancellationTerms: null, roomNightPaise: '600000', extraBedNightPaise: '0' });
      for (const actor of [FLIGHT, VISA, OWNER, SALES_B, ACC, MANAGER, MANAGER_AMD, OTHER_ENTITY, ANON]) {
        const add = await h.attempt(actor, SQL.quoteAdd, [s.task, rid(), body]);
        expect(add, `quote ${actor.userId ?? 'anon'}`).toMatchObject({ ok: false, code: '42501' });
        const mail = await h.attempt(actor, EMAIL_RECORD, [s.task, 'rate_request', s.supplierId, 'desk@example.test', [], 'Rate request · SYN',
          'Synthetic body.', rid()]);
        expect(mail, `mail ${actor.userId ?? 'anon'}`).toMatchObject({ ok: false, code: '42501' });
      }
      expect(await owner('select count(*)::int as n from public.suppliers where source_ref = $1', [`hotel:${hotel!.id}`])).toEqual([{ n: 0 }]);
      expect(await owner('select count(*)::int as n from public.purchase_quotes where task_id = $1', [s.task])).toEqual([{ n: 1 }]);
      // The holder can.
      const ok = await one<{ supplierId: string }>(PURCHASE, SQL.quoteAdd, [s.task, rid(), body]);
      expect(ok.supplierId).toBeTruthy();
    });
  });

  it('refusals and replies of the rate command carry no amount other than the supplier cost', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      const reply = await one<Record<string, unknown>>(PURCHASE, SQL.quoteAdd, [s.task, rid(), JSON.stringify({ supplierId: s.supplierId,
        hotelName: 'Synthetic Fence Palace', roomType: null, mealPlan: null, holdUntil: null, cancellationTerms: null, roomNightPaise: '610000',
        extraBedNightPaise: '0' })]);
      expect(Object.keys(reply).sort()).toEqual(['contractState', 'contractTotalPaise', 'created', 'quoteId', 'quotedCostPaise', 'supplierId']);
      expect(reply.quotedCostPaise).toBe(String(610000 * 2 * 3));
      const refused = await h.attempt(PURCHASE, SQL.quoteAdd, [s.task, rid(), JSON.stringify({ supplierId: s.supplierId,
        hotelName: 'Synthetic Fence Palace', roomType: null, mealPlan: null, holdUntil: null, cancellationTerms: null, roomNightPaise: '610000',
        extraBedNightPaise: '0', quotedCostPaise: '1' })]);
      expect(refused).toMatchObject({ ok: false, error: 'total_changed' });
      expect(JSON.stringify(refused)).not.toMatch(/3660000|610000/);
    });
  });
});

describe('privileges', () => {
  it('changed functions: security definer, empty search_path, execute for authenticated and never anon; helpers for nobody', async () => {
    const rows = await db.query<{ f: string; secdef: boolean; config: string[] | null; anon: boolean; auth: boolean }>(
      `select n.nspname || '.' || p.proname as f, p.prosecdef as secdef, p.proconfig as config,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where (n.nspname = 'public' and p.proname in ('purchase_quote_add', 'purchase_email_record', 'purchase_workspace'))
          or (n.nspname = 'authz' and p.proname in ('supplier_for_hotel', 'pu2_hotel_counts'))
       order by 1`);
    expect(rows.map((r) => r.f)).toEqual(['authz.pu2_hotel_counts', 'authz.supplier_for_hotel', 'public.purchase_email_record',
      'public.purchase_quote_add', 'public.purchase_workspace']);
    for (const r of rows) {
      expect(r, r.f).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: r.f.startsWith('public.') });
    }
  });

  it('the new quote columns add no table privilege', async () => {
    const [row] = await db.query<{ anon: boolean }>(
      `select has_any_column_privilege('anon', 'public.purchase_quotes'::regclass, 'select,insert,update') as anon`);
    expect(row!.anon).toBe(false);
    for (const col of ['room_night_paise', 'extra_bed_night_paise', 'no_bed_night_paise', 'night_rooms', 'night_nights', 'night_extra_beds',
      'night_no_bed']) {
      const [w] = await db.query<{ ins: boolean; upd: boolean }>(
        `select has_column_privilege('authenticated', 'public.purchase_quotes'::regclass, $1, 'insert') as ins,
                has_column_privilege('authenticated', 'public.purchase_quotes'::regclass, $1, 'update') as upd`, [col]);
      expect(w, col).toEqual({ ins: false, upd: false });
    }
  });
});
