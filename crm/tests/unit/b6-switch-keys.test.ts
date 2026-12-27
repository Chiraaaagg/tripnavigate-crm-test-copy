import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DC_SWITCH_KEYS, WORKFLOW_SWITCH_KEYS, toSettingsSwitchStates, withDcSwitches } from '@/modules/access/settings-state';
import { HV_GATE_CODES, MESSAGE_ERROR_STATES, NOT_READY_HINT_TEXT } from '@/modules/customer-messages/contracts';
import { mapMessageError } from '@/modules/customer-messages/commands';
import { WORKFLOW_SETTING_KEYS, WORKFLOW_SETTING_LABEL } from '@/modules/fulfilment/contracts';
import { PRICE_BASES } from '@/modules/fulfilment/service-prices';
import { MONEY_RULE_SWITCHES, switchFamily, switchReasonRule } from '@/modules/settings/reason';
import { featureRows } from '@/modules/settings/rows';
import { CHANGEABLE_SWITCH_KEYS } from '@/modules/settings/switch';
import { SWITCH_WORDS } from '@/modules/settings/text';

/*
 * Issues batch 6 (contract sections 4, 6.1, 8.1 and 10.5, lead): the two
 * company-wide switches service_prices ("Price per service") and
 * sales_sends_voucher ("Sales sends hotel voucher") on Settings > Features.
 * Their states come from dc_switch_states() (migration 20261221000100); both
 * need a reason; both change through the shared switch action. Fake RPC
 * client, synthetic ids only.
 */

const requireStaff = vi.fn();
const rpc = vi.fn();
const revalidatePath = vi.fn();

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff() }));
vi.mock('next/cache', () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));
vi.mock('next/server', () => ({ after: () => undefined }));

const settings = await import('@/modules/settings/server/actions');

const USER = 'a0000000-0000-4000-8000-000000000001';
const REASON = 'Owner APPROVE on 16 December 2026 (synthetic)';
const KEYS = ['service_prices', 'sales_sends_voucher'] as const;

/** Contract 10.5, word for word. */
const WORDS = {
  service_prices: {
    title: 'Price per service',
    detail: 'New bookings are priced service by service. Bookings already started keep the Package price card.',
  },
  sales_sends_voucher: {
    title: 'Sales sends hotel voucher',
    detail: "Purchase makes the voucher available; the Deal's Sales person sends it when the Deal is fully paid.",
  },
} as const;

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

beforeEach(() => {
  vi.clearAllMocks();
  requireStaff.mockResolvedValue({ userId: USER, supabase: { rpc }, access: { userId: USER, memberships: [], rolePermissions: [], grants: [] }, memberships: [] });
});

describe('the two keys', () => {
  it('are workflow, DC and changeable switches, last in each list, in contract order', () => {
    expect(DC_SWITCH_KEYS.slice(-2)).toEqual([...KEYS]);
    expect(WORKFLOW_SWITCH_KEYS.slice(-2)).toEqual([...KEYS]);
    expect(WORKFLOW_SETTING_KEYS.slice(-2)).toEqual([...KEYS]);
    for (const key of KEYS) expect(CHANGEABLE_SWITCH_KEYS).toContain(key);
  });

  it.each(KEYS)('%s has the contract label and help (10.5) on Settings and in the workflow labels; no em dash', (key) => {
    expect(SWITCH_WORDS[key].title).toBe(WORDS[key].title);
    expect(SWITCH_WORDS[key].detail).toBe(WORDS[key].detail);
    expect(WORKFLOW_SETTING_LABEL[key]).toEqual({ title: WORDS[key].title, detail: WORDS[key].detail });
    for (const text of [SWITCH_WORDS[key].on, SWITCH_WORDS[key].off, SWITCH_WORDS[key].detail ?? '']) {
      expect(text).not.toContain('—');
      expect(text.length).toBeGreaterThan(0);
    }
  });

  it('price per service never promises to re-price bookings already started (owner Q3)', () => {
    expect(SWITCH_WORDS.service_prices.on).toContain('Bookings already started keep the Package price card.');
    expect(SWITCH_WORDS.service_prices.off).toContain('keep their prices and their card');
    // No amount, no selling word reaches Purchase through these words (they are shown on Settings only).
    expect(`${SWITCH_WORDS.sales_sends_voucher.on} ${SWITCH_WORDS.sales_sends_voucher.off}`).not.toMatch(/₹|paise|selling/);
  });

  it.each(KEYS)('%s needs a reason (contract 10.5): listed with the money rule switches', (key) => {
    expect(MONEY_RULE_SWITCHES).toContain(key);
    expect(switchFamily(key)).toBe('finance_mode');
    expect(switchReasonRule(key)).toBe('required');
  });

  it('their rows come from dc_switch_states(); a missing reply shows Unknown, never Off', () => {
    const main = toSettingsSwitchStates({ workflow: { readable: true, canSwitch: true, switches: [] }, bitrix: null, live: null });
    const merged = withDcSwitches(main, {
      readable: true,
      canSwitch: true,
      switches: [
        { key: 'service_prices', state: 'on', lastChange: null },
        { key: 'sales_sends_voucher', state: 'off', lastChange: null },
      ],
    });
    if (merged.workflow === null || merged.workflow === 'unreadable') throw new Error('workflow section missing');
    const rows = featureRows(merged.workflow).rows;
    expect(rows.find((r) => r.key === 'service_prices')).toMatchObject({ state: 'on', title: 'Price per service' });
    expect(rows.find((r) => r.key === 'sales_sends_voucher')).toMatchObject({ state: 'off', title: 'Sales sends hotel voucher' });
    if (main.workflow === null || main.workflow === 'unreadable') throw new Error('workflow section missing');
    for (const key of KEYS) {
      expect(featureRows(main.workflow).rows.find((r) => r.key === key)).toMatchObject({ state: 'unknown', control: { canChange: false } });
    }
  });
});

describe('changing a switch (changeSettingSwitchAction)', () => {
  const post = (settingKey: string, state: 'on' | 'off', reason = REASON) =>
    settings.changeSettingSwitchAction(null, form({ settingKey, state, reason, confirm: 'yes' }));

  it.each(KEYS)('%s: an empty reason is refused with no database call', async (key) => {
    for (const reason of ['', '   ']) expect(await post(key, 'on', reason)).toMatchObject({ ok: false, code: 'invalid_input', fields: ['reason'] });
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(KEYS)('%s: the key, value and reason reach admin_set_workflow_setting; the result names the switch', async (key) => {
    rpc.mockResolvedValue({ data: { key, changed: true, before: false, after: true, updatedAt: '2026-12-16T10:00:00Z' }, error: null });
    const r = await post(key, 'on');
    expect(rpc).toHaveBeenCalledWith('admin_set_workflow_setting', { p_key: key, p_value: true, p_reason: REASON });
    expect(r).toMatchObject({ ok: true, key, state: 'on', changed: true });
    expect(r.message).toContain(WORDS[key].title);
    // The Deal page shows the price card and the voucher card by the switch state.
    expect(revalidatePath).toHaveBeenCalledWith('/app/deals/[id]', 'page');
  });

  it('only the voucher switch refreshes the Purchase task page (its customer files panel words change)', async () => {
    rpc.mockResolvedValue({ data: { key: 'sales_sends_voucher', changed: true, before: false, after: true, updatedAt: '2026-12-16T10:00:00Z' }, error: null });
    await post('sales_sends_voucher', 'on');
    expect(revalidatePath).toHaveBeenCalledWith('/app/purchase/[taskId]', 'page');
    revalidatePath.mockClear();
    rpc.mockResolvedValue({ data: { key: 'service_prices', changed: true, before: false, after: true, updatedAt: '2026-12-16T10:00:00Z' }, error: null });
    await post('service_prices', 'on');
    expect(revalidatePath).not.toHaveBeenCalledWith('/app/purchase/[taskId]', 'page');
  });

  it('a refusal by the database is not reported as saved', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'not_authorized' } });
    expect(await post('service_prices', 'on')).toMatchObject({ ok: false, code: 'not_authorized' });
  });
});

describe('frozen contract constants (8.1)', () => {
  it('price bases and voucher gate codes in contract order', () => {
    expect(PRICE_BASES).toEqual(['service', 'adult', 'child', 'infant']);
    expect(HV_GATE_CODES).toEqual(['not_approved', 'cancelled', 'payment_to_check', 'cheque_not_cleared', 'balance_due']);
  });

  it('every gate code has its own reason line (contract 10.3); none names an amount', () => {
    expect(NOT_READY_HINT_TEXT.balance_due).toBe('Balance still due. The voucher can be sent when the Deal is fully paid.');
    expect(NOT_READY_HINT_TEXT.payment_to_check).toBe('A payment is waiting for Accounts to check.');
    expect(NOT_READY_HINT_TEXT.cheque_not_cleared).toBe('A cheque has not cleared yet.');
    expect(NOT_READY_HINT_TEXT.not_approved).toBe('Accounts has not approved this package yet.');
    expect(NOT_READY_HINT_TEXT.cancelled).toBe('This booking is being cancelled.');
    for (const code of HV_GATE_CODES) expect(NOT_READY_HINT_TEXT[code]).not.toMatch(/₹|[0-9]/);
  });

  it('feature_off maps from its token and SQLSTATE 55000 only', () => {
    expect(MESSAGE_ERROR_STATES.feature_off).toBe('55000');
    expect(mapMessageError({ code: '55000', message: 'feature_off' })).toBe('feature_off');
    expect(mapMessageError({ code: '22023', message: 'feature_off' })).not.toBe('feature_off');
  });
});
