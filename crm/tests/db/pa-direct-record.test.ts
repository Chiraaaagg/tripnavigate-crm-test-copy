import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, DEAL, FLIGHT, FLIGHT_ITEM, HOTEL_ITEM, MANAGER, PURCHASE, VISA, VISA_ITEM, rid, today } from './acc-support';
import { type MadeCard, PA, type TaskCard, VOID_REASON, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000300: payments a desk records
 * itself (supplier_payment_made_record) while approval is On (contract 6.3).
 *
 *   - Purchase is refused approval_required (after the holder and switch
 *     checks); the payments card says canRecord false and approvalOn true.
 *   - Flight and Visa record and cancel exactly as before.
 *   - The flight done rule (one payment made clears payment_missing) holds.
 *   - Payments Purchase recorded before approval was switched On stay listed
 *     and count toward the agreed cost.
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

const h = paHelpers(() => db);
const { one, owner, refused } = h;

const direct = (over: Record<string, unknown> = {}) => JSON.stringify({ amountPaise: '2500000', paidOn: today(), paymentMode: 'bank_transfer',
  reference: 'SYN-UTR-0001', ...over });
const flightIssues = async () => (await owner<{ i: string[] }>('select authz.flight_money_issues($1) as i', [DEAL]))[0]!.i;

describe('Purchase while approval is On', () => {
  it('the holder is refused approval_required; others keep their earlier refusal; the card says canRecord false', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await h.flowTask();
      await refused(PURCHASE, PA.record, [task, direct({ supplierId }), rid()], 'approval_required', '55000');
      await refused(ACC, PA.record, [task, direct({ supplierId }), rid()], 'not_task_holder');
      const card = await one<MadeCard>(PURCHASE, PA.madeForTask, [task]);
      expect(card).toMatchObject({ approvalOn: true, switchOn: true, canRecord: false, paidPaise: '0' });
      expect(await h.count('select 1 from public.supplier_payments_made where task_id = $1', [task])).toBe(0);
    });
  });

  it('payments Purchase recorded before approval stay listed and count toward the agreed cost', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await h.flowTask();
      await h.switches({ approval: false });
      const before = await one<{ id: string }>(PURCHASE, PA.record, [task, direct({ supplierId, amountPaise: '6000000' }), rid()]);
      await h.switches({ approval: true });
      const card = await one<MadeCard>(PURCHASE, PA.madeForTask, [task]);
      expect(card).toMatchObject({ paidPaise: '6000000', remainingPaise: '4000000', canRecord: false });
      expect(card.payments).toEqual([expect.objectContaining({ id: before.id, paymentRequestId: null, requestRefNo: null, canVoid: true })]);
      const asking = await one<TaskCard>(PURCHASE, PA.forTask, [task]);
      expect(asking).toMatchObject({ committedPaise: '6000000', leftToAskPaise: '4000000', canAsk: true });
      // The holder may still cancel a payment it recorded itself.
      expect(await one(PURCHASE, PA.void, [before.id, 1, VOID_REASON, rid()])).toMatchObject({ outcome: 'updated' });
      expect((await one<TaskCard>(PURCHASE, PA.forTask, [task])).leftToAskPaise).toBe('10000000');
    });
  });
});

describe('Flight and Visa while approval is On', () => {
  it('Flight records against a batch and the done rule holds; the Manager cancels and the issue comes back', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM, FLIGHT_ITEM]);
      const batch = await h.flightBatch(DEAL, [1]);
      const before = await flightIssues();
      expect(before).toContain('payment_missing');
      await h.approvalOn();
      const saved = await one<{ id: string }>(FLIGHT, PA.record, [batch.flightTask, direct({ supplierId: batch.supplierId, amountPaise: '500000',
        paymentMode: 'card', reference: 'SYN-CARD-9', flightBatchId: batch.batchId }), rid()]);
      expect(await flightIssues()).toEqual(before.filter((i) => i !== 'payment_missing'));
      const card = await one<MadeCard>(FLIGHT, PA.madeForTask, [batch.flightTask]);
      expect(card).toMatchObject({ approvalOn: false, canRecord: true, paidPaise: '500000' });
      expect(card.payments[0]).toMatchObject({ id: saved.id, paymentRequestId: null, canVoid: true });
      await one(MANAGER, PA.void, [saved.id, 1, VOID_REASON, rid()]);
      expect(await flightIssues()).toEqual(before);
    });
  });

  it('Visa records to a typed payee and cancels', async () => {
    await asOwner(db, async () => {
      const b = await h.book([HOTEL_ITEM, { ...VISA_ITEM, participants: [1] }]);
      await h.approve(b.versionId);
      const task = h.taskOf(b, 'visa');
      // SYNTHETIC FIXTURE STEP: the Visa person holds the task.
      await owner(`update public.fulfilment_tasks set status = 'in_progress', assignee_user_id = $2 where id = $1`, [task, U.visaJodhpur]);
      await h.approvalOn();
      const saved = await one<{ id: string }>(VISA, PA.record, [task, direct({ payeeName: 'Synthetic Embassy Counter', amountPaise: '650000',
        reference: 'SYN-FEE-77' }), rid()]);
      expect(await one<MadeCard>(VISA, PA.madeForTask, [task])).toMatchObject({ approvalOn: false, canRecord: true, paidPaise: '650000' });
      expect(await one(VISA, PA.void, [saved.id, 1, VOID_REASON, rid()])).toMatchObject({ outcome: 'updated' });
    });
  });
});
