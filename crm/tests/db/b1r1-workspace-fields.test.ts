import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { FLIGHT, FLIGHT_2, FLIGHT_ITEM, SELLING, VISA_DESK } from './acc-support';
import {
  DEAL, HOTEL_ITEM, type Item, MANAGER, NEW_SELLING, PURCHASE, TRANSFER_ITEM, U, U2, VISA_ITEM, rid,
} from './acc3-relb-support';
import { auditHelpers } from './audit-support';
import { LEG_DEL_GOI, typedFlight } from './flight-support';

/**
 * Batch 1 release 1, package H (migration 20261227000110): new keys of the two
 * desk reads.
 *   - purchase_workspace: canMoveFinished, moveCandidates, changeWaiting.
 *   - flight_workspace: canMoveFinished, moveAssigneeUserId, moveCandidates.
 * canReassign and reassignCandidates answer as before in every state, and no
 * read carries a selling amount. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = auditHelpers(() => db);
const { one, owner } = h;

/** A second Purchase person (synthetic; the role is added inside the transaction). */
const PURCHASE_2: Actor = { userId: U.salesAhmedabad };
const PARTY = { paxTotal: 4, adults: 3, children: 1, infants: 0 };
const SECOND_FLIGHT: Item = { ...FLIGHT_ITEM, facts: typedFlight([LEG_DEL_GOI]) };
const FLIGHT_READ = 'select public.flight_workspace($1) as r';
type Person = { userId: string; name: string };
type PurchaseRead = { canReassign: boolean; reassignCandidates: Person[]; canMoveFinished: boolean; moveCandidates: Person[];
  changeWaiting: { refNo: string } | null };
type FlightRead = { canReassign: boolean; assigneeUserId: string | null; reassignCandidates: Person[]; canMoveFinished: boolean;
  moveAssigneeUserId: string | null; moveCandidates: Person[] };

const OFF = { canMoveFinished: false, moveCandidates: [] };
const NO_REASSIGN = { canReassign: false, reassignCandidates: [] };

/** Reads a workspace and checks that no selling amount is in it. */
async function read<T>(actor: Actor, sql: string, id: string): Promise<T> {
  const value = await one<T>(actor, sql, [id]);
  expect(value).not.toBeNull();
  h.expectNoAmountIn(value, [SELLING, NEW_SELLING], 'workspace');
  return value;
}
const purchaseRead = (actor: Actor, taskId: string) => read<PurchaseRead>(actor, 'select public.purchase_workspace($1) as r', taskId);
const flightRead = (actor: Actor) => read<FlightRead>(actor, FLIGHT_READ, DEAL);
/** Everybody with the active role of a desk, without `except`, as the reads list them. */
async function deskPeople(role: string, except: string): Promise<Person[]> {
  await resetActor(db);
  return owner<Person>(
    `select p.user_id::text as "userId", p.display_name as name from public.staff_profiles p
     where p.status = 'active' and p.user_id <> $2 and exists (
       select 1 from public.memberships m join public.deals d on d.legal_entity_id = m.legal_entity_id
       where d.id = $3 and m.user_id = p.user_id and m.role_code = $1 and m.status = 'active')
     order by p.display_name, p.user_id`, [role, except, DEAL]);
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

describe('purchase_workspace', () => {
  it('offers the move to the Manager for an open booked task only; the reassign keys answer as before', async () => {
    await asOwner(db, async () => {
      const b = await h.approvedDeal([HOTEL_ITEM, TRANSFER_ITEM]);
      const task = h.taskOf(b, 'hotel');
      await h.addRole(PURCHASE_2.userId!, 'purchase');
      const others = await deskPeople('purchase', PURCHASE.userId!);
      expect(others.map((p) => p.userId)).toContain(PURCHASE_2.userId);
      const desk = [PURCHASE, PURCHASE_2];

      // Not taken.
      for (const actor of [MANAGER, ...desk]) expect(await purchaseRead(actor, task)).toMatchObject({ ...OFF, ...NO_REASSIGN, changeWaiting: null });
      // In progress: the Manager reassigns, as before.
      await h.readyToConfirm(task);
      expect(await purchaseRead(MANAGER, task)).toMatchObject({ ...OFF, canReassign: true, reassignCandidates: others });
      for (const actor of desk) expect(await purchaseRead(actor, task)).toMatchObject({ ...OFF, ...NO_REASSIGN });
      // Booked: the Manager moves it.
      await h.confirmSupplier(task);
      expect(await purchaseRead(MANAGER, task)).toMatchObject({ ...NO_REASSIGN, canMoveFinished: true, moveCandidates: others, changeWaiting: null });
      for (const actor of desk) expect(await purchaseRead(actor, task)).toMatchObject({ ...OFF, ...NO_REASSIGN });
      // Closed.
      await closeTask(task);
      expect(await purchaseRead(MANAGER, task)).toMatchObject({ ...OFF, ...NO_REASSIGN });
    });
  });

  it('a completed Visa task offers no move here', async () => {
    await asOwner(db, async () => {
      await h.addRole(VISA_DESK.userId!, 'visa');
      const b = await h.approvedDeal([HOTEL_ITEM, VISA_ITEM], { trip: PARTY });
      const task = h.taskOf(b, 'visa');
      await h.completeTask(task, VISA_DESK.userId!);
      expect(await purchaseRead(MANAGER, task)).toMatchObject({ ...OFF, ...NO_REASSIGN, changeWaiting: null });
    });
  });

  it('changeWaiting names the approved change of this service until it is applied', async () => {
    await asOwner(db, async () => {
      const b = await h.approvedDeal([HOTEL_ITEM, TRANSFER_ITEM]);
      const task = h.taskOf(b, 'hotel');
      const transfer = h.taskOf(b, 'transfer');
      const item = b.itemIds[0]!;
      await h.supplierBooked(task);
      const waiting = async (actor: Actor, t: string) => (await purchaseRead(actor, t)).changeWaiting;
      const cr = await h.requestChange({ itemIds: [item] });
      const v = await h.openChange(cr.changeRequestId);
      await h.newTotal(v.versionId, await h.editHotel(item, v.versionId, v.rowVersion));
      await h.submitChange(cr.changeRequestId, [item]);
      // Sent, not approved yet.
      expect(await waiting(PURCHASE, task)).toBeNull();
      await h.decideChange(cr.changeRequestId, 'approve');
      const { ref_no: refNo } = await h.crRow(cr.changeRequestId);
      expect(refNo).toBeTruthy();
      for (const actor of [PURCHASE, MANAGER]) {
        expect(await waiting(actor, task)).toEqual({ refNo });
        // The transfer is not part of the change.
        expect(await waiting(actor, transfer)).toBeNull();
      }
      const [x] = await h.reconfirmations(cr.changeRequestId);
      await h.recordReconfirm(x!.id, task, { newRatePaise: '12000000' });
      expect((await h.crRow(cr.changeRequestId)).status).toBe('applied');
      expect(await waiting(PURCHASE, task)).toBeNull();
    });
  });
});

describe('flight_workspace', () => {
  const NO_MOVE = { ...OFF, moveAssigneeUserId: null };

  it('offers the move to the Manager when open flights are finished and none is in progress; the reassign keys answer as before', async () => {
    await asOwner(db, async () => {
      const b = await h.approvedDeal([HOTEL_ITEM, FLIGHT_ITEM, SECOND_FLIGHT]);
      await h.addFlightPeople();
      const [first, second] = [h.taskOf(b, 'flight', 0), h.taskOf(b, 'flight', 1)];
      const from = FLIGHT.userId!;
      const others = await deskPeople('flight', from);
      expect(others.map((p) => p.userId)).toEqual(expect.arrayContaining([FLIGHT_2.userId, U2.flightJodhpur]));
      const desk = [FLIGHT, FLIGHT_2];

      // Not taken.
      for (const actor of [MANAGER, ...desk]) expect(await flightRead(actor)).toMatchObject({ ...NO_MOVE, ...NO_REASSIGN });
      // In progress, then one finished: the Manager reassigns, as before.
      await one(FLIGHT, 'select public.flight_group_claim($1, $2) as r', [DEAL, rid()]);
      const reassign = { ...NO_MOVE, canReassign: true, assigneeUserId: from, reassignCandidates: others };
      expect(await flightRead(MANAGER)).toMatchObject(reassign);
      await h.completeTask(first, from);
      expect(await flightRead(MANAGER)).toMatchObject(reassign);
      for (const actor of desk) expect(await flightRead(actor)).toMatchObject({ ...NO_MOVE, ...NO_REASSIGN });
      // All finished: the Manager moves them.
      await h.completeTask(second, from);
      expect(await flightRead(MANAGER)).toMatchObject({ ...NO_REASSIGN, assigneeUserId: null, canMoveFinished: true, moveAssigneeUserId: from,
        moveCandidates: others });
      for (const actor of desk) expect(await flightRead(actor)).toMatchObject({ ...NO_MOVE, ...NO_REASSIGN });
      // One closed: the other can still move. Both closed: there is no Flight work to read, as before.
      await closeTask(first);
      expect(await flightRead(MANAGER)).toMatchObject({ canMoveFinished: true, moveAssigneeUserId: from });
      await closeTask(second);
      expect(await one(MANAGER, FLIGHT_READ, [DEAL])).toBeNull();
    });
  });

  it('a Manager who also has the Flight role is offered neither', async () => {
    await asOwner(db, async () => {
      const b = await h.approvedDeal([HOTEL_ITEM, FLIGHT_ITEM]);
      await h.addFlightPeople();
      await h.completeTask(h.taskOf(b, 'flight'), FLIGHT.userId!);
      expect(await flightRead(MANAGER)).toMatchObject({ canMoveFinished: true });
      await h.addRole(MANAGER.userId!, 'flight');
      expect(await flightRead(MANAGER)).toMatchObject({ ...NO_MOVE, ...NO_REASSIGN });
    });
  });
});
