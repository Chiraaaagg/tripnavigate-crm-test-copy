/**
 * Declutter DC0: the closed addresses walked by tests/e2e/dc-hidden-routes.e2e.ts
 * (gallery) and tests/e2e/dc-hidden-routes.real.e2e.ts (real stack), one per
 * closed page and route handler of build contract section 2.1. Dynamic
 * segments hold a synthetic id that matches no record.
 */

const ID = '00000000-0000-4000-8000-00000000dc00';

/** Every closed page (contract 2.1, "Pages"). */
export const CLOSED_PAGES = [
  '/app/quotations',
  '/app/quotations/new',
  `/app/quotations/${ID}`,
  `/app/quotations/${ID}/preview`,
  `/app/quotations/drafts/${ID}`,
  '/app/itineraries',
  '/app/itineraries/new',
  `/app/itineraries/${ID}`,
  `/app/itineraries/${ID}/preview`,
  '/app/accounts/dues',
  '/app/accounts/refunds',
  '/app/accounts/small-balances',
  '/app/accounts/small-balances/monthly',
  '/app/accounts/customers',
  `/app/accounts/customers/${ID}`,
  '/app/accounts/go-ahead',
  '/app/accounts/supplier-invoices',
  '/app/accounts/funding',
  '/app/accounts/expenses',
  '/app/accounts/cash',
  '/app/accounts/destinations',
  '/app/accounts/records',
  '/app/accounts/documents',
  '/app/accounts/tally',
  `/app/accounts/tally/exports/${ID}/left-out`,
  `/app/accounts/tally/matches/${ID}`,
  '/app/purchase/payments',
  '/app/purchase/rate-contracts',
  `/app/purchase/rate-contracts/${ID}`,
  '/app/purchase/rate-contracts/import',
  '/app/admin/accounts',
  '/app/admin/accounts/tally-mapping',
] as const;

/** Every closed route handler (contract 2.1): files, exports and the old customer document PDF. */
export const CLOSED_FILES = [
  `/app/accounts/tally/exports/${ID}/csv`,
  `/app/accounts/tally/exports/${ID}/xml`,
  `/app/accounts/refunds/evidence/${ID}`,
  `/app/accounts/customers/${ID}/files/${ID}`,
  `/app/purchase/rate-contracts/files/${ID}`,
  `/app/quotations/evidence/${ID}`,
  `/app/itineraries/rendered/${ID}`,
  `/app/itineraries/sources/${ID}`,
  `/app/deals/${ID}/documents/${ID}/pdf`,
] as const;

/**
 * Payment approval (batch 3, contract 7.4): no longer statically hidden. Their own gate
 * (assertSupplierPaymentsOpen) answers "not found" to everyone who may not use Accounts, and to Accounts
 * too while the switch is Off and no request waits.
 */
export const SWITCH_GATED_PAGES = ['/app/accounts/supplier-payments'] as const;
export const SWITCH_GATED_FILES = [`/app/accounts/supplier-payments/files/${ID}`, '/app/accounts/supplier-payments/export'] as const;

/** Addresses kept open on purpose, with the roles that open them (contract 2.1 and section 3). */
export const KEPT_OPEN = [
  { path: '/app', roles: ['sales', 'accA', 'manager', 'purchase', 'flight', 'visa'] },
  { path: '/app/deals', roles: ['sales', 'accA', 'manager', 'purchase', 'flight', 'visa'] },
  { path: '/app/accounts', roles: ['accA'] },
  { path: '/app/accounts/claims', roles: ['accA'] },
  { path: '/app/approvals', roles: ['manager'] },
  { path: '/app/purchase', roles: ['purchase', 'manager'] },
  { path: '/app/flight', roles: ['flight', 'manager'] },
  { path: '/app/visa', roles: ['visa', 'manager'] },
] as const;
