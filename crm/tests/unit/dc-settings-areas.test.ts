import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { isHiddenAddress } from '@/app/app/hidden-areas';
import type { SettingsSwitchStates } from '@/modules/access/settings-state';
import { FINANCE_DISCLAIMER, type FinancePolicyPage } from '@/modules/finance/contracts';
import { FINANCE_FIELD, parsePolicyForm } from '@/modules/finance/forms';
import type { ViewerAccess } from '@/modules/access/policy';
import { SETTINGS_AREA_LINE, SETTINGS_HIDDEN_MESSAGE_TYPES, SETTINGS_PATH, settingsOverviewRows, settingsTabsFor } from '@/modules/settings/contracts';
import { switchFamily, switchReasonRule } from '@/modules/settings/reason';
import { FEATURES_HIDDEN_SWITCHES, featureRows } from '@/modules/settings/rows';
import { COMPANY_BILL_ROWS, COMPANY_TEXT, SETTINGS_TAB_DESCRIPTION, SWITCH_WORDS } from '@/modules/settings/text';
import { PolicyEditForm } from '@/views/finance-policy-forms';
import { MoneyRulesView } from '@/views/settings/money-rules-view';
import { importIndexRows, parseImportKind, rateSheetsShown } from '@/views/settings/imports-index';

/*
 * Declutter DC6 (brief dc6-brief.md, 3 December 2026): Settings after the
 * declutter. The area list leaves out hidden areas, the Overview says one
 * line, Features has no Referral drafts row and shows the three change-over
 * switches with their true state (including Not known) and a required
 * reason, Company and branches speaks of bills, Money rules shows the receipt
 * limit without deposit days, daily count, disclaimer or company accounts
 * link and never changes those two values by itself, and Imports has no rate
 * sheets. Synthetic values only.
 */

vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh() {}, push() {}, replace() {} }),
  usePathname: () => '/app/admin/finance-policy',
  useSearchParams: () => new URLSearchParams(),
  unstable_rethrow: () => undefined,
}));

const ALL = { canAdministerStaff: true, canManageGrants: true, canManageIntegration: true, canOpenBitrixConnection: true, canManageFinancePolicy: true, canImport: true, canOpenCustomerMessages: true };
const shownTabs = () => settingsTabsFor(ALL).filter((t) => !isHiddenAddress(t.href));
const DC_KEYS = ['package_single_approval', 'payments_tracking', 'receipt_one_person'] as const;

type Workflow = Exclude<SettingsSwitchStates['workflow'], null | 'unreadable'>;
const workflow = (switches: Workflow['switches']): Workflow => ({ readable: true, canSwitch: true, switches });

describe('area list and Overview', () => {
  it('ten areas since issues batch 6 reopened Accounts (Bills); no E-mails or Reminders area', () => {
    expect(shownTabs().map((t) => t.label)).toEqual(['Overview', 'People and access', 'Company and branches', 'Money rules', 'Accounts', 'Bitrix connection', 'Features', 'Customer messages', 'Imports', 'System health']);
    for (const t of shownTabs()) expect(isHiddenAddress(t.href), t.href).toBe(false);
    expect(shownTabs().map((t) => t.label)).not.toEqual(expect.arrayContaining(['E-mails']));
    expect(shownTabs().map((t) => t.label)).not.toEqual(expect.arrayContaining(['Reminders']));
  });

  it('the Overview line is one sentence; the Overview rows link only to shown areas', () => {
    expect(SETTINGS_AREA_LINE.overview).toBe('Changes here affect every branch.');
    const rows = settingsOverviewRows(shownTabs(), {});
    expect(rows.map((r) => r.category)).toEqual(['people', 'company', 'money', 'accounts', 'bitrix', 'features', 'messages', 'imports', 'health']);
    for (const r of rows) expect(isHiddenAddress(r.href), r.href).toBe(false);
  });

  it('no Settings source file links to a closed address (only the hidden Accounts area pages name their own address)', () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const files = [
      'src/modules/settings/contracts.ts',
      'src/modules/settings/text.ts',
      'src/modules/settings/rows.ts',
      'src/views/settings/settings-tabs.tsx',
      'src/views/settings/settings-overview.tsx',
      'src/views/settings/company-view.tsx',
      'src/views/settings/money-rules-view.tsx',
      'src/views/settings/imports-index.ts',
      'src/views/settings/import-view.tsx',
      'src/views/settings/people-views.tsx',
      'src/app/app/admin/page.tsx',
      'src/app/app/admin/finance-policy/page.tsx',
      'src/app/app/admin/imports/page.tsx',
    ];
    for (const file of files) {
      const text = readFileSync(join(root, file), 'utf8');
      for (const m of text.matchAll(/['"`](\/app\/[A-Za-z0-9/_?=&#.-]*)/g)) {
        const href = m[1]!;
        if (file === 'src/modules/settings/contracts.ts' && href === SETTINGS_PATH.accounts) continue; // the area key itself; filtered out of every list
        expect(isHiddenAddress(href), `${file}: ${href}`).toBe(false);
      }
    }
  });
});

describe('Features rows', () => {
  it('Referral drafts has no row; its stored value and change action stay', () => {
    expect(FEATURES_HIDDEN_SWITCHES).toEqual(['referral_drafts']);
    const rows = featureRows(workflow([{ key: 'referral_drafts', state: 'on', lastChange: null }])).rows;
    expect(rows.map((r) => r.key)).not.toContain('referral_drafts');
    // Issues batch 3 adds Supplier payment approval; issues batch 6 adds Price per service and Sales sends hotel voucher.
    expect(rows).toHaveLength(13);
  });

  it('the three change-over rows have plain names and one line each on what changes for staff', () => {
    expect(DC_KEYS.map((k) => SWITCH_WORDS[k].title)).toEqual(['One approval per package', 'Payments made tracking', 'One-person payment check']);
    const rows = featureRows(workflow(DC_KEYS.map((key) => ({ key, state: 'off' as const, lastChange: null })))).rows;
    for (const key of DC_KEYS) {
      const row = rows.find((r) => r.key === key)!;
      expect(row.title).toBe(SWITCH_WORDS[key].title);
      expect(row.detail, key).toBe(SWITCH_WORDS[key].detail);
      // One line: one or two short sentences, no line break.
      expect(row.detail, key).not.toMatch(/\n/);
      expect(row.detail.length, key).toBeLessThanOrEqual(120);
    }
  });

  it('the three rows show the true state: on, off, and Not known on a read failure (never Off, no form)', () => {
    const known = featureRows(workflow([
      { key: 'package_single_approval', state: 'on', lastChange: null },
      { key: 'payments_tracking', state: 'off', lastChange: null },
    ])).rows;
    expect(known.find((r) => r.key === 'package_single_approval')).toMatchObject({ state: 'on', control: { kind: 'switch', canChange: true } });
    expect(known.find((r) => r.key === 'payments_tracking')).toMatchObject({ state: 'off', control: { kind: 'switch', canChange: true } });
    expect(known.find((r) => r.key === 'receipt_one_person')).toMatchObject({ state: 'unknown', control: { kind: 'switch', canChange: false }, review: null });
    for (const load of ['error', 'unreadable'] as const) {
      for (const key of DC_KEYS) expect(featureRows(load).rows.find((r) => r.key === key)).toMatchObject({ state: 'unknown', control: { canChange: false }, review: null });
    }
  });

  it('every change of the three switches takes a required reason (money rule family); the shared action still writes the audit row', () => {
    for (const key of DC_KEYS) {
      expect(switchReasonRule(key), key).toBe('required');
      expect(switchFamily(key), key).toBe('finance_mode');
    }
  });

  it('the prefill wording is shorter and speaks of bookings only; the Deals filter words match the list chips', () => {
    expect(SWITCH_WORDS.prefill_auto_fill.title).toBe('Fill new bookings from Bitrix');
    for (const text of [SWITCH_WORDS.prefill_auto_fill.on, SWITCH_WORDS.prefill_auto_fill.off, SWITCH_WORDS.prefill_auto_fill.detail ?? '', SWITCH_WORDS.bitrix_trip_facts_read.off]) {
      expect(text).not.toMatch(/quotation/i);
    }
    expect(SWITCH_WORDS.deals_work_filters.off).toContain('All, Mine and Assigned to you');
    expect(SWITCH_WORDS.deals_work_filters.off).not.toContain('Owned by you');
  });
});

describe('Company and branches', () => {
  it('bill numbers and title; missing GSTIN blocks bill PDFs; no quotations, itineraries or "Not a tax invoice"', () => {
    expect(COMPANY_BILL_ROWS).toEqual([
      { label: 'Bill numbers', value: 'Deal number, service and count, for example 10101-PKG-INV-1' },
      { label: 'Bill title', value: 'Bills are titled Invoice.' },
    ]);
    expect(COMPANY_TEXT.gstinMissing).toBe('Not given yet. Bill PDFs are blocked.');
    for (const text of [...Object.values(COMPANY_TEXT), SETTINGS_TAB_DESCRIPTION.company, SETTINGS_AREA_LINE.company]) {
      expect(text).not.toMatch(/quotation|itinerar|Not a tax invoice/i);
    }
  });
});

describe('Customer messages', () => {
  it('"Refund paid" is not shown or counted in Settings', () => {
    expect(SETTINGS_HIDDEN_MESSAGE_TYPES).toEqual(['refund_paid']);
    expect(SETTINGS_AREA_LINE.messages).not.toMatch(/\bnine\b/i);
  });
});

describe('Imports', () => {
  const access = (roles: string[]) => ({ memberships: roles.map((roleCode) => ({ legalEntityId: 'e0000000-0000-4000-8000-000000000001', roleCode })) }) as unknown as ViewerAccess;

  it('no Rate sheets while rate contracts are hidden; the old address opens the index', () => {
    expect(rateSheetsShown()).toBe(false);
    expect(parseImportKind('rate_sheet')).toBe('index');
    for (const roles of [['super_admin'], ['purchase'], ['accounts', 'purchase']]) {
      const rows = importIndexRows(access(roles));
      expect(rows.map((r) => r.kind), roles.join('+')).not.toContain('rate_sheet');
      for (const r of rows) expect(r.href).not.toContain('rate_sheet');
    }
  });
});

describe('Money rules', () => {
  const v1 = {
    versionNo: 1,
    effectiveAt: '2026-11-01T00:00:00Z',
    receiptMaxPaise: '1000000000',
    cashPayerDayCapPaise: '4999900',
    cashTripCapPaise: '4999900',
    cashDepositDays: 3,
    reconciliationRequired: true,
    reason: 'Initial policy (synthetic).',
    createdByName: null,
    createdAt: '2026-11-01T00:00:00Z',
  };
  const page: FinancePolicyPage = {
    legalEntityId: 'e0000000-0000-4000-8000-000000000001',
    legalEntityName: 'Synthetic Company',
    current: { ...v1, versionNo: 2 },
    scheduled: [],
    history: [v1],
    ceilings: { cashCapCeilingPaise: '19999900', receiptMaxCeilingPaise: '10000000000' },
    canEdit: true,
  };
  const action = async () => ({ status: 'idle' as const });

  it('shows the receipt limit in force; no deposit days, daily count, disclaimer or company accounts link', () => {
    const html = renderToStaticMarkup(createElement(MoneyRulesView, { page, actions: { updatePolicyAction: action } }));
    expect(html).toContain('Largest single receipt');
    expect(html).toContain('₹1,00,00,000.00');
    for (const gone of ['Days to deposit cash', 'Daily cash count', 'deposit within', 'daily count', FINANCE_DISCLAIMER, 'Company accounts', '/app/accounts/destinations']) {
      expect(html, gone).not.toContain(gone);
    }
  });

  it('the policy form no longer asks for deposit days or the daily count, and sends both unchanged', () => {
    const html = renderToStaticMarkup(createElement(PolicyEditForm, { page, action }));
    expect(html).not.toContain('Days to deposit cash');
    expect(html).not.toContain('Daily cash count');
    expect(html).not.toMatch(/type="checkbox"/);
    // Every input the form would post, with the value it starts with.
    const posted = new FormData();
    for (const tag of html.match(/<input[^>]*>/g) ?? []) {
      const name = tag.match(/\sname="([^"]*)"/)?.[1];
      const value = tag.match(/\svalue="([^"]*)"/)?.[1] ?? '';
      if (name) posted.set(name, value.replaceAll('&amp;', '&'));
    }
    expect(posted.get(FINANCE_FIELD.cashDepositDays)).toBe('3');
    expect(posted.get(FINANCE_FIELD.reconciliationRequired)).toBe('true');
    posted.set(FINANCE_FIELD.reason, 'Raise the cash limit per trip (synthetic).');
    const parsed = parsePolicyForm(posted);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && parsed.value.fields).toMatchObject({ receiptMaxPaise: '1000000000', cashDepositDays: 3, reconciliationRequired: true });
    // With the daily count not required today, the form keeps it not required.
    const notRequired = renderToStaticMarkup(createElement(PolicyEditForm, { page: { ...page, current: { ...page.current, reconciliationRequired: false } }, action }));
    expect(notRequired).toMatch(/name="reconciliationRequired" value="false"/);
  });
});
