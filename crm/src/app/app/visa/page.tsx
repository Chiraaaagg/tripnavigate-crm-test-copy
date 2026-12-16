import type { Metadata } from 'next';
import { requireStaff } from '@/modules/identity/server/session';
import { claimVisaTaskAction } from '@/modules/visa/server/actions';
import { loadVisaQueue } from '@/modules/visa/server/queries';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { parseQueueSearch, parseQueueShow, parseQueueSort } from '@/views/department/queue-show';
import { isDeskViewer, parseVisaQueueOnly, VisaQueuePage } from '@/views/visa/queue';
import { VisaTaskNotAvailable } from '@/views/visa/workspace';

export const metadata: Metadata = { title: 'Visa and passport tasks' };

/**
 * Visa and passport queue (Visa build, contract 9.1 / 11.1). visa_queue
 * returns the entity's tasks to the Visa desk and the branch's tasks to the
 * branch Manager (read-only: Not taken · All, no Take); anyone else gets
 * null and the not-available answer. The search (`?q=`), filter chips
 * (`?only=`) and sort (`?sort=`) only narrow and order those rows (UX
 * redesign R3). DC3: a desk row's "Take" takes the task with the same
 * action as the task header (the database decides).
 *
 * Desk counts (issues batch 1, QF): with no `?show=` a desk person who holds
 * an open task (taken by them, not completed) lands on Mine, anyone else on
 * Not taken; the branch Manager lands on All as before.
 */
export default async function VisaQueueRoute({
  searchParams,
}: {
  searchParams: Promise<{ show?: string | string[]; only?: string | string[]; q?: string | string[]; sort?: string | string[] }>;
}) {
  const staff = await requireStaff();
  const { show, only, q, sort } = await searchParams;
  const queue = await loadVisaQueue(staff);
  if (!queue) return <VisaTaskNotAvailable />;
  const desk = isDeskViewer(queue);
  // QF: "holds open work" from the rows already read.
  const holdsOpenWork = desk && queue.tasks.some((t) => t.assignedToYou && t.status.code !== 'completed');
  return (
    <VisaQueuePage
      queue={queue}
      show={parseQueueShow(show, desk, holdsOpenWork)}
      only={parseVisaQueueOnly(only)}
      q={parseQueueSearch(q)}
      sort={parseQueueSort(sort)}
      takeAction={desk ? (claimVisaTaskAction as unknown as DecisionAction) : undefined}
    />
  );
}
