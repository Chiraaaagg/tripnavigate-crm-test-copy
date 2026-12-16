import { ClipboardCheck, HandCoins, Undo2 } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PA_ACCOUNTS_PATH, PA_BANK_TO_CHECK_ID, PA_HOME_TEXT, paTaskHref, type SupplierPaymentCounts } from '@/modules/payment-approval/contracts';
import { HOME_ROW_LABEL, homeRowButtonText, supplierPaymentRows } from '@/views/home-rows';
import { HomeView, NO_HOME_ROLES } from '@/views/home-view';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';

/*
 * Payment approval (issues batch 3, contract 8.6 and 9.2, lead): Home rows
 * from supplier_payment_counts(). Accounts: "Supplier payments to pay" and
 * "Supplier bank details to check"; Purchase: "Payment requests returned to
 * you", opening the oldest returned request's task. Rows show only while the
 * area is open and only above zero. Synthetic counts only.
 */

const ICONS = { toPay: HandCoins, bank: ClipboardCheck, returned: Undo2 };
const TASK = 'c0000000-0000-4000-8000-000000000101';
const COUNTS: SupplierPaymentCounts = {
  approvalOn: true,
  open: true,
  accountsToPay: 4,
  accountsBankToCheck: 1,
  purchaseReturned: 2,
  purchaseReturnedTaskId: TASK,
  managerToApprove: null,
};

describe('supplierPaymentRows', () => {
  it('Accounts: to pay and bank details to check, with the contract words and addresses', () => {
    const rows = supplierPaymentRows(COUNTS, { purchase: false, accounts: true }, ICONS);
    expect(rows.map((r) => [r.key, r.label, r.count, r.href])).toEqual([
      ['accountsToPay', PA_HOME_TEXT.accountsToPay, 4, PA_ACCOUNTS_PATH],
      ['accountsBankToCheck', PA_HOME_TEXT.accountsBank, 1, `${PA_ACCOUNTS_PATH}#${PA_BANK_TO_CHECK_ID}`],
    ]);
    expect(HOME_ROW_LABEL.accountsToPay).toBe('Supplier payments to pay');
    expect(homeRowButtonText(rows[0]!)).toBe('Pay 4 payments');
  });

  it('Purchase: returned requests open the oldest returned task', () => {
    const rows = supplierPaymentRows(COUNTS, { purchase: true, accounts: false }, ICONS);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: 'purchaseReturned', label: PA_HOME_TEXT.purchaseReturned, count: 2, href: paTaskHref(TASK) });
    expect(homeRowButtonText(rows[0]!)).toBe(PA_HOME_TEXT.purchaseReturnedButton);
  });

  it('nothing while the area is closed, for a failed read, for zero or for a count not meant for the person', () => {
    expect(supplierPaymentRows({ ...COUNTS, open: false }, { purchase: true, accounts: true }, ICONS)).toEqual([]);
    expect(supplierPaymentRows(null, { purchase: true, accounts: true }, ICONS)).toEqual([]);
    expect(supplierPaymentRows(undefined, { purchase: true, accounts: true }, ICONS)).toEqual([]);
    expect(supplierPaymentRows({ ...COUNTS, accountsToPay: 0, accountsBankToCheck: null, purchaseReturned: 0 }, { purchase: true, accounts: true }, ICONS)).toEqual([]);
    expect(supplierPaymentRows({ ...COUNTS, purchaseReturnedTaskId: null }, { purchase: true, accounts: false }, ICONS)).toEqual([]);
    expect(supplierPaymentRows(COUNTS, { purchase: false, accounts: false }, ICONS)).toEqual([]);
  });

  it('no row label carries an em dash', () => {
    for (const key of ['accountsToPay', 'accountsBankToCheck', 'purchaseReturned'] as const) expect(HOME_ROW_LABEL[key]).not.toContain('—');
  });
});

describe('HomeView', () => {
  it('shows the Accounts rows from the supplierPayments prop', () => {
    const myWork: MyWorkCounts = { waitingForMe: 0, returnedToMe: 0, missingDetails: 0, intakeNeeded: 0, receiptsToVerify: null, requestsToApprove: null };
    const html = renderToStaticMarkup(
      createElement(HomeView, { displayName: 'Synthetic Accounts', roles: { ...NO_HOME_ROLES, accounts: true }, myWork, supplierPayments: COUNTS }),
    );
    expect(html).toContain(PA_HOME_TEXT.accountsToPay);
    expect(html).toContain(`href="${PA_ACCOUNTS_PATH}"`);
  });
});
