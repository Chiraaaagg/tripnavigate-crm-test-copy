import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { CONFLICT_STATE } from '../helpers/sqlstates';
import { FLIGHT, FLIGHT_2, FLIGHT_ITEM } from './acc-support';
import { DEAL, HOTEL_ITEM, type Item, MANAGER, REASON, U2, rid } from './acc3-relb-support';
import { auditHelpers, word } from './audit-support';
import { LEG_DEL_GOI, typedFlight } from './flight-support';

/**
 * Batch 1 release 1, package H (migration 20261227000100):
 * public.flight_group_reassign moves finished flights too.
 *   - A group in progress moves as before, and the open completed flights of
 *     the expected person move with it.
 *   - A group with no flight in progress moves its open completed flights.
 *   - After the move the new holder enters the airline charge and takes a later
 *     flight of the Deal.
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
const { one, owner, refused, refusedHint } = h;

const FROM = FLIGHT.userId!;
const TO = FLIGHT_2.userId!;
const THIRD = U2.flightJodhpur;
const SECOND_FLIGHT: Item = { ...FLIGHT_ITEM, facts: typedFlight([LEG_DEL_GOI]) };
const MOVE = 'select public.flight_group_reassign($1, $2, $3, $4, $5) as r';
const CLAIM = 'select public.flight_group_claim($1, $2) as r';
const CHARGE = 'select public.flight_cancellation_charge_set($1, $2::jsonb, $3, $4) as r';
const CANCEL_OPEN = 'select public.deal_cancellation_open($1, $2, $3) as r';
const CHARGE_FIELDS = JSON.stringify({ airlineChargePaise: '100000', refundExpectedPaise: '0', refundReportedPaise: null, note: null });
type Moved = { dealId: string; taskIds: string[]; toUserId: string; outcome: string };

/** A hotel and two flights booked on the Deal, three Flight people active; nobody has taken the flights. */
async function twoFlights() {
  const b = await h.approvedDeal([HOTEL_ITEM, FLIGHT_ITEM, SECOND_FLIGHT]);
  await h.addFlightPeople();
  await resetActor(db);
  return [h.taskOf(b, 'flight', 0), h.taskOf(b, 'flight', 1)] as const;
}
/** SYNTHETIC FIXTURE STEP: a flight taken by `user`, as the old claim of one task left it. */
const take = (taskId: string, user: string) =>
  owner(`update public.fulfilment_tasks set status = 'in_progress', assignee_user_id = $2 where id = $1`, [taskId, user]);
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
const move = (requestId = rid(), to = TO) => one<Moved>(MANAGER, MOVE, [DEAL, FROM, to, REASON, requestId]);
const state = async (taskId: string) => {
  const r = await h.taskRow(taskId);
  return [r.status, r.assignee_user_id];
};
const taskAudits = async () => (await h.audits('fulfilment.task_reassigned')).map((a) =>
  ({ task: a.target_id, reason: a.reason, from: a.details.fromUserId, to: a.details.toUserId, group: a.details.group, status: a.details.status }));
const groupAudits = async () => (await h.audits('flight.group_reassigned')).map((a) =>
  ({ reason: a.reason, tasks: [...(a.details.taskIds as string[])].sort(), from: a.details.fromUserIds, to: a.details.toUserId, status: a.details.status }));
async function assigned(): Promise<string[]> {
  await resetActor(db);
  return (await owner<{ u: string }>(
    `select user_id::text as u from public.deal_assignments where deal_id = $1 and assignment_kind = 'flight' and ended_at is null order by 1`,
    [DEAL])).map((r) => r.u);
}

describe('a group whose flights are all finished', () => {
  it('moves; the reason and the status stand in both audit rows; the same request answers once', async () => {
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await one(FLIGHT, CLAIM, [DEAL, rid()]);
      await h.completeTask(a, FROM);
      await h.completeTask(b, FROM);
      expect(await assigned()).toEqual([FROM]);
      await h.dropRole(FROM, 'flight');

      const request = rid();
      const r = await move(request);
      expect(r).toMatchObject({ dealId: DEAL, toUserId: TO, outcome: 'updated' });
      expect([...r.taskIds].sort()).toEqual([a, b].sort());
      for (const t of [a, b]) {
        expect(await state(t)).toEqual(['completed', TO]);
        expect(await h.taskRow(t)).toMatchObject({ completed_by: FROM });
      }
      expect(await assigned()).toEqual([TO]);
      const audits = await taskAudits();
      expect(audits.map((x) => x.task).sort()).toEqual([a, b].sort());
      for (const x of audits) expect(x).toMatchObject({ reason: REASON, from: FROM, to: TO, group: true, status: 'completed' });
      expect(await groupAudits()).toEqual([{ reason: REASON, tasks: [a, b].sort(), from: [FROM], to: TO, status: 'completed' }]);

      // The same request again: the stored answer. A new request: nothing is left to move.
      const replay = await move(request);
      expect(replay).toMatchObject({ outcome: 'existing' });
      expect([...replay.taskIds].sort()).toEqual([a, b].sort());
      expect(await move()).toMatchObject({ outcome: 'existing', taskIds: [] });
      expect(await taskAudits()).toHaveLength(2);
      expect(await groupAudits()).toHaveLength(1);
    });
  });

  it('refuses when a third person finished one of the flights', async () => {
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await h.completeTask(a, FROM);
      await h.completeTask(b, THIRD);
      await refused(MANAGER, MOVE, [DEAL, FROM, TO, REASON, rid()], 'task_conflict', CONFLICT_STATE);
      expect(await state(a)).toEqual(['completed', FROM]);
      expect(await state(b)).toEqual(['completed', THIRD]);
    });
  });

  it('keeps the checks of the caller, the target and the reason', async () => {
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await h.completeTask(a, FROM);
      await h.completeTask(b, FROM);
      for (const actor of [FLIGHT, FLIGHT_2] as Actor[]) {
        await refused(actor, MOVE, [DEAL, FROM, TO, REASON, rid()], 'not_authorized', '42501');
      }
      await refusedHint(MANAGER, MOVE, [DEAL, FROM, MANAGER.userId, REASON, rid()], 'invalid_input', /^toUserId$/, '22023');
      await refusedHint(MANAGER, MOVE, [DEAL, FROM, TO, 'too short', rid()], 'invalid_input', /^reason$/, '22023');
      expect(await state(a)).toEqual(['completed', FROM]);
    });
  });

  it('leaves a closed finished flight where it is', async () => {
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await h.completeTask(a, FROM);
      await h.completeTask(b, FROM);
      await closeTask(a);
      expect(await move()).toMatchObject({ outcome: 'updated', taskIds: [b] });
      expect(await state(a)).toEqual(['completed', FROM]);
      expect(await state(b)).toEqual(['completed', TO]);
      await closeTask(b);
      await refused(MANAGER, MOVE, [DEAL, FROM, TO, REASON, rid()], 'not_ready', '55000');
    });
  });
});

describe('a group with a flight in progress', () => {
  it('moves together as before', async () => {
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await one(FLIGHT, CLAIM, [DEAL, rid()]);
      const r = await move();
      expect([...r.taskIds].sort()).toEqual([a, b].sort());
      for (const t of [a, b]) expect(await state(t)).toEqual(['in_progress', TO]);
      expect(await assigned()).toEqual([TO]);
      expect((await taskAudits()).map((x) => x.status)).toEqual(['in_progress', 'in_progress']);
      expect((await groupAudits()).map((x) => x.status)).toEqual(['in_progress']);
    });
  });

  it('one flight in progress and one completed, both with the expected person: both move; the new holder enters the airline charge', async () => {
    await asOwner(db, async () => {
      const flights = await twoFlights();
      // The tickets stand on batch.flightTask, which is then finished; the other flight stays in progress.
      const batch = await h.flightBatch(DEAL, [1, 2, 3, 4]);
      const done = batch.flightTask;
      const working = flights.find((t) => t !== done)!;
      await h.completeTask(done, FROM);
      expect(await state(working)).toEqual(['in_progress', FROM]);
      await one(MANAGER, CANCEL_OPEN, [DEAL, REASON, rid()]);
      const charge = (actor: Actor) => h.attempt(actor, CHARGE, [batch.batchId, CHARGE_FIELDS, 0, rid()]);
      expect(word(await charge(FLIGHT_2))).toBe('not_authorized');

      const r = await move();
      expect([...r.taskIds].sort()).toEqual([done, working].sort());
      expect(await state(done)).toEqual(['completed', TO]);
      expect(await state(working)).toEqual(['in_progress', TO]);
      expect(Object.fromEntries((await taskAudits()).map((x) => [x.task, x.status]))).toEqual({ [done]: 'completed', [working]: 'in_progress' });
      expect(await groupAudits()).toEqual([{ reason: REASON, tasks: [done, working].sort(), from: [FROM], to: TO, status: 'in_progress' }]);
      expect(word(await charge(FLIGHT))).toBe('not_authorized');
      expect(word(await charge(FLIGHT_2))).toBe('ok');
    });
  });

  it('a flight finished by a third person, or closed, stays; the rest of the group moves', async () => {
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await h.completeTask(a, THIRD);
      await take(b, FROM);
      expect(await move()).toMatchObject({ outcome: 'updated', taskIds: [b] });
      expect(await state(a)).toEqual(['completed', THIRD]);
      expect(await state(b)).toEqual(['in_progress', TO]);
    });
    await asOwner(db, async () => {
      const [a, b] = await twoFlights();
      await h.completeTask(a, FROM);
      await closeTask(a);
      await take(b, FROM);
      expect(await move()).toMatchObject({ outcome: 'updated', taskIds: [b] });
      expect(await state(a)).toEqual(['completed', FROM]);
    });
  });
});

describe('after finished flights moved', () => {
  it('the new holder enters the airline charge; the first holder cannot', async () => {
    await asOwner(db, async () => {
      await h.approvedDeal([HOTEL_ITEM, FLIGHT_ITEM]);
      const batch = await h.flightBatch(DEAL, [1, 2, 3, 4]);
      await h.completeTask(batch.flightTask, FROM);
      await one(MANAGER, CANCEL_OPEN, [DEAL, REASON, rid()]);
      const charge = (actor: Actor) => h.attempt(actor, CHARGE, [batch.batchId, CHARGE_FIELDS, 0, rid()]);
      expect(word(await charge(FLIGHT_2))).toBe('not_authorized');
      expect(await move()).toMatchObject({ outcome: 'updated', taskIds: [batch.flightTask] });
      expect(word(await charge(FLIGHT))).toBe('not_authorized');
      expect(word(await charge(FLIGHT_2))).toBe('ok');
    });
  });

  it('the new holder takes a later flight of the Deal', async () => {
    await asOwner(db, async () => {
      const [a, later] = await twoFlights();
      await h.completeTask(a, FROM);
      expect(await state(later)).toEqual(['not_started', null]);
      await refused(FLIGHT_2, CLAIM, [DEAL, rid()], 'task_conflict', CONFLICT_STATE);
      expect(await move()).toMatchObject({ outcome: 'updated', taskIds: [a] });
      expect(await one(FLIGHT_2, CLAIM, [DEAL, rid()])).toMatchObject({ claimedTaskIds: [later] });
      expect(await state(later)).toEqual(['in_progress', TO]);
    });
  });
});
