import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, FIXTURE_USERS as U, asOwner, createTestDb, resetActor } from '../helpers/db';
import {
  ACC,
  ACTIVITY_ITEM,
  FLIGHT_ITEM,
  FUTURE_HOTEL_ITEM,
  HOTEL_ITEM,
  type Item,
  MANAGER,
  PURCHASE,
  SELLING,
  SQL,
  TRANSFER_ITEM,
  accHelpers,
  dayFrom,
  rid,
} from './acc-support';
import { FUTURE_HOTEL, FUTURE_TRANSFER, FUTURE_TRIP } from './b1-support';

/**
 * Issues batch 2 (PU2), item 21: pre-tour checks (migrations 20261217000200,
 * 0210 and 0220; contract-batch2-purchase.md sections 3.5 to 3.7).
 *
 *   - Schema: RLS with the session policy only, no table privilege, no
 *     delete, identity columns immutable; helpers revoked, commands and reads
 *     granted to authenticated only, all security definer with an empty
 *     search_path.
 *   - State: upcoming before start - 3, due from start - 3 to start, missed
 *     after start, done once saved for the current start date; a check saved
 *     for another date reads due again.
 *   - Which tasks carry a check: supplier-confirmed hotel and transfer
 *     Purchase tasks with a date, the trip not cancelled.
 *   - Commands: holder only (the branch Manager once the holder has left),
 *     too early, once per check-in date, replay, duplicate request, row
 *     version, field rules with the field in the hint; one audit row per
 *     write with no personal data.
 *   - Reads: purchase_task_list carries the summary (no driver field),
 *     purchase_home_counts the caller's due count and first task.
 *
 * Every scenario runs in one rolled-back owner transaction. Dates are
 * relative to the India business date. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = accHelpers(() => db);
const { one, owner, refused, refusedHint, attempt } = h;

const RECONFIRM = 'select public.purchase_pretour_reconfirm($1, $2, $3::jsonb, $4) as r';
const DRIVER = 'select public.purchase_pretour_driver_save($1, $2, $3::jsonb, $4) as r';
const GET = 'select public.purchase_pretour_get($1) as r';
const LIST = 'select public.purchase_task_list() as r';

const DRIVER_FIELDS = { driverName: 'Synthetic Driver', driverMobile: '+91 98765 00099', vehicleNumber: 'rj19  ca 1234' };
const SUMMARY_KEYS = ['canDo', 'doneAt', 'doneByName', 'dueOn', 'kind', 'rowVersion', 'startOn', 'state'];
const DETAIL_KEYS = [...SUMMARY_KEYS, 'confirmedWith', 'driverMobile', 'driverName', 'note', 'savedForOtherDate', 'vehicleNumber'].sort();

type Saved = { outcome: string; checkId: string; rowVersion: number; state: string | null };
type Detail = Record<string, unknown> & { state: string; canDo: boolean; rowVersion: number; startOn: string; dueOn: string };

/** Hotel and transfer starting in 2 days: the check is due today. */
const nearHotel = (): Item => ({ ...HOTEL_ITEM, facts: { ...FUTURE_HOTEL, checkIn: dayFrom(2), checkOut: dayFrom(5) } });
const nearTransfer = (): Item => ({ ...TRANSFER_ITEM, facts: { ...FUTURE_TRANSFER, date: dayFrom(2) } });
const nearOpts = () => ({ trip: { start: dayFrom(2), end: dayFrom(5) }, plan: [{ seq: 1, label: 'Full payment', amountPaise: SELLING, dueDate: dayFrom(1) }] });

/** A booked and Accounts-approved Deal with one Purchase supplier. */
async function booked(items: Item[], opts: Parameters<typeof h.book>[1] = nearOpts()) {
  const b = await h.book(items, opts);
  await h.approve(b.versionId);
  const supplierId = await h.purchaseSupplier();
  return { b, supplierId };
}

/** Within every fixture budget (activity 12,000 rupees, transfer 80,000), so no booking request is over budget. */
const COST = '1000000';

/** Purchase takes the task, agrees the cost, sends the booking request (go-ahead approved when one is asked) and confirms. */
async function confirm(taskId: string, supplierId: string): Promise<void> {
  await h.purchaseCost(taskId, supplierId, COST);
  await h.goAhead(taskId, false);
  await resetActor(db);
  const [pending] = await owner<{ id: string; row_version: number }>(
    `select id, row_version from public.purchase_go_ahead_requests where task_id = $1 and status = 'pending'`, [taskId]);
  if (pending) await one(ACC, SQL.goAheadDecide, [pending.id, 'approve', null, pending.row_version, rid()]);
  await h.confirmSupplier(taskId);
}

/** A confirmed hotel and transfer, both starting in 2 days. */
async function dueBoth() {
  const { b, supplierId } = await booked([nearHotel(), nearTransfer()]);
  const hotel = h.taskOf(b, 'hotel');
  const transfer = h.taskOf(b, 'transfer');
  await confirm(hotel, supplierId);
  await confirm(transfer, supplierId);
  return { b, hotel, transfer, supplierId };
}

const stateOn = async (task: string, on: string | null) => {
  await resetActor(db);
  return (await owner<{ s: string | null }>('select authz.pretour_state($1, $2::date) as s', [task, on]))[0]!.s;
};

const rowOf = async (task: string) => {
  await resetActor(db);
  return (await owner<Record<string, unknown>>('select * from public.task_pretour_checks where task_id = $1', [task]))[0];
};

/** An owner statement that must fail: its SQLSTATE (the transaction stays usable). */
async function ownerFails(sql: string, params: unknown[] = []): Promise<string | undefined> {
  await resetActor(db);
  await db.exec('savepoint pu2_owner');
  try {
    await owner(sql, params);
  } catch (e) {
    await db.exec('rollback to savepoint pu2_owner');
    return (e as { code?: string }).code;
  }
  await db.exec('release savepoint pu2_owner');
  throw new Error(`expected a failure: ${sql}`);
}

describe('schema and privileges', () => {
  it('task_pretour_checks: RLS with the session policy only, no table privilege for any API role', async () => {
    await asOwner(db, async () => {
      const [t] = await owner<{ rls: boolean; policies: string[] }>(
        `select c.relrowsecurity as rls,
                coalesce(array_agg(p.policyname::text order by p.policyname) filter (where p.policyname is not null), '{}') as policies
         from pg_class c left join pg_policies p on p.schemaname = 'public' and p.tablename = c.relname
         where c.oid = 'public.task_pretour_checks'::regclass group by c.relrowsecurity`);
      expect(t).toEqual({ rls: true, policies: ['require_valid_session'] });
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const [p] = await owner<{ any: boolean }>(
          `select has_table_privilege($1, 'public.task_pretour_checks', 'select,insert,update,delete,truncate,references,trigger') as any`, [role]);
        expect(p!.any, role).toBe(false);
      }
    });
  });

  it('helpers revoked from everyone; commands and reads for authenticated only; all definer with an empty search_path', async () => {
    await asOwner(db, async () => {
      const PUBLIC = [
        'public.purchase_pretour_reconfirm(uuid, integer, jsonb, uuid)', 'public.purchase_pretour_driver_save(uuid, integer, jsonb, uuid)',
        'public.purchase_pretour_get(uuid)', 'public.deal_pretour_checks(uuid)', 'public.purchase_task_list()', 'public.purchase_home_counts()',
      ];
      const HELPERS = [
        'authz.pretour_today()', 'authz.pretour_base(uuid)', 'authz.pretour_state(uuid, date)', 'authz.pretour_can_read(uuid)',
        'authz.pretour_can_do(uuid)', 'authz.pretour_json(uuid, boolean)', 'authz.pretour_text(jsonb, text, integer, integer, boolean)',
        'authz.pretour_save(text, uuid, integer, jsonb, uuid)', 'authz.pretour_no_delete()', 'authz.pretour_guard()',
      ];
      for (const fn of PUBLIC) {
        const [g] = await owner<{ auth: boolean; anon: boolean; svc: boolean; pub: boolean }>(
          `select has_function_privilege('authenticated', $1, 'execute') as auth, has_function_privilege('anon', $1, 'execute') as anon,
                  has_function_privilege('service_role', $1, 'execute') as svc,
                  exists (select 1 from aclexplode((select proacl from pg_proc where oid = $1::regprocedure)) a where a.grantee = 0) as pub`, [fn]);
        expect(g, fn).toEqual({ auth: true, anon: false, svc: false, pub: false });
      }
      for (const fn of [...PUBLIC, ...HELPERS]) {
        const [p] = await owner<{ definer: boolean; config: string[] | null }>(
          'select prosecdef as definer, proconfig as config from pg_proc where oid = $1::regprocedure', [fn]);
        expect(p!.definer, fn).toBe(true);
        expect((p!.config ?? []).join(','), fn).toMatch(/search_path=("")?$/);
      }
      for (const fn of HELPERS) {
        for (const role of ['anon', 'authenticated', 'service_role']) {
          const [g] = await owner<{ g: boolean }>('select has_function_privilege($1, $2, $3) as g', [role, fn, 'execute']);
          expect(g!.g, `${role} ${fn}`).toBe(false);
        }
      }
    });
  });

  it('a stored check cannot be deleted and keeps its identity; its shape is checked', async () => {
    await asOwner(db, async () => {
      const { hotel, transfer } = await dueBoth();
      await one(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), rid()]);
      const row = (await rowOf(hotel))!;
      expect(await ownerFails('delete from public.task_pretour_checks where id = $1', [row.id])).toBe('42501');
      expect(await ownerFails(`update public.task_pretour_checks set kind = 'driver_details' where id = $1`, [row.id])).toBe('42501');
      expect(await ownerFails('update public.task_pretour_checks set task_id = $2 where id = $1', [row.id, transfer])).toBe('42501');
      // A hotel check carries who confirmed and no driver field.
      expect(await ownerFails(`update public.task_pretour_checks set driver_name = 'Synthetic Driver' where id = $1`, [row.id])).toBe('23514');
      expect(await ownerFails(`update public.task_pretour_checks set confirmed_with = ' padded' where id = $1`, [row.id])).toBe('23514');
      expect(await ownerFails(`update public.task_pretour_checks set note = repeat('x', 301) where id = $1`, [row.id])).toBe('23514');
      // The date, the details and the version may change (a correction).
      await resetActor(db);
      await owner(`update public.task_pretour_checks set note = E'Line one\\nLine two', service_start_on = service_start_on - 1 where id = $1`, [row.id]);
    });
  });
});

describe('state and which tasks carry a check', () => {
  it('upcoming before start - 3, due from start - 3 to start, missed after; done once saved for this date', async () => {
    await asOwner(db, async () => {
      const { hotel, transfer } = await dueBoth();
      for (const task of [hotel, transfer]) {
        expect(await stateOn(task, dayFrom(-2))).toBe('upcoming');
        expect(await stateOn(task, dayFrom(-1))).toBe('due');
        expect(await stateOn(task, dayFrom(2))).toBe('due');
        expect(await stateOn(task, dayFrom(3))).toBe('missed');
        expect(await stateOn(task, null)).toBe('due');
      }
      const got = await one<Detail>(PURCHASE, GET, [hotel]);
      expect(Object.keys(got).sort()).toEqual(DETAIL_KEYS);
      expect(got).toMatchObject({ kind: 'hotel_reconfirm', startOn: dayFrom(2), dueOn: dayFrom(-1), state: 'due', doneAt: null, doneByName: null,
        rowVersion: 0, canDo: true, confirmedWith: null, driverName: null, savedForOtherDate: false });
      expect(await one<Detail>(PURCHASE, GET, [transfer])).toMatchObject({ kind: 'driver_details', startOn: dayFrom(2), state: 'due', canDo: true });
      await one(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), rid()]);
      for (const on of [dayFrom(-2), dayFrom(2), dayFrom(9)]) expect(await stateOn(hotel, on)).toBe('done');
      expect(await one<Detail>(PURCHASE, GET, [hotel])).toMatchObject({ state: 'done', canDo: false, rowVersion: 1, confirmedWith: 'Synthetic Desk Clerk' });
    });
  });

  it('no check before supplier confirmation, on an activity, or once the trip is cancelled; the wrong command is the wrong kind', async () => {
    await asOwner(db, async () => {
      const { b, supplierId } = await booked([nearHotel(), { ...ACTIVITY_ITEM, facts: { ...(ACTIVITY_ITEM.facts as object), date: dayFrom(2) } }]);
      const hotel = h.taskOf(b, 'hotel');
      const activity = h.taskOf(b, 'activity');
      await one(PURCHASE, SQL.purchaseClaim, [hotel]);
      expect(await one(PURCHASE, GET, [hotel])).toBeNull();
      await refusedHint(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), rid()], 'not_ready', /^not_confirmed$/, '55000');
      // Not the holder: refused before anything else.
      await refused(PURCHASE, RECONFIRM, [activity, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), rid()], 'not_authorized', '42501');
      expect(await one(PURCHASE, GET, [activity])).toBeNull();
      // A confirmed hotel: the driver command is the wrong kind.
      await confirm(hotel, supplierId);
      await confirm(activity, supplierId);
      expect(await stateOn(activity, null)).toBeNull();
      expect(await one(PURCHASE, GET, [activity])).toBeNull();
      await refusedHint(PURCHASE, DRIVER, [activity, 0, JSON.stringify(DRIVER_FIELDS), rid()], 'invalid_input', /^kind$/, '22023');
      await refusedHint(PURCHASE, DRIVER, [hotel, 0, JSON.stringify(DRIVER_FIELDS), rid()], 'invalid_input', /^kind$/, '22023');
      expect(await stateOn(hotel, null)).toBe('due');
      // The trip is cancelled: no check, and the command says why.
      await one(MANAGER, SQL.cancelOpen, [b.deal, 'Synthetic: the customer cancelled the trip', rid()]);
      expect(await stateOn(hotel, null)).toBeNull();
      expect(await one(PURCHASE, GET, [hotel])).toBeNull();
      await refusedHint(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), rid()], 'not_ready', /^trip_cancelled$/, '55000');
      expect(await rowOf(hotel)).toBeUndefined();
    });
  });

  it('a flight task is not a Purchase task: no check, and the commands refuse', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      const b = await h.book([HOTEL_ITEM, FLIGHT_ITEM]);
      const flight = h.taskOf(b, 'flight');
      expect(await stateOn(flight, null)).toBeNull();
      expect(await one(PURCHASE, GET, [flight])).toBeNull();
      await refused(PURCHASE, RECONFIRM, [flight, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), rid()], 'not_authorized', '42501');
      await refused(MANAGER, DRIVER, [flight, 0, JSON.stringify(DRIVER_FIELDS), rid()], 'not_authorized', '42501');
    });
  });
});

describe('Mark as reconfirmed (hotel)', () => {
  it('the holder, from 3 days before check-in; once per check-in date; a replay returns the saved check; one audit row without personal data', async () => {
    await asOwner(db, async () => {
      const { hotel } = await dueBoth();
      const req = rid();
      const fields = JSON.stringify({ confirmedWith: '  Synthetic Desk Clerk ', note: 'Early check-in agreed.\nLate checkout too.' });
      const saved = await one<Saved>(PURCHASE, RECONFIRM, [hotel, 0, fields, req]);
      expect(saved).toMatchObject({ outcome: 'created', rowVersion: 1, state: 'done' });
      expect(await rowOf(hotel)).toMatchObject({ kind: 'hotel_reconfirm', service_start_on: expect.anything(), confirmed_with: 'Synthetic Desk Clerk',
        note: 'Early check-in agreed.\nLate checkout too.', driver_name: null, done_by: U.purchaseJodhpur, row_version: 1, request_id: req });
      expect(await one<Saved>(PURCHASE, RECONFIRM, [hotel, 0, fields, req])).toEqual({ ...saved, outcome: 'existing' });
      // Already done for this date: the saved check, nothing written.
      expect(await one<Saved>(PURCHASE, RECONFIRM, [hotel, 1, JSON.stringify({ confirmedWith: 'Someone Else' }), rid()]))
        .toMatchObject({ outcome: 'existing', checkId: saved.checkId, rowVersion: 1 });
      expect((await rowOf(hotel))!.confirmed_with).toBe('Synthetic Desk Clerk');
      const audits = await h.audits('purchase.pretour_reconfirmed');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ target_type: 'fulfilment_task', target_id: hotel, reason: null });
      expect(Object.keys(audits[0]!.details).sort()).toEqual(['checkId', 'first', 'kind', 'rowVersion', 'startOn']);
      expect(audits[0]!.details).toMatchObject({ checkId: saved.checkId, kind: 'hotel_reconfirm', startOn: dayFrom(2), rowVersion: 1, first: true });
      expect(JSON.stringify(audits)).not.toMatch(/Synthetic Desk Clerk|Early check-in/);
      // The task itself is unchanged.
      await resetActor(db);
      expect((await owner<{ status: string }>('select status from public.fulfilment_tasks where id = $1', [hotel]))[0]!.status).toBe('supplier_confirmed');
    });
  });

  it('too early: refused with the reason; the card reads upcoming and cannot be ticked', async () => {
    await asOwner(db, async () => {
      const { b, supplierId } = await booked([FUTURE_HOTEL_ITEM], { trip: FUTURE_TRIP });
      const hotel = h.taskOf(b, 'hotel');
      await confirm(hotel, supplierId);
      expect(await one<Detail>(PURCHASE, GET, [hotel])).toMatchObject({ state: 'upcoming', canDo: false, startOn: FUTURE_TRIP.start });
      await refusedHint(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), rid()], 'not_ready', /^too_early$/, '55000');
      expect(await rowOf(hotel)).toBeUndefined();
    });
  });

  it('fields: who confirmed is required (2 to 120, one line), the note optional (up to 300, no tab), no other key; each names the field', async () => {
    await asOwner(db, async () => {
      const { hotel } = await dueBoth();
      const bad: Array<[Record<string, unknown>, string]> = [
        [{}, 'confirmedWith'], [{ confirmedWith: 'A' }, 'confirmedWith'], [{ confirmedWith: 'x'.repeat(121) }, 'confirmedWith'],
        [{ confirmedWith: 'Two\nlines' }, 'confirmedWith'], [{ confirmedWith: 42 }, 'confirmedWith'],
        [{ confirmedWith: 'Synthetic', note: 'x'.repeat(301) }, 'note'], [{ confirmedWith: 'Synthetic', note: 'tab\there' }, 'note'],
        [{ confirmedWith: 'Synthetic', driverName: 'Synthetic Driver' }, 'fields'],
      ];
      for (const [fields, hint] of bad) {
        await refusedHint(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify(fields), rid()], 'invalid_input', new RegExp(`^${hint}$`), '22023');
      }
      await refusedHint(PURCHASE, RECONFIRM, [hotel, 0, '[]', rid()], 'invalid_input', /^fields$/, '22023');
      await refusedHint(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic' }), null], 'invalid_input', /^requestId$/, '22023');
      await refused(PURCHASE, RECONFIRM, [hotel, 3, JSON.stringify({ confirmedWith: 'Synthetic' }), rid()], 'version_changed', 'PT409');
      expect(await rowOf(hotel)).toBeUndefined();
      expect(await h.audits('purchase.pretour_reconfirmed')).toEqual([]);
    });
  });
});

describe('Save driver details (transfer)', () => {
  it('insert, correct with the row version, stale version refused; vehicle number normalised; audit without personal data', async () => {
    await asOwner(db, async () => {
      const { transfer } = await dueBoth();
      const first = await one<Saved>(PURCHASE, DRIVER, [transfer, 0, JSON.stringify(DRIVER_FIELDS), rid()]);
      expect(first).toMatchObject({ outcome: 'created', rowVersion: 1, state: 'done' });
      expect(await rowOf(transfer)).toMatchObject({ kind: 'driver_details', driver_name: 'Synthetic Driver', driver_mobile: '+91 98765 00099',
        vehicle_number: 'RJ19 CA 1234', confirmed_with: null, note: null });
      await refused(PURCHASE, DRIVER, [transfer, 0, JSON.stringify(DRIVER_FIELDS), rid()], 'version_changed', 'PT409');
      const second = await one<Saved>(PURCHASE, DRIVER, [transfer, 1, JSON.stringify({ ...DRIVER_FIELDS, driverName: 'Synthetic Relief Driver',
        note: 'Meets at gate 2.' }), rid()]);
      expect(second).toMatchObject({ outcome: 'updated', checkId: first.checkId, rowVersion: 2, state: 'done' });
      expect(await one<Detail>(PURCHASE, GET, [transfer])).toMatchObject({ state: 'done', canDo: true, rowVersion: 2, driverName: 'Synthetic Relief Driver',
        driverMobile: '+91 98765 00099', vehicleNumber: 'RJ19 CA 1234', note: 'Meets at gate 2.', doneByName: expect.any(String) });
      const audits = await h.audits('purchase.pretour_driver_saved');
      expect(audits.map((a) => a.details.first).sort()).toEqual([false, true]);
      for (const a of audits) expect(Object.keys(a.details).sort()).toEqual(['checkId', 'first', 'kind', 'rowVersion', 'startOn']);
      expect(JSON.stringify(audits)).not.toMatch(/Synthetic (Relief )?Driver|98765|RJ19|gate 2/i);
    });
  });

  it('allowed any time after confirmation (also before the due date); bad mobile and vehicle number name the field', async () => {
    await asOwner(db, async () => {
      const { b, supplierId } = await booked([{ ...TRANSFER_ITEM, facts: FUTURE_TRANSFER }], { trip: FUTURE_TRIP });
      const transfer = h.taskOf(b, 'transfer');
      await confirm(transfer, supplierId);
      expect(await one<Detail>(PURCHASE, GET, [transfer])).toMatchObject({ state: 'upcoming', canDo: true });
      const bad: Array<[Record<string, unknown>, string]> = [
        [{ ...DRIVER_FIELDS, driverName: 'X' }, 'driverName'], [{ ...DRIVER_FIELDS, driverMobile: '12345' }, 'driverMobile'],
        [{ ...DRIVER_FIELDS, driverMobile: '98765.00011' }, 'driverMobile'], [{ ...DRIVER_FIELDS, driverMobile: '1'.repeat(21) }, 'driverMobile'],
        [{ ...DRIVER_FIELDS, vehicleNumber: '-RJ19' }, 'vehicleNumber'], [{ ...DRIVER_FIELDS, vehicleNumber: 'RJ_19' }, 'vehicleNumber'],
        [{ driverName: 'Synthetic Driver', driverMobile: '9876500099' }, 'vehicleNumber'],
        [{ ...DRIVER_FIELDS, confirmedWith: 'Synthetic' }, 'fields'],
      ];
      for (const [fields, hint] of bad) {
        await refusedHint(PURCHASE, DRIVER, [transfer, 0, JSON.stringify(fields), rid()], 'invalid_input', new RegExp(`^${hint}$`), '22023');
      }
      expect(await one<Saved>(PURCHASE, DRIVER, [transfer, 0, JSON.stringify(DRIVER_FIELDS), rid()])).toMatchObject({ outcome: 'created', state: 'done' });
    });
  });

  it('the service date moves: the saved details read as for another date, due again, and saving again updates the same row', async () => {
    await asOwner(db, async () => {
      const { transfer } = await dueBoth();
      const first = await one<Saved>(PURCHASE, DRIVER, [transfer, 0, JSON.stringify(DRIVER_FIELDS), rid()]);
      // SYNTHETIC FIXTURE STEP: the check was saved for an earlier date (a booking change moved the transfer).
      await resetActor(db);
      await owner('update public.task_pretour_checks set service_start_on = service_start_on - 1 where id = $1', [first.checkId]);
      expect(await stateOn(transfer, null)).toBe('due');
      expect(await one<Detail>(PURCHASE, GET, [transfer])).toMatchObject({ state: 'due', savedForOtherDate: true, rowVersion: 1, driverName: 'Synthetic Driver' });
      const again = await one<Saved>(PURCHASE, DRIVER, [transfer, 1, JSON.stringify(DRIVER_FIELDS), rid()]);
      expect(again).toMatchObject({ outcome: 'updated', checkId: first.checkId, rowVersion: 2, state: 'done' });
      expect(await one<Detail>(PURCHASE, GET, [transfer])).toMatchObject({ savedForOtherDate: false, startOn: dayFrom(2) });
    });
  });

  it('a request id is one request: replayed on the same task, refused on another', async () => {
    await asOwner(db, async () => {
      const { hotel, transfer } = await dueBoth();
      const req = rid();
      const saved = await one<Saved>(PURCHASE, DRIVER, [transfer, 0, JSON.stringify(DRIVER_FIELDS), req]);
      expect(await one<Saved>(PURCHASE, DRIVER, [transfer, 0, JSON.stringify(DRIVER_FIELDS), req])).toEqual({ ...saved, outcome: 'existing' });
      await refused(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), req], 'duplicate_request', 'PT409');
      expect(await h.audits('purchase.pretour_driver_saved')).toHaveLength(1);
    });
  });
});

describe('who may act', () => {
  it('only the holder; the branch Manager once the holder is no longer an active Purchase person', async () => {
    await asOwner(db, async () => {
      const { hotel, transfer } = await dueBoth();
      const reconfirm = (actor: typeof PURCHASE) => attempt<Saved>(actor, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), rid()]);
      for (const actor of [MANAGER, ACC]) {
        const r = await reconfirm(actor);
        expect(r.ok, String(actor.userId)).toBe(false);
        expect(r.ok ? null : { error: r.error, code: r.code }).toEqual({ error: 'not_authorized', code: '42501' });
      }
      expect(await one<Detail>(MANAGER, GET, [hotel])).toMatchObject({ state: 'due', canDo: false });
      await h.dropRole(U.purchaseJodhpur, 'purchase');
      expect(await one<Detail>(MANAGER, GET, [hotel])).toMatchObject({ state: 'due', canDo: true });
      const r = await reconfirm(MANAGER);
      expect(r.ok && r.value).toMatchObject({ outcome: 'created', state: 'done' });
      expect(await one<Saved>(MANAGER, DRIVER, [transfer, 0, JSON.stringify(DRIVER_FIELDS), rid()])).toMatchObject({ outcome: 'created' });
      expect((await rowOf(hotel))!.done_by).toBe(U.managerDelhi);
    });
  });
});

describe('list and Home', () => {
  it('purchase_task_list: the summary on each row (null when no check), never a driver field', async () => {
    await asOwner(db, async () => {
      const { hotel, transfer } = await dueBoth();
      await one(PURCHASE, DRIVER, [transfer, 0, JSON.stringify(DRIVER_FIELDS), rid()]);
      const list = await one<Array<{ taskId: string; pretour: Record<string, unknown> | null }>>(PURCHASE, LIST);
      const of = (id: string) => list.find((r) => r.taskId === id)!;
      expect(Object.keys(of(hotel).pretour!).sort()).toEqual(SUMMARY_KEYS);
      expect(of(hotel).pretour).toMatchObject({ kind: 'hotel_reconfirm', state: 'due', canDo: true });
      expect(Object.keys(of(transfer).pretour!).sort()).toEqual(SUMMARY_KEYS);
      expect(of(transfer).pretour).toMatchObject({ kind: 'driver_details', state: 'done', rowVersion: 1 });
      expect(list.every((r) => 'pretour' in r)).toBe(true);
      expect(JSON.stringify(list)).not.toMatch(/Synthetic Driver|98765 00099|RJ19 CA 1234|driverName|driverMobile|vehicleNumber/);
    });
  });

  it('purchase_home_counts: the holder’s checks due now and the one starting first', async () => {
    await asOwner(db, async () => {
      expect(await one(PURCHASE, SQL.purchaseHome, [])).toMatchObject({ purchasePretourDue: 0, purchasePretourTaskId: null });
      const { hotel, transfer } = await dueBoth();
      const home = await one<{ purchasePretourDue: number; purchasePretourTaskId: string }>(PURCHASE, SQL.purchaseHome, []);
      expect(home.purchasePretourDue).toBe(2);
      expect(home.purchasePretourTaskId).toBe([hotel, transfer].sort()[0]);
      await one(PURCHASE, RECONFIRM, [hotel, 0, JSON.stringify({ confirmedWith: 'Synthetic Desk Clerk' }), rid()]);
      expect(await one(PURCHASE, SQL.purchaseHome, [])).toMatchObject({ purchasePretourDue: 1, purchasePretourTaskId: transfer });
      // The Home row belongs to the holder: a Manager has no Purchase Home.
      expect(await one(MANAGER, SQL.purchaseHome, [])).toBeNull();
    });
  });
});
