import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flightRows, type HomeRoles, supplierMoneyRows, visaRows } from '@/views/home-view';

/*
 * Speed work (1 January 2027): Home asks only for the desk counts it can show.
 * For every combination of roles, the rows built from what Home passes on are
 * the rows built from all the counts. Synthetic data only.
 */

const money = { purchaseTasksNotTaken: 1, purchaseWaitingForGoAhead: 2, purchaseCostsWaitingForManager: 3, managerApprovals: 4, requestsToApprove: 5 };
const flight = { flightDealsNotTaken: 1, flightDealsMine: 2, flightBookingChanged: 3, flightChangesDecided: 4, flightTravellersNamed: 5, flightReadyToFinish: 6, salesFlightChangesToDecide: 7, salesTravellersToName: 8 };
const visa = new Proxy({} as Record<string, unknown>, { get: (_t, key) => (typeof key === 'string' && !key.endsWith('Id') ? 2 : null) });
const loads = { money: vi.fn(async () => money), flight: vi.fn(async () => flight), visa: vi.fn(async () => visa) };
let roleCodes: string[] = [];

vi.mock('@/modules/identity/server/session', () => ({
  requireStaff: async () => ({
    userId: 'u1',
    displayName: 'Synthetic',
    memberships: roleCodes.map((roleCode) => ({ legalEntityId: 'e1', branchId: 'b1', roleCode })),
    access: { userId: 'u1', memberships: roleCodes.map((roleCode) => ({ legalEntityId: 'e1', branchId: 'b1', roleCode })), rolePermissions: [], grants: [] },
    supabase: {},
  }),
}));
vi.mock('@/modules/finance/server/queries', () => ({ financeEnabledEntityIds: async () => [] }));
vi.mock('@/modules/fulfilment/server/counts', () => ({ loadMyWorkCounts: async () => null }));
vi.mock('@/modules/fulfilment/server/workflow-settings', () => ({ loadWorkflowSettings: async () => null }));
vi.mock('@/modules/approvals/server/queries', () => ({ loadManagerApprovalCounts: async () => null }));
vi.mock('@/modules/supplier-money/server/queries', () => ({ loadSupplierMoneyHomeCounts: () => loads.money() }));
vi.mock('@/modules/flight/server/queries', () => ({ loadFlightHomeCounts: () => loads.flight() }));
vi.mock('@/modules/visa/server/queries', () => ({ loadVisaHomeCounts: () => loads.visa() }));
vi.mock('@/modules/procurement/server/booking-change-actions', () => ({ loadPurchaseHomeCounts: async () => null }));
vi.mock('@/modules/payment-approval/server/queries', () => ({ loadSupplierPaymentCounts: async () => null }));
vi.mock('@/modules/notices/server/queries', () => ({ loadNoticeCounts: async () => null }));
vi.mock('@/app/app/shell-permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/app/shell-permissions')>()),
  loadBillsFlag: async () => false,
  loadSupplierPaymentsFlag: async () => false,
}));

const { default: HomePage } = await import('@/app/app/page');
const ROLES = ['sales', 'manager', 'purchase', 'flight', 'visa', 'accounts', 'super_admin'];

beforeEach(() => vi.clearAllMocks());

describe('Home reads only the desk counts it can show', () => {
  it('the same rows as with every count, for all 128 combinations of roles', async () => {
    for (let mask = 0; mask < 2 ** ROLES.length; mask += 1) {
      roleCodes = ROLES.filter((_, i) => mask & (2 ** i));
      const { props } = (await HomePage()) as ReactElement<{ roles: HomeRoles; supplierMoney: typeof money | null; flight: typeof flight | null; visa: typeof visa | null }>;
      const at = roleCodes.join('+') || 'no role';
      expect(props.supplierMoney ? supplierMoneyRows(props.supplierMoney as never, props.roles) : [], at).toEqual(supplierMoneyRows(money as never, props.roles));
      expect(flightRows(props.flight as never, null, props.roles), at).toEqual(flightRows(flight as never, null, props.roles));
      expect(visaRows(props.visa as never, props.roles), at).toEqual(visaRows(visa as never, props.roles));
    }
  });

  it.each([
    [['super_admin'], [0, 0, 0]],
    [['accounts'], [0, 0, 0]],
    [['purchase'], [1, 0, 0]],
    [['flight'], [0, 1, 0]],
    [['visa'], [0, 0, 1]],
    [['sales'], [0, 1, 1]],
    [['manager'], [1, 1, 1]],
    [['purchase', 'visa'], [1, 0, 1]],
  ])('%j asks for supplier money, flight, visa: %j', async (roles, asked) => {
    roleCodes = roles;
    await HomePage();
    expect([loads.money.mock.calls.length, loads.flight.mock.calls.length, loads.visa.mock.calls.length]).toEqual(asked);
  });
});
