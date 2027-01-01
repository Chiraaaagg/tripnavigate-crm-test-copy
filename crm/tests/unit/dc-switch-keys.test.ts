import { describe, expect, it } from 'vitest';
import { DC_SWITCH_KEYS, WORKFLOW_SWITCH_KEYS, toSettingsSwitchStates, withDcSwitches } from '@/modules/access/settings-state';
import { WORKFLOW_SETTING_KEYS, WORKFLOW_SETTING_LABEL } from '@/modules/fulfilment/contracts';
import { featureRows } from '@/modules/settings/rows';
import { CHANGEABLE_SWITCH_KEYS } from '@/modules/settings/switch';
import { SWITCH_WORDS } from '@/modules/settings/text';

/**
 * Declutter DC0 (build contract section 1): the three change-over switches on
 * Settings > Features. Their states come from public.dc_switch_states()
 * (migration 20261214000100), merged into the workflow section of
 * settings_switch_states(); a refused or missing read leaves them Unknown.
 */

const main = (switches: Array<{ key: string; state: string }>, over: Record<string, unknown> = {}) =>
  toSettingsSwitchStates({ workflow: { readable: true, canSwitch: true, switches: switches.map((s) => ({ ...s, lastChange: null })), ...over }, bitrix: null, live: null });

const dc = (states: Record<string, string>, over: Record<string, unknown> = {}) => ({
  readable: true,
  canSwitch: true,
  switches: Object.entries(states).map(([key, state]) => ({ key, state, lastChange: null })),
  ...over,
});

describe('DC switch keys', () => {
  it('the three keys are workflow switches with the contract titles, changeable through the shared flow', () => {
    // Issues batch 3 adds supplier_payment_approval as the fourth key (its words: tests/unit/pa-switch-keys.test.ts);
    // issues batch 6 adds service_prices and sales_sends_voucher (tests/unit/b6-switch-keys.test.ts).
    expect(DC_SWITCH_KEYS).toEqual(['package_single_approval', 'payments_tracking', 'receipt_one_person', 'supplier_payment_approval',
      'service_prices', 'sales_sends_voucher']);
    for (const key of ['package_single_approval', 'payments_tracking', 'receipt_one_person'] as const) {
      expect(WORKFLOW_SWITCH_KEYS, key).toContain(key);
      expect(WORKFLOW_SETTING_KEYS, key).toContain(key);
      expect(CHANGEABLE_SWITCH_KEYS, key).toContain(key);
      expect(WORKFLOW_SETTING_LABEL[key].title, key).toBe(SWITCH_WORDS[key].title);
      // Review 3 R3-09: the owner's sentence starts with "Off", so it follows the On text without an "Off:" label.
      expect(WORKFLOW_SETTING_LABEL[key].detail, key).toMatch(/^On: /);
      expect(WORKFLOW_SETTING_LABEL[key].detail, key).not.toContain('Off:');
    }
    expect(SWITCH_WORDS.package_single_approval.title).toBe('One approval per package');
    expect(SWITCH_WORDS.payments_tracking.title).toBe('Payments made tracking');
    expect(SWITCH_WORDS.receipt_one_person.title).toBe('One-person payment check');
    // Earlier positions are unchanged (deals filters sixth, phone search seventh).
    expect(WORKFLOW_SWITCH_KEYS.indexOf('deals_work_filters')).toBe(5);
    expect(WORKFLOW_SWITCH_KEYS.indexOf('phone_search')).toBe(6);
    expect(WORKFLOW_SWITCH_KEYS.slice(-6)).toEqual([...DC_SWITCH_KEYS]);
  });
});

// Owner decision of 4 December 2026 (review 3 R3-08): the change-over switches are released On and Off is not a way
// back. The owner's sentence, word for word, is the Off line on Settings and ends each switch's detail text.
const OWNER_OFF_SENTENCE =
  'Off is not a way back after this release. Turning it Off does not bring back the old screens; going back means deploying the previous version.';

describe("DC switch words: the owner's Off sentence", () => {
  it.each(['package_single_approval', 'payments_tracking', 'receipt_one_person'] as const)('%s', (key) => {
    expect(SWITCH_WORDS[key].off).toBe(OWNER_OFF_SENTENCE);
    expect(WORKFLOW_SETTING_LABEL[key].detail.endsWith(` ${OWNER_OFF_SENTENCE}`)).toBe(true);
    // Said once, and nothing promises the old behaviour back.
    expect(WORKFLOW_SETTING_LABEL[key].detail.split(OWNER_OFF_SENTENCE)).toHaveLength(2);
    expect(`${SWITCH_WORDS[key].on} ${WORKFLOW_SETTING_LABEL[key].detail}`).not.toMatch(/as before|old behaviour comes back|switch it back/i);
  });
});

describe('withDcSwitches', () => {
  it('adds the three rows of dc_switch_states() to a readable workflow section', () => {
    const merged = withDcSwitches(main([{ key: 'phone_search', state: 'on' }]), dc({ package_single_approval: 'on', payments_tracking: 'off', receipt_one_person: 'off' }));
    const workflow = merged.workflow;
    if (workflow === null || workflow === 'unreadable') throw new Error('workflow section missing');
    expect(workflow.switches.map((s) => [s.key, s.state])).toEqual([
      ['phone_search', 'on'],
      ['package_single_approval', 'on'],
      ['payments_tracking', 'off'],
      ['receipt_one_person', 'off'],
    ]);
    const rows = featureRows(workflow).rows;
    expect(rows.find((r) => r.key === 'package_single_approval')?.state).toBe('on');
    expect(rows.find((r) => r.key === 'receipt_one_person')?.state).toBe('off');
  });

  it('a refused, missing or unreadable reply adds nothing: the three rows show Unknown, never Off', () => {
    for (const reply of [null, undefined, 'x', { readable: false, canSwitch: false, switches: [] }, { switches: 'no' }]) {
      const merged = withDcSwitches(main([{ key: 'phone_search', state: 'on' }]), reply);
      const workflow = merged.workflow;
      if (workflow === null || workflow === 'unreadable') throw new Error('workflow section missing');
      expect(workflow.switches.map((s) => s.key), String(reply)).toEqual(['phone_search']);
      const rows = featureRows(workflow).rows;
      for (const key of DC_SWITCH_KEYS) expect(rows.find((r) => r.key === key)?.state, key).toBe('unknown');
    }
  });

  it('never adds rows to a section the person may not read, and never doubles a key the main read answers', () => {
    const refused = toSettingsSwitchStates({ workflow: null, bitrix: null, live: null });
    expect(withDcSwitches(refused, dc({ package_single_approval: 'on' })).workflow).toBeNull();
    const unreadable = main([], { readable: false });
    expect(withDcSwitches(unreadable, dc({ package_single_approval: 'on' }))).toEqual(unreadable);
    const both = withDcSwitches(main([{ key: 'payments_tracking', state: 'on' }]), dc({ payments_tracking: 'off', receipt_one_person: 'on' }));
    if (both.workflow === null || both.workflow === 'unreadable') throw new Error('workflow section missing');
    expect(both.workflow.switches.map((s) => [s.key, s.state])).toEqual([
      ['payments_tracking', 'on'],
      ['receipt_one_person', 'on'],
    ]);
  });

  it('drops keys that are not one of the four', () => {
    const merged = withDcSwitches(main([]), dc({ staff_walkthrough: 'on', package_single_approval: 'off' }));
    if (merged.workflow === null || merged.workflow === 'unreadable') throw new Error('workflow section missing');
    expect(merged.workflow.switches.map((s) => s.key)).toEqual(['package_single_approval']);
  });
});
