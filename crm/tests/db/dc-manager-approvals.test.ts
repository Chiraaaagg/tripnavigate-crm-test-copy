import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, claimsFor, createTestDb, resetActor } from '../helpers/db';
import { ANON, HOTEL_ITEM } from './acc-support';
import { ACC, MANAGER, OWNER, PURCHASE, acc2Helpers } from './acc2-support';

/**
 * Declutter DC0 (DB-L), migration 20261214000500_dc_manager_approvals_narrow:
 * public.manager_approvals_kept() for the narrowed Manager Approvals page.
 *
 *   - costsAboveBudget and flightFares are exactly public.manager_approvals()'s
 *     lists (same items, order and cap).
 *   - counts { costs, fares, cancellations, changes, total }: the rows the
 *     caller may decide, as the Home counters and the change request list.
 *   - No supplier payments, funding, bank details or supplier checks.
 *   - Who may read: a signed-in active Manager, as public.manager_approvals.
 *   - public.manager_approvals() itself is unchanged.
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

const h = acc2Helpers(() => db);
const { one } = h;

const KEPT = 'select public.manager_approvals_kept() as r';
const ALL = 'select public.manager_approvals() as r';

type Counts = { costs: number; fares: number; cancellations: number; changes: number; total: number };
type Kept = { costsAboveBudget: Array<{ taskId: string }>; flightFares: unknown[]; counts: Counts };

/** Owner SQL with `actor`'s request claims (auth.uid()), as inside a definer function. */
async function ownerAs<T = Record<string, unknown>>(actor: Actor, sql: string, params: unknown[] = []): Promise<T[]> {
  await resetActor(db);
  await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claimsFor(actor))]);
  const rows = await db.query<T>(sql, params);
  await resetActor(db);
  return rows;
}

/** The four counts recomputed from the source helpers with the Manager's claims. */
async function expectedCounts(actor: Actor): Promise<Omit<Counts, 'total'>> {
  const [r] = await ownerAs<{ costs: string; fares: string; cancellations: string; changes: string }>(actor, `
    select
      (select count(*) from authz.sm_manager_cost_rows() r where r.created_by <> (select auth.uid()))::text as costs,
      (select count(*) from authz.flight_manager_fare_rows() r where r.can_approve)::text as fares,
      (select count(*) from jsonb_array_elements(coalesce(authz.sm_manager_cancellations_json(), '[]'::jsonb)) c
        where (c ->> 'canDecide')::boolean)::text as cancellations,
      (select count(*) from public.booking_change_requests r
        where r.status = 'requested' and r.requested_by <> (select auth.uid())
          and (r.branch_id = any (array(select b.id from public.branches b
                                        where b.id = any (authz.manager_branch_ids()) and not authz.refund_pfv(b.legal_entity_id)))
               or r.requested_as = 'manager')
          and authz.cr_is_approver(r.id))::text as changes`);
  return { costs: Number(r!.costs), fares: Number(r!.fares), cancellations: Number(r!.cancellations), changes: Number(r!.changes) };
}

describe('manager_approvals_kept: the two kept lists and the counts', () => {
  it('lists equal manager_approvals(); a cost above budget is listed and counted; the counts add up', async () => {
    await asOwner(db, async () => {
      const b = await h.approvedDeal([{ ...HOTEL_ITEM, budget: '4500000' }]);
      const task = h.taskOf(b, 'hotel');
      await h.purchaseCost(task, await h.purchaseSupplier(), '5000000');

      const kept = await one<Kept>(MANAGER, KEPT);
      const all = await one<Record<string, unknown>>(MANAGER, ALL);
      // Issues batch 3 (20261218000400) adds supplierPayments (requests waiting for the Manager).
      expect(Object.keys(kept).sort()).toEqual(['costsAboveBudget', 'counts', 'flightFares', 'supplierPayments']);
      expect(kept.costsAboveBudget).toEqual(all.costsAboveBudget);
      expect(kept.flightFares).toEqual(all.flightFares);
      expect(kept.costsAboveBudget.map((c) => c.taskId)).toContain(task);

      expect(Object.keys(kept.counts).sort()).toEqual(['cancellations', 'changes', 'costs', 'fares', 'supplierPayments', 'total']);
      const want = await expectedCounts(MANAGER);
      expect(kept.counts).toMatchObject(want);
      expect(kept.counts.costs).toBeGreaterThanOrEqual(1);
      // No payment request waits in this test, so the total is unchanged.
      expect((kept.counts as Record<string, number>).supplierPayments).toBe(0);
      expect(kept.counts.total).toBe(want.costs + want.fares + want.cancellations + want.changes);

      // Supplier payments, funding, bank details and supplier checks leave the page.
      for (const gone of ['payments', 'funding', 'bankDetails', 'suppliersToVerify', 'cancellations']) {
        expect(kept, gone).not.toHaveProperty(gone);
      }

      // Once approved, the cost leaves the list and the count.
      await one(MANAGER, 'select public.purchase_cost_approve_over_budget($1, $2) as r', [task, 1]);
      const after = await one<Kept>(MANAGER, KEPT);
      expect(after.costsAboveBudget.map((c) => c.taskId)).not.toContain(task);
      expect(after.counts.costs).toBe(kept.counts.costs - 1);
    });
  });
});

describe('manager_approvals_kept: who may read', () => {
  it('Sales, Purchase and Accounts are refused not_authorized; anonymous and the service role are refused', async () => {
    await asOwner(db, async () => {
      for (const actor of [OWNER, PURCHASE, ACC]) {
        await h.refused(actor, KEPT, [], 'not_authorized', '42501');
      }
      await expect(h.attempt(ANON, KEPT, [])).resolves.toMatchObject({ ok: false, code: '42501' });
      await expect(h.attempt({ userId: null, role: 'service_role' }, KEPT, [])).resolves.toMatchObject({ ok: false, code: '42501' });
    });
  });

  it('is stable, security definer with an empty search_path, executable by authenticated only', async () => {
    const [f] = await db.query<{ secdef: boolean; config: string[] | null; volatile: string; anon: boolean; auth: boolean; svc: boolean }>(
      `select p.prosecdef as secdef, p.proconfig as config, p.provolatile::text as volatile,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p where p.oid = 'public.manager_approvals_kept()'::regprocedure`);
    expect(f).toEqual({ secdef: true, config: ['search_path=""'], volatile: 's', anon: false, auth: true, svc: false });
  });
});
