import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, expectDbError } from '../helpers/db';
import { DEAL, DEAL2, OWNER, REASON, SALES_B, SUPER } from './b1-support';
import { accHelpers } from './acc-support';
import { batch3Helpers } from './batch3-support';

/**
 * Declutter review 1 fixes to migration 20261214000600_dc_quotation_purge_command
 * (edited in place, 4 December 2026):
 *
 *   - R1-01: only booking drafts lose their quotation link. A booking version
 *     that is not a draft keeps its link, and the quotation it points at is
 *     kept with its versions, itineraries, stored files and referral draft.
 *     The reply lists them under `kept`; the audit row keeps the old link
 *     values of every cleared draft. The flight kind of the deal is unchanged.
 *   - R1-03: the stored files to delete are saved in quotation_purge_files in
 *     the same transaction as the deletes (pending); the server marks each
 *     path done with admin_purge_quotation_files_done.
 *   - R1-10: after a real run the command never deletes again. A later real
 *     run hands back the pending files (retry) or is refused with purge_done
 *     once none are pending.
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

const h = batch3Helpers(() => db);
const attempt = accHelpers(() => db).attempt;
const { one, owner } = h;

const PURGE = 'select public.admin_purge_quotations($1, $2, $3) as r';
const DONE = 'select public.admin_purge_quotation_files_done($1::jsonb) as r';
const WORDS = 'DELETE QUOTATIONS AND ITINERARIES';

type StoredObject = { bucket: string; path: string };
type Kept = {
  quotations: number; quotationVersions: number; itineraries: number; referralDrafts: number; files: number;
  bookings: Array<{ bookingVersionId: string; dealId: string; dealReference: string; versionNo: number; status: string; quotationId: string }>;
};
type Purge = {
  dryRun: boolean; completed: boolean; retry: boolean; quotations: number; quotationVersions: number; itineraries: number;
  referralDrafts: number; files: number; bookingLinksCleared: number;
  linkedBookings: Array<{ bookingVersionId: string; dealId: string; dealReference: string; versionNo: number; status: string }>;
  storageObjects: StoredObject[]; kept: Kept;
};
const KEYS = ['bookingLinksCleared', 'completed', 'dryRun', 'files', 'itineraries', 'kept', 'linkedBookings', 'quotationVersions',
  'quotations', 'referralDrafts', 'retry', 'storageObjects'];

/** The refusal of a call: SQLSTATE, message and hint (the transaction stays usable). */
async function failure(actor: Actor, sql: string, params: unknown[]): Promise<{ code?: string; message?: string; hint?: string }> {
  const r = await attempt(actor, sql, params);
  if (r.ok) throw new Error('expected a database error, but the statement succeeded');
  return { code: r.code, message: r.error, hint: r.hint };
}

const n = async (sql: string, params: unknown[] = []) => Number((await owner<{ n: string }>(sql, params))[0]!.n);
const dealKind = async (deal: string) => (await owner<{ k: string | null }>('select authz.flight_deal_kind($1) as k', [deal]))[0]!.k;
const link = async (versionId: string) => (await owner<{ status: string; v: string | null; hash: string | null; tier: string | null }>(
  `select status, source_quotation_version_id::text as v, source_quotation_hash as hash, source_accepted_tier as tier
   from public.booking_versions where id = $1`, [versionId]))[0]!;
const pendingFiles = async () => owner<StoredObject & { status: string }>(
  `select bucket, object_path as path, status from public.quotation_purge_files order by bucket, object_path`);

/**
 * Two accepted referral quotations: A is the source of a confirmed booking on
 * DEAL, B the source of a booking draft on DEAL2 (owner SQL: the link a
 * converted quotation leaves). Plus a referral itinerary of its own.
 */
async function scene() {
  await h.referralSwitch(true);
  const keptQuote = await h.acceptedReferral();
  const goneQuote = await h.acceptedReferral();
  const itinerary = await h.standaloneItinerary();
  const ready = await h.readyHotel(OWNER, DEAL);
  await h.confirm(OWNER, ready.versionId, ready.hash);
  // Confirmed versions are immutable: owner SQL with the booking guards off.
  await owner('alter table public.booking_versions disable trigger user');
  await owner(
    `update public.booking_versions set source_quotation_version_id = $2, source_quotation_hash = $3, source_accepted_tier = 'quoted'
     where id = $1`, [ready.versionId, keptQuote.versionId, 'e'.repeat(64)]);
  await owner('alter table public.booking_versions enable trigger user');
  const draft = await h.openDraft(SALES_B, DEAL2);
  await owner(
    `update public.booking_versions set source_quotation_version_id = $2, source_quotation_hash = $3, source_accepted_tier = 'quoted'
     where id = $1`, [draft.versionId, goneQuote.versionId, 'f'.repeat(64)]);
  return { keptQuote, goneQuote, itinerary, confirmedId: ready.versionId, draftId: draft.versionId };
}

describe('admin_purge_quotations: kept quotations (R1-01)', () => {
  it('a confirmed booking keeps its link and its quotation; only the draft link is cleared; the audit row keeps the old link', async () => {
    await asOwner(db, async () => {
      const s = await scene();
      const kindBefore = await dealKind(DEAL);
      const [keptEv] = await owner<{ object_path: string }>(
        `select object_path from public.quotation_evidence where quotation_id = $1 and status <> 'removed'`, [s.keptQuote.quotationId]);
      const [goneEv] = await owner<{ object_path: string }>(
        `select object_path from public.quotation_evidence where quotation_id = $1 and status <> 'removed'`, [s.goneQuote.quotationId]);
      const allQuotations = await n('select count(*)::text as n from public.quotations');
      const keptVersions = await n('select count(*)::text as n from public.quotation_versions where quotation_id = $1', [s.keptQuote.quotationId]);

      const dry = await one<Purge>(SUPER, PURGE, [WORDS, REASON, true]);
      expect(Object.keys(dry).sort()).toEqual(KEYS);
      expect(dry).toMatchObject({ dryRun: true, completed: false, retry: false, quotations: allQuotations - 1, bookingLinksCleared: 1 });
      expect(dry.linkedBookings).toEqual([expect.objectContaining({ bookingVersionId: s.draftId, dealId: DEAL2, status: 'draft' })]);
      expect(dry.kept).toMatchObject({ quotations: 1, quotationVersions: keptVersions, referralDrafts: 1 });
      expect(dry.kept.files).toBeGreaterThanOrEqual(1);
      expect(dry.kept.bookings).toEqual([expect.objectContaining({
        bookingVersionId: s.confirmedId, dealId: DEAL, status: 'confirmed', quotationId: s.keptQuote.quotationId })]);
      expect(dry.storageObjects).toContainEqual({ bucket: 'quotation-evidence', path: goneEv!.object_path });
      expect(dry.storageObjects).not.toContainEqual({ bucket: 'quotation-evidence', path: keptEv!.object_path });
      expect(await n('select count(*)::text as n from public.quotation_purge_runs')).toBe(0);

      const done = await one<Purge>(SUPER, PURGE, [WORDS, REASON, false]);
      expect(done).toEqual({ ...dry, dryRun: false, completed: true });

      // The kept quotation stays whole; every other one is gone.
      expect((await owner<{ id: string }>('select id::text as id from public.quotations')).map((r) => r.id)).toEqual([s.keptQuote.quotationId]);
      expect(await n('select count(*)::text as n from public.quotation_versions where quotation_id = $1', [s.keptQuote.quotationId]))
        .toBe(keptVersions);
      expect(await n(`select count(*)::text as n from public.quotation_evidence where quotation_id = $1 and status <> 'removed'`,
        [s.keptQuote.quotationId])).toBe(1);
      expect((await owner<{ id: string }>('select id::text as id from public.referral_drafts')).map((r) => r.id))
        .toEqual([s.keptQuote.referralDraftId]);
      expect(await n('select count(*)::text as n from public.itinerary_documents where id = $1', [s.itinerary.documentId])).toBe(0);

      // The confirmed booking keeps its link; the draft loses it.
      expect(await link(s.confirmedId)).toEqual({ status: 'confirmed', v: s.keptQuote.versionId, hash: 'e'.repeat(64), tier: 'quoted' });
      expect(await link(s.draftId)).toEqual({ status: 'draft', v: null, hash: null, tier: null });
      expect(await dealKind(DEAL)).toBe(kindBefore);

      const [row] = await owner<{ details: Record<string, unknown> }>(
        `select details from public.audit_events where action = 'admin.quotations_purged' order by occurred_at desc, id desc limit 1`);
      expect(row!.details).toMatchObject({
        bookingLinksCleared: 1,
        bookingVersionIds: [s.draftId],
        clearedLinks: [{ bookingVersionId: s.draftId, quotationVersionId: s.goneQuote.versionId, quotationHash: 'f'.repeat(64), acceptedTier: 'quoted' }],
        keptBookingVersionIds: [s.confirmedId],
        kept: { quotations: 1, quotationVersions: keptVersions, referralDrafts: 1 },
      });
      expect(row!.details['kept']).not.toHaveProperty('bookings');
      expect(typeof row!.details['purgeRunId']).toBe('number');
      expect(row!.details).not.toHaveProperty('storageObjects');
    });
  });
});

describe('admin_purge_quotations: saved file list and later runs (R1-03, R1-10)', () => {
  it('saves the files pending with the deletes; marking them done empties the list; a later real run retries, then is refused', async () => {
    await asOwner(db, async () => {
      await scene();
      // The scene leaves one stored file to delete (the evidence of the quotation behind the
      // booking draft; the confirmed booking's quotation and its file are kept, and a new
      // referral itinerary has no stored file). A second accepted quotation adds a second file.
      const extra = await h.acceptedReferral();
      const paths = (await owner<{ path: string }>(
        `select e.object_path as path from public.quotation_evidence e
         join public.quotations q on q.id = e.quotation_id
         where e.status <> 'removed' and not exists (
           select 1 from public.booking_versions b join public.quotation_versions v on v.id = b.source_quotation_version_id
           where b.status <> 'draft' and v.quotation_id = q.id)
         order by 1`)).map((r) => r.path);
      expect(paths).toHaveLength(2);
      expect(paths).toContain((await owner<{ p: string }>(
        `select object_path as p from public.quotation_evidence where quotation_id = $1 and status <> 'removed'`, [extra.quotationId]))[0]!.p);
      const done = await one<Purge>(SUPER, PURGE, [WORDS, REASON, false]);
      expect(done.storageObjects).toEqual(paths.map((path) => ({ bucket: 'quotation-evidence', path })));
      expect(done.files).toBe(done.storageObjects.length);
      expect(await n('select count(*)::text as n from public.quotation_purge_runs')).toBe(1);
      expect(await pendingFiles()).toEqual(done.storageObjects.map((o) => ({ ...o, status: 'pending' })));

      // Nothing else is deleted by a second real run: it only hands back the pending files.
      const counts = await n(`select (select count(*) from public.quotations) + (select count(*) from public.referral_drafts)
                                     + (select count(*) from public.booking_versions) as n`);
      const audits = await h.auditCount();
      const retry = await one<Purge>(SUPER, PURGE, [WORDS, REASON, false]);
      expect(retry).toMatchObject({
        dryRun: false, completed: true, retry: true, quotations: 0, quotationVersions: 0, itineraries: 0, referralDrafts: 0,
        bookingLinksCleared: 0, linkedBookings: [], files: done.files, storageObjects: done.storageObjects,
      });
      expect(retry.kept.quotations).toBe(1);
      expect(await n(`select (select count(*) from public.quotations) + (select count(*) from public.referral_drafts)
                             + (select count(*) from public.booking_versions) as n`)).toBe(counts);
      expect(await h.auditCount()).toBe(audits);

      // Marking: first one file, then the rest (unknown and repeated paths count nothing).
      const [first, ...rest] = done.storageObjects;
      const removedBefore = await h.auditCount('admin.quotation_purge_files_removed');
      expect(await one(SUPER, DONE, [JSON.stringify([first, first, { bucket: 'quotation-evidence', path: 'no/such/file' }])]))
        .toEqual({ done: 1, pending: rest.length });
      expect(await h.auditCount('admin.quotation_purge_files_removed')).toBe(removedBefore + 1);
      const [audit] = await owner<{ actor: string; target_type: string; details: Record<string, unknown> }>(
        `select actor_user_id::text as actor, target_type, details from public.audit_events
         where action = 'admin.quotation_purge_files_removed' order by occurred_at desc, id desc limit 1`);
      expect(audit).toMatchObject({ actor: SUPER.userId, target_type: 'quotation_purge', details: { files: 1, pending: rest.length } });
      expect(Object.keys(audit!.details).sort()).toEqual(['entityIds', 'files', 'pending']);
      expect(await one(SUPER, DONE, [JSON.stringify([first])])).toEqual({ done: 0, pending: rest.length });
      expect(await h.auditCount('admin.quotation_purge_files_removed')).toBe(removedBefore + 1);

      const again = await one<Purge>(SUPER, PURGE, [WORDS, REASON, false]);
      expect(again).toMatchObject({ retry: true, files: rest.length, storageObjects: rest });

      expect(await one(SUPER, DONE, [JSON.stringify(rest)])).toEqual({ done: rest.length, pending: 0 });
      const [doneRow] = await owner<{ status: string; by: string; at: boolean }>(
        `select status, done_by::text as by, done_at is not null as at from public.quotation_purge_files
         where bucket = $1 and object_path = $2`, [first!.bucket, first!.path]);
      expect(doneRow).toEqual({ status: 'done', by: SUPER.userId, at: true });

      // Nothing left: a real run is refused; a dry run reports zeros.
      expect(await failure(SUPER, PURGE, [WORDS, REASON, false])).toMatchObject({ code: '55000', message: 'purge_done' });
      const dry = await one<Purge>(SUPER, PURGE, [WORDS, REASON, true]);
      expect(dry).toMatchObject({
        dryRun: true, completed: true, retry: false, quotations: 0, quotationVersions: 0, itineraries: 0, referralDrafts: 0,
        files: 0, bookingLinksCleared: 0, linkedBookings: [], storageObjects: [],
      });
      // New quotations made after the purge are never deleted by the command.
      const later = await h.acceptedReferral();
      await failure(SUPER, PURGE, [WORDS, REASON, false]);
      expect(await n('select count(*)::text as n from public.quotations where id = $1', [later.quotationId])).toBe(1);
    });
  });

  it('marking files done: Super Admin only; a 1-1000 array of {bucket, path} strings', async () => {
    await asOwner(db, async () => {
      await scene();
      const done = await one<Purge>(SUPER, PURGE, [WORDS, REASON, false]);
      const objects = JSON.stringify(done.storageObjects);
      await h.refused(OWNER, DONE, [objects], '42501', 'not_authorized');
      await expect(attempt({ userId: null }, DONE, [objects])).resolves.toMatchObject({ ok: false, code: '42501' });
      await expect(attempt({ userId: null, role: 'service_role' }, DONE, [objects])).resolves.toMatchObject({ ok: false, code: '42501' });
      const many = JSON.stringify(Array.from({ length: 1001 }, (_, i) => ({ bucket: 'quotation-evidence', path: `p/${i}` })));
      for (const bad of [null, '[]', '{}', '"x"', '[1]', '[{"bucket":"quotation-evidence"}]', '[{"bucket":1,"path":"p"}]', many]) {
        expect(await failure(SUPER, DONE, [bad]), String(bad).slice(0, 40)).toEqual({ code: '22023', message: 'invalid_input', hint: 'objects' });
      }
      expect((await pendingFiles()).every((f) => f.status === 'pending')).toBe(true);
    });
  });
});

describe('quotation purge record: definition', () => {
  it('both tables: row level security on, no table privilege, guarded against change and delete', async () => {
    const tables = await db.query<{ name: string; rls: boolean; anon: boolean; auth: boolean; svc: boolean }>(
      `select c.relname as name, c.relrowsecurity as rls,
              has_table_privilege('anon', c.oid, 'select, insert, update, delete') as anon,
              has_table_privilege('authenticated', c.oid, 'select, insert, update, delete') as auth,
              has_table_privilege('service_role', c.oid, 'select, insert, update, delete') as svc
       from pg_class c where c.oid in ('public.quotation_purge_runs'::regclass, 'public.quotation_purge_files'::regclass)
       order by 1`);
    expect(tables).toEqual([
      { name: 'quotation_purge_files', rls: true, anon: false, auth: false, svc: false },
      { name: 'quotation_purge_runs', rls: true, anon: false, auth: false, svc: false },
    ]);

    await asOwner(db, async () => {
      await scene();
      await one(SUPER, PURGE, [WORDS, REASON, false]);
      await expect(attempt(OWNER, 'select count(*) as r from public.quotation_purge_files')).resolves.toMatchObject({ ok: false, code: '42501' });
      await expectDbError(db, () => owner('update public.quotation_purge_runs set run_at = now()'), { code: '42501' });
      await expectDbError(db, () => owner('delete from public.quotation_purge_runs'), { code: '42501' });
      await expectDbError(db, () => owner('delete from public.quotation_purge_files'), { code: '42501' });
      await expectDbError(db, () => owner(`update public.quotation_purge_files set object_path = 'x'`), { code: '42501' });
      await owner(`update public.quotation_purge_files set status = 'done', done_at = now(), done_by = $1`, [SUPER.userId]);
      await expectDbError(db, () => owner(`update public.quotation_purge_files set status = 'pending', done_at = null, done_by = null`),
        { code: '42501' });
    });
  });

  it('admin_purge_quotation_files_done is volatile, security definer with an empty search_path, executable by authenticated only', async () => {
    const [f] = await db.query<{ secdef: boolean; config: string[] | null; volatile: string; anon: boolean; auth: boolean; svc: boolean }>(
      `select p.prosecdef as secdef, p.proconfig as config, p.provolatile::text as volatile,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p where p.oid = 'public.admin_purge_quotation_files_done(jsonb)'::regprocedure`);
    expect(f).toEqual({ secdef: true, config: ['search_path=""'], volatile: 'v', anon: false, auth: true, svc: false });
  });

  it('the purge no longer turns off the booking guards', async () => {
    const [p] = await db.query<{ src: string }>(
      `select prosrc as src from pg_proc where oid = 'public.admin_purge_quotations(text, text, boolean)'::regprocedure`);
    expect(p!.src).not.toContain('booking_versions_a_guard');
    expect(p!.src).not.toContain('booking_versions_c_change_guard');
  });
});
