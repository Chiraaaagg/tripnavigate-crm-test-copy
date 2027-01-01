import { createElement, Fragment, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTICE_ERROR_TEXT } from '@/modules/notices/contracts';

/** The open bell panel, without the pop-over (it renders nothing on the server). */

const store = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('@/views/notices/provider', () => ({ useNotices: () => store.ctx }));
vi.mock('radix-ui', async (original) => {
  const Pass = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children);
  const Content = ({ children }: { children?: ReactNode }) => createElement('section', { id: 'panel' }, children);
  return { ...(await original<typeof import('radix-ui')>()), Popover: { Root: Pass, Trigger: Pass, Portal: Pass, Content } };
});

const { NoticeBell } = await import('@/views/notices/bell');

function panel(view: 'inbox' | 'history' | 'settings', otherPerson: boolean): string {
  store.ctx = {
    state: {
      loaded: true, stale: true, sessionEnded: true, otherPerson, audioLocked: true, saveFailed: new Set(), popupsOn: true, popupPermission: 'default',
      inbox: { enabled: true, unreadCount: 0, urgentCount: 0, latestSeq: null, soundOn: true, items: [] },
    },
    grouped: { urgent: [], entries: [] },
    deviceAlerts: null,
    preview: { view },
  };
  const html = renderToStaticMarkup(createElement(NoticeBell, { id: 'bell' }));
  return html.slice(html.indexOf('<section id="panel">'));
}
const words = (html: string) => html.replace(/<[^>]*>/g, '|').split('|').filter(Boolean);

describe('the open bell panel when somebody else is signed in', () => {
  beforeEach(() => {
    store.ctx = null;
  });

  it.each(['inbox', 'history', 'settings'] as const)('opened at %s: the title and the session line, and nothing to press', (view) => {
    const html = panel(view, true);
    expect(words(html)).toEqual(['Notices', NOTICE_ERROR_TEXT.session]);
    expect(html).not.toMatch(/<(button|a|input)\b/);
  });

  it.each(['inbox', 'history', 'settings'] as const)('an ordinary ended session keeps the %s view as it was', (view) => {
    const html = panel(view, false);
    expect(words(html)).toContain(NOTICE_ERROR_TEXT.session);
    expect(html).toMatch(/<button\b/);
    expect(words(html).length).toBeGreaterThan(3);
  });
});
