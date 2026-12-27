import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import {
  ACC,
  ANON,
  DEAL,
  FLIGHT,
  HOTEL_ITEM,
  MANAGER,
  MANAGER_AMD,
  OTHER_ENTITY,
  OWNER,
  PURCHASE,
  SALES_B,
  SELLING,
  SQL,
  TRANSFER_ITEM,
  VISA,
  accHelpers,
  dayFrom,
  rid,
} from './acc-support';
import { FUTURE_HOTEL, FUTURE_TRANSFER } from './b1-support';

/**
 * Issues batch 2 (PU2), item 21: who may read a pre-tour check (migrations
 * 20261217000210 and 0220; contract-batch2-purchase.md section 3.7).
 *
 *   - purchase_pretour_get (driver details included): Purchase of the
 *     company, the Deal's branch Manager and the Deal's Sales person; null
 *     for everyone else; refused without a session.
 *   - deal_pretour_checks: the Deal's Sales person and branch Manager only;
 *     [] for everyone else. The Sales person sees the driver's details but
 *     never a cost, a supplier or a rate.
 *   - purchase_task_list carries the summary only (no driver field);
 *     purchase_home_counts is the holder's; department_task_history never
 *     shows a driver's details or a hotel contact name.
 *   - No answer carries a selling price, margin or customer money key.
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

const RECONFIRM = 'select public.purchase_pretour_reconfirm($1, $2, $3::jsonb, $4) as r';
const DRIVER = 'select public.purchase_pretour_driver_save($1, $2, $3::jsonb, $4) as r';
const GET = 'select public.purchase_pretour_get($1) as r';
const DEAL_CHECKS = 'select public.deal_pretour_checks($1) as r';
const LIST = 'select public.purchase_task_list() as r';
const HISTORY = 'select public.department_task_history($1) as r';

const CUSTOMER_MONEY = /selling|margin|receipt|customer|markup|profit/i;
const DRIVER_VALUES = /Synthetic Fence Driver|98765 00077|RJ14 TA 4321|Synthetic Fence Clerk|Fence note/;
/** A distinctive cost within the transfer budget (80,000 rupees), so the booking request is not over budget. */
const COST = '7654321';
const SUMMARY_KEYS = ['canDo', 'doneAt', 'doneByName', 'dueOn', 'kind', 'rowVersion', 'startOn', 'state'];
const DETAIL_KEYS = [...SUMMARY_KEYS, 'confirmedWith', 'driverMobile', 'driverName', 'note', 'savedForOtherDate', 'vehicleNumber'].sort();
const DEAL_ROW_KEYS = [...DETAIL_KEYS.filter((k) => k !== 'canDo'), 'serviceItemId', 'taskId'].sort();

/** Every key of a JSON value, at any depth. */
function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) keysOf(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  }
  return out;
}

/** A confirmed hotel (reconfirmed) and transfer (driver details saved), both starting in 2 days, held by PURCHASE. */
async function scenario() {
  const b = await h.book(
    [{ ...HOTEL_ITEM, facts: { ...FUTURE_HOTEL, checkIn: dayFrom(2), checkOut: dayFrom(5) } }, { ...TRANSFER_ITEM, facts: { ...FUTURE_TRANSFER, date: dayFrom(2) } }],
    { trip: { start: dayFrom(2), end: dayFrom(5) }, plan: [{ seq: 1, label: 'Full payment', amountPaise: SELLING, dueDate: dayFrom(1) }] },
  );
  await h.approve(b.versionId);
  const supplierId = await h.purchaseSupplier();
  const hotel = h.taskOf(b, 'hotel');
  const transfer = h.taskOf(b, 'transfer');
  for (const task of [hotel, transfer]) {
    await h.purchaseCost(task, supplierId, COST);
    await h.goAhead(task, false);
    await resetActor(db);
    const [pending] = await owner<{ id: string; row_version: number }>(
      `select id, row_version from public.purchase_go_ahead_requests where task_id = $1 and status = 'pending'`, [task]);
    if (pending) await one(ACC, SQL.goAheadDecide, [pending.id, 'approve', null, pending.row_version, rid()]);
    await h.confirmSupplier(task);
  }
  await one(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic Fence Clerk', note: 'Fence note.' }), rid()]);
  await one(PURCHASE, DRIVER, [transfer, 0, JSON.stringify({ driverName: 'Synthetic Fence Driver', driverMobile: '98765 00077',
    vehicleNumber: 'RJ14 TA 4321' }), rid()]);
  await resetActor(db);
  const [supplier] = await owner<{ name: string }>('select name from public.suppliers where id = $1', [supplierId]);
  return { hotel, transfer, supplierName: supplier!.name };
}

const label = (a: Actor) => String(a.userId);

describe('purchase_pretour_get', () => {
  it('Purchase, the branch Manager and the Deal’s Sales person read the check with its details; only the holder may act', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      for (const actor of [PURCHASE, MANAGER, OWNER]) {
        const driver = await one<Record<string, unknown>>(actor, GET, [s.transfer]);
        expect(Object.keys(driver).sort(), label(actor)).toEqual(DETAIL_KEYS);
        expect(driver, label(actor)).toMatchObject({ kind: 'driver_details', state: 'done', driverName: 'Synthetic Fence Driver',
          driverMobile: '98765 00077', vehicleNumber: 'RJ14 TA 4321', canDo: actor === PURCHASE });
        const hotel = await one<Record<string, unknown>>(actor, GET, [s.hotel]);
        expect(hotel, label(actor)).toMatchObject({ kind: 'hotel_reconfirm', state: 'done', confirmedWith: 'Synthetic Fence Clerk', canDo: false });
        for (const p of [driver, hotel]) {
          expect([...keysOf(p)].filter((k) => CUSTOMER_MONEY.test(k)), label(actor)).toEqual([]);
          expect(JSON.stringify(p), label(actor)).not.toContain(COST);
          expect(JSON.stringify(p), label(actor)).not.toContain(s.supplierName);
        }
      }
    });
  });

  it('another Sales person, Accounts, Flight, Visa, another branch Manager and another company get null; no session is refused', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await h.addFlightPeople();
      for (const actor of [SALES_B, ACC, FLIGHT, VISA, MANAGER_AMD, OTHER_ENTITY]) {
        for (const task of [s.hotel, s.transfer]) expect(await one(actor, GET, [task]), label(actor)).toBeNull();
      }
      expect(await one(PURCHASE, GET, [crypto.randomUUID()])).toBeNull();
      await expect(h.attempt(ANON, GET, [s.transfer])).resolves.toMatchObject({ ok: false, code: '42501' });
    });
  });
});

describe('deal_pretour_checks', () => {
  it('the Deal’s Sales person and branch Manager: one line per check with the driver’s details, never a cost, supplier or rate', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      for (const actor of [OWNER, MANAGER]) {
        const rows = await one<Array<Record<string, unknown>>>(actor, DEAL_CHECKS, [DEAL]);
        expect(rows.map((r) => r.taskId).sort(), label(actor)).toEqual([s.hotel, s.transfer].sort());
        for (const r of rows) expect(Object.keys(r).sort(), label(actor)).toEqual(DEAL_ROW_KEYS);
        expect(rows.find((r) => r.taskId === s.transfer), label(actor)).toMatchObject({ kind: 'driver_details', state: 'done',
          driverName: 'Synthetic Fence Driver', driverMobile: '98765 00077', vehicleNumber: 'RJ14 TA 4321' });
        expect(rows.find((r) => r.taskId === s.hotel), label(actor)).toMatchObject({ kind: 'hotel_reconfirm', state: 'done' });
        expect([...keysOf(rows)].filter((k) => CUSTOMER_MONEY.test(k) || /cost|supplier|rate|paise|budget/i.test(k)), label(actor)).toEqual([]);
        expect(JSON.stringify(rows), label(actor)).not.toContain(COST);
        expect(JSON.stringify(rows), label(actor)).not.toContain(s.supplierName);
      }
    });
  });

  it('everyone else gets []; no session is refused', async () => {
    await asOwner(db, async () => {
      await scenario();
      await h.addFlightPeople();
      for (const actor of [PURCHASE, SALES_B, ACC, FLIGHT, VISA, MANAGER_AMD, OTHER_ENTITY]) {
        expect(await one(actor, DEAL_CHECKS, [DEAL]), label(actor)).toEqual([]);
      }
      expect(await one(OWNER, DEAL_CHECKS, [crypto.randomUUID()])).toEqual([]);
      await expect(h.attempt(ANON, DEAL_CHECKS, [DEAL])).resolves.toMatchObject({ ok: false, code: '42501' });
    });
  });
});

describe('lists, Home and history', () => {
  it('purchase_task_list: the summary only, for Purchase; other people get none of these rows; no driver details anywhere', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await h.addFlightPeople();
      const list = await one<Array<{ taskId: string; pretour: Record<string, unknown> | null }>>(PURCHASE, LIST);
      for (const task of [s.hotel, s.transfer]) {
        const row = list.find((r) => r.taskId === task)!;
        expect(Object.keys(row.pretour!).sort()).toEqual(SUMMARY_KEYS);
      }
      expect(JSON.stringify(list)).not.toMatch(DRIVER_VALUES);
      // The Deal's Sales person reads the Deal's Purchase tasks (authz.can_read_purchase_task, B1.1), so they get the rows, never the driver.
      for (const actor of [SALES_B, FLIGHT, VISA, MANAGER_AMD, OTHER_ENTITY]) {
        const other = await one<Array<{ taskId: string }>>(actor, LIST);
        expect(other.map((r) => r.taskId).filter((id) => id === s.hotel || id === s.transfer), label(actor)).toEqual([]);
      }
      for (const actor of [OWNER, MANAGER, ACC]) expect(JSON.stringify(await one(actor, LIST)), label(actor)).not.toMatch(DRIVER_VALUES);
    });
  });

  it('purchase_home_counts: the holder only; null for people without the Purchase role', async () => {
    await asOwner(db, async () => {
      await scenario();
      await h.addFlightPeople();
      expect(await one(PURCHASE, SQL.purchaseHome, [])).toMatchObject({ purchasePretourDue: 0, purchasePretourTaskId: null });
      for (const actor of [OWNER, SALES_B, MANAGER, ACC, FLIGHT, VISA, MANAGER_AMD, OTHER_ENTITY]) {
        expect(await one(actor, SQL.purchaseHome, []), label(actor)).toBeNull();
      }
    });
  });

  it('department_task_history never shows the driver’s details, the hotel contact or the note', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await h.addFlightPeople();
      for (const actor of [PURCHASE, MANAGER, OWNER, SALES_B, ACC, FLIGHT, VISA, MANAGER_AMD, OTHER_ENTITY]) {
        for (const task of [s.hotel, s.transfer]) {
          const history = await one(actor, HISTORY, [task]);
          expect(JSON.stringify(history ?? null), label(actor)).not.toMatch(DRIVER_VALUES);
          expect([...keysOf(history)].filter((k) => CUSTOMER_MONEY.test(k)), label(actor)).toEqual([]);
        }
      }
      await expect(h.attempt(ANON, HISTORY, [s.transfer])).resolves.toMatchObject({ ok: false, code: '42501' });
    });
  });
});
