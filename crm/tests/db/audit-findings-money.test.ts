import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, createTestDb, resetActor } from '../helpers/db';
import { PAST_HOTEL_ITEM, PAST_TRIP, SELLING, dayFrom } from './acc-support';
import { ACC, ACC2, DEAL, MANAGER, OWNER, PURCHASE, REASON, SQL3, rid } from './acc3-support';
import { auditHelpers, observed, word } from './audit-support';

/**
 * Audit scenarios about dates and limits of customer money (branch
 * claude/bug-audit-tests). Same form as audit-findings-workflow.test.ts:
 * "today" states what the database does; `it.fails` states the expected
 * result where the two differ. Synthetic amounts and people only.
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
const see = <T>(name: string, scenario: () => Promise<T>) => observed(name, () => db, scenario);

describe('the date of a customer payment', () => {
  const fromClaim = (paidDaysAgo: number) => see(`receipt from a payment paid ${paidDaysAgo} days ago`, async () => {
    await h.people();
    await h.book([PAST_HOTEL_ITEM], { trip: PAST_TRIP });
    const paidOn = dayFrom(-paidDaysAgo);
    const claim = await h.cl.bankClaim({ paidOn });
    const reported = await h.trying(() => h.cl.report(OWNER, claim));
    if (!reported.ok) return { reported: word(reported) };
    const { id: claimId } = reported.value as { id: string };
    const sameDate = await h.trying(async () => h.cl.fromClaim(ACC, claimId, await h.cl.receiptFieldsFor(claim)));
    const otherDate = sameDate.ok ? null : word(await h.trying(async () =>
      h.cl.fromClaim(ACC, claimId, await h.cl.receiptFieldsFor(claim, { receivedOn: dayFrom(-30) }))));
    return { reported: 'ok', sameDate: word(sameDate), otherDate };
  });
  const recent = fromClaim(30);
  const old = fromClaim(31);
  const older = fromClaim(45);
  it('control: a payment paid 30 days ago is recorded with its own date', async () => {
    expect(await recent()).toEqual({ reported: 'ok', sameDate: 'ok', otherDate: null });
  });
  it('today: a reported payment older than 30 days cannot be recorded with its own date, only with a wrong one', async () => {
    expect(await old()).toEqual({ reported: 'ok', sameDate: 'invalid_input', otherDate: 'ok' });
    expect(await older()).toEqual({ reported: 'ok', sameDate: 'invalid_input', otherDate: 'ok' });
  });
  it.fails('expected: a payment Sales may report can be recorded with the date it was paid', async () => {
    expect(await older()).toMatchObject({ sameDate: 'ok' });
  });

  const correction = see('correction of a receipt dated 40 days ago', async () => {
    await h.people();
    await h.book([PAST_HOTEL_ITEM], { trip: PAST_TRIP });
    const first = await h.receipt(DEAL, '2500000');
    await h.fin.reverse(ACC, first.id, 'data_error');
    // SYNTHETIC FIXTURE STEP: ten more days pass for a receipt recorded inside its window.
    await resetActor(db);
    await db.exec('set constraints all immediate');
    await db.exec('alter table public.customer_receipts disable trigger user');
    await owner(`update public.customer_receipts set received_on = $2::date where id = $1`, [first.id, dayFrom(-40)]);
    await db.exec('alter table public.customer_receipts enable trigger user');
    // The link between a receipt and its correction is checked at commit.
    await db.exec('set constraints all deferred');
    const again = async (receivedOn: string) => word(await h.trying(async () =>
      h.fin.record(ACC, DEAL, await h.fin.bankFields({ amountPaise: '2500000', receivedOn, correctsReceiptId: first.id }))));
    return { ownDate: await again(dayFrom(-40)), otherDate: await again(dayFrom(-30)) };
  });
  it('today: a correction of an older receipt cannot keep the date of that receipt', async () => {
    expect(await correction()).toEqual({ ownDate: 'invalid_input', otherDate: 'ok' });
  });
  it.fails('expected: a correction may keep the date of the receipt it corrects', async () => {
    expect((await correction()).ownDate).toBe('ok');
  });
});

describe('refunds after a small balance was written off', () => {
  const GAP = 100000;
  const CHARGE = 2000000;
  /** Trip over, GAP unpaid; the trip is then cancelled with CHARGE kept, everything else refunded, and more is asked back. */
  const scenario = (writeOff: boolean) => see(`refunds of a settled trip ${writeOff ? 'after' : 'without'} a write-off`, async () => {
    await h.people();
    const b = await h.book([PAST_HOTEL_ITEM], { trip: PAST_TRIP });
    await h.approveReal(b.versionId);
    const paid = Number(SELLING) - GAP;
    const receipt = await h.receipt(DEAL, String(paid));
    await h.refundsOn();
    if (writeOff) {
      await h.writeOffOn(true);
      const w = await one<{ writeOffId: string; rowVersion: number }>(ACC, SQL3.woPropose,
        [DEAL, JSON.stringify({ direction: 'due', amountPaise: String(GAP), reason: REASON }), rid()]);
      await one(MANAGER, SQL3.woDecide, [w.writeOffId, 'approve', String(GAP), null, w.rowVersion, rid()]);
    }
    const c = await one<{ cancellationId: string }>(MANAGER, 'select public.deal_cancellation_open($1, $2, $3) as r', [DEAL, REASON, rid()]);
    const rv = async () => (await owner<{ v: number }>('select row_version as v from public.deal_cancellations where id = $1', [c.cancellationId]))[0]!.v;
    await one(PURCHASE, 'select public.deal_cancellation_send($1, $2, $3) as r', [c.cancellationId, await rv(), rid()]);
    await one(MANAGER, 'select public.deal_cancellation_decide($1, $2, $3, $4, $5) as r', [c.cancellationId, 'approve', null, await rv(), rid()]);
    const payee = { outcome: 'payout', payeeKind: 'original_payer', payeeReceiptId: receipt.id };
    const first = await h.request({ kind: 'cancellation', customerChargePaise: String(CHARGE), amountPaise: String(paid - CHARGE), ...payee });
    await h.decide(first.refundRequestId, 'approve');
    await h.payout(first.refundRequestId);
    const heldAfterFirst = await h.held();
    const more = await h.trying(async () => {
      const second = await h.request({ kind: 'overpayment', amountPaise: String(GAP), ...payee });
      await h.decide(second.refundRequestId, 'approve');
      await h.payout(second.refundRequestId, { reference: 'SYNRF0002' });
    });
    return { charge: String(CHARGE), heldAfterFirst, more: word(more), heldAtTheEnd: await h.held() };
  });
  const without = scenario(false);
  const after = scenario(true);
  it('control: without a write-off nothing more than money held minus the approved charge can go back', async () => {
    const o = await without();
    expect(o.heldAfterFirst).toBe(o.charge);
    expect(o.more).not.toBe('ok');
    expect(o.heldAtTheEnd).toBe(o.charge);
  });
  it('today: after a write-off the same amount can be refunded once more, below the approved charge', async () => {
    expect(await after()).toEqual({ charge: '2000000', heldAfterFirst: '2000000', more: 'ok', heldAtTheEnd: '1900000' });
  });
  it.fails('expected: the approved charge stays with the company', async () => {
    const o = await after();
    expect(o.heldAtTheEnd).toBe(o.charge);
  });
});

describe('the outcome date of a cheque', () => {
  const scenario = see('cheque outcome before it was received', async () => {
    await h.people();
    await h.book([PAST_HOTEL_ITEM], { trip: PAST_TRIP });
    const cheque = async () => {
      const r = await h.fin.record(ACC, DEAL, await h.fin.chequeFields({ chequeDate: dayFrom(-20), receivedOn: dayFrom(-2) }));
      await h.fin.proof(ACC, 'receipt', r.id, 'cheque_image');
      await h.fin.verify(ACC2, r.id);
      await h.fin.proof(ACC, 'receipt', r.id, 'bank_proof');
      return r.id;
    };
    const a = await cheque();
    const b = await cheque();
    const cleared = await h.trying(() => h.fin.clear(ACC2, a, dayFrom(-10)));
    const bounced = await h.trying(() => h.fin.mark(ACC2, b, 'bounced', null, dayFrom(-10)));
    return { cleared: word(cleared), bounced: word(bounced), bouncedOnReceipt: word(await h.trying(() => h.fin.mark(ACC2, b, 'bounced', null, dayFrom(-2)))) };
  });
  it('today: "cleared" before the cheque was received is accepted, "bounced" on the same day is refused', async () => {
    expect(await scenario()).toEqual({ cleared: 'ok', bounced: 'invalid_input', bouncedOnReceipt: 'ok' });
  });
  it.fails('expected: both outcomes follow one date rule', async () => {
    const o = await scenario();
    expect(o.cleared).toBe(o.bounced);
  });
});
