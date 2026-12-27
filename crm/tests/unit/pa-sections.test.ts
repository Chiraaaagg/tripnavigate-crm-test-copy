import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { menuCountReads, menuCountsFrom, type MenuCountRoles } from '@/app/app/sections';
import { SectionTabs } from '@/components/ui/section-tabs';
import { PA_ACCOUNTS_PATH, type SupplierPaymentCounts } from '@/modules/payment-approval/contracts';
import { ACCOUNTS_SECTION_KEYS, RETIRED_ACCOUNTS_SECTIONS, accountsSection, accountsSectionsFor } from '@/views/accounts-desk/sections';

/*
 * Payment approval (issues batch 3, contract 7.1 and 9.2, lead): Accounts gets
 * a third section "Supplier payments" with one tab, shown only while the page
 * is open for the person (canSeeSupplierPayments: may use Accounts and
 * supplier_payment_counts().open). Its menu count is accountsToPay, for
 * Accounts only. Synthetic counts only.
 */

const ROLES: MenuCountRoles = { bookings: false, purchase: false, flight: false, visa: false, accounts: false, branchManager: false };
const COUNTS: SupplierPaymentCounts = {
  approvalOn: true,
  open: true,
  accountsToPay: 3,
  accountsBankToCheck: 2,
  purchaseReturned: null,
  purchaseReturnedTaskId: null,
  managerToApprove: null,
};

describe('Accounts sections', () => {
  it('Supplier payments is the third section (issues batch 6 adds Bills after it), with one tab to the Accounts page', () => {
    expect(ACCOUNTS_SECTION_KEYS).toEqual(['to-check', 'customer-payments', 'supplier-payments', 'bills']);
    const section = accountsSection('supplier-payments');
    expect(section.label).toBe('Supplier payments');
    expect(section.tabs.map((t) => [t.href, t.label])).toEqual([[PA_ACCOUNTS_PATH, 'Supplier payments']]);
  });

  it('shown only to a person who may use Accounts while the page is open for them', () => {
    const keys = (v: Parameters<typeof accountsSectionsFor>[0]) => accountsSectionsFor(v).map((s) => s.key);
    expect(keys({ canUseAccounts: true })).not.toContain('supplier-payments');
    expect(keys({ canUseAccounts: true, canSeeSupplierPayments: false })).not.toContain('supplier-payments');
    expect(keys({ canSeeSupplierPayments: true })).not.toContain('supplier-payments');
    expect(keys({ canUseAccounts: true, canSeeSupplierPayments: true })).toContain('supplier-payments');
  });

  it('the retired Money out section no longer lists the page', () => {
    const moneyOut = RETIRED_ACCOUNTS_SECTIONS.find((s) => s.key === 'money-out')!;
    expect(moneyOut.tabs.map((t) => t.href)).not.toContain(PA_ACCOUNTS_PATH);
  });

  it('a one-tab section draws no strip', () => {
    const html = renderToStaticMarkup(
      createElement(SectionTabs, { section: 'supplier-payments', currentHref: PA_ACCOUNTS_PATH, viewer: { canUseAccounts: true, canSeeSupplierPayments: true } }),
    );
    expect(html).toBe('');
  });
});

describe('menu count', () => {
  it('Accounts reads supplier_payment_counts; nobody else does', () => {
    expect(menuCountReads({ ...ROLES, accounts: true }).supplierPayments).toBe(true);
    for (const role of ['bookings', 'purchase', 'flight', 'visa', 'branchManager'] as const) {
      expect(menuCountReads({ ...ROLES, [role]: true }).supplierPayments, role).toBe(false);
    }
  });

  it('counts the approved payments Accounts still has to pay; a failed read is unknown, never 0', () => {
    expect(menuCountsFrom({ supplierPayments: COUNTS }, { ...ROLES, accounts: true })[PA_ACCOUNTS_PATH]).toBe(3);
    expect(menuCountsFrom({ supplierPayments: 'failed' }, { ...ROLES, accounts: true })[PA_ACCOUNTS_PATH]).toBe('unknown');
    expect(menuCountsFrom({ supplierPayments: { ...COUNTS, accountsToPay: null } }, { ...ROLES, accounts: true })[PA_ACCOUNTS_PATH]).toBeUndefined();
    // Not for this person: no count even when a value is passed.
    expect(menuCountsFrom({ supplierPayments: COUNTS }, { ...ROLES, purchase: true })[PA_ACCOUNTS_PATH]).toBeUndefined();
    expect(menuCountsFrom({}, { ...ROLES, accounts: true })[PA_ACCOUNTS_PATH]).toBeUndefined();
  });
});
