import type { Metadata } from 'next';
import { SectionTabs } from '@/components/ui/section-tabs';
import { requireStaff } from '@/modules/identity/server/session';
import {
  recordSupplierPaymentAction,
  recordSupplierPaymentsBulkAction,
  uploadPaymentProofAction,
  voidSupplierPaymentAction,
} from '@/modules/payment-approval/server/actions';
import { PA_ACCOUNTS_PATH } from '@/modules/payment-approval/contracts';
import { parseAccountsTab } from '@/modules/payment-approval/forms';
import { assertSupplierPaymentsOpen } from '@/modules/payment-approval/server/gate';
import { loadPaid, loadToPay } from '@/modules/payment-approval/server/queries';
import { todayInIndia } from '@/views/accounts/supplier-kit';
import { SupplierPaymentsPayPage } from '@/views/accounts/supplier-payments-pay';
import { accountsSectionViewer } from '../section-viewer';

export const metadata: Metadata = { title: 'Supplier payments' };

/**
 * Accounts · Supplier payments (issues batch 3, contract 8.3): the payments
 * the branch Manager approved. Tabs To pay and Paid (`?tab=`, server
 * allowlist; the legacy to_approve, to_record, to_verify and all open To
 * pay). The address opens for Accounts while supplier payment approval is On
 * or while an approval request still waits (drain); everyone else gets "not
 * found". The reads return only the viewer's Accounts entities; every
 * recording is checked again by its command. The legacy view
 * (views/accounts/supplier-payments.tsx) is left in place, unused.
 */
export default async function AccountsSupplierPaymentsRoute({ searchParams }: { searchParams: Promise<{ tab?: string | string[] }> }) {
  const staff = await requireStaff();
  await assertSupplierPaymentsOpen(staff);
  const { tab: raw } = await searchParams;
  const tab = parseAccountsTab(raw);
  // The To pay count is shown on both tabs, so To pay is read on both; Paid only on its own tab.
  const [toPay, paid, viewer] = await Promise.all([
    loadToPay(staff),
    tab === 'paid' ? loadPaid(staff) : Promise.resolve(null),
    accountsSectionViewer(staff),
  ]);
  // Lead (contract 9.2): the Accounts section tab strip, as on Customer payments; it renders nothing while
  // the "Supplier payments" section has one tab.
  return (
    <>
      <SectionTabs section="supplier-payments" currentHref={PA_ACCOUNTS_PATH} viewer={viewer} />
      <SupplierPaymentsPayPage
        tab={tab}
        toPay={toPay}
        paid={paid}
        toPayCount={toPay.counts.toPay}
        today={todayInIndia()}
        actions={{
          record: recordSupplierPaymentAction,
          recordBulk: recordSupplierPaymentsBulkAction,
          upload: uploadPaymentProofAction,
          void: voidSupplierPaymentAction,
        }}
      />
    </>
  );
}
