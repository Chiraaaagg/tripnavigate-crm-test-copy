import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { ACC, MANAGER, PURCHASE, containsToken, rid, today } from './acc-support';
import { ACCOUNT_NUMBER, IFSC, PA, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000310: Accounts records several
 * approved requests in one action (contract 6.4, bulk).
 *
 *   - 1 to 50 rows of one company, all or nothing; a refusal names its row
 *     (hint row:<n>, n as sent, plus the field: row:2:reference) and the
 *     request reference (detail).
 *   - More than 50 rows: too_many_rows; a repeated id or rows of two companies:
 *     invalid_input.
 *   - Replay returns the same answer and writes nothing more.
 *   - Audit: one finance.supplier_payment_paid per request (bulk true) and one
 *     finance.supplier_payments_bulk_recorded (count and batch request id);
 *     no amount, reference or bank value in any of them.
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
const { one, owner, refused, refusedHint } = h;

type Bulk = { outcome: string; count: number; payments: Array<{ id: string; refNo: string; rowVersion: number; paymentMadeId: string }> };

async function threeApproved() {
  const { task } = await h.flowTask();
  const rows = [];
  for (const amount of [2_000_000, 1_500_000, 1_000_000]) rows.push(await h.approved(task, amount));
  return { task, rows };
}
const row = async (id: string, over: Record<string, unknown> = {}) => ({
  paymentId: id, expectedRowVersion: await h.rv(id), paidOn: today(), paymentMode: 'bank_transfer', reference: `SYN-BULK-${id.slice(0, 6)}`, ...over });
const madeCount = () => h.count('select 1 from public.supplier_payments_made where payment_request_id is not null');

describe('bulk pay', () => {
  it('three rows recorded in one action; payments in the order sent; audit per request and one batch row, no amount or bank value', async () => {
    await asOwner(db, async () => {
      const { rows } = await threeApproved();
      const batch = rid();
      const sent = [await row(rows[2]!.id), await row(rows[0]!.id), await row(rows[1]!.id, { paymentMode: 'cheque' })];
      const out = await one<Bulk>(ACC, PA.payBulk, [JSON.stringify(sent), batch]);
      expect(out).toMatchObject({ outcome: 'created', count: 3 });
      expect(out.payments.map((p) => p.id)).toEqual([rows[2]!.id, rows[0]!.id, rows[1]!.id]);
      for (const r of rows) {
        expect((await h.request(r.id)).status).toBe('paid');
        expect(await h.madeFor(r.id)).toHaveLength(1);
      }
      const made = await h.madeFor(rows[1]!.id);
      expect(made[0]).toMatchObject({ payment_mode: 'cheque', amount_paise: '1500000' });

      const paid = await h.audits('finance.supplier_payment_paid');
      expect(paid).toHaveLength(3);
      expect(paid.every((a) => a.details.bulk === true)).toBe(true);
      const batchRows = await h.audits('finance.supplier_payments_bulk_recorded');
      expect(batchRows).toHaveLength(1);
      expect(batchRows[0]).toMatchObject({ target_type: 'legal_entity', target_id: await h.entityId(), details: { count: 3, batchRequestId: batch } });
      expect(Object.keys(batchRows[0]!.details).sort()).toEqual(['batchRequestId', 'count']);
      const text = JSON.stringify([...paid, ...batchRows]);
      for (const v of ['2000000', '1500000', '1000000', ACCOUNT_NUMBER, IFSC]) expect(containsToken(text, v), v).toBe(false);
      for (const s of sent) expect(text).not.toContain(s.reference);
    });
  });

  it('one bad row of three saves nothing and names row:2 with the field and the reference number', async () => {
    await asOwner(db, async () => {
      const { rows } = await threeApproved();
      const sent = [await row(rows[0]!.id), await row(rows[1]!.id, { reference: 'AB' }), await row(rows[2]!.id)];
      const hint = await refusedHint(ACC, PA.payBulk, [JSON.stringify(sent), rid()], 'reference_required', /^row:2:reference$/, '22023');
      expect(hint).toBe('row:2:reference');
      const r = await h.attempt(ACC, PA.payBulk, [JSON.stringify(sent), rid()]);
      expect(r).toMatchObject({ ok: false, error: 'reference_required' });
      expect(await madeCount()).toBe(0);
      for (const x of rows) expect((await h.request(x.id)).status).toBe('approved');
      expect(await h.audits('finance.supplier_payment_paid')).toHaveLength(0);
      expect(await h.audits('finance.supplier_payments_bulk_recorded')).toHaveLength(0);
      // A stale version names its row too.
      await refusedHint(ACC, PA.payBulk, [JSON.stringify([await row(rows[0]!.id), await row(rows[1]!.id, { expectedRowVersion: 9 })]), rid()],
        'version_changed', /^row:2$/, 'PT409');
    });
  });

  it('51 rows: too_many_rows; an empty list, a bad row, a repeated id and an unknown id are refused', async () => {
    await asOwner(db, async () => {
      const { rows } = await threeApproved();
      const many = Array.from({ length: 51 }, () => ({ paymentId: crypto.randomUUID(), expectedRowVersion: 1, paidOn: today(),
        paymentMode: 'upi', reference: 'SYN-UPI-0001' }));
      await refused(ACC, PA.payBulk, [JSON.stringify(many), rid()], 'too_many_rows', '22023');
      await refused(ACC, PA.payBulk, ['[]', rid()], 'invalid_input', '22023');
      await refused(ACC, PA.payBulk, ['{}', rid()], 'invalid_input', '22023');
      await refusedHint(ACC, PA.payBulk, [JSON.stringify([await row(rows[0]!.id), { paymentId: 'x' }]), rid()], 'invalid_input', /^row:2$/, '22023');
      await refusedHint(ACC, PA.payBulk, [JSON.stringify([await row(rows[0]!.id), await row(rows[0]!.id)]), rid()], 'invalid_input', /^rows$/, '22023');
      // An unknown id has no row version to read, so its row is written out.
      const unknown = { paymentId: crypto.randomUUID(), expectedRowVersion: 1, paidOn: today(), paymentMode: 'bank_transfer', reference: 'SYN-BULK-UNKNOWN' };
      await refusedHint(ACC, PA.payBulk, [JSON.stringify([await row(rows[0]!.id), unknown]), rid()], 'not_found', /^row:2$/, 'P0002');
      expect(await madeCount()).toBe(0);
    });
  });

  it('rows of two companies are refused invalid_input', async () => {
    await asOwner(db, async () => {
      const { rows } = await threeApproved();
      // SYNTHETIC FIXTURE STEP: one request moved to the second synthetic company (replica role skips triggers and keys).
      await resetActor(db);
      const [b] = await owner<{ id: string }>(`select id from public.legal_entities where code = 'SYNTHETIC_B'`);
      await owner('set local session_replication_role = replica');
      await owner('update public.supplier_payment_requests set legal_entity_id = $2 where id = $1', [rows[1]!.id, b!.id]);
      await owner('set local session_replication_role = origin');
      await refusedHint(ACC, PA.payBulk, [JSON.stringify([await row(rows[0]!.id), await row(rows[1]!.id)]), rid()], 'invalid_input', /^rows$/, '22023');
      expect(await madeCount()).toBe(0);
    });
  });

  it('replay returns the same answer and makes no second rows', async () => {
    await asOwner(db, async () => {
      const { rows } = await threeApproved();
      const sent = JSON.stringify([await row(rows[0]!.id), await row(rows[1]!.id)]);
      const batch = rid();
      const first = await one<Bulk>(ACC, PA.payBulk, [sent, batch]);
      expect(await one(ACC, PA.payBulk, [sent, batch])).toEqual({ ...first, outcome: 'existing' });
      expect(await madeCount()).toBe(2);
      expect(await h.audits('finance.supplier_payments_bulk_recorded')).toHaveLength(1);
    });
  });

  it('only Accounts', async () => {
    await asOwner(db, async () => {
      const { rows } = await threeApproved();
      const sent = JSON.stringify([await row(rows[0]!.id)]);
      for (const actor of [PURCHASE, MANAGER]) await refused(actor, PA.payBulk, [sent, rid()], 'not_authorized', '42501');
      expect(await madeCount()).toBe(0);
    });
  });
});
