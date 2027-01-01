'use client';

import { BellOff } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn, focusRing } from '@/components/ui/cn';
import { Notice } from '@/components/ui/notice';
import { PageHeader } from '@/components/ui/page-header';
import { StateBlock } from '@/components/ui/state-block';
import { Tabs } from '@/components/ui/tabs';
import { isShownUrgent, isUnread, NOTICE_TEXT, NOTICES_PAGE_TEXT as T, noticesPageHref, type NoticesPageView } from '@/modules/notices/contracts';
import type { GroupedNotices, NoticeEntry } from '@/modules/notices/group';
import { useNotices, type NoticesState } from './provider';
import { GroupRow, NoticeRow, noticeBadgeCount } from './rows';
import type { NoticeHistory } from './types';

/*
 * The Notices page (issues batch 5, contract 4.6 and 5.5): Unread (the bell
 * inbox's content: urgent first, then new notices grouped per Deal, "Mark
 * all read") and All (the bell's 30-day history, read only, "Show older").
 * Marks go through the same shared store as the bell (ctx.mark,
 * ctx.markAllRead), so the bell, the menu count and this page change
 * together. This component is a LEAF subscriber of the external notices
 * store (provider.tsx): nothing wraps the page in a context, so a bell
 * update never reaches a streaming Suspense boundary (the duplicate-id
 * problem described in provider.tsx). 21st.dev idea: "Notification Center"
 * (All / Unread tabs with counts, a "kept for 30 days" line); built on the
 * CRM kit and the bell's own rows (rows.tsx).
 */

export const NOTICES_PAGE_HEADING_ID = 'notices-page-heading';
const HEADING_SELECTOR = `#${NOTICES_PAGE_HEADING_ID}`;
const MARK_ALL_STATUS_ID = 'notices-mark-all-status';

/** What the page can show: the store is not there yet, failed (or somebody else is signed in now), switched off, or ready. */
export type NoticesPagePhase = 'loading' | 'failed' | 'off' | 'ready';

/**
 * `ctx` is useNotices(); `settled` is false until the first frame after mount (the store is published by the
 * layout's notices host in its own effect, after this page's first render). null after that = no notices config
 * or switched off.
 */
export function noticesPagePhase(ctx: { state: Pick<NoticesState, 'loaded' | 'inbox' | 'stale'> & Partial<Pick<NoticesState, 'otherPerson'>> } | null, settled: boolean): NoticesPagePhase {
  if (!ctx) return settled ? 'off' : 'loading';
  if (ctx.state.otherPerson) return 'failed';
  if (!ctx.state.loaded) return ctx.state.stale ? 'failed' : 'loading';
  if (!ctx.state.inbox || !ctx.state.inbox.enabled) return 'off';
  return 'ready';
}

/** The Unread view's lines: open urgent notices, and the normal entries that are still open (as the bell's inbox). */
export function unreadModel(grouped: GroupedNotices): { urgent: GroupedNotices['urgent']; lines: NoticeEntry[] } {
  return { urgent: grouped.urgent, lines: grouped.entries.filter((e) => e.type === 'group' || isUnread(e.item)) };
}

export function NoticesPageView({ view }: { view: NoticesPageView }) {
  const ctx = useNotices();
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setSettled(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const phase = noticesPagePhase(ctx, settled);
  const count = ctx ? noticeBadgeCount(ctx) : 0;
  return (
    <div className="flex flex-col gap-4 font-sans">
      <PageHeader
        className="mb-0"
        title={
          <span id={NOTICES_PAGE_HEADING_ID} tabIndex={-1} className="outline-none">
            {T.title}
          </span>
        }
        description={T.description}
      />
      <NoticesPageTabs view={view} count={phase === 'ready' ? count : null} />
      <NoticesPageBody view={view} phase={phase} />
    </div>
  );
}

/** Tab row: "Unread" with the bell's number (read out as "{n} unread"), and "All". */
export function NoticesPageTabs({ view, count }: { view: NoticesPageView; count: number | null }) {
  return (
    <Tabs
      label={T.tabsLabel}
      items={[
        {
          href: noticesPageHref('unread'),
          current: view === 'unread',
          label: (
            <>
              {T.unread}
              {count !== null ? (
                <>
                  <span aria-hidden="true" className="rounded-full bg-wash px-1.5 text-xs leading-5 font-medium text-quiet tabular-nums">
                    {count}
                  </span>
                  <span className="sr-only">, {T.unreadCount(count)}</span>
                </>
              ) : null}
            </>
          ),
        },
        { href: noticesPageHref('all'), current: view === 'all', label: T.all },
      ]}
    />
  );
}

/** Everything under the tabs, for one phase (exported for the unit tests and the gallery). */
export function NoticesPageBody({ view, phase }: { view: NoticesPageView; phase: NoticesPagePhase }) {
  if (phase === 'loading') {
    return (
      <p role="status" aria-live="polite" className="m-0 text-sm font-medium text-quiet">
        {T.loading}
      </p>
    );
  }
  if (phase === 'failed') {
    return (
      <Notice tone="warning" role="alert" title={T.failedTitle}>
        <p>{T.failedText}</p>
      </Notice>
    );
  }
  if (phase === 'off') {
    return (
      <StateBlock
        kind="off"
        icon={BellOff}
        title={T.offTitle}
        text={T.offText}
        action={
          <Link href="/app" className={cn('font-medium text-brand-strong underline underline-offset-4', focusRing)}>
            {T.goHome}
          </Link>
        }
      />
    );
  }
  return view === 'all' ? <AllNotices /> : <UnreadNotices />;
}

function UnreadNotices() {
  const ctx = useNotices()!;
  const { urgent, lines } = unreadModel(ctx.grouped);
  const [allMsg, setAllMsg] = useState<string | null>(null);
  const empty = urgent.length === 0 && lines.length === 0;
  return (
    <div className="flex flex-col gap-4">
      {empty ? <StateBlock kind="empty" title={T.emptyTitle} text={T.emptyText} headingLevel={2} /> : null}
      {urgent.length > 0 ? (
        <section aria-labelledby="notices-page-urgent" className="rounded-card border border-line bg-card">
          <div className="flex flex-col gap-0.5 border-b border-line px-4 py-3">
            <h2 id="notices-page-urgent" className="m-0 text-base font-semibold text-status-danger">
              {T.urgent}
            </h2>
            <p className="m-0 text-sm text-quiet">{T.urgentHelp}</p>
          </div>
          <ul className="m-0 list-none p-0">
            {urgent.map((n) => (
              <NoticeRow key={n.noticeId} n={n} urgent focusAfterMark={HEADING_SELECTOR} tall />
            ))}
          </ul>
        </section>
      ) : null}
      {lines.length > 0 ? (
        <section aria-labelledby="notices-page-normal" className="rounded-card border border-line bg-card">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
            <h2 id="notices-page-normal" className="m-0 text-base font-semibold text-ink">
              {T.normal}
            </h2>
            <Button
              variant="secondary"
              size="md"
              onClick={() =>
                void ctx.markAllRead().then((ok) => {
                  setAllMsg(ok ? T.markedAll : `${NOTICE_TEXT.couldNotSave}.`);
                  // The list may leave the page: move focus to the status line's section.
                  requestAnimationFrame(() => document.getElementById(MARK_ALL_STATUS_ID)?.focus());
                })
              }
            >
              {T.markAllRead}
            </Button>
          </div>
          <ul className="m-0 list-none p-0">
            {lines.map((l) =>
              l.type === 'single' ? (
                <NoticeRow key={l.item.noticeId} n={l.item} focusAfterMark={HEADING_SELECTOR} tall />
              ) : (
                <GroupRow key={`g-${l.items[0]!.noticeId}`} line={l} focusAfterMark={HEADING_SELECTOR} tall />
              ),
            )}
          </ul>
        </section>
      ) : null}
      <div id={MARK_ALL_STATUS_ID} tabIndex={-1} className="outline-none">
        <p role="status" className="m-0 text-sm text-copy">
          {allMsg}
        </p>
      </div>
    </div>
  );
}

function AllNotices() {
  const ctx = useNotices()!;
  const [data, setData] = useState<NoticeHistory | 'loading' | 'error'>('loading');
  const [olderFailed, setOlderFailed] = useState(false);
  // First page once (the ref guards against a second fetch, e.g. Strict Mode's double effect).
  const started = useRef(false);
  const loadHistory = ctx.loadHistory;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void loadHistory(null).then((h) => setData(h ?? 'error'));
  }, [loadHistory]);
  if (data === 'loading') {
    return (
      <p role="status" aria-live="polite" className="m-0 text-sm font-medium text-quiet">
        {T.loading}
      </p>
    );
  }
  if (data === 'error') {
    return (
      <Notice tone="warning" role="alert" title={T.failedTitle}>
        <p>{T.failedText}</p>
      </Notice>
    );
  }
  const more = data.nextBefore;
  return (
    <section aria-labelledby="notices-page-all" className="rounded-card border border-line bg-card">
      <h2 id="notices-page-all" className="m-0 border-b border-line px-4 py-3 text-base font-semibold text-ink">
        {T.allCaption}
      </h2>
      {data.items.length === 0 ? <p className="m-0 px-4 py-6 text-center text-copy">{T.allEmpty}</p> : null}
      <ul className="m-0 list-none p-0">
        {data.items.map((n) => (
          <NoticeRow key={n.noticeId} n={n} readOnly urgent={isShownUrgent(n)} />
        ))}
      </ul>
      {more !== null ? (
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-3">
          <Button
            variant="secondary"
            size="md"
            onClick={() =>
              void ctx.loadHistory(more).then((h) => {
                if (!h) {
                  setOlderFailed(true);
                  return;
                }
                setOlderFailed(false);
                setData((prev) => (typeof prev === 'object' ? { ...h, items: [...prev.items, ...h.items] } : prev));
              })
            }
          >
            {T.showOlder}
          </Button>
          {olderFailed ? (
            <span role="alert" className="text-sm font-medium text-status-danger">
              {T.failedTitle}. {T.failedText}
            </span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
