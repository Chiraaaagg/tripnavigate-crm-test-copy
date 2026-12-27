import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CASH_PROOF_TEXT } from '@/modules/finance/contracts';
import { FINANCE_FIELD as F, istToday } from '@/modules/finance/forms';

/**
 * Declutter review 1 R1-02 (owner decision 4 Dec 2026): with receipt_one_person On, "Record receipt" records and
 * checks in one step, and a cash receipt needs proof, a file or a payment reference. These tests drive the two
 * server actions (Record receipt, and Record receipt for a reported payment) with a fake RPC client and a fake
 * proof store:
 *   - a cash proof file that does not upload is never recorded alone: without a reference nothing is recorded
 *     and the file field says why; with a reference the one-step command runs without the file and the
 *     reference is the proof (reference_only); a retry of that form replays the same request;
 *   - bank transfer, UPI and cheque keep their fallback (recorded alone, Verify later);
 *   - refusals of the one-step command with a hint (evidence_required/proof, invalid_input/reference) go on
 *     their field with the cash words (checkedReceiptFieldRefusal).
 * Synthetic ids only.
 */

const requireStaff = vi.fn();
const rpc = vi.fn();
const storeFinanceEvidence = vi.fn();
const discardFinanceEvidence = vi.fn();
const loadDcAccountsSwitches = vi.fn();

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff(), staffForAction: () => requireStaff(), SESSION_ENDED: Symbol('session_ended') }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), refresh: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => ({}) }));
vi.mock('@/lib/hidden-gate', () => ({ refuseIfHidden: vi.fn(async () => null), assertAreaOpen: vi.fn() }));
vi.mock('@/app/app/accounts/deals/[id]/dc-switches', () => ({ loadDcAccountsSwitches: (...args: unknown[]) => loadDcAccountsSwitches(...args) }));
vi.mock('@/modules/finance/server/evidence', () => ({
  storeFinanceEvidence: (...args: unknown[]) => storeFinanceEvidence(...args),
  discardFinanceEvidence: (...args: unknown[]) => discardFinanceEvidence(...args),
}));

const actions = await import('@/modules/finance/server/actions');
const claimActions = await import('@/modules/finance/server/claim-actions');

const USER = 'a0000000-0000-4000-8000-000000000001';
const DEAL = 'd0000000-0000-4000-8000-000000000001';
const BRANCH = 'b0000000-0000-4000-8000-000000000001';
const CLAIM = '88888888-8888-4888-8888-888888888888';
const REQUEST = '77777777-7777-4777-8777-777777777777';
const RECEIPT = 'e0000000-0000-4000-8000-000000000001';
const PROOF = 'f0000000-0000-4000-8000-000000000001';
const DEST = 'c0000000-0000-4000-8000-000000000001';

const CASH = {
  [F.dealId]: DEAL,
  [F.requestId]: REQUEST,
  [F.mode]: 'cash',
  [F.amountRupees]: '1,500',
  [F.receivedOn]: istToday(),
  [F.branchId]: BRANCH,
  [F.collectorUserId]: USER,
  [F.payerName]: 'Synthetic Cash Payer',
  [F.payerPan]: 'ABCDE1234F',
};

function form(fields: Record<string, string>, file = true): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  if (file) fd.append(F.file, new Blob(['%PDF-1.4 synthetic proof'], { type: 'application/pdf' }), 'cash-proof.pdf');
  return fd;
}

type Reply = { data?: unknown; error?: { code: string; message: string; hint?: string } };
function rpcReplies(map: Record<string, Reply>) {
  rpc.mockImplementation(async (fn: string) => {
    const reply = map[fn];
    if (!reply) throw new Error(`unexpected rpc ${fn}`);
    return { data: reply.data ?? null, error: reply.error ?? null };
  });
}
const calls = (fn: string) => rpc.mock.calls.filter(([name]) => name === fn).map(([, args]) => args as Record<string, unknown>);
const checked = (outcome: 'created' | 'existing' = 'created') =>
  ({ data: { outcome, id: RECEIPT, receiptId: RECEIPT, receiptNo: 'R-2026-12-000001', status: 'verified' } });

beforeEach(() => {
  vi.clearAllMocks();
  requireStaff.mockResolvedValue({ userId: USER, supabase: { rpc }, access: { userId: USER, memberships: [], rolePermissions: [], grants: [] } });
  loadDcAccountsSwitches.mockResolvedValue({ packageSingleApproval: true, receiptOnePerson: true });
});

const CHECKED_LINE = 'Receipt R-2026-12-000001 recorded and checked. It counts as customer money.';
const CLAIM_LINE = 'Receipt R-2026-12-000001 recorded from the claim and checked. It counts as customer money.';

describe('Record receipt (one step): a cash proof file that does not upload', () => {
  it('without a reference: nothing is recorded and the file field says why', async () => {
    storeFinanceEvidence.mockResolvedValue({ ok: false, code: 'upload_failed' });
    rpcReplies({});
    const state = await actions.recordCheckedReceiptAction(null, form(CASH));
    expect(state).toEqual({ status: 'error', code: 'upload_failed', message: CASH_PROOF_TEXT.uploadFailed, fieldErrors: { [F.file]: CASH_PROOF_TEXT.uploadFailed } });
    expect(storeFinanceEvidence).toHaveBeenCalledTimes(1);
    expect(storeFinanceEvidence.mock.calls[0]![1]).toMatchObject({ targetType: 'deal', targetId: DEAL, kind: 'bank_proof' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('with a reference: checked in one step without the file, the reference is the proof; a retry replays it', async () => {
    storeFinanceEvidence.mockResolvedValue({ ok: false, code: 'upload_failed' });
    rpcReplies({ dc_receipt_record_checked: checked() });
    const fields = { ...CASH, [F.reference]: 'CASH-0001' };
    const first = await actions.recordCheckedReceiptAction(null, form(fields));
    expect(first).toEqual({ status: 'ok', message: `${CHECKED_LINE} ${CASH_PROOF_TEXT.referenceOnly}` });
    expect(calls('receipt_record')).toEqual([]);
    expect(calls('dc_receipt_record_checked')).toEqual([
      { p_deal_id: DEAL, p_fields: expect.objectContaining({ mode: 'cash', reference: 'CASH-0001', proofEvidenceId: null }), p_request_id: REQUEST },
    ]);
    // The same form sent again (same request id): the command replays it, nothing new is recorded.
    rpcReplies({ dc_receipt_record_checked: checked('existing') });
    const again = await actions.recordCheckedReceiptAction(null, form(fields));
    expect(again).toEqual({ status: 'ok', message: `${CHECKED_LINE} ${CASH_PROOF_TEXT.referenceOnly} (already recorded; nothing changed)` });
    expect(calls('dc_receipt_record_checked').map((a) => a.p_request_id)).toEqual([REQUEST, REQUEST]);
    expect(discardFinanceEvidence).not.toHaveBeenCalled();
  });

  it('a stored cash proof file is linked by the one-step command (reference optional)', async () => {
    storeFinanceEvidence.mockResolvedValue({ ok: true, evidenceId: PROOF });
    rpcReplies({ dc_receipt_record_checked: checked() });
    const state = await actions.recordCheckedReceiptAction(null, form(CASH));
    expect(state).toEqual({ status: 'ok', message: CHECKED_LINE });
    expect(calls('dc_receipt_record_checked')[0]!.p_fields).toMatchObject({ mode: 'cash', reference: null, proofEvidenceId: PROOF });
  });

  it('cash with a reference and no file: no upload, the command gets the reference', async () => {
    rpcReplies({ dc_receipt_record_checked: checked() });
    const state = await actions.recordCheckedReceiptAction(null, form({ ...CASH, [F.reference]: 'CASH-0002' }, false));
    expect(state).toEqual({ status: 'ok', message: CHECKED_LINE });
    expect(storeFinanceEvidence).not.toHaveBeenCalled();
    expect(calls('dc_receipt_record_checked')[0]!.p_fields).toMatchObject({ reference: 'CASH-0002', proofEvidenceId: null });
  });

  it('cash with neither a file nor a reference is refused on the form, before any call', async () => {
    const state = await actions.recordCheckedReceiptAction(null, form(CASH, false));
    expect(state).toMatchObject({ status: 'error', fieldErrors: { [F.file]: CASH_PROOF_TEXT.rule } });
    expect(storeFinanceEvidence).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('bank transfer keeps its fallback: recorded alone, Verify later', async () => {
    storeFinanceEvidence.mockResolvedValue({ ok: false, code: 'upload_failed' });
    rpcReplies({ receipt_record: { data: { outcome: 'created', id: RECEIPT, receiptNo: 'R-2026-12-000001', status: 'recorded' } } });
    const bank = { ...CASH, [F.mode]: 'bank_transfer', [F.reference]: 'UTR-123456', [F.destinationVersionId]: DEST, [F.collectorUserId]: '' };
    const state = await actions.recordCheckedReceiptAction(null, form(bank));
    expect(state).toMatchObject({ status: 'ok', code: 'upload_failed' });
    expect(calls('receipt_record')).toHaveLength(1);
    expect(calls('dc_receipt_record_checked')).toEqual([]);
  });
});

describe('Record receipt (one step): refusals with a hint go on their field (checkedReceiptFieldRefusal)', () => {
  it('evidence_required with hint proof: the file field, with the cash words', async () => {
    rpcReplies({ dc_receipt_record_checked: { error: { code: '55000', message: 'evidence_required', hint: 'proof' } } });
    const state = await actions.recordCheckedReceiptAction(null, form({ ...CASH, [F.reference]: 'CASH-0003' }, false));
    expect(state).toEqual({ status: 'error', code: 'evidence_required', message: CASH_PROOF_TEXT.rule, fieldErrors: { [F.file]: CASH_PROOF_TEXT.rule } });
  });

  it('invalid_input with hint reference: the reference field; an unused stored proof is freed', async () => {
    storeFinanceEvidence.mockResolvedValue({ ok: true, evidenceId: PROOF });
    rpcReplies({ dc_receipt_record_checked: { error: { code: '22023', message: 'invalid_input', hint: 'reference' } } });
    const state = await actions.recordCheckedReceiptAction(null, form({ ...CASH, [F.reference]: 'CASH-0004' }));
    expect(state).toEqual({ status: 'error', code: 'invalid_input', message: CASH_PROOF_TEXT.reference, fieldErrors: { [F.reference]: CASH_PROOF_TEXT.reference } });
    expect(discardFinanceEvidence).toHaveBeenCalledTimes(1);
    expect(discardFinanceEvidence.mock.calls[0]![1]).toBe(PROOF);
  });
});

describe('Record receipt for a reported payment (one step): the same cash rules', () => {
  const FROM_CLAIM = { ...CASH, [F.claimId]: CLAIM };

  it('a failed upload without a reference records nothing', async () => {
    storeFinanceEvidence.mockResolvedValue({ ok: false, code: 'upload_failed' });
    rpcReplies({});
    const state = await claimActions.recordCheckedReceiptFromClaimAction(null, form(FROM_CLAIM));
    expect(state).toEqual({ status: 'error', code: 'upload_failed', message: CASH_PROOF_TEXT.uploadFailed, fieldErrors: { [F.file]: CASH_PROOF_TEXT.uploadFailed } });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a failed upload with a reference: checked from the claim with the reference as the proof; a retry replays it', async () => {
    storeFinanceEvidence.mockResolvedValue({ ok: false, code: 'upload_failed' });
    rpcReplies({ dc_receipt_record_checked_from_claim: checked() });
    const fields = { ...FROM_CLAIM, [F.reference]: 'CASH-0005' };
    const first = await claimActions.recordCheckedReceiptFromClaimAction(null, form(fields));
    expect(first).toEqual({ status: 'ok', message: `${CLAIM_LINE} ${CASH_PROOF_TEXT.referenceOnly}` });
    expect(calls('receipt_record_from_claim')).toEqual([]);
    expect(calls('dc_receipt_record_checked_from_claim')).toEqual([
      { p_claim_id: CLAIM, p_fields: expect.objectContaining({ mode: 'cash', reference: 'CASH-0005', proofEvidenceId: null }), p_request_id: REQUEST },
    ]);
    rpcReplies({ dc_receipt_record_checked_from_claim: checked('existing') });
    const again = await claimActions.recordCheckedReceiptFromClaimAction(null, form(fields));
    expect(again).toEqual({ status: 'ok', message: `${CLAIM_LINE} ${CASH_PROOF_TEXT.referenceOnly} (already recorded; nothing changed)` });
    expect(calls('dc_receipt_record_checked_from_claim').map((a) => a.p_request_id)).toEqual([REQUEST, REQUEST]);
  });

  it('evidence_required with hint proof goes on the file field', async () => {
    rpcReplies({ dc_receipt_record_checked_from_claim: { error: { code: '55000', message: 'evidence_required', hint: 'proof' } } });
    const state = await claimActions.recordCheckedReceiptFromClaimAction(null, form({ ...FROM_CLAIM, [F.reference]: 'CASH-0006' }, false));
    expect(state).toEqual({ status: 'error', code: 'evidence_required', message: CASH_PROOF_TEXT.rule, fieldErrors: { [F.file]: CASH_PROOF_TEXT.rule } });
  });
});

// Review 3 R3-01 / R3-06: "Record a correction" (recordReceiptAction) of a cash receipt while receipt_one_person is
// On goes through the one-step command with its proof and the corrected receipt; switch Off keeps the old step.
describe('Record a correction (recordReceiptAction) of a cash receipt', () => {
  const CORRECTED = 'e0000000-0000-4000-8000-000000000002';
  const CORRECTION = { ...CASH, [F.correctsReceiptId]: CORRECTED };

  it('switch On: recorded and checked in one step with the reference and correctsReceiptId; never the old step', async () => {
    rpcReplies({ dc_receipt_record_checked: checked() });
    const state = await actions.recordReceiptAction(null, form({ ...CORRECTION, [F.reference]: 'CASH-0007' }, false));
    expect(state).toMatchObject({ status: 'ok' });
    expect(calls('receipt_record')).toEqual([]);
    expect(calls('dc_receipt_record_checked')[0]!.p_fields).toMatchObject({ mode: 'cash', reference: 'CASH-0007', correctsReceiptId: CORRECTED, proofEvidenceId: null });
  });

  it('switch On: a cash correction without a file or a reference is refused on the form, before any call', async () => {
    const state = await actions.recordReceiptAction(null, form(CORRECTION, false));
    expect(state).toMatchObject({ status: 'error', fieldErrors: { [F.file]: CASH_PROOF_TEXT.rule } });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('switch Off: the old record step, no reference sent (checked later with Verify by another person)', async () => {
    loadDcAccountsSwitches.mockResolvedValue({ packageSingleApproval: false, receiptOnePerson: false });
    rpcReplies({ receipt_record: { data: { outcome: 'created', id: RECEIPT, receiptNo: 'R-2026-12-000002', status: 'recorded' } } });
    const state = await actions.recordReceiptAction(null, form(CORRECTION, false));
    expect(state).toMatchObject({ status: 'ok' });
    expect(calls('dc_receipt_record_checked')).toEqual([]);
    expect(calls('receipt_record')[0]!.p_fields).toMatchObject({ mode: 'cash', reference: null, correctsReceiptId: CORRECTED });
  });
});
