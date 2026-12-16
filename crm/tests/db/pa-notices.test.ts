import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ACC2, MANAGER, MANAGER_AMD, PURCHASE, containsToken, rid } from './acc-support';
import { PA, VOID_REASON, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000500_pa_notices: notices written
 * by the table triggers for approval-flow requests (contract 6.6).
 *
 *   - pending: payment_to_approve to the Deal's branch Managers.
 *   - approved: payment_to_record to Accounts, payment_decided (approved) to
 *     the requester.
 *   - paid: payment_decided (paid) to the requester; no payment_to_verify.
 *   - void: payment_to_record to Accounts again.
 *   - returned after approval: payment_decided (returned) to the requester.
 *   - bank revision: bank_details_to_approve to Accounts while approval is On,
 *     to the Managers while it is Off; the link kind is supplier.
 *   - The recipients see them in their inbox (visibility kept for the
 *     approval flow); no amount in any notice.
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
const { one } = h;

const live = async (kind: string, subject: string) =>
  (await h.notices(kind)).filter((n) => n.subject_id === subject && !n.resolved_at);
const recipients = async (kind: string, subject: string) => (await live(kind, subject)).map((n) => n.recipient_user_id).sort();
const inboxHas = async (actor: typeof ACC, kind: string, refNo: string) =>
  (await h.inbox(actor)).items.some((n) => n.kind === kind && n.params.refNo === refNo && !n.resolvedAt);

describe('the request notices', () => {
  it('pending, approved, paid, void and paid again', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      await h.noticesOn();
      const a = await h.ask(task, 2_000_000);

      expect(await recipients('payment_to_approve', a.id)).toEqual([MANAGER.userId]);
      const [toApprove] = await live('payment_to_approve', a.id);
      expect(toApprove!.params).toMatchObject({ refNo: a.refNo, department: 'purchase', status: 'approval' });
      expect(await inboxHas(MANAGER, 'payment_to_approve', a.refNo)).toBe(true);
      expect(await inboxHas(MANAGER_AMD, 'payment_to_approve', a.refNo)).toBe(false);

      await h.decide(a.id);
      expect(await live('payment_to_approve', a.id)).toEqual([]);
      expect(await recipients('payment_to_record', a.id)).toContain(ACC.userId);
      expect(await inboxHas(ACC, 'payment_to_record', a.refNo)).toBe(true);
      const decided = (await h.notices('payment_decided')).filter((n) => n.subject_id === a.id);
      expect(decided.map((n) => [n.recipient_user_id, n.params.status])).toEqual([[PURCHASE.userId, 'approved']]);
      expect(await inboxHas(PURCHASE, 'payment_decided', a.refNo)).toBe(true);

      const paid = await h.pay(a.id);
      expect(await live('payment_to_record', a.id)).toEqual([]);
      expect(await h.notices('payment_to_verify')).toEqual([]);
      const afterPay = (await h.notices('payment_decided')).filter((n) => n.subject_id === a.id).map((n) => n.params.status);
      expect(afterPay).toEqual(['approved', 'paid']);

      // A second Accounts person cancels the payment: notice_write never tells the actor about their own action.
      await h.addAcc2();
      await one(ACC2, PA.void, [paid.paymentMadeId, 1, VOID_REASON, rid()]);
      expect(await recipients('payment_to_record', a.id)).toContain(ACC.userId);
      expect(await inboxHas(ACC, 'payment_to_record', a.refNo)).toBe(true);

      await h.pay(a.id);
      expect(await live('payment_to_record', a.id)).toEqual([]);
      expect((await h.notices('payment_decided')).filter((n) => n.subject_id === a.id).map((n) => n.params.status))
        .toEqual(['approved', 'paid', 'paid']);
      expect(await h.notices('payment_to_verify')).toEqual([]);

      const text = JSON.stringify(await h.notices());
      expect(containsToken(text, '2000000')).toBe(false);
    });
  });

  it('returned after approval tells the requester; Accounts no longer has it to record', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      await h.noticesOn();
      const a = await h.approved(task, 2_000_000);
      await h.decide(a.id, 'return');
      expect(await live('payment_to_record', a.id)).toEqual([]);
      expect((await h.notices('payment_decided')).filter((n) => n.subject_id === a.id).map((n) => [n.recipient_user_id, n.params.status]))
        .toEqual([[PURCHASE.userId, 'approved'], [PURCHASE.userId, 'returned']]);
    });
  });
});

describe('bank details notices', () => {
  it('to Accounts while approval is On, to the Managers while Off; never to the typist; link kind supplier', async () => {
    await asOwner(db, async () => {
      await h.approvalOn();
      await h.noticesOn();
      const on = await h.uncheckedSupplier();
      const onRows = (await h.notices('bank_details_to_approve')).filter((n) => !n.resolved_at);
      const onTo = onRows.map((n) => n.recipient_user_id);
      expect(onTo).toContain(ACC.userId);
      expect(onTo).not.toContain(MANAGER.userId);
      expect(onTo).not.toContain(PURCHASE.userId);
      const accNotice = (await h.inbox(ACC)).items.find((n) => n.kind === 'bank_details_to_approve' && !n.resolvedAt);
      expect(accNotice?.link).toEqual({ kind: 'supplier', id: on.supplierId });

      // Off (tracking Off too: with tracking On and approval Off the bank command is closed without a live request).
      await h.switches({ approval: false, tracking: false });
      const before = new Set((await h.notices('bank_details_to_approve')).map((n) => n.id));
      await h.uncheckedSupplier();
      const offTo = (await h.notices('bank_details_to_approve')).filter((n) => !before.has(n.id)).map((n) => n.recipient_user_id);
      expect(offTo).toEqual(expect.arrayContaining([MANAGER.userId, MANAGER_AMD.userId]));
      expect(offTo).not.toContain(ACC.userId);
      const mgrNotice = (await h.inbox(MANAGER)).items.find((n) => n.kind === 'bank_details_to_approve' && !n.resolvedAt);
      // Review fix: with approval Off and no live request the supplier's bank card is hidden, so no link.
      expect(mgrNotice).toBeDefined();
      expect(mgrNotice?.link ?? null).toBeNull();
    });
  });
});
