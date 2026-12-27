import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb, expectDbError, resetActor } from '../helpers/db';
import {
  ACC,
  ANON,
  DEAL,
  HOTEL_ITEM,
  MANAGER,
  MANAGER_AMD,
  PURCHASE,
  SQL,
  VISA,
  VISA_ITEM,
  accHelpers,
  dayFrom,
  rid,
  sha,
  today,
} from './acc-support';

/**
 * Declutter DC3 (DB-P), migrations 20261214000300 (schema), 0310 (commands)
 * and 0320 (reads): payments made to suppliers, recorded by the task holder.
 *
 *   - With the switch payments_tracking Off nothing can be recorded
 *     (feature_off, after the holder check) and the card reads switchOn false.
 *   - Owner answer 9: proof is required, a stored proof file or a reference of
 *     4 to 120 characters; enforced by the command (proof_required) and by the
 *     check constraint supplier_payments_made_proof_required.
 *   - No go-ahead, bank, funding or route check; amount, date, mode, payee and
 *     supplier refusals; a removed Deal takes no new payment (task_closed).
 *   - Cancel ("void") by the holder or the branch Manager, with a reason, once;
 *     the row stays and leaves the totals. Facts are immutable; no delete.
 *   - Audit rows in the same transaction, never with an amount.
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

const h = accHelpers(() => db);
const { one, owner, refused, refusedHint } = h;

const RECORD = 'select public.supplier_payment_made_record($1, $2::jsonb, $3) as r';
const VOID = 'select public.supplier_payment_made_void($1, $2, $3, $4) as r';
const FOR_TASK = 'select public.supplier_payments_made_for_task($1) as r';
const PROOF_BEGIN = 'select public.supplier_payment_made_proof_begin($1, $2, $3, $4, $5, $6) as r';
const PROOF_FINISH = 'select public.supplier_payment_made_proof_finish($1, $2) as r';
const VOID_REASON = 'Recorded on the wrong task by mistake';

type Saved = { outcome: string; id: string; rowVersion: number };
type Card = {
  agreedPaise: string | null; paidPaise: string; remainingPaise: string | null; canRecord: boolean; switchOn: boolean; taskClosed: boolean;
  payments: Array<Record<string, unknown> & { id: string; amountPaise: string; voided: boolean; canVoid: boolean; rowVersion: number }>;
};
// Issues batch 3 (20261218000400) adds paymentRequestId and requestRefNo (null for a payment recorded directly).
const ROW_KEYS = ['amountPaise', 'canVoid', 'flightBatchId', 'id', 'paidOn', 'payee', 'paymentMode', 'paymentRequestId', 'proofEvidenceId', 'recordedAt',
  'recordedBy', 'reference', 'requestRefNo', 'rowVersion', 'supplierId', 'taskId', 'voidReason', 'voided'];

async function switchOn(on = true): Promise<void> {
  await resetActor(db);
  await owner('update public.workflow_settings set payments_tracking = $1 where id', [on]);
}

/** A Purchase supplier WITHOUT bank details (no bank check applies to payments made). */
async function plainSupplier(): Promise<string> {
  const { supplierId } = await one<{ supplierId: string }>(PURCHASE, SQL.supplierCreate, [await h.entityId(), JSON.stringify({
    name: `Synthetic Lodge ${rid().slice(0, 8)}`, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null, contactPhone: null,
    contactEmail: 'lodge@example.test', paymentTerms: null })]);
  return supplierId;
}

/** Hotel task on DEAL, approved, taken by PURCHASE with a final rate of ₹1,00,000 (no go-ahead, no confirmation). */
async function heldHotel(): Promise<{ task: string; supplierId: string }> {
  const b = await h.book([HOTEL_ITEM]);
  await h.approve(b.versionId);
  const task = h.taskOf(b, 'hotel');
  const supplierId = await plainSupplier();
  await h.purchaseCost(task, supplierId, '10000000');
  return { task, supplierId };
}

const fields = (over: Record<string, unknown> = {}) => JSON.stringify({ payeeName: 'Synthetic Lodge Owner', amountPaise: '2500000',
  paidOn: today(), paymentMode: 'bank_transfer', reference: 'SYN-UTR-0001', ...over });

async function proofFile(actor: typeof PURCHASE, task: string): Promise<string> {
  const ev = await one<{ evidenceId: string; objectPath: string }>(actor, PROOF_BEGIN, [task, 'proof.pdf', 'application/pdf', 2048, sha(), rid()]);
  expect(ev.objectPath).toMatch(new RegExp(`/${task}/payment-made/${ev.evidenceId}$`));
  await owner(`insert into storage.objects (bucket_id, name, metadata) values ('supplier-money', $1, jsonb_build_object('size', 2048::bigint))`,
    [ev.objectPath]);
  expect((await one<{ status: string }>(actor, PROOF_FINISH, [ev.evidenceId, true])).status).toBe('stored');
  return ev.evidenceId;
}

describe('switch Off: nothing behaves differently', () => {
  it('the holder is refused feature_off (after the holder check); others not_task_holder; the card says switchOn false', async () => {
    await asOwner(db, async () => {
      const { task } = await heldHotel();
      await refused(PURCHASE, RECORD, [task, fields(), rid()], 'feature_off', '55000');
      await refused(PURCHASE, PROOF_BEGIN, [task, 'proof.pdf', 'application/pdf', 2048, sha(), rid()], 'feature_off', '55000');
      await refused(MANAGER, RECORD, [task, fields(), rid()], 'not_task_holder', '42501');
      await refused(ACC, RECORD, [task, fields(), rid()], 'not_task_holder', '42501');
      const card = await one<Card>(PURCHASE, FOR_TASK, [task]);
      expect(card).toMatchObject({ switchOn: false, canRecord: false, paidPaise: '0', payments: [] });
      expect((await owner<{ n: number }>('select count(*)::int as n from public.supplier_payments_made'))[0]!.n).toBe(0);
    });
  });
});

describe('record', () => {
  it('the holder records with a reference only: no bank, go-ahead or funding needed; totals, replay and the audit row without amounts', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await heldHotel();
      await switchOn();
      const request = rid();
      const body = fields({ payeeName: undefined, supplierId });
      const saved = await one<Saved>(PURCHASE, RECORD, [task, body, request]);
      expect(saved).toMatchObject({ outcome: 'created', rowVersion: 1 });
      expect(await one<Saved>(PURCHASE, RECORD, [task, body, request])).toEqual({ ...saved, outcome: 'existing' });

      const card = await one<Card>(PURCHASE, FOR_TASK, [task]);
      expect(card).toMatchObject({ agreedPaise: '10000000', paidPaise: '2500000', remainingPaise: '7500000', canRecord: true, switchOn: true,
        taskClosed: false });
      expect(card.payments).toHaveLength(1);
      expect(Object.keys(card.payments[0]!).sort()).toEqual(ROW_KEYS);
      expect(card.payments[0]).toMatchObject({ id: saved.id, amountPaise: '2500000', paymentMode: 'bank_transfer', paidOn: today(), supplierId,
        reference: 'SYN-UTR-0001', proofEvidenceId: null, voided: false, canVoid: true, taskId: task });
      expect(card.payments[0]!.payee).toMatch(/^Synthetic Lodge /);

      const audits = await h.audits('supplier.payment_made_recorded');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ target_type: 'fulfilment_task', target_id: task });
      expect(Object.keys(audits[0]!.details).sort()).toEqual(['dealId', 'department', 'flightBatchId', 'payee', 'paymentMadeId', 'paymentMode',
        'proofFile', 'supplierId']);
      expect(JSON.stringify(audits[0]!.details)).not.toMatch(/amount|paise/i);
    });
  });

  it('a request whose stored answer is missing is refused duplicate_request, never a raw unique-key error (R1-13)', async () => {
    await asOwner(db, async () => {
      const { task } = await heldHotel();
      await switchOn();
      const request = rid();
      const body = fields();
      await one<Saved>(PURCHASE, RECORD, [task, body, request]);
      // SYNTHETIC FIXTURE STEP: the stored answer is removed (append-only guard off in this rolled-back
      // transaction), as if a second send at the same moment had passed the replay check before the
      // first committed. The insert then meets the request key.
      await owner('alter table public.finance_command_results disable trigger user');
      await owner('delete from public.finance_command_results where request_id = $1', [request]);
      await owner('alter table public.finance_command_results enable trigger user');
      await refused(PURCHASE, RECORD, [task, body, request], 'duplicate_request', 'PT409');
      expect((await owner<{ n: number }>('select count(*)::int as n from public.supplier_payments_made'))[0]!.n).toBe(1);
    });
  });

  it('more than the agreed cost is allowed (remaining goes negative); a payment does not lock the final rate', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await heldHotel();
      await switchOn();
      await one(PURCHASE, RECORD, [task, fields({ amountPaise: '6000000' }), rid()]);
      await one(PURCHASE, RECORD, [task, fields({ amountPaise: 5000000, paidOn: dayFrom(-3), paymentMode: 'cash', reference: 'Cash receipt 12' }), rid()]);
      const card = await one<Card>(PURCHASE, FOR_TASK, [task]);
      expect(card).toMatchObject({ paidPaise: '11000000', remainingPaise: '-1000000' });
      expect(card.payments.map((p) => p.amountPaise)).toEqual(['6000000', '5000000']);
      // A new final rate is still accepted after payments made (purchase_has_live_payment ignores them).
      const { quoteId } = await one<{ quoteId: string }>(PURCHASE, SQL.quoteAdd, [task, rid(), JSON.stringify({ supplierId,
        hotelName: 'Synthetic Hotel (fixture)', roomType: null, mealPlan: null, quotedCostPaise: '12000000', holdUntil: null, cancellationTerms: null })]);
      await one(PURCHASE, SQL.costPropose, [task, quoteId, 1, '12000000', null, null, rid()]);
      expect((await one<Card>(PURCHASE, FOR_TASK, [task])).remainingPaise).toBe('1000000');
    });
  });

  it('proof is required: a stored proof file, or a reference of 4 to 120 characters', async () => {
    await asOwner(db, async () => {
      const { task } = await heldHotel();
      await switchOn();
      await refusedHint(PURCHASE, RECORD, [task, fields({ reference: undefined }), rid()], 'proof_required', /^proof$/, '22023');
      await refusedHint(PURCHASE, RECORD, [task, fields({ reference: 'abc' }), rid()], 'proof_required', /^proof$/, '22023');
      await refusedHint(PURCHASE, RECORD, [task, fields({ reference: '   ' }), rid()], 'proof_required', /^proof$/, '22023');
      expect(await one<Saved>(PURCHASE, RECORD, [task, fields({ reference: 'abcd' }), rid()])).toMatchObject({ outcome: 'created' });

      const proof = await proofFile(PURCHASE, task);
      const withFile = await one<Saved>(PURCHASE, RECORD, [task, fields({ reference: undefined, proofEvidenceId: proof }), rid()]);
      expect(withFile.outcome).toBe('created');
      // The same file cannot prove a second payment; an unknown or unfinished file is refused.
      await refusedHint(PURCHASE, RECORD, [task, fields({ reference: undefined, proofEvidenceId: proof }), rid()], 'invalid_input',
        /^proofEvidenceId$/, '22023');
      await refusedHint(PURCHASE, RECORD, [task, fields({ proofEvidenceId: crypto.randomUUID() }), rid()], 'invalid_input', /^proofEvidenceId$/);
      const pending = await one<{ evidenceId: string }>(PURCHASE, PROOF_BEGIN, [task, 'late.pdf', 'application/pdf', 2048, sha(), rid()]);
      await refusedHint(PURCHASE, RECORD, [task, fields({ proofEvidenceId: pending.evidenceId }), rid()], 'invalid_input', /^proofEvidenceId$/);

      const card = await one<Card>(PURCHASE, FOR_TASK, [task]);
      expect(card.payments.find((p) => p.id === withFile.id)).toMatchObject({ proofEvidenceId: proof, reference: null });
      expect((await h.audits('supplier.payment_made_proof_stored')).length).toBe(1);
    });
  });

  it('the check constraint enforces the proof rule for any writer', async () => {
    await asOwner(db, async () => {
      const { task } = await heldHotel();
      const insert = (reference: string | null) => owner(
        `insert into public.supplier_payments_made (legal_entity_id, branch_id, deal_id, task_id, department, payee_name, amount_paise, paid_on,
           payment_mode, reference, recorded_by, request_id)
         select t.legal_entity_id, t.branch_id, t.deal_id, t.id, t.department, 'Synthetic Payee', 100, current_date, 'cash', $2, $3, gen_random_uuid()
         from public.fulfilment_tasks t where t.id = $1`, [task, reference, U.purchaseJodhpur]);
      await expectDbError(db, () => insert(null), { code: '23514', message: /supplier_payments_made_proof_required/ });
      await expectDbError(db, () => insert('abc'), { code: '23514', message: /supplier_payments_made_proof_required/ });
      await insert('abcd');
      const [c] = await owner<{ def: string }>(`select pg_get_constraintdef(oid) as def from pg_constraint
        where conname = 'supplier_payments_made_proof_required'`);
      expect(c!.def).toMatch(/proof_evidence_id IS NOT NULL/i);
    });
  });

  it('refusals: amount, date, mode, payee, supplier, flight batch, closed Deal, non-holders and anonymous', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await heldHotel();
      await switchOn();
      for (const amountPaise of ['0', '-5', '12.5', '1e3', '1000000000000000', '', null, true]) {
        await refusedHint(PURCHASE, RECORD, [task, fields({ amountPaise }), rid()], 'amount_invalid', /^amountPaise$/, '22023');
      }
      for (const paidOn of [dayFrom(1), '2026-02-30', '1999-12-31', '03-12-2026', '']) {
        await refusedHint(PURCHASE, RECORD, [task, fields({ paidOn }), rid()], 'date_invalid', /^paidOn$/, '22023');
      }
      await refusedHint(PURCHASE, RECORD, [task, fields({ paymentMode: 'neft' }), rid()], 'invalid_input', /^paymentMode$/);
      await refusedHint(PURCHASE, RECORD, [task, fields({ supplierId }), rid()], 'invalid_input', /^payeeName$/);
      await refusedHint(PURCHASE, RECORD, [task, fields({ payeeName: '  ' }), rid()], 'invalid_input', /^payeeName$/);
      await refusedHint(PURCHASE, RECORD, [task, fields({ payeeName: undefined, supplierId: crypto.randomUUID() }), rid()], 'supplier_invalid',
        /^supplierId$/, '22023');
      await refusedHint(PURCHASE, RECORD, [task, fields({ payeeName: undefined, supplierId: 'nope' }), rid()], 'supplier_invalid', /^supplierId$/);
      await refusedHint(PURCHASE, RECORD, [task, fields({ flightBatchId: crypto.randomUUID() }), rid()], 'invalid_input', /^flightBatchId$/);
      await refusedHint(PURCHASE, RECORD, [task, fields({ reference: 'x'.repeat(121) }), rid()], 'invalid_input', /^reference$/);
      await refused(PURCHASE, RECORD, [task, fields(), null], 'invalid_input', '22023');
      await refused(MANAGER, RECORD, [task, fields(), rid()], 'not_task_holder', '42501');
      await refused(ACC, RECORD, [task, fields(), rid()], 'not_task_holder', '42501');
      await refused(PURCHASE, RECORD, [crypto.randomUUID(), fields(), rid()], 'not_task_holder', '42501');
      await expect(h.attempt(ANON, RECORD, [task, fields(), rid()])).resolves.toMatchObject({ ok: false, code: '42501' });

      // Only imported Deals can be removed by the sync; the fixture Deal is synthetic, so the check is dropped
      // inside this rolled-back transaction (same test-only step as acc-notices and b11-claims-access).
      await owner('alter table public.deals drop constraint deals_removed_imported_only');
      await owner(`update public.deals set removed_at = now(), removed_reason = 'stage_not_eligible' where id = $1`, [DEAL]);
      await refused(PURCHASE, RECORD, [task, fields(), rid()], 'task_closed', '55000');
      await refused(PURCHASE, PROOF_BEGIN, [task, 'proof.pdf', 'application/pdf', 2048, sha(), rid()], 'task_closed', '55000');
      expect(await one<Card>(PURCHASE, FOR_TASK, [task])).toMatchObject({ taskClosed: true, canRecord: false });
      expect((await owner<{ n: number }>('select count(*)::int as n from public.supplier_payments_made'))[0]!.n).toBe(0);
    });
  });

  it('proof uploads: file checks and the uploader-only finish', async () => {
    await asOwner(db, async () => {
      const { task } = await heldHotel();
      await switchOn();
      for (const args of [['proof.exe', 'application/x-msdownload', 2048], ['proof.pdf', 'application/pdf', 4194305], ['bad/name.pdf', 'application/pdf', 10]]) {
        await refused(PURCHASE, PROOF_BEGIN, [task, ...args, sha(), rid()], 'evidence_rejected', '22023');
      }
      const ev = await one<{ evidenceId: string }>(PURCHASE, PROOF_BEGIN, [task, 'proof.pdf', 'application/pdf', 2048, sha(), rid()]);
      await refused(MANAGER, PROOF_FINISH, [ev.evidenceId, true], 'not_authorized', '42501');
      // No object in Storage: finish(true) answers failed.
      expect(await one(PURCHASE, PROOF_FINISH, [ev.evidenceId, true])).toEqual({ evidenceId: ev.evidenceId, status: 'failed' });
    });
  });
});

describe('void (cancel an entry)', () => {
  it('the holder cancels with a reason: the row stays, leaves the totals, cannot be cancelled again; audit with the reason', async () => {
    await asOwner(db, async () => {
      const { task } = await heldHotel();
      await switchOn();
      const a = await one<Saved>(PURCHASE, RECORD, [task, fields(), rid()]);
      await one<Saved>(PURCHASE, RECORD, [task, fields({ amountPaise: '1000000' }), rid()]);
      await refusedHint(PURCHASE, VOID, [a.id, 1, 'too short', rid()], 'invalid_input', /^reason$/, '22023');
      await refused(PURCHASE, VOID, [a.id, 2, VOID_REASON, rid()], 'version_changed', 'PT409');
      const request = rid();
      const voided = await one<Saved>(PURCHASE, VOID, [a.id, 1, VOID_REASON, request]);
      // Review 1 finding R1-13: a cancel changes an existing entry, so it answers 'updated'.
      expect(voided).toEqual({ outcome: 'updated', id: a.id, rowVersion: 2 });
      expect(await one<Saved>(PURCHASE, VOID, [a.id, 1, VOID_REASON, request])).toEqual({ ...voided, outcome: 'existing' });
      await refused(PURCHASE, VOID, [a.id, 2, VOID_REASON, rid()], 'already_voided', '55000');

      const card = await one<Card>(PURCHASE, FOR_TASK, [task]);
      expect(card).toMatchObject({ paidPaise: '1000000', remainingPaise: '9000000' });
      expect(card.payments.find((p) => p.id === a.id)).toMatchObject({ voided: true, voidReason: VOID_REASON, canVoid: false, rowVersion: 2 });
      const audits = await h.audits('supplier.payment_made_voided');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ target_type: 'fulfilment_task', target_id: task, reason: VOID_REASON });
      expect(JSON.stringify(audits[0]!.details)).not.toMatch(/amount|paise/i);
    });
  });

  it('the branch Manager may cancel; another branch Manager, Accounts and anonymous may not; switch Off refuses', async () => {
    await asOwner(db, async () => {
      const { task } = await heldHotel();
      await switchOn();
      const a = await one<Saved>(PURCHASE, RECORD, [task, fields(), rid()]);
      const b = await one<Saved>(PURCHASE, RECORD, [task, fields(), rid()]);
      await refused(MANAGER_AMD, VOID, [a.id, 1, VOID_REASON, rid()], 'not_authorized', '42501');
      await refused(ACC, VOID, [a.id, 1, VOID_REASON, rid()], 'not_authorized', '42501');
      await expect(h.attempt(ANON, VOID, [a.id, 1, VOID_REASON, rid()])).resolves.toMatchObject({ ok: false, code: '42501' });
      expect(await one<Saved>(MANAGER, VOID, [a.id, 1, VOID_REASON, rid()])).toMatchObject({ rowVersion: 2 });
      await switchOn(false);
      await refused(PURCHASE, VOID, [b.id, 1, VOID_REASON, rid()], 'feature_off', '55000');
      const card = await one<Card>(PURCHASE, FOR_TASK, [task]);
      expect(card).toMatchObject({ switchOn: false, canRecord: false });
      expect(card.payments.every((p) => !p.canVoid)).toBe(true);
    });
  });

  it('task History shows the payment made and its cancellation, with the reason as the note and no amount (R1-06)', async () => {
    await asOwner(db, async () => {
      const { task } = await heldHotel();
      await switchOn();
      const a = await one<Saved>(PURCHASE, RECORD, [task, fields(), rid()]);
      await one(PURCHASE, VOID, [a.id, 1, VOID_REASON, rid()]);
      const hist = await one<{ events: Array<Record<string, unknown> & { kind: string; note: string | null }> }>(
        PURCHASE, 'select public.department_task_history($1) as r', [task]);
      const recorded = hist.events.filter((e) => e.kind === 'payment_made_recorded');
      const cancelled = hist.events.filter((e) => e.kind === 'payment_made_cancelled');
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({ byYou: true, note: null });
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]).toMatchObject({ byYou: true, note: VOID_REASON });
      expect(hist.events.indexOf(cancelled[0]!)).toBeLessThan(hist.events.indexOf(recorded[0]!));
      expect(JSON.stringify(hist)).not.toMatch(/amount|paise/i);
    });
  });

  it('facts never change and no row is deleted, even by the owner', async () => {
    await asOwner(db, async () => {
      const { task } = await heldHotel();
      await switchOn();
      const a = await one<Saved>(PURCHASE, RECORD, [task, fields(), rid()]);
      await expectDbError(db, () => owner('update public.supplier_payments_made set amount_paise = 1 where id = $1', [a.id]), { code: '42501' });
      await expectDbError(db, () => owner('delete from public.supplier_payments_made where id = $1', [a.id]), { code: '42501' });
      await one(PURCHASE, VOID, [a.id, 1, VOID_REASON, rid()]);
      await expectDbError(db, () => owner(`update public.supplier_payments_made set void_reason = 'Another reason entirely' where id = $1`, [a.id]),
        { code: '42501' });
    });
  });
});

describe('Visa', () => {
  it('the visa holder records to a typed payee; agreed cost unknown until fees exist', async () => {
    await asOwner(db, async () => {
      await h.switchesOn();
      const b = await h.book([HOTEL_ITEM, { ...VISA_ITEM, participants: [1] }]);
      await h.approve(b.versionId);
      const task = h.taskOf(b, 'visa');
      // SYNTHETIC FIXTURE STEP: the Visa person holds the task.
      await owner(`update public.fulfilment_tasks set status = 'in_progress', assignee_user_id = $2 where id = $1`, [task, U.visaJodhpur]);
      await switchOn();
      await one(VISA, RECORD, [task, fields({ payeeName: 'Synthetic Embassy Counter', amountPaise: '650000', reference: 'SYN-FEE-77' }), rid()]);
      expect(await one<Card>(VISA, FOR_TASK, [task])).toMatchObject({ agreedPaise: null, paidPaise: '650000', remainingPaise: null, canRecord: true });
      await refused(PURCHASE, RECORD, [task, fields(), rid()], 'not_task_holder', '42501');
    });
  });
});
