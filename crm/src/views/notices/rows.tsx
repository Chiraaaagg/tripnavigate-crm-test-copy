'use client';

import { ChevronRight, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { cn, focusRing } from '@/components/ui/cn';
import { groupedText, isUnread, NOTICE_TEXT, noticeDetail, noticeText } from '@/modules/notices/contracts';
import type { NoticeEntry } from '@/modules/notices/group';
import { noticeHref } from '@/modules/notices/href';
import { useNotices, type NoticesState } from './provider';
import type { NoticeItem } from './types';

/*
 * Notice rows shared by the bell (bell.tsx) and the Notices page
 * (page-view.tsx), moved out of bell.tsx unchanged (issues batch 5, contract
 * 4.6) except: `close` is optional (the page has no panel to close), each row
 * shows the task's service as a second line (noticeDetail), and the element
 * that gets focus after a mark removes the row is passed in (the bell keeps
 * its panel heading, the page its own heading).
 */

const TIME = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' });
export const noticeTimeText = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : TIME.format(t);
};

/** Focus target after a mark in the bell (its panel heading). */
export const BELL_FOCUS_AFTER_MARK = '[data-notice-heading]';

/**
 * The bell badge number (unread notices), also shown by the menu link "Notices" and the page's Unread tab, so the
 * three always agree. 0 while the inbox is not loaded or notices are switched off.
 */
export function noticeBadgeCount(ctx: { state: Pick<NoticesState, 'loaded' | 'inbox'> }): number {
  const inbox = ctx.state.inbox;
  if (!ctx.state.loaded || !inbox || !inbox.enabled) return 0;
  return inbox.unreadCount;
}

export const RESOLVED_TEXT: Record<string, string> = {
  acted: 'Done by you or a colleague',
  taken: 'Taken by a colleague',
  handled_by_other: 'Handled by a colleague',
  reassigned: 'Work moved to a colleague',
  revised: 'Booking sent again',
  superseded: 'Replaced by a newer request',
  area_closed: 'Closed: this area is no longer used',
};

function focusLater(selector: string): void {
  requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus());
}

export function GroupRow({
  line,
  close,
  focusAfterMark = BELL_FOCUS_AFTER_MARK,
  tall = false,
}: {
  line: Extract<NoticeEntry, { type: 'group' }>;
  close?: () => void;
  focusAfterMark?: string;
  tall?: boolean;
}) {
  return (
    <li className="m-0 border-b border-line last:border-b-0">
      <details className="group/notice">
        <summary className={cn('flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 py-2.5 hover:bg-wash [&::-webkit-details-marker]:hidden', focusRing, 'focus-visible:outline-offset-[-2px]')}>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-quiet transition-transform group-open/notice:rotate-90 motion-reduce:transition-none" />
          <span className="font-semibold text-ink">
            {groupedText(line.items.length, line.dealReference)}
          </span>
          <span className="ml-auto text-xs text-quiet">{noticeTimeText(line.items[0]!.createdAt)}</span>
        </summary>
        <ul className="m-0 list-none border-t border-line bg-canvas p-0 pl-4">
          {line.items.map((n) => (
            <NoticeRow key={n.noticeId} n={n} close={close} nested focusAfterMark={focusAfterMark} tall={tall} />
          ))}
        </ul>
      </details>
    </li>
  );
}

export function NoticeRow({
  n,
  urgent = false,
  close,
  nested = false,
  readOnly = false,
  focusAfterMark = BELL_FOCUS_AFTER_MARK,
  tall = false,
}: {
  n: NoticeItem;
  urgent?: boolean;
  close?: () => void;
  nested?: boolean;
  readOnly?: boolean;
  /** CSS selector of the element focused after a mark removes this row. */
  focusAfterMark?: string;
  /** The Notices page: row buttons at least 36 px high (phone width, contract 5.7). The bell keeps its size. */
  tall?: boolean;
}) {
  const ctx = useNotices()!;
  const href = noticeHref(n, { billsOpen: ctx.billsOpen });
  const failed = ctx.state.saveFailed.has(n.noticeId);
  const text = noticeText(n);
  const detail = noticeDetail(n);
  const open = isUnread(n);
  return (
    <li className={cn('m-0 flex flex-col gap-1.5 border-b border-line px-4 py-3 last:border-b-0', urgent && 'border-l-4 border-l-status-danger bg-status-danger-tint/40', nested && 'pl-2')}>
      <div className="flex items-start gap-2">
        {urgent ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-status-danger-line bg-status-danger-tint px-1.5 text-xs leading-5 font-semibold text-status-danger">
            <TriangleAlert aria-hidden="true" className="size-3" />
            Urgent
          </span>
        ) : null}
        <p className={cn('m-0 min-w-0 flex-1 wrap-anywhere', open ? 'font-semibold text-ink' : 'text-copy')}>
          {text}
          {!open ? <span className="sr-only"> (read)</span> : null}
          {n.escalated && n.priority !== 'urgent' ? <span className="block text-sm font-normal text-quiet">Waiting over one working day.</span> : null}
          {detail ? <span className="block text-sm font-normal text-copy" data-slot="notice-detail">{detail}</span> : null}
        </p>
      </div>
      <p className="m-0 text-xs text-quiet">
        {noticeTimeText(n.createdAt)}
        {n.resolvedReason ? ` · ${RESOLVED_TEXT[n.resolvedReason] ?? 'Handled'}` : ''}
      </p>
      {!readOnly ? (
        <div className="flex flex-wrap items-center gap-2">
          {href ? (
            <Link
              href={href}
              onClick={() => {
                if (open) void ctx.mark(n, 'open');
                close?.();
              }}
              className={cn('inline-flex min-h-9 items-center rounded-control border border-line-strong bg-card px-3 text-sm font-semibold text-ink no-underline hover:bg-wash', focusRing)}
            >
              Open<span className="sr-only">: {text}</span>
            </Link>
          ) : null}
          {open ? (
            <Button
              variant={urgent ? 'secondary' : 'ghost'}
              size="sm"
              className={tall ? 'h-9' : undefined}
              onClick={() =>
                void ctx.mark(n, urgent ? 'done' : 'read').then((ok) => {
                  // The pressed button leaves the list: keep focus on the panel or page heading.
                  if (ok) focusLater(focusAfterMark);
                })
              }
            >
              {urgent ? 'Done' : 'Mark read'}
              <span className="sr-only">: {text}</span>
            </Button>
          ) : null}
          {failed ? (
            <span role="alert" className="text-sm font-medium text-status-danger">
              {NOTICE_TEXT.couldNotSave}.
            </span>
          ) : null}
        </div>
      ) : href ? (
        <Link href={href} onClick={() => close?.()} className={cn('w-fit rounded-chip text-sm font-medium text-brand-strong underline underline-offset-4', focusRing)}>
          Open<span className="sr-only">: {text}</span>
        </Link>
      ) : null}
    </li>
  );
}
