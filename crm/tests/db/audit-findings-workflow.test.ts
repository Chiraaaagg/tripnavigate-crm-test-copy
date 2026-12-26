import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, createTestDb, resetActor } from '../helpers/db';
import { FLIGHT, FLIGHT_2, FLIGHT_ITEM, TRAVELLERS, VISA_DESK } from './acc-support';
import {
  ACTIVITY_ITEM, DEAL, HOTEL, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, REASON, SQLB, TRANSFER_ITEM, U, VISA_ITEM, rid,
} from './acc3-relb-support';
import { SECOND_HOTEL, auditHelpers, observed, word } from './audit-support';

/**
 * Audit scenarios of the booking workflow (branch claude/bug-audit-tests):
 * passengers in a draft, a supplier booked while a change is open, the work
 * that remains after a supplier confirmed, and repeated requests. Each
 * scenario runs once; "today" states what the database does, and an
 * `it.fails` test states the expected result where the two differ. When a
 * repair lands, the `it.fails` test starts to fail and becomes a normal test.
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
const see = <T>(name: string, scenario: () => Promise<T>) => observed(name, () => db, scenario);

/** A second Purchase person (synthetic; the role is added inside the transaction). */
const PURCHASE_2: Actor = { userId: U.salesAhmedabad };
const PARTY = { paxTotal: 4, adults: 3, children: 1, infants: 0 };
const RETURN_SQL = 'select public.accounts_review_return($1, $2, $3) as r';
const DISCARD_SQL = 'select public.booking_discard_draft($1, $2) as r';
const TRIP_SQL = 'select public.booking_trip_save($1, $2, $3::jsonb) as r';
const PROOFS_FOR_TASK = 'select public.traveller_id_proofs_for_task($1) as r';
const IDENTITY_SAVE = 'select public.traveller_identity_save($1, $2, $3, $4::jsonb) as r';
const CONFIRM_SUPPLIER = 'select public.purchase_supplier_confirm($1, $2, $3) as r';
const COST_PROPOSE = 'select public.purchase_cost_propose($1, $2, $3, $4::bigint, $5::date, $6, $7) as r';
const CANCEL_OPEN = 'select public.deal_cancellation_open($1, $2, $3) as r';
const CANCEL_SEND = 'select public.deal_cancellation_send($1, $2, $3) as r';
const CANCEL_DECIDE = 'select public.deal_cancellation_decide($1, $2, $3, $4, $5) as r';
const PURCHASE_CLAIM = 'select public.purchase_task_claim($1) as r';
const PURCHASE_REASSIGN = 'select public.purchase_task_reassign($1, $2, $3) as r';
const PURCHASE_MOVE = 'select public.purchase_task_reassign($1, $2, $3, $4) as r';
const FLIGHT_CHARGE = 'select public.flight_cancellation_charge_set($1, $2::jsonb, $3, $4) as r';
const FLIGHT_CLAIM = 'select public.flight_group_claim($1, $2) as r';
const FLIGHT_REASSIGN = 'select public.flight_group_reassign($1, $2, $3, $4, $5) as r';
const FLIGHT_DONE = 'select public.flight_group_complete($1, $2::uuid[], $3) as r';

const cancellationRv = async (id: string) =>
  (await owner<{ v: number }>('select row_version as v from public.deal_cancellations where id = $1', [id]))[0]!.v;
const chargesMissing = async (id: string) => {
  await resetActor(db);
  return (await owner<{ n: number }>('select authz.cancellation_charges_missing($1) as n', [id]))[0]!.n;
};

// ---------------------------------------------------------------------------
// Passengers edited in a draft that is then given up
// ---------------------------------------------------------------------------
type DraftOf = { versionId: string; rowVersion: number };
/** What the visa desk is shown for its task: number, name and stored files of each passenger. */
async function deskList(taskId: string): Promise<string[]> {
  const r = await one<{ travellers: Array<{ seq: number; fullName: string; idProofs: unknown[] }> }>(VISA_DESK, PROOFS_FOR_TASK, [taskId]);
  return r.travellers.map((t) => `${t.seq}:${t.fullName}:${t.idProofs.length}`);
}
/** Hotel and visa booked for four people, every identity and file stored, the visa desk at work. */
async function peopleDeal() {
  await h.addRole(U.salesAhmedabad, 'visa');
  const b = await h.approvedDeal([HOTEL_ITEM, VISA_ITEM], { trip: PARTY });
  const visaTask = h.taskOf(b, 'visa');
  await one(VISA_DESK, 'select public.visa_task_claim($1) as r', [visaTask]);
  return { b, visaTask };
}
/** The first door: Accounts returns the package and Sales opens a fix. */
async function fixDraft(versionId: string): Promise<DraftOf & { giveUp: () => Promise<unknown> }> {
  await one({ userId: U.accountsJodhpur }, RETURN_SQL, [versionId, REASON, rid()]);
  const d = await one<DraftOf>(OWNER, SQLB.openRevision, [versionId]);
  return { ...d, giveUp: async () => one(OWNER, DISCARD_SQL, [d.versionId, await h.versionRv(d.versionId)]) };
}
/** The second door: a change request after a supplier confirmed. */
async function changeDraft(hotelTask: string, hotelItem: string): Promise<DraftOf & { giveUp: () => Promise<unknown> }> {
  await h.supplierBooked(hotelTask);
  const cr = await h.requestChange({ itemIds: [hotelItem] });
  const d = await h.openChange(cr.changeRequestId);
  return { ...d, giveUp: () => h.withdraw(cr.changeRequestId, OWNER) };
}
type Edit = 'none' | 'remove' | 'rename';
async function editPeople(d: DraftOf, edit: Edit): Promise<string[]> {
  const steps: string[] = [];
  if (edit === 'none') return steps;
  if (edit === 'rename') {
    const list = TRAVELLERS.map((t) => (t.seq === 1 ? { ...t, fullName: 'Synthetic Traveller Renamed' } : t));
    steps.push(`rename: ${word(await h.trying(() => h.saveTravellers(OWNER, DEAL, d.rowVersion, list)))}`);
    return steps;
  }
  // The order of the screen: fewer adults first, then the extra row is removed.
  const fewer = { ...PARTY, paxTotal: 3, adults: 2 };
  const trip = async () => one(OWNER, TRIP_SQL, [d.versionId, await h.versionRv(d.versionId), JSON.stringify(fewer)]);
  steps.push(`fewer adults: ${word(await h.trying(trip))}`);
  const list = TRAVELLERS.filter((t) => t.seq !== 3);
  steps.push(`remove: ${word(await h.trying(async () => h.saveTravellers(OWNER, DEAL, await h.versionRv(d.versionId), list)))}`);
  if (steps[0] !== 'fewer adults: ok') steps.push(`fewer adults again: ${word(await h.trying(trip))}`);
  return steps;
}
const givenUp = (door: 'fix' | 'change', edit: Edit) => see(`passengers, ${door} draft, ${edit}`, async () => {
  const { b, visaTask } = await peopleDeal();
  const before = { ...(await h.passengers(b.versionId)), desk: await deskList(visaTask) };
  const d = door === 'fix' ? await fixDraft(b.versionId) : await changeDraft(h.taskOf(b, 'hotel'), b.itemIds[0]!);
  const steps = await editPeople(d, edit);
  const open = { ...(await h.passengers(b.versionId)), desk: await deskList(visaTask) };
  await d.giveUp();
  const after = { ...(await h.passengers(b.versionId)), desk: await deskList(visaTask) };
  await resetActor(db);
  const [v] = await owner<{ status: string }>('select status from public.booking_versions where id = $1', [d.versionId]);
  return { steps, before, open, after, draft: v!.status };
});

describe('passengers after a draft is given up', () => {
  for (const door of ['fix', 'change'] as const) {
    describe(door === 'fix' ? 'a fix of a returned package' : 'a change after a supplier confirmed', () => {
      const control = givenUp(door, 'none');
      const removed = givenUp(door, 'remove');
      const renamed = givenUp(door, 'rename');
      it('control: opened and given up without an edit, nothing changes', async () => {
        const o = await control();
        expect(o.draft).toBe('discarded');
        expect(o.before).toMatchObject({ identities: 4, files: 4 });
        expect(o.before.live).toEqual(o.before.accepted);
        expect(o.after).toEqual(o.before);
      });
      it('an accepted passenger keeps their place in the draft', async () => {
        const o = await removed();
        expect(o.steps).toContain('remove: traveller_identity_locked');
        expect(o.draft).toBe('discarded');
        expect(o.after.accepted).toHaveLength(4);
      });
      it('expected: the passengers, details and files are those of the accepted booking again', async () => {
        const o = await removed();
        expect(o.after).toEqual(o.before);
      });
      if (door === 'change') {
        it('an accepted passenger keeps their name in the draft', async () => {
          const o = await renamed();
          expect(o.steps).toEqual(['rename: traveller_identity_locked']);
          expect(o.draft).toBe('discarded');
        });
        it('expected: the accepted name and file are there', async () => {
          const o = await renamed();
          expect(o.after).toEqual(o.before);
        });
        it('expected: the desk keeps the accepted passengers while the draft is open', async () => {
          const o = await renamed();
          expect(o.open.desk).toEqual(o.before.desk);
        });
        return;
      }
      it('today: a passenger renamed in the draft keeps the new name and loses the file', async () => {
        const o = await renamed();
        expect(o.steps).toEqual(['rename: ok']);
        expect(o.after.accepted[0]).toBe('1:Synthetic Traveller One');
        expect(o.after.live[0]).toBe('1:Synthetic Traveller Renamed');
        expect(o.after).toMatchObject({ identities: 4, files: 3 });
      });
      it.fails('expected: the accepted name and file are back', async () => {
        const o = await renamed();
        expect(o.after).toEqual(o.before);
      });
      it.fails('expected: the desk keeps the accepted passengers while the draft is open', async () => {
        const o = await renamed();
        expect(o.open.desk).toEqual(o.before.desk);
      });
    });
  }
});

// ---------------------------------------------------------------------------
// The charge and other work that remains after a confirmation
// ---------------------------------------------------------------------------
describe('work that remains when the person who booked is away', () => {
  /** Every command that could move or finish the step, tried by another desk person and by the Manager. */
  const purchase = see('remaining work, purchase', async () => {
    const b = await h.approvedDeal([HOTEL_ITEM, TRANSFER_ITEM]);
    const task = h.taskOf(b, 'hotel');
    await h.supplierBooked(task);
    await h.addRole(PURCHASE_2.userId!, 'purchase');
    await h.dropRole(PURCHASE.userId!, 'purchase');
    const c = await one<{ cancellationId: string }>(MANAGER, CANCEL_OPEN, [DEAL, REASON, rid()]);
    const charge = (actor: Actor) => h.attempt(actor, SQLB.purchaseCharge, [task, '100000', '0', null, null, 0, rid()]);
    const answers = {
      chargeByOther: word(await charge(PURCHASE_2)),
      claimByOther: word(await h.attempt(PURCHASE_2, PURCHASE_CLAIM, [task])),
      reassign: word(await h.attempt(MANAGER, PURCHASE_REASSIGN, [task, PURCHASE.userId, PURCHASE_2.userId])),
      move: word(await h.attempt(MANAGER, PURCHASE_MOVE, [task, PURCHASE.userId, PURCHASE_2.userId, REASON])),
      chargeAfterReassign: word(await charge(PURCHASE_2)),
      chargeByManager: word(await charge(MANAGER)),
      send: word(await h.attempt(PURCHASE_2, CANCEL_SEND, [c.cancellationId, await cancellationRv(c.cancellationId), rid()])),
      approve: word(await h.attempt(MANAGER, CANCEL_DECIDE, [c.cancellationId, 'approve', null, await cancellationRv(c.cancellationId), rid()])),
    };
    return { ...answers, missing: await chargesMissing(c.cancellationId) };
  });
  const purchaseControl = see('remaining work, purchase, holder present', async () => {
    const b = await h.approvedDeal([HOTEL_ITEM, TRANSFER_ITEM]);
    const task = h.taskOf(b, 'hotel');
    await h.supplierBooked(task);
    const c = await one<{ cancellationId: string }>(MANAGER, CANCEL_OPEN, [DEAL, REASON, rid()]);
    const charge = word(await h.attempt(PURCHASE, SQLB.purchaseCharge, [task, '100000', '0', null, null, 0, rid()]));
    return { charge, missing: await chargesMissing(c.cancellationId) };
  });
  it('control: the person who booked can enter the charge', async () => {
    expect(await purchaseControl()).toEqual({ charge: 'ok', missing: 0 });
  });
  it('Purchase: the Manager moves the booked task with a reason and its new holder enters the charge', async () => {
    const o = await purchase();
    expect(o).toMatchObject({ chargeByOther: 'not_authorized', reassign: 'already_confirmed', move: 'ok', chargeAfterReassign: 'ok',
      chargeByManager: 'not_authorized', missing: 0, send: 'ok', approve: 'ok' });
    expect(o.claimByOther).not.toBe('ok');
  });
  it('expected, Purchase: another desk person or the Manager can finish it', async () => {
    const o = await purchase();
    expect([o.chargeByOther, o.chargeAfterReassign, o.chargeByManager]).toContain('ok');
  });

  const flight = see('remaining work, flight', async () => {
    const b = await h.approvedDeal([HOTEL_ITEM, FLIGHT_ITEM]);
    const batch = await h.flightBatch(DEAL, [1, 2, 3, 4]);
    const done = word(await h.attempt(FLIGHT, FLIGHT_DONE, [DEAL, [batch.flightTask], rid()]));
    await resetActor(db);
    let how = 'command';
    if (done !== 'ok') {
      // SYNTHETIC FIXTURE STEP: tickets are out; only the "done" step needs more facts than this case is about.
      how = `fixture (${done})`;
      await h.completeTask(batch.flightTask, FLIGHT.userId!);
    }
    await h.dropRole(FLIGHT.userId!, 'flight');
    const c = await one<{ cancellationId: string }>(MANAGER, CANCEL_OPEN, [DEAL, REASON, rid()]);
    const fields = JSON.stringify({ airlineChargePaise: '100000', refundExpectedPaise: '0', refundReportedPaise: null, note: null });
    const charge = (actor: Actor) => h.attempt(actor, FLIGHT_CHARGE, [batch.batchId, fields, 0, rid()]);
    const missingBefore = await chargesMissing(c.cancellationId);
    const answers = {
      chargeByOther: word(await charge(FLIGHT_2)),
      claimByOther: word(await h.attempt(FLIGHT_2, FLIGHT_CLAIM, [DEAL, rid()])),
      reassign: word(await h.attempt(MANAGER, FLIGHT_REASSIGN, [DEAL, FLIGHT.userId, FLIGHT_2.userId, REASON, rid()])),
      chargeAfterReassign: word(await charge(FLIGHT_2)),
      chargeByManager: word(await charge(MANAGER)),
    };
    return { ...answers, how, missingBefore, missing: await chargesMissing(c.cancellationId), items: b.itemIds.length };
  });
  it('Flight: the Manager moves the finished flights and their new holder enters the airline charge', async () => {
    const o = await flight();
    expect(o).toMatchObject({ chargeByOther: 'not_authorized', reassign: 'ok', chargeAfterReassign: 'ok',
      chargeByManager: 'not_authorized' });
    expect(o.claimByOther).not.toBe('ok');
    expect(o.missing).toBeLessThan(o.missingBefore);
  });
  it('expected, Flight: another desk person or the Manager can finish it', async () => {
    const o = await flight();
    expect([o.chargeByOther, o.chargeAfterReassign, o.chargeByManager]).toContain('ok');
  });
});

// ---------------------------------------------------------------------------
// A supplier booked between the approval of a change and its last step
// ---------------------------------------------------------------------------
describe('a supplier confirmed while an approved change is still open', () => {
  const scenario = see('second hotel confirmed inside an approved change', async () => {
    const b = await h.approvedDeal([HOTEL_ITEM, SECOND_HOTEL]);
    const [first, second] = b.tasks.filter((t) => t.serviceType === 'hotel');
    await h.supplierBooked(first!.id);
    await h.readyToConfirm(second!.id);
    const cr = await h.requestChange({ itemIds: [first!.itemId, second!.itemId], changeSummary: 'Synthetic change: one more night in both hotels' });
    const v = await h.openChange(cr.changeRequestId);
    let rv = await h.editHotel(first!.itemId, v.versionId, v.rowVersion, { checkOut: '2026-12-14' });
    rv = await h.editHotel(second!.itemId, v.versionId, rv, { hotelName: 'Synthetic Second Hotel (fixture)', checkOut: '2026-12-14' });
    rv = (await one<{ rowVersion: number }>(OWNER, TRIP_SQL, [v.versionId, rv, JSON.stringify({ end: '2026-12-14',
      start: '2026-12-10', destination: 'Synthetic City, Rajasthan', scope: 'domestic' })])).rowVersion;
    await h.newTotal(v.versionId, rv);
    await h.submitChange(cr.changeRequestId, [first!.itemId, second!.itemId]);
    await h.decideChange(cr.changeRequestId, 'approve');
    const asked = (await h.reconfirmations(cr.changeRequestId)).map((r) => (r.task_id === first!.id ? 'first' : 'second'));
    const confirm = word(await h.trying(() => h.confirmSupplier(second!.id)));
    const [x] = await h.reconfirmations(cr.changeRequestId);
    await h.recordReconfirm(x!.id, first!.id, { newRatePaise: '12000000' });
    await resetActor(db);
    const state = await owner<{ task: string; status: string; on_current: boolean; reconfirmations: number }>(
      `select case when t.id = $1 then 'first' else 'second' end as task, t.status,
              (select c.booking_version_id from public.task_confirmations c where c.task_id = t.id order by c.confirmation_no desc limit 1)
                is not distinct from authz.task_current_version(t.id) as on_current,
              (select count(*)::int from public.task_reconfirmations r where r.task_id = t.id) as reconfirmations
       from public.fulfilment_tasks t where t.id in ($1, $2) order by 1`, [first!.id, second!.id]);
    return { asked, confirm, change: (await h.crRow(cr.changeRequestId)).status, state };
  });
  it('a changed service is confirmed after its change is applied', async () => {
    const o = await scenario();
    expect(o.asked).toEqual(['first']);
    expect(o.confirm).toBe('not_ready');
    expect(o.change).toBe('applied');
    expect(o.state).toEqual([
      { task: 'first', status: 'supplier_confirmed', on_current: true, reconfirmations: 1 },
      expect.objectContaining({ task: 'second', status: 'in_progress', reconfirmations: 0 }),
    ]);
  });
  it('expected: a confirmed service stands on the current booking, or was asked again, or was refused', async () => {
    const o = await scenario();
    const second = o.state.find((s) => s.task === 'second')!;
    expect(second.status !== 'supplier_confirmed' || second.on_current || second.reconfirmations > 0).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Passport details while a change request waits
// ---------------------------------------------------------------------------
describe('the visa desk saves a passport while a change request waits', () => {
  const scenario = see('passport saves during a change', async () => {
    const { b, visaTask } = await peopleDeal();
    const hotelTask = h.taskOf(b, 'hotel');
    await h.supplierBooked(hotelTask);
    const save = async (expiry: string) => {
      const [r] = await owner<{ v: number }>(
        `select x.row_version as v from public.traveller_identities x join public.deal_travellers t on t.id = x.traveller_id where t.deal_id = $1 and t.seq = 1`,
        [DEAL]);
      return word(await h.attempt(VISA_DESK, IDENTITY_SAVE, [DEAL, 1, r!.v, JSON.stringify({ dateOfBirth: '1990-05-17', nationality: 'Indian',
        passportNumber: `Z${1000000 + 1}`, passportExpiry: expiry })]));
    };
    const seen: Record<string, string> = {};
    seen.before = await save('2030-02-01');
    const hotelItem = b.itemIds[0]!;
    const cr = await h.requestChange({ itemIds: [hotelItem] });
    const v = await h.openChange(cr.changeRequestId);
    seen.draft = await save('2030-02-02');
    const rv = await h.editHotel(hotelItem, v.versionId, await h.versionRv(v.versionId));
    await h.newTotal(v.versionId, rv);
    await h.submitChange(cr.changeRequestId, [hotelItem]);
    seen.sent = await save('2030-02-03');
    await h.decideChange(cr.changeRequestId, 'approve');
    seen.approved = await save('2030-02-04');
    const [x] = await h.reconfirmations(cr.changeRequestId);
    await h.recordReconfirm(x!.id, hotelTask, { newRatePaise: '12000000' });
    seen.applied = await save('2030-02-05');
    return { ...seen, change: (await h.crRow(cr.changeRequestId)).status, visaTask: (await h.taskRow(visaTask)).status };
  });
  it('today: refused from the moment the request is sent until the change is applied', async () => {
    expect(await scenario()).toMatchObject({ before: 'ok', draft: 'ok', sent: 'wrong_state', approved: 'wrong_state', applied: 'ok', change: 'applied' });
  });
  it.fails('expected: the desk can save throughout', async () => {
    const o = await scenario() as Record<string, string>;
    expect([o.sent, o.approved]).toEqual(['ok', 'ok']);
  });
});

// ---------------------------------------------------------------------------
// A removal approved on a charge entered after the Manager read it
// ---------------------------------------------------------------------------
describe('the supplier charge changes after the Manager opened a removal', () => {
  const scenario = see('removal charge changed before approval', async () => {
    const b = await h.approvedDeal([HOTEL_ITEM, TRANSFER_ITEM, ACTIVITY_ITEM]);
    const task = h.taskOf(b, 'hotel');
    await h.supplierBooked(task);
    const hotel = b.itemIds[0]!;
    const cr = await h.requestChange({ kind: 'remove_service', itemIds: [hotel], changeSummary: 'Synthetic: the hotel is dropped', customerChargePaise: '0' });
    await one(PURCHASE, SQLB.purchaseCharge, [task, '500000', '0', null, null, 0, rid()]);
    const v = await h.openChange(cr.changeRequestId);
    await h.newTotal(v.versionId, v.rowVersion);
    await h.submitChange(cr.changeRequestId, [hotel]);
    // The Manager opens the request now and reads "the supplier keeps 5,000.00".
    const read = (await h.crRow(cr.changeRequestId)).row_version;
    const later = word(await h.attempt(PURCHASE, SQLB.purchaseCharge, [task, '5000000', '0', null, null, 1, rid()]));
    const approve = word(await h.attempt(MANAGER, SQLB.crDecide, [cr.changeRequestId, 'approve', null, read, rid()]));
    await resetActor(db);
    const [last] = await owner<{ keeps: string; revision_no: number }>(
      `select supplier_keeps_paise::text as keeps, revision_no from public.purchase_cancellation_charges where change_request_id = $1
       order by revision_no desc limit 1`, [cr.changeRequestId]);
    return { later, approve, last, status: (await h.crRow(cr.changeRequestId)).status };
  });
  it('today: the approval passes and stands on the later, higher charge', async () => {
    expect(await scenario()).toEqual({ later: 'ok', approve: 'ok', last: { keeps: '5000000', revision_no: 2 }, status: 'applied' });
  });
  it.fails('expected: the later charge is refused, or the approval answers that the request changed', async () => {
    const o = await scenario();
    expect(o.later !== 'ok' || o.approve === 'version_changed').toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A flight that was removed, and a new one taken by another person
// ---------------------------------------------------------------------------
describe('a new flight after a removed one', () => {
  const scenario = (firstTaken: boolean) => see(`new flight, first one ${firstTaken ? 'taken' : 'not taken'}`, async () => {
    await h.addFlightPeople();
    const b = await h.approvedDeal([HOTEL_ITEM, FLIGHT_ITEM]);
    await h.addFlightPeople();
    if (firstTaken) await one(FLIGHT, FLIGHT_CLAIM, [DEAL, rid()]);
    const old = h.taskOf(b, 'flight');
    const drop = await h.requestChange({ kind: 'remove_service', itemIds: [b.itemIds[1]!], changeSummary: 'Synthetic: the flight is dropped' });
    const v1 = await h.openChange(drop.changeRequestId);
    await h.newTotal(v1.versionId, v1.rowVersion);
    await h.submitChange(drop.changeRequestId, [b.itemIds[1]!]);
    await h.decideChange(drop.changeRequestId, 'approve');
    const closed = (await h.taskRow(old)).closed_state;
    const add = await h.requestChange({ kind: 'add_service', itemIds: [], changeSummary: 'Synthetic: another flight is added' });
    const v2 = await h.openChange(add.changeRequestId);
    const added = await h.addItem(OWNER, v2.versionId, v2.rowVersion, 'flight', FLIGHT_ITEM.facts, '99999999');
    const rv = (await one<{ rowVersion: number }>(OWNER, 'select public.service_item_travellers_save($1, $2, $3, $4::integer[]) as r',
      [added.itemId, v2.versionId, added.rowVersion, [1, 2, 3, 4]])).rowVersion;
    await h.newTotal(v2.versionId, rv, '8223457');
    await h.submitChange(add.changeRequestId, [added.itemId]);
    await h.decideChange(add.changeRequestId, 'approve');
    await resetActor(db);
    const [fresh] = await owner<{ id: string }>('select id from public.fulfilment_tasks where service_item_id = $1', [added.itemId]);
    const claim = word(await h.attempt(FLIGHT_2, FLIGHT_CLAIM, [DEAL, rid()]));
    // Tickets are not out, so the right answer to "mark done" is not_ready; not_authorized means the person cannot work at all.
    const work = word(await h.attempt(FLIGHT_2, FLIGHT_DONE, [DEAL, [fresh!.id], rid()]));
    const moved = firstTaken ? word(await h.attempt(MANAGER, FLIGHT_REASSIGN, [DEAL, FLIGHT.userId, FLIGHT_2.userId, REASON, rid()])) : null;
    const workAfter = word(await h.attempt(FLIGHT_2, FLIGHT_DONE, [DEAL, [fresh!.id], rid()]));
    return { closed, claim, work, moved, workAfter };
  });
  const taken = scenario(true);
  const free = scenario(false);
  it('control: nobody had taken the removed flight, the new holder can work', async () => {
    expect(await free()).toMatchObject({ claim: 'ok', work: 'not_ready' });
  });
  it('today: the new holder can take the flight but not work on it until the Manager reassigns', async () => {
    expect(await taken()).toMatchObject({ claim: 'ok', work: 'not_authorized', moved: 'ok', workAfter: 'not_ready' });
  });
  it.fails('expected: the new holder can work on the flight at once', async () => {
    expect((await taken()).work).toBe('not_ready');
  });
});

// ---------------------------------------------------------------------------
// The same request sent again
// ---------------------------------------------------------------------------
describe('the same purchase rate sent again', () => {
  const scenario = see('purchase rate sent again', async () => {
    const b = await h.approvedDeal([HOTEL_ITEM, TRANSFER_ITEM]);
    const task = h.taskOf(b, 'hotel');
    const supplierId = await h.purchaseSupplier();
    await one(PURCHASE, PURCHASE_CLAIM, [task]);
    const { quoteId } = await one<{ quoteId: string }>(PURCHASE, SQLB.quoteAdd, [task, rid(), JSON.stringify({ supplierId,
      hotelName: HOTEL.hotelName, roomType: null, mealPlan: null, quotedCostPaise: '10000000', holdUntil: null, cancellationTerms: null })]);
    const request = rid();
    const propose = (amount: string) => h.attempt<{ created: boolean }>(PURCHASE, COST_PROPOSE, [task, quoteId, 0, amount, null, null, request]);
    const first = await propose('10000000');
    const same = await propose('10000000');
    const other = await propose('11000000');
    await h.goAhead(task, false);
    await h.confirmSupplier(task);
    const late = word(await propose('10000000'));
    const confirmAgain = word(await h.attempt(PURCHASE, CONFIRM_SUPPLIER, [task, 1, 'SYN-CONF-0001']));
    const stored = await owner<{ a: string }>(`select amount_paise::text as a from public.purchase_cost_versions where task_id = $1 and stage = 'proposed'`, [task]);
    const created = (a: typeof first) => (a.ok ? a.value.created : a.error);
    return { first: created(first), same: created(same), other: created(other), late, confirmAgain, stored: stored.map((s) => s.a) };
  });
  it('control: an exact repeat has one effect', async () => {
    expect(await scenario()).toMatchObject({ first: true, same: false, confirmAgain: 'ok', stored: ['10000000'] });
  });
  it('today: a repeat with another amount answers "already saved" and drops the new amount', async () => {
    expect((await scenario()).other).toBe(false);
  });
  it.fails('expected: a repeat with another amount is refused as a different request', async () => {
    expect((await scenario()).other).toBe('request_conflict');
  });
  it('today: an exact repeat after the supplier confirmed is refused', async () => {
    expect((await scenario()).late).not.toBe('ok');
  });
  it.fails('expected: an exact repeat after the supplier confirmed answers "already saved"', async () => {
    expect((await scenario()).late).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// The hotel go-ahead with "one approval per package" Off
// ---------------------------------------------------------------------------
describe('a hotel with "one approval per package" Off', () => {
  const scenario = (on: boolean) => see(`hotel go-ahead, switch ${on ? 'On' : 'Off'}`, async () => {
    await h.people();
    await h.packageApproval(on);
    const b = await h.book([HOTEL_ITEM]);
    if (on) await h.approvePackage(b.versionId);
    else await h.approveReal(b.versionId);
    const task = h.taskOf(b, 'hotel');
    await h.readyToConfirm(task);
    const requests = await owner<{ status: string }>('select status from public.purchase_go_ahead_requests where task_id = $1', [task]);
    return { requests: requests.map((r) => r.status), confirm: word(await h.trying(() => h.confirmSupplier(task))) };
  });
  const on = scenario(true);
  const off = scenario(false);
  it('control: On, the package approval is enough', async () => {
    expect(await on()).toEqual({ requests: [], confirm: 'ok' });
  });
  it('today: Off, the hotel waits for a separate go-ahead (its screen is closed, see audit-open-steps.test.ts)', async () => {
    expect(await off()).toEqual({ requests: ['pending'], confirm: 'go_ahead_missing' });
  });
});
