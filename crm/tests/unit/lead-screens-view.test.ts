import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { LeadWorkspaceVM } from '@/modules/deals/workspace-contract';
import { type LeadListRowVM, LeadsListScreen, LeadWorkspaceView } from '@/views/lead-views';

/**
 * Direction A Batch 1 Leads screens (LE-01 list, LE-02 record), after the
 * declutter (3 December 2026): owner column instead of "why you can see it",
 * Bitrix codes never given invented names (the code is named in the cell, as
 * there is no Details fold any more), no line under the title, exact counts
 * with their scope, true pager, a Lead page with one view and no quotation
 * action, and no contact or money fields.
 */

const row: LeadListRowVM = {
  id: 'l1',
  reference: 'BXL-700601',
  title: 'Synthetic Udaipur weekend',
  status: { code: 'UC_SYN7', name: null, labelState: 'switched_off' },
  source: { code: 'WEBFORM', name: 'CRM form', labelState: 'named' },
  owner: { kind: 'you' },
  branchName: 'Delhi',
  createdInBitrixAt: '2026-10-04T04:12:00Z',
  late: true,
  details: { sourceLeadId: '700601', lastCheckedAt: '2026-10-03T06:00:00Z', relation: 'owner' },
};
const list = (rows: LeadListRowVM[] = [row], filter: 'all' | 'mine' = 'all') =>
  renderToStaticMarkup(
    createElement(LeadsListScreen, {
      rows,
      filters: {
        chips: [
          { filter: 'all', label: 'All', count: 160, href: '/app/leads', current: filter === 'all' },
          { filter: 'mine', label: 'Mine', count: 12, href: '/app/leads?filter=mine', current: filter === 'mine' },
        ],
        scopeText: 'Counts include all pages.',
      },
      freshness: { state: 'known', oldestCheckedAt: '2026-10-03T06:00:00Z', anyLate: true },
      pager: rows.length ? { from: 1, to: rows.length, total: 160, previousHref: null, nextHref: '/app/leads?page=2' } : { from: 0, to: 0, total: 0, previousHref: null, nextHref: null },
      now: '2026-10-04T12:00:00Z',
    }),
  );

describe('LeadsListScreen', () => {
  it('columns: customer and trip, status, source, owner, branch, created; no Details and no "why you can see it" column', () => {
    const html = list();
    const heads = (html.match(/<th[\s>][^]*?<\/th>/g) ?? []).map((h) => h.replace(/<[^>]+>/g, ''));
    expect(heads).toEqual(['Customer and trip', 'Status', 'Source', 'Owner', 'Branch', 'Created']);
    expect(html).not.toContain('Why you can see it');
    expect(html).not.toContain('data-slot="row-details"');
    expect(html).not.toContain('You see this lead because');
  });

  it('unknown status names its Bitrix code in the cell; a named source shows the Bitrix name as plain words', () => {
    const html = list();
    expect(html).toContain('Status not recognised (Bitrix code UC_SYN7)');
    expect(html).not.toContain('(code in details)');
    expect(html).toContain('CRM form');
    // Declutter: no Bitrix tag icon in front of a name (the tag icon's own classes in list-parts.tsx BitrixName).
    expect(html).not.toContain('mt-1.5 size-3.5 shrink-0 text-faint');
    // DA-94a: no separate names-off line for staff who cannot change the switch.
    expect(html).not.toContain('Bitrix names are not switched on yet');
  });

  it('just the title (no line under it, no freshness or sort line); late row badge in words; counts with their scope; true pager', () => {
    const html = list();
    expect(html.match(/<h1[^>]*>(.*?)<\/h1>/)?.[1]).toBe('Leads');
    expect(html).not.toMatch(/Leads from Bitrix|Bitrix Leads come in/);
    expect(html).not.toContain('data-slot="freshness"');
    expect(html).not.toContain('Bitrix data updated');
    expect(html).not.toContain('Sorted by Bitrix lead number');
    expect(html).toMatch(/data-tone="warning"[^>]*>.*?Not updated from Bitrix for over a day/);
    expect(html).toContain('(160)');
    expect(html).toContain('Counts include all pages.');
    expect(html).toContain('1–1 of 160 leads');
    expect(html).toContain('href="/app/leads?page=2"');
  });

  it('no contact details or money in the markup', () => {
    expect(list()).not.toMatch(/₹|phone|e-?mail|@/i);
  });

  it('empty and filtered-empty states are honest and distinct', () => {
    expect(list([])).toContain('No Leads to show');
    const mine = list([], 'mine');
    expect(mine).toContain('Nothing matches this filter');
    expect(mine).toContain('Clear filters');
  });
});

const workspace = (over: Partial<LeadWorkspaceVM> = {}): LeadWorkspaceVM => ({
  header: {
    leadId: 'l1',
    reference: 'BXL-700601',
    title: 'Synthetic Udaipur weekend',
    status: { code: 'UC_SYN7', name: null, labelState: 'switched_off' },
    owner: { kind: 'you' },
    branchName: 'Delhi',
    bitrixLate: false,
    next: { text: 'follow up in Bitrix' },
    canCreateQuotation: false,
  },
  tabs: [{ tab: 'overview', label: 'Overview', href: '/app/leads/l1', current: true }],
  current: 'overview',
  overview: { source: { code: 'WEBFORM', name: 'CRM form', labelState: 'named' }, createdInBitrixAt: '2026-10-04T04:12:00Z', branchName: 'Delhi', owner: { kind: 'you' } },
  bitrix: {
    sourceLeadId: '700601',
    status: { code: 'UC_SYN7', name: null, labelState: 'switched_off' },
    source: { code: 'WEBFORM', name: 'CRM form', labelState: 'named' },
    createdInBitrixAt: '2026-10-04T04:12:00Z',
    lastCheckedAt: '2026-10-04T11:40:00Z',
    lastChangeAt: '2026-10-04T11:10:00Z',
    relation: 'owner',
  },
  ...over,
});
const record = (w: LeadWorkspaceVM) => renderToStaticMarkup(createElement(LeadWorkspaceView, { workspace: w }));

describe('LeadWorkspaceView', () => {
  it('one h1; "Next:" without the owner\'s name; no "New quotation" and no tab strip for the one view', () => {
    const html = record(workspace());
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain('Next:</span> follow up in Bitrix');
    expect(html).not.toContain('· You');
    expect(html).not.toContain('New quotation');
    expect(html).not.toContain('data-slot="lead-primary"');
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain('>Quotations<');
    expect(html).not.toContain('Bitrix details');
  });

  it('no header "Details" fold; the status names its code when it is not recognised', () => {
    const html = record(workspace());
    expect(html).not.toMatch(/<summary[^>]*>[^<]*Details/);
    expect(html).not.toContain('<details');
    expect(html).toContain('Status not recognised (Bitrix code UC_SYN7)');
  });

  it('Overview rows: Source, Created, Branch, Bitrix lead; the owner is in the header only', () => {
    const html = record(workspace());
    const labels = (html.match(/<dt[^>]*>(.*?)<\/dt>/g) ?? []).map((d) => d.replace(/<[^>]+>/g, ''));
    expect(labels).toEqual(['Source', 'Created', 'Branch', 'Bitrix Lead']);
    expect(html).toContain('#700601');
    expect(html).toContain('CRM form');
    expect(html).not.toContain('You see this lead because');
  });

  it('an old ?tab=quotations or ?tab=bitrix address still shows Overview; a missing Overview says so', () => {
    expect(record(workspace({ current: 'quotations' }))).toContain('#700601');
    expect(record(workspace({ overview: undefined }))).toContain('Overview did not load.');
  });

  it('a second tab, if one ever comes back, brings the strip back', () => {
    const w = workspace({ tabs: [...workspace().tabs, { tab: 'bitrix', label: 'Bitrix details', href: '/app/leads/l1?tab=bitrix', current: false }] });
    expect(record(w)).toContain('Bitrix details');
  });

  it('late warning under the title', () => {
    expect(record(workspace({ header: { ...workspace().header, bitrixLate: true } }))).toContain(
      'Not updated from Bitrix for over a day. Check the lead in Bitrix before you rely on it.',
    );
  });

  it('no contact details or money in the record markup', () => {
    expect(record(workspace())).not.toMatch(/₹|phone|e-?mail|@/i);
  });
});
