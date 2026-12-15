import type { Metadata } from 'next';
import { LiveDealsRefresh } from '@/components/LiveDealsRefresh';
import { getAppConfig } from '@/lib/config';
import {
  DEAL_FILTER_LABEL,
  dealFilters,
  dealsEmptyFor,
  dealsFreshness,
  dealSortLinks,
  dealsListHref,
  dealWorkFiltersFor,
  dealWorkMore,
  holdsDealWorkRole,
  isDealWorkFilter,
  listPager,
  NO_WORK_COUNTS,
  parseDealListFilter,
  parseDealWorkCursor,
  requestedDealWorkFilter,
  toDealListRow,
} from '@/modules/deals/list-model';
import { loadBitrixNameLookup, loadDealsPage, loadDealWorkPage, parsePage, parseSort } from '@/modules/deals/server/queries';
import type { DealListFilter, DealWorkFilter } from '@/modules/deals/workspace-contract';
import { loadDealServiceSummaries } from '@/modules/fulfilment/server/intake';
import { loadWorkflowSettings } from '@/modules/fulfilment/server/workflow-settings';
import { requireStaff } from '@/modules/identity/server/session';
import { searchDealsAction } from '@/modules/search/server/actions';
import { DealsListScreen } from '@/views/deals-list-view';

export const metadata: Metadata = { title: 'Deals' };

type DealsSearchParams = {
  page?: string | string[];
  sort?: string | string[];
  filter?: string | string[];
  /** Deals work filters: the opaque "after" marker of a work list page (a waiting time and a Deal id). */
  after?: string | string[];
};

/** "{Filter} did not load …" (plan 3.1: the list still opens, with one line). */
function workNotice(filter: DealWorkFilter): string {
  return `${DEAL_FILTER_LABEL[filter]} did not load. Showing all deals you can see instead. Reload to try again; nothing is affected.`;
}

export default async function DealsPage({ searchParams }: { searchParams: Promise<DealsSearchParams> }) {
  const { page, sort, filter: rawFilter, after } = await searchParams;
  const staff = await requireStaff();
  const config = getAppConfig();

  // Deals work filters (switch deals_work_filters): only Sales and branch Managers may get the
  // work chips, so only they read the switches. A failed read means no work chips (today's list).
  const settingsRead = holdsDealWorkRole(staff.access) ? loadWorkflowSettings(staff).catch(() => null) : Promise.resolve(null);
  const workFor = (settings: Awaited<typeof settingsRead>) =>
    dealWorkFiltersFor({ switchOn: settings?.dealsWorkFilters === true, intakePromptOn: settings?.intakePromptEnabled === true, viewer: staff.access });

  // Shared by All / Owned / Assigned and by the fallback when a work list did not load.
  async function renderList(input: { filter: Exclude<DealListFilter, DealWorkFilter>; work?: DealWorkFilter[]; notice?: string }) {
    // The shared count (same query as Home and the Bitrix sync page) is the All chip; the
    // Owned and Assigned chips are exact server filters. Counts, the page and (Sales and
    // Managers) the switches are read together (speed plan C3).
    const [{ total, counts, list }, names, settings] = await Promise.all([
      loadDealsPage(staff, parsePage(page), parseSort(sort), input.filter),
      loadBitrixNameLookup(staff),
      input.work ? Promise.resolve(null) : settingsRead,
    ]);
    const work = input.work ?? workFor(settings);
    // B1: sold services and progress per deal (read-only projection). When it fails the list
    // still shows, without those two columns and with a one-line notice.
    const services = await loadDealServiceSummaries(
      staff,
      list.items.map((d) => d.id),
    ).catch(() => null);
    const rows = list.items.map((d) => toDealListRow(d, names));
    return (
      <DealsListScreen
        rows={rows}
        filters={dealFilters(counts, input.filter, list.sort, work)}
        freshness={dealsFreshness(rows)}
        pager={listPager({
          page: list.page,
          pageSize: list.pageSize,
          shown: rows.length,
          total,
          href: (p) => dealsListHref(input.filter, p, list.sort),
        })}
        sort={dealSortLinks(input.filter, list.sort)}
        // DA-94a: only someone who may change the Bitrix names switch is told it is off (display hint; the database decides).
        namesSwitchable={staff.access.memberships.some((m) => m.roleCode === 'super_admin')}
        services={services}
        live={<LiveDealsRefresh supabaseUrl={config.supabaseUrl} supabasePublishableKey={config.supabasePublishableKey} />}
        emptyFor={dealsEmptyFor(staff.access)}
        // Batch 5 (contracts.md §E): search across every Deal the person can see. The words go only
        // in the action's POST body, never in this page's address.
        search={searchDealsAction}
        // Deals work filters: the pill row (no counts) only for people who get the work chips;
        // everyone else, and everyone while the switch is off, sees today's chips.
        chipRow={work.length > 0 ? 'pills' : 'counts'}
        notice={input.notice}
      />
    );
  }

  // A work filter in the address needs the switches before anything is read; any other address
  // reads the switches alongside the list. Unknown and unavailable filters fall back to All.
  const requested = requestedDealWorkFilter(rawFilter);
  const work: DealWorkFilter[] = requested ? workFor(await settingsRead) : [];
  const filter: DealListFilter = parseDealListFilter(rawFilter, work);
  if (!isDealWorkFilter(filter)) return renderList({ filter, ...(requested ? { work } : {}) });

  const cursor = parseDealWorkCursor(after);
  const [workPage, names] = await Promise.all([loadDealWorkPage(staff, filter, cursor), loadBitrixNameLookup(staff)]);
  // The work list did not load: the list still opens on All with one line (plan 3.1).
  if (workPage.state !== 'ok') return renderList({ filter: 'all', work, notice: workNotice(filter) });
  const services = await loadDealServiceSummaries(
    staff,
    workPage.items.map((d) => d.id),
  ).catch(() => null);
  const rows = workPage.items.map((d) => toDealListRow(d, names));
  return (
    <DealsListScreen
      rows={rows}
      // The chips carry no count (owner pick C13), so the work page reads none.
      filters={dealFilters({ all: null, owned: null, assigned: null, ...NO_WORK_COUNTS }, filter, 'id_desc', work)}
      freshness={dealsFreshness(rows)}
      pager={listPager({ page: 1, pageSize: Math.max(1, rows.length), shown: rows.length, total: rows.length, href: () => dealsListHref(filter) })}
      sort={dealSortLinks('all', 'id_desc')}
      namesSwitchable={staff.access.memberships.some((m) => m.roleCode === 'super_admin')}
      services={services}
      live={<LiveDealsRefresh supabaseUrl={config.supabaseUrl} supabasePublishableKey={config.supabasePublishableKey} />}
      emptyFor={dealsEmptyFor(staff.access)}
      search={searchDealsAction}
      chipRow="pills"
      workList={dealWorkMore(filter, workPage.next, cursor)}
    />
  );
}
