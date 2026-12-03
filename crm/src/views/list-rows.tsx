import { FlaskConical } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { StatusBadge } from '@/components/ui/badge';
import { cn, focusRing } from '@/components/ui/cn';
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { dayText } from './deal-labels';
import type { DealListRowVM } from './deals-list-view';
import { BitrixName, LateBadge, OwnerValue } from './list-parts';
import type { LeadListRowVM } from './list-leads';

/*
 * One Leads row and one Deals row (Direction A, Batch 1 markup, moved here in
 * Batch 5). The server lists and the client search results render these same
 * components, so a found row looks exactly like the same row in the list.
 * No directive: usable from server and client components. Imports only
 * display helpers (no data access, no validation library); the Deals list
 * passes its Services and Progress cells in, so the service labels stay out
 * of the search bundle.
 *
 * Declutter (3 December 2026): no per-row "Details" fold (Bitrix codes, sync
 * times, "why you see it") on either list, and the lead status and source are
 * plain words without the Bitrix tag icon. Columns and paging stay.
 */

/** Text the "Search this page" box matches: reference and title only (both already on screen). */
export function rowSearchText(reference: string, title: string): string {
  return `${reference} ${title}`.toLowerCase();
}

export function LeadsTableHeader() {
  return (
    <TableHeader>
      <TableRow className="hover:bg-transparent">
        <TableHead>Customer and trip</TableHead>
        <TableHead>Status</TableHead>
        <TableHead>Source</TableHead>
        <TableHead>Owner</TableHead>
        <TableHead>Branch</TableHead>
        <TableHead>Created</TableHead>
      </TableRow>
    </TableHeader>
  );
}

export function LeadListRow({ lead }: { lead: LeadListRowVM }) {
  return (
    <TableRow className="align-top" data-search={rowSearchText(lead.reference, lead.title)}>
      <TableCell label="Customer and trip" className="align-top">
        <Link
          href={`/app/leads/${lead.id}`}
          className={cn('rounded-chip font-semibold wrap-anywhere text-brand-strong underline-offset-4 hover:text-brand-deep', focusRing)}
          data-slot="row-link"
        >
          {lead.title}
        </Link>
        <span className="block text-sm text-quiet">{lead.reference}</span>
        {lead.late ? (
          <span className="mt-1.5 block">
            <LateBadge />
          </span>
        ) : null}
      </TableCell>
      <TableCell label="Status" className="align-top">
        <BitrixName name={lead.status} kind="status" plain codeInline />
      </TableCell>
      <TableCell label="Source" className="align-top">
        <BitrixName name={lead.source} kind="source" plain codeInline />
      </TableCell>
      <TableCell label="Owner" className="align-top">
        <OwnerValue owner={lead.owner} />
      </TableCell>
      <TableCell label="Branch" className="align-top">
        {lead.branchName}
      </TableCell>
      <TableCell label="Created" className="align-top whitespace-nowrap">
        {dayText(lead.createdInBitrixAt)}
      </TableCell>
    </TableRow>
  );
}

export function DealsTableHeader({ showServices }: { showServices: boolean }) {
  return (
    <TableHeader>
      <TableRow className="hover:bg-transparent">
        <TableHead>Reference</TableHead>
        <TableHead>Customer and trip</TableHead>
        <TableHead>Stage</TableHead>
        <TableHead>Owner</TableHead>
        {showServices ? <TableHead>Services</TableHead> : null}
        {showServices ? <TableHead>Progress</TableHead> : null}
      </TableRow>
    </TableHeader>
  );
}

export type DealRowFact = { label: string; value: ReactNode };

/**
 * One Deals row. `extraCells` (Services and Progress) come from the server
 * list only; search results have no service summary and leave them out.
 * `extraFacts` belonged to the removed row Details and is no longer shown
 * (kept so older callers still compile).
 */
export function DealListRow({ deal: d, extraCells }: { deal: DealListRowVM; extraCells?: ReactNode; extraFacts?: DealRowFact[] }) {
  return (
    <TableRow className="align-top" data-search={rowSearchText(d.reference, d.title)}>
      <TableCell label="Reference" className="align-top font-semibold whitespace-nowrap text-ink">
        {d.reference}
      </TableCell>
      {/*
       * UX redesign R2 (SL-12, design plan 1.2): the customer name is the row's one link (the whole name is
       * the target). The reference is part of its accessible name, so "BX-900420" still finds the link.
       * On phones the label column never shrinks below its words (SL-20: no "Custom er and trip").
       */}
      <TableCell label="Customer and trip" className="align-top wrap-anywhere max-sm:before:shrink-0">
        <Link
          href={`/app/deals/${d.id}`}
          className={cn('rounded-chip font-semibold text-brand-strong underline-offset-4 hover:text-brand-deep hover:underline', focusRing)}
          data-slot="row-link"
        >
          {d.title}
          <span className="sr-only">, {d.reference}</span>
        </Link>
        {d.late ? (
          <span className="mt-1.5 block font-normal">
            <LateBadge />
          </span>
        ) : null}
      </TableCell>
      <TableCell label="Stage" className="align-top">
        {d.stage ? (
          <BitrixName name={d.stage} kind="stage" codeInline />
        ) : d.testRecord ? (
          <StatusBadge tone="warning" icon={FlaskConical}>
            Test record
          </StatusBadge>
        ) : (
          <span className="text-sm text-quiet">Not from Bitrix</span>
        )}
      </TableCell>
      <TableCell label="Owner" className="align-top">
        <OwnerValue owner={d.owner} />
      </TableCell>
      {extraCells}
    </TableRow>
  );
}
