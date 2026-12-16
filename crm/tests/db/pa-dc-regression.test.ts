import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, DEAL, FLIGHT, FLIGHT_ITEM, HOTEL_ITEM, MANAGER, PURCHASE, SQL, VISA, VISA_ITEM, rid, today } from './acc-support';
import { type MadeCard, PA, VOID_REASON, paHelpers } from './pa-support';

/**
 * Payment approval (PA): the Declutter money-out rules for Flight and Visa
 * hold with supplier_payment_approval On (contract 10.1, pa-dc-regression).
 *
 *   - dc-money-out-closed: every old command that approval does not reopen
 *     still refuses feature_off before reading anything.
 *   - dc-payments-made and dc-flight-done-payment: the same Flight and Visa
 *     scenario gives the same answers with tracking only and with approval On
 *     (record, card, the flight done rule, cancel, refusals).
 *   - dc-cancel-after-payments-made has no Flight or Visa assertion; nothing
 *     to repeat there.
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

/** Old commands approval does not reopen (dc-money-out-closed CLOSED, less the two bank commands), with throw-away arguments. */
const STILL_CLOSED: Array<{ name: string; sql: string; args: () => unknown[] }> = [
  { name: 'supplier_payment_request_create (no task)', sql: SQL.paymentCreate, args: () => [crypto.randomUUID(), '{}', rid()] },
  { name: 'supplier_payment_request_resubmit (no request)', sql: 'select public.supplier_payment_request_resubmit($1, $2::jsonb, $3) as r',
    args: () => [crypto.randomUUID(), '{}', rid()] },
  { name: 'supplier_payment_decide (no request)', sql: SQL.paymentDecide, args: () => [crypto.randomUUID(), 'approve', null, 1, rid()] },
  { name: 'supplier_payment_record', sql: SQL.paymentRecord,
    args: () => [crypto.randomUUID(), today(), 'upi', 'SYN-REF-1', crypto.randomUUID(), 1, rid()] },
  { name: 'supplier_payment_verify', sql: SQL.paymentVerify, args: () => [crypto.randomUUID(), 1, rid()] },
  { name: 'company_funding_decide', sql: 'select public.company_funding_decide($1, $2, $3, $4, $5) as r',
    args: () => [crypto.randomUUID(), 'approve', null, 1, rid()] },
  { name: 'company_funding_mark_recovered', sql: 'select public.company_funding_mark_recovered($1, $2, $3, $4) as r',
    args: () => [crypto.randomUUID(), 'Recovered from the customer', 1, rid()] },
  { name: 'supplier_document_review', sql: SQL.docReview, args: () => [crypto.randomUUID(), 'accept', null, 1, rid()] },
  { name: 'flight_direct_payment_save', sql: 'select public.flight_direct_payment_save($1, $2, $3::jsonb, $4) as r',
    args: () => [crypto.randomUUID(), 1, '{}', rid()] },
  { name: 'flight_payment_request_create', sql: SQL.flightPaymentRequest, args: () => [crypto.randomUUID(), '{}', rid()] },
  { name: 'visa_fee_send', sql: 'select public.visa_fee_send($1, $2, $3::jsonb, $4) as r', args: () => [crypto.randomUUID(), 1, '{}', rid()] },
  { name: 'expense_record_accept', sql: 'select public.expense_record_accept($1, $2, $3) as r', args: () => [crypto.randomUUID(), 1, rid()] },
  { name: 'expense_record_return', sql: 'select public.expense_record_return($1, $2, $3, $4) as r',
    args: () => [crypto.randomUUID(), 1, 'Returned for a synthetic reason', rid()] },
  { name: 'supplier_verify', sql: 'select public.supplier_verify($1, $2) as r', args: () => [crypto.randomUUID(), 1] },
  { name: 'flight_supplier_add_beneficiary', sql: 'select public.flight_supplier_add_beneficiary($1, $2, $3::jsonb) as r',
    args: () => [crypto.randomUUID(), rid(), '{}'] },
];

const issues = async () => (await owner<{ i: string[] }>('select authz.flight_money_issues($1) as i', [DEAL]))[0]!.i;
/** The card without the values that differ between two runs (ids, names made with a random part, timestamps). */
const KEEP = ['amountPaise', 'paymentMode', 'paidOn', 'reference', 'voided', 'voidReason', 'canVoid', 'proofEvidenceId', 'paymentRequestId',
  'requestRefNo', 'recordedBy', 'rowVersion'];
const strip = (card: MadeCard) => ({ ...card,
  payments: card.payments.map((p) => Object.fromEntries(KEEP.map((k) => [k, (p as Record<string, unknown>)[k]]))) });

/** The Flight part of dc-payments-made and dc-flight-done-payment; `approval` picks the switch state after set-up. */
async function flightScenario(approval: boolean) {
  await h.book([HOTEL_ITEM, FLIGHT_ITEM]);
  const batch = await h.flightBatch(DEAL, [1]);
  await h.switches({ tracking: true, pkg: approval, approval });
  const out: Record<string, unknown> = { before: await issues() };
  out.purchase = await h.attempt(PURCHASE, PA.record, [batch.flightTask, JSON.stringify({ supplierId: batch.supplierId, amountPaise: '500000',
    paidOn: today(), paymentMode: 'card', reference: 'SYN-CARD-9', flightBatchId: batch.batchId }), rid()]);
  const saved = await one<{ id: string }>(FLIGHT, PA.record, [batch.flightTask, JSON.stringify({ supplierId: batch.supplierId, amountPaise: '500000',
    paidOn: today(), paymentMode: 'card', reference: 'SYN-CARD-9', flightBatchId: batch.batchId }), rid()]);
  out.after = await issues();
  out.card = strip(await one<MadeCard>(FLIGHT, PA.madeForTask, [batch.flightTask]));
  out.accVoid = await h.attempt(ACC, PA.void, [saved.id, 1, VOID_REASON, rid()]);
  out.void = await one(MANAGER, PA.void, [saved.id, 1, VOID_REASON, rid()]).then((r) => ({ ...(r as object), id: null }));
  out.voided = await issues();
  return out;
}

/** The Visa part of dc-payments-made. */
async function visaScenario(approval: boolean) {
  const b = await h.book([HOTEL_ITEM, { ...VISA_ITEM, participants: [1] }]);
  await h.approve(b.versionId);
  const task = h.taskOf(b, 'visa');
  // SYNTHETIC FIXTURE STEP: the Visa person holds the task.
  await owner(`update public.fulfilment_tasks set status = 'in_progress', assignee_user_id = $2 where id = $1`, [task, U.visaJodhpur]);
  await h.switches({ tracking: true, pkg: approval, approval });
  const out: Record<string, unknown> = {};
  out.purchase = await h.attempt(PURCHASE, PA.record, [task, JSON.stringify({ payeeName: 'Synthetic Embassy Counter', amountPaise: '650000',
    paidOn: today(), paymentMode: 'bank_transfer', reference: 'SYN-FEE-77' }), rid()]);
  const saved = await one<{ id: string }>(VISA, PA.record, [task, JSON.stringify({ payeeName: 'Synthetic Embassy Counter', amountPaise: '650000',
    paidOn: today(), paymentMode: 'bank_transfer', reference: 'SYN-FEE-77' }), rid()]);
  out.card = strip(await one<MadeCard>(VISA, PA.madeForTask, [task]));
  out.accVoid = await h.attempt(ACC, PA.void, [saved.id, 1, VOID_REASON, rid()]);
  out.void = await one(VISA, PA.void, [saved.id, 1, VOID_REASON, rid()]).then((r) => ({ ...(r as object), id: null }));
  out.cardAfter = strip(await one<MadeCard>(VISA, PA.madeForTask, [task]));
  return out;
}

describe('dc-money-out-closed with approval On', () => {
  it('each old command approval does not reopen still refuses feature_off', async () => {
    await asOwner(db, async () => {
      await h.approvalOn();
      for (const c of STILL_CLOSED) {
        for (const actor of [PURCHASE, ACC]) await refused(actor, c.sql, c.args(), 'feature_off', '55000');
      }
    });
  });
});

describe('dc-payments-made and dc-flight-done-payment with approval On', () => {
  it('Flight: the same answers with tracking only and with approval On', async () => {
    let off: Record<string, unknown> = {};
    let on: Record<string, unknown> = {};
    await asOwner(db, async () => {
      off = await flightScenario(false);
    });
    await asOwner(db, async () => {
      on = await flightScenario(true);
    });
    expect(off.before).toContain('payment_missing');
    expect(off.after).not.toContain('payment_missing');
    expect(off.voided).toEqual(off.before);
    expect(on).toEqual(off);
  });

  it('Visa: the same answers with tracking only and with approval On', async () => {
    let off: Record<string, unknown> = {};
    let on: Record<string, unknown> = {};
    await asOwner(db, async () => {
      off = await visaScenario(false);
    });
    await asOwner(db, async () => {
      on = await visaScenario(true);
    });
    expect(off.card).toMatchObject({ paidPaise: '650000', canRecord: true, approvalOn: false });
    expect(on).toEqual(off);
  });
});
