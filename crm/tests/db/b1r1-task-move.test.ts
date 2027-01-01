import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, expectDbError, resetActor } from '../helpers/db';
import { CONFLICT_STATE } from '../helpers/sqlstates';
import { ANON, MANAGER_AMD, VISA_DESK } from './acc-support';
import {
  DEAL, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, REASON, SQLB, TRANSFER_ITEM, U, U2, VISA_ITEM, rid, sha, today,
} from './acc3-relb-support';
import { SQL3, VISA_J2 } from './acc3-support';
import { SECOND_HOTEL, auditHelpers, word } from './audit-support';

/**
 * Batch 1 release 1, package H (migration 20261227000100): the branch Manager
 * moves booked Purchase work and completed Visa work to another person of the
 * same desk.
 *   - authz.fulfilment_tasks_state_guard: under authz.task_transition =
 *     'reassign' the assignee, and nothing else, of an open booked or completed
 *     task may change.
 *   - public.purchase_task_reassign(task, expected holder, new holder, reason):
 *     who, which states, the reason, the audit row, the notice, the Deal
 *     assignments, and the work the new holder can do afterwards.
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

/** A second Purchase person (synthetic; the role is added inside the transaction). */
const PURCHASE_2: Actor = { userId: U.salesAhmedabad };
const FIRST = PURCHASE.userId!;
const SECOND = PURCHASE_2.userId!;
const MOVE = 'select public.purchase_task_reassign($1, $2, $3, $4) as r';
const MOVE_THREE = 'select public.purchase_task_reassign($1, $2, $3) as r';
const MOVE_REASON = 'Synthetic: the first holder is away this month';
const PURCHASE_CLAIM = 'select public.purchase_task_claim($1) as r';
const CANCEL_OPEN = 'select public.deal_cancellation_open($1, $2, $3) as r';
const EVIDENCE_BEGIN = 'select public.purchase_evidence_begin($1, $2, $3, $4, $5, $6) as r';
const EVIDENCE_FINISH = 'select public.purchase_evidence_finish($1, $2) as r';
const EVIDENCE_REMOVE = 'select public.purchase_evidence_remove($1) as r';
const PAID_RECORD = 'select public.supplier_payment_made_record($1, $2::jsonb, $3) as r';
const PAID_VOID = 'select public.supplier_payment_made_void($1, $2, $3, $4) as r';
const PARTY = { paxTotal: 4, adults: 3, children: 1, infants: 0 };
type Moved = { taskId: string; outcome: string };

/** Hotel and transfer booked on the Deal, the hotel confirmed by its supplier, a second Purchase person active. */
async function bookedHotel() {
  const b = await h.approvedDeal([HOTEL_ITEM, TRANSFER_ITEM]);
  const task = h.taskOf(b, 'hotel');
  await h.supplierBooked(task);
  await h.addRole(SECOND, 'purchase');
  return { b, task };
}
/** A visa task taken by the visa desk and completed (SYNTHETIC FIXTURE STEP: only the last step is owner SQL). */
async function completedVisa() {
  await h.addRole(VISA_DESK.userId!, 'visa');
  const b = await h.approvedDeal([HOTEL_ITEM, VISA_ITEM], { trip: PARTY });
  const task = h.taskOf(b, 'visa');
  await one(VISA_DESK, 'select public.visa_task_claim($1) as r', [task]);
  await h.completeTask(task, VISA_DESK.userId!);
  return { b, task };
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
const move = (taskId: string, from = FIRST, to = SECOND, reason: string | null = MOVE_REASON) =>
  one<Moved>(MANAGER, MOVE, [taskId, from, to, reason]);
const holder = async (taskId: string) => (await h.taskRow(taskId)).assignee_user_id;
/** People with an active assignment of `kind` on the Deal. */
async function assigned(kind: string): Promise<string[]> {
  await resetActor(db);
  return (await owner<{ u: string }>(
    `select user_id::text as u from public.deal_assignments where deal_id = $1 and assignment_kind = $2 and ended_at is null order by 1`,
    [DEAL, kind])).map((r) => r.u);
}
const moveAudits = async (taskId: string) => (await h.audits('fulfilment.task_reassigned')).filter((a) => a.target_id === taskId);

// ---------------------------------------------------------------------------
// The state guard
// ---------------------------------------------------------------------------
describe('the state guard of a booked or completed task', () => {
  const transition = (value: string) => owner(`select set_config('authz.task_transition', $1, true)`, [value]);
  const cases = [
    { name: 'booked Purchase task', make: bookedHotel, to: SECOND, otherColumn: `supplier_reference = 'SYN-CONF-0009'`,
      message: /^supplier-confirmed tasks are immutable$/ },
    { name: 'completed Visa task', make: completedVisa, to: U2.visaJodhpur2, otherColumn: `completed_at = completed_at + interval '1 day'`,
      message: /^completed tasks are immutable$/ },
  ];
  for (const c of cases) {
    it(`${c.name}: only the assignee changes, only under reassign, only while open`, async () => {
      await asOwner(db, async () => {
        const { task } = await c.make();
        await resetActor(db);
        const set = (columns: string) => () => owner(`update public.fulfilment_tasks set ${columns} where id = $1`, [task]);
        const toOther = `assignee_user_id = '${c.to}'`;
        const immutable = { code: '42501', message: c.message };
        for (const flag of ['', 'release', 'reconfirm', 'close']) {
          await transition(flag);
          await expectDbError(db, set(toOther), immutable);
        }
        await transition('reassign');
        await expectDbError(db, set(c.otherColumn), immutable);
        await expectDbError(db, set(`${toOther}, ${c.otherColumn}`), immutable);
        await expectDbError(db, set('assignee_user_id = null'), immutable);
        await expectDbError(db, set(`${toOther}, status = 'in_progress'`), immutable);
        // The one change that passes; nothing else moved with it.
        const before = await h.taskRow(task);
        await owner(`update public.fulfilment_tasks set ${toOther} where id = $1`, [task]);
        expect(await h.taskRow(task)).toEqual({ ...before, assignee_user_id: c.to, updated_at: expect.anything() });
      });
    });

    it(`${c.name}: a closed task keeps its assignee under reassign`, async () => {
      await asOwner(db, async () => {
        const { task } = await c.make();
        await closeTask(task);
        await transition('reassign');
        await expectDbError(db, () => owner(`update public.fulfilment_tasks set assignee_user_id = $2 where id = $1`, [task, c.to]),
          { code: '42501', message: c.message });
      });
    });
  }
});

// ---------------------------------------------------------------------------
// The command with a reason
// ---------------------------------------------------------------------------
describe('purchase_task_reassign with a reason', () => {
  it('is for signed-in staff only', async () => {
    const [g] = await db.query<{ staff: boolean; anon: boolean; service: boolean }>(
      `select has_function_privilege('authenticated', f, 'execute') as staff, has_function_privilege('anon', f, 'execute') as anon,
              has_function_privilege('service_role', f, 'execute') as service
       from (select 'public.purchase_task_reassign(uuid, uuid, uuid, text)'::regprocedure as f) x`);
    expect(g).toEqual({ staff: true, anon: false, service: false });
    await asOwner(db, () => refused(ANON, MOVE, [rid(), FIRST, SECOND, MOVE_REASON], 'permission denied for function purchase_task_reassign', '42501'));
  });

  for (const away of [true, false]) {
    it(`moves a booked task, the first holder ${away ? 'without an active role' : 'still on the desk'}`, async () => {
      await asOwner(db, async () => {
        const { task } = await bookedHotel();
        if (away) await h.dropRole(FIRST, 'purchase');
        await h.noticesOn();
        const seen = new Set((await h.notices()).map((n) => n.id));
        const before = await h.taskRow(task);

        expect(await move(task, FIRST, SECOND, `  ${MOVE_REASON}\n`)).toEqual({ taskId: task, outcome: 'created' });

        // Only the assignee changed.
        expect(await h.taskRow(task)).toEqual({ ...before, assignee_user_id: SECOND, updated_at: expect.anything() });
        // The reason stands in the reason field; the details carry ids and the status, no name and no free text.
        expect(await moveAudits(task)).toEqual([{ target_type: 'fulfilment_task', target_id: task, reason: MOVE_REASON,
          details: { dealId: DEAL, fromUserId: FIRST, toUserId: SECOND, status: 'supplier_confirmed' } }]);
        // One notice to the new holder and, since release 2, one to the previous holder.
        const fresh = (await h.notices()).filter((n) => !seen.has(n.id));
        expect(fresh.map((n) => [n.kind, n.recipient_user_id, n.task_id]).sort()).toEqual([
          ['task_assigned', SECOND, task], ['task_moved_away', FIRST, task]]);
        expect(await assigned('purchase')).toEqual([SECOND]);

        // The same move again: nothing more is written.
        expect(await move(task)).toEqual({ taskId: task, outcome: 'existing' });
        expect(await moveAudits(task)).toHaveLength(1);
        expect((await h.notices()).filter((n) => !seen.has(n.id))).toHaveLength(2);
      });
    });
  }

  it('needs a reason of 10 to 300 characters for a booked task', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      for (const reason of [null, '', '   \n\t ', 'x'.repeat(9), `  ${'x'.repeat(9)}  `, 'x'.repeat(301)]) {
        await refusedHint(MANAGER, MOVE, [task, FIRST, SECOND, reason], 'invalid_input', /^reason$/, '22023');
      }
      expect(await holder(task)).toBe(FIRST);
      expect(await move(task, FIRST, SECOND, 'x'.repeat(10))).toMatchObject({ outcome: 'created' });
      expect(await move(task, SECOND, FIRST, 'y'.repeat(300))).toMatchObject({ outcome: 'created' });
      expect(await holder(task)).toBe(FIRST);
    });
  });

  it('refuses other callers, a wrong target, a wrong expected holder and tasks that cannot move', async () => {
    await asOwner(db, async () => {
      const { b, task } = await bookedHotel();
      for (const actor of [MANAGER_AMD, OWNER, PURCHASE, PURCHASE_2]) {
        await refused(actor, MOVE, [task, FIRST, SECOND, MOVE_REASON], 'not_authorized', '42501');
      }
      // People without the active role of the desk.
      for (const target of [OWNER.userId, U.accountsJodhpur, U.formerStaff]) {
        await refused(MANAGER, MOVE, [task, FIRST, target, MOVE_REASON], 'invalid_input', '22023');
      }
      await refused(MANAGER, MOVE, [task, FIRST, null, MOVE_REASON], 'invalid_input', '22023');
      await refused(MANAGER, MOVE, [task, null, SECOND, MOVE_REASON], 'invalid_input', '22023');
      await refused(MANAGER, MOVE, [task, OWNER.userId, SECOND, MOVE_REASON], 'task_conflict', CONFLICT_STATE);
      // Nobody has taken the transfer yet.
      await refused(MANAGER, MOVE, [h.taskOf(b, 'transfer'), FIRST, SECOND, MOVE_REASON], 'task_conflict', CONFLICT_STATE);
      expect(await holder(task)).toBe(FIRST);
      expect(await h.audits('fulfilment.task_reassigned')).toEqual([]);
    });
  });

  it('refuses a closed booked task', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await closeTask(task);
      await refusedHint(MANAGER, MOVE, [task, FIRST, SECOND, MOVE_REASON], 'not_ready', /^task_closed$/, '55000');
      expect(await holder(task)).toBe(FIRST);
    });
  });

  it('three arguments: a booked task still answers already_confirmed', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await refused(MANAGER, MOVE_THREE, [task, FIRST, SECOND], 'already_confirmed', '55000');
      expect(await holder(task)).toBe(FIRST);
    });
  });

  it('moves a task in progress without a reason exactly as three arguments do', async () => {
    const run = (how: 'three' | 'four') => asOwner(db, async () => {
      const { b, task: hotel } = await bookedHotel();
      const transfer = h.taskOf(b, 'transfer');
      await one(PURCHASE, PURCHASE_CLAIM, [transfer]);
      const before = await assigned('purchase');
      const params = [transfer, FIRST, SECOND];
      const again = () => (how === 'three' ? one<Moved>(MANAGER, MOVE_THREE, params) : one<Moved>(MANAGER, MOVE, [...params, null]));
      const first = (await again()).outcome;
      const repeat = (await again()).outcome;
      const row = await h.taskRow(transfer);
      return { first, repeat, before, status: row.status, holder: row.assignee_user_id, hotelHolder: await holder(hotel),
        assigned: await assigned('purchase'), audits: (await moveAudits(transfer)).map((a) => [a.reason, a.details.fromUserId, a.details.toUserId]) };
    });
    const four = await run('four');
    expect(four).toEqual(await run('three'));
    expect(four).toMatchObject({ first: 'created', repeat: 'existing', before: [FIRST], status: 'in_progress', holder: SECOND, hotelHolder: FIRST,
      audits: [[null, FIRST, SECOND]] });
  });

  it('a task in progress: a reason given is checked and kept', async () => {
    await asOwner(db, async () => {
      const { b } = await bookedHotel();
      const transfer = h.taskOf(b, 'transfer');
      await one(PURCHASE, PURCHASE_CLAIM, [transfer]);
      await refusedHint(MANAGER, MOVE, [transfer, FIRST, SECOND, 'too short'], 'invalid_input', /^reason$/, '22023');
      expect(await move(transfer)).toMatchObject({ outcome: 'created' });
      expect(await moveAudits(transfer)).toMatchObject([{ reason: MOVE_REASON, details: { status: 'in_progress' } }]);
    });
  });

  it('the assignment of the previous holder ends with their last open task of the desk', async () => {
    await asOwner(db, async () => {
      const b = await h.approvedDeal([HOTEL_ITEM, SECOND_HOTEL]);
      const [first, second] = [h.taskOf(b, 'hotel', 0), h.taskOf(b, 'hotel', 1)];
      await h.supplierBooked(first);
      await h.supplierBooked(second);
      await h.addRole(SECOND, 'purchase');
      expect(await assigned('purchase')).toEqual([FIRST]);
      await move(first);
      // The first holder still holds the other booked hotel.
      expect(await assigned('purchase')).toEqual([FIRST, SECOND].sort());
      await move(second);
      expect(await assigned('purchase')).toEqual([SECOND]);
    });
  });

  it('moves a completed Visa task to another Visa person, not to another desk', async () => {
    await asOwner(db, async () => {
      const { task } = await completedVisa();
      const from = VISA_DESK.userId!;
      const to = VISA_J2.userId!;
      expect(await assigned('visa')).toEqual([from]);
      await refusedHint(MANAGER, MOVE, [task, from, to, null], 'invalid_input', /^reason$/, '22023');
      await refused(MANAGER, MOVE, [task, from, FIRST, MOVE_REASON], 'invalid_input', '22023');
      expect(await move(task, from, to)).toEqual({ taskId: task, outcome: 'created' });
      expect(await h.taskRow(task)).toMatchObject({ status: 'completed', assignee_user_id: to, completed_by: from });
      expect(await assigned('visa')).toEqual([to]);
      expect(await moveAudits(task)).toMatchObject([{ reason: MOVE_REASON, details: { fromUserId: from, toUserId: to, status: 'completed' } }]);
    });
  });
});

// ---------------------------------------------------------------------------
// The work after the move
// ---------------------------------------------------------------------------
describe('after a booked task moved', () => {
  it('the new holder enters the cancellation charge; the first holder cannot', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await one(MANAGER, CANCEL_OPEN, [DEAL, REASON, rid()]);
      const charge = (actor: Actor) => h.attempt(actor, SQLB.purchaseCharge, [task, '100000', '0', null, null, 0, rid()]);
      expect(word(await charge(PURCHASE_2))).toBe('not_authorized');
      await move(task);
      expect(word(await charge(PURCHASE))).toBe('not_authorized');
      expect(word(await charge(PURCHASE_2))).toBe('ok');
      await resetActor(db);
      expect(await owner('select entered_by::text as by from public.purchase_cancellation_charges where task_id = $1', [task])).toEqual([{ by: SECOND }]);
    });
  });

  it('the new holder records the pending reconfirmation; the first holder cannot', async () => {
    await asOwner(db, async () => {
      const { b, task } = await bookedHotel();
      const { cr } = await h.submittedChange(b.itemIds[0]!);
      const [x] = await h.reconfirmations(cr.changeRequestId);
      expect(x).toMatchObject({ task_id: task, status: 'pending' });
      await move(task);
      expect(word(await h.attempt(PURCHASE, SQLB.reconfirmRecord, [x!.id, x!.row_version, '{}', rid()]))).toBe('not_authorized');
      await h.recordReconfirm(x!.id, task, { newRatePaise: '12000000' }, PURCHASE_2);
      // The only reconfirmation of the change: recording it also applies the change.
      expect((await h.reconfirmations(cr.changeRequestId))[0]).toMatchObject({ status: 'applied', recorded_by: SECOND });
      expect((await h.crRow(cr.changeRequestId)).status).toBe('applied');
      expect(await holder(task)).toBe(SECOND);
    });
  });

  it('the new holder marks the voucher ready that the first holder uploaded; the first holder cannot', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      const ev = await one<{ evidenceId: string; objectPath: string }>(PURCHASE, EVIDENCE_BEGIN,
        [task, 'customer_voucher', 'voucher.pdf', 'application/pdf', 2048, sha()]);
      await resetActor(db);
      await owner(`insert into storage.objects (bucket_id, name, metadata) values ('purchase-evidence', $1, jsonb_build_object('size', 2048::bigint))`,
        [ev.objectPath]);
      await one(PURCHASE, EVIDENCE_FINISH, [ev.evidenceId, true]);
      await move(task);
      await refused(PURCHASE, SQL3.voucherReady, [ev.evidenceId, rid()], 'not_authorized', '42501');
      expect(await one(PURCHASE_2, SQL3.voucherReady, [ev.evidenceId, rid()])).toMatchObject({ outcome: 'created' });
    });
  });

  it('the new holder cancels a payment record of the first holder; the first holder can neither cancel nor add one', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      await owner('update public.workflow_settings set payments_tracking = true where id');
      const fields = JSON.stringify({ payeeName: 'Synthetic Stays', amountPaise: '250000', paidOn: today(), paymentMode: 'bank_transfer',
        reference: 'SYN-UTR-0001' });
      const p = await one<{ id: string; rowVersion: number }>(PURCHASE, PAID_RECORD, [task, fields, rid()]);
      await move(task);
      await refused(PURCHASE, PAID_VOID, [p.id, p.rowVersion, REASON, rid()], 'not_authorized', '42501');
      await refused(PURCHASE, PAID_RECORD, [task, fields, rid()], 'not_task_holder', '42501');
      expect(await one(PURCHASE_2, PAID_VOID, [p.id, p.rowVersion, REASON, rid()])).toMatchObject({ outcome: 'updated', id: p.id });
    });
  });

  it('nobody removes the confirmation proof of a booked task', async () => {
    await asOwner(db, async () => {
      const { task } = await bookedHotel();
      const [proof] = await owner<{ id: string }>(
        `select id from public.purchase_evidence where task_id = $1 and kind = 'supplier_confirmation' and status = 'stored'`, [task]);
      await refused(PURCHASE, EVIDENCE_REMOVE, [proof!.id], 'already_confirmed', '55000');
      await move(task);
      await refused(PURCHASE_2, EVIDENCE_REMOVE, [proof!.id], 'already_confirmed', '55000');
      for (const actor of [PURCHASE, MANAGER, OWNER]) await refused(actor, EVIDENCE_REMOVE, [proof!.id], 'not_authorized', '42501');
      await resetActor(db);
      expect(await owner('select status from public.purchase_evidence where id = $1', [proof!.id])).toEqual([{ status: 'stored' }]);
    });
  });
});
