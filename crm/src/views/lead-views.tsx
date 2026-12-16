import type { ReactNode } from 'react';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/card';
import { RecordHeader } from '@/components/ui/record-header';
import { RecordTabs } from '@/components/ui/record-tabs';
import { SummaryList, SummaryRow } from '@/components/ui/summary-list';
import type { LeadWorkspaceVM } from '@/modules/deals/workspace-contract';
import { formatIst, recordOwnerText } from './deal-labels';
import { TabUnavailable } from './deal-workspace/tab-error';
import { BitrixName, LateRecordNotice, OwnerValue } from './list-parts';

/*
 * Phase 6 Bitrix Lead provenance (contract §2.2). Header fields only: no
 * contact, phone, email, comments, amounts or files. Bitrix owns every field;
 * the CRM shows them read-only and writes nothing back. Purchase never reads
 * leads (RLS), and these views carry no commercial value at all.
 * Layout adapted from the 21st.dev "Leads Data Table" (7491: source pill and
 * status pill per row) with its selection, hover actions, amounts, sparklines
 * and motion removed, and the Phase 5 "Data Refresh State" (29369) provenance
 * strip. See docs/implementation/phase-6/design/21st-dev-log.md.
 */

/** Read-only Bitrix provenance of one CRM lead row (`crm_leads`). */
export interface LeadSourceView {
  system: 'bitrix';
  /** Bitrix lead id (source_lead_id). */
  sourceLeadId: string;
  /** Bitrix STATUS_ID, e.g. NEW. */
  statusId: string;
  /** Plain status name when verified from the portal; null shows the raw id. */
  statusLabel?: string | null;
  /** Bitrix SOURCE_ID, equal to the approved list's source code. */
  sourceCode: string;
  /** Verified portal label for sourceCode (e.g. "CRM form"); null shows the raw code. */
  sourceCodeLabel?: string | null;
  /** Bitrix DATE_CREATE. */
  sourceCreatedAt: string;
  lastSyncedAt: string;
  lastVerifiedAt: string;
  /** True when last_verified_at is older than the proposed 24 h threshold. */
  stale: boolean;
}

/** Why this viewer may read the lead (mirrors the crm_leads RLS read rule). */
export type LeadRelation = 'owner' | 'branch_manager' | 'integration_admin';

export interface LeadListItem {
  id: string;
  /** BXL-<lead id>. */
  reference: string;
  /** Bitrix TITLE (at most 200 characters). */
  title: string;
  branchName: string;
  relation: LeadRelation;
  source: LeadSourceView;
}

export interface LeadDetail extends LeadListItem {
  /** Mapped CRM staff display name; null when this viewer cannot read the profile. */
  ownerName: string | null;
}

// Direction A, Batch 1 screens (src/views/list-leads.tsx), exported from here for the routes.
// The Lead record view below replaces the Batch 1 one (UX redesign R2, B2); the list stays in list-leads.tsx.
export { LEAD_SEEN_BECAUSE, LeadNotFoundView, LeadsListScreen, LeadsNoPermissionView, leadDayText } from './list-leads';
export type { LeadListRowVM, LeadsListScreenProps } from './list-leads';

// ---------------------------------------------------------------------------
// Lead record (LE-02; UX redesign R2, design plan 2.4 "Lead page", C4 record header)
// ---------------------------------------------------------------------------

export interface LeadWorkspaceViewProps {
  workspace: LeadWorkspaceVM;
  /**
   * Retired with the Quotations tab (declutter, 3 December 2026): not shown.
   * Kept optional so older callers still compile.
   */
  quotationsTab?: ReactNode;
}

/**
 * Overview (declutter): Source, Created, Branch and the Bitrix lead number.
 * The owner is in the header only.
 */
function LeadOverviewTab({ overview, sourceLeadId }: { overview: NonNullable<LeadWorkspaceVM['overview']>; sourceLeadId?: string }) {
  return (
    <Card>
      <section aria-labelledby="lead-overview-heading">
        <CardHeader className="sr-only">
          <CardTitle id="lead-overview-heading">Overview</CardTitle>
        </CardHeader>
        <CardBody>
          <SummaryList>
            <SummaryRow label="Source">
              <BitrixName name={overview.source} kind="source" plain codeInline />
            </SummaryRow>
            <SummaryRow label="Created">{formatIst(overview.createdInBitrixAt)}</SummaryRow>
            <SummaryRow label="Branch">{overview.branchName}</SummaryRow>
            {sourceLeadId ? <SummaryRow label="Bitrix lead">#{sourceLeadId}</SummaryRow> : null}
          </SummaryList>
        </CardBody>
      </section>
    </Card>
  );
}

/**
 * Lead record (declutter, 3 December 2026): the C4 record header (back · Lead
 * reference / title · Bitrix status · owner / "Next: Follow up in Bitrix"),
 * the late notice when the lead was not updated for over a day, then
 * Overview. No tab strip (one view), no "New quotation", no header "Details"
 * fold. No contact fields, amounts or files (the Lead read carries none).
 */
export function LeadWorkspaceView({ workspace }: LeadWorkspaceViewProps) {
  const { header, tabs } = workspace;
  const owner = recordOwnerText(header.owner);
  return (
    <div className="font-sans text-base text-copy">
      <div className="mb-4" data-slot="lead-header">
        <RecordHeader
          className="mb-0"
          back={{ href: '/app/leads', label: 'Back to leads' }}
          recordId={<span className="wrap-anywhere">{header.reference}</span>}
          title={<span className="block wrap-anywhere">{header.title}</span>}
          owner={owner ?? undefined}
          status={
            <>
              <BitrixName name={header.status} kind="status" plain codeInline />
              {owner === null ? <OwnerValue owner={header.owner} /> : null}
            </>
          }
        />
        <div className="mt-3 rounded-control border border-line bg-card px-3.5 py-2.5" data-slot="next-step">
          <p className="m-0 text-base text-copy">
            <span className="font-semibold text-ink">Next:</span> {header.next.text}
          </p>
        </div>
        {header.bitrixLate ? (
          <div className="mt-2.5">
            <LateRecordNotice thing="lead" />
          </div>
        ) : null}
      </div>
      {/* A one-tab strip is noise (declutter); the strip returns by itself if a second tab ever comes back. */}
      {tabs.length > 1 ? <RecordTabs tabs={tabs} label="Lead sections" variant="pill" className="mb-4" /> : null}
      {workspace.overview ? <LeadOverviewTab overview={workspace.overview} sourceLeadId={workspace.bitrix?.sourceLeadId} /> : <TabUnavailable thing="Overview" />}
    </div>
  );
}
