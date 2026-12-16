import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ANON, MANAGER, OWNER, PURCHASE, SUPER } from './acc-support';
import { PA, REASON, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000100_pa_switch: the switch
 * workflow_settings.supplier_payment_approval (contract section 4 and 6.1).
 *
 *   - Default Off; authz.pa_effective() is true only with approval and
 *     payments_tracking both On.
 *   - The setter refuses (switch_dependency, 55000) approval On while
 *     payments_tracking or package_single_approval is Off, and either of those
 *     Off while approval is On. Nothing changes on a refusal.
 *   - One audit row settings.workflow_changed naming the key per change.
 *   - dc_switches_get and dc_switch_states carry the fourth key.
 *   - Only a Super Admin may switch.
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
// Issues batch 6 (20261221000100) appends service_prices and sales_sends_voucher to the reads; both Off here.
const KEYS = ['package_single_approval', 'payments_tracking', 'receipt_one_person', 'supplier_payment_approval', 'service_prices', 'sales_sends_voucher'];
const B6_OFF = { servicePrices: false, salesSendsVoucher: false };

const switchOn = async (key: string) => (await owner<{ on: boolean }>('select authz.dc_switch_on($1) as on', [key]))[0]!.on;
const audits = async (key: string) => owner<{ actor_user_id: string; reason: string; details: { changes: Record<string, unknown> } }>(
  `select actor_user_id, reason, details from public.audit_events
   where action = 'settings.workflow_changed' and (details -> 'changes') ? $1 order by id`, [key]);

describe('default', () => {
  it('the column defaults to false; the helpers answer false; the reads carry the fourth key, Off', async () => {
    await asOwner(db, async () => {
      const [row] = await owner<{ v: boolean }>('select supplier_payment_approval as v from public.workflow_settings where id');
      expect(row!.v).toBe(false);
      expect(await switchOn('supplier_payment_approval')).toBe(false);
      expect(await h.effective()).toBe(false);
      for (const actor of [OWNER, MANAGER, ACC, PURCHASE, SUPER]) {
        expect(await one(actor, PA.switchesGet)).toEqual({
          packageSingleApproval: false, paymentsTracking: false, receiptOnePerson: false, supplierPaymentApproval: false, ...B6_OFF });
      }
      const states = await one<States>(SUPER, PA.switchStates);
      expect(states).toMatchObject({ readable: true, canSwitch: true });
      expect(states.switches.map((s) => [s.key, s.state, s.lastChange])).toEqual(KEYS.map((k) => [k, 'off', null]));
    });
  });

  it('pa_effective needs payments_tracking too (the Off, On state behaves as Off, Off)', async () => {
    await asOwner(db, async () => {
      // SYNTHETIC FIXTURE STEP: a state the setter never allows.
      await h.switches({ tracking: false, pkg: true, approval: true });
      expect(await switchOn('supplier_payment_approval')).toBe(true);
      expect(await h.effective()).toBe(false);
      await h.switches({ tracking: true });
      expect(await h.effective()).toBe(true);
    });
  });
});

describe('the setter', () => {
  it('On is refused without payments_tracking and without package_single_approval (switch_dependency); then it switches On', async () => {
    await asOwner(db, async () => {
      const before = (await audits('supplier_payment_approval')).length;
      await refused(SUPER, PA.setting, ['supplier_payment_approval', true, REASON], 'switch_dependency', '55000');
      await one(SUPER, PA.setting, ['payments_tracking', true, REASON]);
      await refused(SUPER, PA.setting, ['supplier_payment_approval', true, REASON], 'switch_dependency', '55000');
      await h.switches({ tracking: false });
      await one(SUPER, PA.setting, ['package_single_approval', true, REASON]);
      await refused(SUPER, PA.setting, ['supplier_payment_approval', true, REASON], 'switch_dependency', '55000');
      expect(await switchOn('supplier_payment_approval')).toBe(false);
      expect((await audits('supplier_payment_approval')).length, 'nothing changes on a refusal').toBe(before);

      await one(SUPER, PA.setting, ['payments_tracking', true, REASON]);
      const on = await one<Setting>(SUPER, PA.setting, ['supplier_payment_approval', true, REASON]);
      expect(on).toMatchObject({ key: 'supplier_payment_approval', changed: true, before: false, after: true });
      expect(await h.effective()).toBe(true);
      const rows = await audits('supplier_payment_approval');
      expect(rows).toHaveLength(before + 1);
      expect(rows.at(-1)).toMatchObject({ actor_user_id: U.adminJodhpur, reason: REASON,
        details: { changes: { supplier_payment_approval: { from: false, to: true } } } });
      expect(await one(OWNER, PA.switchesGet)).toEqual({
        packageSingleApproval: true, paymentsTracking: true, receiptOnePerson: false, supplierPaymentApproval: true, ...B6_OFF });
      const states = await one<States>(SUPER, PA.switchStates);
      expect(states.switches.map((s) => [s.key, s.state])).toEqual([
        ['package_single_approval', 'on'], ['payments_tracking', 'on'], ['receipt_one_person', 'off'], ['supplier_payment_approval', 'on'],
        ['service_prices', 'off'], ['sales_sends_voucher', 'off']]);
      expect(states.switches[3]!.lastChange).not.toBeNull();
    });
  });

  it('tracking or package approval Off is refused while approval is On; approval Off first, then they go Off', async () => {
    await asOwner(db, async () => {
      await h.approvalOn();
      await refused(SUPER, PA.setting, ['payments_tracking', false, REASON], 'switch_dependency', '55000');
      await refused(SUPER, PA.setting, ['package_single_approval', false, REASON], 'switch_dependency', '55000');
      expect(await switchOn('payments_tracking')).toBe(true);
      expect(await switchOn('package_single_approval')).toBe(true);
      const off = await one<Setting>(SUPER, PA.setting, ['supplier_payment_approval', false, REASON]);
      expect(off).toMatchObject({ changed: true, before: true, after: false });
      expect(await one<Setting>(SUPER, PA.setting, ['payments_tracking', false, REASON])).toMatchObject({ changed: true, after: false });
      expect(await one<Setting>(SUPER, PA.setting, ['package_single_approval', false, REASON])).toMatchObject({ changed: true, after: false });
      // Switching approval Off again (already Off) changes nothing and needs no dependency.
      expect(await one<Setting>(SUPER, PA.setting, ['supplier_payment_approval', false, REASON])).toMatchObject({ changed: false });
    });
  });

  it('only a Super Admin may switch it', async () => {
    await asOwner(db, async () => {
      await h.switches({ tracking: true, pkg: true });
      for (const actor of [OWNER, MANAGER, ACC, PURCHASE]) {
        await refused(actor, PA.setting, ['supplier_payment_approval', true, REASON], 'not_authorized', '42501');
      }
      await expect(h.attempt(ANON, PA.setting, ['supplier_payment_approval', true, REASON])).resolves.toMatchObject({ ok: false, code: '42501' });
      expect(await switchOn('supplier_payment_approval')).toBe(false);
    });
  });
});
