import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ANON, MANAGER, OWNER, PURCHASE, SUPER } from './acc-support';
import { PA, REASON, paHelpers } from './pa-support';

/**
 * Issues batch 6, migration 20261221000100_b6_switches: the two switches
 * workflow_settings.service_prices and .sales_sends_voucher (contract
 * crm-issues-2026-12-12/contract-batch6-billing.md sections 4, 6.1 and 13.1
 * "b6-switch.test.ts").
 *
 *   - Both default Off; authz.sp_on() and authz.hv_on() follow them.
 *   - Only a Super Admin may switch, with a reason; one audit row
 *     settings.workflow_changed naming the key per real change.
 *   - No dependency refusal for the two keys; the payment approval
 *     switch_dependency rules still refuse as before.
 *   - dc_switches_get and dc_switch_states carry the two keys at the end.
 *   - The two new helpers are not executable through the API.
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
const { one, owner, refused } = h;

type Setting = { key: string; changed: boolean; before: boolean; after: boolean; updatedAt: string };
type States = { readable: boolean; canSwitch: boolean; switches: Array<{ key: string; state: string; lastChange: unknown }> };
const KEYS = ['service_prices', 'sales_sends_voucher'] as const;
const CAMEL = { service_prices: 'servicePrices', sales_sends_voucher: 'salesSendsVoucher' } as const;
const HELPER = { service_prices: 'authz.sp_on', sales_sends_voucher: 'authz.hv_on' } as const;
const ALL_KEYS = ['package_single_approval', 'payments_tracking', 'receipt_one_person', 'supplier_payment_approval', ...KEYS];

const switchOn = async (key: string) => (await owner<{ on: boolean }>('select authz.dc_switch_on($1) as on', [key]))[0]!.on;
const helperOn = async (key: (typeof KEYS)[number]) => (await owner<{ on: boolean }>(`select ${HELPER[key]}() as on`))[0]!.on;
const audits = async (key: string) => owner<{ actor_user_id: string; reason: string; details: { changes: Record<string, unknown> } }>(
  `select actor_user_id, reason, details from public.audit_events
   where action = 'settings.workflow_changed' and (details -> 'changes') ? $1 order by id`, [key]);

describe('default', () => {
  it('both columns default to false; the helpers answer false; the reads carry both keys at the end, Off', async () => {
    await asOwner(db, async () => {
      const [row] = await owner<{ sp: boolean; hv: boolean }>('select service_prices as sp, sales_sends_voucher as hv from public.workflow_settings where id');
      expect(row).toEqual({ sp: false, hv: false });
      for (const key of KEYS) {
        expect(await switchOn(key), key).toBe(false);
        expect(await helperOn(key), key).toBe(false);
      }
      for (const actor of [OWNER, MANAGER, ACC, PURCHASE, SUPER]) {
        expect(await one(actor, PA.switchesGet)).toEqual({
          packageSingleApproval: false, paymentsTracking: false, receiptOnePerson: false, supplierPaymentApproval: false,
          servicePrices: false, salesSendsVoucher: false });
      }
      const states = await one<States>(SUPER, PA.switchStates);
      expect(states).toMatchObject({ readable: true, canSwitch: true });
      expect(states.switches.map((s) => [s.key, s.state, s.lastChange])).toEqual(ALL_KEYS.map((k) => [k, 'off', null]));
    });
  });

  it('the column defaults are constant (no table rewrite) and not null', async () => {
    await asOwner(db, async () => {
      const cols = await owner<{ column_name: string; is_nullable: string; column_default: string }>(
        `select column_name, is_nullable, column_default from information_schema.columns
         where table_schema = 'public' and table_name = 'workflow_settings' and column_name = any ($1) order by column_name`, [[...KEYS]]);
      expect(cols).toEqual([
        { column_name: 'sales_sends_voucher', is_nullable: 'NO', column_default: 'false' },
        { column_name: 'service_prices', is_nullable: 'NO', column_default: 'false' },
      ]);
    });
  });
});

describe('the setter', () => {
  it.each(KEYS)('%s: a Super Admin switches it On and Off with a reason; one audit row per real change; reads follow', async (key) => {
    await asOwner(db, async () => {
      const before = (await audits(key)).length;
      const on = await one<Setting>(SUPER, PA.setting, [key, true, REASON]);
      expect(on).toMatchObject({ key, changed: true, before: false, after: true });
      expect(await switchOn(key)).toBe(true);
      expect(await helperOn(key)).toBe(true);
      const rows = await audits(key);
      expect(rows).toHaveLength(before + 1);
      expect(rows.at(-1)).toMatchObject({ actor_user_id: U.adminJodhpur, reason: REASON, details: { changes: { [key]: { from: false, to: true } } } });
      // Only this key changed.
      expect(Object.keys(rows.at(-1)!.details.changes)).toEqual([key]);
      expect(await one<Record<string, boolean>>(OWNER, PA.switchesGet)).toMatchObject({ [CAMEL[key]]: true });
      const states = await one<States>(SUPER, PA.switchStates);
      const row = states.switches.find((s) => s.key === key)!;
      expect(row.state).toBe('on');
      expect(row.lastChange).not.toBeNull();
      for (const other of ALL_KEYS.filter((k) => k !== key)) expect(await switchOn(other), other).toBe(false);

      const again = await one<Setting>(SUPER, PA.setting, [key, true, REASON]);
      expect(again).toMatchObject({ changed: false, before: true, after: true });
      expect(await audits(key)).toHaveLength(before + 1);

      const off = await one<Setting>(SUPER, PA.setting, [key, false, REASON]);
      expect(off).toMatchObject({ key, changed: true, before: true, after: false });
      expect(await helperOn(key)).toBe(false);
      expect(await audits(key)).toHaveLength(before + 2);
    });
  });

  it('no dependency: each switches On with every other switch Off', async () => {
    await asOwner(db, async () => {
      for (const key of KEYS) expect(await one<Setting>(SUPER, PA.setting, [key, true, REASON]), key).toMatchObject({ changed: true, after: true });
    });
  });

  it('only a Super Admin may switch; the reason and the value are checked; nothing changes on a refusal', async () => {
    await asOwner(db, async () => {
      const before = await Promise.all(KEYS.map(async (k) => (await audits(k)).length));
      for (const key of KEYS) {
        for (const actor of [OWNER, MANAGER, ACC, PURCHASE]) await refused(actor, PA.setting, [key, true, REASON], 'not_authorized', '42501');
        await expect(h.attempt(ANON, PA.setting, [key, true, REASON])).resolves.toMatchObject({ ok: false, code: '42501' });
        await expect(h.attempt(SUPER, PA.setting, [key, true, 'too short'])).resolves.toMatchObject({ ok: false, code: '22023' });
        await refused(SUPER, PA.setting, [key, null, REASON], 'invalid_input', '22023');
        expect(await switchOn(key), key).toBe(false);
      }
      expect(await Promise.all(KEYS.map(async (k) => (await audits(k)).length))).toEqual(before);
    });
  });

  it('the payment approval dependencies still refuse as before (20261218000100 rules kept)', async () => {
    await asOwner(db, async () => {
      for (const key of KEYS) await one(SUPER, PA.setting, [key, true, REASON]);
      await refused(SUPER, PA.setting, ['supplier_payment_approval', true, REASON], 'switch_dependency', '55000');
      await h.approvalOn();
      await refused(SUPER, PA.setting, ['payments_tracking', false, REASON], 'switch_dependency', '55000');
      await refused(SUPER, PA.setting, ['package_single_approval', false, REASON], 'switch_dependency', '55000');
      expect(await switchOn('supplier_payment_approval')).toBe(true);
    });
  });

  it('the earlier keys still switch exactly as before', async () => {
    await asOwner(db, async () => {
      for (const key of ['service_items_enabled', 'phone_search', 'receipt_one_person']) {
        expect(await one<Setting>(SUPER, PA.setting, [key, true, REASON])).toMatchObject({ key, changed: true, before: false, after: true });
      }
      for (const key of KEYS) expect(await switchOn(key), key).toBe(false);
    });
  });
});

describe('privileges', () => {
  it('the two helpers: security definer, empty search_path, no API role may execute them', async () => {
    await asOwner(db, async () => {
      for (const fn of ['authz.sp_on()', 'authz.hv_on()']) {
        const [row] = await owner<{ secdef: boolean; config: string[] | null }>(
          'select p.prosecdef as secdef, p.proconfig as config from pg_proc p where p.oid = $1::regprocedure', [fn]);
        expect({ fn, secdef: row!.secdef, config: row!.config }).toEqual({ fn, secdef: true, config: ['search_path=""'] });
        for (const role of ['anon', 'authenticated', 'service_role']) {
          const [can] = await owner<{ ok: boolean }>(`select has_function_privilege($1, $2, 'execute') as ok`, [role, fn]);
          expect(can!.ok, `${role} ${fn}`).toBe(false);
        }
      }
    });
  });

  it('the replaced reads and setter keep their grants (authenticated only)', async () => {
    await asOwner(db, async () => {
      for (const fn of ['public.admin_set_workflow_setting(text,boolean,text)', 'public.dc_switches_get()', 'public.dc_switch_states()']) {
        const [row] = await owner<{ anon: boolean; auth: boolean; svc: boolean }>(
          `select has_function_privilege('anon', $1, 'execute') as anon, has_function_privilege('authenticated', $1, 'execute') as auth,
                  has_function_privilege('service_role', $1, 'execute') as svc`, [fn]);
        expect({ fn, ...row }).toEqual({ fn, anon: false, auth: true, svc: false });
      }
    });
  });
});
