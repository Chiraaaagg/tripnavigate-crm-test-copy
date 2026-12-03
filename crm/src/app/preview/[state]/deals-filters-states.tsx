import type { ReactNode } from 'react';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import { DealsListScreen } from '@/views/deals-list-view';
import type { DealListItem } from '@/modules/deals/dto';
import {
  DEAL_FILTER_LABEL,
  dealFilters,
  dealsFreshness,
  dealSortLinks,
  dealsListHref,
  dealWorkFiltersFor,
  dealWorkMore,
  listPager,
  NO_WORK_COUNTS,
  toDealListRow,
  BITRIX_NAMES_OFF,
} from '@/modules/deals/list-model';
import type { DealListFilter, DealWorkFilter } from '@/modules/deals/workspace-contract';
import { previewSearchDealsAction } from './batch5-search-preview-actions';
import { PreviewLiveIndicator } from './preview-live';

/*
 * Deals work filters preview states (redesign leftovers item 1, switch
 * deals_work_filters on): the pill chip row (owner pick C13, no counts) with
 * the four work chips for Sales and branch Managers, a work page with "Show
 * more", a later page, "Nothing waiting", the fallback notice, the row without
 * "Needs booking" (intake prompt off), and an Accounts person who keeps
 * today's chips. Built with the route's own list-model helpers. Synthetic
 * props only; rendered by the design-review gallery (page.tsx), never in
 * production.
 */

const NOW = '2026-11-28T06:00:00Z';
const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const sales: ShellViewer = {
  displayName: 'Synthetic Sales Delhi A',
  primaryRole: 'Sales',
  primaryBranch: 'Delhi',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeeLeads: true,
};

const accounts: ShellViewer = { ...sales, displayName: 'Synthetic Accounts Jodhpur', primaryRole: 'Accounts', primaryBranch: 'Jodhpur', canUseAccounts: true, canCheckCustomers: true };

const SALES_ACCESS = { memberships: [{ legalEntityId: UUID(90), branchId: UUID(91), roleCode: 'sales' }] } as unknown as Parameters<typeof dealWorkFiltersFor>[0]['viewer'];

/** Synthetic waiting deals, oldest first (the work list order). */
const TITLES = ['Synthetic Goa family trip', 'Synthetic Kerala backwaters', 'Synthetic Jaipur weekend', 'Synthetic Ladakh bike tour', 'Synthetic Andaman honeymoon', 'Synthetic Udaipur wedding guests'];
const WAITING: DealListItem[] = TITLES.map((title, i) => ({
  id: UUID(100 + i),
  reference: `SYN-DEL-${String(201 + i).padStart(3, '0')}`,
  title,
  branchName: 'Delhi',
  createdOn: `${String(10 + i)} Nov 2026`,
  // Synthetic records (no Bitrix source): the rows show the "Test record" tag.
  relation: i % 3 === 2 ? 'scope' : 'owner',
  ownerName: i % 3 === 2 ? 'Synthetic Sales Delhi B' : null,
}));

const CURSOR = { since: '2026-11-20T10:15:30.000000+00:00', dealId: UUID(105) };

function page(input: {
  filter: DealListFilter;
  items: DealListItem[];
  work?: DealWorkFilter[];
  more?: { next: typeof CURSOR | null; after: typeof CURSOR | null };
  notice?: string;
  viewer?: ShellViewer;
}): ReactNode {
  const work = input.work ?? dealWorkFiltersFor({ switchOn: true, intakePromptOn: true, viewer: SALES_ACCESS });
  const rows = input.items.map((d) => toDealListRow(d, BITRIX_NAMES_OFF));
  const counts = { all: 107, owned: 12, assigned: 4, ...NO_WORK_COUNTS };
  const isWork = !!input.more;
  return (
    <StaffShell viewer={input.viewer ?? sales} currentPath="/app/deals">
      <DealsListScreen
        rows={rows}
        filters={dealFilters(counts, input.filter, 'id_desc', work)}
        freshness={dealsFreshness(rows)}
        pager={
          isWork
            ? listPager({ page: 1, pageSize: Math.max(1, rows.length), shown: rows.length, total: rows.length, href: () => dealsListHref(input.filter) })
            : listPager({ page: 1, pageSize: 50, shown: rows.length, total: 107, href: (p) => dealsListHref(input.filter, p) })
        }
        sort={dealSortLinks(isWork ? 'all' : input.filter, 'id_desc')}
        live={<PreviewLiveIndicator />}
        now={NOW}
        search={previewSearchDealsAction}
        chipRow={work.length > 0 ? 'pills' : 'counts'}
        workList={input.more ? dealWorkMore(input.filter as DealWorkFilter, input.more.next, input.more.after) : undefined}
        notice={input.notice}
      />
    </StaffShell>
  );
}

export function renderDealsFiltersState(state: string): ReactNode | null {
  switch (state) {
    case 'deals-work-all':
      // Switch on, Sales: All chosen, the seven chips in the pill look, today's pager.
      return page({ filter: 'all', items: WAITING });
    case 'deals-work-drafts':
      // A work page with more to load: "Show more", longest waiting first.
      return page({ filter: 'drafts', items: WAITING, more: { next: CURSOR, after: null } });
    case 'deals-work-later-page':
      // After "Show more": the last of them and "Back to the start".
      return page({ filter: 'missing_details', items: WAITING.slice(0, 2), more: { next: null, after: CURSOR } });
    case 'deals-work-empty':
      // C8: nothing waiting under Returned.
      return page({ filter: 'returned', items: [], more: { next: null, after: null } });
    case 'deals-work-failed':
      // The work list did not load: All with one line.
      return page({
        filter: 'all',
        items: WAITING,
        notice: `${DEAL_FILTER_LABEL.drafts} did not load. Showing all deals you can see instead. Reload to try again; nothing is affected.`,
      });
    case 'deals-work-no-intake':
      // The intake prompt switch is off: no "Needs booking" chip.
      return page({ filter: 'drafts', items: WAITING.slice(0, 3), work: dealWorkFiltersFor({ switchOn: true, intakePromptOn: false, viewer: SALES_ACCESS }), more: { next: null, after: null } });
    case 'deals-work-accounts':
      // Switch on, Accounts: today's chips with counts, no work chips.
      return page({ filter: 'all', items: WAITING, work: [], viewer: accounts });
    default:
      return null;
  }
}
