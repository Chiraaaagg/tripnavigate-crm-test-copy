import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { isHiddenAddress } from '@/app/app/hidden-areas';
import { SectionTabs } from '@/components/ui/section-tabs';
import {
  ACCOUNTS_SECTIONS,
  ACCOUNTS_SECTION_KEYS,
  RETIRED_ACCOUNTS_SECTIONS,
  accountsSection,
  accountsSectionCount,
  accountsSectionHref,
  accountsSectionOf,
  accountsSectionsFor,
  accountsTabOf,
  type AccountsSectionViewer,
} from '@/views/accounts-desk/sections';
import type { ShellViewer } from '@/views/StaffShell';
import { legacyMenuHrefs } from './helpers/legacy-menu';

/**
 * D5: the Accounts sections (src/views/accounts-desk/sections.ts). Every tab
 * address exists as a page, and for every combination of the menu flags a
 * person sees exactly the Accounts addresses the menu gave them before the R1
 * regrouping (legacyMenuHrefs, a frozen copy of the old navItemsFor) less the
 * hidden areas, so the sections add no access rule.
 *
 * Declutter (build contract section 3, owner 3 December 2026): two sections
 * remain, Packages to approve and Customer payments. The five removed
 * sections keep their frozen tab lists in RETIRED_ACCOUNTS_SECTIONS for the
 * strips of the hidden pages only; every one of their tabs is a hidden area.
 * Issues batch 6 (contract section 9): "Bills" (/app/accounts/documents) is
 * open again as its own section, for Accounts and the branch Manager, only
 * while customer documents is On for their company (canSeeBills).
 */

const app = join(resolve(dirname(fileURLToPath(import.meta.url)), '../..'), 'src/app');
const FLAGS = ['canUseAccounts', 'canCheckCustomers', 'canSeeAccountsDesk', 'canSeeBranchMoney', 'canSeeOwnDues', 'canSeeSupplierPayments', 'canSeeBills'] as const;

function combinations(): AccountsSectionViewer[] {
  const out: AccountsSectionViewer[] = [];
  for (let mask = 0; mask < 2 ** FLAGS.length; mask += 1) {
    out.push(Object.fromEntries(FLAGS.map((f, i) => [f, Boolean(mask & (1 << i))])) as AccountsSectionViewer);
  }
  return out;
}

const shell = (v: AccountsSectionViewer, extra: Partial<ShellViewer> = {}): ShellViewer => ({
  displayName: 'Sample Person',
  primaryRole: 'Accounts',
  primaryBranch: 'Jodhpur',
  canAdministerStaff: false,
  canManageGrants: false,
  ...v,
  ...extra,
});

/**
 * The menu before R1: its Accounts addresses (the Accounts group and the Sales "Dues" link) less the hidden areas.
 * Payment approval (batch 3): Supplier payments is open again, but only while canSeeSupplierPayments (counts.open).
 * Issues batch 6: Bills (/app/accounts/documents) is open again, but only while canSeeBills (bills_area_open).
 */
function menuAccountsHrefs(viewer: ShellViewer): string[] {
  return legacyMenuHrefs(viewer)
    .filter((href) => href.startsWith('/app/accounts') && !isHiddenAddress(href))
    .filter((href) => href !== '/app/accounts/supplier-payments' || !!viewer.canSeeSupplierPayments)
    .filter((href) => href !== '/app/accounts/documents' || !!viewer.canSeeBills)
    .sort();
}

describe('Accounts sections', () => {
  it('are the two declutter sections plus Supplier payments (batch 3) and Bills (batch 6), in order', () => {
    expect(ACCOUNTS_SECTIONS.map((s) => [s.key, s.label, s.tabs.map((t) => [t.href, t.label])])).toEqual([
      ['to-check', 'Packages to approve', [['/app/accounts', 'Packages to approve']]],
      ['customer-payments', 'Customer payments', [['/app/accounts/claims', 'Customer payments']]],
      ['supplier-payments', 'Supplier payments', [['/app/accounts/supplier-payments', 'Supplier payments']]],
      ['bills', 'Bills', [['/app/accounts/documents', 'Bills']]],
    ]);
    expect(ACCOUNTS_SECTION_KEYS).toEqual(['to-check', 'customer-payments', 'supplier-payments', 'bills']);
  });

  it('keep the removed sections only for the hidden pages, and every one of their tabs is a hidden area', () => {
    expect(RETIRED_ACCOUNTS_SECTIONS.map((s) => s.key)).toEqual(['money-in', 'money-out', 'cash-bank', 'records', 'tally']);
    for (const s of RETIRED_ACCOUNTS_SECTIONS) for (const t of s.tabs) expect(isHiddenAddress(t.href), t.href).toBe(true);
    for (const s of ACCOUNTS_SECTIONS) for (const t of s.tabs) expect(isHiddenAddress(t.href), t.href).toBe(false);
  });

  it('use every tab address once, and every address is an existing page', () => {
    const hrefs = [...ACCOUNTS_SECTIONS, ...RETIRED_ACCOUNTS_SECTIONS].flatMap((s) => s.tabs.map((t) => t.href));
    expect(new Set(hrefs).size).toBe(hrefs.length);
    for (const href of hrefs) {
      expect(href).toMatch(/^\/app\/accounts(\/[a-z-]+)*$/);
      const page = join(app, href.replace(/^\/app/, 'app'), 'page.tsx');
      expect(existsSync(page), `${href} has a page at ${page}`).toBe(true);
    }
  });

  it.each(combinations().map((v) => [FLAGS.filter((f) => v[f]).join('+') || 'no flags', v] as const))(
    'show %s exactly the open Accounts links of today’s menu',
    (_name, viewer) => {
      const fromSections = accountsSectionsFor(viewer).flatMap((s) => s.tabs.map((t) => t.href)).sort();
      expect(fromSections).toEqual(menuAccountsHrefs(shell(viewer)));
      // Holding Purchase tasks changes only the Rate contracts link, which is not in a section.
      expect(fromSections).toEqual(menuAccountsHrefs(shell(viewer, { canSeePurchaseTasks: true })));
      for (const s of accountsSectionsFor(viewer)) expect(s.tabs.length).toBeGreaterThan(0);
    },
  );

  it('give no section to a Sales person with own dues, a branch Manager or a Customers checker alone (all hidden); Bills only while it is open (batch 6)', () => {
    expect(accountsSectionsFor({ canSeeOwnDues: true })).toEqual([]);
    // Issues batch 6: Bills shows only while customer documents is On for their company (canSeeBills).
    expect(accountsSectionsFor({ canSeeBranchMoney: true })).toEqual([]);
    expect(accountsSectionsFor({ canSeeAccountsDesk: true })).toEqual([]);
    expect(accountsSectionsFor({ canSeeBranchMoney: true, canSeeBills: true }).map((s) => s.key)).toEqual(['bills']);
    expect(accountsSectionsFor({ canSeeAccountsDesk: true, canSeeBills: true }).map((s) => s.key)).toEqual(['bills']);
    expect(accountsSectionsFor({ canSeeOwnDues: true, canSeeBills: true })).toEqual([]);
    expect(accountsSectionsFor({ canCheckCustomers: true })).toEqual([]);
    expect(accountsSectionsFor({ canUseAccounts: true }).map((s) => s.key)).toEqual(['to-check', 'customer-payments']);
    expect(accountsSectionsFor({ canSeeSupplierPayments: true })).toEqual([]);
    expect(accountsSectionsFor({ canUseAccounts: true, canSeeSupplierPayments: true }).map((s) => s.key)).toEqual([
      'to-check',
      'customer-payments',
      'supplier-payments',
    ]);
  });

  it('find the section and tab of an address, including sub-pages and query strings', () => {
    expect(accountsTabOf('/app/accounts')?.tab.label).toBe('Packages to approve');
    expect(accountsTabOf('/app/accounts?filter=all')?.tab.label).toBe('Packages to approve');
    expect(accountsTabOf('/app/accounts/claims?status=reported')?.tab.label).toBe('Customer payments');
    // Issues batch 6: the Pilot check page sits under Bills.
    expect(accountsTabOf('/app/accounts/documents/pilot')?.section.key).toBe('bills');
    expect(accountsTabOf('/app/accounts/small-balances/monthly', RETIRED_ACCOUNTS_SECTIONS)?.section.key).toBe('money-in');
    expect(accountsTabOf('/app/accounts/tally/exports/x/left-out', RETIRED_ACCOUNTS_SECTIONS)?.section.key).toBe('tally');
    // The Accounts view of a Deal has its own record tabs; it falls under Packages to approve by address only.
    expect(accountsSectionOf('/app/accounts/deals/BX-1')?.key).toBe('to-check');
    expect(accountsSectionOf('/app/deals')).toBeNull();
  });

  it('count a section as the sum of its tabs, "unknown" only when nothing could be counted', () => {
    const out = accountsSection('money-out');
    expect(accountsSectionCount(out, {})).toBeNull();
    expect(accountsSectionCount(out, { '/app/accounts/go-ahead': 2, '/app/accounts/funding': 3 })).toBe(5);
    expect(accountsSectionCount(out, { '/app/accounts/go-ahead': 2, '/app/accounts/funding': 'unknown' })).toBe(2);
    expect(accountsSectionCount(out, { '/app/accounts/funding': 'unknown' })).toBe('unknown');
  });

  it('open the first tab with something waiting, otherwise the first tab', () => {
    const out = accountsSection('money-out');
    expect(accountsSectionHref(out, {})).toBe('/app/accounts/go-ahead');
    expect(accountsSectionHref(out, { '/app/accounts/go-ahead': 0, '/app/accounts/funding': 4 })).toBe('/app/accounts/funding');
    expect(accountsSectionHref(out, { '/app/accounts/go-ahead': 'unknown' })).toBe('/app/accounts/go-ahead');
  });
});

describe('<SectionTabs>', () => {
  const accounts: AccountsSectionViewer = { canUseAccounts: true, canCheckCustomers: true, canSeeAccountsDesk: true };
  const html = (props: Parameters<typeof SectionTabs>[0]) => renderToStaticMarkup(createElement(SectionTabs, props));

  it('renders the visible tabs as links, the current one with aria-current, counts with words', () => {
    // Batch 3: Supplier payments left the retired Money out list (it is its own section now): four tabs.
    const out = html({ section: 'money-out', currentHref: '/app/accounts/supplier-invoices?page=2', viewer: accounts, counts: { '/app/accounts/supplier-invoices': 5, '/app/accounts/funding': 'unknown' } });
    expect(out).toContain('aria-label="Money out sections"');
    expect(out.match(/<a /g)).toHaveLength(4);
    expect(out).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/app\/accounts\/supplier-invoices"|<a[^>]*href="\/app\/accounts\/supplier-invoices"[^>]*aria-current="page"/);
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
    expect(out).toContain('<span class="sr-only">, </span>5');
    expect(out).toContain('count not known');
    expect(out).not.toMatch(/\sstyle="/);
  });

  it('shows nothing for the one-tab sections', () => {
    expect(html({ section: 'to-check', currentHref: '/app/accounts', viewer: accounts })).toBe('');
    expect(html({ section: 'customer-payments', currentHref: '/app/accounts/claims', viewer: accounts })).toBe('');
    expect(html({ section: 'supplier-payments', currentHref: '/app/accounts/supplier-payments', viewer: { ...accounts, canSeeSupplierPayments: true } })).toBe('');
    expect(html({ section: 'bills', currentHref: '/app/accounts/documents', viewer: accounts })).toBe('');
  });

  it('shows only the tabs the viewer may open, and nothing for a one-tab section', () => {
    const manager = html({ section: 'money-in', currentHref: '/app/accounts/dues', viewer: { canSeeBranchMoney: true } });
    expect(manager).not.toContain('/app/accounts/refunds');
    expect(manager).toContain('/app/accounts/small-balances');
    expect(html({ section: 'tally', currentHref: '/app/accounts/tally', viewer: accounts })).toBe('');
    expect(html({ section: 'money-in', currentHref: '/app/accounts/dues', viewer: { canSeeOwnDues: true } })).toBe('');
  });
});
