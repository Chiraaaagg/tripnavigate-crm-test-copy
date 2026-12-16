import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, expectDbError, resetActor } from '../helpers/db';
import { ACC, ANON, FLIGHT, MANAGER, OWNER, PURCHASE, SQL, dayFrom, rid, sha, today } from './acc-support';
import { ACCOUNT_NUMBER, PA, type Paid, VOID_REASON, payFields, paHelpers } from './pa-support';

/**
 * Payment approval (PA), migration 20261218000310_pa_pay_commands:
 * Accounts records that an approved request was paid (contract 6.4).
 *
 *   - One supplier_payments_made row (department purchase) with the approved
 *     amount, the request's supplier, task and Deal; the request reads paid
 *     with recorded_by and the bank revision; the payment facts stay null on
 *     the request.
 *   - Field refusals: reference (4 to 120), mode (bank_transfer, upi, cheque),
 *     date (not in the future), amount (must equal the approved amount).
 *   - The supplier's newest bank details must be checked (bank_details_on_hold);
 *     a proof file is optional and must belong to this request.
 *   - Only Accounts; replay returns existing; a legacy request is refused
 *     invalid_input; the guard refuses moving an approval-flow request to paid
 *     without a payment made.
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

const payArgs = async (id: string, over: Record<string, unknown> = {}) => [id, await h.rv(id), payFields(over), rid()];

describe('Accounts pays an approved request', () => {
  it('one payment made with the approved amount; the request reads paid; facts stay on the payment made; audit without amount', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      const paid = await h.pay(a.id, { reference: 'SYN-UTR-0042', paymentMode: 'upi' });
      expect(paid).toMatchObject({ outcome: 'created', id: a.id, refNo: a.refNo, status: 'paid', rowVersion: 3 });
      const made = await h.madeFor(a.id);
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({ id: paid.paymentMadeId, department: 'purchase', task_id: task, supplier_id: supplierId, amount_paise: '2000000',
        paid_on: today(), payment_mode: 'upi', reference: 'SYN-UTR-0042', proof_evidence_id: null, recorded_by: ACC.userId, voided_at: null });
      const row = await h.request(a.id);
      expect(row).toMatchObject({ status: 'paid', recorded_by: ACC.userId, paid_on: null, payment_mode: null, bank_reference: null,
        payment_proof_evidence_id: null, bank_revision_no: 1 });
      expect(row.recorded_at).not.toBeNull();
      const audit = (await h.audits('finance.supplier_payment_paid')).at(-1)!;
      expect(audit).toMatchObject({ target_type: 'fulfilment_task', target_id: task });
      expect(Object.keys(audit.details).sort()).toEqual(['bankRevisionNo', 'bulk', 'paymentMadeId', 'paymentMode', 'paymentRequestId', 'proofFile', 'refNo']);
      expect(audit.details).toMatchObject({ paymentRequestId: a.id, paymentMadeId: paid.paymentMadeId, proofFile: false, bulk: false });
      expect(JSON.stringify(audit.details)).not.toMatch(/2000000|SYN-UTR-0042|000011112222/);
      // The task card shows the payment made with the request reference; the holder may not cancel it.
      const card = await one<{ paidPaise: string; payments: Array<{ id: string; requestRefNo: string; paymentRequestId: string; canVoid: boolean }> }>(
        PURCHASE, PA.madeForTask, [task]);
      expect(card.paidPaise).toBe('2000000');
      expect(card.payments).toEqual([expect.objectContaining({ id: paid.paymentMadeId, paymentRequestId: a.id, requestRefNo: a.refNo, canVoid: false })]);
    });
  });

  it('replay returns existing and makes no second payment', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      const args = await payArgs(a.id, { reference: 'SYN-UTR-0077' });
      const first = await one<Paid>(ACC, PA.pay, args);
      expect(await one(ACC, PA.pay, args)).toEqual({ ...first, outcome: 'existing' });
      expect(await h.madeFor(a.id)).toHaveLength(1);
    });
  });

  it('field refusals: reference, mode, date, amount, unknown key', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      await refusedHint(ACC, PA.pay, await payArgs(a.id, { reference: 'ABC' }), 'reference_required', /^reference$/, '22023');
      await refusedHint(ACC, PA.pay, await payArgs(a.id, { reference: '   ' }), 'reference_required', /^reference$/, '22023');
      for (const mode of ['cash', 'card', 'wire']) {
        await refusedHint(ACC, PA.pay, await payArgs(a.id, { paymentMode: mode }), 'invalid_input', /^paymentMode$/, '22023');
      }
      await refusedHint(ACC, PA.pay, await payArgs(a.id, { paidOn: dayFrom(1) }), 'date_invalid', /^paidOn$/, '22023');
      await refusedHint(ACC, PA.pay, await payArgs(a.id, { paidOn: '2026-02-30' }), 'date_invalid', /^paidOn$/, '22023');
      await refusedHint(ACC, PA.pay, await payArgs(a.id, { amountPaise: '1999999' }), 'amount_mismatch', /^amountPaise$/, '22023');
      await refusedHint(ACC, PA.pay, await payArgs(a.id, { bankName: 'x' }), 'invalid_input', /^fields$/, '22023');
      expect(await h.madeFor(a.id)).toHaveLength(0);
      expect((await h.request(a.id)).status).toBe('approved');
      // The approved amount itself is accepted.
      expect(await h.pay(a.id, { amountPaise: '2000000' })).toMatchObject({ status: 'paid' });
    });
  });

  it('a proof is optional; a proof of another request is refused; the request\'s own proof is kept', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      const b = await h.approved(task, 1_000_000);
      const proofA = await h.requestProof(a.id);
      await refusedHint(ACC, PA.pay, await payArgs(b.id, { proofEvidenceId: proofA }), 'evidence_rejected', /^proofEvidenceId$/, '22023');
      await refusedHint(ACC, PA.pay, await payArgs(b.id, { proofEvidenceId: crypto.randomUUID() }), 'evidence_rejected', /^proofEvidenceId$/, '22023');
      const paid = await h.pay(a.id, { proofEvidenceId: proofA });
      expect((await h.madeFor(a.id))[0]).toMatchObject({ id: paid.paymentMadeId, proof_evidence_id: proofA });
      expect((await h.audits('finance.supplier_payment_paid')).at(-1)!.details).toMatchObject({ proofFile: true });
      expect(await h.pay(b.id)).toMatchObject({ status: 'paid' });
      // Proof begin needs an approved approval-flow request.
      await refused(ACC, PA.proofBegin, [a.id, 'proof.pdf', 'application/pdf', 2048, sha(), rid()], 'already_decided', '55000');
      await refused(PURCHASE, PA.proofBegin, [b.id, 'proof.pdf', 'application/pdf', 2048, sha(), rid()], 'not_authorized', '42501');
    });
  });

  it('paid again after a cancelled payment: the earlier proof file is refused proof_used; a fresh upload is accepted', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      const first = await h.requestProof(a.id);
      const paid = await h.pay(a.id, { proofEvidenceId: first });
      await one(ACC, PA.void, [paid.paymentMadeId, 1, VOID_REASON, rid()]);
      await refusedHint(ACC, PA.pay, await payArgs(a.id, { proofEvidenceId: first }), 'proof_used', /^proofEvidenceId$/, '22023');
      const fresh = await h.requestProof(a.id);
      expect(await h.pay(a.id, { proofEvidenceId: fresh })).toMatchObject({ status: 'paid' });
    });
  });

  it('unchecked bank details: bank_details_on_hold; details changed after approval put it on hold again', async () => {
    await asOwner(db, async () => {
      const d = await h.flowDeal();
      const task = d.hotels[0]!;
      const { supplierId, revisionNo } = await h.uncheckedSupplier();
      await h.readyTask(task, { supplierId });
      const a = await h.approved(task, 2_000_000);
      await refused(ACC, PA.pay, await payArgs(a.id), 'bank_details_on_hold', '55000');
      await one(ACC, PA.checkBank, [supplierId, revisionNo]);
      const b = await h.approved(task, 1_000_000);
      expect(await h.pay(a.id)).toMatchObject({ status: 'paid' });
      await h.typeBank(supplierId);
      await refused(ACC, PA.pay, await payArgs(b.id), 'bank_details_on_hold', '55000');
      expect((await h.request(b.id)).status).toBe('approved');
    });
  });

  it('Purchase, the Manager, Sales, Flight and anonymous are refused not_authorized; an unknown id is not_found', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      for (const actor of [PURCHASE, MANAGER, OWNER, FLIGHT]) await refused(actor, PA.pay, await payArgs(a.id), 'not_authorized', '42501');
      expect(await h.attempt(ANON, PA.pay, await payArgs(a.id))).toMatchObject({ ok: false, code: '42501' });
      await refused(ACC, PA.pay, [crypto.randomUUID(), 1, payFields(), rid()], 'not_found', 'P0002');
      await refused(ACC, PA.pay, await payArgs(a.id).then((x) => [x[0], 9, x[2], x[3]]), 'version_changed', 'PT409');
      expect(await h.madeFor(a.id)).toHaveLength(0);
    });
  });

  it('a pending or a returned request cannot be paid (already_decided)', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.ask(task, 2_000_000);
      await refused(ACC, PA.pay, await payArgs(a.id), 'already_decided', '55000');
      await h.decide(a.id, 'return');
      await refused(ACC, PA.pay, await payArgs(a.id), 'already_decided', '55000');
    });
  });
});

describe('legacy requests', () => {
  it('a legacy request is refused invalid_input; the legacy record command cannot move an approval-flow request', async () => {
    await asOwner(db, async () => {
      const legacy = await h.legacyRequest();
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      await refused(ACC, PA.pay, await payArgs(legacy.request.id), 'invalid_input', '22023');
      // The old record command is closed while payments_tracking is On.
      const r = await h.attempt(ACC, SQL.paymentRecord, [a.id, today(), 'bank_transfer', 'SYN-REF-OLD1', crypto.randomUUID(), await h.rv(a.id), rid()]);
      expect(r).toMatchObject({ ok: false, error: 'feature_off', code: '55000' });
      expect((await h.request(a.id)).status).toBe('approved');
      // The guard: an approval-flow request never reads paid without its payment made, whoever writes.
      await resetActor(db);
      await expectDbError(db, () => owner(
        `update public.supplier_payment_requests set status = 'paid', recorded_by = $2, recorded_at = now() where id = $1`, [a.id, ACC.userId]),
      { code: '42501' });
      expect(await h.madeFor(a.id)).toHaveLength(0);
      expect(JSON.stringify(await one(ACC, PA.toPay))).not.toContain(legacy.request.id);
    });
  });
});

describe('no bank value leaves the Accounts reads for others', () => {
  it('to pay shows the full bank details to Accounts only when checked', async () => {
    await asOwner(db, async () => {
      const { task } = await h.flowTask();
      const a = await h.approved(task, 2_000_000);
      const list = await one<{ rows: Array<{ id: string; bankState: string; canPay: boolean; bank: { accountNumber: string } | null }>;
        counts: { toPay: number; bankToCheck: number } }>(ACC, PA.toPay);
      expect(list.counts).toEqual({ toPay: 1, bankToCheck: 0 });
      expect(list.rows).toEqual([expect.objectContaining({ id: a.id, bankState: 'checked', canPay: true,
        bank: expect.objectContaining({ accountNumber: ACCOUNT_NUMBER }) })]);
      for (const actor of [PURCHASE, MANAGER]) await refused(actor, PA.toPay, [], 'not_authorized', '42501');
    });
  });
});
