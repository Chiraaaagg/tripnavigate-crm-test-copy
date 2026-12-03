import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { SQL, SELLING } from './acc-support';
import {
  ACC, ACC2, DEAL, HOTEL, HOTEL_ITEM, OWNER, PURCHASE, TRANSFER_ITEM, U, relbHelpers, rid, text,
} from './acc3-relb-support';

/**
 * Declutter DC4 (DB-A): one "Approve package" for every hotel and the billing
 * check. Migrations 20261214000420 (approval, go-ahead, booking request,
 * return) and 20261214000430 (hotel count in the Accounts queue).
 *
 *   - Switch package_single_approval On: hotels wait ("pending") until the
 *     package is approved; the booking request refuses go_ahead_missing and
 *     makes no go-ahead request; approving marks the billing details checked
 *     in the same transaction; missing billing details refuse billing_missing;
 *     a return takes the release away (unless a hotel is committed); a
 *     revision needs its own approval; an applied change keeps its go-ahead.
 *   - Switch Off: the old rule (billing checked first, one go-ahead request per
 *     hotel decided by Accounts).
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = relbHelpers(() => db);
const { one, owner } = h;

const RETURN_REASON = 'Synthetic return: please correct the booking';
const BODY = ['desk@example.test', [], 'Booking request · SYN · Synthetic', 'Synthetic body.'] as const;

async function packageSwitch(on = true): Promise<void> {
  await resetActor(db);
  await owner('update public.workflow_settings set package_single_approval = $1 where id', [on]);
}
const scalar = async <T>(sql: string, params: unknown[]): Promise<T> => {
  await resetActor(db);
  return (await owner<{ r: T }>(sql, params))[0]!.r;
};
const goAheadState = (task: string) => scalar<string>('select authz.purchase_go_ahead_state($1) as r', [task]);
const goAheadValid = (task: string) => scalar<boolean>('select authz.purchase_go_ahead_valid($1) as r', [task]);
const reviewRv = async (version: string) =>
  (await owner<{ row_version: number }>('select row_version from public.accounts_booking_reviews where booking_version_id = $1', [version]))[0]?.row_version ?? 0;
const approvePackage = async (version: string, actor = ACC) =>
  one<{ outcome: string; status: string; rowVersion: number }>(actor, SQL.reviewApprove, [version, await reviewRv(version), rid()]);
const billing = async (deal: string = DEAL) =>
  (await owner<{ status: string; verified_by: string | null }>('select status, verified_by from public.customer_billing_profiles where deal_id = $1', [deal]))[0];
const sendRequest = (task: string, actor = PURCHASE) =>
  one<{ outcome: string; goAheadRequestId: string | null; goAheadState: string }>(actor, SQL.bookingRequestSend, [task, 1, ...BODY, rid()]);
const goAheadRequests = async (deal: string = DEAL) =>
  (await owner<{ n: number }>('select count(*)::int as n from public.purchase_go_ahead_requests where deal_id = $1', [deal]))[0]!.n;
const lastAudit = async (action: string) => (await h.audits(action)).at(-1);
const hotelsOf = (b: { tasks: Array<{ id: string; serviceType: string }> }) => b.tasks.filter((t) => t.serviceType === 'hotel').map((t) => t.id).sort();

// ===========================================================================
// Before and after approval
// ===========================================================================

describe('one approval releases every hotel (switch On)', () => {
  it('hotels wait; the booking request refuses go_ahead_missing; approval checks billing, releases all hotels, notifies Purchase without amounts', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      await packageSwitch();
      const b = await h.book([HOTEL_ITEM, { ...HOTEL_ITEM, facts: { ...HOTEL, hotelName: 'Synthetic Second Hotel (fixture)' } }, TRANSFER_ITEM]);
      const hotels = hotelsOf(b);
      expect(hotels).toHaveLength(2);
      const transfer = h.taskOf(b, 'transfer');
      for (const t of hotels) expect(await goAheadState(t), 'before approval').toBe('pending');
      expect(await goAheadState(transfer)).toBe('not_needed');
      const supplier = await h.purchaseSupplier();
      await h.purchaseCost(hotels[0]!, supplier);
      await h.refused(PURCHASE, SQL.bookingRequestSend, [hotels[0], 1, ...BODY, rid()], 'go_ahead_missing', '55000');
      expect(await goAheadRequests()).toBe(0);
      expect((await billing())!.status).not.toBe('verified');

      // The queue shows the hotel count while the switch is On.
      const queue = await one<{ items: Array<{ dealId: string; hotelCount?: number }> }>(ACC, `select public.accounts_queue('needs_review') as r`);
      expect(queue.items.find((i) => i.dealId === DEAL)).toMatchObject({ hotelCount: 2 });

      expect(await approvePackage(b.versionId)).toMatchObject({ outcome: 'updated', status: 'approved' });
      expect(await billing()).toEqual({ status: 'verified', verified_by: U.accountsJodhpur });
      expect((await lastAudit('finance.billing_verified'))!.details).toMatchObject({ verifiedBy: U.accountsJodhpur, byPackageApproval: true });
      const approved = (await lastAudit('finance.review_approved'))!;
      expect(approved.target_id).toBe(b.versionId);
      expect(approved.details).toMatchObject({ billingCheckedByApproval: true });
      expect([...(approved.details as { hotelTaskIds: string[] }).hotelTaskIds].sort()).toEqual(hotels);
      for (const t of hotels) expect(await goAheadState(t), 'after approval').toBe('approved');
      expect(await goAheadState(transfer)).toBe('not_needed');

      // Purchase hears once per open hotel task, never an amount.
      const notices = await h.notices('package_approved');
      expect([...new Set(notices.map((n) => n.task_id))].sort()).toEqual(hotels);
      for (const v of [SELLING, '20000000', '10000000']) expect(text(notices.map((n) => n.params)), v).not.toContain(v);

      // The booking request goes out with no go-ahead request; Purchase confirms each hotel.
      const sent = await sendRequest(hotels[0]!);
      expect(sent).toMatchObject({ outcome: 'created', goAheadRequestId: null, goAheadState: 'approved' });
      await h.confirmSupplier(hotels[0]!);
      await h.purchaseCost(hotels[1]!, supplier);
      expect(await sendRequest(hotels[1]!)).toMatchObject({ goAheadRequestId: null, goAheadState: 'approved' });
      expect(await goAheadRequests(), 'no go-ahead request is ever made').toBe(0);
      const [first] = await owner<{ status: string }>('select status from public.fulfilment_tasks where id = $1', [hotels[0]]);
      expect(first!.status).toBe('supplier_confirmed');
    });
  });

  it('billing already checked: the approval says it did not check them; the Deal\'s Sales person and Sales cannot approve', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      await packageSwitch();
      const b = await h.book([HOTEL_ITEM]);
      await h.fin.addSalesAssignment(DEAL, ACC2.userId!);
      await h.refused(ACC2, SQL.reviewApprove, [b.versionId, 0, rid()], 'not_self_approval', '42501');
      await h.refused(OWNER, SQL.reviewApprove, [b.versionId, 0, rid()], 'not_authorized', '42501');
      // Billing checked first by the old step, then the approval.
      const [row] = await owner<{ row_version: number }>('select row_version from public.customer_billing_profiles where deal_id = $1', [DEAL]);
      await one(ACC, SQL.billingVerify, [DEAL, row!.row_version, rid()]);
      const before = (await h.audits('finance.billing_verified')).length;
      await approvePackage(b.versionId);
      expect((await h.audits('finance.billing_verified')).length, 'not checked twice').toBe(before);
      expect((await lastAudit('finance.review_approved'))!.details).toMatchObject({ billingCheckedByApproval: false, hotelTaskIds: [h.taskOf(b, 'hotel')] });
      await h.refused(ACC, SQL.reviewApprove, [b.versionId, await reviewRv(b.versionId), rid()], 'wrong_state', '55000');
    });
  });

  it('missing billing details: refused with billing_missing (switch On) and billing_not_verified (switch Off); nothing changes', async () => {
    await asOwner(db, async () => {
      await packageSwitch();
      const b = await h.book([HOTEL_ITEM]);
      // SYNTHETIC FIXTURE STEP: a Deal without billing details (guard triggers off for this statement, rolled back).
      await resetActor(db);
      await owner('alter table public.customer_billing_profiles disable trigger user');
      await owner('delete from public.customer_billing_profiles where deal_id = $1', [DEAL]);
      await owner('alter table public.customer_billing_profiles enable trigger user');
      await h.refused(ACC, SQL.reviewApprove, [b.versionId, 0, rid()], 'billing_missing', '55000');
      expect(await reviewRv(b.versionId)).toBe(0);
      expect(await goAheadState(h.taskOf(b, 'hotel'))).toBe('pending');
      await packageSwitch(false);
      await h.refused(ACC, SQL.reviewApprove, [b.versionId, 0, rid()], 'billing_not_verified', '55000');
    });
  });
});

// ===========================================================================
// Return, revision, applied change
// ===========================================================================

describe('return, revision and applied change (switch On)', () => {
  it('a return takes the release away and resolves the notices; approval again releases; once a hotel is committed the return is refused', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      await packageSwitch();
      const b = await h.book([HOTEL_ITEM, TRANSFER_ITEM]);
      const hotel = h.taskOf(b, 'hotel');
      await approvePackage(b.versionId);
      expect(await goAheadState(hotel)).toBe('approved');
      expect((await h.notices('package_approved')).every((n) => n.resolved_at === null)).toBe(true);

      await one(ACC, SQL.reviewReturn, [b.versionId, RETURN_REASON, rid()]);
      expect(await goAheadValid(hotel)).toBe(false);
      expect(await goAheadState(hotel)).toBe('pending');
      const resolved = await h.notices('package_approved');
      expect(resolved.length).toBeGreaterThan(0);
      expect(resolved.every((n) => n.resolved_reason === 'superseded')).toBe(true);
      const supplier = await h.purchaseSupplier();
      await h.purchaseCost(hotel, supplier);
      await h.refused(PURCHASE, SQL.bookingRequestSend, [hotel, 1, ...BODY, rid()], 'go_ahead_missing', '55000');

      await approvePackage(b.versionId);
      expect(await goAheadState(hotel)).toBe('approved');
      await sendRequest(hotel);
      await h.confirmSupplier(hotel);
      await h.refusedHint(ACC, SQL.reviewReturn, [b.versionId, RETURN_REASON, rid()], 'review_return_committed', undefined, '55000');
      expect(await goAheadState(hotel)).toBe('approved');
    });
  });

  it('a revision needs its own approval: the hotel waits again until the new version is approved', async () => {
    await asOwner(db, async () => {
      await packageSwitch();
      const b = await h.book([HOTEL_ITEM]);
      const hotel = h.taskOf(b, 'hotel');
      await approvePackage(b.versionId);
      expect(await goAheadState(hotel)).toBe('approved');
      const v2 = await h.revise(b.versionId, async (versionId, rv) =>
        (await one<{ rowVersion: number }>(OWNER, SQL.saveItem, [b.itemIds[0], versionId, rv,
          JSON.stringify({ ...HOTEL, roomType: 'Synthetic Suite' }), '20000000'])).rowVersion);
      expect(await scalar<string>('select authz.task_current_version($1) as r', [hotel])).toBe(v2);
      expect(await goAheadState(hotel)).toBe('pending');
      await approvePackage(v2);
      expect(await goAheadState(hotel)).toBe('approved');
      expect((await lastAudit('finance.review_approved'))!).toMatchObject({ target_id: v2, details: { hotelTaskIds: [hotel] } });
    });
  });

  it('an applied change keeps the go-ahead of the hotel it reconfirmed', async () => {
    await asOwner(db, async () => {
      // Committed under the old rule (switch Off: go-ahead request decided by Accounts), then the switch On.
      const { hotelItem, hotelTask } = await h.committedDeal();
      await packageSwitch();
      expect(await goAheadState(hotelTask)).toBe('approved');
      const { cr, versionId } = await h.submittedChange(hotelItem);
      const [reconf] = await h.reconfirmations(cr.changeRequestId);
      await h.recordReconfirm(reconf!.id, hotelTask, { newRatePaise: '12000000', supplierFeePaise: '0' });
      expect((await h.crRow(cr.changeRequestId)).status).toBe('applied');
      expect(await scalar<string>('select authz.task_current_version($1) as r', [hotelTask])).toBe(versionId);
      expect(await goAheadValid(hotelTask)).toBe(true);
      expect(await goAheadState(hotelTask)).toBe('approved');
    });
  });
});

// ===========================================================================
// Switch Off: the old rule
// ===========================================================================

describe('switch Off keeps the old rule', () => {
  it('billing first; one go-ahead request per hotel decided by Accounts; no package notice, no hotel count, no new audit keys', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      const b = await h.book([HOTEL_ITEM]);
      const hotel = h.taskOf(b, 'hotel');
      await h.refused(ACC, SQL.reviewApprove, [b.versionId, 0, rid()], 'billing_not_verified', '55000');
      const queue = await one<{ items: Array<Record<string, unknown>> }>(ACC, `select public.accounts_queue('needs_review') as r`);
      expect(queue.items.find((i) => i.dealId === DEAL)).not.toHaveProperty('hotelCount');
      await h.approveReal(b.versionId);
      const approved = (await lastAudit('finance.review_approved'))!;
      expect(approved.details).not.toHaveProperty('hotelTaskIds');
      expect(approved.details).not.toHaveProperty('billingCheckedByApproval');
      expect(await h.notices('package_approved')).toEqual([]);
      expect(await goAheadState(hotel)).toBe('not_requested');
      const supplier = await h.purchaseSupplier();
      await h.purchaseCost(hotel, supplier);
      const sent = await sendRequest(hotel);
      expect(sent.goAheadRequestId).not.toBeNull();
      expect(await goAheadState(hotel)).toBe('pending');
      const [g] = await owner<{ id: string; row_version: number }>(
        `select id, row_version from public.purchase_go_ahead_requests where task_id = $1 and status = 'pending'`, [hotel]);
      await one(ACC, SQL.goAheadDecide, [g!.id, 'approve', null, g!.row_version, rid()]);
      expect(await goAheadState(hotel)).toBe('approved');
      await h.confirmSupplier(hotel);
    });
  });
});
