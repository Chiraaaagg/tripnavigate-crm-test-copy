import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { ANON, FLIGHT, FLIGHT_2, FLIGHT_ITEM, VISA_DESK } from './acc-support';
import {
  ACC, DEAL, HOTEL_ITEM, type Item, MANAGER, OWNER, PURCHASE, REASON, SUPER, TRANSFER_ITEM, U, U2, VISA_ITEM, rid,
} from './acc3-relb-support';
import { SQL3, VISA_J2 } from './acc3-support';
import { auditHelpers } from './audit-support';
import { LEG_DEL_GOI, typedFlight } from './flight-support';

/**
 * Batch 1 release 2, package N (migration 20261228000600): the person whose
 * work the branch Manager moves gets one notice, task_moved_away.
 *   - public.purchase_task_reassign with four arguments: booked Purchase work,
 *     work in progress, completed Visa work.
 *   - public.flight_group_reassign: one notice per moved flight.
 *   - The notice names the Deal, the desk and the service; no customer name,
 *     no reason, no amount. Its recipient reads it while they hold the desk role.
 * Every scenario runs in one rolled-back owner transaction; synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = auditHelpers(() => db);
const { one, owner, refused } = h;

const KIND = 'task_moved_away';
const PURCHASE_2: Actor = { userId: U.salesAhmedabad };
const FIRST = PURCHASE.userId!;
const SECOND = PURCHASE_2.userId!;
const MOVE = 'select public.purchase_task_reassign($1, $2, $3, $4) as r';
const MOVE_THREE = 'select public.purchase_task_reassign($1, $2, $3) as r';
const MOVE_FLIGHTS = 'select public.flight_group_reassign($1, $2, $3, $4, $5) as r';
const MOVE_REASON = 'Synthetic: the first holder is away this month';
const PURCHASE_CLAIM = 'select public.purchase_task_claim($1) as r';
const FLIGHT_CLAIM = 'select public.flight_group_claim($1, $2) as r';
const MARK = 'select public.notice_mark($1, $2) as r';
const HOTEL_NAME = 'Synthetic Hotel (fixture) · Synthetic City';
type Moved = { taskId: string; outcome: string };

const move = (taskId: string, from = FIRST, to = SECOND, reason: string | null = MOVE_REASON) =>
  one<Moved>(MANAGER, MOVE, [taskId, from, to, reason]);
const away = async () => {
  await resetActor(db);
  return h.notices(KIND);
};
/** [recipient, task] of every notice of the kind, sorted. */
const awayPairs = async () => (await away()).map((n) => [n.recipient_user_id, n.task_id]).sort();
const dealReference = async () => (await owner<{ r: string }>('select reference as r from public.deals where id = $1', [DEAL]))[0]!.r;
const serviceName = async (task: string) => (await owner<{ r: string | null }>('select authz.notice_service_name($1) as r', [task]))[0]!.r;
/** What `actor` reads of the kind: the inbox and the table itself. */
async function reads(actor: Actor): Promise<{ inbox: string[]; rows: string[] }> {
  const inbox = (await h.inbox(actor)).items.filter((i) => i.kind === KIND).map((i) => i.noticeId);
  const rows = (await h.run<{ id: string }>(actor, `select id from public.staff_notices where kind = '${KIND}'`)).map((r) => r.id);
  await resetActor(db);
  return { inbox, rows };
}
/** SYNTHETIC FIXTURE STEP: the person's staff account is closed. */
async function deactivate(user: string): Promise<void> {
  await resetActor(db);
  await owner(
    `update public.staff_profiles set status = 'inactive', deactivated_at = now(), deactivation_reason = 'SYNTHETIC FIXTURE test' where user_id = $1`, [user]);
}
/** SYNTHETIC FIXTURE STEP: the task as an applied service removal leaves it. */
async function closeTask(taskId: string): Promise<void> {
  await resetActor(db);
  // The closing change request is not under test: foreign keys are triggers, off for this one statement.
  await owner('set local session_replication_role = replica');
  await owner(
    `update public.fulfilment_tasks
        set closed_state = 'cancelled', closed_at = now(), closed_by = $2, closed_change_request_id = gen_random_uuid()
      where id = $1`, [taskId, MANAGER.userId]);
  await owner('set local session_replication_role = origin');
}
/** Hotel booked with its supplier, transfer not taken, a second Purchase person active, notices on. */
async function bookedHotel() {
  const b = await h.approvedDeal([HOTEL_ITEM, TRANSFER_ITEM]);
  const task = h.taskOf(b, 'hotel');
  await h.supplierBooked(task);
  await h.addRole(SECOND, 'purchase');
  await h.noticesOn();
  return { task, transfer: h.taskOf(b, 'transfer') };
}

describe('booked Purchase work', () => {
  it('the previous holder gets one notice with the Deal, the desk and the service; the new holder gets theirs as before', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      const seen = new Set((await h.notices()).map((n) => n.id));
      expect(await move(task)).toEqual({ taskId: task, outcome: 'created' });

      const fresh = (await h.notices()).filter((n) => !seen.has(n.id));
      expect(fresh.map((n) => [n.kind, n.recipient_user_id, n.task_id]).sort()).toEqual([
        ['task_assigned', SECOND, task], [KIND, FIRST, task],
      ].sort());
      const params = { dealReference: await dealReference(), department: 'purchase', serviceType: 'hotel', serviceName: HOTEL_NAME };
      for (const n of fresh) expect(n.params, n.kind).toEqual(params);
      const [n] = await away();
      expect(n).toMatchObject({ priority: 'normal', deal_id: DEAL, subject_kind: 'task', subject_id: task, shared_key: null,
        actor_user_id: MANAGER.userId, read_at: null, done_at: null, resolved_at: null });
      expect(n!.dedup_key).toMatch(new RegExp(`^${KIND}:${task}:${FIRST}:[0-9]+$`));

      // The audit row is as in release 1: it alone keeps the reason.
      const audits = (await h.audits('fulfilment.task_reassigned')).filter((a) => a.target_id === task);
      expect(audits).toEqual([{ target_type: 'fulfilment_task', target_id: task, reason: MOVE_REASON,
        details: { dealId: DEAL, fromUserId: FIRST, toUserId: SECOND, status: 'supplier_confirmed' } }]);
    });
  });

  it('carries no customer name, no staff name, no reason and no amount', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await move(task);
      const stored = JSON.stringify((await away())[0]);
      const names = await owner<{ n: string }>(
        `select full_name as n from public.deal_travellers where deal_id = $1
         union select title from public.deals where id = $1
         union select display_name from public.staff_profiles where user_id in ($2, $3, $4)`, [DEAL, FIRST, SECOND, MANAGER.userId]);
      expect(names.length).toBeGreaterThan(4);
      for (const { n } of names) expect(stored).not.toContain(n);
      expect(stored).not.toContain(MOVE_REASON);
      expect(stored).not.toMatch(/paise|amount|price|selling|margin|reason"?:"?Synthetic/i);
    });
  });

  it('the same move again writes no second notice', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await move(task);
      const before = await h.notices();
      expect(await move(task)).toEqual({ taskId: task, outcome: 'existing' });
      expect(await h.notices()).toEqual(before);
      expect(await awayPairs()).toEqual([[FIRST, task]]);
    });
  });

  it('a previous holder who is no longer active gets none; the new holder still gets theirs', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await deactivate(FIRST);
      expect(await move(task)).toMatchObject({ outcome: 'created' });
      expect(await away()).toEqual([]);
      expect((await h.notices('task_assigned', SECOND)).map((n) => n.task_id)).toEqual([task]);
    });
  });

  it('a Manager who moves their own work gets none', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await h.addRole(MANAGER.userId!, 'purchase');
      await move(task, FIRST, MANAGER.userId!);
      expect(await awayPairs()).toEqual([[FIRST, task]]);
      expect(await move(task, MANAGER.userId!, SECOND)).toMatchObject({ outcome: 'created' });
      expect(await awayPairs()).toEqual([[FIRST, task]]);
    });
  });

  it('a refused move writes none, and none is written while notices are off', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await refused(PURCHASE_2, MOVE, [task, FIRST, SECOND, MOVE_REASON], 'not_authorized', '42501');
      await refused(MANAGER, MOVE, [task, FIRST, OWNER.userId, MOVE_REASON], 'invalid_input', '22023');
      expect(await away()).toEqual([]);
      await h.noticesOn(false);
      expect(await move(task)).toMatchObject({ outcome: 'created' });
      expect(await away()).toEqual([]);
    });
  });

  it('queues no push message; the notice of the new holder still does', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await one(SUPER, SQL3.setPush, [true, REASON]);
      for (const actor of [PURCHASE, PURCHASE_2]) {
        await one(actor, SQL3.pushRegister, [`https://fcm.googleapis.com/fcm/send/${rid()}`, `B${'A'.repeat(86)}`, 'A'.repeat(22), 'Chrome on Windows', rid()]);
      }
      await move(task);
      expect(await awayPairs()).toEqual([[FIRST, task]]);
      expect(await owner(
        `select n.kind, n.recipient_user_id as who from public.staff_push_jobs j join public.staff_notices n on n.id = j.notice_id`,
      )).toEqual([{ kind: 'task_assigned', who: SECOND }]);
    });
  });
});

describe('Purchase work in progress', () => {
  it('moved without a reason: the previous holder is told; a service without a name leaves the name out', async () => {
    await asOwner(db, async () => {
      const { transfer } = await bookedHotel();
      await one(PURCHASE, PURCHASE_CLAIM, [transfer]);
      expect(await move(transfer, FIRST, SECOND, null)).toEqual({ taskId: transfer, outcome: 'created' });
      expect(await move(transfer, FIRST, SECOND, null)).toEqual({ taskId: transfer, outcome: 'existing' });
      expect(await h.taskRow(transfer)).toMatchObject({ status: 'in_progress', assignee_user_id: SECOND });
      const rows = await away();
      expect(rows.map((n) => [n.recipient_user_id, n.task_id])).toEqual([[FIRST, transfer]]);
      expect(rows[0]!.params).toEqual({ dealReference: await dealReference(), department: 'purchase', serviceType: 'transfer' });
      expect((await reads(PURCHASE)).inbox).toEqual([rows[0]!.id]);
    });
  });

  it('the command with three arguments writes none', async () => {
    await asOwner(db, async () => {
      const { transfer } = await bookedHotel();
      await one(PURCHASE, PURCHASE_CLAIM, [transfer]);
      expect(await one<Moved>(MANAGER, MOVE_THREE, [transfer, FIRST, SECOND])).toMatchObject({ outcome: 'created' });
      expect(await away()).toEqual([]);
      expect((await h.notices('task_assigned', SECOND)).map((n) => n.task_id)).toEqual([transfer]);
    });
  });
});

describe('completed Visa work', () => {
  it('the previous holder gets one notice naming the country, and reads it as a Visa person', async () => {
    await asOwner(db, async () => {
      await h.addRole(VISA_DESK.userId!, 'visa');
      const b = await h.approvedDeal([HOTEL_ITEM, VISA_ITEM], { trip: { paxTotal: 4, adults: 3, children: 1, infants: 0 } });
      const task = h.taskOf(b, 'visa');
      await one(VISA_DESK, 'select public.visa_task_claim($1) as r', [task]);
      await h.completeTask(task, VISA_DESK.userId!);
      await h.noticesOn();
      expect(await move(task, VISA_DESK.userId!, VISA_J2.userId!)).toEqual({ taskId: task, outcome: 'created' });
      expect(await move(task, VISA_DESK.userId!, VISA_J2.userId!)).toEqual({ taskId: task, outcome: 'existing' });
      const rows = await away();
      expect(rows.map((n) => [n.recipient_user_id, n.task_id])).toEqual([[VISA_DESK.userId, task]]);
      expect(rows[0]!.params).toEqual({ dealReference: await dealReference(), department: 'visa', serviceType: 'visa', serviceName: 'France' });
      expect(await reads(VISA_DESK)).toEqual({ inbox: [rows[0]!.id], rows: [rows[0]!.id] });
      expect(await reads(VISA_J2)).toEqual({ inbox: [], rows: [] });
    });
  });
});

describe('Flight work', () => {
  const FROM = FLIGHT.userId!;
  const TO = FLIGHT_2.userId!;
  const THIRD = U2.flightJodhpur;
  const SECOND_FLIGHT: Item = { ...FLIGHT_ITEM, facts: typedFlight([LEG_DEL_GOI]) };
  const moveFlights = (requestId = rid()) =>
    one<{ taskIds: string[]; outcome: string }>(MANAGER, MOVE_FLIGHTS, [DEAL, FROM, TO, MOVE_REASON, requestId]);
  /** Two flights booked on the Deal, three Flight people active, notices on; nobody has taken the flights. */
  async function twoFlights() {
    const b = await h.approvedDeal([HOTEL_ITEM, FLIGHT_ITEM, SECOND_FLIGHT]);
    await h.addFlightPeople();
    await h.noticesOn();
    return [h.taskOf(b, 'flight', 0), h.taskOf(b, 'flight', 1)] as const;
  }
  /** SYNTHETIC FIXTURE STEP: a flight taken by `user`, as the old claim of one task left it. */
  const take = async (taskId: string, user: string) => {
    await resetActor(db);
    await owner(`update public.fulfilment_tasks set status = 'in_progress', assignee_user_id = $2 where id = $1`, [taskId, user]);
  };
  const states: Array<[string, (a: string, b: string) => Promise<void>]> = [
    ['in progress', async () => { await one(FLIGHT, FLIGHT_CLAIM, [DEAL, rid()]); }],
    ['finished', async (a, b) => { await h.completeTask(a, FROM); await h.completeTask(b, FROM); }],
    ['one in progress and one finished', async (a) => { await one(FLIGHT, FLIGHT_CLAIM, [DEAL, rid()]); await h.completeTask(a, FROM); }],
  ];

  for (const [name, prepare] of states) {
    it(`flights ${name}: one notice per moved flight; a repeat writes no more`, async () => {
      await asOwner(db, async () => {
        const [a, b] = await twoFlights();
        await prepare(a, b);
        const request = rid();
        expect([...(await moveFlights(request)).taskIds].sort()).toEqual([a, b].sort());
        const rows = await away();
        expect(rows.map((n) => [n.recipient_user_id, n.task_id]).sort()).toEqual([[FROM, a], [FROM, b]].sort());
        for (const n of rows) {
          expect(n.params).toEqual({ dealReference: await dealReference(), department: 'flight', serviceType: 'flight',
            serviceName: await serviceName(n.task_id!) });
          expect(JSON.stringify(n)).not.toContain(MOVE_REASON);
        }
        expect((await h.notices('task_assigned', TO)).map((n) => n.task_id).sort()).toEqual([a, b].sort());

        // The same request and a new one: nothing is left to move.
        expect(await moveFlights(request)).toMatchObject({ outcome: 'existing' });
        expect(await moveFlights()).toMatchObject({ outcome: 'existing', taskIds: [] });
        expect(await away()).toHaveLength(2);
        expect((await reads(FLIGHT)).inbox.sort()).toEqual(rows.map((n) => n.id).sort());
        expect(await reads(FLIGHT_2)).toEqual({ inbox: [], rows: [] });
      });
    });
  }

  it('a flight that stays with another person writes none', async () => {
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await h.completeTask(a, THIRD);
      await take(b, FROM);
      expect(await moveFlights()).toMatchObject({ taskIds: [b] });
      expect(await awayPairs()).toEqual([[FROM, b]]);
    });
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await take(a, FROM);
      await take(b, TO);
      expect(await moveFlights()).toMatchObject({ taskIds: [a] });
      expect(await awayPairs()).toEqual([[FROM, a]]);
    });
  });

  it('a previous holder who is no longer active gets none', async () => {
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await h.completeTask(a, FROM);
      await h.completeTask(b, FROM);
      await deactivate(FROM);
      expect(await moveFlights()).toMatchObject({ outcome: 'updated' });
      expect(await away()).toEqual([]);
      expect(await h.notices('task_assigned', TO)).toHaveLength(2);
    });
  });
});

describe('who can read the notice', () => {
  it('only its recipient; it opens the task and can be marked done', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await move(task);
      const id = (await away())[0]!.id;
      const item = (await h.inbox(PURCHASE)).items.find((i) => i.noticeId === id);
      expect(item).toMatchObject({ kind: KIND, priority: 'normal', taskId: task, department: 'purchase', link: { kind: 'task', id: task } });
      expect(await reads(PURCHASE)).toEqual({ inbox: [id], rows: [id] });
      for (const actor of [PURCHASE_2, MANAGER, OWNER, ACC]) {
        expect(await reads(actor), actor.userId!).toEqual({ inbox: [], rows: [] });
        await refused(actor, MARK, [id, 'done'], 'not_found', 'P0002');
      }
      await refused(ANON, 'select id as r from public.staff_notices', [], 'permission denied for table staff_notices', '42501');
      expect(await one(PURCHASE, MARK, [id, 'done'])).toMatchObject({ noticeId: id, doneAt: expect.anything() });
    });
  });

  it('it stays readable after the task is closed', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await move(task);
      await closeTask(task);
      const id = (await away())[0]!.id;
      expect(await reads(PURCHASE)).toEqual({ inbox: [id], rows: [id] });
    });
  });

  it('it is not shown to a recipient without the role of the desk; the row stays', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await move(task);
      await h.dropRole(FIRST, 'purchase');
      // Another desk role does not open it.
      await h.addRole(FIRST, 'visa');
      expect(await reads(PURCHASE)).toEqual({ inbox: [], rows: [] });
      expect(await awayPairs()).toEqual([[FIRST, task]]);
    });
  });
});

describe('the registry and the replaced functions', () => {
  it('the kind is the last one, is no money kind and no work kind, and links to the task', async () => {
    const task = rid();
    const [r] = await db.query<{ k: string[]; money: boolean; work: boolean; link: unknown }>(
      `select authz.notice_kinds() as k, authz.notice_money_kind($1) as money, authz.notice_task_work_kind($1) as work,
              authz.notice_link($1, null, $2, 'task', $2) as link`, [KIND, task]);
    expect(r!.k.at(-1)).toBe(KIND);
    expect(r!.k.filter((x) => x === KIND)).toHaveLength(1);
    expect(r).toMatchObject({ money: false, work: false, link: { kind: 'task', id: task } });
  });

  it('attributes and grants are kept', async () => {
    const rows = await db.query(
      `select p.oid::regprocedure::text as fn, p.prosecdef as secdef, p.provolatile::text as volatile, p.proconfig as config,
              has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as staff,
              has_function_privilege('service_role', p.oid, 'execute') as service
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where (n.nspname = 'authz' and p.proname in ('notice_kinds', 'notice_link', 'notice_row_visible'))
          or p.oid in ('public.purchase_task_reassign(uuid, uuid, uuid, text)'::regprocedure,
                       'public.flight_group_reassign(uuid, uuid, uuid, text, uuid)'::regprocedure)
       order by p.proname`);
    const closed = { anon: false, staff: false, service: false };
    const staffOnly = { anon: false, staff: true, service: false };
    const fixedPath = ['search_path=""'];
    expect(rows).toEqual([
      { fn: expect.stringContaining('flight_group_reassign'), secdef: true, volatile: 'v', config: fixedPath, ...staffOnly },
      { fn: 'authz.notice_kinds()', secdef: false, volatile: 'i', config: fixedPath, ...closed },
      { fn: expect.stringContaining('authz.notice_link'), secdef: true, volatile: 's', config: fixedPath, ...closed },
      { fn: expect.stringContaining('authz.notice_row_visible'), secdef: false, volatile: 'i', config: null, ...closed },
      { fn: expect.stringContaining('purchase_task_reassign'), secdef: true, volatile: 'v', config: fixedPath, ...staffOnly },
    ]);
  });
});
