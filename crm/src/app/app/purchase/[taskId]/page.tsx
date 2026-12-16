import type { Metadata } from 'next';
import { WorkErrorBoundary } from '@/components/WorkErrorBoundary';
import { Notice } from '@/components/ui/notice';
import { loadDepartmentWorkForm } from '@/modules/fulfilment/server/department';
import { loadTaskIdProofs } from '@/modules/fulfilment/server/id-proofs';
import { loadPurchaseQueue, loadPurchaseTask } from '@/modules/fulfilment/server/queries';
import { loadTaskHistory } from '@/modules/fulfilment/server/task-history';
import { searchHotelsAction } from '@/modules/hotels/server/hotel-actions';
import { requireStaff } from '@/modules/identity/server/session';
import {
  addQuoteAction,
  proposeCostAction,
  recordRateRequestAction,
  sendBookingRequestAction,
  sendCancellationChargesAction,
  setCancellationChargeAction,
} from '@/modules/procurement/server/actions';
import { loadPurchaseWorkspace } from '@/modules/procurement/server/queries';
import { reconfirmPretourAction, savePretourDriverAction } from '@/modules/procurement/server/pretour-actions';
import { loadPretour } from '@/modules/procurement/server/pretour-queries';
import { SUPPLIER_EMAIL_FROM } from '@/lib/email/supplier-email';
import { acknowledgeBookingChangeAction, loadPurchaseBookingChange } from '@/modules/procurement/server/booking-change-actions';
import { BookingChangeBanner } from '@/views/purchase/booking-change-banner';
import { SERVICE_TYPE_LABEL, type PurchaseWorkspaceView } from '@/modules/procurement/contracts';
import { latestCostVersionNo } from '@/modules/procurement/dto';
import { paymentsMadeBadge } from '@/modules/payments-made/forms';
import { recordPaymentMadeAction, uploadPaymentMadeProofAction, voidPaymentMadeAction } from '@/modules/payments-made/server/actions';
import { loadPaymentsMadeForTask } from '@/modules/payments-made/server/queries';
import { askPaymentAction, cancelPaymentRequestAction, resubmitPaymentAction } from '@/modules/payment-approval/server/actions';
import { loadTaskPaymentRequests } from '@/modules/payment-approval/server/queries';
import { PaymentRequestsCard } from '@/views/purchase/payment-requests';
import type { PaymentRequestActions } from '@/views/purchase/payment-request-form';
import { historyTabFor, taskTabsFor } from '@/modules/settings/contracts';
import { uploadSupplierDocumentAction, uploadSupplierMoneyFileAction } from '@/modules/supplier-money/server/actions';
import { loadPaymentContext } from '@/modules/supplier-money/server/queries';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { TravellerIdProofsCard } from '@/views/b11/id-proofs-list';
import { PaymentsMadeCard, type PaymentMadePayeeOption, type PaymentsMadeActions } from '@/views/department/payments-made';
import { defaultTaskTab, taskTabFor } from '@/views/department/task-default-tab';
import { toTaskHistoryVM } from '@/views/department/task-history-vm';
import { SupplierDocumentsSection } from '@/views/purchase/supplier-documents';
import { PretourCard, type PretourActions } from '@/views/purchase/pretour-card';
import { purchaseNextText, PurchaseWorkTab, WorkStack, type PurchaseServiceTab, type PurchaseWorkActions } from '@/views/purchase/work-tab';
import { PurchaseTaskNotFoundView, PurchaseTaskPage } from '@/views/purchase-views';
import { UploadPurchaseFileForm } from '@/views/procurement-forms';

import { approveReconfirmOverBudgetAction, recordReconfirmAction, refuseReconfirmAction } from '@/modules/booking-changes/server/actions';
import { loadTaskReconfirmation } from '@/modules/booking-changes/server/queries';
import { markVoucherReadyAction, uploadCustomerVoucherAction } from '@/modules/customer-messages/server/actions';
import { loadSalesSendsVoucher, loadTaskCustomerFiles, loadVouchersHeldForSales } from '@/modules/customer-messages/server/queries';
import { lookupRateContractAction } from '@/modules/rate-contracts/server/actions';
import { loadRateContractsState } from '@/modules/rate-contracts/server/queries';
import { taskReconfirmationView } from '@/views/booking-changes/adapt';
import { ReconfirmPanel } from '@/views/booking-changes/reconfirm-panel';
import type { ProofOption } from '@/views/booking-changes/types';
import { CustomerVoucherPanel } from '@/views/customer-messages/task-panels';
import type { TaskCustomerMessageStatus as VoucherStatusView, VoucherFile } from '@/views/customer-messages/types';
import type { RawRateLookupAction } from '@/views/rate-contracts/offer-block';
import { isHiddenArea } from '@/app/app/hidden-areas';

export const metadata: Metadata = { title: 'Purchase task' };

const act = (a: unknown) => a as DecisionAction;

/** Real server actions for the Work and Files tabs (the preview gallery passes stubs instead). */
const WORK_ACTIONS: PurchaseWorkActions = {
  addRate: act(addQuoteAction),
  useFinalRate: act(proposeCostAction),
  rateRequest: act(recordRateRequestAction),
  bookingRequest: act(sendBookingRequestAction),
  cancellationCharge: act(setCancellationChargeAction),
  sendCharges: act(sendCancellationChargesAction),
  // Credit notes on the cancellation charge form (supplier-money uploads stay open in DC3).
  uploadSupplierFile: act(uploadSupplierMoneyFileAction),
  // Accounts phase 2 (contract 13.4): the rate form's hotel picker searches the hotel list.
  searchHotels: searchHotelsAction,
};

/** Issues batch 2 (PU2, item 21): the pre-tour check card's two commands. The database decides who may save. */
const PRETOUR_ACTIONS: PretourActions = {
  reconfirm: act(reconfirmPretourAction),
  saveDriver: act(savePretourDriverAction),
};

/** Payments made (declutter DC3): record, cancel an entry, upload a proof file. The database decides every rule. */
const PAYMENTS_MADE_ACTIONS: PaymentsMadeActions = {
  upload: act(uploadPaymentMadeProofAction),
  record: act(recordPaymentMadeAction),
  void: act(voidPaymentMadeAction),
};

/**
 * Payment approval (batch 3, contract 8.1): ask for a payment, send a returned one again, cancel a waiting one.
 * The supplier's bill goes through the open supplier-money upload (kind proforma). The database decides every rule.
 */
const PAYMENT_REQUEST_ACTIONS: PaymentRequestActions = {
  upload: act(uploadSupplierMoneyFileAction),
  ask: act(askPaymentAction),
  resubmit: act(resubmitPaymentAction),
  cancel: act(cancelPaymentRequestAction),
};

/**
 * Purchase task (PU-02, DA-16; Purchase build 2 Nov 2026; declutter DC3):
 * Details · Work · Files · History, as links (`?tab=`, server allowlist).
 * Tabs come only from what the database returned for this viewer: Sales or
 * Accounts (status only) get no tab bar and no Work, Files or History data.
 * Only the open tab's extra data is read. Payments made come from the
 * payments-made read (no selling price, margin or customer payment); invoices
 * and credit notes from the supplier-money read (purchase_payment_context).
 */
export default async function PurchaseTaskRoute({ params, searchParams }: { params: Promise<{ taskId: string }>; searchParams: Promise<{ tab?: string | string[] }> }) {
  const [{ taskId }, { tab }] = await Promise.all([params, searchParams]);
  const staff = await requireStaff();
  const task = await loadPurchaseTask(staff, taskId);
  if (!task) return <PurchaseTaskNotFoundView />;
  // The workspace read returns null unless the viewer holds the Purchase role
  // in the task's entity or manages the deal's branch (read-only, amendment
  // A1). Sales sees status only (P4-D6).
  const mayReadWork = staff.memberships.some((m) => m.roleCode === 'purchase' || m.roleCode === 'manager');
  const [workspace, workForm, idProofs, historyLoad, bookingChange, reconfirmation, customerFiles, rateState] = await Promise.all([
    mayReadWork ? loadPurchaseWorkspace(staff, taskId) : Promise.resolve(null),
    // Department documents for the Files tab (DC3: the read-only cost block is no longer shown on Work).
    loadDepartmentWorkForm(staff, taskId).catch(() => null),
    // B1.2 (DEC-41): the travellers' ID proofs for the task's assignee; null = not for this viewer.
    loadTaskIdProofs(staff, taskId).catch(() => 'error' as const),
    // Batch 4: null = this viewer may not read the task's History (no tab).
    loadTaskHistory(staff, taskId),
    // Accounts phase (contract 8.5, 11.7): "Booking changed" banner; null = unchanged or not for this viewer.
    mayReadWork ? loadPurchaseBookingChange(taskId).catch(() => null) : Promise.resolve(null),
    // Accounts phase 3 (contract 10.5 R-G3, screen 15.10): "Reconfirm with supplier"; null = no live reconfirmation for this viewer.
    mayReadWork ? loadTaskReconfirmation(staff, taskId).catch(() => 'error' as const) : Promise.resolve(null),
    // Accounts phase 3 (contract 5.6 A5, screen 15.3): the customer voucher slot; null = not this viewer's or not a hotel task.
    mayReadWork ? loadTaskCustomerFiles(staff, taskId).catch(() => 'error' as const) : Promise.resolve(null),
    // Accounts phase 3 (contract 9.1): the rate-contract switch for the offer form's contract block. Declutter:
    // Rate contracts are a hidden area, so the block is not offered (its lookup would refuse) and the state is not read.
    mayReadWork && !isHiddenArea('rate_contracts') ? loadRateContractsState(staff).catch(() => null) : Promise.resolve(null),
  ]);
  const workActions: PurchaseWorkActions = rateState?.enabled
    ? { ...WORK_ACTIONS, rateContract: { enabled: true, rawLookup: lookupRateContractAction as unknown as RawRateLookupAction } }
    : WORK_ACTIONS;
  // Proof for a reconfirmation (review finding 2): only the stored supplier confirmations uploaded for THIS
  // reconfirmation (migration 0690 tags them), never the earlier, pre-change confirmation.
  const openReconfirmationId = reconfirmation && reconfirmation !== 'error' ? reconfirmation.reconfirmation.id : null;
  const proofs: ProofOption[] = (workspace?.evidence ?? [])
    .filter((e) => e.kind === 'supplier_confirmation' && e.status === 'stored' && openReconfirmationId !== null && e.reconfirmationId === openReconfirmationId)
    .map((e) => ({ evidenceId: e.id, fileName: e.fileName, uploadedAt: e.createdAt }));
  // Finding 8: the viewer's roles, so a blocked over-budget approval names the real cause.
  const roles = { isManager: staff.memberships.some((m) => m.roleCode === 'manager'), worksTask: !!workspace?.canWork };
  // Addendum L10: after this person refused, list the reconfirmations of the same change they also handle
  // (voided by the refusal; notice 56 is not sent to the person who acted).
  const voided =
    reconfirmation && reconfirmation !== 'error' && reconfirmation.reconfirmation.status === 'refused' && workspace?.canWork
      ? await voidedSiblings(staff, taskId, task.dealReference, reconfirmation.changeRequest.refNo)
      : [];
  const reconfirmPanel =
    reconfirmation === null ? null : (
      <ReconfirmPanel
        view={reconfirmation === 'error' ? 'error' : taskReconfirmationView(reconfirmation)}
        proofs={proofs}
        viewer={roles.worksTask || !roles.isManager ? 'purchase' : 'manager'}
        roles={roles}
        // Finding 1: the task is confirmed, so the Work tab's upload is closed; the proof is uploaded here.
        proofUpload={workspace?.canWork ? <UploadPurchaseFileForm taskId={taskId} fileCount={workspace.evidence.length} onlyKind="supplier_confirmation" /> : undefined}
        voided={voided}
        actions={{ record: act(recordReconfirmAction), refuse: act(refuseReconfirmAction), approveOverBudget: act(approveReconfirmOverBudgetAction) }}
      />
    );
  const voucherFiles: VoucherFile[] =
    customerFiles && customerFiles !== 'error' && customerFiles.kind === 'customer_voucher'
      ? customerFiles.files.filter((f) => f.status === 'stored').map((f) => ({ evidenceId: f.evidenceId, fileName: f.fileName, storedAt: f.storedAt ?? '', readyAt: f.readyAt, readyByName: null }))
      : [];
  const voucherStatus: VoucherStatusView | 'error' | null =
    customerFiles === 'error'
      ? 'error'
      : customerFiles && customerFiles.kind === 'customer_voucher'
        ? { taskId: customerFiles.taskId, items: customerFiles.files.filter((f) => f.readyAt).map((f) => ({ evidenceId: f.evidenceId, messageType: 'hotel_voucher' as const, email: f.email, whatsapp: f.whatsapp })) }
        : null;
  const showVoucher = !(customerFiles === null || (customerFiles !== 'error' && customerFiles.kind !== 'customer_voucher'));
  // Issues batch 6 (contract 10.4): the panel's words follow "Sales sends hotel voucher" (a failed read is Off, today's words).
  const salesSends = showVoucher ? await loadSalesSendsVoucher(staff) : false;
  // Drain rule (lead integration, 17 December 2026): only files marked ready while the switch was On get "Send to customer".
  const heldForSales =
    showVoucher && !salesSends && customerFiles !== 'error' && customerFiles !== null && customerFiles.can.markReady
      ? await loadVouchersHeldForSales(staff, taskId)
      : [];
  const voucherPanel =
    !showVoucher || customerFiles === null ? null : (
      <CustomerVoucherPanel
        taskId={taskId}
        supplierConfirmed={customerFiles === 'error' ? false : customerFiles.taskConfirmed}
        canWork={customerFiles === 'error' ? false : customerFiles.can.upload || customerFiles.can.markReady}
        files={voucherFiles}
        status={voucherStatus}
        actions={customerFiles === 'error' ? null : { upload: customerFiles.can.upload ? act(uploadCustomerVoucherAction) : undefined, markReady: customerFiles.can.markReady ? act(markVoucherReadyAction) : undefined }}
        salesSends={salesSends}
        heldForSales={heldForSales}
      />
    );
  // Echo-B L11 / Echo-A L5: a failed or not-installed read never gives a status-only viewer (Sales, Accounts) a tab bar.
  // DC3: the read-only cost block is gone from Work, so Work needs the Purchase workspace.
  const work = !!workspace;
  const files = !!workspace || (idProofs !== null && idProofs !== 'error');
  const tabs = taskTabsFor({ work, files, history: historyTabFor(historyLoad, work || files) });
  // D6: without ?tab=, the person who holds the task opens on Work; everyone else on Details. Every ?tab= keeps working.
  const holdsTask = !!workspace?.task.assignedToYou;
  const current = taskTabFor(tab, tabs, holdsTask);
  const managerReadOnly = !!workspace && !workspace.canWork && !task.canClaim && staff.memberships.some((m) => m.roleCode === 'manager');
  // Supplier invoices and credit notes: only on the Files tab, only with the workspace.
  const payments = workspace && current === 'files' ? await loadPaymentContext(staff, taskId).catch(() => 'error' as const) : null;
  // DC3: Payments made and the Deal's other Purchase services, only on the Work tab.
  const onWork = !!workspace && current === 'work';
  // PU2 (item 21): the pre-tour check of a supplier-confirmed hotel or transfer task; null = none applies or not readable.
  // Payment approval (batch 3, contract 9.2): the payment requests read beside the payments-made read; a refusal
  // (null) leaves the card out, a failed read shows the card's error line.
  const [paymentsMade, dealServices, pretour, paymentRequests] = onWork
    ? await Promise.all([
        loadPaymentsMadeForTask(staff, taskId).catch(() => null),
        purchaseServicesOfDeal(staff, task.dealReference).catch(() => []),
        loadPretour(staff, taskId).catch(() => 'error' as const),
        loadTaskPaymentRequests(staff, taskId).catch(() => 'error' as const),
      ])
    : [null, [] as PurchaseServiceTab[], null, null];
  // A failed pre-tour read says so (never "no check"); the rest of the Work tab still works.
  const pretourPanel =
    pretour === 'error' ? (
      <Notice tone="warning" role="status">
        <p>The check before travel could not be loaded just now. Reload the page to try again.</p>
      </Notice>
    ) : pretour ? (
      <PretourCard taskId={taskId} check={pretour} actions={PRETOUR_ACTIONS} viewerIsHolder={!!workspace?.task.assignedToYou} />
    ) : null;
  // E-mail drafts are signed by the person who works the task (the assignee).
  const senderName = workspace?.task.assignedToYou && workspace.task.assigneeName ? workspace.task.assigneeName : 'Purchase team';
  return (
    <WorkErrorBoundary title="Purchase task">
      {bookingChange ? <BookingChangeBanner change={bookingChange} action={bookingChange.canAck ? act(acknowledgeBookingChangeAction) : null} /> : null}
      <PurchaseTaskPage
        task={task}
        tabs={{ tabs, current }}
        // D6: the tab the bare address opens keeps it; Details gets "?tab=details", so the holder can still reach it.
        defaultTab={defaultTaskTab(tabs, holdsTask)}
        managerReadOnly={managerReadOnly}
        goAheadState={workspace?.goAhead.state ?? null}
        nextText={workspace ? purchaseNextText(workspace) : undefined}
        chargesEntryShown={workspace?.cancellation ? workspace.cancellation.canEnter : undefined}
        idProofs={idProofs !== null ? <TravellerIdProofsCard state={idProofs} /> : undefined}
        work={
          current === 'work' && workspace ? (
            <WorkStack>
              {reconfirmPanel}
              {workspace ? (
                <PurchaseWorkTab
                  ws={workspace}
                  actions={workActions}
                  senderName={senderName}
                  // PU2 (item 13): the fixed sender and where replies go (the signed-in person).
                  senderMailbox={SUPPLIER_EMAIL_FROM}
                  replyTo={staff.email}
                  otherServices={dealServices}
                  paidInFull={!!paymentsMade && paymentsMadeBadge(paymentsMade.agreedPaise, paymentsMade.paidPaise) === 'paid_in_full'}
                  paymentsMade={
                    <>
                      {/* Payment approval (batch 3, contract 8.1): above Payments made, only when the read says show. */}
                      {paymentRequests === 'error' || paymentRequests?.show ? (
                        <PaymentRequestsCard
                          id="payment-requests"
                          taskId={task.taskId}
                          data={paymentRequests}
                          serviceTitle={task.itemTitle}
                          dealReference={workspace.task.dealReference}
                          actions={PAYMENT_REQUEST_ACTIONS}
                        />
                      ) : null}
                      <PaymentsMadeCard
                        id="work-payments"
                        taskId={task.taskId}
                        data={paymentsMade}
                        context={`${SERVICE_TYPE_LABEL[workspace.task.serviceType as keyof typeof SERVICE_TYPE_LABEL] ?? 'Service'} · ${workspace.task.dealReference}`}
                        payees={payeesOf(workspace)}
                        defaultSupplierId={finalSupplierId(workspace)}
                        actions={PAYMENTS_MADE_ACTIONS}
                        viewerHolds={workspace.task.assignedToYou}
                      />
                    </>
                  }
                />
              ) : null}
              {voucherPanel}
              {pretourPanel}
            </WorkStack>
          ) : undefined
        }
        files={current === 'files' ? { purchase: workspace?.evidence, department: workForm?.documents, idProofs } : undefined}
        filesExtra={
          current === 'files' && workspace ? (
            // DC3: no "link the existing bill" (the Accounts desk action is closed).
            <SupplierDocumentsSection ctx={payments} documentAction={act(uploadSupplierDocumentAction)} uploadAction={act(uploadSupplierMoneyFileAction)} />
          ) : undefined
        }
        history={current === 'history' ? toTaskHistoryVM(historyLoad, 'purchase') : undefined}
      />
    </WorkErrorBoundary>
  );
}

/** Addendum L10: the viewer's other tasks of the Deal whose reconfirmation in the same change was voided. */
async function voidedSiblings(staff: Awaited<ReturnType<typeof requireStaff>>, taskId: string, dealReference: string, refNo: string): Promise<Array<{ taskId: string; serviceTitle: string; href: string }>> {
  const queue = await loadPurchaseQueue(staff).catch(() => null);
  const mine = (queue?.tasks ?? []).filter((t) => t.taskId !== taskId && t.dealReference === dealReference && t.assignedToYou);
  const reads = await Promise.all(mine.map(async (t) => ({ t, r: await loadTaskReconfirmation(staff, t.taskId).catch(() => null) })));
  return reads
    .filter(({ r }) => r && r.changeRequest.refNo === refNo && r.reconfirmation.status === 'void')
    .map(({ t }) => ({ taskId: t.taskId, serviceTitle: t.itemTitle, href: `/app/purchase/${t.taskId}?tab=work#reconfirm` }));
}

/** The final rate's supplier, offered first under "Paid to". */
function finalSupplierId(ws: PurchaseWorkspaceView): string | null {
  const latestNo = latestCostVersionNo(ws);
  const latest = ws.costVersions.find((c) => c.versionNo === latestNo);
  return latest ? (ws.quotes.find((q) => q.quoteId === latest.quoteId)?.supplierId ?? null) : null;
}

/** "Paid to" choices: the final rate's supplier first, then the other active suppliers of this service. */
function payeesOf(ws: PurchaseWorkspaceView): PaymentMadePayeeOption[] {
  const first = finalSupplierId(ws);
  const list = ws.supplierChoices.map((s) => ({ id: s.supplierId, name: s.name }));
  if (first && !list.some((s) => s.id === first)) {
    const quote = ws.quotes.find((q) => q.supplierId === first);
    if (quote) list.unshift({ id: first, name: quote.supplierName });
  }
  return first ? [...list.filter((s) => s.id === first), ...list.filter((s) => s.id !== first)] : list;
}

/** DC3: the Deal's Purchase services this viewer can see, for the tabs above the progress steps. */
async function purchaseServicesOfDeal(staff: Awaited<ReturnType<typeof requireStaff>>, dealReference: string): Promise<PurchaseServiceTab[]> {
  const queue = await loadPurchaseQueue(staff);
  return queue.tasks
    .filter((t) => t.dealReference === dealReference)
    .map((t) => ({
      taskId: t.taskId,
      label: `${SERVICE_TYPE_LABEL[t.serviceType as keyof typeof SERVICE_TYPE_LABEL] ?? 'Service'} · ${(t.hotelName ?? t.itemTitle).split(',')[0]}`,
      confirmed: t.status === 'supplier_confirmed',
    }));
}
