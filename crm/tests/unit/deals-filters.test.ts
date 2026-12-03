import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ViewerAccess } from '@/modules/access/policy';
import {
  DEAL_FILTER_LABEL,
  DEAL_WORK_FILTERS,
  dealFilters,
  dealsListHref,
  dealWorkFiltersFor,
  dealWorkMore,
  encodeDealWorkCursor,
  holdsDealWorkRole,
  NO_WORK_COUNTS,
  parseDealListFilter,
  parseDealWorkCursor,
  requestedDealWorkFilter,
} from '@/modules/deals/list-model';
import { loadDealWorkPage } from '@/modules/deals/server/queries';
import type { DealListFilter } from '@/modules/deals/workspace-contract';
import { WORKFLOW_SETTING_KEYS, WORKFLOW_SETTING_LABEL } from '@/modules/fulfilment/contracts';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';
import { loadMyWorkList } from '@/modules/fulfilment/server/work-list';
import { MY_WORK_LIST_TITLE_MAX, toMyWorkListPage, workListRowTitle } from '@/modules/fulfilment/work-list';
import { WORKFLOW_SWITCH_KEYS } from '@/modules/access/settings-state';
import { switchReasonRule } from '@/modules/settings/reason';
import { SWITCH_WORDS } from '@/modules/settings/text';
import { dealsWorkHref, homeRows, NO_HOME_ROLES } from '@/views/home-view';

/*
 * Deals work filters (redesign leftovers item 1, switch deals_work_filters):
 * filter parsing, addresses and the opaque "after" marker, old deep links,
 * chip visibility per role and switch, the Home links, the loader call, the
 * switch wiring and the screen (pill chips, Show more, Nothing waiting, the
 * fallback notice). Synthetic values only; no database.
 */

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const viewer = (...roles: string[]): Pick<ViewerAccess, 'memberships'> => ({
  memberships: roles.map((roleCode) => ({ legalEntityId: UUID(90), branchId: UUID(91), roleCode })) as unknown as ViewerAccess['memberships'],
});
const SALES = viewer('sales');
const MANAGER = viewer('manager');
const ALL_COUNTS: Record<DealListFilter, number | null> = { all: 9, owned: 3, assigned: 1, ...NO_WORK_COUNTS };

describe('filter parsing and old deep links', () => {
  it('owned, assigned and unknown values map exactly as before when no work filter applies', () => {
    expect(parseDealListFilter('owned')).toBe('owned');
    expect(parseDealListFilter('assigned')).toBe('assigned');
    for (const bad of [undefined, '', 'mine', 'needs_review', ['owned'], 'DRAFTS', 'drafts ', 'returned_to_me']) expect(parseDealListFilter(bad)).toBe('all');
    // Switch off (or another role): a work filter in the address is All, as today.
    for (const kind of DEAL_WORK_FILTERS) expect(parseDealListFilter(kind)).toBe('all');
    for (const kind of DEAL_WORK_FILTERS) expect(parseDealListFilter(kind, [])).toBe('all');
  });

  it('a work filter is kept only when this person has it; old links still work with the switch on', () => {
    const work = dealWorkFiltersFor({ switchOn: true, intakePromptOn: true, viewer: SALES });
    for (const kind of DEAL_WORK_FILTERS) expect(parseDealListFilter(kind, work)).toBe(kind);
    expect(parseDealListFilter('owned', work)).toBe('owned');
    expect(parseDealListFilter('assigned', work)).toBe('assigned');
    expect(parseDealListFilter('everything', work)).toBe('all');
    const noPrompt = dealWorkFiltersFor({ switchOn: true, intakePromptOn: false, viewer: SALES });
    expect(parseDealListFilter('needs_booking', noPrompt)).toBe('all');
    expect(parseDealListFilter('drafts', noPrompt)).toBe('drafts');
  });

  it('requestedDealWorkFilter names only the four kinds (single values)', () => {
    expect(DEAL_WORK_FILTERS).toEqual(['needs_booking', 'drafts', 'missing_details', 'returned']);
    for (const kind of DEAL_WORK_FILTERS) expect(requestedDealWorkFilter(kind)).toBe(kind);
    for (const other of [undefined, 'all', 'owned', 'assigned', ['drafts'], 'quotation_drafts', 'accepted_to_link']) expect(requestedDealWorkFilter(other)).toBeNull();
  });
});

describe('chip visibility per role and switch', () => {
  it('Sales and Managers get the four chips while the switch is on; Needs booking only with the intake prompt', () => {
    for (const v of [SALES, MANAGER, viewer('sales', 'flight'), viewer('manager', 'accounts')]) {
      expect(holdsDealWorkRole(v)).toBe(true);
      expect(dealWorkFiltersFor({ switchOn: true, intakePromptOn: true, viewer: v })).toEqual(['needs_booking', 'drafts', 'missing_details', 'returned']);
      expect(dealWorkFiltersFor({ switchOn: true, intakePromptOn: false, viewer: v })).toEqual(['drafts', 'missing_details', 'returned']);
      expect(dealWorkFiltersFor({ switchOn: false, intakePromptOn: true, viewer: v })).toEqual([]);
    }
  });

  it('Purchase, Flight, Visa, Accounts and Super Admin keep today’s chips only', () => {
    for (const role of ['purchase', 'flight', 'visa', 'accounts', 'super_admin']) {
      const v = viewer(role);
      expect(holdsDealWorkRole(v)).toBe(false);
      expect(dealWorkFiltersFor({ switchOn: true, intakePromptOn: true, viewer: v })).toEqual([]);
      expect(dealFilters(ALL_COUNTS, 'all', 'id_desc', dealWorkFiltersFor({ switchOn: true, intakePromptOn: true, viewer: v })).chips.map((c) => c.filter)).toEqual([
        'all',
        'owned',
        'assigned',
      ]);
    }
    expect(dealWorkFiltersFor({ switchOn: true, intakePromptOn: true, viewer: viewer() })).toEqual([]);
  });

  it('switch off: exactly the Batch 1 chips (labels, counts, addresses)', () => {
    expect(dealFilters(ALL_COUNTS, 'owned', 'id_asc')).toEqual(dealFilters(ALL_COUNTS, 'owned', 'id_asc', []));
    expect(dealFilters(ALL_COUNTS, 'owned', 'id_asc').chips).toEqual([
      { filter: 'all', label: 'All deals you can see', count: 9, href: '/app/deals?sort=id_asc', current: false },
      { filter: 'owned', label: 'Owned by you', count: 3, href: '/app/deals?sort=id_asc&filter=owned', current: true },
      { filter: 'assigned', label: 'Assigned to you', count: 1, href: '/app/deals?sort=id_asc&filter=assigned', current: false },
    ]);
  });

  it('switch on: the work chips follow, single-select, no count, each a plain address', () => {
    const work = dealWorkFiltersFor({ switchOn: true, intakePromptOn: true, viewer: MANAGER });
    const chips = dealFilters(ALL_COUNTS, 'missing_details', 'id_desc', work).chips;
    expect(chips.map((c) => [c.filter, c.label, c.count, c.href])).toEqual([
      ['all', 'All deals you can see', 9, '/app/deals'],
      ['owned', 'Owned by you', 3, '/app/deals?filter=owned'],
      ['assigned', 'Assigned to you', 1, '/app/deals?filter=assigned'],
      ['needs_booking', 'Needs booking', null, '/app/deals?filter=needs_booking'],
      ['drafts', 'Drafts', null, '/app/deals?filter=drafts'],
      ['missing_details', 'Missing details', null, '/app/deals?filter=missing_details'],
      ['returned', 'Returned', null, '/app/deals?filter=returned'],
    ]);
    expect(chips.filter((c) => c.current).map((c) => c.filter)).toEqual(['missing_details']);
  });
});

describe('addresses and the "after" marker', () => {
  const cursor = { since: '2026-11-20T10:15:30.123456+00:00', dealId: UUID(7) };

  it('a work filter address carries only the filter and the marker (no page, no order, no customer data)', () => {
    expect(dealsListHref('drafts')).toBe('/app/deals?filter=drafts');
    expect(dealsListHref('returned', 4, 'id_asc')).toBe('/app/deals?filter=returned');
    const next = dealsListHref('missing_details', 1, 'id_desc', cursor);
    expect(next).toMatch(/^\/app\/deals\?filter=missing_details&after=[A-Za-z0-9_-]+$/);
    expect(next).not.toContain(cursor.dealId);
    expect(next).not.toContain('2026');
    // The Batch 1 addresses are unchanged.
    expect(dealsListHref('all')).toBe('/app/deals');
    expect(dealsListHref('owned', 2, 'id_asc')).toBe('/app/deals?sort=id_asc&filter=owned&page=2');
    expect(dealsListHref('all', 1, 'id_desc', cursor)).toBe('/app/deals');
  });

  it('the marker round-trips; anything malformed is the first page', () => {
    expect(parseDealWorkCursor(encodeDealWorkCursor(cursor))).toEqual(cursor);
    const url = new URL(`https://crm.example${dealsListHref('drafts', 1, 'id_desc', cursor)}`);
    expect(parseDealWorkCursor(url.searchParams.get('after'))).toEqual(cursor);
    const b64 = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    for (const bad of [
      undefined,
      '',
      ['x'],
      'not base64!',
      'a'.repeat(200),
      b64('no-separator'),
      b64(`not-a-time~${UUID(7)}`),
      b64('2026-11-20T10:15:30Z~not-a-uuid'),
      b64(`~${UUID(7)}`),
    ]) {
      expect(parseDealWorkCursor(bad)).toBeNull();
    }
  });

  it('Show more and Back to the start', () => {
    expect(dealWorkMore('drafts', null, null)).toEqual({ moreHref: null, startHref: null });
    expect(dealWorkMore('drafts', cursor, null)).toEqual({ moreHref: dealsListHref('drafts', 1, 'id_desc', cursor), startHref: null });
    expect(dealWorkMore('returned', null, cursor)).toEqual({ moreHref: null, startHref: '/app/deals?filter=returned' });
  });
});

describe('Home rows open the filtered Deals list only while the switch is on', () => {
  const ZERO: MyWorkCounts = {
    waitingForMe: 0, returnedToMe: 0, missingDetails: 0, intakeNeeded: 0, receiptsToVerify: null, requestsToApprove: null,
    draftsToContinue: 0,
  } as MyWorkCounts;
  const counts: MyWorkCounts = { ...ZERO, waitingForMe: 3, draftsToContinue: 3, returnedToMe: 2, missingDetails: 1, intakeNeeded: 4 };
  const roles = { ...NO_HOME_ROLES, bookings: true };
  const hrefs = (work?: Parameters<typeof homeRows>[2]) => Object.fromEntries(homeRows(counts, roles, work).map((r) => [r.key, r.href]));

  it('off, absent or unread: every row opens /app/deals as before', () => {
    const today = { draftsToContinue: '/app/deals', returnedToMe: '/app/deals', missingDetails: '/app/deals', intakeNeeded: '/app/deals' };
    expect(hrefs()).toEqual(today);
    expect(hrefs(null)).toEqual(today);
    expect(hrefs({ on: false, intakePrompt: true })).toEqual(today);
  });

  it('on: Open drafts, Fix bookings, Complete drafts and Start bookings open their filters', () => {
    expect(hrefs({ on: true, intakePrompt: true })).toEqual({
      draftsToContinue: '/app/deals?filter=drafts',
      returnedToMe: '/app/deals?filter=returned',
      missingDetails: '/app/deals?filter=missing_details',
      intakeNeeded: '/app/deals?filter=needs_booking',
    });
    // The links are the Deals list's own addresses for those chips.
    for (const kind of DEAL_WORK_FILTERS) expect(dealsWorkHref(kind, { on: true, intakePrompt: true })).toBe(dealsListHref(kind));
  });

  it('on with the intake prompt off: Start bookings keeps /app/deals (no Needs booking chip then)', () => {
    expect(hrefs({ on: true, intakePrompt: false }).intakeNeeded).toBe('/app/deals');
    expect(dealsWorkHref('needs_booking', { on: true, intakePrompt: false })).toBe('/app/deals');
  });

  it('other roles’ rows are unchanged by the switch', () => {
    const accounts = homeRows({ ...ZERO, waitingForMe: 2, receiptsToVerify: 1 }, { ...NO_HOME_ROLES, accounts: true }, { on: true, intakePrompt: true });
    expect(accounts.every((r) => !r.href.startsWith('/app/deals?filter='))).toBe(true);
  });
});

describe('the switch is wired end to end', () => {
  it('is the sixth workflow switch, with words, an optional reason and a detail', () => {
    expect(WORKFLOW_SETTING_KEYS).toContain('deals_work_filters');
    // Phone search (20261211000200) follows it as the seventh.
    expect(WORKFLOW_SWITCH_KEYS.indexOf('deals_work_filters')).toBe(5);
    expect(SWITCH_WORDS.deals_work_filters.title).toBe(WORKFLOW_SETTING_LABEL.deals_work_filters.title);
    expect(WORKFLOW_SETTING_LABEL.deals_work_filters.detail).toMatch(/^On: .*Off: /);
    expect(switchReasonRule('deals_work_filters')).toBe('optional');
    expect(DEAL_FILTER_LABEL).toMatchObject({ needs_booking: 'Needs booking', drafts: 'Drafts', missing_details: 'Missing details', returned: 'Returned' });
  });
});

describe('loaders', () => {
  type Reply = { data: unknown; error: { code?: string } | null };
  function staff(reply: Reply) {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const supabase = {
      rpc: async (fn: string, args?: Record<string, unknown>) => {
        calls.push([fn, args]);
        return reply;
      },
      from: () => {
        throw new Error('no table read expected');
      },
    };
    return { staff: { supabase, userId: UUID(1) } as never, calls };
  }
  const EMPTY = { applies: true, available: true, rows: [], hasMore: false, next: null };

  it('loadMyWorkList asks for the oldest first only when told to (the B1-3 call is unchanged)', async () => {
    const plain = staff({ data: EMPTY, error: null });
    await loadMyWorkList(plain.staff, 'drafts');
    expect(plain.calls).toEqual([['my_work_list', { p_kind: 'drafts', p_after: null, p_limit: 20 }]]);
    const oldest = staff({ data: EMPTY, error: null });
    const after = { since: '2026-11-20T10:15:30Z', dealId: UUID(7) };
    await loadMyWorkList(oldest.staff, 'returned', { after, limit: 50, oldestFirst: true });
    expect(oldest.calls).toEqual([['my_work_list', { p_kind: 'returned', p_after: after, p_limit: 50, p_oldest_first: true }]]);
  });

  it('loadDealWorkPage: 50 per page, longest waiting first; failures and a switched-off prompt are "unavailable", never an empty list', async () => {
    const ok = staff({ data: EMPTY, error: null });
    expect(await loadDealWorkPage(ok.staff, 'drafts', null)).toEqual({ state: 'ok', items: [], next: null });
    expect(ok.calls).toEqual([['my_work_list', { p_kind: 'drafts', p_after: null, p_limit: 50, p_oldest_first: true }]]);
    expect(await loadDealWorkPage(staff({ data: { applies: false }, error: null }).staff, 'returned', null)).toEqual({ state: 'ok', items: [], next: null });
    expect(await loadDealWorkPage(staff({ data: { applies: true, available: false, reason: 'switched_off' }, error: null }).staff, 'needs_booking', null)).toEqual({ state: 'unavailable' });
    expect(await loadDealWorkPage(staff({ data: null, error: { code: '22023' } }).staff, 'drafts', null)).toEqual({ state: 'unavailable' });
    expect(await loadDealWorkPage(staff({ data: null, error: { code: 'PGRST202' } }).staff, 'drafts', null)).toEqual({ state: 'unavailable' });
    expect(await loadDealWorkPage(staff({ data: { applies: 'x' }, error: null }).staff, 'drafts', null)).toEqual({ state: 'unavailable' });
  });
});

describe('work list rows: one bad title never hides the page (review P2-3)', () => {
  const row = (n: number, title: unknown) => ({ dealId: UUID(n), reference: `SYN-${n}`, title, branchId: UUID(91), since: '2026-11-20T00:00:00Z' });
  const page = (rows: unknown[]) => ({ applies: true, available: true, rows, hasMore: false, next: null });

  it('an empty, blank, missing or non-text title shows the Deal reference; the other rows are untouched', () => {
    const missing = { dealId: UUID(4), reference: 'SYN-4', branchId: UUID(91), since: '2026-11-20T00:00:00Z' };
    const parsed = toMyWorkListPage(page([row(1, 'Synthetic customer trip'), row(2, ''), row(3, '   '), missing, row(5, null), row(6, 42)]));
    expect(parsed).not.toBeNull();
    const rows = parsed && parsed.applies && parsed.available ? parsed.rows : [];
    expect(rows.map((r) => [r.dealId, r.title])).toEqual([
      [UUID(1), 'Synthetic customer trip'], [UUID(2), 'SYN-2'], [UUID(3), 'SYN-3'], [UUID(4), 'SYN-4'], [UUID(5), 'SYN-5'], [UUID(6), 'SYN-6'],
    ]);
  });

  it('an over-long title is shortened to the limit with an ellipsis; a title at the limit is kept whole', () => {
    const atLimit = 'a'.repeat(MY_WORK_LIST_TITLE_MAX);
    const parsed = toMyWorkListPage(page([row(1, 'b'.repeat(5000)), row(2, atLimit)]));
    const rows = parsed && parsed.applies && parsed.available ? parsed.rows : [];
    expect(rows).toHaveLength(2);
    expect(Array.from(rows[0]!.title)).toHaveLength(MY_WORK_LIST_TITLE_MAX);
    expect(rows[0]!.title.endsWith('…')).toBe(true);
    expect(rows[1]!.title).toBe(atLimit);
    // Counted in characters, so an emoji is never cut in half.
    const emoji = workListRowTitle('🙂'.repeat(MY_WORK_LIST_TITLE_MAX + 1), 'SYN-9');
    expect(Array.from(emoji)).toHaveLength(MY_WORK_LIST_TITLE_MAX);
    expect(emoji.startsWith('🙂')).toBe(true);
  });

  it('ids, reference, since and version are still checked: a malformed row still means "did not load", never a wrong row', () => {
    expect(toMyWorkListPage(page([row(1, 'ok'), { ...row(2, 'ok'), dealId: 'x' }]))).toBeNull();
    expect(toMyWorkListPage(page([{ ...row(1, 'ok'), branchId: 'x' }]))).toBeNull();
    expect(toMyWorkListPage(page([{ ...row(1, 'ok'), reference: '' }]))).toBeNull();
    expect(toMyWorkListPage(page([{ ...row(1, 'ok'), since: '' }]))).toBeNull();
    expect(toMyWorkListPage(page([{ ...row(1, 'ok'), versionNo: 0 }]))).toBeNull();
  });

  it('the loader returns the page (not "did not load") when one row has a bad title', async () => {
    const supabase = { rpc: async () => ({ data: page([row(1, ''), row(2, 'c'.repeat(600))]), error: null }) };
    const result = await loadMyWorkList({ supabase } as never, 'drafts', { oldestFirst: true });
    expect(result.state).toBe('ok');
    const rows = result.state === 'ok' && result.page.applies && result.page.available ? result.page.rows : [];
    expect(rows.map((r) => r.title === 'SYN-1' || r.title.endsWith('…'))).toEqual([true, true]);
  });
});

describe('DealsListScreen with work filters', async () => {
  const { DealsListScreen, NOTHING_WAITING_TEXT } = await import('@/views/deals-list-view');
  type Props = Parameters<typeof DealsListScreen>[0];
  const row: Props['rows'][number] = {
    id: UUID(1),
    reference: 'BX-900420',
    title: 'Synthetic Goa trip',
    branchName: 'Jodhpur',
    owner: { kind: 'you' },
    testRecord: true,
    late: false,
    details: { relation: 'owner', createdOn: '2026-10-06' },
  };
  const work = dealWorkFiltersFor({ switchOn: true, intakePromptOn: true, viewer: SALES });
  const props = (filter: DealListFilter, over: Partial<Props> = {}): Props => ({
    rows: [row],
    filters: dealFilters(ALL_COUNTS, filter, 'id_desc', work),
    freshness: { state: 'unknown' },
    pager: { from: 1, to: 1, total: 1, previousHref: null, nextHref: null },
    sort: { current: 'id_desc', newestHref: '/app/deals', oldestHref: '/app/deals?sort=id_asc' },
    chipRow: 'pills',
    ...over,
  });
  const html = (p: Props) => renderToStaticMarkup(createElement(DealsListScreen, p));

  it('pill chips: links in a labelled nav, the current one marked by aria-current and a check, no counts, names for screen readers', () => {
    const out = html(props('drafts', { workList: { moreHref: null, startHref: null } }));
    expect(out).toContain('data-slot="chip-filter"');
    expect(out).toContain('aria-label="Filter deals"');
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
    expect(out).toMatch(/aria-current="page" data-filter="drafts"/);
    expect(out).not.toContain('role="radio"');
    expect(out).not.toContain('(9)');
    expect(out).not.toContain('Counts include all pages.');
    expect(out).toContain('Returned<span class="sr-only">: bookings returned by Accounts</span>');
    expect(out).toContain('Assigned to you<span class="sr-only">, owned by someone else</span>');
    for (const kind of DEAL_WORK_FILTERS) expect(out).toContain(`href="/app/deals?filter=${kind}"`);
  });

  it('a work page: longest waiting first, Show more instead of the pager and the order switch', () => {
    const more = dealsListHref('drafts', 1, 'id_desc', { since: '2026-11-20T10:15:30Z', dealId: UUID(7) });
    const out = html(props('drafts', { workList: { moreHref: more, startHref: null } }));
    expect(out).toContain('data-slot="work-list-more"');
    expect(out).toContain(`href="${more.replace(/&/g, '&amp;')}"`);
    expect(out).toContain('Show more<span class="sr-only"> waiting deals</span>');
    expect(out).toContain('1 deal shown, longest waiting first');
    expect(out).toContain('Order: longest waiting first');
    expect(out).not.toContain('data-slot="list-pager"');
    expect(out).not.toContain('Newest first');
    expect(out).not.toContain('Back to the start');
    const later = html(props('drafts', { workList: { moreHref: null, startHref: '/app/deals?filter=drafts' } }));
    expect(later).toContain('Back to the start');
    expect(later).not.toContain('Show more');
  });

  it('an empty work filter says Nothing waiting (C8) with a way back to all deals', () => {
    const out = html(props('returned', { rows: [], workList: { moreHref: null, startHref: null } }));
    expect(out).toContain(NOTHING_WAITING_TEXT);
    expect(out).toContain('No deal is in Returned for you right now.');
    expect(out).toContain('Show all deals');
    expect(out).not.toContain('Nothing matches this filter');
  });

  it('a work list that did not load: All with one line, the chips still offered', () => {
    const out = html(props('all', { notice: 'Drafts did not load. Showing all deals you can see instead. Reload to try again; nothing is affected.' }));
    expect(out).toContain('data-slot="work-filter-notice"');
    expect(out).toContain('Drafts did not load.');
    expect(out).toMatch(/aria-current="page" data-filter="all"/);
    expect(out).toContain('data-slot="list-pager"');
  });

  it('switch off (counts row): today’s chips and pager, no work parts', () => {
    const out = html(props('all', { chipRow: 'counts', filters: dealFilters(ALL_COUNTS, 'all') }));
    expect(out).toContain('data-slot="filter-chips"');
    expect(out).not.toContain('data-slot="chip-filter"');
    expect(out).toContain('(9)');
    expect(out).toContain('Counts include all pages.');
    expect(out).not.toContain('work-list-more');
    expect(out).not.toContain('Needs booking');
  });
});
