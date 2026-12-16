import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, MANAGER, PURCHASE, SUPER, rid, today } from './acc-support';
import { type Counts, PA, REASON, type TaskCard, VOID_REASON, askFields, paHelpers } from './pa-support';

/**
 * Payment approval (PA): the drain rule (contract section 4). Creating a
 * request depends on the switches; everything after depends on the row.
 *
 *   (a) approval Off with a pending and an approved request: create and
 *       resubmit refuse feature_off; decide, pay, cancel, void and the bank
 *       check still work; the lists still show the rows; `open` stays true
 *       until no live request is left, then false.
 *   (b) tracking Off while approval On is refused; approval Off then tracking
 *       Off: the same requests still finish.
 *   Purchase records payments directly again as soon as approval is Off.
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
const { one, refused } = h;

/** A flow task with one pending and one approved request, and a supplier whose new bank details wait. */
async function liveRows() {
  const t = await h.flowTask();
  const pending = await h.ask(t.task, 2_000_000);
  const approved = await h.approved(t.task, 1_500_000);
  const returned = await h.ask(t.task, 1_000_000);
  await h.decide(returned.id, 'return');
  return { ...t, pending, approved, returned };
}

describe('(a) approval Off with live requests', () => {
  it('create and resubmit refuse; decide, pay, void, cancel and the bank check work; lists show them; open until none is live', async () => {
    await asOwner(db, async () => {
      const r = await liveRows();
      await one(SUPER, PA.setting, ['supplier_payment_approval', false, REASON]);
      expect(await h.effective()).toBe(false);

      await refused(PURCHASE, PA.create, [r.task, askFields(500_000), rid()], 'feature_off', '55000');
      await refused(PURCHASE, PA.resubmit, [r.returned.id, askFields(500_000), rid()], 'feature_off', '55000');

      // Lists still show the live rows; open is true.
      const card = await one<TaskCard>(PURCHASE, PA.forTask, [r.task]);
      expect(card).toMatchObject({ approvalOn: false, show: true, canAsk: false });
      expect(card.requests.map((x) => x.id)).toEqual(expect.arrayContaining([r.pending.id, r.approved.id]));
      expect((await one<{ rows: Array<{ id: string }> }>(ACC, PA.toPay)).rows.map((x) => x.id)).toEqual([r.approved.id]);
      expect((await one<{ supplierPayments: Array<{ id: string }> }>(MANAGER, PA.kept)).supplierPayments.map((x) => x.id)).toEqual([r.pending.id]);
      for (const actor of [ACC, PURCHASE, MANAGER]) expect(await one<Counts>(actor, PA.counts), 'open').toMatchObject({ approvalOn: false, open: true });

      // Bank details typed and checked for the supplier with a live request.
      const typed = await h.typeBank(r.supplierId);
      await one(ACC, PA.checkBank, [r.supplierId, typed.revisionNo]);

      // Decide, pay, void, pay again.
      expect(await h.decide(r.pending.id)).toMatchObject({ status: 'approved' });
      const paid = await h.pay(r.approved.id);
      expect(await one(ACC, PA.void, [paid.paymentMadeId, 1, VOID_REASON, rid()])).toMatchObject({ outcome: 'updated' });
      expect(await h.pay(r.approved.id)).toMatchObject({ status: 'paid' });
      expect(await one<Counts>(ACC, PA.counts)).toMatchObject({ open: true, accountsToPay: 1 });

      // The last live request is paid: nothing is live, the pages close; the card keeps its history.
      await h.pay(r.pending.id);
      for (const actor of [ACC, PURCHASE, MANAGER]) expect(await one<Counts>(actor, PA.counts), 'closed').toMatchObject({ open: false });
      const after = await one<TaskCard>(PURCHASE, PA.forTask, [r.task]);
      expect(after).toMatchObject({ show: true, canAsk: false });
      expect(after.requests.filter((x) => x.status === 'paid')).toHaveLength(2);
    });
  });

  it('the requester cancels a pending request after approval Off', async () => {
    await asOwner(db, async () => {
      const r = await liveRows();
      await h.switches({ approval: false });
      expect(await one(PURCHASE, PA.cancel, [r.pending.id, await h.rv(r.pending.id), rid()])).toMatchObject({ status: 'cancelled' });
    });
  });

  it('Purchase records directly again once approval is Off and no request of the task is live (review fix: no double payment)', async () => {
    await asOwner(db, async () => {
      const r = await liveRows();
      const fields = JSON.stringify({ supplierId: r.supplierId, amountPaise: '500000', paidOn: today(),
        paymentMode: 'bank_transfer', reference: 'SYN-UTR-5000' });
      await refused(PURCHASE, PA.record, [r.task, fields, rid()], 'approval_required', '55000');
      await h.switches({ approval: false });
      // A pending and an approved request still wait for Accounts: the same bill is not recorded directly.
      await refused(PURCHASE, PA.record, [r.task, fields, rid()], 'payment_request_open', '55000');
      expect((await one<{ canRecord: boolean }>(PURCHASE, PA.madeForTask, [r.task])).canRecord).toBe(false);
      await one(PURCHASE, PA.cancel, [r.pending.id, await h.rv(r.pending.id), rid()]);
      await refused(PURCHASE, PA.record, [r.task, fields, rid()], 'payment_request_open', '55000');
      await h.decide(r.approved.id, 'return');
      expect((await one<{ canRecord: boolean }>(PURCHASE, PA.madeForTask, [r.task])).canRecord).toBe(true);
      expect(await one(PURCHASE, PA.record, [r.task, fields, rid()])).toMatchObject({ outcome: 'created' });
    });
  });
});

describe('(b) tracking Off', () => {
  it('tracking Off while approval On is refused; approval Off then tracking Off: the requests still finish', async () => {
    await asOwner(db, async () => {
      const r = await liveRows();
      await refused(SUPER, PA.setting, ['payments_tracking', false, REASON], 'switch_dependency', '55000');
      await one(SUPER, PA.setting, ['supplier_payment_approval', false, REASON]);
      await one(SUPER, PA.setting, ['payments_tracking', false, REASON]);
      expect(await h.effective()).toBe(false);

      expect(await h.decide(r.pending.id)).toMatchObject({ status: 'approved' });
      const paid = await h.pay(r.approved.id);
      expect(await one(ACC, PA.void, [paid.paymentMadeId, 1, VOID_REASON, rid()])).toMatchObject({ outcome: 'updated' });
      const typed = await h.typeBank(r.supplierId);
      await one(MANAGER, PA.checkBank, [r.supplierId, typed.revisionNo]);
      expect(await h.pay(r.approved.id)).toMatchObject({ status: 'paid' });
      expect(await h.pay(r.pending.id)).toMatchObject({ status: 'paid' });
      expect(await one<Counts>(ACC, PA.counts)).toMatchObject({ open: false, accountsToPay: 0 });
    });
  });
});
