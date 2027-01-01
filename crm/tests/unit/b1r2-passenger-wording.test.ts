import { beforeEach, describe, expect, it, vi } from 'vitest';
import { travellerIdentitySave, travellerIdProofBegin } from '@/modules/fulfilment/b11-commands';
import { parseIdProofUploadForm, parseTravellerIdentityForm } from '@/modules/fulfilment/b11-forms';
import { BOOK_RELIABILITY_TEXT, ERROR_TEXT, ID_PROOF_TEXT } from '@/modules/fulfilment/contracts';
import { VISA_ERROR_TEXT, VISA_TEXT } from '@/modules/visa/contracts';

/**
 * Batch 1 release 2: the words staff read when Sales renames or removes a
 * passenger in a fix or a change, and the two refusals that carry their own
 * sentence (Remove on an accepted ID file; a Visa row Save while the name is
 * being changed), and the name a Details save and an ID upload carry. Fake RPC client, synthetic ids only.
 */

const gate = vi.fn();
const rpc = vi.fn();
const revalidatePath = vi.fn();
const refresh = vi.fn();

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => gate(), staffForAction: () => gate(), SESSION_ENDED: Symbol('session_ended') }));
vi.mock('next/cache', () => ({ revalidatePath: (p: string) => revalidatePath(p), refresh: () => refresh() }));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => ({}) }));

const { removeTravellerIdProofAction, uploadTravellerIdProofAction } = await import('@/modules/fulfilment/server/id-proof-actions');
const { saveBookingIdentityAction } = await import('@/modules/fulfilment/server/book-form-actions');
const { saveVisaRowAction } = await import('@/modules/visa/server/actions');

const DEAL = 'd0000000-0000-4000-8000-000000000001';
const FILE = 'f0000000-0000-4000-8000-000000000001';
const TASK = '22222222-2222-4222-8222-222222222222';
const APP = '55555555-5555-4555-8555-555555555555';
const REQ = '77777777-7777-4777-8777-777777777777';

const post = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
};
const refuse = (error: { code: string; message: string; hint?: string }) => rpc.mockResolvedValue({ data: null, error });

beforeEach(() => {
  vi.clearAllMocks();
  gate.mockResolvedValue({ userId: DEAL, supabase: { rpc } });
});

describe('the nine sentences', () => {
  const SENTENCES: Array<[string, string, string]> = [
    ['renameRevisingTitle', BOOK_RELIABILITY_TEXT.renameRevisingTitle, "Change this passenger's name?"],
    [
      'renameInChange',
      BOOK_RELIABILITY_TEXT.renameInChange,
      "Changing this name replaces this passenger's ID files when the change is approved. An ID you already attached in this change is removed now. Attach the new ID before you send it. If this is a different person, change their passport details too. If you withdraw the change, nothing changes.",
    ],
    [
      'renameInFix',
      BOOK_RELIABILITY_TEXT.renameInFix,
      "Changing this name replaces this passenger's ID files when you submit the fix. An ID you already attached in this fix is removed now. Attach the new ID before you submit. If this is a different person, change their passport details too. If you discard the fix, nothing changes.",
    ],
    [
      'removeInChange',
      BOOK_RELIABILITY_TEXT.removeInChange,
      'If this passenger is on the accepted booking, they stay on it until the change is approved. To undo this, withdraw the change. If you add the person again later, they get a new number, and their ID, passport details and visa papers must be entered again.',
    ],
    [
      'removeInFix',
      BOOK_RELIABILITY_TEXT.removeInFix,
      'If this passenger is on the accepted booking, they stay on it until you submit the fix. To undo this, discard the fix. If you add the person again later, they get a new number, and their ID, passport details and visa papers must be entered again.',
    ],
    [
      'replacedWhenApproved',
      ID_PROOF_TEXT.replacedWhenApproved,
      'Any ID files of the accepted booking stay until this is approved or submitted. An ID attached before the name changed was removed. Attach the new ID for {name}.',
    ],
    [
      'acceptedFileKept',
      ID_PROOF_TEXT.acceptedFileKept,
      'This ID file belongs to the accepted booking. It stays until this is approved or submitted. Attach the new ID here; you can remove the old one afterwards. Nothing was removed.',
    ],
    [
      'passengerNameChange',
      VISA_TEXT.passengerNameChange,
      "Sales is changing this passenger's name or has taken them off the booking. Nothing on this row was saved. Put the earlier passport number back and save the rest. Save the new number after Sales has finished.",
    ],
    [
      'passengerChanged',
      BOOK_RELIABILITY_TEXT.passengerChanged,
      'This passenger was changed or removed after the page loaded. Nothing was saved. Reload the page and check the passenger before you save again.',
    ],
  ];

  it.each(SENTENCES)('%s is the approved wording', (_name, text, approved) => {
    expect(text).toBe(approved);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });
});

describe('Remove on an ID file', () => {
  const remove = () => removeTravellerIdProofAction(null, post({ dealId: DEAL, fileId: FILE, fileRowVersion: '1' }));

  it('a file of the accepted booking: its own sentence, and the page is not refreshed', async () => {
    refuse({ code: '55000', message: 'traveller_identity_locked', hint: 'accepted_file' });
    expect(await remove()).toEqual({ ok: false, code: 'traveller_identity_locked', message: ID_PROOF_TEXT.acceptedFileKept });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    ['the same refusal without the hint', { code: '55000', message: 'traveller_identity_locked' }, 'traveller_identity_locked', ERROR_TEXT.traveller_identity_locked],
    ['the same refusal with another hint', { code: '55000', message: 'traveller_identity_locked', hint: 'change_draft' }, 'traveller_identity_locked', ERROR_TEXT.traveller_identity_locked],
    ['another refusal with the hint', { code: '55000', message: 'wrong_state', hint: 'accepted_file' }, 'wrong_state', ERROR_TEXT.wrong_state],
    ['not allowed', { code: '42501', message: 'not_authorized' }, 'not_authorized', ERROR_TEXT.not_authorized],
    ['a Deal removed in Bitrix', { code: '55000', message: 'deal_removed' }, 'deal_removed', ID_PROOF_TEXT.dealRemoved],
  ])('%s keeps its earlier sentence', async (_name, error, code, message) => {
    refuse(error);
    expect(await remove()).toMatchObject({ ok: false, code, message });
  });
});

describe('Save on a Visa row', () => {
  const save = () =>
    saveVisaRowAction(null, post({ taskId: TASK, dealId: DEAL, applicationId: APP, expectedRowVersion: '3', requestId: REQ, passportNumber: 'SYN123456' }));

  it('while Sales is changing the name: its own sentence, and the page is not refreshed, so the typed number stays', async () => {
    refuse({ code: '55000', message: 'wrong_state', hint: 'passenger_name_change' });
    expect(await save()).toEqual({ ok: false, code: 'wrong_state', message: VISA_TEXT.passengerNameChange });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('the same refusal without the hint keeps its earlier sentence and refreshes the page', async () => {
    refuse({ code: '55000', message: 'wrong_state' });
    expect(await save()).toEqual({ ok: false, code: 'wrong_state', message: VISA_ERROR_TEXT.wrong_state });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe('the name of the passenger the form showed', () => {
  const NAME = 'Synthetic Other Person';
  const client = { rpc };
  const identity = { dealId: DEAL, seq: 2, expectedRowVersion: 0, fields: { dateOfBirth: null, nationality: null, passportNumber: null, passportExpiry: null } };
  const upload = { dealId: DEAL, travellerSeq: 2, requestId: REQ, consent: true as const, fileName: 'synthetic.pdf', mime: 'application/pdf' as const, sizeBytes: 10, sha256: 'a'.repeat(64) };
  const begun = { fileId: FILE, status: 'stored', outcome: 'existing', rowVersion: 2, objectPath: null };
  const COMMANDS = [
    ['traveller_identity_save', (shownName?: string | null) => travellerIdentitySave(client, { ...identity, shownName }), { seq: 2, rowVersion: 1 }],
    ['traveller_id_proof_begin', (shownName?: string | null) => travellerIdProofBegin(client, { ...upload, shownName }), begun],
  ] as const;

  it.each(COMMANDS)('%s: sent when there is a name, left out when there is none', async (fn, call, data) => {
    rpc.mockResolvedValue({ data, error: null });
    await call(NAME);
    expect(rpc).toHaveBeenLastCalledWith(fn, expect.objectContaining({ p_shown_name: NAME }));
    for (const none of [null, undefined]) {
      await call(none);
      expect(rpc.mock.lastCall![1]).not.toHaveProperty('p_shown_name');
    }
    expect(rpc).toHaveBeenCalledTimes(3);
  });

  it.each(COMMANDS)('%s: one more call without the name on a database that lacks the longer signature', async (_fn, call, data) => {
    for (const code of ['PGRST202', '42883']) {
      rpc.mockReset();
      rpc.mockResolvedValueOnce({ data: null, error: { code, message: 'function not found' } }).mockResolvedValueOnce({ data, error: null });
      await call(NAME);
      expect(rpc).toHaveBeenCalledTimes(2);
      const [first, second] = rpc.mock.calls.map((c) => c[1] as Record<string, unknown>);
      expect(first).toEqual({ ...second, p_shown_name: NAME });
      expect(second).not.toHaveProperty('p_shown_name');
    }
  });

  it.each(COMMANDS)('%s: a refusal is not sent again', async (_fn, call) => {
    refuse({ code: 'P0002', message: 'not_found' });
    await expect(call(NAME)).rejects.toMatchObject({ code: 'not_found' });
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('the forms read it trimmed; none, blank or longer than 120 characters is no name and no field error', () => {
    const read = (shownName?: string) => {
      const extra: Record<string, string> = shownName === undefined ? {} : { shownName };
      return [
        parseTravellerIdentityForm(post({ dealId: DEAL, seq: '2', identityRowVersion: '0', ...extra })),
        parseIdProofUploadForm(post({ dealId: DEAL, travellerSeq: '2', requestId: REQ, consent: 'on', ...extra })),
      ].map((r) => (r.ok ? (r.value.shownName ?? null) : r.fields));
    };
    expect(read(`  ${NAME} `)).toEqual([NAME, NAME]);
    expect(read('x'.repeat(120))).toEqual(['x'.repeat(120), 'x'.repeat(120)]);
    for (const none of [undefined, '', '   ', 'x'.repeat(121)]) expect(read(none)).toEqual([null, null]);
  });

  it('Details save for a passenger who is no longer that person: its own sentence', async () => {
    refuse({ code: 'P0002', message: 'not_found' });
    const saved = await saveBookingIdentityAction(null, post({ dealId: DEAL, seq: '2', identityRowVersion: '0', nationality: 'Indian', shownName: NAME }));
    expect(saved).toEqual({ ok: false, code: 'not_found', message: BOOK_RELIABILITY_TEXT.passengerChanged });
    expect(rpc).toHaveBeenLastCalledWith('traveller_identity_save', expect.objectContaining({ p_seq: 2, p_shown_name: NAME }));
  });

  it('ID upload for a passenger who is no longer that person: the sentence it already had', async () => {
    refuse({ code: 'P0002', message: 'not_found' });
    const fd = post({ dealId: DEAL, travellerSeq: '2', requestId: REQ, consent: 'on', shownName: NAME });
    fd.set('file', new File([new TextEncoder().encode('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')], 'synthetic.pdf', { type: 'application/pdf' }));
    expect(await uploadTravellerIdProofAction(null, fd)).toEqual({ ok: false, code: 'not_found', message: ID_PROOF_TEXT.travellerChanged });
    expect(rpc).toHaveBeenLastCalledWith('traveller_id_proof_begin', expect.objectContaining({ p_seq: 2, p_shown_name: NAME }));
  });
});
