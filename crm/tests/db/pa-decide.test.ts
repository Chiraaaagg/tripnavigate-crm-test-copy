import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ANON, DEAL, MANAGER, MANAGER_AMD, OWNER, PURCHASE, SQL, rid } from './acc-support';
import { PA, RETURN_REASON, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000300: the branch Manager
 * decides an approval-flow request (contract 6.3, owner answer 16 December
 * 2026: the Branch Manager may approve on Deals they sell, never their own
 * request).
 *
 *   - The Deal's branch Manager approves or returns (with a reason); never the
 *     requester (not_self_approval); a Manager who holds Purchase, Accounts,
 *     Purchase and another branch's Manager are refused not_authorized.
 *   - An approved, unpaid request may still be returned.
 *   - Decided twice: already_decided; a stale row version: version_changed.
 *   - An open trip cancellation blocks approval and allows a return.
 *   - Audit rows in the same transaction, never with an amount.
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

const decideArgs = async (id: string, decision: string, reason: string | null = null, version?: number) =>
  [id, decision, reason, version ?? await h.rv(id), rid()];

describe('the branch Manager decides', () => {
  it('approves: status approved, approver recorded, audit without an amount; the request leaves the Manager list', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const asked = await h.ask(task, 2_000_000);
      const d = await h.decide(asked.id);
      expect(d).toMatchObject({ outcome: 'created', id: asked.id, status: 'approved', rowVersion: 2 });
      expect(await h.request(asked.id)).toMatchObject({ status: 'approved', approved_by: MANAGER.userId, decided_by: MANAGER.userId });
      const audit = (await h.audits('finance.supplier_payment_approved')).at(-1)!;
      expect(audit).toMatchObject({ target_type: 'fulfilment_task', target_id: task,
        details: { paymentRequestId: asked.id, refNo: asked.refNo, route: 'manager' } });
      expect(JSON.stringify(audit.details)).not.toContain('2000000');
      const kept = await one<{ supplierPayments: unknown[] }>(MANAGER, PA.kept);
      expect(kept.supplierPayments).toEqual([]);
    });
  });

  it('returns with a reason; a reason is required', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const asked = await h.ask(task, 2_000_000);
      await refused(MANAGER, PA.decide, await decideArgs(asked.id, 'return', null), 'invalid_input', '22023');
      const d = await h.decide(asked.id, 'return');
      expect(d).toMatchObject({ status: 'returned' });
      expect(await h.request(asked.id)).toMatchObject({ status: 'returned', return_reason: RETURN_REASON, approved_by: null,
        decided_by: MANAGER.userId });
      expect((await h.audits('finance.supplier_payment_returned')).at(-1)).toMatchObject({ target_id: task });
    });
  });

  it('a Manager who asked for it is refused not_self_approval (after dropping Purchase)', async () => {
    await asOwner(db, async () => {
      const d = await h.flowDeal();
      const task = d.hotels[0]!;
      const supplierId = await h.purchaseSupplier();
      // SYNTHETIC FIXTURE STEP: the Delhi Manager also holds Purchase and works the task.
      await h.addRole(U.managerDelhi, 'purchase');
      await h.readyTask(task, { supplierId, holder: MANAGER });
      const asked = await h.ask(task, 2_000_000, {}, MANAGER);
      // Holding Purchase, the Manager never decides money.
      await refused(MANAGER, PA.decide, await decideArgs(asked.id, 'approve'), 'not_authorized', '42501');
      await h.dropRole(U.managerDelhi, 'purchase');
      await refused(MANAGER, PA.decide, await decideArgs(asked.id, 'approve'), 'not_self_approval', '42501');
      expect((await h.request(asked.id)).status).toBe('pending');
    });
  });

  it('a Manager who sells the Deal may approve', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      await h.fin.addSalesAssignment(DEAL, MANAGER.userId!);
      const asked = await h.ask(task, 2_000_000);
      expect(await h.decide(asked.id)).toMatchObject({ status: 'approved' });
    });
  });

  it('a Manager holding Purchase, Accounts, Purchase, Sales and another branch Manager are refused not_authorized', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const asked = await h.ask(task, 2_000_000);
      for (const actor of [ACC, PURCHASE, OWNER, MANAGER_AMD]) {
        await refused(actor, PA.decide, await decideArgs(asked.id, 'approve'), 'not_authorized', '42501');
      }
      await h.addRole(U.managerDelhi, 'purchase');
      await refused(MANAGER, PA.decide, await decideArgs(asked.id, 'approve'), 'not_authorized', '42501');
      expect(await h.attempt(ANON, PA.decide, await decideArgs(asked.id, 'approve'))).toMatchObject({ ok: false, code: '42501' });
      expect((await h.request(asked.id)).status).toBe('pending');
    });
  });

  it('an approved request not yet paid may be returned by the Manager', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const asked = await h.ask(task, 2_000_000);
      await h.decide(asked.id);
      expect(await h.decide(asked.id, 'return')).toMatchObject({ status: 'returned', rowVersion: 3 });
      expect(await h.request(asked.id)).toMatchObject({ status: 'returned', approved_by: null, approved_at: null, return_reason: RETURN_REASON });
    });
  });

  it('decided twice: already_decided; a stale version: version_changed; a paid request cannot be returned', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.ask(task, 2_000_000);
      await refused(MANAGER, PA.decide, await decideArgs(a.id, 'approve', null, 9), 'version_changed', 'PT409');
      await h.decide(a.id);
      await refused(MANAGER, PA.decide, await decideArgs(a.id, 'approve'), 'already_decided', '55000');
      await h.pay(a.id);
      await refused(MANAGER, PA.decide, await decideArgs(a.id, 'return', RETURN_REASON), 'already_decided', '55000');
      const b = await h.ask(task, 1_000_000);
      await refused(MANAGER, PA.decide, await decideArgs(b.id, 'hold'), 'invalid_input', '22023');
    });
  });

  it('replay of a decision returns existing', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.ask(task, 2_000_000);
      const request = rid();
      const args = [a.id, 'approve', null, await h.rv(a.id), request];
      const first = await one<Record<string, unknown>>(MANAGER, PA.decide, args);
      expect(await one(MANAGER, PA.decide, args)).toEqual({ ...first, outcome: 'existing' });
    });
  });

  it('an open trip cancellation blocks approval and allows a return', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.ask(task, 2_000_000);
      await one(MANAGER, SQL.cancelOpen, [DEAL, 'Synthetic: the customer cancelled the trip', rid()]);
      await refused(MANAGER, PA.decide, await decideArgs(a.id, 'approve'), 'trip_cancelled', '55000');
      expect(await h.decide(a.id, 'return')).toMatchObject({ status: 'returned' });
    });
  });
});
