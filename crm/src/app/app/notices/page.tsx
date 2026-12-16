import type { Metadata } from 'next';
import { requireStaff } from '@/modules/identity/server/session';
import { parseNoticesPageView } from '@/modules/notices/contracts';
import { NoticesPageView } from '@/views/notices/page-view';

export const metadata: Metadata = { title: 'Notices' };

/**
 * Notices (issues batch 5, contract 4.6 and 5.5): Unread and All over the
 * same feed and mark actions as the bell. Every signed-in staff member may
 * open it; the page reads nothing itself: the view subscribes to the one
 * notices connection of the tab (views/notices/provider.tsx), which reads
 * only the caller's own notices through notice_inbox and notice_history
 * (each re-checks access). The bell keeps sound, pop-ups and device alerts.
 */
export default async function NoticesRoute({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireStaff();
  const params = await searchParams;
  return <NoticesPageView view={parseNoticesPageView(params.view)} />;
}
