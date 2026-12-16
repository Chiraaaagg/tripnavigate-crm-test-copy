import type { Metadata } from 'next';
import { takeFlightGroupFromQueueAction } from '@/modules/flight/server/actions';
import { loadFlightQueue } from '@/modules/flight/server/queries';
import { requireStaff } from '@/modules/identity/server/session';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { parseQueueSearch, parseQueueShow, parseQueueSort } from '@/views/department/queue-show';
import { FlightQueuePage, filterGroups, parseQueueOnly } from '@/views/flight/queue';

export const metadata: Metadata = { title: 'Flight tasks' };

/**
 * Flight queue (Flight build, contract 9.1 / 11.1): one row per Deal. The
 * database returns only groups this person may see (Flight role, or the
 * branch Manager read-only); errors reach the route error boundary. The tabs
 * filter the rows already returned (`?show=`, server allowlist); the search
 * (`?q=`), filter chips (`?only=`) and sort (`?sort=`) only narrow and order
 * those rows (UX redesign R3).
 *
 * Desk counts (issues batch 1, QF): with no `?show=` a Flight person who holds
 * flights still to finish lands on Mine (the flights Home and the menu badge
 * counted as theirs), anyone else on Not taken; the branch Manager sees every
 * row as before.
 */
export default async function FlightQueueRoute({
  searchParams,
}: {
  searchParams: Promise<{ show?: string | string[]; only?: string | string[]; q?: string | string[]; sort?: string | string[] }>;
}) {
  const staff = await requireStaff();
  const { show, only, q, sort } = await searchParams;
  const canTakeTasks = staff.memberships.some((m) => m.roleCode === 'flight');
  const queue = await loadFlightQueue(staff);
  // QF: "holds open work" from the rows already read (Mine = own flights not done yet).
  const holdsOpenWork = canTakeTasks && filterGroups(queue.groups, 'mine').length > 0;
  return (
    <FlightQueuePage
      queue={queue}
      canTakeTasks={canTakeTasks}
      show={parseQueueShow(show, canTakeTasks, holdsOpenWork)}
      only={parseQueueOnly(only)}
      q={parseQueueSearch(q)}
      sort={parseQueueSort(sort)}
      // DC3: "Take" in a row takes every open flight of the Deal (the same database command as
      // "Take these flights" in the workspace header; the database decides).
      takeAction={canTakeTasks ? (takeFlightGroupFromQueueAction as unknown as DecisionAction) : undefined}
    />
  );
}
