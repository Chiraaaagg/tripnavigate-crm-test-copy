import { StatusBadge } from '@/components/ui/badge';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { BillPilotBranchesForm } from './bill-forms';
import type { BillSettingsEntity } from './bill-types';

/*
 * Settings › Bills (bl-brief item 8 "Settings 'Bills' area with the bill
 * switches only"; issues batch 6 D7: the "Services billed separately"
 * switch is not ported, price per service is the company-wide workflow
 * switch on Settings › Features). Per company: the bill switches in words
 * (where they change stays where it is today, Settings › Accounts), and the
 * billing pilot branches, changed here with a reason
 * (setBillPilotBranchesAction: entityId, branchIds, reason). "Not known"
 * never reads as Off. Finance policy managers only (the route decides).
 */

function Now({ on }: { on: boolean | null }) {
  if (on === null) return <StatusBadge tone="neutral">Not known</StatusBadge>;
  return <StatusBadge tone={on ? 'success' : 'neutral'}>{on ? 'On' : 'Off'}</StatusBadge>;
}

export function BillSettingsView({ entities, action }: { entities: BillSettingsEntity[]; action: DecisionAction | null }) {
  if (!entities.length) {
    return (
      <Notice tone="info" title="No company to set up">
        <p>Bills settings belong to a company you manage.</p>
      </Notice>
    );
  }
  return (
    <div className="flex flex-col gap-5 font-sans">
      {entities.map((e) => {
        const pilot = e.billPilotBranchIds;
        const names = pilot === null ? null : e.branches.filter((b) => pilot.includes(b.id)).map((b) => b.name);
        return (
          <Card key={e.entityId}>
            <CardHeader>
              <CardTitle level={2}>Bills · {e.entityName}</CardTitle>
              <CardDescription>Bills are made when Accounts approves the package and released when the trip work is finished. Hotels, cars and activities share one package bill.</CardDescription>
            </CardHeader>
            <CardBody className="flex flex-col gap-5">
              <SummaryList aria-label="Bill switches">
                <SummaryRow label="Customer documents">
                  <Now on={e.customerDocumentsEnabled} />
                </SummaryRow>
                <SummaryRow label="Automatic drafts">
                  <Now on={e.autoBillsEnabled} />
                </SummaryRow>
                <SummaryRow label="Automatic release">
                  <Now on={e.autoBillReleaseEnabled} />
                </SummaryRow>
                <SummaryRow label="Branches in the billing pilot">
                  {names === null ? <StatusBadge tone="neutral">Not known</StatusBadge> : names.length ? names.join(', ') : 'None'}
                </SummaryRow>
              </SummaryList>
              <p className="m-0 text-sm text-quiet">The three switches change above on this page.</p>
              {action && pilot !== null ? (
                <BillPilotBranchesForm action={action} entityId={e.entityId} branches={e.branches} current={pilot} />
              ) : !action ? (
                <p className="m-0 text-sm text-quiet">Only a finance policy manager can change the pilot branches.</p>
              ) : (
                <p className="m-0 text-sm text-quiet">The pilot branches could not be read. Reload the page before changing them.</p>
              )}
            </CardBody>
          </Card>
        );
      })}
    </div>
  );
}
