import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ANON, DEAL, DEAL2, HOTEL_ITEM, MANAGER, MANAGER_AMD, OWNER, PURCHASE, allKeys, rid } from './acc-support';
import { acc2Helpers } from './acc2-support';
import { paHelpers } from './pa-support';

/**
 * Issues batch 5 (QU5), migration 20261220000200_qu5_manager_approvals_decided:
 * public.manager_approvals_decided(p_days) for the Decided tab of the
 * Manager's Approvals page (contract-batch5-queues.md 3.2 and 9).
 *
 *   - Five kinds (cost, fare, cancellation, change, supplier_payment) appear
 *     once decided; approved and returned map to words ('used' fare =
 *     approved); only the Manager's branches; another branch's Manager sees
 *     none; a request the caller raised shows with raisedByYou.
 *   - 30-day window (p_days null = 30; 0 and 91 refuse invalid_input, hint
 *     days); at most 200 items, newest first, with truncated.
 *   - A legacy (approval_flow false) payment request and a payment request on
 *     a Flight task never appear.
 *   - Non-Managers are refused not_authorized; no key names an amount, a bank,
 *     or a reason.
 *
 * Every scenario runs in one rolled-back owner transaction. Rows that the
 * real commands cannot produce quickly (fares, changes, backdated rows, 201
 * rows) are written with owner SQL under session_replication_role = replica,
 * as flight-tickets.test.ts does. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = acc2Helpers(() => db);
const p = paHelpers(() => db);
const { one, owner } = h;

const DECIDED = 'select public.manager_approvals_decided() as r';
const DECIDED_DAYS = 'select public.manager_approvals_decided($1) as r';

type Item = {
  kind: string; id: string; dealId: string; dealReference: string; title: string; refNo: string | null; decision: 'approved' | 'returned';
  decidedAt: string; decidedByName: string | null; decidedByYou: boolean; raisedByName: string | null; raisedByYou: boolean; taskId: string | null;
};
type Decided = { days: number; truncated: boolean; items: Item[] };

const ITEM_KEYS = ['dealId', 'dealReference', 'decidedAt', 'decidedByName', 'decidedByYou', 'decision', 'id', 'kind', 'raisedByName', 'raisedByYou',
  'refNo', 'taskId', 'title'];

const decidedAs = (actor = MANAGER) => one<Decided>(actor, DECIDED);
const find = (d: Decided, id: string) => d.items.find((i) => i.id === id);
const nameOf = async (user: string) => (await owner<{ n: string }>('select display_name as n from public.staff_profiles where user_id = $1', [user]))[0]!.n;

function expectSafeKeys(d: Decided): void {
  for (const k of allKeys(d)) expect(k, k).not.toMatch(/paise|amount|bank|reason/i);
  for (const i of d.items) expect(Object.keys(i).sort()).toEqual(ITEM_KEYS);
}

async function replica<T>(work: () => Promise<T>): Promise<T> {
  await owner('set local session_replication_role = replica');
  try {
    return await work();
  } finally {
    await owner('set local session_replication_role = origin');
  }
}

/** Flight fare approvals on `deal`, one per status (decided `daysAgo` days ago, a minute apart). */
async function fares(deal: string, statuses: string[], opts: { decidedBy?: string; requestedBy?: string; daysAgo?: number } = {}) {
  return replica(() => owner<{ id: string; status: string }>(
    `insert into public.flight_fare_approvals (legal_entity_id, branch_id, deal_id, approval_no, fare_hash, payload,
       projected_supplier_cost_paise, batch_supplier_cost_paise, status, requested_by, requested_at, decided_by, decided_at,
       return_reason, used_by_batch_id, request_id)
     select d.legal_entity_id, d.branch_id, d.id,
            (coalesce((select max(f.approval_no) from public.flight_fare_approvals f where f.deal_id = d.id), 0) + s.n)::int,
            md5(s.n::text || $5::text) || md5($5::text || s.n::text), '{}'::jsonb, 100000, 100000, s.status, $3::uuid,
            now() - make_interval(days => $4::int + 1),
            case when s.status in ('approved', 'returned', 'used') then $2::uuid end,
            case when s.status in ('approved', 'returned', 'used') then now() - make_interval(days => $4::int, mins => s.n::int) end,
            case when s.status = 'returned' then 'Synthetic: the fare is above the agreed budget' end,
            case when s.status = 'used' then gen_random_uuid() end,
            gen_random_uuid()
     from public.deals d, unnest($6::text[]) with ordinality as s(status, n)
     where d.id = $1::uuid
     returning id, status`,
    [deal, opts.decidedBy ?? U.managerDelhi, opts.requestedBy ?? U.movedStaff, opts.daysAgo ?? 0, rid(), statuses]));
}

/** One decided change request on `deal` (CR- reference `refNo`). */
async function change(deal: string, refNo: string, status: 'approved' | 'returned', requestedBy: string, decidedBy: string, requestedAs = 'sales_owner') {
  const [r] = await replica(() => owner<{ id: string }>(
    `insert into public.booking_change_requests (legal_entity_id, branch_id, deal_id, ref_no, kind, base_version_id, item_ids, change_summary,
       reason, status, requested_as, requested_by, requested_at, request_id, decided_by, decided_at, return_reason)
     select d.legal_entity_id, d.branch_id, d.id, $2::text, 'change', gen_random_uuid(), array[gen_random_uuid()],
            'Synthetic: move the hotel stay by one night', 'Synthetic: the customer asked for later dates', $3::text, $6::text, $4::uuid,
            now() - interval '2 days', gen_random_uuid(), $5::uuid, now() - interval '1 day',
            case when $3::text = 'returned' then 'Synthetic: confirm the new dates with the hotel first' end
     from public.deals d where d.id = $1::uuid
     returning id`,
    [deal, refNo, status, requestedBy, decidedBy, requestedAs]));
  return r!.id;
}

describe('manager_approvals_decided: each kind once decided', () => {
  it('cost above budget: approved, the Purchase person raised it, the Manager decided; gone after 30 days', async () => {
    await asOwner(db, async () => {
      const b = await h.approvedDeal([{ ...HOTEL_ITEM, budget: '4500000' }]);
      const task = h.taskOf(b, 'hotel');
      await h.purchaseCost(task, await h.purchaseSupplier(), '5000000');
      expect((await decidedAs()).items.filter((i) => i.kind === 'cost' && i.taskId === task)).toEqual([]);
      await one(MANAGER, 'select public.purchase_cost_approve_over_budget($1, $2) as r', [task, 1]);
      const [a] = await owner<{ id: string }>('select id from public.purchase_cost_approvals where task_id = $1', [task]);

      const d = await decidedAs();
      expect(d).toMatchObject({ days: 30, truncated: false });
      expect(find(d, a!.id)).toMatchObject({
        kind: 'cost', dealId: DEAL, dealReference: 'SYN-DEL-001', refNo: null, decision: 'approved', taskId: task,
        decidedByYou: true, decidedByName: await nameOf(U.managerDelhi), raisedByYou: false, raisedByName: await nameOf(U.purchaseJodhpur),
      });
      expect(find(d, a!.id)!.title.length).toBeGreaterThan(0);
      expectSafeKeys(d);
      // Another branch's Manager sees none of it.
      expect(find(await decidedAs(MANAGER_AMD), a!.id)).toBeUndefined();

      // 31 days old: outside the default window, inside a 60-day one.
      await replica(() => owner(`update public.purchase_cost_approvals set approved_at = now() - interval '31 days' where id = $1`, [a!.id]));
      expect(find(await decidedAs(), a!.id)).toBeUndefined();
      expect(find(await one<Decided>(MANAGER, DECIDED_DAYS, [60]), a!.id)).toMatchObject({ kind: 'cost' });
    });
  });

  it('flight fares: approved and used read approved, returned reads returned; pending and 31-day-old rows are absent', async () => {
    await asOwner(db, async () => {
      const rows = await fares(DEAL, ['approved', 'returned', 'used', 'pending']);
      const id = (s: string) => rows.find((r) => r.status === s)!.id;
      const [old] = await fares(DEAL, ['approved'], { daysAgo: 31 });

      const d = await decidedAs();
      expect(find(d, id('approved'))).toMatchObject({ kind: 'fare', title: 'Flight fares', decision: 'approved', dealId: DEAL, taskId: null, refNo: null,
        decidedByYou: true, raisedByYou: false, raisedByName: await nameOf(U.movedStaff) });
      expect(find(d, id('returned'))).toMatchObject({ kind: 'fare', decision: 'returned' });
      expect(find(d, id('used'))).toMatchObject({ kind: 'fare', decision: 'approved' });
      expect(find(d, id('pending'))).toBeUndefined();
      expect(find(d, old!.id)).toBeUndefined();
      expectSafeKeys(d);
      // Newest first.
      const at = d.items.map((i) => Date.parse(i.decidedAt));
      expect([...at].sort((x, y) => y - x)).toEqual(at);
      expect((await decidedAs(MANAGER_AMD)).items.filter((i) => i.dealId === DEAL)).toEqual([]);
    });
  });

  it('trip cancellation charges: approved, decided by the Manager', async () => {
    await asOwner(db, async () => {
      await h.approvedDeal();
      const id = await h.approveCancellation();
      const d = await decidedAs();
      expect(find(d, id)).toMatchObject({ kind: 'cancellation', title: 'Trip cancellation charges', decision: 'approved', dealId: DEAL,
        refNo: null, taskId: null, decidedByYou: true });
      expectSafeKeys(d);
      expect(find(await decidedAs(MANAGER_AMD), id)).toBeUndefined();
    });
  });

  it('changes after confirmation: returned and approved; a change the Manager raised shows with raisedByYou and another decider', async () => {
    await asOwner(db, async () => {
      const returned = await change(DEAL, 'CR-2026-990001', 'returned', U.salesDelhiA, U.managerDelhi);
      const own = await change(DEAL2, 'CR-2026-990002', 'approved', U.managerDelhi, U.adminJodhpur, 'manager');
      const d = await decidedAs();
      expect(find(d, returned)).toMatchObject({ kind: 'change', title: 'Change after confirmation', refNo: 'CR-2026-990001', decision: 'returned',
        decidedByYou: true, raisedByYou: false, raisedByName: await nameOf(U.salesDelhiA), taskId: null });
      expect(find(d, own)).toMatchObject({ kind: 'change', refNo: 'CR-2026-990002', decision: 'approved', dealId: DEAL2,
        raisedByYou: true, decidedByYou: false, decidedByName: await nameOf(U.adminJodhpur) });
      expectSafeKeys(d);
      const other = await decidedAs(MANAGER_AMD);
      expect(find(other, returned)).toBeUndefined();
      expect(find(other, own)).toBeUndefined();
    });
  });

  it('changes after confirmation: returned then withdrawn by Sales is left out, never shown as approved; approved then withdrawn too', async () => {
    await asOwner(db, async () => {
      const returnedThenWithdrawn = await change(DEAL, 'CR-2026-990003', 'returned', U.salesDelhiA, U.managerDelhi);
      const approvedThenWithdrawn = await change(DEAL2, 'CR-2026-990004', 'approved', U.salesDelhiA, U.managerDelhi);
      // The withdraw keeps decided_by and decided_at (returned -> withdrawn and approved -> withdrawn are allowed moves).
      await replica(() => owner(
        `update public.booking_change_requests set status = 'withdrawn', closed_by = $2::uuid, closed_at = now(),
           close_reason = 'Synthetic: the customer kept the old dates' where id = any ($1::uuid[])`,
        [[returnedThenWithdrawn, approvedThenWithdrawn], U.salesDelhiA]));
      expect(await owner<{ n: number }>(`select count(*)::int as n from public.booking_change_requests
        where id = any ($1::uuid[]) and decided_by is not null and status = 'withdrawn'`, [[returnedThenWithdrawn, approvedThenWithdrawn]]))
        .toEqual([{ n: 2 }]);
      const d = await decidedAs();
      expect(find(d, returnedThenWithdrawn)).toBeUndefined();
      expect(find(d, approvedThenWithdrawn)).toBeUndefined();
      expectSafeKeys(d);
    });
  });

  it('supplier payments: approval-flow requests decided by the Manager; a legacy request and a request on a Flight task never appear', async () => {
    await asOwner(db, async () => {
      const legacy = await p.legacyRequest({ amount: 6_000_000 });
      await p.payThrough(legacy.request.id, 'approved', legacy.request.route === 'manager' ? MANAGER : ACC);
      const { task } = await p.flowTask();
      const a = await p.ask(task, 2_000_000);
      await p.decide(a.id);
      const r = await p.ask(task, 1_000_000);
      await p.decide(r.id, 'return');

      const d = await decidedAs();
      expect(find(d, a.id)).toMatchObject({ kind: 'supplier_payment', refNo: a.refNo, decision: 'approved', taskId: task, decidedByYou: true,
        raisedByYou: false, raisedByName: await nameOf(U.purchaseJodhpur) });
      expect(find(d, r.id)).toMatchObject({ kind: 'supplier_payment', refNo: r.refNo, decision: 'returned', taskId: task });
      expect(find(d, legacy.request.id)).toBeUndefined();
      expectSafeKeys(d);
      expect(find(await decidedAs(MANAGER_AMD), a.id)).toBeUndefined();

      // The same request on a Flight task (owner SQL moves it to a Flight task row) is left out. Replica mode skips
      // triggers, not checks: the task key ends in the purpose (fulfilment_tasks_task_key_check), so it moves too.
      await replica(() => owner(
        `update public.fulfilment_tasks set department = 'flight', service_purpose = 'flight',
           task_key = regexp_replace(task_key, ':[a-z]+$', ':flight') where id = $1`, [task]));
      const after = await decidedAs();
      expect(find(after, a.id)).toBeUndefined();
      expect(find(after, r.id)).toBeUndefined();
    });
  });
});

describe('manager_approvals_decided: window, cap and input', () => {
  it('201 decided rows: the newest 200, truncated', async () => {
    await asOwner(db, async () => {
      await fares(DEAL, Array.from({ length: 201 }, () => 'approved'));
      const d = await decidedAs();
      expect(d.items).toHaveLength(200);
      expect(d.truncated).toBe(true);
      const at = d.items.map((i) => Date.parse(i.decidedAt));
      expect([...at].sort((x, y) => y - x)).toEqual(at);
    });
  });

  it('p_days: null and no argument read 30; 0 and 91 refuse invalid_input (hint days); 1 and 90 are accepted', async () => {
    await asOwner(db, async () => {
      expect((await one<Decided>(MANAGER, DECIDED_DAYS, [null])).days).toBe(30);
      expect((await decidedAs()).days).toBe(30);
      for (const days of [1, 90]) expect((await one<Decided>(MANAGER, DECIDED_DAYS, [days])).days).toBe(days);
      for (const days of [0, 91, -1]) await h.refusedHint(MANAGER, DECIDED_DAYS, [days], 'invalid_input', /^days$/, '22023');
    });
  });
});

describe('manager_approvals_decided: who may read', () => {
  it('Sales, Purchase and Accounts are refused not_authorized; anonymous and the service role are refused', async () => {
    await asOwner(db, async () => {
      for (const actor of [OWNER, PURCHASE, ACC]) await h.refused(actor, DECIDED, [], 'not_authorized', '42501');
      await expect(h.attempt(ANON, DECIDED, [])).resolves.toMatchObject({ ok: false, code: '42501' });
      await expect(h.attempt({ userId: null, role: 'service_role' }, DECIDED, [])).resolves.toMatchObject({ ok: false, code: '42501' });
    });
  });

  it('is stable, security definer with an empty search_path, executable by authenticated only', async () => {
    const [f] = await db.query<{ secdef: boolean; config: string[] | null; volatile: string; anon: boolean; auth: boolean; svc: boolean }>(
      `select p.prosecdef as secdef, p.proconfig as config, p.provolatile::text as volatile,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p where p.oid = 'public.manager_approvals_decided(integer)'::regprocedure`);
    expect(f).toEqual({ secdef: true, config: ['search_path=""'], volatile: 's', anon: false, auth: true, svc: false });
  });
});
