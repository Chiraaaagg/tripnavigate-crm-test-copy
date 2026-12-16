import type { ShellViewer } from '@/views/StaffShell';

/*
 * D5: the Accounts sections. One list, lead-owned, read by the menu (R1) and
 * by the section tab strip on each Accounts page (ui/section-tabs.tsx).
 *
 * Declutter (build contract section 3, owner 3 December 2026): Accounts keeps
 * two links, "Packages to approve" (/app/accounts) and "Customer payments"
 * (/app/accounts/claims), each its own section with one tab, for the
 * Accounts role. The other sections (Money in, Money out, Cash and bank,
 * Records, Tally) and the Customers tab are hidden areas
 * (src/app/app/hidden-areas.ts): they are no longer in ACCOUNTS_SECTIONS, so
 * the menu never offers them. The hidden pages are kept (code stays, only
 * the gate closes them), so their own tab strips keep the frozen tab lists
 * in RETIRED_ACCOUNTS_SECTIONS; nobody can open those pages while the areas
 * are closed.
 *
 * Every tab is an address that exists today; no page moves and no address
 * changes. Navigation only; every page, command and database policy still
 * decides access on its own. tests/unit/acc-sections.test.ts proves it.
 *
 * Payment approval (batch 3, owner 16 December 2026): a third section,
 * "Supplier payments" (/app/accounts/supplier-payments), for Accounts while
 * the area is open (canSeeSupplierPayments); it leaves the retired Money out
 * list. tests/unit/pa-sections.test.ts proves it.
 *
 * Issues batch 6 (contract section 9; bl-brief item 8): the Customer
 * documents address (/app/accounts/documents) is open again as "Bills", its
 * own section with one tab, for Accounts and, read only, the branch Manager
 * (the same rule as the old Customer documents link). It leaves the retired
 * Money in list. The section shows only while customer documents (Settings ›
 * Accounts) is On for a company where the person reads bills (canSeeBills,
 * public.bills_area_open), so with the switch Off the menu is as before.
 */

export type AccountsSectionKey = 'to-check' | 'customer-payments' | 'supplier-payments' | 'bills';

/** Sections removed by the declutter; hidden pages still name them. They have no tabs. */
export type RetiredAccountsSectionKey = 'money-in' | 'money-out' | 'cash-bank' | 'records' | 'tally';

/** The menu flags a tab depends on (the same names as ShellViewer). */
export type AccountsSectionViewer = Pick<
  ShellViewer,
  'canUseAccounts' | 'canCheckCustomers' | 'canSeeAccountsDesk' | 'canSeeBranchMoney' | 'canSeeOwnDues' | 'canSeeSupplierPayments' | 'canSeeBills'
>;

export interface AccountsTab {
  href: string;
  label: string;
  /** The same rule as the matching menu link in navItemsFor(). */
  visible: (v: AccountsSectionViewer) => boolean;
}

export interface AccountsSection {
  key: AccountsSectionKey | RetiredAccountsSectionKey;
  label: string;
  tabs: AccountsTab[];
}

const accounts = (v: AccountsSectionViewer) => !!v.canUseAccounts;
const desk = (v: AccountsSectionViewer) => !!v.canSeeAccountsDesk;
// navItemsFor: the Manager's view-only links appear only when the desk links do not.
const deskOrBranch = (v: AccountsSectionViewer) => !!v.canSeeAccountsDesk || !!v.canSeeBranchMoney;

export const ACCOUNTS_SECTIONS: ReadonlyArray<AccountsSection & { key: AccountsSectionKey }> = [
  {
    key: 'to-check',
    label: 'Packages to approve',
    tabs: [{ href: '/app/accounts', label: 'Packages to approve', visible: accounts }],
  },
  {
    key: 'customer-payments',
    label: 'Customer payments',
    tabs: [{ href: '/app/accounts/claims', label: 'Customer payments', visible: accounts }],
  },
  // Payment approval (batch 3, contract 9.2): open to Accounts while supplier payment approval is On or a
  // request is still waiting or approved (supplier_payment_counts().open); the page gate decides again.
  {
    key: 'supplier-payments',
    label: 'Supplier payments',
    tabs: [
      {
        href: '/app/accounts/supplier-payments',
        label: 'Supplier payments',
        visible: (v) => !!v.canUseAccounts && !!v.canSeeSupplierPayments,
      },
    ],
  },
  // Issues batch 6 (contract section 9): Accounts › Bills; the branch Manager reads it (bills_by_deal decides again).
  // Only while customer documents is On for their company (canSeeBills, public.bills_area_open).
  {
    key: 'bills',
    label: 'Bills',
    tabs: [{ href: '/app/accounts/documents', label: 'Bills', visible: (v) => deskOrBranch(v) && !!v.canSeeBills }],
  },
];

/**
 * The sections removed by the declutter, exactly as they were, for the tab
 * strips of the hidden pages only. Never read by the menu.
 */
export const RETIRED_ACCOUNTS_SECTIONS: ReadonlyArray<AccountsSection & { key: RetiredAccountsSectionKey }> = [
  {
    key: 'money-in',
    label: 'Money in',
    tabs: [
      { href: '/app/accounts/dues', label: 'Dues', visible: (v) => deskOrBranch(v) || !!v.canSeeOwnDues },
      // Issues batch 6: /app/accounts/documents moved to the open "Bills" section above.
      { href: '/app/accounts/refunds', label: 'Refunds', visible: desk },
      { href: '/app/accounts/small-balances', label: 'Small balances', visible: deskOrBranch },
    ],
  },
  {
    key: 'money-out',
    label: 'Money out',
    tabs: [
      { href: '/app/accounts/go-ahead', label: 'Hotel go-ahead', visible: accounts },
      { href: '/app/accounts/supplier-invoices', label: 'Supplier invoices', visible: accounts },
      { href: '/app/accounts/funding', label: 'Company funding', visible: accounts },
      { href: '/app/accounts/expenses', label: 'Department costs', visible: accounts },
    ],
  },
  {
    key: 'cash-bank',
    label: 'Cash and bank',
    tabs: [
      { href: '/app/accounts/cash', label: 'Branch cash', visible: accounts },
      { href: '/app/accounts/destinations', label: 'Company accounts', visible: accounts },
    ],
  },
  {
    key: 'records',
    label: 'Records',
    tabs: [{ href: '/app/accounts/records', label: 'Documents and money', visible: deskOrBranch }],
  },
  {
    key: 'tally',
    label: 'Tally',
    tabs: [{ href: '/app/accounts/tally', label: 'Tally', visible: desk }],
  },
];

export const ACCOUNTS_SECTION_KEYS = ACCOUNTS_SECTIONS.map((s) => s.key);

/** Counts per tab address: a number, 'unknown' when it could not be read, absent when the page has no count. */
export type AccountsCounts = Readonly<Partial<Record<string, number | 'unknown'>>>;

/** The sections this person may open, each with only their tabs; sections with no tab are left out. */
export function accountsSectionsFor(viewer: AccountsSectionViewer): Array<AccountsSection & { key: AccountsSectionKey }> {
  return ACCOUNTS_SECTIONS.map((s) => ({ ...s, tabs: s.tabs.filter((t) => t.visible(viewer)) })).filter((s) => s.tabs.length > 0);
}

/** A section by key; a retired key gives its frozen tab list (hidden pages only). */
export function accountsSection(key: AccountsSectionKey | RetiredAccountsSectionKey): AccountsSection {
  return [...ACCOUNTS_SECTIONS, ...RETIRED_ACCOUNTS_SECTIONS].find((s) => s.key === key)!;
}

const pathOf = (href: string) => href.split(/[?#]/)[0]!.replace(/\/+$/, '') || '/';

/** The tab an address belongs to: the longest tab path equal to it or above it ("/app/accounts/customers/C-1" → Customers). */
export function accountsTabOf(href: string, sections: readonly AccountsSection[] = ACCOUNTS_SECTIONS): { section: AccountsSection; tab: AccountsTab } | null {
  const path = pathOf(href);
  let best: { section: AccountsSection; tab: AccountsTab } | null = null;
  for (const section of sections) {
    for (const tab of section.tabs) {
      if ((path === tab.href || path.startsWith(`${tab.href}/`)) && (!best || tab.href.length > best.tab.href.length)) best = { section, tab };
    }
  }
  return best;
}

/** The section holding an address ("/app/accounts/deals/BX-1" → To check, by address; "/app/deals" → null). */
export function accountsSectionOf(href: string): AccountsSection | null {
  return accountsTabOf(href)?.section ?? null;
}

/** Menu badge for a section: the sum of its tabs' counts; 'unknown' when no tab could be counted; null when none has a count. */
export function accountsSectionCount(section: AccountsSection, counts: AccountsCounts): number | 'unknown' | null {
  const values = section.tabs.map((t) => counts[t.href]).filter((c) => c !== undefined);
  if (values.length === 0) return null;
  const known = values.filter((c): c is number => typeof c === 'number');
  if (known.length === 0) return 'unknown';
  return known.reduce((a, n) => a + n, 0);
}

/** Where the section's menu link goes: its first tab with something waiting, otherwise its first tab. */
export function accountsSectionHref(section: AccountsSection, counts: AccountsCounts): string {
  const waiting = section.tabs.find((t) => {
    const c = counts[t.href];
    return typeof c === 'number' && c > 0;
  });
  return (waiting ?? section.tabs[0]!).href;
}
