import type { Metadata } from 'next';
import { claimPurchaseTaskAction } from '@/modules/fulfilment/server/actions';
import { loadPurchaseQueue } from '@/modules/fulfilment/server/queries';
import { requireStaff } from '@/modules/identity/server/session';
import { loadPurchaseQueueFlags } from '@/modules/procurement/server/queries';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { isPurchaseMine, parsePurchaseQueueAddress, PurchaseQueuePage } from '@/views/purchase-views';

export const metadata: Metadata = { title: 'Purchase tasks' };

type Param = string | string[] | undefined;

export default async function PurchaseQueueRoute({ searchParams }: { searchParams: Promise<{ show?: Param; q?: Param; chip?: Param; sort?: Param }> }) {
  const staff = await requireStaff();
  const { show, q, chip, sort } = await searchParams;
  const canTakeTasks = staff.memberships.some((m) => m.roleCode === 'purchase');
  // The database returns only tasks this person may see; errors reach the route error boundary.
  // Batch 4 (PU-01): the tabs filter the rows already returned (`?show=`, server allowlist).
  // R3 (C1): search, status chip and sort also work only on those rows (`?q=&chip=&sort=`, server allowlist).
  // Purchase build: the go-ahead and trip-cancelled flags per task; a failed flag read only hides the badges.
  const [queue, flags] = await Promise.all([loadPurchaseQueue(staff), loadPurchaseQueueFlags(staff).catch(() => ({}))]);
  // Desk counts (issues batch 1, QF): with no `?show=` a Purchase person with a row under Mine (an open task, or
  // a confirmed one whose trip was cancelled) lands on Mine, anyone else on Not taken; Sales and the Manager on All.
  const holdsOpenWork = canTakeTasks && queue.tasks.some((t) => isPurchaseMine(t, flags));
  // Issues batch 5 (QU5): four tabs; an old `?chip=confirmed` address opens Completed (the chip is now the tab).
  const address = parsePurchaseQueueAddress({ show, q, chip, sort }, canTakeTasks, holdsOpenWork);
  return (
    <PurchaseQueuePage
      queue={queue}
      canTakeTasks={canTakeTasks}
      show={address.show}
      flags={flags}
      query={address.query}
      // DC3: "Take" in a row takes the task with the same action as the task header (the database decides).
      takeAction={canTakeTasks ? (claimPurchaseTaskAction as unknown as DecisionAction) : undefined}
    />
  );
}
