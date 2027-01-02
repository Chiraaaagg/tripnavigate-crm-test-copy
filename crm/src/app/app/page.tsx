import type { Metadata } from 'next';
import { financeEnabledEntityIds } from '@/modules/finance/server/queries';
import { loadMyWorkCounts } from '@/modules/fulfilment/server/counts';
import { loadWorkflowSettings } from '@/modules/fulfilment/server/workflow-settings';
import { loadManagerApprovalCounts } from '@/modules/approvals/server/queries';
import { requireStaff } from '@/modules/identity/server/session';
import { loadSupplierMoneyHomeCounts } from '@/modules/supplier-money/server/queries';
import { loadFlightHomeCounts } from '@/modules/flight/server/queries';
import { loadVisaHomeCounts } from '@/modules/visa/server/queries';
import { loadPurchaseHomeCounts } from '@/modules/procurement/server/booking-change-actions';
import { loadSupplierPaymentCounts } from '@/modules/payment-approval/server/queries';
import { loadNoticeCounts } from '@/modules/notices/server/queries';
import { HomeView } from '@/views/home-view';
import type { SectionsViewer } from './sections';
import { accountsDeskLinks, homeWorkRoles, loadBillsFlag, loadSupplierPaymentsFlag, readsSupplierPaymentCounts, shellPermissions } from './shell-permissions';

export const metadata: Metadata = { title: 'Home' };

export default async function HomePage() {
  const staff = await requireStaff();
  // financeEnabledEntityIds and requireStaff are request-cached: the layout already ran them.
  // B1: the "My work" counts are read together; null (read failed) shows "counts unavailable".
  // Direction A R0: the same reads as before, shown as "What needs you"; no new read.
  // Purchase build: supplier-money and go-ahead counts; a failed read only hides those rows.
  // Flight build: flight_home_counts (personal Flight rows, Sales flight decisions); a failed read hides them.
  // Visa build: visa_home_counts (Visa desk rows, Sales owner's visa results); a failed read hides them.
  // UX redesign R2 (SL-19, DM-18): the "Your deals" counts are no longer shown, so countMyDeals is not read here.
  // Deals work filters (switch deals_work_filters): Sales and Managers read the switches so their
  // rows can open the filtered Deals list; a failed read keeps today's links (switch treated as off).
  const salesOrManager = staff.memberships.some((m) => m.roleCode === 'sales' || m.roleCode === 'manager');
  const manager = staff.memberships.some((m) => m.roleCode === 'manager');
  // Speed work (1 January 2027): Home reads only the desk counts it can show this person (the same role rules as
  // home-view.tsx supplierMoneyRows, flightRows and visaRows, over all the roles they hold). my_work_counts is read
  // for everyone, because its failure shows "counts unavailable" to everyone. The counts the menu also needs are
  // request-cached, so the frame and Home share one read.
  const holds = (code: string) => staff.memberships.some((m) => m.roleCode === code);
  // Declutter (DC5): the Manager's approvals count comes from the narrowed approvals read, the same number as the
  // Approvals page and menu. A refusal or failed read gives null, and Home falls back to the old count.
  // Issues batch 5 (QU5, contract 4.2): the Notices row from notice_unread_count; a failed read gives null (no row).
  const [financeEntities, myWork, supplierMoney, flight, visa, purchaseChanges, workflow, approvals, notices] = await Promise.all([
    financeEnabledEntityIds(staff),
    loadMyWorkCounts(staff).catch(() => null),
    holds('purchase') || manager ? loadSupplierMoneyHomeCounts(staff).catch(() => null) : Promise.resolve(null),
    holds('flight') || salesOrManager ? loadFlightHomeCounts(staff).catch(() => null) : Promise.resolve(null),
    holds('visa') || salesOrManager ? loadVisaHomeCounts(staff).catch(() => null) : Promise.resolve(null),
    // Accounts phase (contract 8.5, 11.8): "Bookings changed on your tasks" (Purchase only; null hides it).
    holds('purchase') ? loadPurchaseHomeCounts().catch(() => null) : Promise.resolve(null),
    salesOrManager ? loadWorkflowSettings(staff).catch(() => null) : Promise.resolve(null),
    manager ? loadManagerApprovalCounts(staff).catch(() => null) : Promise.resolve(null),
    loadNoticeCounts(staff).catch(() => null),
  ]);
  const allowed = shellPermissions(staff, financeEntities);
  // Payment approval (batch 3, contract 9.2): supplier_payment_counts for Accounts and Purchase (cached per request:
  // the frame read it for the menu); a failed read hides the rows.
  const [supplierPayments, canSeeSupplierPayments, canSeeBills] = await Promise.all([
    readsSupplierPaymentCounts(staff, financeEntities) ? loadSupplierPaymentCounts(staff).catch(() => null) : Promise.resolve(null),
    loadSupplierPaymentsFlag(staff, financeEntities),
    // Issues batch 6: the Bills link (public.bills_area_open, cached per request: the frame read it for the menu).
    loadBillsFlag(staff, financeEntities),
  ]);
  // UX redesign R2: the same menu flags the frame uses (layout.tsx), so Home offers only addresses the menu offers
  // (sections.ts mayOpenAddress). Navigation convenience only; every page still decides access on its own.
  // QU5 (contract 4.3): the staff frame always has a notices config (the bell shows on every page), so Notices opens.
  const sections: SectionsViewer = { ...allowed, ...accountsDeskLinks(staff, financeEntities), canSeeSupplierPayments, canSeeBills, canSeeNotices: true };
  return (
    <HomeView
      displayName={staff.displayName}
      canUseAccounts={allowed.canUseAccounts}
      // Declutter: Quotations are a hidden area, so Home has no quotation rows (build contract section 4).
      roles={homeWorkRoles(staff, financeEntities)}
      myWork={myWork}
      supplierMoney={supplierMoney}
      managerApprovalsTotal={approvals?.total ?? null}
      supplierPayments={supplierPayments}
      flight={flight}
      visa={visa}
      purchaseChanges={purchaseChanges}
      sections={sections}
      noticesUnread={notices?.unreadCount ?? null}
      dealsWork={workflow ? { on: workflow.dealsWorkFilters === true, intakePrompt: workflow.intakePromptEnabled } : null}
      // Echo L10: with no work role (Super Admin) the one primary opens Settings work, not an empty Deals list.
      // Batch 4 (Echo-B L6): only a tab this person may open (the Bitrix connection page refuses Purchase holders).
      adminPrimary={
        allowed.canOpenBitrixConnection
          ? { href: '/app/admin/integration', label: 'Open Bitrix connection' }
          : allowed.canAdministerStaff
            ? { href: '/app/admin/staff', label: 'Open Staff' }
            : undefined
      }
    />
  );
}
