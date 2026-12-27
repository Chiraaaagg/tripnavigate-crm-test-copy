import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ANON, DEAL, FLIGHT, FLIGHT_ITEM, HOTEL_ITEM, MANAGER, MANAGER_AMD, PURCHASE, VISA, VISA_ITEM, rid, today } from './acc-support';
import { type MadeCard, PA, VOID_REASON, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000310: cancelling ("void") a
 * payment Accounts recorded for a request (contract 6.4).
 *
 *   - Accounts only: the request goes back to approved and can be paid again
 *     (the unique index only covers live payments); audit
 *     supplier.payment_made_voided (with paymentRequestId) and
 *     finance.supplier_payment_reopened.
 *   - The task holder and the branch Manager are refused for a linked payment.
 *   - Direct Flight and Visa payments void as before.
 *   - Works with approval Off and with payments_tracking Off (drain).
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

const madeRv = async (id: string) => (await owner<{ v: number }>('select row_version as v from public.supplier_payments_made where id = $1', [id]))[0]!.v;

describe('void a request payment', () => {
  it('Accounts voids: the request is approved again and can be paid again; audit rows without amounts', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      const paid = await h.pay(a.id);
      const request = rid();
      const voided = await one(ACC, PA.void, [paid.paymentMadeId, 1, VOID_REASON, request]);
      expect(voided).toEqual({ outcome: 'updated', id: paid.paymentMadeId, rowVersion: 2 });
      expect(await one(ACC, PA.void, [paid.paymentMadeId, 1, VOID_REASON, request])).toEqual({ outcome: 'existing', id: paid.paymentMadeId, rowVersion: 2 });
      const row = await h.request(a.id);
      expect(row).toMatchObject({ status: 'approved', recorded_by: null, recorded_at: null, bank_revision_no: null, row_version: 4 });
      const voidAudit = (await h.audits('supplier.payment_made_voided')).at(-1)!;
      expect(voidAudit).toMatchObject({ target_id: task, reason: VOID_REASON, details: { paymentMadeId: paid.paymentMadeId, paymentRequestId: a.id } });
      const reopened = await h.audits('finance.supplier_payment_reopened');
      expect(reopened).toHaveLength(1);
      expect(reopened[0]).toMatchObject({ target_type: 'fulfilment_task', target_id: task,
        details: { paymentRequestId: a.id, refNo: a.refNo, paymentMadeId: paid.paymentMadeId } });
      expect(JSON.stringify([voidAudit, reopened])).not.toContain('2000000');
      // Paid again: a second payment made row (the first stays, voided).
      const again = await h.pay(a.id);
      expect(again.paymentMadeId).not.toBe(paid.paymentMadeId);
      const made = await h.madeFor(a.id);
      expect(made).toHaveLength(2);
      expect(made.find((m) => m.id === paid.paymentMadeId)!.voided_at).not.toBeNull();
      expect(made.find((m) => m.id === again.paymentMadeId)!.voided_at).toBeNull();
      expect((await h.request(a.id)).status).toBe('paid');
      const card = await one<MadeCard>(ACC, PA.madeForTask, [task]);
      expect(card.paidPaise).toBe('2000000');
      expect(card.payments.find((p) => p.id === again.paymentMadeId)).toMatchObject({ canVoid: true, paymentRequestId: a.id });
      expect(card.payments.find((p) => p.id === paid.paymentMadeId)).toMatchObject({ canVoid: false, voided: true });
    });
  });

  it('the task holder, the branch Manager, another Manager and anonymous are refused for a linked payment', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      const paid = await h.pay(a.id);
      for (const actor of [PURCHASE, MANAGER, MANAGER_AMD]) {
        await refused(actor, PA.void, [paid.paymentMadeId, 1, VOID_REASON, rid()], 'not_authorized', '42501');
      }
      expect(await h.attempt(ANON, PA.void, [paid.paymentMadeId, 1, VOID_REASON, rid()])).toMatchObject({ ok: false, code: '42501' });
      expect((await h.request(a.id)).status).toBe('paid');
      const card = await one<MadeCard>(PURCHASE, PA.madeForTask, [task]);
      expect(card.payments[0]).toMatchObject({ canVoid: false, proofEvidenceId: null });
    });
  });

  it('works with approval Off and with payments_tracking Off', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      const b = await h.approved(task, 1_000_000);
      const pa = await h.pay(a.id);
      const pb = await h.pay(b.id);
      await h.switches({ approval: false });
      expect(await one(ACC, PA.void, [pa.paymentMadeId, 1, VOID_REASON, rid()])).toMatchObject({ outcome: 'updated' });
      expect((await h.request(a.id)).status).toBe('approved');
      await h.switches({ tracking: false });
      expect(await one(ACC, PA.void, [pb.paymentMadeId, await madeRv(pb.paymentMadeId), VOID_REASON, rid()])).toMatchObject({ outcome: 'updated' });
      expect((await h.request(b.id)).status).toBe('approved');
    });
  });
});

describe('direct Flight and Visa payments void as before (approval On)', () => {
  it('Flight: the holder records, the branch Manager voids; Accounts may not', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM, FLIGHT_ITEM]);
      const batch = await h.flightBatch(DEAL, [1]);
      await h.approvalOn();
      const saved = await one<{ id: string }>(FLIGHT, PA.record, [batch.flightTask, JSON.stringify({ supplierId: batch.supplierId,
        amountPaise: '500000', paidOn: today(), paymentMode: 'card', reference: 'SYN-CARD-9', flightBatchId: batch.batchId }), rid()]);
      await refused(ACC, PA.void, [saved.id, 1, VOID_REASON, rid()], 'not_authorized', '42501');
      expect(await one(MANAGER, PA.void, [saved.id, 1, VOID_REASON, rid()])).toMatchObject({ outcome: 'updated', rowVersion: 2 });
      expect(await h.audits('finance.supplier_payment_reopened')).toHaveLength(0);
    });
  });

  it('Visa: the holder records and voids', async () => {
    await asOwner(db, async () => {
      const b = await h.book([HOTEL_ITEM, { ...VISA_ITEM, participants: [1] }]);
      await h.approve(b.versionId);
      const task = h.taskOf(b, 'visa');
      // SYNTHETIC FIXTURE STEP: the Visa person holds the task.
      await owner(`update public.fulfilment_tasks set status = 'in_progress', assignee_user_id = $2 where id = $1`, [task, U.visaJodhpur]);
      await h.approvalOn();
      const saved = await one<{ id: string }>(VISA, PA.record, [task, JSON.stringify({ payeeName: 'Synthetic Embassy Counter', amountPaise: '650000',
        paidOn: today(), paymentMode: 'bank_transfer', reference: 'SYN-FEE-77' }), rid()]);
      expect(await one(VISA, PA.void, [saved.id, 1, VOID_REASON, rid()])).toMatchObject({ outcome: 'updated', rowVersion: 2 });
      const card = await one<MadeCard>(VISA, PA.madeForTask, [task]);
      expect(card, 'approval is about Purchase only').toMatchObject({ approvalOn: false, canRecord: true, paidPaise: '0' });
    });
  });
});
