import type { Metadata } from 'next';
import { WorkErrorBoundary } from '@/components/WorkErrorBoundary';
import { loadDepartmentWorkForm } from '@/modules/fulfilment/server/department';
import { loadTaskIdProofs } from '@/modules/fulfilment/server/id-proofs';
import { loadTaskHistory } from '@/modules/fulfilment/server/task-history';
import {
  acknowledgeFlightChangeAction,
  applyFlightBookingChangeAction,
  claimFlightGroupAction,
  completeFlightGroupAction,
  correctFlightTicketAction,
  fillFlightSectorBlanksAction,
  reassignFlightGroupAction,
  saveFlightScreenshotSectorsAction,
  submitFlightChangeAction,
  withdrawFlightChangeAction,
} from '@/modules/flight/server/actions';
import {
  createFlightSupplierAction,
  saveFlightSupplierInvoiceAction,
  updateFlightSupplierAction,
  uploadFlightSupplierFileAction,
  withdrawFlightFareApprovalAction,
} from '@/modules/flight/server/money-actions';
import { loadFlightFareApprovalSets, loadFlightMoney, loadFlightSuppliers } from '@/modules/flight/server/money-queries';
import { loadFlightWorkspace } from '@/modules/flight/server/queries';
import { setFlightCancellationChargeAction } from '@/modules/cancellations/server/actions';
import { requireStaff } from '@/modules/identity/server/session';
import { recordPaymentMadeAction, uploadPaymentMadeProofAction, voidPaymentMadeAction } from '@/modules/payments-made/server/actions';
import { loadPaymentsMadeForTask } from '@/modules/payments-made/server/queries';
import { uploadBoardingPassAction } from '@/modules/customer-messages/server/actions';
import { loadTaskCustomerFiles } from '@/modules/customer-messages/server/queries';
import { TaskBoardingPassPanel } from '@/views/customer-messages/task-panels';
import type { DepartmentTaskHistoryRecord, TaskTab } from '@/modules/settings/contracts';
import { taskTabFor } from '@/views/department/task-default-tab';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { TravellerIdProofsCard } from '@/views/b11/id-proofs-list';
import { toTaskHistoryVM } from '@/views/department/task-history-vm';
import type { FlightWorkActions } from '@/views/flight/actions';
import type { PaymentsMadeActions } from '@/views/department/payments-made';
import type { FlightWorkspace } from '@/views/flight/types';
import { FlightWorkspaceNotFound, FlightWorkspacePage } from '@/views/flight/workspace';
import {
  flightConfirmTicketsUi,
  flightCreateSupplierUi,
  flightDirectPaymentUi,
  flightFarePreviewUi,
  flightPaymentRequestUi,
  flightRequestFareApprovalUi,
  flightUploadFileUi,
} from '../../flight-ui-actions';

export const metadata: Metadata = { title: 'Flights' };

const act = (a: unknown) => a as DecisionAction;

/** Real server actions for the workspace (the preview gallery passes stubs instead). */
const ACTIONS: FlightWorkActions = {
  claim: act(claimFlightGroupAction),
  reassign: act(reassignFlightGroupAction),
  applyBookingChange: act(applyFlightBookingChangeAction),
  saveScreenshotSectors: act(saveFlightScreenshotSectorsAction),
  fillBlanks: act(fillFlightSectorBlanksAction),
  submitChange: act(submitFlightChangeAction),
  withdrawChange: act(withdrawFlightChangeAction),
  acknowledgeChange: act(acknowledgeFlightChangeAction),
  correctTicket: act(correctFlightTicketAction),
  uploadFile: act(flightUploadFileUi),
  complete: act(completeFlightGroupAction),
  farePreview: act(flightFarePreviewUi),
  requestFareApproval: act(flightRequestFareApprovalUi),
  withdrawFareApproval: act(withdrawFlightFareApprovalAction),
  confirmTickets: act(flightConfirmTicketsUi),
  createSupplier: act(flightCreateSupplierUi),
  saveDirectPayment: act(flightDirectPaymentUi),
  createPaymentRequest: act(flightPaymentRequestUi),
  invoices: { uploadSupplierFile: act(uploadFlightSupplierFileAction), saveInvoice: act(saveFlightSupplierInvoiceAction) },
  // DC3: no bank details screen (supplier bank details are hidden).
  suppliers: { createSupplier: act(createFlightSupplierAction), updateSupplier: act(updateFlightSupplierAction) },
  // Accounts phase 2 (contract 7.4 C9): airline charges per ticket batch after a trip cancellation.
  setCancellationCharge: setFlightCancellationChargeAction as unknown as DecisionAction,
};

/** Payments made (declutter DC3): record, cancel an entry, upload a proof file. The database decides every rule. */
const PAYMENTS_MADE_ACTIONS: PaymentsMadeActions = {
  upload: act(uploadPaymentMadeProofAction),
  record: act(recordPaymentMadeAction),
  void: act(voidPaymentMadeAction),
};

const TABS: TaskTab[] = ['details', 'work', 'files', 'history'];

/** The group's task histories as one list, newest first (each read is already filtered for this viewer). */
function mergeHistories(loads: Array<Awaited<ReturnType<typeof loadTaskHistory>>>): DepartmentTaskHistoryRecord | null | 'error' | 'not_installed' {
  const ok = loads.filter((l): l is DepartmentTaskHistoryRecord => !!l && typeof l === 'object');
  if (ok.length === 0) return loads.includes('error') ? 'error' : loads.includes('not_installed') ? 'not_installed' : null;
  return { ...ok[0]!, truncated: ok.some((l) => l.truncated), events: ok.flatMap((l) => l.events).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)) };
}

/**
 * Flight workspace (Flight build, contract 9.2 / 11.1): one page per Deal
 * covering all its flight tasks, Details · Work · Files · History (`?tab=`,
 * server allowlist; `?flight=` focuses one flight). flight_workspace opens
 * it to the Flight role and the branch Manager only; flight money comes from
 * flight_money, built per role by the database (Purchase and Visa get none).
 * Only the open tab's extra data is read.
 *
 * Declutter DC3: the Work tab reads the Deal's "Payments made" (any flight
 * task of the Deal gives the Deal's flight payments) instead of the old
 * payment contexts; the Files tab no longer reads flight money (its invoice
 * copy is gone).
 */
export default async function FlightWorkspaceRoute({
  params,
  searchParams,
}: {
  params: Promise<{ dealId: string }>;
  searchParams: Promise<{ tab?: string | string[]; flight?: string | string[] }>;
}) {
  const [{ dealId }, { tab, flight }] = await Promise.all([params, searchParams]);
  const staff = await requireStaff();
  const dto = await loadFlightWorkspace(staff, dealId);
  if (!dto) return <FlightWorkspaceNotFound />;
  // D6: without ?tab=, the person who holds these flights opens on Work; everyone else on Details. Every ?tab= keeps working.
  const current = taskTabFor(tab, TABS, dto.assignee.isYou);
  const taskIds = dto.flights.map((f) => f.taskId);
  const focus = typeof flight === 'string' && taskIds.includes(flight) ? flight : null;

  // Screens get view models only: screenshot links go to the existing audited download route.
  const ws: FlightWorkspace = {
    ...dto,
    flights: dto.flights.map((f) => ({ ...f, screenshots: f.screenshots.map((s) => ({ ...s, href: `/app/flight/files/${s.fileId}` })) })),
  };

  const needMoney = current === 'work' || current === 'details';
  const [money, suppliers, idProofs, approvalSets, boardingFiles, paymentsMade] = await Promise.all([
    needMoney ? loadFlightMoney(staff, dto.dealId).catch(() => 'error' as const) : Promise.resolve(null),
    current === 'work' && dto.canWork ? loadFlightSuppliers(staff).catch(() => []) : Promise.resolve([]),
    current === 'details' && dto.assignee.isYou && taskIds[0] ? loadTaskIdProofs(staff, taskIds[0]).catch(() => 'error' as const) : Promise.resolve(null),
    current === 'work' && dto.canWork ? loadFlightFareApprovalSets(staff, dto.dealId).catch(() => null) : Promise.resolve(null),
    // Accounts phase 3 (contract 5.6, screen 15.3): each task's boarding-pass slot; null = not this person's task or no batch yet.
    current === 'work' ? Promise.all(taskIds.map((id) => loadTaskCustomerFiles(staff, id).catch(() => 'error' as const))) : Promise.resolve([]),
    // DC3: the Deal's payments made (null = refused or failed; the card then says it could not load).
    current === 'work' && taskIds[0] ? loadPaymentsMadeForTask(staff, taskIds[0]).catch(() => null) : Promise.resolve(undefined),
  ]);

  const files =
    current === 'files'
      ? await Promise.all(taskIds.map((id) => loadDepartmentWorkForm(staff, id).catch(() => null))).then((forms) => ({
          flight: ws.flights.flatMap((f) =>
            f.screenshots.map((s) => ({
              fileId: s.fileId,
              kind: 'flight_screenshot' as const,
              fileName: s.fileName,
              sizeLabel: s.sizeBytes >= 1024 * 1024 ? `${(s.sizeBytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(s.sizeBytes / 1024))} KB`,
              uploadedAt: '',
              uploadedByYou: false,
              downloadHref: `/app/flight/files/${s.fileId}`,
              canRemove: false,
            })),
          ),
          // E-tickets are listed on their own card; the other department files of each flight here.
          department: forms.flatMap((w) => (w?.documents ?? []).filter((d) => (d.kind as string) !== 'e_ticket')),
        }))
      : undefined;

  const history = current === 'history' ? toTaskHistoryVM(mergeHistories(await Promise.all(taskIds.map((id) => loadTaskHistory(staff, id)))), 'flight') : undefined;

  return (
    <WorkErrorBoundary title="Flights">
      <FlightWorkspacePage
        ws={ws}
        tabs={{ tabs: TABS, current }}
        actions={ACTIONS}
        money={money}
        suppliers={suppliers}
        paymentsMade={paymentsMade !== undefined ? { data: paymentsMade, actions: PAYMENTS_MADE_ACTIONS } : undefined}
        files={files}
        history={history}
        idProofs={idProofs !== null ? <TravellerIdProofsCard state={idProofs} /> : undefined}
        focusTaskId={focus}
        approvalSets={approvalSets ?? []}
        boardingPasses={
          boardingFiles.some((b) => b !== null) ? (
            <>
              {boardingFiles.map((b, i) => (b === null ? null : <TaskBoardingPassPanel key={taskIds[i]} data={b} upload={act(uploadBoardingPassAction)} />))}
            </>
          ) : undefined
        }
        eTicketBase="/app/flight/e-tickets"
      />
    </WorkErrorBoundary>
  );
}
