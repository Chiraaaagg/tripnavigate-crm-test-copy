import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CLAIM_PROOF_TEXT } from '@/modules/finance/contracts';
import { FINANCE_FIELD as F, istToday } from '@/modules/finance/forms';

/*
 * Batch 4 (BN3, owner issue 12, contract 3.5): the proof Sales attaches when
 * reporting a payment, and "Attach proof" / "Remove" on a reported payment.
 * The server actions run with a fake RPC client and a fake privileged Storage
 * client (the pattern of dc-cash-proof-actions.test.ts):
 *   - report with a file: the report, then begin, upload and finish in that
 *     order, with the proof request id derived from the report's;
 *   - an upload that fails never undoes the report: ok with the "proof failed"
 *     words, and finish(false);
 *   - a file over 4 MB, of another type, or whose content does not match its
 *     type never reaches the database;
 *   - no privileged Storage call happens before begin succeeds;
 *   - a replayed report repeats the same derived proof request id.
 * Synthetic ids and bytes only.
 */

const requireStaff = vi.fn();
const rpc = vi.fn();
const upload = vi.fn();
const remove = vi.fn();
const createSupabaseAdminClient = vi.fn();
const log: string[] = [];

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff(), staffForAction: () => requireStaff(), SESSION_ENDED: Symbol('session_ended') }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), refresh: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => createSupabaseAdminClient() }));
vi.mock('@/lib/hidden-gate', () => ({ refuseIfHidden: vi.fn(async () => null), assertAreaOpen: vi.fn() }));
vi.mock('@/lib/config', () => ({ getAppConfig: () => ({ supabaseUrl: 'http://127.0.0.1:54321' }) }));
vi.mock('@/modules/finance/server/evidence', () => ({ storeFinanceEvidence: vi.fn(), discardFinanceEvidence: vi.fn() }));

const claimActions = await import('@/modules/finance/server/claim-actions');
const { claimProofRequestId } = await import('@/modules/finance/server/slip-id');

const USER = 'a0000000-0000-4000-8000-000000000001';
const ENTITY = 'a0000000-0000-4000-8000-0000000000e1';
const DEAL = 'd0000000-0000-4000-8000-000000000001';
const CLAIM = 'c0000000-0000-4000-8000-000000000001';
const PROOF = 'f0000000-0000-4000-8000-000000000001';
const REQUEST = 'e0000000-0000-4000-8000-000000000001';
const ATTACH_REQUEST = 'e0000000-0000-4000-8000-000000000002';
const DEST = 'b0000000-0000-4000-8000-000000000001';
const PATH = `${ENTITY}/claim-proof/${CLAIM}/${PROOF}`;

const MB = 1024 * 1024;
const PDF_BYTES = '%PDF-1.4 synthetic payment proof';
const pdf = () => new Blob([PDF_BYTES], { type: 'application/pdf' });

const REPORT = {
  [F.dealId]: DEAL,
  [F.requestId]: REQUEST,
  [F.claimMode]: 'upi',
  [F.claimAmountRupees]: '10,000',
  [F.claimPaidOn]: istToday(),
  [F.claimPayerName]: 'Synthetic Customer',
  [F.claimReference]: 'UPI226700001234',
  [F.claimDestinationVersionId]: DEST,
};

function form(fields: Record<string, string>, file?: Blob, name = 'synthetic-proof.pdf'): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  if (file) fd.append(F.claimProofFile, file, name);
  return fd;
}

type Reply = { data?: unknown; error?: { code: string; message: string; hint?: string } };
function rpcReplies(map: Record<string, Reply | Reply[]>) {
  const queues = new Map(Object.entries(map).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v]]));
  rpc.mockImplementation(async (fn: string, args: Record<string, unknown>) => {
    log.push(fn === 'payment_claim_proof_finish' ? `${fn}:${String(args.p_ok)}` : fn);
    const q = queues.get(fn);
    if (!q || q.length === 0) throw new Error(`unexpected rpc ${fn}`);
    const reply = q.length > 1 ? q.shift()! : q[0]!;
    return { data: reply.data ?? null, error: reply.error ?? null };
  });
}
const calls = (fn: string) => rpc.mock.calls.filter(([name]) => name === fn).map(([, args]) => args as Record<string, unknown>);

const reported = (outcome: 'created' | 'existing' = 'created'): Reply => ({ data: { outcome, id: CLAIM } });
const begun = (outcome: 'created' | 'existing' = 'created'): Reply => ({ data: { outcome, proofId: PROOF, objectPath: PATH } });
const finished = (status: 'stored' | 'failed'): Reply => ({ data: { proofId: PROOF, status } });

beforeEach(() => {
  vi.clearAllMocks();
  log.length = 0;
  requireStaff.mockResolvedValue({ userId: USER, supabase: { rpc }, access: { userId: USER, memberships: [], rolePermissions: [], grants: [] } });
  upload.mockImplementation(async () => {
    log.push('upload');
    return { data: { path: PATH }, error: null };
  });
  remove.mockImplementation(async () => {
    log.push('storage.remove');
    return { data: [], error: null };
  });
  createSupabaseAdminClient.mockImplementation(() => {
    log.push('admin');
    return { storage: { from: (bucket: string) => ({ upload: (...a: unknown[]) => upload(bucket, ...a), remove: (...a: unknown[]) => remove(bucket, ...a) }) } };
  });
});

const NO_PROOF_LINE = 'Payment reported to Accounts. It shows as "Reported, not checked yet" until a second Accounts person checks the receipt.';

describe('report a payment with a proof file', () => {
  it('reports, then begins, uploads and finishes in that order with the derived request id', async () => {
    rpcReplies({ payment_claim_report: reported(), payment_claim_proof_begin: begun(), payment_claim_proof_finish: finished('stored') });
    const state = await claimActions.reportPaymentClaimAction(null, form(REPORT, pdf()));
    expect(state).toEqual({ status: 'ok', message: CLAIM_PROOF_TEXT.sentWithProof });
    expect(log).toEqual(['payment_claim_report', 'payment_claim_proof_begin', 'admin', 'upload', 'payment_claim_proof_finish:true']);
    const derived = claimProofRequestId(REQUEST);
    expect(derived).not.toBe(REQUEST);
    expect(calls('payment_claim_proof_begin')).toEqual([
      { p_claim_id: CLAIM, p_file_name: expect.stringMatching(/\.pdf$/), p_mime: 'application/pdf', p_size_bytes: PDF_BYTES.length, p_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), p_request_id: derived },
    ]);
    expect(upload).toHaveBeenCalledWith('finance-evidence', PATH, expect.any(Uint8Array), { contentType: 'application/pdf', upsert: false });
  });

  it('an upload that fails keeps the report: ok with the "proof failed" words and finish(false)', async () => {
    upload.mockImplementation(async () => {
      log.push('upload');
      return { data: null, error: { message: 'synthetic storage error' } };
    });
    rpcReplies({ payment_claim_report: reported(), payment_claim_proof_begin: begun(), payment_claim_proof_finish: finished('failed') });
    const state = await claimActions.reportPaymentClaimAction(null, form(REPORT, pdf()));
    expect(state).toEqual({ status: 'ok', message: CLAIM_PROOF_TEXT.sentProofFailed });
    expect(log).toEqual(['payment_claim_report', 'payment_claim_proof_begin', 'admin', 'upload', 'payment_claim_proof_finish:false']);
  });

  it('a refused begin keeps the report and never calls the privileged client', async () => {
    rpcReplies({ payment_claim_report: reported(), payment_claim_proof_begin: { error: { code: '42501', message: 'not_authorized' } } });
    const state = await claimActions.reportPaymentClaimAction(null, form(REPORT, pdf()));
    expect(state).toEqual({ status: 'ok', message: CLAIM_PROOF_TEXT.sentProofFailed });
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it('a file over 4 MB, of another type or whose content does not match never reaches the database', async () => {
    rpcReplies({});
    const big = new Blob([PDF_BYTES, new Uint8Array(4 * MB)], { type: 'application/pdf' });
    const text = new Blob(['synthetic text'], { type: 'text/plain' });
    const fake = new Blob(['not really a pdf'], { type: 'application/pdf' });
    for (const [file, name] of [
      [big, 'big.pdf'],
      [text, 'note.txt'],
      [fake, 'fake.pdf'],
    ] as const) {
      const state = await claimActions.reportPaymentClaimAction(null, form(REPORT, file, name));
      expect(state).toEqual({ status: 'error', code: 'invalid_input', message: CLAIM_PROOF_TEXT.fileRefused, fieldErrors: { [F.claimProofFile]: CLAIM_PROOF_TEXT.fileRefused } });
    }
    expect(rpc).not.toHaveBeenCalled();
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('a replayed report repeats the same derived proof request id', async () => {
    rpcReplies({ payment_claim_report: [reported(), reported('existing')], payment_claim_proof_begin: [begun(), begun('existing')], payment_claim_proof_finish: finished('stored') });
    await claimActions.reportPaymentClaimAction(null, form(REPORT, pdf()));
    const again = await claimActions.reportPaymentClaimAction(null, form(REPORT, pdf()));
    expect(again).toEqual({ status: 'ok', message: `${CLAIM_PROOF_TEXT.sentWithProof} (already recorded; nothing changed)` });
    const ids = calls('payment_claim_proof_begin').map((a) => a.p_request_id);
    expect(ids).toEqual([claimProofRequestId(REQUEST), claimProofRequestId(REQUEST)]);
  });

  it('without a file the answer and the calls are unchanged', async () => {
    rpcReplies({ payment_claim_report: reported() });
    const state = await claimActions.reportPaymentClaimAction(null, form(REPORT));
    expect(state).toEqual({ status: 'ok', message: NO_PROOF_LINE });
    expect(log).toEqual(['payment_claim_report']);
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('a refused report stores no file', async () => {
    rpcReplies({ payment_claim_report: { error: { code: '42501', message: 'not_authorized' } } });
    const state = await claimActions.reportPaymentClaimAction(null, form(REPORT, pdf()));
    expect(state.status).toBe('error');
    expect(calls('payment_claim_proof_begin')).toEqual([]);
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });
});

const ATTACH = { [F.dealId]: DEAL, [F.claimId]: CLAIM, [F.requestId]: ATTACH_REQUEST };

describe('Attach proof', () => {
  it('begins, uploads and finishes with the form request id', async () => {
    rpcReplies({ payment_claim_proof_begin: begun(), payment_claim_proof_finish: finished('stored') });
    const state = await claimActions.attachClaimProofAction(null, form(ATTACH, pdf()));
    expect(state.status).toBe('ok');
    expect(log).toEqual(['payment_claim_proof_begin', 'admin', 'upload', 'payment_claim_proof_finish:true']);
    expect(calls('payment_claim_proof_begin')[0]).toMatchObject({ p_claim_id: CLAIM, p_request_id: ATTACH_REQUEST });
  });

  it('a wrong file never reaches the database', async () => {
    rpcReplies({});
    const state = await claimActions.attachClaimProofAction(null, form(ATTACH, new Blob(['synthetic'], { type: 'text/plain' }), 'x.txt'));
    expect(state).toEqual({ status: 'error', code: 'invalid_input', message: CLAIM_PROOF_TEXT.fileRefused, fieldErrors: { [F.claimProofFile]: CLAIM_PROOF_TEXT.fileRefused } });
    expect(rpc).not.toHaveBeenCalled();
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('a fourth file and a handled payment say why, with no Storage call', async () => {
    rpcReplies({ payment_claim_proof_begin: { error: { code: '22023', message: 'evidence_rejected' } } });
    expect(await claimActions.attachClaimProofAction(null, form(ATTACH, pdf()))).toEqual({ status: 'error', code: 'evidence_rejected', message: CLAIM_PROOF_TEXT.tooMany });
    rpcReplies({ payment_claim_proof_begin: { error: { code: '55000', message: 'wrong_state' } } });
    expect(await claimActions.attachClaimProofAction(null, form(ATTACH, pdf()))).toEqual({ status: 'error', code: 'wrong_state', message: CLAIM_PROOF_TEXT.handled });
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('each limit has its own words: 3 stored files, 20 rows of any status (review)', async () => {
    rpcReplies({ payment_claim_proof_begin: { error: { code: '22023', message: 'evidence_rejected', hint: 'stored_limit' } } });
    expect(await claimActions.attachClaimProofAction(null, form(ATTACH, pdf()))).toEqual({ status: 'error', code: 'evidence_rejected', message: CLAIM_PROOF_TEXT.tooMany });
    rpcReplies({ payment_claim_proof_begin: { error: { code: '22023', message: 'evidence_rejected', hint: 'row_limit' } } });
    expect(await claimActions.attachClaimProofAction(null, form(ATTACH, pdf()))).toEqual({ status: 'error', code: 'evidence_rejected', message: CLAIM_PROOF_TEXT.tooManyAttempts });
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('removed while uploading: the finish says removed and the object is deleted (review)', async () => {
    rpcReplies({ payment_claim_proof_begin: begun(), payment_claim_proof_finish: { data: { proofId: PROOF, status: 'removed' } } });
    const state = await claimActions.attachClaimProofAction(null, form(ATTACH, pdf()));
    expect(state).toEqual({ status: 'error', code: 'upload_failed', message: CLAIM_PROOF_TEXT.removedWhileUploading });
    expect(log).toEqual(['payment_claim_proof_begin', 'admin', 'upload', 'payment_claim_proof_finish:true', 'admin', 'storage.remove']);
    expect(remove).toHaveBeenCalledWith('finance-evidence', [PATH]);
  });

  it('refused at the finish (handled meanwhile, or 3 stored by parallel uploads): object deleted, the reason said (review)', async () => {
    rpcReplies({ payment_claim_proof_begin: begun(), payment_claim_proof_finish: { data: { proofId: PROOF, status: 'failed', reason: 'wrong_state' } } });
    expect(await claimActions.attachClaimProofAction(null, form(ATTACH, pdf()))).toEqual({ status: 'error', code: 'wrong_state', message: CLAIM_PROOF_TEXT.handled });
    expect(log.at(-1)).toBe('storage.remove');
    log.length = 0;
    rpcReplies({ payment_claim_proof_begin: begun(), payment_claim_proof_finish: { data: { proofId: PROOF, status: 'failed', reason: 'stored_limit' } } });
    expect(await claimActions.attachClaimProofAction(null, form(ATTACH, pdf()))).toEqual({ status: 'error', code: 'evidence_rejected', message: CLAIM_PROOF_TEXT.tooMany });
    expect(log.at(-1)).toBe('storage.remove');
  });

  it('a failed upload marks the row failed and says so', async () => {
    upload.mockImplementation(async () => {
      log.push('upload');
      return { data: null, error: { message: 'synthetic storage error' } };
    });
    rpcReplies({ payment_claim_proof_begin: begun(), payment_claim_proof_finish: finished('failed') });
    const state = await claimActions.attachClaimProofAction(null, form(ATTACH, pdf()));
    expect(state).toMatchObject({ status: 'error', code: 'upload_failed' });
    expect(log.at(-1)).toBe('payment_claim_proof_finish:false');
  });
});

describe('Remove proof', () => {
  it('removes the row first, then the Storage object', async () => {
    rpcReplies({ payment_claim_proof_remove: { data: { proofId: PROOF, status: 'removed', objectPath: PATH } } });
    const state = await claimActions.removeClaimProofAction(null, form({ [F.proofId]: PROOF, [F.dealId]: DEAL }));
    expect(state.status).toBe('ok');
    expect(log).toEqual(['payment_claim_proof_remove', 'admin', 'storage.remove']);
    expect(remove).toHaveBeenCalledWith('finance-evidence', [PATH]);
  });

  it('already removed: ok, nothing to delete', async () => {
    rpcReplies({ payment_claim_proof_remove: { data: { proofId: PROOF, status: 'removed', objectPath: null } } });
    expect((await claimActions.removeClaimProofAction(null, form({ [F.proofId]: PROOF }))).status).toBe('ok');
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('after Accounts handled the payment: the handled words, no Storage call', async () => {
    rpcReplies({ payment_claim_proof_remove: { error: { code: '55000', message: 'wrong_state' } } });
    expect(await claimActions.removeClaimProofAction(null, form({ [F.proofId]: PROOF }))).toEqual({ status: 'error', code: 'wrong_state', message: CLAIM_PROOF_TEXT.handled });
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('an out-of-date form calls nothing', async () => {
    rpcReplies({});
    expect((await claimActions.removeClaimProofAction(null, form({ [F.proofId]: 'x' }))).status).toBe('error');
    expect(rpc).not.toHaveBeenCalled();
  });
});
