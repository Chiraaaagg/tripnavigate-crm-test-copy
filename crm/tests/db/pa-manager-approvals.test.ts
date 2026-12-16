import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { DEAL, MANAGER, MANAGER_AMD } from './acc-support';
import { type Kept, PA, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000400: the Manager's approvals
 * page gains a supplierPayments group (manager_approvals_kept).
 *
 *   - Rows are scoped by branch: the Delhi Manager sees the Delhi Deal's
 *     pending approval-flow requests, the Ahmedabad Manager does not.
 *   - The Manager's own request is listed with canDecide false and not counted.
 *   - counts.total includes counts.supplierPayments.
 *   - customerMoneyCovers is true when the Deal's checked customer money, less
 *     payments made and other approved requests, covers the request.
 *   - A legacy pending request is not listed.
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

describe('supplierPayments on the approvals page', () => {
  it('scoped by branch; counted in total; a legacy pending request is not listed', async () => {
    await asOwner(db, async () => {
      const legacy = await h.legacyRequest({ amount: 6_000_000 });
      const { task } = await h.flowTask();
      const a = await h.ask(task, 2_000_000);
      const kept = await one<Kept>(MANAGER, PA.kept);
      expect(kept.supplierPayments.map((r) => r.id)).toEqual([a.id]);
      expect(kept.supplierPayments[0]).toMatchObject({ refNo: a.refNo, taskId: task, amountPaise: '2000000', agreedCostPaise: '10000000',
        alreadyPaidPaise: '0', canDecide: true, part: 'deposit' });
      expect(kept.counts.supplierPayments).toBe(1);
      expect(kept.counts.total).toBe(kept.counts.costs + kept.counts.fares + kept.counts.cancellations + kept.counts.changes + 1);
      expect(JSON.stringify(kept)).not.toContain(legacy.request.id);
      const other = await one<Kept>(MANAGER_AMD, PA.kept);
      expect(other.supplierPayments).toEqual([]);
      expect(other.counts.supplierPayments).toBe(0);
      expect(await one(MANAGER, PA.counts)).toMatchObject({ managerToApprove: 1 });
    });
  });

  it('the Manager\'s own request is listed with canDecide false and not counted', async () => {
    await asOwner(db, async () => {
      const d = await h.flowDeal();
      const task = d.hotels[0]!;
      const supplierId = await h.purchaseSupplier();
      // SYNTHETIC FIXTURE STEP: the Delhi Manager also holds Purchase, works the task, asks, then drops Purchase.
      await h.addRole(U.managerDelhi, 'purchase');
      await h.readyTask(task, { supplierId, holder: MANAGER });
      const own = await h.ask(task, 2_000_000, {}, MANAGER);
      await h.dropRole(U.managerDelhi, 'purchase');
      const kept = await one<Kept>(MANAGER, PA.kept);
      expect(kept.supplierPayments).toEqual([expect.objectContaining({ id: own.id, canDecide: false })]);
      expect(kept.counts.supplierPayments).toBe(0);
      expect(await one(MANAGER, PA.counts)).toMatchObject({ managerToApprove: 0 });
    });
  });

  it('customerMoneyCovers: false without checked customer money, true once it covers the request', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      const { task } = await h.flowTask();
      const a = await h.ask(task, 2_000_000);
      const row = async () => (await one<Kept>(MANAGER, PA.kept)).supplierPayments.find((r) => r.id === a.id)!;
      expect((await row()).customerMoneyCovers).toBe(false);
      await h.receipt(DEAL, '1500000');
      expect((await row()).customerMoneyCovers, 'less than the request').toBe(false);
      await h.receipt(DEAL, '500000');
      expect((await row()).customerMoneyCovers, 'exactly the request').toBe(true);
      // Another approved request now uses the same money.
      const b = await h.approved(task, 1_000_000);
      expect((await row()).customerMoneyCovers).toBe(false);
      await h.decide(b.id, 'return');
      expect((await row()).customerMoneyCovers).toBe(true);
    });
  });
});
