import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dcInnerRequestId } from '@/modules/finance/server/slip-id';
import { type Actor, FIXTURE_USERS as U, type TestDb, asOwner, createTestDb, expectDbError, migrationFiles } from '../helpers/db';
import { ACC, ACC2, DEAL, DEAL2, FLIGHT_2, OWNER, PURCHASE, rid, sha } from './acc-support';
import { acc3Helpers } from './acc3-support';

/**
 * Declutter DC4 (DB-A): one Accounts person records and checks a payment.
 * Migrations 20261214000400 (receipt actions and Home count behind the
 * switch), 20261214000410 (staged proof, dc_receipt_record_checked and its
 * twin from a reported payment, no receipt_to_verify notice, onePerson audit
 * detail) and 20261214000440 (the cheque "Account payee" tick optional).
 *
 *   - Switch receipt_one_person On: one command records, links the staged
 *     proof and verifies in one transaction; the journal entry, both audit
 *     rows and the automatic bill follow as when two people do it.
 *   - Cash needs proof too (owner decision of 4 December 2026, review 1
 *     finding R1-02): a stored proof file or a reference of 6 to 40
 *     letters, digits, "/" or "-", kept in customer_receipt_cash_references.
 *   - The Deal's Sales person is still refused (not_self_approval).
 *   - Switch Off: the new commands answer feature_off and every old refusal
 *     is back (own record, account payee required, Home count).
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic data only.
 */

let db: TestDb;
// Shares fixture deal heads, the policy head and receipt counters with the
// finance suites on one real Postgres in CI: the same session lock.
const FINANCE_SUITE_LOCK = 5000000001;
beforeAll(async () => {
  db = await createTestDb();
  await db.query('select pg_advisory_lock($1)', [FINANCE_SUITE_LOCK]);
});
afterAll(async () => {
  await db?.query('select pg_advisory_unlock($1)', [FINANCE_SUITE_LOCK]).catch(() => undefined);
  await db?.close();
});

const h = acc3Helpers(() => db);
const { one, owner, refused } = h;
const fin = h.fin;
const cl = h.cl;

const CHECKED = 'select public.dc_receipt_record_checked($1, $2::jsonb, $3) as r';
const FROM_CLAIM = 'select public.dc_receipt_record_checked_from_claim($1, $2::jsonb, $3) as r';
const PROOF_BEGIN = 'select public.dc_receipt_proof_begin($1, $2, $3, $4, $5, $6, $7) as r';
const VERIFY = 'select public.receipt_verify($1, $2) as r';
const REMOVE = 'select public.finance_evidence_remove($1) as r';
const COUNTS = 'select public.my_work_counts() as r';

type Checked = { outcome: string; id: string; receiptId: string; receiptNo: string; status: string; claimId?: string };
/** A synthetic paper-receipt number proving a cash payment. */
const CASH_REF = 'CB12/0457';

async function onePerson(on = true): Promise<void> {
  await owner('update public.workflow_settings set receipt_one_person = $1 where id', [on]);
}

/** A receipt proof staged on `deal` by `actor` (begin, object in Storage, finish). */
async function staged(actor: Actor = ACC, deal: string = DEAL, kind = 'bank_proof', store = true): Promise<string> {
  const begun = await one<{ outcome: string; id: string; objectPath: string }>(actor, PROOF_BEGIN,
    [deal, kind, 'proof.pdf', 'application/pdf', 2048, sha(), rid()]);
  expect(begun.outcome).toBe('created');
  if (!store) return begun.id;
  await owner(`insert into storage.objects (bucket_id, name, metadata) values ('finance-evidence', $1, jsonb_build_object('size', 2048))`,
    [begun.objectPath]);
  expect((await one<{ status: string }>(actor, 'select public.finance_evidence_finish($1, true) as r', [begun.id])).status).toBe('stored');
  return begun.id;
}

/** The p_fields JSON of a record-and-check call (destination added for bank and UPI). */
async function body(fields: Record<string, unknown>, proof: string | null, deal: string = DEAL): Promise<string> {
  return JSON.stringify({ ...(await fin.withDestination(deal, fields)), proofEvidenceId: proof });
}

const receiptsOn = async (deal: string = DEAL) =>
  owner<{ id: string; status: string; recorded_by: string; verified_by: string | null; account_payee: boolean | null }>(
    'select id, status, recorded_by, verified_by, account_payee from public.customer_receipts where deal_id = $1 order by recorded_at, id', [deal]);
const evidence = async (id: string) =>
  (await owner<{ receipt_id: string | null; staged_deal_id: string | null; status: string }>(
    'select receipt_id, staged_deal_id, status from public.finance_evidence where id = $1', [id]))[0]!;
const receiptsToVerify = async (actor: Actor = ACC) => (await one<{ receiptsToVerify: number | null }>(actor, COUNTS)).receiptsToVerify;
const auditsOf = async (action: string, receiptId: string) => (await h.audits(action)).filter((a) => a.target_id === receiptId);

// ===========================================================================
// One command
// ===========================================================================

describe('record and check in one command (switch On)', () => {
  it('bank: recorded and verified by the same person; proof linked; journal entry; both audit rows; no receipt_to_verify notice', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      await h.addAcc2();
      await onePerson();
      const proof = await staged();
      const request = rid();
      const json = await body(await fin.bankFields(), proof);
      const res = await one<Checked>(ACC, CHECKED, [DEAL, json, request]);
      expect(res).toMatchObject({ outcome: 'created', status: 'verified' });
      expect(res.receiptId).toBe(res.id);
      expect(res.receiptNo).toMatch(/^R-\d{4}-\d{2}-\d{6}$/);
      expect(await receiptsOn()).toEqual([
        { id: res.id, status: 'verified', recorded_by: U.accountsJodhpur, verified_by: U.accountsJodhpur, account_payee: null },
      ]);
      expect(await evidence(proof)).toEqual({ receipt_id: res.id, staged_deal_id: DEAL, status: 'stored' });
      expect(await fin.entries(res.id)).toEqual([
        { kind: 'receipt_bank', lines: [['bank', 2500000, 0], ['customer_advances', 0, 2500000]] },
      ]);
      expect(await fin.available(DEAL)).toBe('2500000');
      expect(await auditsOf('finance.receipt_recorded', res.id)).toHaveLength(1);
      const verified = await auditsOf('finance.receipt_verified', res.id);
      expect(verified).toHaveLength(1);
      expect(verified[0]!.details).toMatchObject({ status: 'verified', recordedBy: U.accountsJodhpur, onePerson: true });
      expect(await h.notices('receipt_to_verify'), 'nobody is asked to check a receipt the same command finished').toEqual([]);
      // An exact retry returns the stored result and changes nothing.
      expect(await one<Checked>(ACC, CHECKED, [DEAL, json, request])).toMatchObject({ outcome: 'existing', id: res.id, status: 'verified' });
      expect(await receiptsOn()).toHaveLength(1);
      expect(await receiptsToVerify()).toBe(0);
      await fin.checkConstraints();
    });
  });

  it('a second Accounts person checking still writes no onePerson detail', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      await onePerson();
      const rec = await fin.record(ACC, DEAL, await fin.bankFields());
      await fin.proof(ACC, 'receipt', rec.id, 'bank_proof');
      await fin.verify(ACC2, rec.id);
      const [verified] = await auditsOf('finance.receipt_verified', rec.id);
      expect(verified!.details).not.toHaveProperty('onePerson');
    });
  });

  it('cash with a reference posts to the collecting branch; a cheque goes to pending clearance with the tick left empty', async () => {
    await asOwner(db, async () => {
      await onePerson();
      const cash = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference: CASH_REF }), null), rid()]);
      expect(cash).toMatchObject({ outcome: 'created', status: 'verified' });
      expect(await fin.entries(cash.id)).toEqual([
        { kind: 'receipt_cash', lines: [['cash_in_hand', 1000000, 0], ['customer_advances', 0, 1000000]] },
      ]);

      const image = await staged(ACC, DEAL, 'cheque_image');
      const cheque = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.chequeFields({ accountPayee: null }), image), rid()]);
      expect(cheque).toMatchObject({ outcome: 'created', status: 'pending_clearance' });
      expect((await receiptsOn()).find((r) => r.id === cheque.id)).toMatchObject({ status: 'pending_clearance', account_payee: null });
      expect(await fin.entries(cheque.id), 'a cheque posts nothing before the bank clears it').toEqual([]);
      // The same person clears it once the bank proof is there.
      await fin.proof(ACC, 'receipt', cheque.id, 'bank_proof');
      expect(await fin.clear(ACC, cheque.id)).toMatchObject({ status: 'cleared' });

      // A ticked cheque keeps true; a non-boolean tick is refused.
      const ticked = await one<Checked>(ACC, CHECKED,
        [DEAL, await body(await fin.chequeFields({ accountPayee: true }), await staged(ACC, DEAL, 'cheque_image')), rid()]);
      expect((await receiptsOn()).find((r) => r.id === ticked.id)!.account_payee).toBe(true);
      await refused(ACC, CHECKED,
        [DEAL, await body(await fin.chequeFields({ accountPayee: 'yes' }), await staged(ACC, DEAL, 'cheque_image')), rid()], 'invalid_input', '22023');
      // receipt_record itself accepts the empty tick while the switch is On.
      const plain = await fin.record(ACC, DEAL, await fin.chequeFields({ accountPayee: null }));
      expect(plain.status).toBe('recorded');
    });
  });

  it('the automatic bill follows the one-command receipt (adv_on_receipt)', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, true);
      await h.approvedBooking();
      await onePerson();
      const res = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.bankFields(), await staged()), rid()]);
      const adv = (await h.documents()).find((d) => d.kind === 'advance_invoice');
      expect(adv, 'advance invoice drafted for the checked receipt').toBeDefined();
      expect(adv).toMatchObject({ auto_rule: 'adv_on_receipt', receipt_id: res.id, total_paise: '2500000' });
    });
  });

  it('from a payment Sales reported: the claim is linked and the receipt checked in one command', async () => {
    await asOwner(db, async () => {
      await cl.bookedDeal();
      await h.noticesOn();
      await h.addAcc2();
      await onePerson();
      const claimFields = await cl.bankClaim();
      const claim = await cl.report(OWNER, claimFields);
      const proof = await staged();
      const res = await one<Checked>(ACC, FROM_CLAIM, [claim.id, JSON.stringify({ ...(await cl.receiptFieldsFor(claimFields)), proofEvidenceId: proof }), rid()]);
      expect(res).toMatchObject({ outcome: 'created', status: 'verified', claimId: claim.id });
      expect(await cl.claimRow(claim.id)).toMatchObject({ status: 'linked', linked_receipt_id: res.receiptId, link_kind: 'recorded_from_claim' });
      expect(await receiptsOn()).toEqual([
        { id: res.receiptId, status: 'verified', recorded_by: U.accountsJodhpur, verified_by: U.accountsJodhpur, account_payee: null },
      ]);
      expect(await evidence(proof)).toMatchObject({ receipt_id: res.receiptId });
      expect(await h.notices('receipt_to_verify')).toEqual([]);
      expect((await h.notices('payment_reported')).every((n) => n.resolved_reason === 'acted')).toBe(true);
      const [verified] = await auditsOf('finance.receipt_verified', res.receiptId);
      expect(verified!.details).toMatchObject({ onePerson: true });
    });
  });
});

// ===========================================================================
// Who may do it
// ===========================================================================

describe('the Deal\'s Sales person and other roles stay refused', () => {
  it('an Accounts person who sells the Deal: not_self_approval, nothing recorded, the proof stays unlinked', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      await onePerson();
      await fin.addSalesAssignment(DEAL, ACC2.userId!);
      const proof = await staged(ACC2);
      await refused(ACC2, CHECKED, [DEAL, await body(await fin.bankFields(), proof), rid()], 'not_self_approval', '42501');
      expect(await receiptsOn()).toEqual([]);
      expect(await evidence(proof)).toMatchObject({ receipt_id: null, status: 'stored' });
      // The old two-person path refuses the same person too.
      const rec = await fin.record(ACC, DEAL, await fin.bankFields());
      await fin.proof(ACC, 'receipt', rec.id, 'bank_proof');
      await refused(ACC2, VERIFY, [rec.id, rid()], 'not_self_approval', '42501');
    });
  });

  it('Sales, Purchase and anonymous callers cannot record, check or stage a proof', async () => {
    await asOwner(db, async () => {
      await onePerson();
      const json = await body(await fin.bankFields(), null);
      for (const actor of [OWNER, h.PURCHASE, h.MANAGER]) {
        await refused(actor, CHECKED, [DEAL, json, rid()], 'not_authorized', '42501');
        await refused(actor, PROOF_BEGIN, [DEAL, 'bank_proof', 'proof.pdf', 'application/pdf', 2048, sha(), rid()], 'not_authorized', '42501');
      }
      await h.attempt({ userId: null }, CHECKED, [DEAL, json, rid()]).then((r) => expect(r.ok).toBe(false));
    });
  });
});

// ===========================================================================
// Staged proof rules
// ===========================================================================

describe('staged proof rules', () => {
  it('bank, UPI and cheque need a stored proof of the right kind, staged on this Deal by the caller', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      await onePerson();
      const bank = await fin.bankFields();
      await refused(ACC, CHECKED, [DEAL, await body(bank, null), rid()], 'evidence_required', '55000');
      await refused(ACC, CHECKED, [DEAL, await body(bank, await staged(ACC, DEAL, 'bank_proof', false)), rid()], 'evidence_required', '55000');
      await refused(ACC, CHECKED, [DEAL, await body(bank, await staged(ACC2)), rid()], 'invalid_input', '22023');
      await refused(ACC, CHECKED, [DEAL, await body(bank, await staged(ACC, DEAL2)), rid()], 'invalid_input', '22023');
      await refused(ACC, CHECKED, [DEAL, await body(bank, await staged(ACC, DEAL, 'cheque_image')), rid()], 'invalid_input', '22023');
      await refused(ACC, CHECKED, [DEAL, await body(await fin.chequeFields(), await staged()), rid()], 'invalid_input', '22023');
      await refused(ACC, CHECKED, [DEAL, await body(await fin.cashFields(), await staged(ACC, DEAL, 'cheque_image')), rid()], 'invalid_input', '22023');
      await refused(ACC, CHECKED, [DEAL, await body(bank, rid()), rid()], 'invalid_input', '22023');
      expect(await receiptsOn()).toEqual([]);
      // A linked proof cannot back a second receipt.
      const proof = await staged();
      await one<Checked>(ACC, CHECKED, [DEAL, await body(bank, proof), rid()]);
      await refused(ACC, CHECKED, [DEAL, await body(await fin.bankFields(), proof), rid()], 'invalid_input', '22023');
    });
  });

  it('begin checks the file, refuses the same file twice and more than 10 unlinked proofs per Deal; an unlinked proof can be removed, a linked one cannot', async () => {
    await asOwner(db, async () => {
      await onePerson();
      const hash = sha();
      const begin = (kind: string, mime: string, size: number, file: string, digest: string) =>
        [DEAL, kind, file, mime, size, digest, rid()];
      await refused(ACC, PROOF_BEGIN, begin('deposit_slip', 'application/pdf', 2048, 'slip.pdf', sha()), 'invalid_input', '22023');
      await refused(ACC, PROOF_BEGIN, begin('bank_proof', 'text/plain', 2048, 'proof.txt', sha()), 'invalid_input', '22023');
      await refused(ACC, PROOF_BEGIN, begin('bank_proof', 'application/pdf', 4194305, 'proof.pdf', sha()), 'invalid_input', '22023');
      await refused(ACC, PROOF_BEGIN, begin('bank_proof', 'application/pdf', 2048, 'proof.pdf', 'nothex'), 'invalid_input', '22023');
      await refused(ACC, PROOF_BEGIN, [DEAL, 'bank_proof', 'proof.pdf', 'application/pdf', 2048, sha(), null], 'invalid_input', '22023');
      const first = await one<{ id: string }>(ACC, PROOF_BEGIN, begin('bank_proof', 'application/pdf', 2048, 'proof.pdf', hash));
      await refused(ACC, PROOF_BEGIN, begin('bank_proof', 'application/pdf', 2048, 'proof.pdf', hash), 'duplicate_reference', '23505');
      // An exact retry of begin replays the same row.
      const request = rid();
      const args = [DEAL, 'bank_proof', 'again.pdf', 'application/pdf', 2048, sha(), request];
      const a = await one<{ id: string; outcome: string }>(ACC, PROOF_BEGIN, args);
      expect(await one<{ id: string; outcome: string }>(ACC, PROOF_BEGIN, args)).toMatchObject({ id: a.id, outcome: 'existing' });
      for (let i = 0; i < 8; i++) await staged(ACC, DEAL, 'bank_proof', false);
      await refused(ACC, PROOF_BEGIN, begin('bank_proof', 'application/pdf', 2048, 'proof.pdf', sha()), 'invalid_input', '22023');
      expect((await one<{ status: string }>(ACC, REMOVE, [first.id])).status).toBe('removed');
      const started = (await h.audits('finance.evidence_started')).filter((x) => x.target_id === first.id);
      expect(started[0]!.details).toMatchObject({ targetType: 'deal', targetId: DEAL, kind: 'bank_proof' });

      const proof = await staged();
      const res = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.bankFields(), proof), rid()]);
      expect(res.status).toBe('verified');
      await refused(ACC, REMOVE, [proof], 'wrong_state', '55000');
    });
  });
});

// ===========================================================================
// Failed upload: the receipt alone, then a retry of the same form
// ===========================================================================

// ===========================================================================
// Cash proof (owner decision of 4 December 2026, review 1 finding R1-02)
// ===========================================================================

/** The actions the Deal page offers `actor` on a receipt (null = allowed, else the blocked reason). */
const actionsOf = async (actor: Actor, receiptId: string, deal: string = DEAL) =>
  (await one<{ receipts: Array<{ receiptId: string; actions: Record<string, string | null> }> }>(
    actor, 'select public.accounts_deal_detail($1) as r', [deal])).receipts.find((r) => r.receiptId === receiptId)!.actions;

const cashRefs = async () => owner<{ receipt_id: string; reference: string; recorded_by: string }>(
  'select receipt_id, reference, recorded_by from public.customer_receipt_cash_references order by recorded_at, receipt_id');

describe('cash needs proof: a file or a reference', () => {
  it('no file and no reference: evidence_required (hint proof); a bad reference: invalid_input (hint reference); nothing recorded', async () => {
    await asOwner(db, async () => {
      await onePerson();
      const none = await h.attempt(ACC, CHECKED, [DEAL, await body(await fin.cashFields(), null), rid()]);
      expect(none).toMatchObject({ ok: false, code: '55000', error: 'evidence_required', hint: 'proof' });
      const blank = await h.attempt(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference: '   ' }), null), rid()]);
      expect(blank).toMatchObject({ ok: false, code: '55000', error: 'evidence_required', hint: 'proof' });
      for (const reference of ['CB-12', 'x'.repeat(41), 'Cash book 12', 'CB12\n0457', 'CB12_0457']) {
        const bad = await h.attempt(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference }), null), rid()]);
        expect(bad, reference).toMatchObject({ ok: false, code: '22023', error: 'invalid_input', hint: 'reference' });
      }
      // A proof that is staged but not stored is not proof.
      await refused(ACC, CHECKED, [DEAL, await body(await fin.cashFields(), await staged(ACC, DEAL, 'bank_proof', false)), rid()],
        'evidence_required', '55000');
      expect(await receiptsOn()).toEqual([]);
      expect(await cashRefs()).toEqual([]);
    });
  });

  it('a reference alone: kept with the receipt (trimmed), one audit row without amount or reference text; a retry changes nothing', async () => {
    await asOwner(db, async () => {
      await onePerson();
      const request = rid();
      const json = await body(await fin.cashFields({ reference: `  ${CASH_REF}  ` }), null);
      const res = await one<Checked>(ACC, CHECKED, [DEAL, json, request]);
      expect(res).toMatchObject({ outcome: 'created', status: 'verified' });
      expect(await cashRefs()).toEqual([{ receipt_id: res.id, reference: CASH_REF, recorded_by: U.accountsJodhpur }]);
      const [row] = await owner<{ reference: string | null }>('select reference from public.customer_receipts where id = $1', [res.id]);
      expect(row!.reference, 'the receipt itself keeps no reference for cash').toBeNull();
      const saved = await auditsOf('finance.receipt_cash_proof_saved', res.id);
      expect(saved).toHaveLength(1);
      expect(saved[0]!.details).toEqual({ receiptNo: res.receiptNo, proofFile: false, reference: true });
      expect(JSON.stringify(saved[0]!.details)).not.toMatch(/amount|paise/i);
      expect(JSON.stringify(saved[0]!.details)).not.toContain(CASH_REF);
      expect(await one<Checked>(ACC, CHECKED, [DEAL, json, request])).toMatchObject({ outcome: 'existing', id: res.id });
      expect(await cashRefs()).toHaveLength(1);
      expect(await auditsOf('finance.receipt_cash_proof_saved', res.id)).toHaveLength(1);
      // Written once: never changed or deleted.
      await expect(h.attempt(ACC, 'select count(*) as r from public.customer_receipt_cash_references')).resolves
        .toMatchObject({ ok: false, code: '42501' });
      await expectDbError(db, () => owner(`update public.customer_receipt_cash_references set reference = 'Another ref'`), { code: '42501' });
      await expectDbError(db, () => owner('delete from public.customer_receipt_cash_references'), { code: '42501' });
    });
  });

  it('a proof file alone (bank_proof, staged by the caller) is linked to the cash receipt; a file and a reference together are kept both', async () => {
    await asOwner(db, async () => {
      await onePerson();
      const proof = await staged();
      const res = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.cashFields(), proof), rid()]);
      expect(res).toMatchObject({ outcome: 'created', status: 'verified' });
      expect(await evidence(proof)).toEqual({ receipt_id: res.id, staged_deal_id: DEAL, status: 'stored' });
      expect(await cashRefs()).toEqual([]);
      expect((await auditsOf('finance.receipt_cash_proof_saved', res.id))[0]!.details)
        .toEqual({ receiptNo: res.receiptNo, proofFile: true, reference: false });
      expect(await fin.entries(res.id)).toEqual([
        { kind: 'receipt_cash', lines: [['cash_in_hand', 1000000, 0], ['customer_advances', 0, 1000000]] },
      ]);

      const both = await staged();
      const res2 = await one<Checked>(ACC, CHECKED,
        [DEAL, await body(await fin.cashFields({ reference: CASH_REF, amountPaise: '200000' }), both), rid()]);
      expect(await evidence(both)).toMatchObject({ receipt_id: res2.id });
      expect(await cashRefs()).toEqual([{ receipt_id: res2.id, reference: CASH_REF, recorded_by: U.accountsJodhpur }]);
      // Someone else's file, a file of another Deal or a cheque image is refused for cash too.
      await h.addAcc2();
      await refused(ACC, CHECKED, [DEAL, await body(await fin.cashFields(), await staged(ACC2)), rid()], 'invalid_input', '22023');
      await refused(ACC, CHECKED, [DEAL, await body(await fin.cashFields(), await staged(ACC, DEAL2)), rid()], 'invalid_input', '22023');
      await fin.checkConstraints();
    });
  });

  it('from a cash payment Sales reported: the reference is kept and never compared with the claim', async () => {
    await asOwner(db, async () => {
      await cl.bookedDeal();
      await h.addAcc2();
      await onePerson();
      const claimFields = cl.cashClaim();
      const claim = await cl.report(OWNER, claimFields);
      const without = await h.attempt(ACC, FROM_CLAIM, [claim.id, JSON.stringify(await cl.receiptFieldsFor(claimFields)), rid()]);
      expect(without).toMatchObject({ ok: false, code: '55000', error: 'evidence_required', hint: 'proof' });
      const res = await one<Checked>(ACC, FROM_CLAIM,
        [claim.id, JSON.stringify(await cl.receiptFieldsFor(claimFields, { reference: CASH_REF })), rid()]);
      expect(res).toMatchObject({ outcome: 'created', status: 'verified', claimId: claim.id });
      expect(await cl.claimRow(claim.id)).toMatchObject({ status: 'linked', linked_receipt_id: res.receiptId });
      expect(await cashRefs()).toEqual([{ receipt_id: res.receiptId, reference: CASH_REF, recorded_by: U.accountsJodhpur }]);
    });
  });

  it('the older check refuses a cash receipt without proof while the switch is On; with a cash reference or a linked file it passes', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      // Recorded through receipt_record before the switch went On (the only way now: a legacy receipt, no proof).
      const bare = await fin.record(ACC, DEAL, await fin.cashFields());
      const filed = await fin.record(ACC, DEAL, await fin.cashFields({ amountPaise: '200000' }));
      const pending = await fin.record(ACC, DEAL, await fin.cashFields({ amountPaise: '300000' }));
      await onePerson();
      expect(bare.status).toBe('recorded');
      // No "Verify" on unproven cash (blocked reason evidence_required); Reject stays offered.
      const before = await actionsOf(ACC2, bare.id);
      expect(before).toMatchObject({ verify: 'evidence_required', reject: null });
      expect((await actionsOf(ACC, bare.id)).verify).toBe('evidence_required');
      const refusedVerify = await h.attempt(ACC2, VERIFY, [bare.id, rid()]);
      expect(refusedVerify).toMatchObject({ ok: false, code: '55000', error: 'evidence_required', hint: 'proof' });
      expect((await receiptsOn()).find((r) => r.id === bare.id)!.status).toBe('recorded');
      expect(await fin.entries(bare.id)).toEqual([]);
      // No API attaches proof to a cash receipt recorded this way (finance_evidence_begin refuses
      // bank_proof on cash), so the proof is put in place with owner SQL (SYNTHETIC FIXTURE STEP).
      await owner(`insert into public.customer_receipt_cash_references (receipt_id, legal_entity_id, reference, recorded_by)
                   select r.id, r.legal_entity_id, $2, $3 from public.customer_receipts r where r.id = $1`,
        [bare.id, CASH_REF, U.accountsJodhpur]);
      expect(await actionsOf(ACC2, bare.id)).toEqual({ ...before, verify: null });
      expect(await fin.verify(ACC2, bare.id)).toMatchObject({ status: 'verified' });

      await h.refused(ACC2, VERIFY, [filed.id, rid()], 'evidence_required', '55000');
      const file = await staged();
      await owner(`update public.finance_evidence set receipt_id = $2, updated_at = now() where id = $1`, [file, filed.id]);
      expect((await actionsOf(ACC2, filed.id)).verify).toBeNull();
      expect(await fin.verify(ACC2, filed.id)).toMatchObject({ status: 'verified' });
      // A staged file that never finished uploading is not proof.
      const unfinished = await staged(ACC, DEAL, 'bank_proof', false);
      await owner(`update public.finance_evidence set receipt_id = $2, updated_at = now() where id = $1`, [unfinished, pending.id]);
      await h.refused(ACC2, VERIFY, [pending.id, rid()], 'evidence_required', '55000');
      expect((await actionsOf(ACC2, pending.id)).verify).toBe('evidence_required');
      // Cash recorded and checked by the one-person command with a reference: verified, nothing left to offer.
      const one1 = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference: CASH_REF, amountPaise: '150000' }), null), rid()]);
      expect((await actionsOf(ACC2, one1.id)).verify).toBe('wrong_state');
      // Bank receipts keep their own rule.
      const bank = await fin.record(ACC, DEAL, await fin.bankFields());
      await fin.proof(ACC, 'receipt', bank.id, 'bank_proof');
      expect(await fin.verify(ACC2, bank.id)).toMatchObject({ status: 'verified' });
    });
  });

  it('while the switch is On, receipt_record and receipt_record_from_claim refuse cash (a correction too); bank is unchanged', async () => {
    await asOwner(db, async () => {
      await cl.bookedDeal();
      await h.addAcc2();
      await onePerson();
      const plain = await h.attempt(ACC, fin.RECORD, [DEAL, JSON.stringify(await fin.cashFields()), rid()]);
      expect(plain).toMatchObject({ ok: false, code: '55000', error: 'evidence_required', hint: 'proof' });
      const claimFields = cl.cashClaim();
      const claim = await cl.report(OWNER, claimFields);
      const fromClaim = await h.attempt(ACC, 'select public.receipt_record_from_claim($1, $2::jsonb, $3) as r',
        [claim.id, JSON.stringify(await cl.receiptFieldsFor(claimFields)), rid()]);
      expect(fromClaim).toMatchObject({ ok: false, code: '55000', error: 'evidence_required', hint: 'proof' });
      expect(await cl.claimRow(claim.id)).toMatchObject({ status: 'reported' });
      expect(await receiptsOn()).toEqual([]);
      // A correction of a cash receipt through the plain step is refused too.
      const proven = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference: CASH_REF }), null), rid()]);
      await fin.reverse(ACC, proven.id, 'data_error');
      const plainCorrection = await h.attempt(ACC, fin.RECORD,
        [DEAL, JSON.stringify(await fin.cashFields({ correctsReceiptId: proven.id })), rid()]);
      expect(plainCorrection).toMatchObject({ ok: false, code: '55000', error: 'evidence_required', hint: 'proof' });
      const [orig] = await owner<{ by: string | null }>('select corrected_by_receipt_id::text as by from public.customer_receipts where id = $1', [proven.id]);
      expect(orig!.by, 'the refused correction left the original untouched').toBeNull();
      // Bank through the plain step is unchanged.
      expect((await fin.record(ACC, DEAL, await fin.bankFields())).status).toBe('recorded');
    });
  });

  it('a cash correction is recorded and checked with proof in one step; without proof it is refused; the chain ends verified', async () => {
    await asOwner(db, async () => {
      await onePerson();
      const first = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference: CASH_REF }), null), rid()]);
      expect(first.status).toBe('verified');
      await fin.reverse(ACC, first.id, 'data_error');
      // Without proof: refused, nothing recorded.
      const none = await h.attempt(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ correctsReceiptId: first.id }), null), rid()]);
      expect(none).toMatchObject({ ok: false, code: '55000', error: 'evidence_required', hint: 'proof' });
      // With a reference: the correction is recorded and checked by the same person.
      const fixed = await one<Checked>(ACC, CHECKED,
        [DEAL, await body(await fin.cashFields({ correctsReceiptId: first.id, reference: 'CB12/0458' }), null), rid()]);
      expect(fixed).toMatchObject({ outcome: 'created', status: 'verified' });
      const [links] = await owner<{ by: string; corrects: string }>(
        `select o.corrected_by_receipt_id::text as by, c.corrects_receipt_id::text as corrects
         from public.customer_receipts o join public.customer_receipts c on c.id = o.corrected_by_receipt_id where o.id = $1`, [first.id]);
      expect(links).toEqual({ by: fixed.id, corrects: first.id });
      expect(await cashRefs()).toContainEqual({ receipt_id: fixed.id, reference: 'CB12/0458', recorded_by: U.accountsJodhpur });
      // A second correction of the same receipt is refused (already corrected).
      await refused(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ correctsReceiptId: first.id, reference: 'CB12/0459' }), null), rid()],
        'wrong_state', '55000');
      // The correction itself is reversed as a data error and corrected again, this time with a proof file.
      await fin.reverse(ACC, fixed.id, 'data_error');
      const file = await staged();
      const again = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ correctsReceiptId: fixed.id }), file), rid()]);
      expect(again.status).toBe('verified');
      expect(await evidence(file)).toMatchObject({ receipt_id: again.id });
    });
  });

  it('a legacy cash receipt without proof: no Verify, Reject offered; after a data-error reject it is corrected with proof in one step', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      // Recorded before the switch went On, with no proof.
      const legacy = await fin.record(ACC, DEAL, await fin.cashFields());
      const other = await fin.record(ACC, DEAL, await fin.cashFields({ amountPaise: '200000' }));
      await onePerson();
      expect(await actionsOf(ACC, legacy.id)).toMatchObject({ verify: 'evidence_required', reject: null });
      await h.refused(ACC, VERIFY, [legacy.id, rid()], 'evidence_required', '55000');
      // Reject (as a data error) by the same person, allowed while the switch is On.
      await fin.reject(ACC, legacy.id, 'data_error');
      expect((await receiptsOn()).find((r) => r.id === legacy.id)!.status).toBe('rejected');
      expect((await actionsOf(ACC, legacy.id)).correct).toBeNull();
      // The plain correction is refused; the one-step correction with a reference is recorded and checked.
      await h.refused(ACC, fin.RECORD, [DEAL, JSON.stringify(await fin.cashFields({ correctsReceiptId: legacy.id })), rid()],
        'evidence_required', '55000');
      const fixed = await one<Checked>(ACC, CHECKED,
        [DEAL, await body(await fin.cashFields({ correctsReceiptId: legacy.id, reference: CASH_REF }), null), rid()]);
      expect(fixed).toMatchObject({ outcome: 'created', status: 'verified' });
      expect(await fin.entries(fixed.id)).toEqual([
        { kind: 'receipt_cash', lines: [['cash_in_hand', 1000000, 0], ['customer_advances', 0, 1000000]] },
      ]);
      // Or: rejected as not received, then recorded again with proof as a new receipt.
      await fin.reject(ACC2, other.id, 'not_received');
      const fresh = await one<Checked>(ACC, CHECKED,
        [DEAL, await body(await fin.cashFields({ amountPaise: '200000', reference: 'CB12/0460' }), null), rid()]);
      expect(fresh.status).toBe('verified');
      await fin.checkConstraints();
    });
  });

  it('a cash reference needs at least one letter or digit', async () => {
    await asOwner(db, async () => {
      await onePerson();
      for (const reference of ['------', '//////', '-/-/-/-/']) {
        const bad = await h.attempt(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference }), null), rid()]);
        expect(bad, reference).toMatchObject({ ok: false, code: '22023', error: 'invalid_input', hint: 'reference' });
      }
      expect((await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference: '000000' }), null), rid()])).status)
        .toBe('verified');
      await expectDbError(db, () => owner(
        `insert into public.customer_receipt_cash_references (receipt_id, legal_entity_id, reference, recorded_by)
         select r.id, r.legal_entity_id, '------', $1 from public.customer_receipts r limit 1`, [U.accountsJodhpur]), { code: '23514' });
    });
  });

  it('switch Off: the old cash path is unchanged (receipt_record takes no proof and still refuses a reference)', async () => {
    await asOwner(db, async () => {
      await onePerson(false);
      const rec = await fin.record(ACC, DEAL, await fin.cashFields());
      expect(rec.status).toBe('recorded');
      // The second person is offered and checks a cash receipt without proof, as before.
      await h.addAcc2();
      expect((await actionsOf(ACC2, rec.id)).verify).toBeNull();
      expect((await actionsOf(ACC, rec.id)).verify).toBe('own_record');
      expect(await fin.verify(ACC2, rec.id)).toMatchObject({ status: 'verified' });
      // A plain correction without proof, checked by the second person, as before.
      await fin.reverse(ACC, rec.id, 'data_error');
      const fixed = await fin.record(ACC, DEAL, await fin.cashFields({ correctsReceiptId: rec.id }));
      expect(fixed.status).toBe('recorded');
      expect(await fin.verify(ACC2, fixed.id)).toMatchObject({ status: 'verified' });
      await refused(ACC, fin.RECORD, [DEAL, JSON.stringify(await fin.cashFields({ reference: CASH_REF })), rid()], 'invalid_input', '22023');
      await refused(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference: CASH_REF }), null), rid()], 'feature_off', '55000');
      expect(await cashRefs()).toEqual([]);
    });
  });
});

describe('proof column flag: hasPaymentReference (item 9)', () => {
  const DETAIL = 'select public.accounts_deal_detail($1) as r';
  const CHECKED_READ = 'select public.deal_checked_receipts($1) as r';
  type DetailReceipt = { receiptId: string; mode: string; hasPaymentReference: boolean; evidence: unknown[] };

  it('true only for a cash receipt checked with a reference; the reference text is in no read', async () => {
    await asOwner(db, async () => {
      // A legacy cash receipt, recorded before the switch went On.
      const legacy = await fin.record(ACC, DEAL, await fin.cashFields({ amountPaise: '200000' }));
      await onePerson();
      const withRef = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ reference: CASH_REF }), null), rid()]);
      const withFile = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.cashFields({ amountPaise: '300000' }), await staged()), rid()]);
      const bank = await one<Checked>(ACC, CHECKED, [DEAL, await body(await fin.bankFields(), await staged()), rid()]);

      const detail = await one<{ receipts: DetailReceipt[] }>(ACC, DETAIL, [DEAL]);
      const flag = (id: string) => detail.receipts.find((r) => r.receiptId === id)!.hasPaymentReference;
      expect(flag(withRef.id)).toBe(true);
      expect(flag(withFile.id)).toBe(false);
      expect(flag(legacy.id)).toBe(false);
      expect(flag(bank.id)).toBe(false);
      for (const r of detail.receipts) expect(typeof r.hasPaymentReference, r.receiptId).toBe('boolean');
      // The cash receipt with a reference still lists no file (the flag is separate).
      expect(detail.receipts.find((r) => r.receiptId === withRef.id)!.evidence).toEqual([]);
      expect(JSON.stringify(detail), 'the Accounts read never returns the reference text').not.toContain(CASH_REF);

      // The Sales owner: the checked-receipts read shows the receipt, nothing new.
      const sales = await one<Array<Record<string, unknown>>>(OWNER, CHECKED_READ, [DEAL]);
      expect(sales.map((r) => r.id)).toContain(withRef.id);
      for (const r of sales) expect(Object.keys(r).sort()).toEqual(['amountPaise', 'id', 'mode', 'receiptNo', 'receivedOn', 'status']);
      expect(JSON.stringify(sales)).not.toContain(CASH_REF);
      expect(await one(OWNER, DETAIL, [DEAL]), 'Sales has no Accounts read').toBeNull();

      // Purchase, Flight and Visa: no Accounts read and no checked-receipts read.
      await h.addRole(U.salesAhmedabad, 'flight');
      for (const [name, actor] of [['purchase', PURCHASE], ['flight', FLIGHT_2], ['visa', ACC2]] as const) {
        for (const sql of [DETAIL, CHECKED_READ]) {
          const res = await h.attempt(actor, sql, [DEAL]);
          if (res.ok) expect(res.value, `${name} ${sql}`).toBeNull();
          const text = JSON.stringify(res);
          expect(text, `${name} ${sql}`).not.toContain(CASH_REF);
          expect(text, `${name} ${sql}`).not.toContain('hasPaymentReference');
        }
      }
    });
  });

  it('only the Accounts receipt helper, the Verify decision and the save step read the cash references', async () => {
    const rows = await db.query<{ fn: string }>(
      `select n.nspname || '.' || p.proname as fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where p.prosrc like '%customer_receipt_cash_references%' order by 1`);
    expect(rows.map((r) => r.fn)).toEqual([
      'authz.dc_receipt_cash_reference_save', 'authz.finance_receipt_actions', 'authz.finance_receipt_json',
    ]);
  });
});

describe('a failed upload keeps a visible "Verify" and a matching count', () => {
  it('recorded alone with the inner request id; the count shows it; a retry of the same form checks that receipt, never a second one', async () => {
    await asOwner(db, async () => {
      await h.noticesOn();
      await h.addAcc2();
      await onePerson();
      const request = rid();
      const [derived] = await owner<{ r: string }>('select authz.dc_request($1, $2)::text as r', ['record', request]);
      expect(dcInnerRequestId('record', request), 'app and database derive the same inner request id').toBe(derived!.r);
      expect(dcInnerRequestId('claim', request)).toBe((await owner<{ r: string }>('select authz.dc_request($1, $2)::text as r', ['claim', request]))[0]!.r);

      const fields = await fin.withDestination(DEAL, await fin.bankFields());
      const alone = await one<{ id: string; status: string }>(ACC, fin.RECORD, [DEAL, JSON.stringify(fields), dcInnerRequestId('record', request)]);
      expect(alone.status).toBe('recorded');
      expect(await receiptsToVerify(), 'the recorder sees the receipt to check').toBe(1);
      expect(await h.recipientsOf('receipt_to_verify'), 'others are told; never the recorder').toEqual([U.visaJodhpur]);
      // Without a proof the same person still cannot verify it.
      await refused(ACC, VERIFY, [alone.id, rid()], 'evidence_required', '55000');

      const res = await one<Checked>(ACC, CHECKED, [DEAL, JSON.stringify({ ...fields, proofEvidenceId: await staged() }), request]);
      expect(res).toMatchObject({ outcome: 'created', id: alone.id, status: 'verified' });
      expect(await receiptsOn()).toHaveLength(1);
      expect(await receiptsToVerify()).toBe(0);
      expect((await h.notices('receipt_to_verify')).every((n) => n.resolved_reason === 'acted')).toBe(true);
    });
  });

  it('or the recorder uploads the proof and presses Verify', async () => {
    await asOwner(db, async () => {
      await onePerson();
      const rec = await fin.record(ACC, DEAL, await fin.bankFields());
      expect(await receiptsToVerify()).toBe(1);
      await fin.proof(ACC, 'receipt', rec.id, 'bank_proof');
      expect(await fin.verify(ACC, rec.id)).toMatchObject({ status: 'verified' });
      expect(await receiptsToVerify()).toBe(0);
      const [verified] = await auditsOf('finance.receipt_verified', rec.id);
      expect(verified!.details).toMatchObject({ onePerson: true });
    });
  });
});

// ===========================================================================
// Switch Off: behaviour as before
// ===========================================================================

describe('switch Off restores every old refusal', () => {
  it('the new commands answer feature_off; own record, own verification and the account payee tick are refused again; the count excludes own receipts', async () => {
    await asOwner(db, async () => {
      await h.addAcc2();
      await onePerson();
      const proof = await staged();
      await onePerson(false);
      await refused(ACC, CHECKED, [DEAL, await body(await fin.bankFields(), proof), rid()], 'feature_off', '55000');
      await refused(ACC, PROOF_BEGIN, [DEAL, 'bank_proof', 'proof.pdf', 'application/pdf', 2048, sha(), rid()], 'feature_off', '55000');
      await cl.bookedDeal();
      const claimFields = await cl.bankClaim();
      const claim = await cl.report(OWNER, claimFields);
      await refused(ACC, FROM_CLAIM, [claim.id, JSON.stringify({ ...(await cl.receiptFieldsFor(claimFields)), proofEvidenceId: proof }), rid()],
        'feature_off', '55000');
      expect(await receiptsOn()).toEqual([]);
      // The staged proof left behind can be removed.
      expect((await one<{ status: string }>(ACC, REMOVE, [proof])).status).toBe('removed');

      const rec = await fin.record(ACC, DEAL, await fin.bankFields());
      await fin.proof(ACC, 'receipt', rec.id, 'bank_proof');
      expect(await receiptsToVerify(ACC)).toBe(0);
      expect(await receiptsToVerify(ACC2)).toBe(1);
      await refused(ACC, VERIFY, [rec.id, rid()], 'not_self_approval', '42501');
      await refused(ACC, fin.RECORD, [DEAL, JSON.stringify(await fin.chequeFields({ accountPayee: null })), rid()], 'invalid_input', '22023');
      await refused(ACC, fin.RECORD, [DEAL, JSON.stringify(await fin.chequeFields({ accountPayee: false })), rid()], 'invalid_input', '22023');
      expect(await fin.verify(ACC2, rec.id)).toMatchObject({ status: 'verified' });
      const [verified] = await auditsOf('finance.receipt_verified', rec.id);
      expect(verified!.details).not.toHaveProperty('onePerson');
      // A cheque recorded while Off stores the tick as true, as before.
      const cheque = await fin.record(ACC, DEAL, await fin.chequeFields());
      expect((await receiptsOn()).find((r) => r.id === cheque.id)!.account_payee).toBe(true);
    });
  });
});

// ===========================================================================
// Grants and migration files
// ===========================================================================

const DC4 = [
  '20261214000400_dc_receipt_one_person.sql',
  '20261214000410_dc_receipt_record_checked.sql',
  '20261214000420_dc_package_approval_gate.sql',
  '20261214000430_dc_accounts_queue_hotels.sql',
  '20261214000440_dc_cheque_account_payee.sql',
];
const sqlOf = (path: string) =>
  readFileSync(path, 'utf8').split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n').trim();

describe('grants and migration files', () => {
  it('the three new commands run for authenticated only; the helpers for no API role', async () => {
    await asOwner(db, async () => {
      const can = async (fn: string, role: string) =>
        (await owner<{ v: boolean }>('select has_function_privilege($1, $2, \'execute\') as v', [role, fn]))[0]!.v;
      for (const fn of [
        'public.dc_receipt_proof_begin(uuid, text, text, text, integer, text, uuid)',
        'public.dc_receipt_record_checked(uuid, jsonb, uuid)',
        'public.dc_receipt_record_checked_from_claim(uuid, jsonb, uuid)',
      ]) {
        expect(await can(fn, 'authenticated'), fn).toBe(true);
        expect(await can(fn, 'anon'), fn).toBe(false);
      }
      for (const fn of [
        'authz.dc_request(text, uuid)', 'authz.dc_receipt_proof_take(uuid, jsonb)', 'authz.dc_receipt_proof_link(uuid, uuid)',
        'authz.dc_receipt_cash_reference(jsonb)', 'authz.dc_receipt_cash_reference_save(uuid, text, uuid)', 'authz.dc_cash_reference_guard()',
        'authz.dc_receipt_cash_proof_gate()', 'authz.finance_receipt_json(uuid)',
        'authz.dc_package_hotel_tasks(uuid)', 'authz.dc_deal_hotel_count(uuid)',
      ]) {
        for (const role of ['anon', 'authenticated', 'service_role']) expect(await can(fn, role), `${fn} ${role}`).toBe(false);
      }
    });
  });

  it.each(DC4)('%s exists once, after DC0, as one transaction with a lock timeout, dropping nothing', (file) => {
    const all = migrationFiles();
    const names = all.map((f) => basename(f));
    expect(names.filter((n) => n === file)).toEqual([file]);
    expect(names.indexOf(file)).toBeGreaterThan(names.indexOf('20261214000110_dc_notice_kinds.sql'));
    const sql = sqlOf(all[names.indexOf(file)]!);
    expect(sql.startsWith("begin;\nset local lock_timeout = '15s';")).toBe(true);
    expect(sql.endsWith('commit;')).toBe(true);
    expect(sql.match(/^(begin|commit);$/gm)).toEqual(['begin;', 'commit;']);
    expect(sql).not.toMatch(/\bdrop\s+(table|column|function|index|schema|policy)\b/i);
  });
});
