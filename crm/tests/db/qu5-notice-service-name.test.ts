import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACTIVITY_ITEM, DEAL, FLIGHT, FLIGHT_ITEM, HOTEL_ITEM, MANAGER, OWNER, PASSPORT_ITEM, PURCHASE, SQL, TRANSFER_ITEM, VISA_ITEM, accHelpers, rid } from './acc-support';

/**
 * Issues batch 5 (contract 3.4, migration 20261220000400): new task notices
 * (task_new, task_assigned, supplier_confirmed, task_completed) carry
 * params.serviceName, built only from non-personal facts of the service item:
 * hotel name and city, activity name and city, visa country, flight routes.
 * Transfer tasks get none (the key is left out, so the params are exactly the
 * old ones). Control characters become spaces and the name is cut to 80
 * characters. The params check accepts serviceName with its own rule and
 * keeps every other rule. Synthetic fixtures only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = accHelpers(() => db);
const { owner } = h;

const nameOf = async (task: string) => (await owner<{ r: string | null }>('select authz.notice_service_name($1) as r', [task]))[0]!.r;
const paramsOk = async (p: unknown) => (await owner<{ r: boolean }>('select authz.notice_params_ok($1::jsonb) as r', [JSON.stringify(p)]))[0]!.r;
const forTask = async (kind: string, task: string) => (await h.notices(kind)).filter((n) => n.task_id === task);

/** SYNTHETIC FIXTURE STEP: the outbox event the fulfilment commands write, inserted directly (owner SQL). */
async function outbox(task: string, eventType: 'fulfilment.supplier_confirmed' | 'fulfilment.task_completed'): Promise<void> {
  await owner(
    `insert into public.outbox_events (legal_entity_id, aggregate_type, aggregate_id, event_type, payload)
     select t.legal_entity_id, 'fulfilment_task', t.id, $2, jsonb_build_object('task_id', t.id) from public.fulfilment_tasks t where t.id = $1`,
    [task, eventType],
  );
}

describe('task_new names the service', () => {
  it('hotel, activity, visa and flight tasks carry serviceName; a transfer task keeps the old params', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      await h.noticesOn();
      const b = await h.book([HOTEL_ITEM, ACTIVITY_ITEM, TRANSFER_ITEM, FLIGHT_ITEM, VISA_ITEM]);
      const params = async (type: string) => (await forTask('task_new', h.taskOf(b, type)))[0]!.params;

      expect(await params('hotel')).toMatchObject({ serviceType: 'hotel', serviceName: 'Synthetic Hotel (fixture) · Synthetic City' });
      expect(await params('activity')).toMatchObject({ serviceType: 'activity', serviceName: 'Synthetic desert safari · Synthetic City' });
      expect(await params('visa')).toMatchObject({ serviceType: 'visa', serviceName: 'France' });
      const flight = await params('flight');
      expect(typeof flight.serviceName).toBe('string');
      expect(flight.serviceName).not.toBe('From screenshot');
      expect((flight.serviceName as string).length).toBeLessThanOrEqual(80);

      const transfer = await params('transfer');
      expect(transfer).not.toHaveProperty('serviceName');
      expect(Object.keys(transfer).sort()).toEqual(['dealReference', 'department', 'serviceType']);

      // Every task notice of every recipient carries the same name (shared notices), and only allowlisted keys.
      for (const n of await h.notices('task_new')) {
        expect(Object.keys(n.params).every((k) => ['dealReference', 'department', 'serviceType', 'serviceName'].includes(k)), JSON.stringify(n.params)).toBe(true);
        expect(JSON.stringify(n.params)).not.toMatch(/paise|amount|price|selling|margin|mobile|phone|@/i);
      }
      // The inbox read passes the name through to the recipient.
      const box = await h.inbox(PURCHASE);
      const hotelItem = box.items.find((i) => i.taskId === h.taskOf(b, 'hotel'));
      expect(hotelItem?.params).toMatchObject({ serviceName: 'Synthetic Hotel (fixture) · Synthetic City' });
    });
  });
});

describe('task_assigned, supplier_confirmed and task_completed name the service', () => {
  it('a reassignment notice carries the name of the task it hands over', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      await h.noticesOn();
      const b = await h.book([FLIGHT_ITEM]);
      const flight = h.taskOf(b, 'flight');
      await h.claim(FLIGHT, DEAL);
      await h.one(MANAGER, SQL.groupReassign, [DEAL, U.movedStaff, U.salesAhmedabad, 'Synthetic: covering for leave', rid()]);
      const [assigned] = (await h.notices('task_assigned', U.salesAhmedabad)).filter((n) => n.task_id === flight);
      expect(assigned?.params.serviceName).toBe(await nameOf(flight));
      expect(assigned?.params.serviceName).toEqual(expect.any(String));
    });
  });

  it('supplier confirmation and completion tell the Sales owner with the service name', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      const b = await h.book([HOTEL_ITEM, TRANSFER_ITEM]);
      const hotel = h.taskOf(b, 'hotel');
      const transfer = h.taskOf(b, 'transfer');
      await outbox(hotel, 'fulfilment.supplier_confirmed');
      await outbox(hotel, 'fulfilment.task_completed');
      await outbox(transfer, 'fulfilment.task_completed');
      const [confirmed] = await forTask('supplier_confirmed', hotel);
      expect(confirmed).toMatchObject({ recipient_user_id: OWNER.userId, params: { serviceType: 'hotel', serviceName: 'Synthetic Hotel (fixture) · Synthetic City' } });
      const [done] = await forTask('task_completed', hotel);
      expect(done?.params.serviceName).toBe('Synthetic Hotel (fixture) · Synthetic City');
      const [doneTransfer] = await forTask('task_completed', transfer);
      expect(doneTransfer?.params).not.toHaveProperty('serviceName');
    });
  });
});

describe('no name from personal or free-text facts', () => {
  it('a hotel known only by its free-text preferences writes no name (the preferences never reach a notice)', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      const b = await h.book([HOTEL_ITEM]);
      const hotel = h.taskOf(b, 'hotel');
      // SYNTHETIC FIXTURE STEP: confirmed facts are guarded; the guard is set aside inside this rolled-back transaction.
      await owner('set local session_replication_role = replica');
      await owner(
        `update public.service_item_facts f
         set facts = (f.facts - 'hotelName' - 'city') || jsonb_build_object('preferences', 'Synthetic: sea view for Example Traveller, near the beach')
         from public.fulfilment_tasks t where t.id = $1 and f.service_item_id = t.service_item_id`,
        [hotel],
      );
      await owner('set local session_replication_role = origin');
      expect(await nameOf(hotel)).toBeNull();
      // A notice written now (supplier confirmed) keeps the old params, with no trace of the preferences.
      await outbox(hotel, 'fulfilment.supplier_confirmed');
      for (const n of await forTask('supplier_confirmed', hotel)) {
        expect(n.params).not.toHaveProperty('serviceName');
        expect(JSON.stringify(n.params)).not.toMatch(/sea view|Example Traveller|beach/);
      }
    });
  });

  it('a passport task writes no name', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      const b = await h.book([PASSPORT_ITEM]);
      const passport = h.taskOf(b, 'passport');
      expect(await nameOf(passport)).toBeNull();
      const news = await forTask('task_new', passport);
      expect(news.length).toBeGreaterThan(0);
      for (const n of news) expect(n.params).not.toHaveProperty('serviceName');
    });
  });
});

describe('existing notices are unchanged', () => {
  it('rows written before the name existed (old params) still pass the check and keep their params', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      const b = await h.book([HOTEL_ITEM, TRANSFER_ITEM]);
      // SYNTHETIC FIXTURE STEP: a notice as the old writer left it (no serviceName), as rows already live are.
      const hotel = h.taskOf(b, 'hotel');
      await owner('set local session_replication_role = replica'); // the notices guard refuses a params change
      const [old] = await owner<{ id: string; params: Record<string, unknown> }>(
        `update public.staff_notices set params = params - 'serviceName' where task_id = $1 and kind = 'task_new'
         returning id, params`, [hotel]);
      await owner('set local session_replication_role = origin');
      expect(old).toBeDefined();
      expect(Object.keys(old!.params).sort()).toEqual(['dealReference', 'department', 'serviceType']);
      expect(await paramsOk(old!.params)).toBe(true);
      // Every notice row in the database passes the check, with or without the name.
      expect(await owner<{ n: number }>('select count(*)::int as n from public.staff_notices where not authz.notice_params_ok(params)')).toEqual([{ n: 0 }]);
      // The migration rewrote nothing: the old row reads back exactly as it was left.
      const [again] = await owner<{ params: Record<string, unknown> }>('select params from public.staff_notices where id = $1', [old!.id]);
      expect(again!.params).toEqual(old!.params);
    });
  });
});

describe('the name is cleaned and limited', () => {
  it('control characters become spaces, ends are trimmed, and the name is cut to 80 characters', async () => {
    await asOwner(db, async () => {
      const b = await h.book([HOTEL_ITEM]);
      const hotel = h.taskOf(b, 'hotel');
      // SYNTHETIC FIXTURE STEP: confirmed facts are guarded; the guard is set aside inside this rolled-back transaction.
      const setFacts = async (hotelName: string, city: string) => {
        await owner('set local session_replication_role = replica');
        await owner(
          `update public.service_item_facts f set facts = f.facts || jsonb_build_object('hotelName', $2::text, 'city', $3::text)
           from public.fulfilment_tasks t where t.id = $1 and f.service_item_id = t.service_item_id`,
          [hotel, hotelName, city],
        );
        await owner('set local session_replication_role = origin');
      };
      await setFacts('  Synthetic\nLake\tHotel\u0007 ', 'Synthetic City');
      const cleaned = await nameOf(hotel);
      expect(cleaned).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(cleaned).toMatch(/^Synthetic Lake Hotel/);
      expect(cleaned).toMatch(/Synthetic City$/);

      await setFacts('S'.repeat(120), 'Synthetic City');
      const long = await nameOf(hotel);
      expect(long).toHaveLength(80);
      expect(await paramsOk({ serviceName: long })).toBe(true);

      // Nothing known: no name (the notice keeps the old params).
      await setFacts('', '');
      expect(await nameOf(hotel)).toBeNull();
    });
  });

  it('clients cannot call the name function', async () => {
    await asOwner(db, async () => {
      const b = await h.book([HOTEL_ITEM]);
      const r = await h.attempt(PURCHASE, 'select authz.notice_service_name($1) as r', [h.taskOf(b, 'hotel')]);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('42501');
    });
  });
});

describe('the params check', () => {
  it('accepts serviceName of 1 to 80 characters with any letters, middle dots and brackets', async () => {
    await asOwner(db, async () => {
      expect(await paramsOk({ dealReference: 'SYN-DEL-001', department: 'purchase', serviceType: 'hotel', serviceName: 'Synthetic Hotel (fixture) · Synthetic City' })).toBe(true);
      expect(await paramsOk({ serviceName: 'x'.repeat(80) })).toBe(true);
      expect(await paramsOk({ serviceName: 'Hôtel Exemple · Genève' })).toBe(true);
    });
  });

  it('refuses an empty, too long, control-character or non-text serviceName', async () => {
    await asOwner(db, async () => {
      for (const bad of ['', 'x'.repeat(81), 'Hotel\nCity', 'Hotel\tCity', 42, null, ['Hotel']]) {
        expect(await paramsOk({ serviceName: bad }), JSON.stringify(bad)).toBe(false);
      }
    });
  });

  it('keeps every other rule (reference-like values, departments, no unknown keys)', async () => {
    await asOwner(db, async () => {
      expect(await paramsOk({ dealReference: 'Synthetic Hotel (fixture)' })).toBe(false);
      expect(await paramsOk({ serviceType: 'hotel · city' })).toBe(false);
      expect(await paramsOk({ department: 'sales' })).toBe(false);
      expect(await paramsOk({ customerName: 'Synthetic' })).toBe(false);
      expect(await paramsOk({ versionNo: 2, status: 'approved', refNo: 'SP-2026-000001' })).toBe(true);
      expect(await paramsOk([])).toBe(false);
    });
  });
});
