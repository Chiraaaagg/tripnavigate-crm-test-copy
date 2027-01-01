import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import {
  ACC,
  ANON,
  DEAL,
  FLIGHT,
  HOTEL_ITEM,
  MANAGER,
  MANAGER_AMD,
  OTHER_ENTITY,
  OWNER,
  PURCHASE,
  SQL,
  SUPER,
  VISA,
  accHelpers,
  rid,
  sha,
  today,
} from './acc-support';

/**
 * Declutter DC3 (DB-P), migration 20261214000320: who may read payments made.
 *
 *   - Readers: the task's own department (active role), the Deal's branch
 *     Manager, Accounts and Super Admin of the company. Never a Sales-only
 *     person, another desk, another branch's Manager, another company or
 *     anonymous callers.
 *   - The per-supplier read shows only rows of departments the viewer may
 *     read; the per-Deal read is for Accounts, the branch Manager and Super
 *     Admin only.
 *   - The proof download check follows the same rule and audits each view.
 *   - No read carries a selling price, margin or customer payment.
 *   - Tables: row level security, the restrictive session policy, no table
 *     privilege. Functions: security definer, empty search_path, execute for
 *     authenticated only; helpers for nobody.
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

const h = accHelpers(() => db);
const { one, owner, refused } = h;

const RECORD = 'select public.supplier_payment_made_record($1, $2::jsonb, $3) as r';
const FOR_TASK = 'select public.supplier_payments_made_for_task($1) as r';
const FOR_SUPPLIER = 'select public.supplier_payments_made_for_supplier($1) as r';
const FOR_DEAL = 'select public.supplier_payments_made_for_deal($1) as r';
const PROOF_BEGIN = 'select public.supplier_payment_made_proof_begin($1, $2, $3, $4, $5, $6) as r';
const PROOF_FINISH = 'select public.supplier_payment_made_proof_finish($1, $2) as r';
const DOWNLOAD = 'select public.supplier_payment_made_proof_authorize_download($1) as r';
const CUSTOMER_MONEY = /selling|margin|receipt|customer|markup|profit/i;

/** A hotel task held by PURCHASE with one payment made to a supplier, proved by a stored file. */
async function scenario() {
  const b = await h.book([HOTEL_ITEM]);
  await h.approve(b.versionId);
  const task = h.taskOf(b, 'hotel');
  const { supplierId } = await one<{ supplierId: string }>(PURCHASE, SQL.supplierCreate, [await h.entityId(), JSON.stringify({
    name: `Synthetic Lodge ${rid().slice(0, 8)}`, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null, contactPhone: null,
    contactEmail: 'lodge@example.test', paymentTerms: null })]);
  await h.purchaseCost(task, supplierId, '10000000');
  await resetActor(db);
  await owner('update public.workflow_settings set payments_tracking = true where id');
  const ev = await one<{ evidenceId: string; objectPath: string }>(PURCHASE, PROOF_BEGIN, [task, 'proof.pdf', 'application/pdf', 2048, sha(), rid()]);
  await owner(`insert into storage.objects (bucket_id, name, metadata) values ('supplier-money', $1, jsonb_build_object('size', 2048::bigint))`,
    [ev.objectPath]);
  await one(PURCHASE, PROOF_FINISH, [ev.evidenceId, true]);
  const saved = await one<{ id: string }>(PURCHASE, RECORD, [task, JSON.stringify({ supplierId, amountPaise: '2500000', paidOn: today(),
    paymentMode: 'upi', proofEvidenceId: ev.evidenceId }), rid()]);
  return { task, supplierId, evidenceId: ev.evidenceId, paymentId: saved.id };
}

describe('per task', () => {
  it('the department, the branch Manager, Accounts and Super Admin read it; no customer money in the answer', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      for (const actor of [PURCHASE, MANAGER, ACC, SUPER]) {
        const card = await one<{ paidPaise: string; payments: Array<{ id: string }> }>(actor, FOR_TASK, [s.task]);
        expect(card.paidPaise).toBe('2500000');
        expect(card.payments.map((p) => p.id)).toEqual([s.paymentId]);
        expect(JSON.stringify(card)).not.toMatch(CUSTOMER_MONEY);
      }
      expect((await one<{ canRecord: boolean }>(MANAGER, FOR_TASK, [s.task])).canRecord).toBe(false);
    });
  });

  it('Sales, another desk, another branch Manager, another company, anonymous and unknown tasks are refused', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await h.addFlightPeople();
      for (const actor of [OWNER, FLIGHT, VISA, MANAGER_AMD, OTHER_ENTITY]) await refused(actor, FOR_TASK, [s.task], 'not_authorized', '42501');
      await refused(PURCHASE, FOR_TASK, [crypto.randomUUID()], 'not_authorized', '42501');
      await expect(h.attempt(ANON, FOR_TASK, [s.task])).resolves.toMatchObject({ ok: false, code: '42501' });
      await expect(h.attempt({ userId: null, role: 'service_role' }, FOR_TASK, [s.task])).resolves.toMatchObject({ ok: false, code: '42501' });
    });
  });
});

describe('per supplier and per Deal', () => {
  it('per supplier: Purchase sees its rows; Flight sees none of them; Sales-only is refused', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      const rows = await one<Array<Record<string, unknown>>>(PURCHASE, FOR_SUPPLIER, [s.supplierId]);
      expect(rows).toHaveLength(1);
      expect(Object.keys(rows[0]!).sort()).toEqual(['amountPaise', 'dealId', 'dealReference', 'department', 'id', 'paidOn', 'paymentMode', 'taskId']);
      expect(rows[0]).toMatchObject({ id: s.paymentId, taskId: s.task, dealId: DEAL, dealReference: 'SYN-DEL-001', department: 'purchase',
        amountPaise: '2500000', paymentMode: 'upi' });
      for (const actor of [ACC, MANAGER, SUPER]) expect(await one<unknown[]>(actor, FOR_SUPPLIER, [s.supplierId])).toHaveLength(1);
      await h.addFlightPeople();
      expect(await one<unknown[]>(FLIGHT, FOR_SUPPLIER, [s.supplierId])).toEqual([]);
      expect(await one<unknown[]>(MANAGER_AMD, FOR_SUPPLIER, [s.supplierId])).toEqual([]);
      await refused(OWNER, FOR_SUPPLIER, [s.supplierId], 'not_authorized', '42501');
      await refused(OTHER_ENTITY, FOR_SUPPLIER, [s.supplierId], 'not_authorized', '42501');
      await refused(PURCHASE, FOR_SUPPLIER, [crypto.randomUUID()], 'not_authorized', '42501');
    });
  });

  it('per Deal: Accounts, the branch Manager and Super Admin only', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      for (const actor of [ACC, MANAGER, SUPER]) {
        const deal = await one<{ paidPaise: string; payments: Array<{ id: string; department: string }> }>(actor, FOR_DEAL, [DEAL]);
        expect(deal.paidPaise).toBe('2500000');
        expect(deal.payments).toMatchObject([{ id: s.paymentId, department: 'purchase' }]);
        expect(JSON.stringify(deal)).not.toMatch(CUSTOMER_MONEY);
      }
      for (const actor of [PURCHASE, OWNER, MANAGER_AMD, OTHER_ENTITY]) await refused(actor, FOR_DEAL, [DEAL], 'not_authorized', '42501');
    });
  });
});

describe('proof download', () => {
  it('readers get the path of a stored file and each view is audited; others get not_authorized', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      for (const actor of [PURCHASE, MANAGER, ACC, SUPER]) {
        const file = await one<{ objectPath: string; fileName: string; mime: string }>(actor, DOWNLOAD, [s.evidenceId]);
        expect(file).toEqual({ objectPath: expect.stringMatching(new RegExp(`/${s.task}/payment-made/${s.evidenceId}$`)), fileName: 'proof.pdf',
          mime: 'application/pdf' });
      }
      const audits = await h.audits('supplier.payment_made_proof_viewed');
      expect(audits).toHaveLength(4);
      expect(audits[0]).toMatchObject({ target_type: 'fulfilment_task', target_id: s.task });
      await h.addFlightPeople();
      for (const actor of [OWNER, FLIGHT, MANAGER_AMD, OTHER_ENTITY]) await refused(actor, DOWNLOAD, [s.evidenceId], 'not_authorized', '42501');
      await refused(PURCHASE, DOWNLOAD, [crypto.randomUUID()], 'not_found', 'P0002');
      const pending = await one<{ evidenceId: string }>(PURCHASE, PROOF_BEGIN, [s.task, 'late.pdf', 'application/pdf', 2048, sha(), rid()]);
      await refused(PURCHASE, DOWNLOAD, [pending.evidenceId], 'not_found', 'P0002');
    });
  });
});

describe('privileges', () => {
  it('tables: row level security, a restrictive policy, no privilege for anyone; direct reads refused', async () => {
    await asOwner(db, async () => {
      const tables = ['supplier_payment_made_evidence', 'supplier_payments_made'];
      const rows = await owner<{ t: string; rls: boolean; anon: boolean; auth: boolean; svc: boolean; restrictive: number; permissive: number }>(
        `select c.relname as t, c.relrowsecurity as rls,
           has_table_privilege('anon', c.oid, 'select,insert,update,delete') as anon,
           has_table_privilege('authenticated', c.oid, 'select,insert,update,delete') as auth,
           has_table_privilege('service_role', c.oid, 'select,insert,update,delete') as svc,
           (select count(*)::int from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname and p.permissive = 'RESTRICTIVE') as restrictive,
           (select count(*)::int from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname and p.permissive = 'PERMISSIVE') as permissive
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = any($1::text[]) order by 1`, [tables]);
      expect([...rows].sort((a, b) => (a.t < b.t ? -1 : 1))).toEqual(tables.map((t) => ({ t, rls: true, anon: false, auth: false, svc: false,
        restrictive: 1, permissive: 0 })));
      for (const t of tables) await refused(PURCHASE, `select count(*) as r from public.${t}`, [], 'permission denied for table ' + t, '42501');
    });
  });

  it('functions: security definer, empty search_path, execute for authenticated only; helpers for nobody', async () => {
    const fns = await db.query<{ name: string; secdef: boolean; config: string[] | null; anon: boolean; auth: boolean; svc: boolean }>(
      `select n.nspname || '.' || p.proname as name, p.prosecdef as secdef, p.proconfig as config,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where (n.nspname = 'public' and (p.proname like 'supplier_payment_made_%' or p.proname like 'supplier_payments_made_%'))
          or (n.nspname = 'authz' and (p.proname like 'spm\\_%' or p.proname = 'dc_money_out_refuse'))
       order by 1`);
    const publicFns = fns.filter((f) => f.name.startsWith('public.'));
    const helpers = fns.filter((f) => f.name.startsWith('authz.'));
    expect(publicFns.map((f) => f.name).sort()).toEqual([
      'public.supplier_payment_made_proof_authorize_download', 'public.supplier_payment_made_proof_begin', 'public.supplier_payment_made_proof_finish',
      'public.supplier_payment_made_record', 'public.supplier_payment_made_void', 'public.supplier_payments_made_for_deal',
      'public.supplier_payments_made_for_supplier', 'public.supplier_payments_made_for_task']);
    for (const f of publicFns) expect(f, f.name).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: true, svc: false });
    expect(helpers.map((f) => f.name).sort()).toEqual(['authz.dc_money_out_refuse', 'authz.spm_agreed_paise', 'authz.spm_can_read',
      'authz.spm_evidence_guard', 'authz.spm_holds_open_task', 'authz.spm_no_delete', 'authz.spm_payment_guard']);
    for (const f of helpers) expect(f, f.name).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: false, svc: false });
  });
});
