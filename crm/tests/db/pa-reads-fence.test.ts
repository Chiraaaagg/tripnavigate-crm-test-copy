import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, FLIGHT, MANAGER, OWNER, PURCHASE, SELLING, VISA, containsToken, rid } from './acc-support';
import { ACCOUNT_NUMBER, IFSC, PA, paHelpers } from './pa-support';

/**
 * Payment approval (PA): the read fence (contract 6.7 and 10.1).
 *
 * For Purchase-only, Flight-only, Visa-only and Sales-only users, every new or
 * changed read either refuses not_authorized or answers JSON that holds no
 * full account number, no IFSC outside Purchase's scope, no proof id of a
 * request payment, no customerMoney key and no selling figure. Purchase reads
 * its own task's requests and the payment reference. A legacy (pre-approval)
 * request appears in no new read, for anyone.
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
const { one } = h;

/** A legacy request (switches Off), then a flow task with a paid request (with proof) and an approved one. */
async function scene() {
  await h.addFlightPeople();
  const legacy = await h.legacyRequest();
  const legacyRef = (await h.request(legacy.request.id)).ref_no;
  const t = await h.flowTask();
  const paidReq = await h.approved(t.task, 2_000_000);
  const proof = await h.requestProof(paidReq.id);
  const paid = await h.pay(paidReq.id, { proofEvidenceId: proof, reference: 'SYN-UTR-7788' });
  const waiting = await h.approved(t.task, 1_000_000);
  return { ...t, legacy, legacyRef, paidReq, proof, paid, waiting };
}

const reads = (s: Awaited<ReturnType<typeof scene>>): Array<[string, string, unknown[]]> => [
  ['forTask', PA.forTask, [s.task]],
  ['toPay', PA.toPay, []],
  ['paid', PA.paid, [30]],
  ['exportRows', PA.exportRows, [rid()]],
  ['counts', PA.counts, []],
  ['bankCard', PA.bankCard, [s.supplierId]],
  ['madeForTask', PA.madeForTask, [s.task]],
  ['proofDownload', PA.proofDownload, [s.proof]],
  ['kept', PA.kept, []],
];

describe('the fence', () => {
  it('Purchase-only, Flight-only, Visa-only and Sales-only: refused not_authorized or nothing private', async () => {
    await asOwner(db, async () => {
      const s = await scene();
      const people: Array<[string, Actor]> = [['purchase', PURCHASE], ['flight', FLIGHT], ['visa', VISA], ['sales', OWNER]];
      for (const [who, actor] of people) {
        for (const [name, sql, params] of reads(s)) {
          const r = await h.attempt(actor, sql, params);
          const label = `${who} ${name}`;
          if (!r.ok) {
            expect(r, label).toMatchObject({ error: 'not_authorized', code: '42501' });
            continue;
          }
          const text = JSON.stringify(r.value);
          expect(text, label).not.toContain(ACCOUNT_NUMBER);
          expect(text, label).not.toContain(s.proof);
          expect(text, label).not.toMatch(/customerMoney/);
          expect(containsToken(text, SELLING), label).toBe(false);
          expect(text, label).not.toContain(s.legacyRef);
          if (who !== 'purchase') expect(text, label).not.toContain(IFSC);
        }
      }
    });
  });

  it('Purchase reads its own task\'s requests and the payment reference; the Accounts-only reads refuse it', async () => {
    await asOwner(db, async () => {
      const s = await scene();
      const card = await one<{ requests: Array<{ id: string }> }>(PURCHASE, PA.forTask, [s.task]);
      expect(card.requests.map((r) => r.id).sort()).toEqual([s.paidReq.id, s.waiting.id].sort());
      const made = await one<{ payments: Array<{ id: string; reference: string; proofEvidenceId: string | null; requestRefNo: string }> }>(
        PURCHASE, PA.madeForTask, [s.task]);
      expect(made.payments).toEqual([expect.objectContaining({ id: s.paid.paymentMadeId, reference: 'SYN-UTR-7788', proofEvidenceId: null,
        requestRefNo: s.paidReq.refNo })]);
      for (const sql of [PA.toPay, PA.kept]) {
        expect(await h.attempt(PURCHASE, sql, [])).toMatchObject({ ok: false, error: 'not_authorized' });
      }
      expect(await h.attempt(PURCHASE, PA.paid, [30])).toMatchObject({ ok: false, error: 'not_authorized' });
      expect(await h.attempt(PURCHASE, PA.exportRows, [rid()])).toMatchObject({ ok: false, error: 'not_authorized' });
      expect(await h.attempt(PURCHASE, PA.proofDownload, [s.proof])).toMatchObject({ ok: false, error: 'not_authorized' });
    });
  });

  it('Accounts and the Manager may open the proof; the legacy request appears in no new read for them either', async () => {
    await asOwner(db, async () => {
      const s = await scene();
      expect(await h.attempt(ACC, PA.proofDownload, [s.proof])).toMatchObject({ ok: true });
      expect(await h.attempt(MANAGER, PA.proofDownload, [s.proof])).toMatchObject({ ok: true });
      for (const [actor, sql, params] of [
        [ACC, PA.toPay, []], [ACC, PA.paid, [30]], [ACC, PA.exportRows, [rid()]], [ACC, PA.counts, []],
        [MANAGER, PA.kept, []], [MANAGER, PA.counts, []], [PURCHASE, PA.forTask, [s.legacy.task]],
      ] as Array<[Actor, string, unknown[]]>) {
        const text = JSON.stringify(await one(actor, sql, params));
        expect(text).not.toContain(s.legacyRef);
        expect(text).not.toContain(s.legacy.request.id);
      }
      expect((await one<{ rows: Array<{ id: string }> }>(ACC, PA.toPay)).rows.map((r) => r.id)).toEqual([s.waiting.id]);
    });
  });
});
