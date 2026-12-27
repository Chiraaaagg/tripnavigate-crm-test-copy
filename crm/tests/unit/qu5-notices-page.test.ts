import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NOTICES_PAGE_PATH, NOTICES_PAGE_TEXT as T, type NoticeInboxDTO, type NoticeItemDTO, noticesPageHref, parseNoticesPageView } from '@/modules/notices/contracts';
import { groupNotices } from '@/modules/notices/group';
import { NoticesPageBody, NoticesPageTabs, noticesPagePhase, unreadModel } from '@/views/notices/page-view';
import { noticeBadgeCount } from '@/views/notices/rows';

/**
 * Issues batch 5 (contract 4.6 and 5.5): the Notices page. View parsing, the
 * Unread tab's number equals the bell badge (one function, noticeBadgeCount),
 * the Unread list is the bell inbox's, and the loading, failed and switched
 * off states. Behaviour in the browser (marks, focus, axe, zoom, phone width):
 * tests/e2e/qu5-notices.e2e.ts.
 */

const src = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const read = (path: string) => readFileSync(resolve(src, path), 'utf8');

let n = 0;
const item = (over: Partial<NoticeItemDTO> = {}): NoticeItemDTO => {
  n += 1;
  return {
    noticeId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    seq: n,
    kind: 'task_new',
    priority: 'normal',
    escalated: false,
    createdAt: new Date(Date.UTC(2026, 11, 16, 6, 0, 0) + n * 3 * 3_600_000).toISOString(),
    readAt: null,
    doneAt: null,
    resolvedAt: null,
    resolvedReason: null,
    dealId: `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    dealReference: `SYN-${n}`,
    taskId: null,
    department: 'purchase',
    params: { dealReference: `SYN-${n}` },
    link: null,
    ...over,
  };
};
const inbox = (items: NoticeItemDTO[], over: Partial<NoticeInboxDTO> = {}): NoticeInboxDTO => ({
  enabled: true,
  unreadCount: items.filter((i) => i.doneAt === null && i.resolvedAt === null).length,
  urgentCount: items.filter((i) => i.priority === 'urgent').length,
  latestSeq: items.length > 0 ? items[items.length - 1]!.seq : null,
  soundOn: false,
  items,
  ...over,
});
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);

describe('view parsing and addresses', () => {
  it('?view=all opens All; anything else (nothing, unknown, a list, wrong case) opens Unread', () => {
    expect(parseNoticesPageView('all')).toBe('all');
    for (const v of [undefined, '', 'unread', 'ALL', 'history', ['all'], ['all', 'unread']]) expect(parseNoticesPageView(v as never), String(v)).toBe('unread');
  });

  it('tab addresses: Unread keeps the bare address, All adds view=all', () => {
    expect(NOTICES_PAGE_PATH).toBe('/app/notices');
    expect(noticesPageHref('unread')).toBe('/app/notices');
    expect(noticesPageHref('all')).toBe('/app/notices?view=all');
  });

  it('the route reads view from the awaited searchParams and checks the staff session first', () => {
    const route = read('app/app/notices/page.tsx');
    expect(route).toMatch(/await requireStaff\(\);[\s\S]*await searchParams/);
    expect(route).toContain('parseNoticesPageView(params.view)');
    expect(route).toContain("title: 'Notices'");
  });
});

describe('the Unread number equals the bell badge', () => {
  it('is the inbox unread count once loaded and switched on', () => {
    const box = inbox([item(), item(), item({ priority: 'urgent' })]);
    expect(noticeBadgeCount({ state: { loaded: true, inbox: box } })).toBe(box.unreadCount);
    expect(noticeBadgeCount({ state: { loaded: true, inbox: box } })).toBe(3);
  });

  it('is 0 before the first load, with no inbox, or when notices are switched off', () => {
    const box = inbox([item()]);
    expect(noticeBadgeCount({ state: { loaded: false, inbox: box } })).toBe(0);
    expect(noticeBadgeCount({ state: { loaded: true, inbox: null } })).toBe(0);
    expect(noticeBadgeCount({ state: { loaded: true, inbox: { ...box, enabled: false } } })).toBe(0);
  });

  it('the bell reads the same field (inbox.unreadCount) for its badge', () => {
    expect(read('views/notices/bell.tsx')).toContain('const unread = inbox.unreadCount;');
  });

  it('the tab says the number to screen readers as "{n} unread"', () => {
    const out = html(createElement(NoticesPageTabs, { view: 'unread', count: 4 }));
    expect(out).toContain('aria-label="Notice views"');
    expect(out).toContain(', 4 unread');
    expect(out).toContain('href="/app/notices"');
    expect(out).toContain('href="/app/notices?view=all"');
    expect(out).toMatch(/aria-current="page"[^>]*>[\s\S]*Unread/);
  });

  it('no number on the tab while the page is not ready', () => {
    const out = html(createElement(NoticesPageTabs, { view: 'all', count: null }));
    expect(out).not.toContain('unread</span>');
    expect(out).toContain('>All<');
  });
});

describe('the Unread list is the bell inbox list', () => {
  it('urgent first; only open normal notices; groups stay groups', () => {
    const urgent = item({ priority: 'urgent' });
    const open = item();
    const done = item({ doneAt: '2026-12-16T09:00:00Z', readAt: '2026-12-16T09:00:00Z' });
    const dealId = 'd0000000-0000-4000-8000-0000000000aa';
    const g1 = item({ dealId, dealReference: 'SYN-G', createdAt: '2026-12-17T10:00:00Z' });
    const g2 = item({ dealId, dealReference: 'SYN-G', createdAt: '2026-12-17T10:05:00Z' });
    const model = unreadModel(groupNotices([urgent, open, done, g1, g2]));
    expect(model.urgent.map((i) => i.noticeId)).toEqual([urgent.noticeId]);
    const ids = model.lines.flatMap((l) => (l.type === 'single' ? [l.item.noticeId] : l.items.map((i) => i.noticeId)));
    expect(ids).toContain(open.noticeId);
    expect(ids).not.toContain(done.noticeId);
    expect(ids).not.toContain(urgent.noticeId);
    expect(model.lines.some((l) => l.type === 'group' && l.items.length === 2)).toBe(true);
  });

  it('an empty inbox gives no lines', () => {
    const model = unreadModel(groupNotices([]));
    expect(model.urgent).toEqual([]);
    expect(model.lines).toEqual([]);
  });
});

describe('page phases', () => {
  const box = inbox([item()]);
  const state = (over: Partial<{ loaded: boolean; inbox: NoticeInboxDTO | null; stale: boolean }>) => ({ state: { loaded: true, inbox: box, stale: false, ...over } });

  it('no store yet: loading on the first frame, switched off after it', () => {
    expect(noticesPagePhase(null, false)).toBe('loading');
    expect(noticesPagePhase(null, true)).toBe('off');
  });

  it('not loaded: loading, or failed once the first read went stale', () => {
    expect(noticesPagePhase(state({ loaded: false, inbox: null }), true)).toBe('loading');
    expect(noticesPagePhase(state({ loaded: false, inbox: null, stale: true }), true)).toBe('failed');
  });

  it('switched off by the company switch: off; otherwise ready', () => {
    expect(noticesPagePhase(state({ inbox: { ...box, enabled: false } }), true)).toBe('off');
    expect(noticesPagePhase(state({}), true)).toBe('ready');
  });

  it('loading says "Loading notices" politely', () => {
    const out = html(createElement(NoticesPageBody, { view: 'unread', phase: 'loading' }));
    expect(out).toContain('role="status"');
    expect(out).toContain(T.loading);
  });

  it('failed: a warning with the fixed words', () => {
    const out = html(createElement(NoticesPageBody, { view: 'all', phase: 'failed' }));
    expect(out).toContain('role="alert"');
    expect(out).toContain('Notices could not be loaded');
    expect(out).toContain('Nothing was changed. Reload the page.');
  });

  it('switched off: the fixed words and a link to Home', () => {
    const out = html(createElement(NoticesPageBody, { view: 'unread', phase: 'off' }));
    expect(out).toContain('Notices are switched off');
    expect(out).toContain('Your work lists on Home show everything that needs you.');
    expect(out).toMatch(/<a [^>]*href="\/app"[^>]*>Go to Home<\/a>/);
  });
});

describe('page wording and structure', () => {
  it('every string of contract 5.5, with no em dash', () => {
    expect(T).toMatchObject({
      title: 'Notices',
      description: 'What happened on your work, newest first. The bell keeps sound and alerts.',
      tabsLabel: 'Notice views',
      urgentHelp: 'Stays until you open it or press Done',
      normal: 'New',
      markAllRead: 'Mark all read',
      markedAll: 'All normal notices marked read. Urgent ones stay until opened or Done.',
      emptyTitle: 'No unread notices',
      emptyText: 'New work and decisions show here. Your work lists on Home always show everything.',
      allCaption: 'Last 30 days, newest first',
      showOlder: 'Show older',
      allEmpty: 'No notices in the last 30 days.',
      bellLink: 'Open the Notices page',
    });
    for (const v of Object.values(T)) if (typeof v === 'string') expect(v).not.toContain('—');
  });

  it('the page is a leaf subscriber of the notices store (no context wrapper, no second connection)', () => {
    const view = read('views/notices/page-view.tsx');
    expect(view).toContain("from './provider'");
    expect(view).not.toMatch(/createContext|NoticesProvider|startNoticeLive|fetchNoticeInbox/);
    // The heading the focus returns to after a mark.
    expect(view).toContain("NOTICES_PAGE_HEADING_ID = 'notices-page-heading'");
  });

  it('the bell links to the page before its history button and closes the panel', () => {
    const bell = read('views/notices/bell.tsx');
    const link = bell.indexOf('NOTICES_PAGE_TEXT.bellLink');
    const history = bell.indexOf('onClick={onHistory}');
    expect(link).toBeGreaterThan(-1);
    expect(link).toBeLessThan(history);
    expect(bell).toMatch(/<Link href=\{NOTICES_PAGE_PATH\} onClick=\{close\}/);
  });
});
