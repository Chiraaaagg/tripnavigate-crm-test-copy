import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, ANON, FLIGHT_ITEM, MANAGER, OWNER, PURCHASE, rid, today } from './acc-support';
import { type Asked, PA, RETURN_REASON, type TaskCard, askFields, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000300_pa_request_commands:
 * Purchase asks for a supplier payment while approval is On (contract 6.3).
 *
 *   - The holder asks for a deposit before supplier confirmation (the approved
 *     package is the go-ahead); balance and full need confirmation (not_ready).
 *   - Every request routes to the Manager; no customer money is read and no
 *     company funding row is made; the bill is optional but, when given, must
 *     be a stored bill of the task.
 *   - Rule C2: live requests plus payments the desk recorded itself may not
 *     pass the agreed cost (over_agreed_cost).
 *   - Only the holder asks; a Flight task is refused feature_off; replay,
 *     resubmit after a return and cancel while pending work.
 *   - A pending or approved request locks the final rate (payment_in_progress);
 *     a paid one does not.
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

const h = paHelpers(() => db);
const { one, owner, refused } = h;

const quoteOf = async (task: string) =>
  (await owner<{ id: string }>(`select id from public.purchase_quotes where task_id = $1 and status = 'open' order by created_at, id limit 1`, [task]))[0]!.id;
const proposeRate = async (task: string, cost: string) =>
  h.attempt(PURCHASE, PA.costPropose, [task, await quoteOf(task), 1, cost, null, null, rid()]);

describe('asking', () => {
  it('the holder asks for a deposit before confirmation: route manager, approval_flow, no funding row, audit with approvalFlow', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const asked = await h.ask(task, 2_000_000);
      expect(asked).toMatchObject({ outcome: 'created', route: 'manager', status: 'pending' });
      expect(asked.refNo).toMatch(/^SP-[0-9]{4}-[0-9]{6}$/);
      const row = await h.request(asked.id);
      expect(row).toMatchObject({ approval_flow: true, route: 'manager', status: 'pending', amount_paise: '2000000', customer_money_paise: '2000000',
        proforma_evidence_id: null, requested_by: PURCHASE.userId });
      expect(await h.count('select 1 from public.company_funding_requests where payment_request_id = $1', [asked.id])).toBe(0);
      const audit = (await h.audits('purchase.payment_requested')).at(-1)!;
      expect(audit).toMatchObject({ target_type: 'fulfilment_task', target_id: task });
      expect(audit.details).toMatchObject({ approvalFlow: true });
      expect(JSON.stringify(audit.details)).not.toContain('2000000');
      const card = await one<TaskCard>(PURCHASE, PA.forTask, [task]);
      expect(card).toMatchObject({ approvalOn: true, show: true, canAsk: true, cannotAskReason: null, costVersionNo: 1, agreedPaise: '10000000',
        committedPaise: '2000000', leftToAskPaise: '8000000', confirmed: false });
      expect(card.requests).toHaveLength(1);
      expect(card.requests[0]).toMatchObject({ id: asked.id, status: 'pending', waitingOn: 'manager', bankToCheck: false, canCancel: true });
      expect(JSON.stringify(card)).not.toMatch(/customerMoney/);
    });
  });

  it('balance and full are refused before supplier confirmation (not_ready)', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      await refused(PURCHASE, PA.create, [task, askFields(2_000_000, { part: 'balance' }), rid()], 'not_ready', '55000');
      await refused(PURCHASE, PA.create, [task, askFields(2_000_000, { part: 'full' }), rid()], 'not_ready', '55000');
      expect(await h.count('select 1 from public.supplier_payment_requests where task_id = $1', [task])).toBe(0);
    });
  });

  it('the route is manager for 1 rupee and for 10 lakh', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask({ budget: '200000000', cost: '150000000' });
      expect(await h.ask(task, 100)).toMatchObject({ route: 'manager', status: 'pending' });
      expect(await h.ask(task, 100_000_000)).toMatchObject({ route: 'manager', status: 'pending' });
      expect(await h.count('select 1 from public.company_funding_requests')).toBe(0);
    });
  });

  it('the bill is optional; a stored bill of the task is kept; a wrong bill id is refused evidence_rejected', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      await refused(PURCHASE, PA.create, [task, askFields(1_000_000, { proformaEvidenceId: crypto.randomUUID() }), rid()], 'evidence_rejected', '22023');
      const bill = await h.moneyFile(PURCHASE, task, 'proforma');
      const withBill = await h.ask(task, 1_000_000, { proformaEvidenceId: bill });
      const without = await h.ask(task, 1_000_000);
      expect((await h.request(withBill.id)).proforma_evidence_id).toBe(bill);
      expect((await h.request(without.id)).proforma_evidence_id).toBeNull();
      const card = await one<TaskCard>(PURCHASE, PA.forTask, [task]);
      expect(card.requests.find((r) => r.id === withBill.id)!.billEvidenceId).toBe(bill);
      // askFunding and fundingReason are accepted and ignored.
      await h.ask(task, 1_000_000, { askFunding: true, fundingReason: 'Synthetic: customer transfer delayed' });
      expect(await h.count('select 1 from public.company_funding_requests')).toBe(0);
    });
  });

  it('over the agreed cost with mixed rows: a request, a payment the desk recorded itself, then a new request', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await h.flowTask();
      // The desk recorded a payment itself while approval was Off (before any request: while a request waits or is
      // approved the desk may not record directly, payment_request_open, see pa-drain).
      await h.switches({ approval: false });
      await one(PURCHASE, PA.record, [task, JSON.stringify({ supplierId, amountPaise: '3000000', paidOn: today(), paymentMode: 'bank_transfer',
        reference: 'SYN-UTR-3000' }), rid()]);
      await h.switches({ approval: true });
      await h.ask(task, 4_000_000);
      await refused(PURCHASE, PA.create, [task, askFields(3_000_001), rid()], 'over_agreed_cost', '55000');
      expect(await h.ask(task, 3_000_000)).toMatchObject({ status: 'pending' });
      const card = await one<TaskCard>(PURCHASE, PA.forTask, [task]);
      expect(card).toMatchObject({ committedPaise: '10000000', leftToAskPaise: '0', canAsk: false, cannotAskReason: 'nothing_left' });
    });
  });

  it('only the holder asks; a Flight task is refused feature_off while approval is On', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      const d = await h.flowDeal({ extra: [FLIGHT_ITEM] });
      const task = d.hotels[0]!;
      await h.readyTask(task);
      for (const actor of [ACC, MANAGER, OWNER]) {
        await refused(actor, PA.create, [task, askFields(1_000_000), rid()], 'not_authorized', '42501');
      }
      expect(await h.attempt(ANON, PA.create, [task, askFields(1_000_000), rid()])).toMatchObject({ ok: false, code: '42501' });
      const flightTask = h.taskOf(d.booked, 'flight');
      await refused(PURCHASE, PA.create, [flightTask, askFields(1_000_000), rid()], 'feature_off', '55000');
      expect(await h.count('select 1 from public.supplier_payment_requests')).toBe(0);
    });
  });

  it('replay returns existing; the same request id with other fields is refused duplicate_request', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const request = rid();
      const first = await h.ask(task, 2_000_000, {}, PURCHASE, request);
      expect(await h.ask(task, 2_000_000, {}, PURCHASE, request)).toEqual({ ...first, outcome: 'existing' });
      await refused(PURCHASE, PA.create, [task, askFields(2_500_000), request], 'duplicate_request');
      expect(await h.count('select 1 from public.supplier_payment_requests where task_id = $1', [task])).toBe(1);
    });
  });

  it('resubmit after a return: a new pending request linked to the returned one', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const asked = await h.ask(task, 2_000_000);
      await h.decide(asked.id, 'return');
      expect(await h.request(asked.id)).toMatchObject({ status: 'returned', return_reason: RETURN_REASON });
      const card = await one<TaskCard>(PURCHASE, PA.forTask, [task]);
      expect(card.requests[0]).toMatchObject({ id: asked.id, status: 'returned', waitingOn: 'you', canResubmit: true, returnReason: RETURN_REASON });
      expect(await one(PURCHASE, PA.counts)).toMatchObject({ purchaseReturned: 1, purchaseReturnedTaskId: task });
      const again = await one<Asked>(PURCHASE, PA.resubmit, [asked.id, askFields(1_500_000), rid()]);
      expect(again).toMatchObject({ outcome: 'created', route: 'manager', status: 'pending' });
      const after = await one<TaskCard>(PURCHASE, PA.forTask, [task]);
      expect(after.requests.map((r) => r.id)).toEqual([again.id, asked.id]);
      expect(after.requests[1]).toMatchObject({ resubmittedAs: again.refNo, waitingOn: null, canResubmit: false });
      expect(await one(PURCHASE, PA.counts)).toMatchObject({ purchaseReturned: 0, purchaseReturnedTaskId: null });
      // Sent again once only.
      await refused(PURCHASE, PA.resubmit, [asked.id, askFields(1_000_000), rid()], 'already_decided', '55000');
    });
  });

  it('the requester cancels while pending', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const asked = await h.ask(task, 2_000_000);
      const cancelled = await one<{ status: string }>(PURCHASE, PA.cancel, [asked.id, await h.rv(asked.id), rid()]);
      expect(cancelled.status).toBe('cancelled');
      const card = await one<TaskCard>(PURCHASE, PA.forTask, [task]);
      expect(card).toMatchObject({ committedPaise: '0', leftToAskPaise: '10000000' });
    });
  });

  it('a new final rate is refused payment_in_progress while a request is pending or approved, allowed once it is paid', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const asked = await h.ask(task, 2_000_000);
      expect(await proposeRate(task, '11000000')).toMatchObject({ ok: false, error: 'payment_in_progress', code: '55000' });
      await h.decide(asked.id);
      expect(await proposeRate(task, '11000000')).toMatchObject({ ok: false, error: 'payment_in_progress', code: '55000' });
      await h.pay(asked.id);
      expect(await proposeRate(task, '11000000')).toMatchObject({ ok: true });
    });
  });
});
