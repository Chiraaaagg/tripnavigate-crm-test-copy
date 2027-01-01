import type { ReactNode } from 'react';
import type { NoticeHistory, NoticeInbox, NoticeItem, NoticesConfig } from '@/views/notices/types';
import { NoticesPageView } from '@/views/notices/page-view';
import { PageHeader } from '@/components/ui/page-header';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import { accNoticeNoop } from './acc-preview-actions';

/*
 * Issues batch 5 (QU5) preview states: the Notices page (Unread, All, empty,
 * switched off) and the bell with the new detail line and the "Open the
 * Notices page" link. Synthetic props only (SYN- references, example hotel
 * and place names); rendered by the design-review gallery
 * (tests/e2e/qu5-notices.e2e.ts), never in production. The notices store runs
 * in preview mode: marks change only this page's copy.
 */

const purchaseViewer: ShellViewer = {
  displayName: 'Synthetic Purchase Jodhpur',
  primaryRole: 'Purchase',
  primaryBranch: 'Jodhpur',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeePurchaseTasks: true,
};

const id = (n: number) => `e5000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const minutesAgo = (m: number) => new Date(Date.parse('2026-12-16T08:00:00Z') - m * 60_000).toISOString();
// A server action: functions cross into the client provider only as server actions. Preview mode never calls it.
const NOOP = accNoticeNoop as never;

function notice(seq: number, over: Partial<NoticeItem>): NoticeItem {
  return {
    noticeId: id(1000 + seq),
    seq,
    kind: 'task_new',
    priority: 'normal',
    escalated: false,
    createdAt: minutesAgo(200 - seq),
    readAt: null,
    doneAt: null,
    resolvedAt: null,
    resolvedReason: null,
    dealId: id(500),
    dealReference: 'SYN-JOD-201',
    taskId: id(400 + seq),
    department: 'purchase',
    params: { dealReference: 'SYN-JOD-201', department: 'purchase' },
    link: { kind: 'task', id: id(400 + seq) },
    ...over,
  };
}

const UNREAD: NoticeItem[] = [
  notice(51, {
    priority: 'urgent',
    dealReference: 'SYN-JOD-204',
    dealId: id(504),
    params: { dealReference: 'SYN-JOD-204', department: 'purchase', serviceType: 'hotel', serviceName: 'Example Lake Hotel · Udaipur' },
  }),
  notice(52, {
    kind: 'task_assigned',
    dealReference: 'SYN-JOD-202',
    dealId: id(502),
    params: { dealReference: 'SYN-JOD-202', department: 'purchase', serviceType: 'activity', serviceName: 'Example desert safari · Jaisalmer' },
  }),
  notice(53, {
    kind: 'supplier_confirmed',
    dealReference: 'SYN-JOD-203',
    dealId: id(503),
    params: { dealReference: 'SYN-JOD-203', department: 'purchase', serviceType: 'hotel', serviceName: 'Example Fort Stay with a long name that wraps on a phone · Jodhpur' },
  }),
  notice(54, {
    kind: 'task_completed',
    dealReference: 'SYN-JOD-203',
    dealId: id(503),
    params: { dealReference: 'SYN-JOD-203', department: 'purchase', serviceType: 'transfer' },
  }),
  // An older notice written before QU5: no service name, so no detail line.
  notice(55, { kind: 'review_approved', dealReference: 'SYN-JOD-205', dealId: id(505), params: { dealReference: 'SYN-JOD-205', versionNo: 2 }, link: null }),
];

const INBOX: NoticeInbox = { enabled: true, unreadCount: UNREAD.length, urgentCount: 1, latestSeq: 55, soundOn: false, items: UNREAD };
const EMPTY: NoticeInbox = { enabled: true, unreadCount: 0, urgentCount: 0, latestSeq: 12, soundOn: false, items: [] };
const OFF: NoticeInbox = { enabled: false, unreadCount: 0, urgentCount: 0, latestSeq: 0, soundOn: false, items: [] };

const HISTORY: NoticeHistory = {
  enabled: true,
  items: [
    notice(41, { readAt: minutesAgo(300), doneAt: minutesAgo(300), createdAt: minutesAgo(320), params: { dealReference: 'SYN-JOD-201', department: 'purchase', serviceType: 'hotel', serviceName: 'Example Palace Hotel · Udaipur' } }),
    notice(40, { kind: 'task_new', readAt: minutesAgo(600), doneAt: minutesAgo(600), resolvedAt: minutesAgo(590), resolvedReason: 'taken', createdAt: minutesAgo(700), params: { dealReference: 'SYN-JOD-199', department: 'purchase', serviceType: 'activity', serviceName: 'Example camel ride · Jaisalmer' } }),
    notice(39, { kind: 'review_approved', readAt: minutesAgo(900), doneAt: minutesAgo(900), createdAt: minutesAgo(1000), params: { dealReference: 'SYN-JOD-198', versionNo: 1 }, link: null }),
  ],
  nextBefore: 39,
};
const HISTORY_EMPTY: NoticeHistory = { enabled: true, items: [], nextBefore: null };

function config(inbox: NoticeInbox, preview: Omit<NonNullable<NoticesConfig['preview']>, 'inbox'> = {}): NoticesConfig {
  return { api: { inbox: NOOP, history: NOOP, mark: NOOP, markAllRead: NOOP, setSound: NOOP }, realtime: null, preview: { inbox, history: HISTORY, ...preview } };
}

function page(view: 'unread' | 'all', notices: NoticesConfig | null) {
  return (
    <StaffShell viewer={purchaseViewer} currentPath="/app/notices" notices={notices}>
      <NoticesPageView view={view} />
    </StaffShell>
  );
}

const STATES: Record<string, () => ReactNode> = {
  'qu5-notices-unread': () => page('unread', config(INBOX)),
  'qu5-notices-unread-empty': () => page('unread', config(EMPTY)),
  'qu5-notices-all': () => page('all', config(INBOX)),
  'qu5-notices-all-empty': () => page('all', config(EMPTY, { history: HISTORY_EMPTY })),
  // No notices config at all (the layout passes none): "switched off" after the first frame.
  'qu5-notices-off': () => page('unread', null),
  // The company switch is Off: the inbox answers enabled false.
  'qu5-notices-disabled': () => page('unread', config(OFF)),
  // The bell panel open on another page: detail lines and the new "Open the Notices page" link.
  'qu5-notices-bell': () => (
    <StaffShell viewer={purchaseViewer} currentPath="/app/purchase" notices={config(INBOX, { open: true, view: 'inbox' })}>
      <PageHeader title="Purchase tasks" description="Synthetic page behind the bell." />
    </StaffShell>
  ),
};

// Batch 1 release 1: the bell with the new holder's notice and the kind the app now knows (nothing writes it in this release).
STATES['b1r1-notices-bell'] = () => {
  const items: NoticeItem[] = [
    notice(61, {
      kind: 'task_moved_away',
      dealReference: 'SYN-JOD-207',
      dealId: id(507),
      params: { dealReference: 'SYN-JOD-207', department: 'purchase', serviceType: 'hotel', serviceName: 'Example Lake Hotel · Udaipur' },
    }),
    notice(62, {
      kind: 'task_assigned',
      dealReference: 'SYN-JOD-206',
      dealId: id(506),
      params: { dealReference: 'SYN-JOD-206', department: 'purchase', serviceType: 'hotel', serviceName: 'Example Fort Stay · Jodhpur' },
    }),
  ];
  return (
    <StaffShell viewer={purchaseViewer} currentPath="/app/purchase" notices={config({ enabled: true, unreadCount: items.length, urgentCount: 0, latestSeq: 62, soundOn: false, items }, { open: true, view: 'inbox' })}>
      <PageHeader title="Purchase tasks" description="Synthetic page behind the bell." />
    </StaffShell>
  );
};

export const QU5_NOTICES_STATES = Object.keys(STATES);

export function renderQu5NoticesState(state: string): ReactNode | null {
  const render = STATES[state];
  return render ? render() : null;
}
