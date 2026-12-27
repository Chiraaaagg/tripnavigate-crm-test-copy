import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb, migrationFiles } from '../helpers/db';
import { HOTEL_ITEM, accHelpers } from './acc-support';
import { ACCOUNTS, ANON, MANAGER, OWNER, PURCHASE, REASON, SETTING_SQL, SETTINGS_GET_SQL, SUPER, SVC, b1Helpers } from './b1-support';

/**
 * Declutter change-over switches, DC0 (DB-L): migrations
 * 20261214000100_dc_changeover_switches and 20261214000110_dc_notice_kinds.
 *
 *   - Three workflow switches, Off by default: package_single_approval,
 *     payments_tracking, receipt_one_person. Set only by a Super Admin through
 *     admin_set_workflow_setting with a reason; every change audited.
 *   - authz.dc_switch_on(key): false for an unknown key or a missing row.
 *   - public.dc_switches_get() and public.dc_switch_states(): the reads for the
 *     app; workflow_settings_get() and settings_switch_states() are unchanged.
 *   - The notice kind package_approved and its writer
 *     authz.notices_on_package_approved(version): nothing while the switch is
 *     Off; with it On, one notice per open hotel task to the Purchase queue,
 *     no amount, deduplicated.
 *   - The six DC0 database migration files: one transaction each, dropping
 *     nothing; no migration runs the purge command.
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

const h = b1Helpers(() => db);
const { one, owner, refused } = h;
const acc = accHelpers(() => db);

const KEYS = ['package_single_approval', 'payments_tracking', 'receipt_one_person'] as const;
const CAMEL: Record<(typeof KEYS)[number], string> = {
  package_single_approval: 'packageSingleApproval',
  payments_tracking: 'paymentsTracking',
  receipt_one_person: 'receiptOnePerson',
};
const GET_SQL = 'select public.dc_switches_get() as r';
const STATES_SQL = 'select public.dc_switch_states() as r';
type Setting = { key: string; changed: boolean; before: boolean; after: boolean; updatedAt: string };
type States = { readable: boolean; canSwitch: boolean; switches: Array<{ key: string; state: string; lastChange: unknown }> };

const switchOn = async (key: string) => (await owner<{ on: boolean }>('select authz.dc_switch_on($1) as on', [key]))[0]!.on;

// ===========================================================================
// Defaults and the helper
// ===========================================================================

describe('defaults: all three Off; the helper decides', () => {
  it('the three columns default to false; dc_switch_on answers false for each, for an unknown key and for null', async () => {
    await asOwner(db, async () => {
      const [row] = await owner<Record<string, boolean>>(
        'select package_single_approval, payments_tracking, receipt_one_person from public.workflow_settings where id');
      expect(row).toEqual({ package_single_approval: false, payments_tracking: false, receipt_one_person: false });
      for (const k of KEYS) expect(await switchOn(k), k).toBe(false);
      expect(await switchOn('package_single_approvals')).toBe(false);
      expect(await switchOn('staff_walkthrough')).toBe(false);
      expect((await owner<{ on: boolean }>('select authz.dc_switch_on(null) as on'))[0]!.on).toBe(false);
    });
  });

  it('dc_switch_on follows the stored row and answers false when the row is missing', async () => {
    await asOwner(db, async () => {
      await owner('update public.workflow_settings set payments_tracking = true where id');
      expect(await switchOn('payments_tracking')).toBe(true);
      expect(await switchOn('package_single_approval')).toBe(false);
      await owner('alter table public.workflow_settings disable trigger user');
      await owner('delete from public.workflow_settings');
      for (const k of KEYS) expect(await switchOn(k), k).toBe(false);
    });
  });
});

// ===========================================================================
// The setter
// ===========================================================================

describe('admin_set_workflow_setting: the three new keys', () => {
  it.each(KEYS)('%s: Super Admin switches it On and Off with a reason; one audit row per change; reads follow', async (key) => {
    await asOwner(db, async () => {
      const on = await one<Setting>(SUPER, SETTING_SQL, [key, true, REASON]);
      expect(on).toMatchObject({ key, changed: true, before: false, after: true });
      expect(typeof on.updatedAt).toBe('string');
      expect(await switchOn(key)).toBe(true);
      expect(await one<Record<string, boolean>>(OWNER, GET_SQL)).toEqual({
        packageSingleApproval: key === 'package_single_approval',
        paymentsTracking: key === 'payments_tracking',
        receiptOnePerson: key === 'receipt_one_person',
        // Issues batch 3 (20261218000100): the fourth key, Off here (tests/db/pa-switch.test.ts covers it).
        supplierPaymentApproval: false,
        // Issues batch 6 (20261221000100): Off here (tests/db/b6-switch.test.ts covers them).
        servicePrices: false,
        salesSendsVoucher: false,
      });
      const again = await one<Setting>(SUPER, SETTING_SQL, [key, true, REASON]);
      expect(again).toMatchObject({ changed: false, before: true, after: true });
      const audit = await owner<{ actor_user_id: string; reason: string; details: Record<string, unknown> }>(
        `select actor_user_id, reason, details from public.audit_events
         where action = 'settings.workflow_changed' and (details -> 'changes') ? $1 order by id`, [key]);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actor_user_id: U.adminJodhpur, reason: REASON, details: { changes: { [key]: { from: false, to: true } } } });
      const off = await one<Setting>(SUPER, SETTING_SQL, [key, false, REASON]);
      expect(off).toMatchObject({ key, changed: true, before: true, after: false });
      expect(await switchOn(key)).toBe(false);
      expect(await one<Record<string, boolean>>(OWNER, GET_SQL)).toMatchObject({ [CAMEL[key]]: false });
    });
  });

  it('only a Super Admin may switch; reason, key and value are checked; nothing changes on a refusal', async () => {
    await asOwner(db, async () => {
      const audits = () => h.count(`select 1 from public.audit_events where action = 'settings.workflow_changed'`);
      const before = await audits();
      for (const actor of [OWNER, MANAGER, ACCOUNTS, PURCHASE]) {
        await refused(actor, SETTING_SQL, ['package_single_approval', true, REASON], '42501', 'not_authorized');
      }
      await refused(ANON, SETTING_SQL, ['package_single_approval', true, REASON], '42501');
      await refused(SVC, SETTING_SQL, ['package_single_approval', true, REASON], '42501');
      // The shared settings reason rule (authz.settings_change_reason, 20261114000100:100) keeps its own message.
      await refused(SUPER, SETTING_SQL, ['payments_tracking', true, 'too short'], '22023', 'a reason of 10 to 500 characters is required');
      await refused(SUPER, SETTING_SQL, ['payments_tracking', null, REASON], '22023', 'invalid_input');
      await refused(SUPER, SETTING_SQL, ['payments_tracking_on', true, REASON], '22023', 'invalid_input');
      for (const k of KEYS) expect(await switchOn(k), k).toBe(false);
      expect(await audits()).toBe(before);
    });
  });

  it('the earlier keys still switch exactly as before', async () => {
    await asOwner(db, async () => {
      for (const key of ['service_items_enabled', 'phone_search', 'staff_walkthrough']) {
        expect(await one<Setting>(SUPER, SETTING_SQL, [key, true, REASON])).toMatchObject({ key, changed: true, before: false, after: true });
      }
      for (const k of KEYS) expect(await switchOn(k), k).toBe(false);
    });
  });
});

// ===========================================================================
// Reads
// ===========================================================================

describe('reads', () => {
  it('dc_switches_get: every signed-in staff member; anonymous and the service role are refused', async () => {
    await asOwner(db, async () => {
      for (const actor of [OWNER, MANAGER, ACCOUNTS, PURCHASE, SUPER]) {
        // Issues batch 3 (20261218000100) adds supplierPaymentApproval; issues batch 6 (20261221000100) the last two.
        expect(await one(actor, GET_SQL)).toEqual({ packageSingleApproval: false, paymentsTracking: false, receiptOnePerson: false, supplierPaymentApproval: false,
          servicePrices: false, salesSendsVoucher: false });
      }
      await refused(ANON, GET_SQL, [], '42501');
      await refused(SVC, GET_SQL, [], '42501');
    });
  });

  it('dc_switch_states: Super Admin may switch; the three keys in order, Off then On with the last change', async () => {
    await asOwner(db, async () => {
      const before = await one<States>(SUPER, STATES_SQL);
      expect(before).toMatchObject({ readable: true, canSwitch: true });
      // Issues batch 3 (20261218000100): supplier_payment_approval is the fourth row; issues batch 6 (20261221000100) adds two.
      expect(before.switches.map((s) => [s.key, s.state, s.lastChange])).toEqual(
        [...KEYS, 'supplier_payment_approval', 'service_prices', 'sales_sends_voucher'].map((k) => [k, 'off', null]));
      await one(SUPER, SETTING_SQL, ['receipt_one_person', true, REASON]);
      const after = await one<States>(SUPER, STATES_SQL);
      expect(after.switches.map((s) => [s.key, s.state])).toEqual([
        ['package_single_approval', 'off'], ['payments_tracking', 'off'], ['receipt_one_person', 'on'], ['supplier_payment_approval', 'off'],
        ['service_prices', 'off'], ['sales_sends_voucher', 'off']]);
      expect(after.switches[2]!.lastChange).not.toBeNull();
    });
  });

  it('dc_switch_states: Sales, Manager, Accounts, Purchase, anonymous and the service role are refused', async () => {
    await asOwner(db, async () => {
      for (const actor of [OWNER, MANAGER, ACCOUNTS, PURCHASE]) await refused(actor, STATES_SQL, [], '42501', 'not_authorized');
      await refused(ANON, STATES_SQL, [], '42501');
      await refused(SVC, STATES_SQL, [], '42501');
    });
  });

  it('workflow_settings_get and settings_switch_states are unchanged (no DC key)', async () => {
    await asOwner(db, async () => {
      const got = await one<Record<string, unknown>>(OWNER, SETTINGS_GET_SQL);
      for (const k of Object.values(CAMEL)) expect(got, k).not.toHaveProperty(k);
      const states = await one<{ workflow: States }>(SUPER, 'select public.settings_switch_states() as r');
      expect(states.workflow.switches.map((s) => s.key)).toEqual(['service_items_enabled', 'intake_prompt_enabled',
        'visa_passport_tasks_enabled', 'prefill_auto_fill', 'referral_drafts', 'deals_work_filters', 'phone_search', 'staff_walkthrough']);
    });
  });
});

// ===========================================================================
// Audit trigger, privileges
// ===========================================================================

describe('audit trigger and privileges', () => {
  it('the settings audit trigger lists every earlier column and the three new ones; direct SQL is audited', async () => {
    const [trigger] = await db.query<{ def: string }>(`select pg_get_triggerdef(t.oid) as def from pg_trigger t
      where t.tgrelid = 'public.workflow_settings'::regclass and t.tgname = 'workflow_settings_audit'`);
    for (const col of ['intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled', 'prefill_auto_fill', 'referral_drafts',
      'referral_auto_close_resumed_at', 'deals_work_filters', 'phone_search', 'staff_walkthrough', ...KEYS]) {
      expect(trigger!.def).toContain(`'${col}'`);
    }
    await asOwner(db, async () => {
      await owner('update public.workflow_settings set package_single_approval = true where id');
      const [last] = await owner<{ details: Record<string, unknown> }>(
        `select details from public.audit_events where action = 'settings.workflow_changed' and (details -> 'changes') ? 'package_single_approval'`);
      expect(last!.details).toMatchObject({ via: 'direct_sql', changes: { package_single_approval: { from: false, to: true } } });
    });
  });

  it('the three new functions are security definer with an empty search_path, executable by authenticated only', async () => {
    const fns = await db.query<{ sig: string; secdef: boolean; config: string[] | null; anon: boolean; auth: boolean; svc: boolean; pub: boolean }>(
      `select p.oid::regprocedure::text as sig, p.prosecdef as secdef, p.proconfig as config,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc,
              coalesce(p.proacl::text ~ '(^|[{,])=X/', true) as pub
       from pg_proc p
       where p.oid in ('authz.dc_switch_on(text)'::regprocedure, 'public.dc_switches_get()'::regprocedure,
                       'public.dc_switch_states()'::regprocedure)`);
    expect(fns.map((f) => f.sig.replace(/^public\./, '')).sort()).toEqual(['authz.dc_switch_on(text)', 'dc_switch_states()', 'dc_switches_get()']);
    for (const f of fns) {
      expect(f, f.sig).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: true, svc: false, pub: false });
    }
  });
});

// ===========================================================================
// Notice kind package_approved (20261214000110)
// ===========================================================================

describe('notice kind package_approved', () => {
  const write = async (version: string) =>
    (await owner<{ n: number }>('select authz.notices_on_package_approved($1) as n', [version]))[0]!.n;

  it('is registered, not a money kind, work on its task, links to the task; the writer is not callable through the API', async () => {
    await asOwner(db, async () => {
      const [k] = await owner<{ k: string[]; money: boolean; work: boolean }>(
        `select authz.notice_kinds() as k, authz.notice_money_kind('package_approved') as money,
                authz.notice_task_work_kind('package_approved') as work`);
      expect(k!.k).toContain('package_approved');
      expect(k!.money).toBe(false);
      expect(k!.work).toBe(true);
      const task = crypto.randomUUID();
      const [link] = await owner<{ l: unknown }>(`select authz.notice_link('package_approved', null, $1, 'task', $1) as l`, [task]);
      expect(link!.l).toEqual({ kind: 'task', id: task });
      const [priv] = await owner<{ anon: boolean; auth: boolean; svc: boolean }>(
        `select has_function_privilege('anon', 'authz.notices_on_package_approved(uuid)', 'execute') as anon,
                has_function_privilege('authenticated', 'authz.notices_on_package_approved(uuid)', 'execute') as auth,
                has_function_privilege('service_role', 'authz.notices_on_package_approved(uuid)', 'execute') as svc`);
      expect(priv).toEqual({ anon: false, auth: false, svc: false });
    });
  });

  it('switch Off: writes nothing; On: one notice per open hotel task to the Purchase queue, no amount, once', async () => {
    await asOwner(db, async () => {
      await acc.noticesOn();
      const b = await acc.book([HOTEL_ITEM, { ...HOTEL_ITEM }]);
      const hotels = b.tasks.filter((t) => t.serviceType === 'hotel').map((t) => t.id).sort();
      expect(hotels).toHaveLength(2);
      await acc.approve(b.versionId);

      expect(await write(b.versionId)).toBe(0);
      expect(await acc.notices('package_approved')).toEqual([]);

      await owner('update public.workflow_settings set package_single_approval = true where id');
      expect(await write(crypto.randomUUID())).toBe(0);
      const n = await write(b.versionId);
      const rows = await acc.notices('package_approved');
      expect(rows).toHaveLength(n);
      expect(n).toBeGreaterThanOrEqual(2);
      expect([...new Set(rows.map((r) => r.task_id))].sort()).toEqual(hotels);
      expect(rows.map((r) => r.recipient_user_id)).toContain(U.purchaseJodhpur);
      const [version] = await owner<{ version_no: number }>('select version_no from public.booking_versions where id = $1', [b.versionId]);
      for (const r of rows) {
        expect(r).toMatchObject({ priority: 'normal', subject_kind: 'task', subject_id: r.task_id, shared_key: `package_approved:${b.versionId}` });
        expect(r.params).toMatchObject({ department: 'purchase', serviceType: 'hotel', versionNo: version!.version_no, status: 2 });
        expect(Object.keys(r.params).sort()).toEqual(['dealReference', 'department', 'serviceType', 'status', 'versionNo']);
        expect(JSON.stringify(r.params)).not.toMatch(/paise|amount|price|selling|margin/i);
      }
      const [visible] = await owner<{ purchase: boolean; sales: boolean }>(
        `select authz.staff_notice_visible($1, n.kind, n.legal_entity_id, n.deal_id, n.task_id, n.subject_kind, n.subject_id) as purchase,
                authz.staff_notice_visible($2, n.kind, n.legal_entity_id, n.deal_id, n.task_id, n.subject_kind, n.subject_id) as sales
         from public.staff_notices n where n.kind = 'package_approved' and n.recipient_user_id = $1 limit 1`,
        [U.purchaseJodhpur, U.salesDelhiA]);
      expect(visible).toEqual({ purchase: true, sales: false });
      // Once per approval: the same call again writes nothing.
      expect(await write(b.versionId)).toBe(0);
      expect(await acc.notices('package_approved')).toHaveLength(n);
    });
  });

  it('a version whose review is not approved gets no notice', async () => {
    await asOwner(db, async () => {
      await acc.noticesOn();
      const b = await acc.book([HOTEL_ITEM]);
      await owner('update public.workflow_settings set package_single_approval = true where id');
      expect(await write(b.versionId)).toBe(0);
      expect(await acc.notices('package_approved')).toEqual([]);
    });
  });
});

// ===========================================================================
// The DC0 database migration files
// ===========================================================================

const DC0 = [
  '20261214000100_dc_changeover_switches.sql',
  '20261214000110_dc_notice_kinds.sql',
  '20261214000200_dc_contact_tick_readiness.sql',
  '20261214000250_dc_deal_receipts_read.sql',
  '20261214000500_dc_manager_approvals_narrow.sql',
  '20261214000600_dc_quotation_purge_command.sql',
];
const sqlOf = (path: string) =>
  readFileSync(path, 'utf8').split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n').trim();

describe('DC0 migration files', () => {
  const all = migrationFiles();
  const names = all.map((f) => basename(f));

  it.each(DC0)('%s exists once, after the staff walkthrough, as one transaction with a lock timeout, dropping nothing', (file) => {
    expect(names.filter((n) => n === file)).toEqual([file]);
    expect(names.indexOf(file)).toBeGreaterThan(names.indexOf('20261211000300_staff_walkthrough.sql'));
    const sql = sqlOf(all[names.indexOf(file)]!);
    expect(sql.startsWith("begin;\nset local lock_timeout = '15s';")).toBe(true);
    expect(sql.endsWith('commit;')).toBe(true);
    expect(sql.match(/^(begin|commit);$/gm)).toEqual(['begin;', 'commit;']);
    expect(sql).not.toMatch(/\bdrop\s+(table|column|function|index|schema|policy)\b/i);
  });

  it('no migration runs the purge command', () => {
    for (const path of all) {
      expect(sqlOf(path), basename(path)).not.toMatch(/\b(select|perform|call)\s+(public\.)?admin_purge_quotations\s*\(/i);
    }
  });
});
