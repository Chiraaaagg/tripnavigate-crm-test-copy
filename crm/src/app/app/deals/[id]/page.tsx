import type { Metadata } from 'next';
import { resendCustomerMessageAction, restartWhatsappAction, sendDealHotelVouchersAction, setDealMessagePrefsAction } from '@/modules/customer-messages/server/actions';
import { loadDealCustomerMessages, loadDealHotelVouchers, loadSalesSendsVoucher } from '@/modules/customer-messages/server/queries';
import { hotelVoucherFileHrefBase } from '@/modules/customer-messages/server/voucher-file';
import { DealCustomerMessagesCard } from '@/views/customer-messages/deal-card';
import { DealHotelVouchersCard } from '@/views/customer-messages/deal-vouchers';
import { isHiddenArea } from '@/app/app/hidden-areas';
import { loadDealBillSummary } from '@/modules/customer-documents/server/official-refs-bills';
import { billsOpenFor } from '@/modules/customer-documents/server/bills-gate';
import { loadDealDocuments as loadCustomerDocuments } from '@/modules/customer-documents/server/queries';
import { customerDocumentsCard } from '@/app/app/accounts/acc2-cards';
import { loadDealCompletion } from '@/modules/deals/server/completion';
import { loadServicePricesCard } from '@/modules/fulfilment/server/service-prices-load';
import { DealBillsCard } from '@/views/customer-documents/deal-bills-card';
import type { DealBillSummary } from '@/views/customer-documents/bill-types';
import { CompletedChip } from '@/views/deal-workspace/completed-chip';
import { openChangeVersionAction, requestAddServiceAction, requestChangeAction, requestRemoveServiceAction, resubmitChangeAction, setBookingChangesAction, setServiceChangesAction, withdrawChangeAction } from '@/modules/booking-changes/server/actions';
import { loadChangeHistory, loadDealChangeRequests } from '@/modules/booking-changes/server/queries';
import { changeHistoryView, dealChangesView } from '@/views/booking-changes/adapt';
import { DealChangesCard, RequestChangeHeaderAction } from '@/views/booking-changes/deal-card';
import { ChangeHistory } from '@/views/booking-changes/history';
import type { ReactNode } from 'react';
import { LiveDealsRefresh } from '@/components/LiveDealsRefresh';
import { getAppConfig } from '@/lib/config';
import { loadDealDocuments } from '@/modules/deals/server/documents';
import { loadDealLeadLink } from '@/modules/deals/server/lead-link';
import { loadDealGoogleReview } from '@/modules/deal-reviews/server/queries';
import { getVisibleDeal, loadBitrixNameLookup } from '@/modules/deals/server/queries';
import {
  bookingEntryHref,
  buildDealWorkspace,
  canListDealMessages,
  canListDealMoney,
  dealTabsFor,
  isDealMoneyReader,
  isDeskOnlyViewer,
  requestedDealTab,
  toDealCheckedReceipts,
  type DealBookingInput,
} from '@/modules/deals/workspace';
import type { DealCheckedReceiptVM } from '@/modules/deals/workspace-contract';
import type { StaffContext } from '@/modules/identity/server/session';
import { loadDealServices, loadWorkflowSettings } from '@/modules/fulfilment/server/intake';
import { loadBookingForDeal } from '@/modules/fulfilment/server/queries';
import { BOOK_NOW_NOT_INSTALLED, loadBookNow } from '@/modules/fulfilment/server/book-now';
import { startBookNowAction } from '@/modules/fulfilment/server/book-now-actions';
import { WorkErrorBoundary } from '@/components/WorkErrorBoundary';
import { requireStaff } from '@/modules/identity/server/session';
import { HotelBookingPanel, HotelBookingUnavailable } from '@/views/booking-views';
import { DealServicesCard, DealServicesEmpty, DealServicesUnavailable, DealServicesUseHeader } from '@/views/deal-services-view';
import { DealNotFoundView } from '@/views/staff-views';
import { DealWorkspaceView } from '@/views/deal-workspace/workspace';
import { OnePersonCheckProvider } from '@/views/b11/book-claims';
import { loadDcAccountsSwitches } from '@/app/app/accounts/deals/[id]/dc-switches';
import { ReportPaymentDialog } from '@/views/deal-workspace/claim-dialog';
import { StateBlock } from '@/components/ui/state-block';
import { attachClaimProofAction, removeClaimProofAction, reportPaymentClaimAction, withdrawPaymentClaimAction } from '@/modules/finance/server/claim-actions';
import { blockingCount } from '@/views/b11/book-fields';
import { StartBookNowForm } from '@/views/b11/book-entry-forms';
import { DealBookingUnavailable, DealBookNowCard, type DealBookNowState } from '@/views/b11/book-views';
import type { BookNowView } from '@/modules/fulfilment/contracts';
import { openTripCancellationAction } from '@/modules/procurement/server/actions';
import { loadDealCancellation } from '@/modules/procurement/server/queries';
import { loadDealPretour } from '@/modules/procurement/server/pretour-queries';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { TripCancellationCard } from '@/views/purchase/trip-cancellation';
import { decideFlightChangeAction, fillTravellerNameAction } from '@/modules/flight/server/actions';
import { loadDealFlightHistory, loadDealFlightSummary } from '@/modules/flight/server/queries';
import { DealFlightCard, DealFlightUnavailable } from '@/views/flight/deal-flight-card';
import { acknowledgeVisaNoticeAction } from '@/modules/visa/server/actions';
import { loadDealVisaHistory, loadDealVisaSummary } from '@/modules/visa/server/queries';
import { DealVisaCard, DealVisaUnavailable } from '@/views/visa/deal-visa-card';

export const metadata: Metadata = { title: 'Deal' };

export default async function DealPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = (await searchParams) ?? {};
  // Allowlist parse only (no authorization): decides which tab-only reads to start early. Retired values
  // map to their new tab (quotations → documents); no tab or an unknown value starts no tab-only read here
  // (the default tab depends on the deal, so its reads start once the deal is known).
  const requestedTab = requestedDealTab(query.tab);
  const staff = await requireStaff();
  const roleCodes = (staff.memberships ?? []).map((m) => m.roleCode);
  // Money fence (build plan section 5): no customer-money read is started for a person who holds only
  // Purchase, Flight or Visa, even though the database would return nothing to them.
  const deskOnly = isDeskOnlyViewer(roleCodes);
  // Every read starts together with the deal read (speed plan C4). All run under the viewer's own
  // session (RLS), are read-only, and their results are used only after the deal is known to be
  // visible. A booking or services read failure must not hide the deal, and must not look like
  // "no booking yet" / "no services yet" (DA-31). Declutter DC1: no quotation or itinerary read on
  // any tab; the Lead link and the Bitrix names are read only for Overview.
  const bookingRead = loadBookingForDeal(staff, id).then(
    (view) => ({ ok: true as const, view }),
    () => ({ ok: false as const }),
  );
  const servicesRead = loadDealServices(staff, id).then(
    (view) => ({ ok: true as const, view }),
    () => ({ ok: false as const }),
  );
  // B1.1 Book now (editors and acceptors only; null for everyone else, 'not_installed' on an older database).
  const bookRead = loadBookNow(staff, id).then(
    (value) => ({ ok: true as const, value }),
    () => ({ ok: false as const }),
  );
  // Issues batch 6 (contract 10.6): "Completed" beside the status, on every tab; started with the deal read like
  // the others (no money in it; never asked for a desk-only viewer). null on any failure: no chip.
  // The chip belongs to the Bills release: it shows only while customer documents (the bills switch) is On for the
  // Deal's company, read from the Deal's own customer documents read (`enabled`, authz.cdoc_enabled; null for anyone
  // who is not Accounts, the branch Manager or the Sales owner). That read is made only for a Deal that is completed,
  // so with every batch 6 switch Off the page looks as it does today.
  const completionRead =
    deskOnly || isHiddenArea('customer_documents')
      ? Promise.resolve(null)
      : loadDealCompletion(staff, id)
          .then(async (c) => (c?.completed && (await loadCustomerDocuments(staff, id))?.enabled === true ? c : null))
          .catch(() => null);
  // Tab-only reads, started early only when the address names the tab (speed plan C4); otherwise started
  // below once the open tab is known. A tab named in the address that turns out to be refused only costs a read.
  const readSettings = () =>
    loadWorkflowSettings(staff).then(
      (s) => s.serviceItemsEnabled,
      () => false,
    );
  const readFlightSummary = () => loadDealFlightSummary(staff, id).catch(() => 'error' as const);
  const readVisaSummary = () => loadDealVisaSummary(staff, id).catch(() => 'error' as const);
  // Overview only: "from lead …" (nothing on any failure; refused for Purchase before any query, lead-link.ts)
  // and the Bitrix stage name (B1-1, switch Off by default; a failure shows the fallback wording).
  const readLeadLink = () => loadDealLeadLink(staff, id).catch(() => null);
  const readNames = () => loadBitrixNameLookup(staff).catch(() => ({ state: 'list_unreadable' as const }));
  // QU5 (contract batch 5, 4.7): the Google review line, Overview only and never for a desk-only viewer
  // (the database returns null to them anyway). null on any failure: the line is not shown.
  const readGoogleReview = () => (deskOnly ? Promise.resolve(null) : loadDealGoogleReview(staff, id).catch(() => null));
  // Overview is the default tab for most viewers, so an address without a tab starts these early too.
  const overviewLikely = requestedTab === null || requestedTab === 'overview';
  const early = {
    leadLink: overviewLikely ? readLeadLink() : null,
    names: overviewLikely ? readNames() : null,
    googleReview: overviewLikely ? readGoogleReview() : null,
    // Services tab only: the "Open intake" secondary link (navigation convenience; the intake route decides).
    settings: requestedTab === 'services' ? readSettings() : null,
    // Documents tab only (B1-2).
    documents: requestedTab === 'documents' ? loadDealDocuments(staff, id) : null,
    // Flight build: the Deal's flight card (Services tab) and flight events (History tab). null = not for
    // this viewer (Purchase, Visa, Flight-only roles); a failed read shows nothing on Services and an error on History.
    flightSummary: requestedTab === 'services' ? readFlightSummary() : null,
    // Visa build (contract 9.3 / 11.2): the visa card and result notices (Services tab).
    visaSummary: requestedTab === 'services' ? readVisaSummary() : null,
    flightHistory: requestedTab === 'history' ? loadDealFlightHistory(staff, id).catch(() => 'error' as const) : null,
    visaHistory: requestedTab === 'history' ? loadDealVisaHistory(staff, id).catch(() => 'error' as const) : null,
  };
  const deal = await getVisibleDeal(staff, id);
  // Same response for "does not exist" and "not yours" so IDs cannot be probed.
  if (!deal) return <DealNotFoundView />;
  const config = getAppConfig();
  const [booking, services, bookResult] = await Promise.all([bookingRead, servicesRead, bookRead]);
  const documentsResult = early.documents ? await early.documents : null;
  const [flightHistory, visaHistory] = await Promise.all([early.flightHistory ?? Promise.resolve(undefined), early.visaHistory ?? Promise.resolve(undefined)]);
  const bookView: BookNowView | null = bookResult.ok && bookResult.value && bookResult.value !== BOOK_NOW_NOT_INSTALLED ? bookResult.value : null;
  const bookFailed = !bookResult.ok;
  const servicesView = services.ok ? services.view : null;
  const bookInput: DealBookingInput['book'] = bookFailed ? { state: 'failed' } : bookView ? { state: 'ok', view: bookView } : { state: 'none' };

  const tabInput = {
    deal,
    tab: query.tab,
    book: bookInput,
    services: services.ok ? { ok: true as const, view: servicesView } : { ok: false as const },
    // Documents tab (B1-2): listed for every Deal reader; the read lists only files the viewer may
    // open. Read only when the tab is open; a database without the read hides the files (never partial).
    documentsAvailable: documentsResult?.state !== 'not_installed',
    // Messages tab: Sales owner, branch Manager, Accounts (never a desk-only viewer); the read decides the rest.
    messagesListed: canListDealMessages(deal.relation, roleCodes),
    // Money tab: price readers only, never a desk-only viewer (declutter DC1: no dues or refunds cards here).
    moneyListed: canListDealMoney(deal, roleCodes),
  };
  // The open tab decides the tab-only reads that were not started early (fewer reads per page).
  const opened = dealTabsFor(tabInput).current;
  const [leadLink, names, receipts, googleReview] = await Promise.all([
    opened === 'overview' ? (early.leadLink ?? readLeadLink()) : Promise.resolve(null),
    opened === 'overview' ? (early.names ?? readNames()) : Promise.resolve(undefined),
    // Receipts are read only once the Money tab is known to be listed for this viewer (never started early:
    // a viewer without the price, such as a branch Manager through deal.read, must not cause the read).
    opened === 'money' && !deskOnly && tabInput.moneyListed ? loadDealCheckedReceipts(staff, deal.id) : Promise.resolve(undefined),
    opened === 'overview' ? (early.googleReview ?? readGoogleReview()) : Promise.resolve(null),
  ]);

  // View models only: BookNowView and DealDetail stay on the server.
  const workspace = buildDealWorkspace({
    ...tabInput,
    dealId: deal.id,
    legacyBooking: booking.ok ? { ok: true, exists: booking.view !== null } : { ok: false },
    leadLink,
    names,
    flightHistory,
    visaHistory,
    ...(documentsResult && documentsResult.state !== 'not_installed'
      ? { documents: documentsResult.state === 'ok' ? documentsResult.files : ('error' as const) }
      : {}),
    ...(receipts !== undefined ? { receipts } : {}),
  });
  // QU5: the key is left out when the read returned null (contract 4.7).
  if (workspace.overview && googleReview) workspace.overview = { ...workspace.overview, googleReview };
  const current = workspace.current;
  // People who may read customer money on this Deal; a failed changes or messages read shows its error card
  // only to them (review item 16). Purchase, Flight and Visa see nothing about customer money.
  const moneyReader = isDealMoneyReader(deal.relation, roleCodes);

  const bookHref = `/app/deals/${deal.id}/book`;
  // An open draft links straight to its step, so the form loads once (workspace.ts); anything else to the overview.
  const openBookingHref = bookingEntryHref(deal.id, bookView);
  const startForm =
    workspace.header.primary?.kind === 'start_booking' ? (
      <StartBookNowForm dealId={deal.id} action={startBookNowAction} continueHref={`${bookHref}/travellers`} label="Start booking" />
    ) : undefined;

  let servicesTab: ReactNode;
  if (current === 'services') {
    const [serviceItemsEnabled, flightSummary, visaSummary, pretour] = await Promise.all([
      early.settings ?? readSettings(),
      early.flightSummary ?? readFlightSummary(),
      early.visaSummary ?? readVisaSummary(),
      // Issues batch 2 (PU2, item 21; contract 5.5): pre-tour check lines under hotel and transfer services. Only the
      // Deal's Sales person and branch Manager get rows (the database decides); a desk-only viewer is not asked.
      deskOnly ? Promise.resolve([]) : loadDealPretour(staff, deal.id),
    ]);
    // Visa build: the desk task page opens for Visa role holders and the branch Manager (visa_workspace decides);
    // read only where a card needs it, as canOpenFlightWorkspace is.
    const canOpenVisaDesk = () => roleCodes.some((r) => r === 'visa' || r === 'manager');
    const packageVersion = servicesView?.version?.serviceType === 'package';
    // Editors get the link while the switch is on; every booking reader keeps it for a package
    // version (the intake screen is where its proof, selling total and readiness live; review E8).
    const legacyIntakeHref = servicesView && (packageVersion || (serviceItemsEnabled && servicesView.canEdit)) ? `/app/deals/${deal.id}/intake` : null;
    const bookState = bookView ? dealBookState(bookView) : null;
    const intakeHref = bookState || bookFailed ? null : legacyIntakeHref;
    // Accounts phase 3 (contract 10.5 R-G1, R-G4; screen 15.10): changes after a supplier confirmed and their
    // history. Sales owner, branch Manager and Accounts read; Purchase, Flight and Visa would get null, so the
    // reads are not started for a desk-only viewer (no card).
    const [dealChanges, changeHistory] = deskOnly
      ? ([null, null] as const)
      : await Promise.all([loadDealChangeRequests(staff, deal.id).catch(() => 'error' as const), loadChangeHistory(staff, deal.id).catch(() => 'error' as const)]);
    const changeViewer = roleCodes.includes('accounts') ? 'accounts' : roleCodes.includes('manager') ? 'manager' : 'sales';
    const changeActions =
      changeViewer === 'accounts'
        ? null
        : {
            create: requestChangeAction as unknown as DecisionAction,
            createAdd: requestAddServiceAction as unknown as DecisionAction,
            createRemove: requestRemoveServiceAction as unknown as DecisionAction,
            resubmit: resubmitChangeAction as unknown as DecisionAction,
            withdraw: withdrawChangeAction as unknown as DecisionAction,
            openVersion: openChangeVersionAction as unknown as DecisionAction,
          };
    // R2 (SL-8): "Request a change" in the Services sold header when that card is shown.
    const changesView = dealChanges && dealChanges !== 'error' ? dealChangesView(dealChanges) : null;
    const askInServicesHeader = Boolean(servicesView) && Boolean(changesView?.canRequest);
    // A failed Book now read is "could not be loaded", never the legacy hotel panel. view null: the
    // viewer has no booking view (for example Purchase): no panel. A package version is worked on
    // the intake screen: the legacy hotel panel stays only for hotel versions.
    // One primary action (lead ruling 3): when the header already carries the booking action, the
    // Book now card (whose start form and Continue/Fix/View links duplicate it) is not rendered.
    const headerHasBookingAction = headerBookingActionKinds.has(workspace.header.primary?.kind ?? '');
    const panel = bookFailed ? (
      <DealBookingUnavailable />
    ) : bookState ? (
      headerHasBookingAction ? null : <DealBookNowCard state={bookState} bookHref={openBookingHref} actionVariant="secondary" />
    ) : !booking.ok ? (
      <HotelBookingUnavailable />
    ) : booking.view && !packageVersion ? (
      <WorkErrorBoundary title="Hotel booking">
        <HotelBookingPanel booking={booking.view} />
      </WorkErrorBoundary>
    ) : null;
    const servicesCard = !services.ok ? (
      <DealServicesUnavailable />
    ) : servicesView ? (
      <DealServicesCard
        services={servicesView}
        intakeHref={bookState ? openBookingHref : intakeHref}
        linkLabel={bookState ? 'Open the booking' : undefined}
        canOpenFlightWorkspace={roleCodes.some((r) => r === 'flight' || r === 'manager')}
        canOpenVisaDesk={canOpenVisaDesk()}
        packageApprovalPending={packageApprovalPending(bookView)}
        pretour={pretour}
        headerAction={askInServicesHeader && changesView ? <RequestChangeHeaderAction changes={changesView} actions={changeActions} /> : undefined}
      />
    ) : null;
    // Flight build (contract 11.2): current flights, the approval card for the decider, e-ticket links. No fares.
    const flightCard =
      flightSummary === 'error' ? (
        <DealFlightUnavailable />
      ) : flightSummary && flightSummary.flights.length > 0 ? (
        <DealFlightCard
          summary={flightSummary}
          dealId={deal.id}
          actions={{ decideChange: decideFlightChangeAction as unknown as DecisionAction, fillName: fillTravellerNameAction as unknown as DecisionAction }}
          eTicketBase="/app/flight/e-tickets"
          viewerIsSalesOwner={deal.relation === 'owner'}
        />
      ) : null;
    const visaCard =
      visaSummary === 'error' ? (
        <DealVisaUnavailable />
      ) : visaSummary && (visaSummary.tasks.length > 0 || visaSummary.notices.length > 0) ? (
        <DealVisaCard
          summary={visaSummary}
          dealId={deal.id}
          actions={{ ackNotice: acknowledgeVisaNoticeAction as unknown as DecisionAction }}
          canOpenTasks={canOpenVisaDesk()}
        />
      ) : null;
    const changesCard =
      dealChanges === null || (dealChanges === 'error' && !moneyReader) ? null : (
        <DealChangesCard
          changes={changesView ?? 'error'}
          viewer={changeViewer}
          actions={changeActions}
          askInServicesHeader={askInServicesHeader}
          editHref={() => openBookingHref}
          // Super Admins switch both features (the setters refuse anyone else).
          switches={
            roleCodes.includes('super_admin')
              ? { setChanges: setBookingChangesAction as unknown as DecisionAction, setServiceChanges: setServiceChangesAction as unknown as DecisionAction }
              : null
          }
        />
      );
    const historyCard =
      changeHistory === null || (changeHistory !== 'error' && changeHistory.versions.length <= 1 && changeHistory.confirmations.length === 0) || (changeHistory === 'error' && !moneyReader) ? null : (
        <ChangeHistory history={changeHistory === 'error' ? 'error' : changeHistoryView(changeHistory)} viewer={changeViewer} />
      );
    // Never a blank tab: when neither the booking card nor the services card applies, show one
    // empty state (D-12). When the header carries the booking action, say where it is instead.
    servicesTab =
      panel || servicesCard || flightCard || visaCard || changesCard ? (
        <>
          {panel}
          {flightCard}
          {visaCard}
          {servicesCard}
          {changesCard}
          {historyCard}
        </>
      ) : headerHasBookingAction ? (
        <DealServicesUseHeader primaryLabel={workspace.header.primary?.label ?? ''} />
      ) : (
        <DealServicesEmpty />
      );
    // Purchase build (owner decision 4): the branch Manager's "Trip cancelled". Shown only when the
    // database says this viewer may open it or a cancellation exists; a failed read shows nothing.
    const cancellation = await loadDealCancellation(staff, deal.id).catch(() => null);
    if (cancellation && (cancellation.canOpen || cancellation.cancellation)) {
      servicesTab = (
        <>
          {servicesTab}
          <TripCancellationCard dealId={deal.id} summary={cancellation} action={openTripCancellationAction as unknown as DecisionAction} />
        </>
      );
    }
  }

  // Money tab (declutter DC1: booking total and plan, payments, receipts checked by Accounts; no dues, Tally
  // invoice references or refunds). Listed for price readers only, never for Purchase, Flight or Visa;
  // deskOnly is checked again on purpose. The tab body is the workspace money model (no route-placed card).
  let reportPayment: ReactNode;
  if (current === 'money' && !deskOnly) {
    // "Tell Accounts about a payment": the existing Book now claim panel in a dialog, for price readers the
    // claims read lets report (deal_payment_claims; canReport). The same server actions as Book now.
    const claims = bookView?.claims;
    reportPayment = workspace.money && claims?.canReport ? (
      <ReportPaymentDialog
        dealId={deal.id}
        claims={claims}
        reportAction={reportPaymentClaimAction}
        withdrawAction={withdrawPaymentClaimAction}
        attachProofAction={attachClaimProofAction}
        removeProofAction={removeClaimProofAction}
      />
    ) : undefined;
  }

  // Documents tab (declutter DC1): the file list only (workspace.documents). The Customer documents,
  // Quotations, Referral drafts and Branded itineraries cards left the Deal page; `?tab=quotations` still opens here.

  // Messages tab (R2, new): the customer messages card (Accounts phase 3, contract 5.10 R-A1, screen 15.2,
  // LD9). Listed only for the Sales owner, branch Manager and Accounts; the read still decides (null = none).
  let messagesTab: ReactNode;
  if (current === 'messages' && !deskOnly) {
    const customerMessages = await loadDealCustomerMessages(staff, deal.id).catch(() => 'error' as const);
    messagesTab =
      customerMessages === null || (customerMessages === 'error' && !moneyReader) ? (
        <StateBlock kind="empty" title="No customer messages to show" text="Messages to the customer on this deal are shown to its Sales owner, the branch Manager and Accounts." />
      ) : (
        <DealCustomerMessagesCard
          data={customerMessages}
          actions={{
            setPrefs: setDealMessagePrefsAction as unknown as DecisionAction,
            resend: resendCustomerMessageAction as unknown as DecisionAction,
            restartWhatsapp: restartWhatsappAction as unknown as DecisionAction,
          }}
        />
      );
  }

  const completion = await completionRead;
  // Issues batch 6 (contract 10.2): the price per service table on the Money tab, for customer-money readers only
  // (model 2 bookings; null for model 1, so nothing shows while service_prices was never used).
  const servicePrices = current === 'money' && moneyReader && !deskOnly ? await loadServicePricesCard(staff, deal.id).catch(() => null) : null;
  // Issues batch 6 (contract 10.3, 10.6): the Hotel vouchers and Bills cards under the Documents tab's file list,
  // for customer-money readers only. With every batch 6 switch Off nothing here shows: the vouchers card hides while
  // its switch is Off, the bills read is not made while the Bills area is hidden, and a Deal with no bill has no card.
  // A failed read shows its error card only while the feature is On (the voucher switch; the Bills area for this
  // person), so a passing failure with the switches Off draws nothing new (review minor 12).
  let documentsExtra: ReactNode;
  if (current === 'documents' && moneyReader && !deskOnly) {
    const [vouchersRead, billsRead, customerDocs] = await Promise.all([
      loadDealHotelVouchers(staff, deal.id).catch(() => 'error' as const),
      isHiddenArea('customer_documents') ? Promise.resolve(null) : loadDealBillSummary(staff, deal.id).catch(() => 'error' as const),
      // Review minor 17 (lead decision): the Customer documents card with "Release" (manual release, unchanged), beside
      // the Bills card, only while the Bills area is open for this person (Accounts, branch Manager; never Sales) and
      // customer documents is On for the Deal's company. Off: no read beyond the gate, nothing shown.
      billsOpenFor(staff).then((open) =>
        open
          ? customerDocumentsCard(staff, deal.id, { moneyReader, numberPrefix: deal.source?.sourceDealId ?? deal.reference, onlyWhenEnabled: true }).catch(() => null)
          : null,
      ),
    ]);
    const [vouchers, bills] = await Promise.all([
      vouchersRead === 'error' ? loadSalesSendsVoucher(staff).then((on) => (on ? vouchersRead : null)) : Promise.resolve(vouchersRead),
      billsRead === 'error' ? billsOpenFor(staff).then((open) => (open ? billsRead : null)) : Promise.resolve(billsRead),
    ]);
    const billSummary = bills as DealBillSummary | 'error' | null;
    const vouchersCard =
      vouchers === null || (vouchers !== 'error' && !vouchers.switchOn) ? null : (
        <DealHotelVouchersCard
          dealId={deal.id}
          data={vouchers}
          action={sendDealHotelVouchersAction as unknown as DecisionAction}
          fileHrefBase={hotelVoucherFileHrefBase(deal.id)}
        />
      );
    const billsCard =
      billSummary === null || (billSummary !== 'error' && billSummary.bills.length === 0) ? null : <DealBillsCard summary={billSummary} />;
    documentsExtra = vouchersCard || billsCard || customerDocs ? (
      <>
        {vouchersCard}
        {billsCard}
        {customerDocs}
      </>
    ) : undefined;
  }

  const view = (
    <DealWorkspaceView
      workspace={workspace}
      startBookingForm={startForm}
      servicesTab={servicesTab}
      reportPayment={reportPayment}
      messagesTab={messagesTab}
      completedChip={<CompletedChip completion={completion} />}
      servicePrices={servicePrices}
      documentsExtra={documentsExtra}
      live={<LiveDealsRefresh supabaseUrl={config.supabaseUrl} supabasePublishableKey={config.supabasePublishableKey} dealId={deal.id} />}
    />
  );
  // Declutter: the reported-payment words follow receipt_one_person. Read only on the two tabs that show
  // them (Money with its claim dialog, and History), and only for a customer-money reader: no extra read on
  // the other tabs, and nothing about receipts reaches Purchase, Flight or Visa. A failed read keeps the
  // words as before.
  if (!moneyReader || deskOnly || (current !== 'money' && current !== 'history')) return view;
  const { receiptOnePerson } = await loadDcAccountsSwitches(staff);
  return <OnePersonCheckProvider value={receiptOnePerson}>{view}</OnePersonCheckProvider>;
}

/** Header primaries that the Book now card would repeat or contradict (start, Continue, Review, Fix, View). */
const headerBookingActionKinds = new Set<string>(['start_booking', 'continue_booking', 'review_and_submit', 'fix_and_send_again', 'view_booking']);

/**
 * "Package approval: Waiting for package approval" on the Services tab (build contract section 5: shown only while
 * the go-ahead is pending). Sales has no go-ahead read, so it is derived from the Book now read: a submitted version
 * whose Accounts review is still pending. Viewers without the Book now read (Purchase, Flight, Visa) see no row.
 */
function packageApprovalPending(view: BookNowView | null): boolean {
  return view?.version?.status === 'confirmed' && view.accountsReview?.status === 'pending';
}

const FUNCTION_MISSING = new Set(['PGRST202', '42883']);
type Rpc = { rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { code?: string } | null }> };

/**
 * Declutter DC1: public.deal_checked_receipts (20261214000250) under the viewer's own session. undefined = no
 * section (refused with 42501, or a database without the read); 'error' = the list could not be loaded.
 */
async function loadDealCheckedReceipts(staff: Pick<StaffContext, 'supabase'>, dealId: string): Promise<DealCheckedReceiptVM[] | 'error' | undefined> {
  try {
    const { data, error } = await (staff.supabase as unknown as Rpc).rpc('deal_checked_receipts', { p_deal_id: dealId });
    if (error) return error.code === '42501' || FUNCTION_MISSING.has(error.code ?? '') ? undefined : 'error';
    return toDealCheckedReceipts(data);
  } catch {
    return 'error';
  }
}

/**
 * The Book now card for this Deal on the Services and tasks tab, or null when
 * the legacy hotel panel stays (a B1 hotel version, or Book now switched off
 * with nothing started).
 */
function dealBookState(view: BookNowView): DealBookNowState | null {
  const v = view.version;
  if (v?.serviceType === 'hotel') return null;
  if (!v && !view.serviceItemsEnabled) return null;
  if (view.dealNotActive) return { kind: 'lost', hasBooking: Boolean(v) };
  if (!v) return { kind: 'not_started', canStart: view.canEdit, waitsForWon: Boolean(view.stage && !view.stage.isTriggerStage) };
  if (v.status === 'draft') return { kind: 'draft', savedAt: v.savedAt, savedByName: v.savedByName, needCount: blockingCount(view.checklist), revision: Boolean(v.revisesVersionId) };
  return { kind: 'submitted', reviewStatus: view.accountsReview?.status ?? null };
}
