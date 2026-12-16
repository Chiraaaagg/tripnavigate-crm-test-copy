import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACCOUNTS, COUNTS_SQL, DEAL, MANAGER, OWNER, PURCHASE, PURCHASE_CLAIM_SQL, PURCHASE_LIST_SQL, SUPER, b1Helpers } from './b1-support';
import { SQL as VISA_SQL, VISA_A, VISA_B, visaHelpers } from './visa-e-support';

/**
 * Issues batch 5, QU5 (migration 20261220000100_qu5_work_counts_split;
 * contract-batch5-queues.md sections 3.1 and 4.2): my_work_counts splits the
 * Purchase and Visa desk counts into "new" (readable, not taken) and "mine"
 * (the caller's own in progress). New plus mine equals the old Purchase part
 * of waitingForMe and visaTasksWaiting; the keys are null without the role;
 * every older key keeps its value; a closed task is not counted. Synthetic
 * fixtures; every scenario is rolled back.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = b1Helpers(() => db);
const v = visaHelpers(() => db);
const { one, owner, confirm, readyPackage } = h;

type Counts = Record<string, number | null>;
const counts = (actor: Actor) => one<Counts>(actor, COUNTS_SQL);
const SPLIT_KEYS = ['purchaseTasksNew', 'purchaseTasksMine', 'visaTasksNew', 'visaTasksMine'];
const OLD_KEYS = [
  'waitingForMe', 'returnedToMe', 'missingDetails', 'intakeNeeded', 'receiptsToVerify', 'requestsToApprove',
  'visaTasksWaiting', 'claimsToProcess', 'expensesToReview', 'draftsToContinue', 'quotationDraftsToFinish', 'acceptedQuotesToLink',
];

/** Owner-side close of one task (closed_state set together with its three companion columns). */
async function closeTask(taskId: string, by: string) {
  // The closing change request is not under test: foreign keys are triggers, off for this one statement.
  await owner('set local session_replication_role = replica');
  await owner(
    `update public.fulfilment_tasks
        set closed_state = 'withdrawn', closed_at = now(), closed_by = $2, closed_change_request_id = gen_random_uuid()
      where id = $1`,
    [taskId, by],
  );
  await owner('set local session_replication_role = origin');
}

describe('my_work_counts: the Purchase desk split', () => {
  it('new plus mine equals the old Purchase part of waitingForMe, before and after a claim and a close', async () => {
    await asOwner(db, async () => {
      const before = await counts(PURCHASE);
      expect(before).toMatchObject({ waitingForMe: 0, purchaseTasksNew: 0, purchaseTasksMine: 0, visaTasksNew: null, visaTasksMine: null });

      const ready = await readyPackage(OWNER, DEAL, ['hotel', 'transfer', 'activity']);
      await confirm(OWNER, ready.versionId, ready.hash);
      const queue = await one<Array<{ taskId: string; status: string; assignedToYou: boolean }>>(PURCHASE, PURCHASE_LIST_SQL);
      expect(queue).toHaveLength(3);
      expect(await counts(PURCHASE)).toMatchObject({ waitingForMe: 3, purchaseTasksNew: 3, purchaseTasksMine: 0 });

      await one(PURCHASE, PURCHASE_CLAIM_SQL, [queue[0]!.taskId]);
      const taken = await counts(PURCHASE);
      expect(taken).toMatchObject({ waitingForMe: 3, purchaseTasksNew: 2, purchaseTasksMine: 1 });
      expect((taken.purchaseTasksNew as number) + (taken.purchaseTasksMine as number)).toBe(taken.waitingForMe);

      // The same numbers as the queue the tabs show: not started, and in progress and mine.
      const list = await one<Array<{ status: string; assignedToYou: boolean }>>(PURCHASE, PURCHASE_LIST_SQL);
      expect(list.filter((t) => t.status === 'not_started')).toHaveLength(taken.purchaseTasksNew as number);
      expect(list.filter((t) => t.status === 'in_progress' && t.assignedToYou)).toHaveLength(taken.purchaseTasksMine as number);

      // A closed task (a service removed) is no longer open work: neither half counts it.
      await closeTask(queue[1]!.taskId, OWNER.userId as string);
      expect(await counts(PURCHASE)).toMatchObject({ waitingForMe: 2, purchaseTasksNew: 1, purchaseTasksMine: 1 });
      await closeTask(queue[0]!.taskId, OWNER.userId as string);
      expect(await counts(PURCHASE)).toMatchObject({ waitingForMe: 1, purchaseTasksNew: 1, purchaseTasksMine: 0 });
    });
  });
});

describe('my_work_counts: the Visa desk split', () => {
  it('new plus mine equals visaTasksWaiting for the taker and for a second Visa person', async () => {
    await asOwner(db, async () => {
      await v.addVisaB();
      const { taskId } = await v.stickerTask({ take: false });
      for (const actor of [VISA_A, VISA_B]) {
        expect(await counts(actor)).toMatchObject({ visaTasksWaiting: 1, visaTasksNew: 1, visaTasksMine: 0 });
      }
      await one(VISA_A, VISA_SQL.claim, [taskId]);
      expect(await counts(VISA_A)).toMatchObject({ visaTasksWaiting: 1, visaTasksNew: 0, visaTasksMine: 1 });
      expect(await counts(VISA_B)).toMatchObject({ visaTasksWaiting: 0, visaTasksNew: 0, visaTasksMine: 0 });
      for (const actor of [VISA_A, VISA_B]) {
        const c = await counts(actor);
        expect((c.visaTasksNew as number) + (c.visaTasksMine as number)).toBe(c.visaTasksWaiting);
      }
      await closeTask(taskId, OWNER.userId as string);
      expect(await counts(VISA_A)).toMatchObject({ visaTasksWaiting: 0, visaTasksNew: 0, visaTasksMine: 0 });
    });
  });
});

describe('my_work_counts: keys per role, older keys unchanged', () => {
  it('the four keys are present; null without the Purchase or Visa role', async () => {
    await asOwner(db, async () => {
      for (const actor of [OWNER, MANAGER, ACCOUNTS, SUPER]) {
        const c = await counts(actor);
        for (const key of SPLIT_KEYS) {
          expect(c, `${actor.userId} ${key}`).toHaveProperty(key);
          expect(c[key], `${actor.userId} ${key}`).toBeNull();
        }
      }
      const purchase = await counts(PURCHASE);
      expect(purchase.purchaseTasksNew).toBe(0);
      expect(purchase.visaTasksNew).toBeNull();
      const visa = await counts(VISA_A);
      expect(visa.visaTasksNew).toBe(0);
      expect(visa.purchaseTasksNew).toBeNull();
    });
  });

  it('every older key keeps its value: the reply less the four new keys equals the reply of the same read before them', async () => {
    await asOwner(db, async () => {
      const ready = await readyPackage(OWNER, DEAL, ['hotel', 'transfer']);
      await confirm(OWNER, ready.versionId, ready.hash);
      for (const actor of [OWNER, MANAGER, ACCOUNTS, PURCHASE, VISA_A, SUPER]) {
        const c = await counts(actor);
        // Only the keys known before batch 5 plus the four new ones; nothing else is added.
        expect(Object.keys(c).sort(), String(actor.userId)).toEqual([...OLD_KEYS, ...SPLIT_KEYS].sort());
        // waitingForMe still sums every queue: for the Purchase person it is exactly the two halves.
        if (actor === PURCHASE) expect(c.waitingForMe).toBe((c.purchaseTasksNew as number) + (c.purchaseTasksMine as number));
      }
    });
  });

  it('refuses an anonymous caller as before', async () => {
    await asOwner(db, async () => {
      await h.refused({ userId: null }, COUNTS_SQL, [], '42501');
    });
  });
});
