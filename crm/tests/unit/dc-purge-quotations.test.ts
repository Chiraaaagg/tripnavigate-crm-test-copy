import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Declutter release step 9: the quotation purge page's server action and
 * calls (src/modules/maintenance). Guards first, in order: Super Admin on the
 * server, the reason, the typed words; only then the real run under the
 * person's own session; only after it succeeded, the stored files through the
 * privileged storage client. Synthetic data only.
 */

const mocks = vi.hoisted(() => ({
  roles: ['super_admin'] as string[],
  rpc: vi.fn(),
  remove: vi.fn(),
  from: vi.fn(),
  adminClient: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('next/cache', () => ({ revalidatePath: (p: string) => mocks.revalidatePath(p) }));
vi.mock('@/modules/identity/server/session', () => ({
  requireStaff: async () => ({
    userId: 'u-synthetic',
    memberships: mocks.roles.map((roleCode) => ({ legalEntityId: 'e-synthetic', roleCode })),
    supabase: { rpc: (...a: unknown[]) => mocks.rpc(...a) },
  }),
}));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => mocks.adminClient() }));

import {
  PURGE_CONFIRM,
  PURGE_PATH,
  PURGE_PREVIEW_REASON,
  PURGE_REFUSAL_TEXT,
  PURGE_TEXT,
  STORAGE_BATCH,
  isNothingToDelete,
  purgeDoneText,
  type PurgeReply,
} from '@/modules/maintenance/purge';
import { previewPurge, purgeRefusalOf, removeStoredObjects } from '@/modules/maintenance/server/purge';
import { purgeQuotationsAction } from '@/modules/maintenance/server/purge-actions';
import { asRpcClient } from '@/modules/fulfilment/commands';

const REASON = 'Owner approved the purge on 3 Dec (synthetic)';

function reply(over: Partial<PurgeReply> = {}): PurgeReply {
  return {
    dryRun: false,
    quotations: 2,
    quotationVersions: 3,
    itineraries: 1,
    referralDrafts: 1,
    files: 3,
    bookingLinksCleared: 1,
    linkedBookings: [{ bookingVersionId: 'bv-1', dealId: 'd-1', dealReference: 'SYN-PRG-001', versionNo: 1, status: 'confirmed' }],
    storageObjects: [
      { bucket: 'quotation-evidence', path: 'syn/a.png' },
      { bucket: 'rendered-documents', path: 'syn/r1.pdf' },
      { bucket: 'rendered-documents', path: 'syn/r2.pdf' },
    ],
    ...over,
  };
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const idle = { status: 'idle' as const };
const good = () => form({ reason: REASON, confirm: PURGE_CONFIRM });

/** Storage that deletes every path it is given. */
function storageRemovesAll() {
  mocks.remove.mockImplementation(async (paths: string[]) => ({ data: paths.map((name) => ({ name })), error: null }));
  mocks.from.mockImplementation(() => ({ remove: (p: string[]) => mocks.remove(p) }));
  mocks.adminClient.mockImplementation(() => ({ storage: { from: (b: string) => mocks.from(b) } }));
}

beforeEach(() => {
  mocks.roles = ['super_admin'];
  mocks.rpc.mockReset();
  mocks.remove.mockReset();
  mocks.from.mockReset();
  mocks.adminClient.mockReset();
  mocks.revalidatePath.mockReset();
  storageRemovesAll();
});

describe('purgeQuotationsAction: guards before any call', () => {
  it('refuses a person who is not a Super Admin, before the database and storage', async () => {
    mocks.roles = ['accounts', 'manager'];
    const r = await purgeQuotationsAction(idle, good());
    expect(r.status).toBe('error');
    expect(r.message).toBe(PURGE_REFUSAL_TEXT.not_super_admin);
    expect(r.values).toEqual({ reason: REASON, confirm: PURGE_CONFIRM });
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.adminClient).not.toHaveBeenCalled();
  });

  it('refuses a reason shorter than 10 or longer than 300 characters (after trimming)', async () => {
    for (const reason of ['', '   short   ', 'x'.repeat(301)]) {
      const r = await purgeQuotationsAction(idle, form({ reason, confirm: PURGE_CONFIRM }));
      expect(r.message, reason.slice(0, 20)).toBe(PURGE_REFUSAL_TEXT.reason);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.adminClient).not.toHaveBeenCalled();
  });

  it('refuses words that are not exactly the confirmation text', async () => {
    for (const confirm of ['', 'delete quotations and itineraries', 'DELETE QUOTATIONS', `${PURGE_CONFIRM}.`]) {
      const r = await purgeQuotationsAction(idle, form({ reason: REASON, confirm }));
      expect(r.message, confirm).toBe(PURGE_REFUSAL_TEXT.confirm);
      expect(r.values?.confirm).toBe(confirm);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.adminClient).not.toHaveBeenCalled();
  });
});

describe('purgeQuotationsAction: the real run', () => {
  // Review 1 (R1-03, purge-actions.ts step 5): after the files are deleted, the ones now gone are marked done with a
  // second call under the same own session; the purge command itself still runs once.
  it('calls the command once under the own session with the exact words, the trimmed reason and p_dry_run false; then marks the deleted files done', async () => {
    mocks.rpc.mockResolvedValue({ data: reply(), error: null });
    const r = await purgeQuotationsAction(idle, form({ reason: `  ${REASON}  `, confirm: ` ${PURGE_CONFIRM} ` }));
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.rpc.mock.calls.filter((c) => c[0] === 'admin_purge_quotations')).toHaveLength(1);
    expect(mocks.rpc).toHaveBeenNthCalledWith(1, 'admin_purge_quotations', { p_confirm: PURGE_CONFIRM, p_reason: REASON, p_dry_run: false });
    expect(mocks.rpc).toHaveBeenNthCalledWith(2, 'admin_purge_quotation_files_done', { p_objects: reply().storageObjects });
    expect(mocks.rpc.mock.invocationCallOrder[1]!).toBeGreaterThan(mocks.remove.mock.invocationCallOrder.at(-1)!);
    expect(r.status).toBe('success');
    expect(r.done?.files).toEqual({ removed: 3, notFound: 0, failed: [] });
    expect(r.values).toEqual({ reason: '', confirm: '' });
    expect(mocks.revalidatePath).toHaveBeenCalledWith(PURGE_PATH);
  });

  it('deletes the returned files bucket by bucket with the privileged storage client, only after the run', async () => {
    mocks.rpc.mockResolvedValue({ data: reply(), error: null });
    await purgeQuotationsAction(idle, good());
    expect(mocks.adminClient).toHaveBeenCalledTimes(1);
    expect(mocks.from.mock.calls.map((c) => c[0])).toEqual(['quotation-evidence', 'rendered-documents']);
    expect(mocks.remove.mock.calls.map((c) => c[0])).toEqual([['syn/a.png'], ['syn/r1.pdf', 'syn/r2.pdf']]);
    expect(mocks.rpc.mock.invocationCallOrder[0]!).toBeLessThan(mocks.adminClient.mock.invocationCallOrder[0]!);
  });

  it('a refusal or failure of the command deletes no file and says nothing was deleted', async () => {
    const cases: Array<[{ code?: string; hint?: string }, keyof typeof PURGE_REFUSAL_TEXT]> = [
      [{ code: '42501' }, 'not_authorized'],
      [{ code: '22023', hint: 'confirm' }, 'confirm'],
      [{ code: '22023', hint: 'reason' }, 'reason'],
      [{ code: '55P03' }, 'busy'],
      // Review 1 R1-10: the purge has run and no stored file is pending (purge_done).
      [{ code: '55000' }, 'done'],
      [{ code: '42883' }, 'not_installed'],
      [{ code: 'PGRST202' }, 'not_installed'],
      [{ code: 'XX000' }, 'failed'],
    ];
    for (const [error, refusal] of cases) {
      mocks.rpc.mockResolvedValueOnce({ data: null, error: { ...error, message: 'database text never shown' } });
      const r = await purgeQuotationsAction(idle, good());
      expect(r.status, refusal).toBe('error');
      expect(r.message, refusal).toBe(PURGE_REFUSAL_TEXT[refusal]);
      expect(r.message).not.toContain('database text');
      expect(r.values, refusal).toEqual({ reason: REASON, confirm: PURGE_CONFIRM });
    }
    mocks.rpc.mockRejectedValueOnce(new Error('network'));
    expect((await purgeQuotationsAction(idle, good())).message).toBe(PURGE_REFUSAL_TEXT.failed);
    expect(mocks.adminClient).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('an unreadable reply, or a dry-run reply to a real run, deletes no file', async () => {
    for (const data of [null, { dryRun: false }, reply({ dryRun: true }), { ...reply(), storageObjects: [{ bucket: '', path: 'x' }] }]) {
      mocks.rpc.mockResolvedValueOnce({ data, error: null });
      const r = await purgeQuotationsAction(idle, good());
      expect(r.status).toBe('error');
      expect(r.message).toBe(PURGE_REFUSAL_TEXT.failed);
    }
    expect(mocks.adminClient).not.toHaveBeenCalled();
  });

  it('lists every file when the privileged client cannot start; the rows are reported as deleted', async () => {
    mocks.rpc.mockResolvedValue({ data: reply(), error: null });
    mocks.adminClient.mockImplementation(() => {
      throw new Error('SUPABASE_SECRET_KEY is not configured.');
    });
    const r = await purgeQuotationsAction(idle, good());
    expect(r.status).toBe('success');
    expect(r.done?.files.failed).toEqual(reply().storageObjects);
    // No file is gone, so none is marked done: they stay pending for the next press (R1-03).
    expect(mocks.rpc.mock.calls.map((c) => c[0])).toEqual(['admin_purge_quotations']);
    expect(r.message).toContain('0 of 3 stored files deleted.');
    expect(r.message).toContain('3 files could not be deleted');
  });
});

describe('removeStoredObjects', () => {
  const storage = { from: (b: string) => mocks.from(b) };

  it('sends at most STORAGE_BATCH paths per call and never the same path twice', async () => {
    const objects = Array.from({ length: STORAGE_BATCH + 50 }, (_, i) => ({ bucket: 'itinerary-sources', path: `syn/f-${i}.pdf` }));
    const r = await removeStoredObjects(storage, [...objects, objects[0]!]);
    expect(mocks.remove.mock.calls.map((c) => (c[0] as string[]).length)).toEqual([STORAGE_BATCH, 50]);
    expect(r).toEqual({ removed: STORAGE_BATCH + 50, notFound: 0, failed: [] });
  });

  it('a batch that errors or throws is listed as failed; a path storage did not return was already gone', async () => {
    mocks.from.mockImplementation((bucket: string) => ({
      remove: async (paths: string[]) => {
        if (bucket === 'quotation-evidence') return { data: null, error: { message: 'denied' } };
        if (bucket === 'itinerary-sources') throw new Error('timeout');
        return { data: [{ name: paths[0]! }], error: null };
      },
    }));
    const r = await removeStoredObjects(storage, [
      { bucket: 'quotation-evidence', path: 'syn/e.png' },
      { bucket: 'itinerary-sources', path: 'syn/s.pdf' },
      { bucket: 'rendered-documents', path: 'syn/r1.pdf' },
      { bucket: 'rendered-documents', path: 'syn/r2.pdf' },
    ]);
    expect(r.removed).toBe(1);
    expect(r.notFound).toBe(1);
    expect(r.failed).toEqual([
      { bucket: 'quotation-evidence', path: 'syn/e.png' },
      { bucket: 'itinerary-sources', path: 'syn/s.pdf' },
    ]);
  });
});

describe('the page dry run and the words', () => {
  it('previewPurge asks for a dry run with the words and the fixed reason, and refuses a real-run reply', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: reply({ dryRun: true }), error: null });
    const r = await previewPurge(asRpcClient({ rpc: (...a: unknown[]) => mocks.rpc(...a) }));
    expect(mocks.rpc).toHaveBeenCalledWith('admin_purge_quotations', { p_confirm: PURGE_CONFIRM, p_reason: PURGE_PREVIEW_REASON, p_dry_run: true });
    expect(r.linkedBookings).toHaveLength(1);
    expect(PURGE_PREVIEW_REASON.length).toBeGreaterThanOrEqual(10);
    mocks.rpc.mockResolvedValueOnce({ data: reply({ dryRun: false }), error: null });
    await expect(previewPurge(asRpcClient({ rpc: (...a: unknown[]) => mocks.rpc(...a) }))).rejects.toMatchObject({ refusal: 'failed' });
  });

  it('maps refusals without reading the database message', () => {
    expect(purgeRefusalOf({ code: '22023', hint: null, message: 'confirm' })).toBe('failed');
    expect(purgeRefusalOf({ code: '42501', message: 'anything' })).toBe('not_authorized');
  });

  it('counts zero means nothing to delete', () => {
    expect(isNothingToDelete(reply())).toBe(false);
    expect(isNothingToDelete({ quotations: 0, quotationVersions: 0, itineraries: 0, referralDrafts: 0, files: 0, bookingLinksCleared: 0 })).toBe(true);
  });

  it('the done line names rows, links and files; no screen word uses an em dash', () => {
    const line = purgeDoneText(reply(), { removed: 2, notFound: 1, failed: [] });
    expect(line).toBe('Deleted: 2 quotations, 3 quotation versions, 1 itinerary, 1 referral draft. 1 booking link to a quotation cleared. 2 of 3 stored files deleted. 1 file was already gone.');
    for (const text of [...Object.values(PURGE_TEXT), ...Object.values(PURGE_REFUSAL_TEXT), line]) expect(text).not.toContain('—');
  });
});
