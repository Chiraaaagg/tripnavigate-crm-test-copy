import type { ReactNode } from 'react';
import { RecordTabs } from '@/components/ui/record-tabs';
import type { DealWorkspaceVM } from '@/modules/deals/workspace-contract';
import type { ServicePricesCard } from '@/modules/fulfilment/service-prices';
import { DealDocumentsTab } from './documents';
import { DealWorkspaceHeader } from './header';
import { DealHistoryTab } from './history';
import { DealMoneyTab } from './money';
import { DealOverviewTab } from './overview';
import { TabUnavailable } from './tab-error';

/*
 * Deal record (DE-02; UX redesign R2). Server component: the record header
 * with "Next:" and one primary action, server-rendered link tabs (`?tab=`;
 * Overview · Services and tasks · Money · Documents · Messages · History),
 * then ONLY the open tab's body. Other tabs' data is never rendered or sent
 * (money-privacy P6). Services and tasks and Messages are today's server
 * cards, placed by the route; Overview, Money, Documents and History come
 * from the view models only (declutter DC1: no route cards on Money or
 * Documents). A tab whose model or slot is missing shows the per-tab error
 * card (SH-06); the rest of the record stays.
 */

export interface DealWorkspaceViewProps {
  workspace: DealWorkspaceVM;
  /** Today's StartBookNowForm, used as the header primary when header.primary.kind is 'start_booking'. */
  startBookingForm?: ReactNode;
  /** ?tab=services body (booking card, services card, flights, visa, changes, trip cancellation). */
  servicesTab?: ReactNode;
  /** ?tab=money: the "Tell Accounts about a payment" control for the Money card header (price readers who may report). */
  reportPayment?: ReactNode;
  /** ?tab=messages body (the customer messages card). */
  messagesTab?: ReactNode;
  /** Live-update indicator (DA-46). */
  live?: ReactNode;
  /** Issues batch 6 (contract 10.5): the header "Completed" chip (CompletedChip; absent = nothing). */
  completedChip?: ReactNode;
  /** Issues batch 6 (contract 10.2): the price per service read for the Money card (model 2 only; null = nothing). */
  servicePrices?: ServicePricesCard | null;
  /** Issues batch 6 (contract 10.3 and 10.6): cards under the Documents tab's file list (Hotel vouchers, Bills). */
  documentsExtra?: ReactNode;
}

type BodyProps = Pick<DealWorkspaceViewProps, 'workspace' | 'servicesTab' | 'reportPayment' | 'messagesTab' | 'servicePrices' | 'documentsExtra'>;

function TabBody({ workspace, servicesTab, reportPayment, messagesTab, servicePrices, documentsExtra }: BodyProps) {
  switch (workspace.current) {
    case 'services':
      return servicesTab ? <div className="flex min-w-0 flex-col gap-5 [&>.work-panel]:m-0">{servicesTab}</div> : <TabUnavailable thing="Services and tasks" />;
    case 'money':
      return workspace.money ? <DealMoneyTab money={workspace.money} reportPayment={reportPayment} servicePrices={servicePrices} /> : <TabUnavailable thing="Money" />;
    case 'documents': {
      const files = workspace.documents ? <DealDocumentsTab documents={workspace.documents} /> : <TabUnavailable thing="Documents" />;
      return documentsExtra ? (
        <div className="flex min-w-0 flex-col gap-5">
          {files}
          {documentsExtra}
        </div>
      ) : (
        files
      );
    }
    case 'messages':
      return messagesTab ? <div className="flex min-w-0 flex-col gap-5">{messagesTab}</div> : <TabUnavailable thing="Messages" />;
    case 'history':
      return workspace.history ? <DealHistoryTab history={workspace.history} /> : <TabUnavailable thing="History" />;
    case 'overview':
      return workspace.overview ? <DealOverviewTab overview={workspace.overview} /> : <TabUnavailable thing="Overview" />;
  }
}

export function DealWorkspaceView({ workspace, startBookingForm, servicesTab, reportPayment, messagesTab, live, completedChip, servicePrices, documentsExtra }: DealWorkspaceViewProps) {
  return (
    <div className="font-sans text-base text-copy">
      <DealWorkspaceHeader header={workspace.header} startBookingForm={startBookingForm} live={live} currentTab={workspace.current} statusExtra={completedChip} />
      {/* C5 pill look; record tabs never carry a count (money-privacy P6), so none is passed. */}
      <RecordTabs tabs={workspace.tabs} label="Deal sections" variant="pill" className="mb-4" />
      <TabBody workspace={workspace} servicesTab={servicesTab} reportPayment={reportPayment} messagesTab={messagesTab} servicePrices={servicePrices} documentsExtra={documentsExtra} />
    </div>
  );
}
