import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { HOTEL_ITEM } from './acc-support';
import { ACC, DEAL, MANAGER, PURCHASE, SQL2, acc2Helpers, idOf, rid, today } from './acc2-support';

/**
 * Declutter review 1: a booking paid to the supplier only through Payments
 * made (migrations 20261214000300-0320, switch payments_tracking On) is
 * cancelled and the supplier refund is recorded exactly as before.
 *
 *   - Payments made are a record only: the cancellation charge, the approval,
 *     the supplier refund, the customer money held, the dues and the
 *     supplier payables are the same as on the same booking with the switch
 *     Off and no payment made.
 *   - No supplier payment request and no customer refund payout is created;
 *     the payment made row is unchanged and still counts on the task card.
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

const h = acc2Helpers(() => db);
const { one, owner } = h;

const RECORD = 'select public.supplier_payment_made_record($1, $2::jsonb, $3) as r';
const FOR_TASK = 'select public.supplier_payments_made_for_task($1) as r';

/** Only the money figures, statuses and kinds of a read (ids, names and times differ between runs). */
function money(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(money);
  if (x && typeof x === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) {
      if (/Paise$/.test(k) || k === 'status' || k === 'kind') out[k] = v;
      else if (v && typeof v === 'object') out[k] = money(v);
    }
    return out;
  }
  return x;
}

const n = async (sql: string, params: unknown[] = []) => (await owner<{ n: number }>(sql, params))[0]!.n;

/**
 * Hotel costed at ₹1,00,000 with a supplier, ₹25,000 received from the
 * customer. With `paid`, the switch is On and Purchase records a payment made
 * of ₹40,000 to the supplier before the cancellation. Then: the Purchase
 * charge (keeps ₹1,000, refund expected ₹39,000), sent, approved by the
 * Manager, and a supplier refund of ₹30,000 recorded by Accounts.
 */
async function cancelAfter(paid: boolean) {
  const b = await h.approvedDeal([HOTEL_ITEM]);
  const task = h.taskOf(b, 'hotel');
  const supplierId = await h.purchaseSupplier();
  await h.purchaseCost(task, supplierId);
  await h.receipt2('2500000');
  await h.refundsOn();
  await resetActor(db);
  await owner('update public.workflow_settings set payments_tracking = $1 where id', [paid]);

  let paymentId: string | null = null;
  let paymentRow: unknown = null;
  if (paid) {
    paymentId = idOf(await one(PURCHASE, RECORD, [task, JSON.stringify({ supplierId, amountPaise: '4000000', paidOn: today(),
      paymentMode: 'bank_transfer', reference: 'SYN-UTR-4000' }), rid()]), 'id');
    paymentRow = (await owner('select to_jsonb(m) as r from public.supplier_payments_made m where m.id = $1', [paymentId]))[0];
  }
  const requests = await n('select count(*)::int as n from public.supplier_payment_requests');
  const payouts = await n('select count(*)::int as n from public.customer_refund_payouts');

  const cancellationId = await h.openCancellation();
  await one(PURCHASE, SQL2.chargeSet, [task, '100000', '3900000', null, null, 0, rid()]);
  const c = (await h.cancellationOf())!;
  await one(PURCHASE, SQL2.cancelSend, [cancellationId, c.row_version, rid()]);
  const sent = (await h.cancellationOf())!;
  await one(MANAGER, SQL2.cancelDecide, [cancellationId, 'approve', null, sent.row_version, rid()]);
  const [charge] = await owner<{ id: string; keeps: string; refund: string }>(
    `select id, supplier_keeps_paise::text as keeps, supplier_refund_paise::text as refund
     from public.purchase_cancellation_charges where cancellation_id = $1 order by revision_no desc limit 1`, [cancellationId]);
  const evidenceId = await h.refundProof('supplier_refund', cancellationId);
  const refund = await one(ACC, SQL2.supplierRefundRecord, [JSON.stringify({ sourceKind: 'purchase_charge', sourceId: charge!.id,
    amountPaise: '3000000', receivedOn: today(), mode: 'bank_transfer', reference: `SYNSR${rid().slice(0, 6)}`, evidenceId,
    overExpectedReason: null }), rid()]);
  const [receipt] = await owner<{ status: string; amount: string }>(
    'select status, amount_paise::text as amount from public.supplier_refund_receipts where id = $1', [idOf(refund, 'supplierRefundId')]);

  return {
    task, paymentId, paymentRow, requests, payouts,
    projection: {
      cancellation: (await h.cancellationOf())!.status,
      charge: { keeps: charge!.keeps, refund: charge!.refund },
      supplierRefund: receipt,
      held: (await h.held()).toString(),
      dues: money(await one(ACC, SQL2.dealDues, [DEAL])),
      payables: money(await one(ACC, SQL2.payables, [DEAL])),
    },
  };
}

describe('cancellation and supplier refund after a payment made', () => {
  it('behave exactly as on the same booking with no payment made; no money is sent and the payment made stays', async () => {
    let before: Awaited<ReturnType<typeof cancelAfter>>['projection'] | undefined;
    await asOwner(db, async () => {
      before = (await cancelAfter(false)).projection;
    });

    await asOwner(db, async () => {
      const s = await cancelAfter(true);
      expect(s.projection).toEqual(before);
      expect(s.projection).toMatchObject({
        cancellation: 'approved',
        charge: { keeps: '100000', refund: '3900000' },
        supplierRefund: { status: 'verified', amount: '3000000' },
        held: '2500000',
      });
      const pay = (await one<Record<string, unknown>>(ACC, SQL2.payables, [DEAL]));
      expect(pay).toMatchObject({ supplierRefundsExpectedPaise: '3900000', supplierRefundsReceivedPaise: '3000000' });

      // No supplier payment request and no customer refund payout was created by the cancellation or the refund.
      expect(await n('select count(*)::int as n from public.supplier_payment_requests')).toBe(s.requests);
      expect(await n('select count(*)::int as n from public.customer_refund_payouts')).toBe(s.payouts);

      // The payment made is unchanged and still counted on the task card.
      expect((await owner('select to_jsonb(m) as r from public.supplier_payments_made m where m.id = $1', [s.paymentId]))[0]).toEqual(s.paymentRow);
      const card = await one<{ paidPaise: string; payments: Array<{ id: string; voided: boolean }> }>(PURCHASE, FOR_TASK, [s.task]);
      expect(card.paidPaise).toBe('4000000');
      expect(card.payments).toEqual([expect.objectContaining({ id: s.paymentId, voided: false })]);
    });
  });
});
