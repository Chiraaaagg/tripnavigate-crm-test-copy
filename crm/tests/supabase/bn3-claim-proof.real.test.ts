import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isRealStackRequired } from '@/lib/config';
import { CLAIM_PROOF_TEXT } from '@/modules/finance/contracts';
import { FINANCE_FIELD as F } from '@/modules/finance/forms';
import { FIXTURE_EMAILS, FIXTURE_USERS, assertDatabaseUrlNotOperational, istBusinessDate } from '../helpers/db';
import { createRealStack, resolveRealStackEnv, type SignedIn } from '../helpers/real-stack';

/**
 * Batch 4 (BN3, owner issue 12): the proof Sales attaches to a reported
 * payment, against the REAL local Supabase stack (PostgREST + Postgres +
 * Storage), driving the actual server action, upload helper and download
 * handler. Only the Next.js plumbing is replaced (as booking-flow.real.test.ts):
 * requireStaff() returns the signed-in aal2 client of the current actor, the
 * privileged client factory returns the stack's service-role client, and
 * revalidatePath is a no-op.
 *
 *   - "Send to Accounts" with a file reports the payment and stores the file in
 *     the private bucket finance-evidence (status stored);
 *   - finish with no object in Storage leaves the row failed;
 *   - the download handler answers 302 to a signed URL that serves the bytes
 *     once the database authorized the viewer; Purchase gets 404;
 *   - anon and signed-in staff cannot read the object directly from Storage.
 *
 * A fresh synthetic Deal (owner Synthetic Sales Delhi A) is inserted per run
 * and removed afterwards with its rows; audit_events stay. FAILS (never skips)
 * when REQUIRE_REAL_STACK=1 and anything is missing. Local hosts only.
 */

const env = resolveRealStackEnv();
const dbUrl = process.env.TEST_DATABASE_URL?.trim() ?? '';
if (env && !dbUrl && isRealStackRequired(process.env)) {
  throw new Error('REQUIRE_REAL_STACK=1 but TEST_DATABASE_URL is missing for the claim proof test');
}
const enabled = env !== null && dbUrl !== '';
if (enabled && !['127.0.0.1', 'localhost'].includes(new URL(dbUrl).hostname)) {
  throw new Error('claim proof setup/cleanup runs only against a local database');
}
const stack = env ? createRealStack(env) : null;

// --- Next.js plumbing replaced (see header) ---------------------------------
let actor: { userId: string; signedIn: SignedIn } | null = null;
vi.mock('@/modules/identity/server/session', () => ({
  requireStaff: async () => {
    if (!actor) throw new Error('no actor');
    return { userId: actor.userId, supabase: actor.signedIn.client, access: { userId: actor.userId, memberships: [], rolePermissions: [], grants: [] } };
  },
  staffForAction: async () => {
    if (!actor) throw new Error('no actor');
    return { userId: actor.userId, supabase: actor.signedIn.client, access: { userId: actor.userId, memberships: [], rolePermissions: [], grants: [] } };
  },
  SESSION_ENDED: Symbol('session_ended'),
}));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => stack!.admin() }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock('@/lib/hidden-gate', () => ({ refuseIfHidden: async () => null, assertAreaOpen: () => undefined }));
vi.mock('@/lib/config', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/config')>();
  return { ...original, getAppConfig: () => ({ supabaseUrl: env?.url ?? 'http://127.0.0.1:54321' }) };
});

const claimActions = await import('@/modules/finance/server/claim-actions');
const { claimProofDownloadResponse } = await import('@/modules/finance/server/claim-proof');

const BUCKET = 'finance-evidence';
const DEAL = randomUUID();
const REFERENCE = `SYN-BN3-${DEAL.slice(0, 8)}`;

const PDF = (() => {
  const head = new TextEncoder().encode('%PDF-1.7\n% synthetic payment proof for tests\n');
  const b = new Uint8Array(640);
  b.set(head);
  return b;
})();

async function ownerQuery<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

async function rpc<T>(signedIn: SignedIn, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await signedIn.client.rpc(fn, args);
  if (error) throw Object.assign(new Error(error.message), { code: error.code });
  return data as T;
}

let owner: { userId: string; signedIn: SignedIn };
let purchase: { userId: string; signedIn: SignedIn };
let switchBefore: boolean | null = null;
const objectPaths: string[] = [];
let storedProofId = '';
let storedPath = '';

beforeAll(async () => {
  if (!enabled) return;
  await assertDatabaseUrlNotOperational(dbUrl);
  const [settings] = await ownerQuery<{ environment: string }>('select environment from public.deployment_settings where id');
  if (settings?.environment !== 'test') throw new Error(`claim proof suite needs deployment environment 'test', found ${settings?.environment}`);
  switchBefore = (await ownerQuery<{ on: boolean }>('select service_items_enabled as on from public.workflow_settings where id'))[0]?.on ?? null;
  await ownerQuery('update public.workflow_settings set service_items_enabled = true where id');
  await ownerQuery(
    `insert into public.deals (id, legal_entity_id, branch_id, reference, title, owner_user_id, is_synthetic)
     select $1::uuid, b.legal_entity_id, b.id, $2, 'Synthetic claim proof deal', $3::uuid, true
     from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
     where e.code = 'HOLIDAY_CHACHA' and b.code = 'DEL'`,
    [DEAL, REFERENCE, FIXTURE_USERS.salesDelhiA],
  );
  owner = { userId: FIXTURE_USERS.salesDelhiA, signedIn: await stack!.signInAal2(FIXTURE_EMAILS.salesDelhiA, FIXTURE_USERS.salesDelhiA) };
  purchase = { userId: FIXTURE_USERS.purchaseJodhpur, signedIn: await stack!.signInAal2(FIXTURE_EMAILS.purchaseJodhpur, FIXTURE_USERS.purchaseJodhpur) };
  // A draft booking: a reported payment attaches to it.
  await rpc(owner.signedIn, 'booking_open_draft', { p_deal_id: DEAL });
});

afterAll(async () => {
  if (!enabled) return;
  try {
    if (objectPaths.length > 0) await stack!.admin().storage.from(BUCKET).remove(objectPaths).catch(() => undefined);
    const client = new pg.Client({ connectionString: dbUrl });
    await client.connect();
    try {
      await client.query('begin');
      // Local disposable database only (checked above): the proof rows are append-only by trigger.
      await client.query('set local session_replication_role = replica');
      // This run's replay records: the report and proof results name this Deal's claims and proofs.
      await client.query(
        `delete from public.finance_command_results r
         where r.command in ('payment_claim_report', 'payment_claim_proof_begin')
           and (r.result ->> 'id' in (select id::text from public.customer_payment_claims where deal_id = $1)
             or r.result ->> 'proofId' in (select id::text from public.customer_payment_claim_proofs where deal_id = $1))`,
        [DEAL],
      );
      await client.query('delete from public.customer_payment_claim_proofs where deal_id = $1', [DEAL]);
      await client.query('delete from public.customer_payment_claims where deal_id = $1', [DEAL]);
      await client.query('delete from public.finance_deal_heads where deal_id = $1', [DEAL]);
      await client.query('delete from public.booking_versions where deal_id = $1', [DEAL]);
      await client.query('delete from public.deal_assignments where deal_id = $1', [DEAL]);
      await client.query('delete from public.deals where id = $1', [DEAL]);
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      await client.end();
    }
    if (switchBefore !== null) await ownerQuery('update public.workflow_settings set service_items_enabled = $1 where id', [switchBefore]);
  } finally {
    await stack!.cleanup();
  }
});

function reportForm(file: Blob | null): FormData {
  const fd = new FormData();
  fd.set(F.dealId, DEAL);
  fd.set(F.requestId, randomUUID());
  fd.set(F.claimMode, 'cash');
  fd.set(F.claimAmountRupees, '5,000');
  fd.set(F.claimPaidOn, istBusinessDate());
  fd.set(F.claimPayerName, 'Synthetic CI Payer');
  if (file) fd.append(F.claimProofFile, file, 'synthetic-proof.pdf');
  return fd;
}

describe.skipIf(!enabled)('BN3 proof of a reported payment on the real stack', () => {
  it('"Send to Accounts" with a file reports the payment and stores the file in the private bucket', async () => {
    actor = owner;
    const state = await claimActions.reportPaymentClaimAction(null, reportForm(new Blob([PDF], { type: 'application/pdf' })));
    expect(state).toEqual({ status: 'ok', message: CLAIM_PROOF_TEXT.sentWithProof });
    const rows = await ownerQuery<{ id: string; status: string; object_path: string; size_bytes: number }>(
      'select id, status, object_path, size_bytes from public.customer_payment_claim_proofs where deal_id = $1',
      [DEAL],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'stored', size_bytes: PDF.byteLength });
    storedProofId = rows[0]!.id;
    storedPath = rows[0]!.object_path;
    objectPaths.push(storedPath);
    const [object] = await ownerQuery<{ size: string }>(`select metadata ->> 'size' as size from storage.objects where bucket_id = $1 and name = $2`, [BUCKET, storedPath]);
    expect(Number(object!.size)).toBe(PDF.byteLength);
  });

  it('finish with no object in Storage leaves the row failed', async () => {
    const [claim] = await ownerQuery<{ id: string }>(`select id from public.customer_payment_claims where deal_id = $1 and status = 'reported'`, [DEAL]);
    const begun = await rpc<{ proofId: string; objectPath: string }>(owner.signedIn, 'payment_claim_proof_begin', {
      p_claim_id: claim!.id,
      p_file_name: 'synthetic-missing.pdf',
      p_mime: 'application/pdf',
      p_size_bytes: 640,
      p_sha256: 'd'.repeat(64),
      p_request_id: randomUUID(),
    });
    const finished = await rpc<{ status: string }>(owner.signedIn, 'payment_claim_proof_finish', { p_proof_id: begun.proofId, p_ok: true });
    expect(finished.status).toBe('failed');
  });

  it('the download handler signs a short-lived URL once the database authorized the viewer; Purchase gets 404', async () => {
    actor = owner;
    const res = await claimProofDownloadResponse(storedProofId);
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const file = await fetch(res.headers.get('location')!);
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PDF);

    actor = purchase;
    const refused = await claimProofDownloadResponse(storedProofId);
    expect(refused.status).toBe(404);
    expect(refused.headers.get('location')).toBeNull();
  });

  it('anon and signed-in staff cannot read the object directly from Storage', async () => {
    for (const client of [stack!.anon(), owner.signedIn.client, purchase.signedIn.client]) {
      const download = await client.storage.from(BUCKET).download(storedPath);
      expect(download.data).toBeNull();
      const signed = await client.storage.from(BUCKET).createSignedUrl(storedPath, 60);
      expect(signed.data?.signedUrl ?? null).toBeNull();
    }
    const direct = await owner.signedIn.client.from('customer_payment_claim_proofs').select('id').limit(1);
    expect(direct.error?.code).toBe('42501');
  });
});
