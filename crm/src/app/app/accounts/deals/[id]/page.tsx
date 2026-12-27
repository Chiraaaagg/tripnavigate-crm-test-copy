import type { Metadata } from 'next';
import { WorkErrorBoundary } from '@/components/WorkErrorBoundary';
import { recordCheckedReceiptAction } from '@/modules/finance/server/actions';
import { loadAccountsDealDetail, loadDestinationOptions } from '@/modules/finance/server/queries';
import { linkClaimReceiptAction, markClaimNotReceivedAction, recordCheckedReceiptFromClaimAction } from '@/modules/finance/server/claim-actions';
import { requireStaff } from '@/modules/identity/server/session';
import { loadDealIdProofs } from '@/modules/fulfilment/server/id-proofs';
import { AccountsDealIdProofs } from '@/views/b11/id-proofs-list';
import { billsOpenFor } from '@/modules/customer-documents/server/bills-gate';
import { loadDealBillSummary } from '@/modules/customer-documents/server/official-refs-bills';
import { DealBillsCard } from '@/views/customer-documents/deal-bills-card';
import type { DealBillSummary } from '@/views/customer-documents/bill-types';
import { AccountsDealNotFoundView, accountsDealTabOf, AccountsDealView, FinanceNoAccessView, FinanceUnavailableView } from '@/views/finance-views';
import { FINANCE_ACTIONS, financeRead } from '../../finance-page-support';
import { loadDcAccountsSwitches } from './dc-switches';
import { loadServicePricesCard } from '@/modules/fulfilment/server/service-prices-load';
import { customerDocumentsCard } from '../../acc2-cards';

export const metadata: Metadata = { title: 'Accounts deal' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Accounts view of a Deal (plan T1: own address kept). Declutter DC4
 * (dc4-brief.md): the tabs Package · Receipts · Documents as links (`?tab=`,
 * allowlisted by the view; old values open a sensible tab: `review` Package,
 * `money`, `dues` and `refunds` Receipts; default = the tab of the next
 * action). Only the Documents tab reads more (the traveller ID proofs, once a
 * package is submitted; the bills and Customer documents cards while the
 * Bills area is open). Dues and refunds are closed areas and are not read here. Every read runs under the person's own
 * session and the database decides it.
 *
 * "Record receipt" and the reported payments use the one-step actions
 * (record, upload the proof and check); "Approve package" uses the existing
 * approve action, which marks the billing details as checked while
 * `package_single_approval` is On. With a switch Off the view shows the new
 * action disabled and the database refuses it (`feature_off`).
 */
export default async function AccountsDealPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string | string[] }> }) {
  const [{ id }, { tab }] = await Promise.all([params, searchParams]);
  const staff = await requireStaff();
  if (!UUID.test(id)) return <AccountsDealNotFoundView />;
  const detail = await financeRead(() => loadAccountsDealDetail(staff, id));
  if (!detail.ok) {
    if (detail.code === 'not_authorized') return <FinanceNoAccessView area="accounts" />;
    if (detail.code === 'not_found') return <AccountsDealNotFoundView />;
    return <FinanceUnavailableView code={detail.code} title="Accounts deal" />;
  }
  if (!detail.value) return <AccountsDealNotFoundView />;
  const current = accountsDealTabOf(detail.value, tab).tab;
  // Company accounts for the receipt form ("Record receipt" is at the top of every tab). A refusal is passed
  // on as "could not be loaded" (never as "none set up"); the database rechecks the choice when recording.
  const billsOpen = current === 'documents' ? billsOpenFor(staff) : Promise.resolve(false);
  const [options, idProofs, switches, bills, servicePrices, customerDocs] = await Promise.all([
    financeRead(() => loadDestinationOptions(staff, id)),
    current === 'documents' && detail.value.booking ? loadDealIdProofs(staff, id).catch(() => 'error' as const) : Promise.resolve(null),
    loadDcAccountsSwitches(staff),
    // Issues batch 6 (contract 10.6): the Deal's bills on the Documents tab (null = not for this reader or none to show).
    // Only while Accounts › Bills is open for this person (customer documents On, public.bills_area_open); until
    // then today's tab.
    billsOpen.then((open) => (open ? loadDealBillSummary(staff, id).catch(() => 'error' as const) : null)),
    // Issues batch 6 (contract 10.2): the read-only Price per service table on the Package tab (null for a model 1
    // booking or a failed read, so nothing shows for bookings not priced per service).
    current === 'package' && detail.value.booking ? loadServicePricesCard(staff, id).catch(() => null) : Promise.resolve(null),
    // Review minor 17 (lead decision): the Customer documents card with "Release" beside the Bills card, under the
    // same gate (the Bills area open for this person) and only while customer documents is On for the Deal's company.
    billsOpen.then((open) => (open ? customerDocumentsCard(staff, id, { moneyReader: true, numberPrefix: null, onlyWhenEnabled: true }).catch(() => null) : null)),
  ]);
  const billSummary = bills as DealBillSummary | 'error' | null; // DTO (official-refs-bills) parsed; the view type is its structural twin
  const billsCard = billSummary === 'error' || (billSummary && (billSummary.bills.length > 0 || (billSummary.missing?.length ?? 0) > 0)) ? <DealBillsCard summary={billSummary} /> : null;
  const documentsTab =
    current === 'documents' && (idProofs !== null || billsCard || customerDocs) ? (
      <>
        {idProofs !== null ? <AccountsDealIdProofs state={idProofs} /> : null}
        {billsCard}
        {customerDocs}
      </>
    ) : undefined;
  return (
    <WorkErrorBoundary title="Accounts deal">
      <AccountsDealView
        detail={detail.value}
        actions={FINANCE_ACTIONS}
        recordCheckedAction={recordCheckedReceiptAction}
        switches={switches}
        destinationOptions={options.ok ? options.value : []}
        destinationOptionsUnavailable={!options.ok}
        claimActions={{ record: recordCheckedReceiptFromClaimAction, link: linkClaimReceiptAction, notReceived: markClaimNotReceivedAction }}
        tabParam={tab}
        documents={documentsTab}
        servicePrices={servicePrices}
      />
    </WorkErrorBoundary>
  );
}
