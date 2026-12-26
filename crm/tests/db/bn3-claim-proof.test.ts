import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, FIXTURE_USERS as U, type TestDb, asOwner, createTestDb, expectDbError, resetActor } from '../helpers/db';
import { CONFLICT_STATE } from '../helpers/sqlstates';
import { ACCOUNTS_DETAIL, CLAIMS_SUITE_LOCK, claimHelpers } from './b11-claims-support';
import { ACC, DEAL, MANAGER, SALES, SUPER, rid, sha } from './finance-support';

/**
 * Batch 4 (BN3, owner issue 12), migrations 20261219000200, 0210 and 0220:
 * proof files Sales attaches to a reported customer payment.
 *
 *   - begin by the Deal's Sales person and by the branch Manager (with
 *     commercial access, as payment_claim_report requires); refused for a
 *     handled payment (linked, not received, withdrawn), bad file facts, the
 *     fourth stored file and a null request id; replay and request_conflict;
 *   - finish stores only when Storage holds the object with the declared size
 *     (storage.objects stubbed as dc-payments-made.test.ts does), else failed;
 *   - remove while reported, refused after handling, safe to repeat;
 *   - download for Sales, the Manager and Accounts; not_found when not stored;
 *   - one audit row per command with its action and no file name, amount or
 *     reference; rows cannot be deleted or change identity;
 *   - both JSON builders, deal_payment_claims and accounts_deal_detail carry
 *     the new keys; the claim's own row never changes.
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
  if (db.mode === 'postgres') await db.query('select pg_advisory_lock($1::bigint)', [CLAIMS_SUITE_LOCK]);
});
afterAll(async () => {
  await db?.close();
});

const h = claimHelpers(() => db);

const BEGIN = 'select public.payment_claim_proof_begin($1, $2, $3, $4, $5, $6) as r';
const FINISH = 'select public.payment_claim_proof_finish($1, $2) as r';
const REMOVE = 'select public.payment_claim_proof_remove($1) as r';
const DOWNLOAD = 'select public.payment_claim_proof_authorize_download($1) as r';

type Begun = { outcome: string; proofId: string; objectPath: string };
type FileFacts = { name: string; mime: string; size: number; sha: string };
const pdf = (over: Partial<FileFacts> = {}): FileFacts => ({ name: 'synthetic-proof.pdf', mime: 'application/pdf', size: 2048, sha: sha(), ...over });

const begin = (actor: Actor, claimId: string, file: FileFacts = pdf(), requestId: string | null = rid()) =>
  h.one<Begun>(actor, BEGIN, [claimId, file.name, file.mime, file.size, file.sha, requestId]);
const finish = (actor: Actor, proofId: string, ok = true) => h.one<{ proofId: string; status: string; reason?: string }>(actor, FINISH, [proofId, ok]);

/** The object the privileged client would upload (stub of storage.objects). */
async function putObject(path: string, size = 2048): Promise<void> {
  await resetActor(db);
  await h.owner(`insert into storage.objects (bucket_id, name, metadata) values ('finance-evidence', $1, jsonb_build_object('size', $2::bigint))`, [path, size]);
}

/** begin, the object, finish: a stored proof. */
async function stored(actor: Actor, claimId: string, file: FileFacts = pdf()): Promise<Begun> {
  const b = await begin(actor, claimId, file);
  await putObject(b.objectPath, file.size);
  expect((await finish(actor, b.proofId)).status).toBe('stored');
  return b;
}

/** The branch Manager reads commercial values only with a branch grant (as b12-quotation-money.test.ts). */
async function managerWithCommercial(): Promise<void> {
  await resetActor(db);
  await h.owner(
    `insert into public.access_grants (user_id, legal_entity_id, branch_id, permission_code, granted_by, reason)
     select $1, d.legal_entity_id, d.branch_id, 'deal.read_commercial', $2, 'Synthetic branch grant for the test'
     from public.deals d where d.id = $3`,
    [MANAGER.userId, SUPER.userId, DEAL],
  );
}

async function reportedClaim(): Promise<string> {
  await h.bookedDeal();
  return (await h.report(SALES, h.cashClaim())).id;
}

const proofRow = async (id: string) =>
  (await h.owner<{ r: Record<string, unknown> }>('select to_jsonb(p) as r from public.customer_payment_claim_proofs p where p.id = $1', [id]))[0]!.r;

async function audits(proofId: string) {
  await resetActor(db);
  return h.owner<{ action: string; target_type: string; target_id: string; details: Record<string, unknown> }>(
    `select action, target_type, target_id, details from public.audit_events where action like 'finance.claim_proof_%' and details ->> 'proofId' = $1 order by occurred_at, id`,
    [proofId],
  );
}

describe('payment_claim_proof_begin', () => {
  it('the Deal Sales person and the branch Manager start an upload at a generated path', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      const entity = await h.entityId();
      const a = await begin(SALES, claimId);
      expect(a.outcome).toBe('created');
      expect(a.objectPath).toBe(`${entity}/claim-proof/${claimId}/${a.proofId}`);
      expect(await proofRow(a.proofId)).toMatchObject({ claim_id: claimId, deal_id: DEAL, status: 'pending_upload', uploaded_by: U.salesDelhiA, mime: 'application/pdf' });
      await managerWithCommercial();
      const m = await begin(MANAGER, claimId);
      expect(await proofRow(m.proofId)).toMatchObject({ uploaded_by: U.managerDelhi, status: 'pending_upload' });
    });
  });

  it('refuses a payment Accounts has handled: linked, not received, withdrawn', async () => {
    await asOwner(db, async () => {
      await h.bookedDeal();
      await h.addSecondAccounts();
      const bank = await h.bankClaim();
      const linked = await h.report(SALES, bank);
      await h.fromClaim(ACC, linked.id, await h.receiptFieldsFor(bank));
      const lost = await h.report(SALES, h.cashClaim());
      await h.notReceived(ACC, lost.id);
      const pulled = await h.report(SALES, h.chequeClaim());
      await h.withdraw(SALES, pulled.id);
      for (const id of [linked.id, lost.id, pulled.id]) {
        await h.refused(SALES, BEGIN, [id, 'synthetic-proof.pdf', 'application/pdf', 2048, sha(), rid()], '55000', 'wrong_state');
      }
    });
  });

  it('refuses bad file facts, a fourth stored file and a null request id', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      const bad: FileFacts[] = [
        pdf({ mime: 'text/plain' }),
        pdf({ mime: 'image/gif' }),
        pdf({ size: 0 }),
        pdf({ size: 4 * 1024 * 1024 + 1 }),
        pdf({ sha: 'not-a-hash' }),
        pdf({ name: ' ' }),
        pdf({ name: '../etc/passwd' }),
        pdf({ name: 'x'.repeat(121) }),
      ];
      for (const f of bad) await h.refused(SALES, BEGIN, [claimId, f.name, f.mime, f.size, f.sha, rid()], '22023', 'evidence_rejected');
      await h.refused(SALES, BEGIN, [claimId, 'synthetic-proof.pdf', 'application/pdf', 2048, sha(), null], '22023', 'invalid_input');
      for (let i = 0; i < 3; i += 1) await stored(SALES, claimId, pdf({ name: `synthetic-proof-${i}.pdf` }));
      await h.refused(SALES, BEGIN, [claimId, 'synthetic-proof-4.pdf', 'application/pdf', 2048, sha(), rid()], '22023', 'evidence_rejected');
      expect((await h.salesView(SALES))!.claims[0]!.canAttachProof).toBe(false);
    });
  });

  it('the same request replays; the same request with another payload is request_conflict', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      const file = pdf();
      const request = rid();
      const first = await begin(SALES, claimId, file, request);
      const again = await begin(SALES, claimId, file, request);
      expect(again).toEqual({ ...first, outcome: 'existing' });
      await h.refused(SALES, BEGIN, [claimId, file.name, file.mime, file.size + 1, file.sha, request], CONFLICT_STATE, 'request_conflict');
      expect(await h.owner('select 1 from public.customer_payment_claim_proofs where claim_id = $1', [claimId])).toHaveLength(1);
    });
  });
});

describe('payment_claim_proof_finish', () => {
  it('stores only when the object exists with the declared size, else failed', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      const missing = await begin(SALES, claimId);
      expect(await finish(SALES, missing.proofId)).toEqual({ proofId: missing.proofId, status: 'failed' });
      const wrongSize = await begin(SALES, claimId);
      await putObject(wrongSize.objectPath, 999);
      expect((await finish(SALES, wrongSize.proofId)).status).toBe('failed');
      const good = await begin(SALES, claimId);
      await putObject(good.objectPath, 2048);
      expect((await finish(SALES, good.proofId)).status).toBe('stored');
      expect((await proofRow(good.proofId)).stored_at).not.toBeNull();
      // Repeating the answer is safe: the row keeps its status.
      expect((await finish(SALES, good.proofId)).status).toBe('stored');
      expect((await finish(SALES, missing.proofId, false)).status).toBe('failed');
    });
  });

  it('rechecks under the Deal lock: a fourth parallel upload and a payment handled meanwhile end failed with the reason (review)', async () => {
    await asOwner(db, async () => {
      await h.bookedDeal();
      await h.addSecondAccounts();
      const bank = await h.bankClaim();
      const claim = await h.report(SALES, bank);
      const late = await begin(SALES, claim.id);
      await putObject(late.objectPath);
      // Begin counts stored files only, so four uploads can start before any is stored.
      const four: Begun[] = [];
      for (let i = 0; i < 4; i += 1) four.push(await begin(SALES, claim.id, pdf({ name: `synthetic-proof-${i}.pdf` })));
      for (const b of four) await putObject(b.objectPath);
      const answers = [];
      for (const b of four) answers.push(await finish(SALES, b.proofId));
      expect(answers.map((a) => a.status)).toEqual(['stored', 'stored', 'stored', 'failed']);
      expect(answers[3]).toEqual({ proofId: four[3]!.proofId, status: 'failed', reason: 'stored_limit' });
      expect((await proofRow(four[3]!.proofId)).status).toBe('failed');
      // Accounts handles the payment while the last upload is still running.
      await h.fromClaim(ACC, claim.id, await h.receiptFieldsFor(bank));
      expect(await finish(SALES, late.proofId)).toEqual({ proofId: late.proofId, status: 'failed', reason: 'wrong_state' });
      expect((await proofRow(late.proofId)).status).toBe('failed');
    });
  });

  it('a proof removed while it uploads answers removed, never an error (review)', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      const b = await begin(SALES, claimId);
      expect(await h.one(SALES, REMOVE, [b.proofId])).toEqual({ proofId: b.proofId, status: 'removed', objectPath: b.objectPath });
      await putObject(b.objectPath);
      expect(await finish(SALES, b.proofId)).toEqual({ proofId: b.proofId, status: 'removed' });
      expect(await finish(SALES, b.proofId, false)).toEqual({ proofId: b.proofId, status: 'removed' });
      expect((await proofRow(b.proofId)).status).toBe('removed');
    });
  });

  it('only the uploader finishes', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      const b = await begin(SALES, claimId);
      for (const actor of [MANAGER, ACC, SUPER]) await h.refused(actor, FINISH, [b.proofId, true], '42501', 'not_authorized');
      await h.refused(SALES, FINISH, [rid(), true], '42501', 'not_authorized');
    });
  });
});

describe('payment_claim_proof_remove', () => {
  it('removes while reported, is safe to repeat, and is refused after Accounts handled the payment', async () => {
    await asOwner(db, async () => {
      await h.bookedDeal();
      await h.addSecondAccounts();
      const bank = await h.bankClaim();
      const claim = await h.report(SALES, bank);
      const a = await stored(SALES, claim.id);
      const b = await stored(SALES, claim.id);
      expect(await h.one(SALES, REMOVE, [a.proofId])).toEqual({ proofId: a.proofId, status: 'removed', objectPath: a.objectPath });
      expect(await h.one(SALES, REMOVE, [a.proofId])).toEqual({ proofId: a.proofId, status: 'removed', objectPath: null });
      expect((await proofRow(a.proofId)).status).toBe('removed');
      await h.fromClaim(ACC, claim.id, await h.receiptFieldsFor(bank));
      await h.refused(SALES, REMOVE, [b.proofId], '55000', 'wrong_state');
      expect((await proofRow(b.proofId)).status).toBe('stored');
    });
  });
});

describe('payment_claim_proof_authorize_download', () => {
  it('Sales, the branch Manager and Accounts open a stored file; anything not stored is not_found', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      await managerWithCommercial();
      const s = await stored(SALES, claimId);
      for (const actor of [SALES, MANAGER, ACC]) {
        expect(await h.one(actor, DOWNLOAD, [s.proofId])).toEqual({ objectPath: s.objectPath, fileName: 'synthetic-proof.pdf', mime: 'application/pdf' });
      }
      const pending = await begin(SALES, claimId);
      const failed = await begin(SALES, claimId);
      await finish(SALES, failed.proofId, false);
      const removed = await stored(SALES, claimId);
      await h.one(SALES, REMOVE, [removed.proofId]);
      for (const id of [pending.proofId, failed.proofId, removed.proofId, rid()]) await h.refused(SALES, DOWNLOAD, [id], 'P0002', 'not_found');
    });
  });
});

describe('audit, row guards and the claim row', () => {
  it('one audit row per command, with its action and no file name, amount or reference', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      const before = await h.claimRow(claimId);
      const s = await stored(SALES, claimId);
      await h.one(ACC, DOWNLOAD, [s.proofId]);
      await h.one(SALES, REMOVE, [s.proofId]);
      const failed = await begin(SALES, claimId);
      await finish(SALES, failed.proofId, false);
      const rows = await audits(s.proofId);
      expect(rows.map((r) => r.action)).toEqual(['finance.claim_proof_started', 'finance.claim_proof_stored', 'finance.claim_proof_viewed', 'finance.claim_proof_removed']);
      expect((await audits(failed.proofId)).map((r) => r.action)).toEqual(['finance.claim_proof_started', 'finance.claim_proof_failed']);
      for (const r of [...rows, ...(await audits(failed.proofId))]) {
        expect(r).toMatchObject({ target_type: 'payment_claim', target_id: claimId });
        const text = JSON.stringify(r.details);
        expect(text).not.toContain('synthetic-proof');
        expect(text).not.toMatch(/amount|reference|payer|fileName/i);
      }
      expect(Object.keys(rows[0]!.details).sort()).toEqual(['dealId', 'mime', 'proofId', 'sizeBytes']);
      // The claim's own row is never updated by a proof command.
      expect(await h.claimRow(claimId)).toEqual(before);
    });
  });

  it('rows cannot be deleted or change identity', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      const s = await stored(SALES, claimId);
      await resetActor(db);
      // Each refusal inside a savepoint, so the owner transaction stays usable for the next statement.
      await expectDbError(db, () => h.owner('delete from public.customer_payment_claim_proofs where id = $1', [s.proofId]), { message: /cannot be deleted/ });
      await expectDbError(db, () => h.owner('update public.customer_payment_claim_proofs set file_name = $2 where id = $1', [s.proofId, 'renamed.pdf']), { message: /immutable/ });
      await expectDbError(db, () => h.owner('update public.customer_payment_claim_proofs set object_path = $2 where id = $1', [s.proofId, 'elsewhere']), { message: /immutable/ });
      await expectDbError(db, () => h.owner(`update public.customer_payment_claim_proofs set status = 'failed' where id = $1`, [s.proofId]), { message: /immutable/ });
    });
  });
});

describe('reads', () => {
  it('deal_payment_claims and accounts_deal_detail carry the new keys', async () => {
    await asOwner(db, async () => {
      const claimId = await reportedClaim();
      const empty = (await h.salesView(SALES))!.claims[0]!;
      expect(empty).toMatchObject({ proofs: [], canAttachProof: true });
      const s = await stored(SALES, claimId);
      const f = await begin(SALES, claimId);
      await finish(SALES, f.proofId, false);
      await begin(SALES, claimId); // pending: shown to nobody
      const sales = (await h.salesView(SALES))!.claims[0]!;
      expect(sales.canAttachProof).toBe(true);
      expect(new Set((sales.proofs as Array<{ proofId: string; status: string }>).map((p) => `${p.proofId}:${p.status}`))).toEqual(
        new Set([`${s.proofId}:stored`, `${f.proofId}:failed`]),
      );
      for (const p of sales.proofs as Array<Record<string, unknown>>) expect(Object.keys(p).sort()).toEqual(['fileName', 'proofId', 'status']);
      const detail = await h.one<{ claims: Array<{ claimId: string; proofs: Array<Record<string, unknown>> }> }>(ACC, ACCOUNTS_DETAIL, [DEAL]);
      const accounts = detail.claims.find((c) => c.claimId === claimId)!;
      expect(accounts.proofs).toEqual([
        { proofId: s.proofId, fileName: 'synthetic-proof.pdf', mime: 'application/pdf', sizeBytes: 2048, uploadedByName: expect.any(String), storedAt: expect.any(String) },
      ]);
    });
  });
});
