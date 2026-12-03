import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HOLD_CODES } from '@/modules/customer-documents/contracts';
import { type Actor, FIXTURE_USERS as U, type TestDb, asOwner, createTestDb, expectDbError, resetActor, setActor } from '../helpers/db';

/**
 * Billing (release 2), S0 lead setup: the two billing switches and their
 * setters, the Accounts settings read, the pilot list helper and the hold code
 * check (build contract implementation/billing-2026-11-19/build-contract.md
 * sections 1.1, 1.6, 2 D1/D2/D9 d, 3 and 5 step 1; migrations
 * 20261215000100..0130). Written from the contract.
 *
 * Every scenario runs inside ONE rolled-back owner transaction (asOwner) and
 * impersonates a request only for the statement under test. Synthetic data
 * only (supabase/fixtures, all @example.test).
 *
 *   SUPER    Admin Jodhpur (super_admin, no Accounts): a finance policy manager
 *   ACC      Accounts Jodhpur
 *   MANAGER  Manager Delhi
 *   SALES    Sales Delhi A
 *   OTHER    Sales of the synthetic second company
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const SUPER: Actor = { userId: U.adminJodhpur };
const ACC: Actor = { userId: U.accountsJodhpur };
const MANAGER: Actor = { userId: U.managerDelhi };
const SALES: Actor = { userId: U.salesDelhiA };
const OTHER: Actor = { userId: U.salesEntityB };
const ANON: Actor = { userId: null };
const REASON = 'Synthetic reason for the billing settings test';

const SQL = {
  prices: 'select public.admin_set_service_prices($1, $2, $3) as r',
  pilot: 'select public.admin_set_bill_pilot_branches($1, $2::uuid[], $3) as r',
  settings: 'select public.admin_accounts_settings($1) as r',
  docs: 'select public.admin_set_customer_documents_enabled($1, $2, $3) as r',
};

type PricesResult = { changed: boolean; servicePricesEnabled: boolean; rowVersion: number; updatedAt: string | null };
type PilotResult = { changed: boolean; billPilotBranchIds: string[]; rowVersion: number; updatedAt: string | null };
type Refusal = { code?: string; message?: string; hint?: string };
type Audit = { actor_user_id: string | null; target_type: string; target_id: string; reason: string | null; details: Record<string, unknown> };

const owner = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => db.query<T>(sql, params);

/** The statement's single `r` value, run as `actor`. */
async function run<T>(actor: Actor, sql: string, params: unknown[]): Promise<T> {
  await setActor(db, actor);
  try {
    return (await db.query<{ r: T }>(sql, params))[0]!.r;
  } finally {
    await resetActor(db);
  }
}

/** The refusal of a statement run as `actor` (inside a savepoint, so the transaction stays usable). */
async function refusal(actor: Actor, sql: string, params: unknown[]): Promise<Refusal> {
  await db.exec('savepoint bill_settings_refusal');
  let error: Refusal | undefined;
  try {
    await setActor(db, actor);
    await db.query(sql, params);
  } catch (e) {
    error = e as Refusal;
  }
  await db.exec('rollback to savepoint bill_settings_refusal');
  await resetActor(db);
  if (!error) throw new Error('expected a refusal, but the statement succeeded');
  return error;
}

/** A Postgres array literal of uuids ('NULL' for a null element). */
const arr = (ids: ReadonlyArray<string | null>) => `{${ids.map((id) => id ?? 'NULL').join(',')}}`;

const entityId = async () => (await owner<{ id: string }>(`select id from public.legal_entities where code = 'HOLIDAY_CHACHA'`))[0]!.id;
const branchId = async (code: string) =>
  (await owner<{ id: string }>(
    `select b.id from public.branches b join public.legal_entities e on e.id = b.legal_entity_id where e.code = $1 and b.code = $2`,
    [code === 'SB1' ? 'SYNTHETIC_B' : 'HOLIDAY_CHACHA', code],
  ))[0]!.id;

/** The company's settings row exists (an INSERT audits every column; tests that read audit rows start after it). */
async function settingsRow(entity: string): Promise<void> {
  await owner('insert into public.accounts_settings (legal_entity_id) values ($1) on conflict (legal_entity_id) do nothing', [entity]);
}
const lastAuditId = async () => Number((await owner<{ m: string | null }>('select max(id)::text as m from public.audit_events'))[0]!.m ?? 0);
const settingsAudits = (afterId: number) =>
  owner<Audit>(
    `select actor_user_id, target_type, target_id::text, reason, details from public.audit_events
     where id > $1 and action = 'settings.accounts_changed' order by id`,
    [afterId],
  );
const storedList = async (entity: string) =>
  (await owner<{ ids: string[] }>('select to_jsonb(s.bill_pilot_branch_ids) as ids from public.accounts_settings s where s.legal_entity_id = $1', [entity]))[0]!.ids;

describe('admin_set_service_prices (build contract 1.1)', () => {
  it('Off by default; policy managers only; a reason and a value are required; a refusal writes nothing', async () => {
    await asOwner(db, async () => {
      const entity = await entityId();
      expect(await run(SUPER, SQL.settings, [entity])).toMatchObject({ servicePricesEnabled: false, billPilotBranchIds: [] });
      const before = await lastAuditId();
      for (const actor of [ACC, MANAGER, SALES, OTHER]) {
        expect(await refusal(actor, SQL.prices, [entity, true, REASON])).toMatchObject({ code: '42501', message: 'not_authorized' });
      }
      expect((await refusal(ANON, SQL.prices, [entity, true, REASON])).code).toBe('42501');
      expect(await refusal(SUPER, SQL.prices, [entity, true, 'short'])).toMatchObject({ code: '22023', message: 'invalid_input', hint: 'reason' });
      expect(await refusal(SUPER, SQL.prices, [entity, null, REASON])).toMatchObject({ code: '22023', message: 'invalid_input', hint: 'enabled' });
      expect(await refusal(SUPER, SQL.prices, [null, true, REASON])).toMatchObject({ code: '42501', message: 'not_authorized' });
      expect(await settingsAudits(before)).toEqual([]);
    });
  });

  it('switches On and Off; one audit row per real change with the column name only; a repeat is not a change', async () => {
    await asOwner(db, async () => {
      const entity = await entityId();
      await settingsRow(entity);
      const before = await lastAuditId();
      const on = await run<PricesResult>(SUPER, SQL.prices, [entity, true, REASON]);
      expect(on).toMatchObject({ changed: true, servicePricesEnabled: true });
      expect(Object.keys(on).sort()).toEqual(['changed', 'rowVersion', 'servicePricesEnabled', 'updatedAt']);
      const again = await run<PricesResult>(SUPER, SQL.prices, [entity, true, REASON]);
      expect(again).toMatchObject({ changed: false, servicePricesEnabled: true, rowVersion: on.rowVersion });
      const audits = await settingsAudits(before);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actor_user_id: U.adminJodhpur, target_type: 'accounts_settings', target_id: entity, reason: REASON });
      expect(audits[0]!.details).toEqual({
        operation: 'update', columns: ['service_prices_enabled'], command: 'admin_set_service_prices', rowVersion: on.rowVersion,
      });
      const off = await run<PricesResult>(SUPER, SQL.prices, [entity, false, REASON]);
      expect(off).toMatchObject({ changed: true, servicePricesEnabled: false, rowVersion: on.rowVersion + 1 });
      expect(await owner('select service_prices_enabled from public.accounts_settings where legal_entity_id = $1', [entity]))
        .toEqual([{ service_prices_enabled: false }]);
      expect(await settingsAudits(before)).toHaveLength(2);
    });
  });
});

describe('admin_set_bill_pilot_branches (build contract 1.1, D1, D9 d)', () => {
  it('policy managers only; a reason is required; the list must name distinct branches of this company, at most 50', async () => {
    await asOwner(db, async () => {
      const entity = await entityId();
      const jdh = await branchId('JDH');
      const sb1 = await branchId('SB1');
      for (const actor of [ACC, MANAGER, SALES, OTHER]) {
        expect(await refusal(actor, SQL.pilot, [entity, arr([jdh]), REASON])).toMatchObject({ code: '42501', message: 'not_authorized' });
      }
      expect((await refusal(ANON, SQL.pilot, [entity, arr([jdh]), REASON])).code).toBe('42501');
      expect(await refusal(SUPER, SQL.pilot, [entity, arr([jdh]), 'short'])).toMatchObject({ code: '22023', message: 'invalid_input', hint: 'reason' });
      const many = Array.from({ length: 51 }, () => crypto.randomUUID());
      for (const bad of [null, arr([jdh, null]), arr([jdh, jdh]), arr([sb1]), arr([jdh, crypto.randomUUID()]), arr(many)]) {
        expect(await refusal(SUPER, SQL.pilot, [entity, bad, REASON]), String(bad)).toMatchObject({
          code: '22023', message: 'invalid_input', hint: 'branchIds',
        });
      }
      expect(await run(SUPER, SQL.settings, [entity])).toMatchObject({ billPilotBranchIds: [] });
    });
  });

  it('stores the list sorted; audits the column name only (never the branch ids); a repeat is not a change', async () => {
    await asOwner(db, async () => {
      const entity = await entityId();
      const [jdh, del, amd] = [await branchId('JDH'), await branchId('DEL'), await branchId('AMD')];
      const sorted = [jdh, amd].sort();
      await settingsRow(entity);
      const before = await lastAuditId();
      const set = await run<PilotResult>(SUPER, SQL.pilot, [entity, arr([sorted[1]!, sorted[0]!]), REASON]);
      expect(set).toMatchObject({ changed: true, billPilotBranchIds: sorted });
      expect(Object.keys(set).sort()).toEqual(['billPilotBranchIds', 'changed', 'rowVersion', 'updatedAt']);
      expect(await storedList(entity)).toEqual(sorted);
      const again = await run<PilotResult>(SUPER, SQL.pilot, [entity, arr(sorted), REASON]);
      expect(again).toMatchObject({ changed: false, billPilotBranchIds: sorted, rowVersion: set.rowVersion });
      const audits = await settingsAudits(before);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actor_user_id: U.adminJodhpur, target_type: 'accounts_settings', target_id: entity, reason: REASON });
      expect(audits[0]!.details).toEqual({
        operation: 'update', columns: ['bill_pilot_branch_ids'], command: 'admin_set_bill_pilot_branches', rowVersion: set.rowVersion,
      });
      for (const id of [jdh, amd]) expect(JSON.stringify(audits[0])).not.toContain(id);
      // The helper reads the column directly; empty for a company without a settings row.
      expect((await owner<{ r: string[] }>('select to_jsonb(authz.bill_pilot_branch_ids($1)) as r', [entity]))[0]!.r).toEqual(sorted);
      expect((await owner<{ r: string[] }>('select to_jsonb(authz.bill_pilot_branch_ids($1)) as r', [crypto.randomUUID()]))[0]!.r).toEqual([]);
      // A different list replaces it.
      const moved = await run<PilotResult>(SUPER, SQL.pilot, [entity, arr([del]), REASON]);
      expect(moved).toMatchObject({ changed: true, billPilotBranchIds: [del], rowVersion: set.rowVersion + 1 });
    });
  });

  it('the list cannot be emptied while customer documents are On; it can while they are Off', async () => {
    await asOwner(db, async () => {
      const entity = await entityId();
      const jdh = await branchId('JDH');
      const del = await branchId('DEL');
      await run<PilotResult>(SUPER, SQL.pilot, [entity, arr([jdh]), REASON]);
      await run(SUPER, SQL.docs, [entity, true, REASON]);
      expect(await refusal(SUPER, SQL.pilot, [entity, '{}', REASON])).toMatchObject({ code: '55000', message: 'wrong_state', hint: 'branchIds' });
      expect(await storedList(entity)).toEqual([jdh]);
      // Another non-empty list is still allowed.
      expect(await run<PilotResult>(SUPER, SQL.pilot, [entity, arr([del]), REASON])).toMatchObject({ changed: true, billPilotBranchIds: [del] });
      await run(SUPER, SQL.docs, [entity, false, REASON]);
      expect(await run<PilotResult>(SUPER, SQL.pilot, [entity, '{}', REASON])).toMatchObject({ changed: true, billPilotBranchIds: [] });
      // Already empty with documents On: no change, no refusal.
      await run(SUPER, SQL.docs, [entity, true, REASON]);
      expect(await run<PilotResult>(SUPER, SQL.pilot, [entity, '{}', REASON])).toMatchObject({ changed: false, billPilotBranchIds: [] });
    });
  });
});

describe('admin_accounts_settings (re-created from 20261205000200:98)', () => {
  it('keeps every earlier key and adds the two billing switches and the company branches; null for everyone but policy managers', async () => {
    await asOwner(db, async () => {
      const entity = await entityId();
      const jdh = await branchId('JDH');
      const sb1 = await branchId('SB1');
      await run(SUPER, SQL.prices, [entity, true, REASON]);
      await run(SUPER, SQL.pilot, [entity, arr([jdh]), REASON]);
      const s = await run<Record<string, unknown> & { branches: Array<Record<string, unknown>> }>(SUPER, SQL.settings, [entity]);
      expect(Object.keys(s).sort()).toEqual([
        'autoBillReleaseEnabled', 'autoBillsEnabled', 'billPilotBranchIds', 'branches', 'candidates', 'customerDocumentsEnabled', 'entityId',
        'exceptionOwnerActive', 'exceptionOwnerName', 'exceptionOwnerUserId', 'refundsEnabled', 'rowVersion', 'servicePricesEnabled',
        'tallyCompanyName', 'tallyExportEnabled', 'tallyXmlEnabled', 'updatedAt', 'writeOffEnabled', 'writeOffLimitPaise',
      ]);
      expect(s).toMatchObject({ entityId: entity, servicePricesEnabled: true, billPilotBranchIds: [jdh], autoBillsEnabled: false,
        writeOffLimitPaise: '500000' });
      expect(s.branches.map((b) => b.code)).toEqual(expect.arrayContaining(['AMD', 'DEL', 'JDH']));
      expect(s.branches.find((b) => b.branchId === jdh)).toEqual({ branchId: jdh, code: 'JDH', name: expect.any(String) });
      expect(s.branches.map((b) => b.branchId)).not.toContain(sb1);
      for (const b of s.branches) expect(Object.keys(b).sort()).toEqual(['branchId', 'code', 'name']);
      for (const actor of [ACC, MANAGER, SALES, OTHER]) expect(await run(actor, SQL.settings, [entity])).toBeNull();
    });
  });
});

describe('column check, helpers and grants (20261215000100..0120)', () => {
  it('the column refuses a null element, a duplicate and more than 50 ids, whoever writes; any distinct ids pass', async () => {
    await asOwner(db, async () => {
      const entity = await entityId();
      const jdh = await branchId('JDH');
      await settingsRow(entity);
      const write = (list: string) =>
        owner('update public.accounts_settings s set bill_pilot_branch_ids = $2::uuid[], row_version = s.row_version + 1 where s.legal_entity_id = $1',
          [entity, list]);
      for (const bad of [arr([jdh, null]), arr([jdh, jdh]), arr(Array.from({ length: 51 }, () => crypto.randomUUID()))]) {
        await expectDbError(db, () => write(bad), { code: '23514' });
      }
      // The column does not check that an id is a branch (the setter does); agent A's suite relies on that.
      await write(arr([crypto.randomUUID(), jdh]));
      expect(await storedList(entity)).toHaveLength(2);
      expect(await owner<{ d: boolean }>('select service_prices_enabled as d from public.accounts_settings where legal_entity_id = $1', [entity]))
        .toEqual([{ d: false }]);
    });
  });

  it('the setters and the read: authenticated only; the helpers: no API role; all security definer with an empty search_path', async () => {
    await asOwner(db, async () => {
      const can = async (role: string, fn: string) =>
        (await owner<{ ok: boolean }>(`select has_function_privilege($1, $2, 'execute') as ok`, [role, fn]))[0]!.ok;
      const api = ['public.admin_set_service_prices(uuid,boolean,text)', 'public.admin_set_bill_pilot_branches(uuid,uuid[],text)',
        'public.admin_accounts_settings(uuid)'];
      const helpers = ['authz.bill_pilot_branch_ids(uuid)', 'authz.bill_branch_ids_ok(uuid[])', 'authz.accounts_settings_audit()'];
      for (const fn of api) {
        expect(await can('authenticated', fn), fn).toBe(true);
        for (const role of ['anon', 'service_role']) expect(await can(role, fn), `${role} ${fn}`).toBe(false);
      }
      for (const fn of helpers) {
        for (const role of ['anon', 'authenticated', 'service_role']) expect(await can(role, fn), `${role} ${fn}`).toBe(false);
      }
      for (const fn of [...api, ...helpers]) {
        const [row] = await owner<{ secdef: boolean; config: string[] | null }>(
          'select p.prosecdef as secdef, p.proconfig as config from pg_proc p where p.oid = $1::regprocedure', [fn]);
        expect({ fn, secdef: row!.secdef, config: row!.config }).toEqual({ fn, secdef: true, config: ['search_path=""'] });
      }
    });
  });
});

describe('hold codes (20261215000130, build contract 1.6)', () => {
  it('the database check lists the 15 codes of HOLD_CODES, in the same order', async () => {
    await asOwner(db, async () => {
      const [row] = await owner<{ def: string }>(
        `select pg_get_constraintdef(c.oid) as def from pg_constraint c
         where c.conname = 'customer_documents_hold_reasons_check' and c.conrelid = 'public.customer_documents'::regclass`);
      const codes = [...row!.def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]);
      expect(HOLD_CODES).toHaveLength(15);
      expect(codes).toEqual([...HOLD_CODES]);
    });
  });
});
