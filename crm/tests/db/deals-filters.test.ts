import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ViewerAccess } from '@/modules/access/policy';
import { dealWorkFiltersFor } from '@/modules/deals/list-model';
import { loadWorkflowSettings } from '@/modules/fulfilment/server/workflow-settings';
import { loadMyWorkList } from '@/modules/fulfilment/server/work-list';
import { type Actor, FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC } from './finance-support';
import {
  ACCOUNTS, ANON, COUNTS_SQL, DEAL, DEAL2, DEAL_AMD, MANAGER, MANAGER_AMD, OWNER, PURCHASE, REASON, SALES_AMD, SALES_B, SETTING_SQL,
  SETTINGS_GET_SQL, SUPER, TRANSFER, b1Helpers,
} from './b1-support';
import { DESK } from './b11-support';
import { staffAs } from './b12-ts-support';

/**
 * Deals work filters (migration 20261211000100_deals_work_filters_switch):
 * the switch column (off by default, audited, Super Admin only through the
 * command, listed on Settings › Features) and the read behind the four work
 * chips, my_work_list(kind, after, limit, p_oldest_first). For each kind the
 * list (longest waiting first) has exactly the Home number's rows for a Sales
 * owner and a branch Manager; Purchase, Flight, Visa, Accounts and Super Admin
 * get no rows; a Manager of another branch sees none of this branch's deals;
 * removed Deals never appear; the three-argument read is unchanged. Synthetic
 * fixtures; every case rolled back.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = b1Helpers(() => db);
const d = () => db;
const { one, refused, owner, setSwitch, openDraft } = h;

const OLDEST_SQL = 'select public.my_work_list($1, $2::jsonb, $3, true) as r';
const NEWEST_SQL = 'select public.my_work_list($1, $2::jsonb, $3) as r';
type Row = { dealId: string; reference: string; since: string; versionNo?: number };
type Page = { applies: boolean; available?: boolean; reason?: string; rows?: Row[]; hasMore?: boolean; next?: { since: string; dealId: string } | null };
type Counts = Record<string, number | null>;
const KIND_COUNT: Record<string, string> = { needs_booking: 'intakeNeeded', drafts: 'draftsToContinue', missing_details: 'missingDetails', returned: 'returnedToMe' };

const counts = (actor: Actor) => one<Counts>(actor, COUNTS_SQL);
const oldest = (actor: Actor, kind: string, after: unknown = null, limit: number | null = 50) =>
  one<Page>(actor, OLDEST_SQL, [kind, after === null ? null : JSON.stringify(after), limit]);

/** Every row of a kind, longest waiting first, following the cursor. */
async function all(actor: Actor, kind: string, limit = 50): Promise<Row[]> {
  const out: Row[] = [];
  let after: unknown = null;
  for (let i = 0; i < 100; i += 1) {
    const p = await oldest(actor, kind, after, limit);
    out.push(...(p.rows ?? []));
    if (!p.hasMore) return out;
    after = p.next;
  }
  throw new Error('pagination did not end');
}

async function expectListsEqualCounts(actor: Actor, label: string) {
  const c = await counts(actor);
  for (const [kind, key] of Object.entries(KIND_COUNT)) {
    const p = await oldest(actor, kind);
    if (kind === 'needs_booking' && p.available === false) {
      expect({ label, kind, n: c[key] }).toEqual({ label, kind, n: 0 });
      continue;
    }
    expect({ label, kind, n: (await all(actor, kind)).length }).toEqual({ label, kind, n: c[key] });
  }
}

/** Three Delhi drafts (OWNER on DEAL, SALES_B on DEAL2, OWNER on a new Delhi Deal) and one Ahmedabad draft, distinct save times. */
async function drafts(): Promise<{ extra: string }> {
  await setSwitch('service_items_enabled', true);
  const extra = 'd0000000-0000-4000-8000-0000000000f1';
  await owner(
    `insert into public.deals (id, legal_entity_id, branch_id, reference, title, owner_user_id)
     select $1::uuid, b.legal_entity_id, b.id, 'SYN-DEL-0F1', 'Synthetic extra Delhi deal', $2::uuid
     from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
     where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL'`, [extra, U.salesDelhiA]);
  await openDraft(OWNER, DEAL);
  await openDraft(SALES_B, DEAL2);
  await openDraft(OWNER, extra);
  await openDraft(SALES_AMD, DEAL_AMD);
  // DEAL waits longest, then DEAL2, then the extra Deal (one transaction gives every draft the same now()).
  await owner(`update public.booking_versions v set updated_at = now() - (interval '1 hour' * x.n)
               from (select id, case deal_id when $1::uuid then 3 when $2::uuid then 2 else 1 end as n
                     from public.booking_versions where status = 'draft') x
               where v.id = x.id`, [DEAL, DEAL2]);
  return { extra };
}

const viewer = (roleCode: string) =>
  ({ memberships: [{ legalEntityId: 'e0000000-0000-4000-8000-000000000001', branchId: null, roleCode }] }) as unknown as Pick<ViewerAccess, 'memberships'>;

describe('switch deals_work_filters', () => {
  it('off by default; the command switches it with a reason, audited; only a Super Admin may', async () => {
    await asOwner(db, async () => {
      const [col] = await owner<{ type: string; nullable: string; def: string }>(
        `select data_type as type, is_nullable as nullable, column_default as def from information_schema.columns
         where table_schema = 'public' and table_name = 'workflow_settings' and column_name = 'deals_work_filters'`);
      expect(col).toEqual({ type: 'boolean', nullable: 'NO', def: 'false' });
      expect(await one(OWNER, SETTINGS_GET_SQL)).toMatchObject({ dealsWorkFilters: false });
      await refused(OWNER, SETTING_SQL, ['deals_work_filters', true, REASON], '42501');
      await refused(MANAGER, SETTING_SQL, ['deals_work_filters', true, REASON], '42501');
      const on = await one<{ key: string; changed: boolean; before: boolean; after: boolean }>(SUPER, SETTING_SQL, ['deals_work_filters', true, REASON]);
      expect(on).toMatchObject({ key: 'deals_work_filters', changed: true, before: false, after: true });
      expect(await one(OWNER, SETTINGS_GET_SQL)).toMatchObject({ dealsWorkFilters: true });
      const audit = await owner<{ actor_user_id: string; reason: string; details: { via: string; command: string; changes: Record<string, unknown> } }>(
        `select actor_user_id, reason, details from public.audit_events where action = 'settings.workflow_changed' order by occurred_at desc, id desc limit 1`);
      expect(audit[0]).toMatchObject({
        actor_user_id: SUPER.userId,
        reason: REASON,
        details: { via: 'command', command: 'admin_set_workflow_setting', changes: { deals_work_filters: { from: false, to: true } } },
      });
      // Direct SQL is audited too (trigger column list).
      await owner('update public.workflow_settings set deals_work_filters = false where id');
      const direct = await owner<{ details: { via: string; changes: Record<string, unknown> } }>(
        `select details from public.audit_events where action = 'settings.workflow_changed' order by occurred_at desc, id desc limit 1`);
      expect(direct[0]!.details).toMatchObject({ via: 'direct_sql', changes: { deals_work_filters: { from: true, to: false } } });
    });
  });

  it('Settings › Features lists it last with its state and last change', async () => {
    await asOwner(db, async () => {
      await one(SUPER, SETTING_SQL, ['deals_work_filters', true, REASON]);
      const s = await one<{ workflow: { switches: Array<{ key: string; state: string; lastChange: { to: boolean | null; reason: string | null } | null }> } }>(
        SUPER, 'select public.settings_switch_states() as r');
      const keys = s.workflow.switches.map((x) => x.key);
      // Sixth in the list; phone search (20261211000200) follows it.
      expect(keys.indexOf('deals_work_filters')).toBe(5);
      expect(s.workflow.switches.find((x) => x.key === 'deals_work_filters')).toMatchObject({ state: 'on', lastChange: { to: true, reason: REASON } });
    });
  });

  it('switch off gives today’s chips; on gives the work chips to Sales and Managers only (TS wrappers on the real read)', async () => {
    await asOwner(db, async () => {
      const chipsFor = async (actor: Actor, roleCode: string) => {
        const settings = await loadWorkflowSettings(staffAs(d, actor) as never);
        return dealWorkFiltersFor({ switchOn: settings.dealsWorkFilters === true, intakePromptOn: settings.intakePromptEnabled, viewer: viewer(roleCode) });
      };
      expect(await chipsFor(OWNER, 'sales')).toEqual([]);
      expect(await chipsFor(MANAGER, 'manager')).toEqual([]);
      await one(SUPER, SETTING_SQL, ['deals_work_filters', true, REASON]);
      expect(await chipsFor(OWNER, 'sales')).toEqual(['drafts', 'missing_details', 'returned']);
      await setSwitch('intake_prompt_enabled', true);
      expect(await chipsFor(MANAGER, 'manager')).toEqual(['needs_booking', 'drafts', 'missing_details', 'returned']);
      for (const [actor, role] of [[PURCHASE, 'purchase'], [DESK, 'visa'], [ACCOUNTS, 'accounts'], [SUPER, 'super_admin']] as const) {
        expect(await chipsFor(actor, role)).toEqual([]);
      }
    });
  });
});

describe('my_work_list(kind, after, limit, p_oldest_first)', () => {
  it('each list length equals its Home number for a Sales owner and a branch Manager; another branch’s Manager sees none of them', async () => {
    await asOwner(db, async () => {
      await drafts();
      for (const [actor, label] of [[OWNER, 'sales owner'], [SALES_B, 'sales b'], [MANAGER, 'branch manager'], [MANAGER_AMD, 'other-branch manager'], [SALES_AMD, 'sales amd']] as const) {
        await expectListsEqualCounts(actor, label);
      }
      expect((await all(MANAGER, 'drafts')).map((r) => r.reference)).toEqual(['SYN-DEL-001', 'SYN-DEL-002', 'SYN-DEL-0F1']);
      expect((await all(OWNER, 'drafts')).map((r) => r.reference)).toEqual(['SYN-DEL-001', 'SYN-DEL-0F1']);
      const amd = await all(MANAGER_AMD, 'drafts');
      expect(amd.map((r) => r.dealId).some((id) => id === DEAL || id === DEAL2)).toBe(false);
    });
  });

  it('longest waiting first, keyset pages neither repeat nor skip; the three-argument read keeps newest first', async () => {
    await asOwner(db, async () => {
      await drafts();
      const first = await oldest(MANAGER, 'drafts', null, 2);
      expect(first.rows!.map((r) => r.reference)).toEqual(['SYN-DEL-001', 'SYN-DEL-002']);
      expect(first.hasMore).toBe(true);
      const second = await oldest(MANAGER, 'drafts', first.next, 2);
      expect(second.rows!.map((r) => r.reference)).toEqual(['SYN-DEL-0F1']);
      expect(second).toMatchObject({ hasMore: false, next: null });
      const since = [...first.rows!, ...second.rows!].map((r) => r.since);
      expect([...since].sort()).toEqual(since);
      // A newer draft between pages sorts after the cursor in this order: it shows on a later page, never twice.
      const newer = 'd0000000-0000-4000-8000-0000000000f2';
      await owner(
        `insert into public.deals (id, legal_entity_id, branch_id, reference, title, owner_user_id)
         select $1::uuid, b.legal_entity_id, b.id, 'SYN-DEL-0F2', 'Synthetic newer deal', $2::uuid
         from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
         where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL'`, [newer, U.salesDelhiB]);
      await openDraft(SALES_B, newer);
      await owner(`update public.booking_versions set updated_at = now() + interval '1 minute' where deal_id = $1`, [newer]);
      const again = await oldest(MANAGER, 'drafts', first.next, 2);
      expect(again.rows!.map((r) => r.reference)).toEqual(['SYN-DEL-0F1', 'SYN-DEL-0F2']);
      // The B1-3 read is unchanged (since desc), and equals the new read with p_oldest_first = false.
      const newest = await one<Page>(MANAGER, NEWEST_SQL, ['drafts', null, 50]);
      expect(newest.rows!.map((r) => r.reference)).toEqual(['SYN-DEL-0F2', 'SYN-DEL-0F1', 'SYN-DEL-002', 'SYN-DEL-001']);
      expect(await one<Page>(MANAGER, 'select public.my_work_list($1, $2::jsonb, $3, false) as r', ['drafts', null, 50])).toEqual(newest);
      expect(await one<Page>(MANAGER, 'select public.my_work_list($1, $2::jsonb, $3, null) as r', ['drafts', null, 50])).toEqual(newest);
    });
  });

  it('returned and missing details follow the booking; needs booking follows the intake prompt', async () => {
    await asOwner(db, async () => {
      await setSwitch('service_items_enabled', true);
      const opened = await openDraft(OWNER, DEAL);
      let rv = (await h.addItem(OWNER, opened.versionId, opened.rowVersion, 'transfer', TRANSFER)).rowVersion;
      rv = (await h.saveTravellers(OWNER, DEAL, rv)).rowVersion;
      rv = (await h.saveSelling(OWNER, opened.versionId, rv)).rowVersion;
      expect((await all(OWNER, 'missing_details')).map((r) => r.dealId)).toEqual([DEAL]);
      rv = await h.completeB11(OWNER, DEAL, opened.versionId, rv);
      await h.storeEvidence(OWNER, opened.versionId);
      expect(await all(OWNER, 'missing_details')).toEqual([]);
      const { contentHash } = await h.readiness(OWNER, opened.versionId);
      await h.confirm(OWNER, opened.versionId, contentHash);
      await one(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [opened.versionId, 'Synthetic return reason for test', crypto.randomUUID()]);
      expect((await all(OWNER, 'returned')).map((r) => r.dealId)).toEqual([DEAL]);
      expect((await all(MANAGER, 'returned')).map((r) => r.dealId)).toEqual([DEAL]);
      expect(await all(SALES_B, 'returned')).toEqual([]);
      expect(await all(MANAGER_AMD, 'returned')).toEqual([]);
      // No return reason, money or staff identity in any row.
      expect(JSON.stringify(await all(OWNER, 'returned'))).not.toMatch(/Synthetic return reason|9876543|Synthetic Sales/);

      const real = await h.insertRealDeal('UC_AD0SLH', 0);
      expect(await oldest(OWNER, 'needs_booking')).toEqual({ applies: true, available: false, reason: 'switched_off' });
      await setSwitch('intake_prompt_enabled', true);
      expect((await all(OWNER, 'needs_booking')).map((r) => r.dealId)).toEqual([real]);
      expect((await all(MANAGER, 'needs_booking')).map((r) => r.dealId)).toEqual([real]);
      expect(await all(MANAGER_AMD, 'needs_booking')).toEqual([]);
      for (const [actor, label] of [[OWNER, 'owner'], [MANAGER, 'manager'], [MANAGER_AMD, 'other-branch manager']] as const) {
        await expectListsEqualCounts(actor, label);
      }
      expect(rv).toBeGreaterThan(1);
    });
  });

  it('Purchase, Flight, Visa, Accounts and Super Admin get applies:false and no rows; anonymous and aal1 are refused', async () => {
    await asOwner(db, async () => {
      await drafts();
      await h.addFlight(U.movedStaff);
      for (const actor of [PURCHASE, { userId: U.movedStaff }, DESK, ACCOUNTS, SUPER]) {
        for (const kind of Object.keys(KIND_COUNT)) expect(await oldest(actor, kind)).toEqual({ applies: false });
      }
      await refused(ANON, OLDEST_SQL, ['drafts', null, null], '42501');
      await refused({ userId: U.salesDelhiA, aal: 'aal1' }, OLDEST_SQL, ['drafts', null, null], '42501', 'not_authorized');
    });
  });

  it('a sales assignee who is not the owner sees the draft; another assignment kind or an ended one does not; lists equal counts', async () => {
    // 20261211000150: the Home counts call can_edit_booking_draft once per group of drafts sharing
    // owner / assignment facts, and the list pre-filters on them; both must still match row by row.
    await asOwner(db, async () => {
      const { extra } = await drafts();
      await h.addSalesAssignee(DEAL, U.salesDelhiB);
      await owner(
        `insert into public.deal_assignments (deal_id, legal_entity_id, user_id, assignment_kind, assigned_by)
         select id, legal_entity_id, $2, 'accounts', $3 from public.deals where id = $1`, [extra, U.salesDelhiB, U.adminJodhpur]);
      expect((await all(SALES_B, 'drafts')).map((r) => r.reference)).toEqual(['SYN-DEL-001', 'SYN-DEL-002']);
      expect((await all(SALES_B, 'missing_details')).map((r) => r.reference)).toEqual(['SYN-DEL-001', 'SYN-DEL-002']);
      for (const [actor, label] of [[SALES_B, 'sales assignee'], [OWNER, 'owner with an assignee'], [MANAGER, 'branch manager']] as const) {
        await expectListsEqualCounts(actor, label);
      }
      await owner(`update public.deal_assignments set ended_at = now() where deal_id = $1 and user_id = $2 and assignment_kind = 'sales'`,
        [DEAL, U.salesDelhiB]);
      expect((await all(SALES_B, 'drafts')).map((r) => r.reference)).toEqual(['SYN-DEL-002']);
      await expectListsEqualCounts(SALES_B, 'sales assignee after the assignment ended');
    });
  });

  it('removed Deals never appear', async () => {
    await asOwner(db, async () => {
      await drafts();
      await owner('alter table public.deals drop constraint deals_removed_imported_only');
      await owner(`update public.deals set removed_at = now(), removed_reason = 'stage_not_eligible' where id = $1`, [DEAL]);
      expect((await all(OWNER, 'drafts')).map((r) => r.reference)).toEqual(['SYN-DEL-0F1']);
      expect((await all(OWNER, 'missing_details')).map((r) => r.reference)).toEqual(['SYN-DEL-0F1']);
      expect((await all(MANAGER, 'drafts')).map((r) => r.dealId)).not.toContain(DEAL);
      await expectListsEqualCounts(OWNER, 'owner after removal');
      await expectListsEqualCounts(MANAGER, 'manager after removal');
    });
  });

  it('the loader pages longest waiting first through the real read', async () => {
    await asOwner(db, async () => {
      await drafts();
      const first = await loadMyWorkList(staffAs(d, MANAGER) as never, 'drafts', { limit: 1, oldestFirst: true });
      expect(first).toMatchObject({ state: 'ok', page: { applies: true, available: true, hasMore: true, rows: [{ reference: 'SYN-DEL-001' }] } });
      const next = first.state === 'ok' && first.page.applies && first.page.available ? first.page.next : null;
      expect(await loadMyWorkList(staffAs(d, MANAGER) as never, 'drafts', { limit: 1, after: next, oldestFirst: true }))
        .toMatchObject({ state: 'ok', page: { rows: [{ reference: 'SYN-DEL-002' }] } });
      expect(await loadMyWorkList(staffAs(d, PURCHASE) as never, 'drafts', { oldestFirst: true })).toEqual({ state: 'ok', page: { applies: false } });
    });
  });

  it('reads write nothing; definer, empty search path, authenticated only (both signatures)', async () => {
    await asOwner(db, async () => {
      await drafts();
      const audit = await h.count('select 1 from public.audit_events');
      for (const kind of Object.keys(KIND_COUNT)) await oldest(MANAGER, kind);
      expect(await h.count('select 1 from public.audit_events')).toBe(audit);
      const fns = await owner<{ fn: string; definer: boolean; config: string[]; auth: boolean; svc: boolean; anon: boolean; pub: boolean }>(
        `select p.oid::regprocedure::text as fn, p.prosecdef as definer, p.proconfig as config,
                has_function_privilege('authenticated', p.oid, 'execute') as auth,
                has_function_privilege('service_role', p.oid, 'execute') as svc,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as pub
         from pg_proc p where p.oid in ('public.my_work_list(text, jsonb, integer)'::regprocedure,
                                        'public.my_work_list(text, jsonb, integer, boolean)'::regprocedure)
         order by p.oid::regprocedure::text collate "C"`);
      expect(fns).toEqual([
        { fn: 'my_work_list(text,jsonb,integer)', definer: true, config: ['search_path=""'], auth: true, svc: false, anon: false, pub: false },
        { fn: 'my_work_list(text,jsonb,integer,boolean)', definer: true, config: ['search_path=""'], auth: true, svc: false, anon: false, pub: false },
      ]);
    });
  });
});
