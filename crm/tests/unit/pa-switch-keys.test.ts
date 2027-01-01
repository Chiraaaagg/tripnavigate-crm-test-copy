import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DC_SWITCH_KEYS, WORKFLOW_SWITCH_KEYS, withDcSwitches, toSettingsSwitchStates } from '@/modules/access/settings-state';
import { BOOKING_ERROR_STATES, mapBookingError } from '@/modules/fulfilment/commands';
import { WORKFLOW_SETTING_KEYS, WORKFLOW_SETTING_LABEL } from '@/modules/fulfilment/contracts';
import { PA_SETTINGS_TEXT, PA_SWITCH_DEPENDENCY_TEXT } from '@/modules/payment-approval/contracts';
import { MONEY_RULE_SWITCHES, switchFamily, switchReasonRule } from '@/modules/settings/reason';
import { featureRows } from '@/modules/settings/rows';
import { CHANGEABLE_SWITCH_KEYS } from '@/modules/settings/switch';
import { SWITCH_WORDS } from '@/modules/settings/text';

/*
 * Payment approval (issues batch 3, contract sections 4 and 8.7, lead): the
 * fourth change-over switch supplier_payment_approval on Settings > Features.
 * Its state comes from dc_switch_states(); it is a money rule switch (reason
 * required); the setter's switch_dependency refusal shows the contract words
 * for the direction of the change. Fake RPC client, synthetic ids only.
 */

const requireStaff = vi.fn();
const rpc = vi.fn();

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff() }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/server', () => ({ after: () => undefined }));

const settings = await import('@/modules/settings/server/actions');

const USER = 'a0000000-0000-4000-8000-000000000001';
const REASON = 'Owner approval on 16 December 2026 (synthetic)';
const KEY = 'supplier_payment_approval';

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

beforeEach(() => {
  vi.clearAllMocks();
  requireStaff.mockResolvedValue({ userId: USER, supabase: { rpc }, access: { userId: USER, memberships: [], rolePermissions: [], grants: [] }, memberships: [] });
  rpc.mockImplementation(async () => ({ data: null, error: { code: '55000', message: 'switch_dependency' } }));
});

describe('the fourth key', () => {
  it('is a workflow, DC and changeable switch, just before the two issues batch 6 keys in each list', () => {
    // Issues batch 6 (20261221000100) appends service_prices and sales_sends_voucher after it.
    for (const list of [DC_SWITCH_KEYS, WORKFLOW_SWITCH_KEYS, WORKFLOW_SETTING_KEYS] as ReadonlyArray<readonly string[]>) {
      expect(list.slice(-3)).toEqual([KEY, 'service_prices', 'sales_sends_voucher']);
    }
    expect(CHANGEABLE_SWITCH_KEYS).toContain(KEY);
  });

  it('has the contract label and help (8.7) on Settings and in the workflow labels', () => {
    expect(SWITCH_WORDS[KEY].title).toBe(PA_SETTINGS_TEXT.label);
    expect(SWITCH_WORDS[KEY].detail).toBe(PA_SETTINGS_TEXT.help);
    expect(WORKFLOW_SETTING_LABEL[KEY]).toEqual({ title: PA_SETTINGS_TEXT.label, detail: PA_SETTINGS_TEXT.help });
    expect(PA_SETTINGS_TEXT.label).toBe('Supplier payment approval');
    for (const text of [SWITCH_WORDS[KEY].on, SWITCH_WORDS[KEY].off, SWITCH_WORDS[KEY].detail ?? '']) expect(text).not.toContain('—');
  });

  it('is listed with the money rule switches: a reason is required', () => {
    expect(MONEY_RULE_SWITCHES).toContain(KEY);
    expect(switchFamily(KEY)).toBe('finance_mode');
    expect(switchReasonRule(KEY)).toBe('required');
  });

  it('its row comes from dc_switch_states(); a missing reply shows Unknown, never Off', () => {
    const main = toSettingsSwitchStates({ workflow: { readable: true, canSwitch: true, switches: [] }, bitrix: null, live: null });
    const merged = withDcSwitches(main, { readable: true, canSwitch: true, switches: [{ key: KEY, state: 'on', lastChange: null }] });
    if (merged.workflow === null || merged.workflow === 'unreadable') throw new Error('workflow section missing');
    expect(featureRows(merged.workflow).rows.find((r) => r.key === KEY)).toMatchObject({ state: 'on', title: PA_SETTINGS_TEXT.label });
    if (main.workflow === null || main.workflow === 'unreadable') throw new Error('workflow section missing');
    expect(featureRows(main.workflow).rows.find((r) => r.key === KEY)).toMatchObject({ state: 'unknown', control: { canChange: false } });
  });
});

describe('switch_dependency (contract section 4)', () => {
  it('maps from its token and SQLSTATE 55000 only', () => {
    expect(BOOKING_ERROR_STATES.switch_dependency).toBe('55000');
    expect(mapBookingError({ code: '55000', message: 'switch_dependency' })).toBe('switch_dependency');
    expect(mapBookingError({ code: '55000', message: 'something else' })).toBeNull();
  });

  const post = (settingKey: string, state: 'on' | 'off') => settings.changeSettingSwitchAction(null, form({ settingKey, state, reason: REASON, confirm: 'yes' }));

  it('turning approval On without the two money switches: "Turn on ... first."', async () => {
    const r = await post(KEY, 'on');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(r).toEqual({ ok: false, code: 'switch_dependency', message: PA_SWITCH_DEPENDENCY_TEXT.turnOn });
    expect(r.message).toBe('Switch on payments made tracking and one approval per package first.');
  });

  it.each(['payments_tracking', 'package_single_approval'])('turning %s Off while approval is On: "Turn off supplier payment approval first."', async (key) => {
    const r = await post(key, 'off');
    expect(r).toEqual({ ok: false, code: 'switch_dependency', message: PA_SWITCH_DEPENDENCY_TEXT.turnOff });
  });

  it('never says the change may have been saved', async () => {
    const r = await post(KEY, 'on');
    expect(r.message).not.toMatch(/may have|could not confirm|not confirmed/i);
  });
});
