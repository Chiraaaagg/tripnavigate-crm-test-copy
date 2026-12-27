import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { SQL } from './acc-support';
import { HOTEL_ITEM, OWNER, PURCHASE, REASON, SQLB, TRANSFER_ITEM, rid } from './acc3-relb-support';
import { SECOND_HOTEL, auditHelpers, word } from './audit-support';

/**
 * Batch 1 release 1 (20261227000200): a supplier confirmation and a change of
 * the same service. While a change is approved and not yet applied, the
 * services it alters wait; after it is applied, an unconfirmed service needs a
 * booking request recorded after the apply. Each scenario runs inside one
 * rolled-back transaction, so now() is one moment: times are set apart by a
 * marked fixture step. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = auditHelpers(() => db);
const { one, owner } = h;

const SUITE = { roomType: 'Synthetic Suite' };
const WAITING = 'not_ready (change_waiting)';
const NOT_SENT = 'booking_request_not_sent';

/** The answer a supplier confirmation gets now; nothing it writes is kept. */
async function confirmAnswer(taskId: string): Promise<string> {
  await resetActor(db);
  await db.exec('savepoint b1r1_confirm');
  let answer = 'ok';
  try {
    await h.confirmSupplier(taskId);
  } catch (e) {
    const err = e as { message: string; code?: string; hint?: string };
    if (!err.code) throw e;
    answer = err.hint ? `${err.message} (${err.hint})` : err.message;
  }
  await db.exec('rollback to savepoint b1r1_confirm');
  await db.exec('release savepoint b1r1_confirm');
  await resetActor(db);
  return answer;
}
const issuesOf = async (taskId: string): Promise<string[]> => {
  await resetActor(db);
  return (await owner<{ r: string[] }>(SQLB.procurementIssues, [taskId]))[0]!.r;
};
const statusOf = async (id: string) => {
  await resetActor(db);
  return (await h.crRow(id)).status;
};

/**
 * Two hotels and a transfer, the package approved. The first hotel is booked;
 * the second hotel and the transfer wait only for their supplier.
 */
async function services() {
  const b = await h.approvedDeal([HOTEL_ITEM, SECOND_HOTEL, TRANSFER_ITEM]);
  const [first, second] = b.tasks.filter((t) => t.serviceType === 'hotel');
  const transfer = h.taskOf(b, 'transfer');
  await h.supplierBooked(first!.id);
  await h.readyToConfirm(second!.id);
  await h.readyToConfirm(transfer, '5000000');
  return { first: first!, second: second!, transfer };
}
type Services = Awaited<ReturnType<typeof services>>;
/** A change request of both hotels, its draft filled in and not yet sent. */
async function filledChange(s: Services): Promise<string> {
  const cr = await h.requestChange({ itemIds: [s.first.itemId, s.second.itemId], changeSummary: 'Synthetic change: suites in both hotels' });
  const v = await h.openChange(cr.changeRequestId);
  let rv = await h.editHotel(s.first.itemId, v.versionId, v.rowVersion, SUITE);
  rv = await h.editHotel(s.second.itemId, v.versionId, rv, { ...SUITE, hotelName: 'Synthetic Second Hotel (fixture)' });
  await h.newTotal(v.versionId, rv);
  return cr.changeRequestId;
}
const send = (s: Services, id: string) => h.submitChange(id, [s.first.itemId, s.second.itemId]);
/** The change approved; it waits for the first hotel's supplier. */
async function approvedChange(s: Services): Promise<string> {
  const id = await filledChange(s);
  await send(s, id);
  await h.decideChange(id, 'approve');
  expect(await statusOf(id)).toBe('approved');
  return id;
}
/** The first hotel's supplier agrees to the change, which applies it. */
async function applyChange(s: Services, id: string): Promise<void> {
  const [asked] = await h.reconfirmations(id);
  expect(asked!.task_id).toBe(s.first.id);
  await h.recordReconfirm(asked!.id, s.first.id, { newRatePaise: '12000000' });
  expect(await statusOf(id)).toBe('applied');
}

describe('a supplier confirmation while a change of the service is open', () => {
  it('waits only while the change is approved; an unchanged service confirms throughout', async () => {
    await asOwner(db, async () => {
      const s = await services();
      const seen: Record<string, string[]> = {};
      const look = async (state: string) => { seen[state] = [await confirmAnswer(s.second.id), await confirmAnswer(s.transfer)]; };
      const id = await filledChange(s);
      await look(await statusOf(id));
      await send(s, id);
      await look(await statusOf(id));
      await h.decideChange(id, 'return');
      await look(await statusOf(id));
      await send(s, id);
      await h.decideChange(id, 'approve');
      await look(await statusOf(id));
      expect(seen).toEqual({
        draft: ['ok', 'ok'],
        requested: ['ok', 'ok'],
        returned: ['ok', 'ok'],
        approved: [WAITING, 'ok'],
      });
    });
  });

  it('is refused with not_ready, 55000, and writes nothing', async () => {
    await asOwner(db, async () => {
      const s = await services();
      await approvedChange(s);
      await resetActor(db);
      const before = await h.snapshot(s.second.id);
      await h.refusedHint(PURCHASE, SQL.supplierConfirm, [s.second.id, 1, 'SYN-CONF-0001'], 'not_ready', /^change_waiting$/, '55000');
      expect(await h.snapshot(s.second.id)).toEqual(before);
    });
  });

  it('is accepted again after the change is withdrawn', async () => {
    await asOwner(db, async () => {
      const s = await services();
      const id = await approvedChange(s);
      expect(await confirmAnswer(s.second.id)).toBe(WAITING);
      await h.withdraw(id, OWNER);
      expect(await statusOf(id)).toBe('withdrawn');
      expect(await confirmAnswer(s.second.id)).toBe('ok');
    });
  });

  it('is accepted again after a supplier answers "not possible"', async () => {
    await asOwner(db, async () => {
      const s = await services();
      const id = await approvedChange(s);
      expect(await confirmAnswer(s.second.id)).toBe(WAITING);
      const [asked] = await h.reconfirmations(id);
      await one(PURCHASE, SQLB.reconfirmRefuse, [asked!.id, asked!.row_version, REASON, rid()]);
      expect(await statusOf(id)).toBe('not_possible');
      expect(await confirmAnswer(s.second.id)).toBe('ok');
    });
  });

  it('a repeat of a committed confirmation answers "existing" while the change is approved', async () => {
    await asOwner(db, async () => {
      const s = await services();
      await approvedChange(s);
      expect(await confirmAnswer(s.second.id)).toBe(WAITING);
      expect(await one(PURCHASE, SQL.supplierConfirm, [s.first.id, 1, 'SYN-CONF-0001'])).toMatchObject({ outcome: 'existing', taskId: s.first.id });
    });
  });
});

describe('the booking request after a change is applied', () => {
  /**
   * SYNTHETIC FIXTURE STEP: sets the apply `applied` minutes and the booking
   * request of `taskId` `sent` minutes before now (history rows are guarded,
   * so the guards are off for these two updates only).
   */
  async function setTimes(changeId: string, taskId: string, applied: number, sent: number): Promise<void> {
    await resetActor(db);
    await db.exec('set local session_replication_role = replica');
    await owner('update public.booking_change_requests set applied_at = now() - make_interval(mins => $2::int) where id = $1', [changeId, applied]);
    await owner(`update public.purchase_supplier_emails set sent_at = now() - make_interval(mins => $2::int)
      where task_id = $1 and kind = 'booking_request'`, [taskId, sent]);
    await db.exec('set local session_replication_role = origin');
  }

  it('one recorded before the apply, or at its moment, does not count; a later one does, and the supplier can confirm', async () => {
    await asOwner(db, async () => {
      const s = await services();
      const id = await approvedChange(s);
      expect(await issuesOf(s.second.id)).not.toContain(NOT_SENT);
      await applyChange(s, id);
      // One transaction, one moment: the request and the apply carry the same time.
      const [same] = await owner<{ same: boolean }>(`select e.sent_at = r.applied_at as same from public.purchase_supplier_emails e, public.booking_change_requests r
        where e.task_id = $1 and e.kind = 'booking_request' and r.id = $2`, [s.second.id, id]);
      expect(same!.same).toBe(true);
      expect(await issuesOf(s.second.id)).toContain(NOT_SENT);
      // The unchanged transfer keeps its request.
      expect(await issuesOf(s.transfer)).not.toContain(NOT_SENT);
      expect(await confirmAnswer(s.transfer)).toBe('ok');

      await setTimes(id, s.second.id, 10, 20);
      expect(await issuesOf(s.second.id)).toContain(NOT_SENT);
      expect(await confirmAnswer(s.second.id)).toBe(NOT_SENT);

      await h.goAhead(s.second.id, false);
      expect(await issuesOf(s.second.id)).not.toContain(NOT_SENT);
      expect(await confirmAnswer(s.second.id)).toBe('ok');
    });
  });

  it('an advance for the changed service needs the new request; a balance for a booked service does not', async () => {
    await asOwner(db, async () => {
      const s = await services();
      const id = await approvedChange(s);
      await applyChange(s, id);
      await setTimes(id, s.second.id, 10, 20);
      const advance = () => h.trying(() => h.purchaseRequest(s.second.id, 1000000));
      expect(word(await advance())).toBe(NOT_SENT);
      const agreed = await h.agreedCostVersion(s.first.id);
      expect(word(await h.trying(() => h.purchaseRequest(s.first.id, 1000000, { part: 'balance', expectedCostVersionNo: agreed })))).toBe('ok');
      await h.goAhead(s.second.id, false);
      expect(word(await advance())).toBe('ok');
    });
  });
});
