import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, createTestDb, expectDbError } from '../helpers/db';
import { DEAL, OWNER, REASON, SUPER } from './b1-support';
import { accHelpers } from './acc-support';
import { batch3Helpers } from './batch3-support';

/**
 * Declutter DC0 (DB-L), migration 20261214000600_dc_quotation_purge_command:
 * public.admin_purge_quotations(confirm, reason, dryRun default true).
 *
 *   - Super Admin only, with the exact confirmation words and a 10-300
 *     character reason, on every call.
 *   - A dry run counts and lists the stored files; it changes nothing and
 *     writes no audit row.
 *   - linkedBookings lists the booking DRAFTS that point at a quotation
 *     version, on the dry run and the real run. A quotation linked to a booking
 *     that is not a draft (confirmed) is kept whole with its link and listed
 *     under kept (review 1 finding R1-01).
 *   - A real run removes every other quotation, itinerary and referral draft
 *     with their child rows, keeps every booking and clears the quotation link
 *     of drafts only, keeps counters, prefill history and audit history, writes
 *     one admin.quotations_purged audit row, enables the guard triggers again and
 *     answers completed. A later real run deletes nothing: it hands back the
 *     pending stored files (retry), or is refused purge_done when none is
 *     pending (R1-03, R1-10; the file list, retry and refusal in detail are in
 *     dc-purge-review-fixes.test.ts).
 *   - No migration calls the command (checked in dc-switches.test.ts).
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
/** Savepoint runner from the Accounts helpers (batch3 helpers have none). */
const attempt = accHelpers(() => db).attempt;
const { one, owner } = h;

const PURGE = 'select public.admin_purge_quotations($1, $2, $3) as r';
const WORDS = 'DELETE QUOTATIONS AND ITINERARIES';

type Purge = {
  dryRun: boolean; completed: boolean; retry: boolean; quotations: number; quotationVersions: number; itineraries: number;
  referralDrafts: number; files: number; bookingLinksCleared: number; linkedBookings: Linked[];
  storageObjects: Array<{ bucket: string; path: string }>; kept: Kept;
};
type Linked = { bookingVersionId: string; dealId: string; dealReference: string; versionNo: number; status: string };
type Kept = {
  quotations: number; quotationVersions: number; itineraries: number; referralDrafts: number; files: number;
  bookings: Array<Linked & { quotationId: string }>;
};
const KEYS = ['bookingLinksCleared', 'completed', 'dryRun', 'files', 'itineraries', 'kept', 'linkedBookings', 'quotationVersions',
  'quotations', 'referralDrafts', 'retry', 'storageObjects'];
const NOTHING_KEPT: Kept = { quotations: 0, quotationVersions: 0, itineraries: 0, referralDrafts: 0, files: 0, bookings: [] };

const TABLES = [
  'quotations', 'quotation_versions', 'quotation_version_tiers', 'quotation_version_items', 'quotation_version_contacts',
  'quotation_evidence', 'quotation_conversions', 'quotation_conversion_items', 'quotation_version_lines', 'quotation_version_tier_money',
  'quotation_version_instalments', 'itinerary_documents', 'itinerary_source_files', 'itinerary_fact_drafts', 'itinerary_difference_runs',
  'itinerary_fact_differences', 'itinerary_render_jobs', 'itinerary_rendered_documents', 'referral_drafts', 'referral_draft_links',
] as const;
const GUARDS = TABLES.map((t) => `${t}_a_guard`);
/** Review 1: the purge no longer turns the booking guards off (dc-purge-review-fixes.test.ts); they must stay on. */
const BOOKING_GUARDS = ['booking_versions_a_guard', 'booking_versions_c_change_guard'];
const KEPT_TABLES = ['quotation_counters', 'referral_draft_counters', 'prefill_field_history', 'prefill_fill_runs', 'prefill_marks', 'audit_events'];

async function counts(tables: readonly string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of tables) {
    out[t] = Number((await owner<{ n: string }>(`select count(*)::text as n from public.${t}`))[0]!.n);
  }
  return out;
}

/** The refusal of a call: SQLSTATE, message and hint (the transaction stays usable). */
async function failure(actor: Actor, sql: string, params: unknown[]): Promise<{ code?: string; message?: string; hint?: string }> {
  const r = await attempt(actor, sql, params);
  if (r.ok) throw new Error('expected a database error, but the statement succeeded');
  return { code: r.code, message: r.error, hint: r.hint };
}

/**
 * An accepted referral quotation, a referral itinerary and a booking draft on
 * DEAL linked to the accepted version (owner SQL: the link a converted
 * quotation leaves on the draft).
 */
async function withQuotations() {
  await h.referralSwitch(true);
  const quote = await h.acceptedReferral();
  const itinerary = await h.standaloneItinerary();
  const draft = await h.openDraft(OWNER, DEAL);
  await owner(
    `update public.booking_versions set source_quotation_version_id = $2, source_quotation_hash = $3, source_accepted_tier = 'quoted'
     where id = $1`, [draft.versionId, quote.versionId, 'f'.repeat(64)]);
  return { quote, itinerary, draftId: draft.versionId };
}

describe('admin_purge_quotations: refusals', () => {
  it('only a Super Admin, only with the exact words and a 10-300 character reason; dry runs check them too', async () => {
    await asOwner(db, async () => {
      await withQuotations();
      await h.refused(OWNER, PURGE, [WORDS, REASON, true], '42501', 'not_authorized');
      await h.refused(OWNER, PURGE, [WORDS, REASON, false], '42501', 'not_authorized');
      for (const words of [null, 'delete quotations and itineraries', 'DELETE QUOTATIONS', `${WORDS} `]) {
        expect(await failure(SUPER, PURGE, [words, REASON, true]), String(words)).toEqual({ code: '22023', message: 'invalid_input', hint: 'confirm' });
      }
      for (const reason of [null, '', '   short   ', 'x'.repeat(301)]) {
        expect(await failure(SUPER, PURGE, [WORDS, reason, true]), String(reason)).toEqual({ code: '22023', message: 'invalid_input', hint: 'reason' });
      }
      await expect(attempt({ userId: null }, PURGE, [WORDS, REASON, true])).resolves.toMatchObject({ ok: false, code: '42501' });
      await expect(attempt({ userId: null, role: 'service_role' }, PURGE, [WORDS, REASON, true])).resolves.toMatchObject({ ok: false, code: '42501' });
      expect((await counts(['quotations']))['quotations']).toBeGreaterThan(0);
    });
  });
});

describe('admin_purge_quotations: dry run', () => {
  it('counts every row and stored file; changes nothing and writes no audit row; dry run is the default', async () => {
    await asOwner(db, async () => {
      const s = await withQuotations();
      const before = await counts([...TABLES, ...KEPT_TABLES]);
      const audit = await h.auditCount();

      const dry = await one<Purge>(SUPER, PURGE, [WORDS, REASON, true]);
      expect(Object.keys(dry).sort()).toEqual(KEYS);
      expect(dry).toMatchObject({
        dryRun: true,
        completed: false,
        retry: false,
        kept: NOTHING_KEPT,
        quotations: before['quotations'],
        quotationVersions: before['quotation_versions'],
        itineraries: before['itinerary_documents'],
        referralDrafts: before['referral_drafts'],
        bookingLinksCleared: 1,
      });
      expect(dry.linkedBookings).toHaveLength(1);
      expect(dry.linkedBookings[0]).toMatchObject({ bookingVersionId: s.draftId, dealId: DEAL, status: 'draft' });
      expect(Object.keys(dry.linkedBookings[0]!).sort()).toEqual(['bookingVersionId', 'dealId', 'dealReference', 'status', 'versionNo']);
      expect(dry.quotations).toBeGreaterThanOrEqual(1);
      expect(dry.itineraries).toBeGreaterThanOrEqual(1);
      expect(dry.referralDrafts).toBeGreaterThanOrEqual(1);
      expect(dry.files).toBe(dry.storageObjects.length);
      const [ev] = await owner<{ object_path: string }>(
        `select e.object_path from public.quotation_evidence e where e.quotation_version_id = $1 and e.status <> 'removed'`, [s.quote.versionId]);
      expect(dry.storageObjects).toContainEqual({ bucket: 'quotation-evidence', path: ev!.object_path });
      for (const o of dry.storageObjects) expect(['quotation-evidence', 'itinerary-sources', 'rendered-documents']).toContain(o.bucket);

      // Omitting the flag is a dry run too.
      const dflt = await one<Purge>(SUPER, 'select public.admin_purge_quotations($1, $2) as r', [WORDS, REASON]);
      expect(dflt).toEqual(dry);

      expect(await counts([...TABLES, ...KEPT_TABLES])).toEqual(before);
      expect(await h.auditCount()).toBe(audit);
      const [link] = await owner<{ v: string | null }>('select source_quotation_version_id::text as v from public.booking_versions where id = $1', [s.draftId]);
      expect(link!.v).toBe(s.quote.versionId);
    });
  });
});

describe('admin_purge_quotations: real run', () => {
  it('removes every quotation, itinerary and referral draft; clears the draft link; keeps counters and history; one audit row', async () => {
    await asOwner(db, async () => {
      const s = await withQuotations();
      const dry = await one<Purge>(SUPER, PURGE, [WORDS, REASON, true]);
      const kept = await counts(KEPT_TABLES);
      const purgedBefore = await h.auditCount('admin.quotations_purged');

      const done = await one<Purge>(SUPER, PURGE, [WORDS, `  ${REASON}  `, false]);
      expect(done).toEqual({ ...dry, dryRun: false, completed: true });

      for (const [t, n] of Object.entries(await counts(TABLES))) expect(n, t).toBe(0);
      // The booking draft stays, without the quotation link.
      const [draft] = await owner<{ status: string; v: string | null; hash: string | null; tier: string | null }>(
        `select status, source_quotation_version_id::text as v, source_quotation_hash as hash, source_accepted_tier as tier
         from public.booking_versions where id = $1`, [s.draftId]);
      expect(draft).toEqual({ status: 'draft', v: null, hash: null, tier: null });

      // Counters and prefill history untouched; audit history only grows by the one row.
      const after = await counts(KEPT_TABLES);
      for (const t of KEPT_TABLES.filter((x) => x !== 'audit_events')) expect(after[t], t).toBe(kept[t]);
      expect(after['audit_events']).toBe(kept['audit_events']! + 1);
      expect(await h.auditCount('admin.quotations_purged')).toBe(purgedBefore + 1);
      const [row] = await owner<{ actor: string; target_type: string; reason: string; entity: string | null; details: Record<string, unknown> }>(
        `select actor_user_id::text as actor, target_type, reason, legal_entity_id::text as entity, details
         from public.audit_events where action = 'admin.quotations_purged' order by occurred_at desc, id desc limit 1`);
      expect(row).toMatchObject({ actor: SUPER.userId, target_type: 'quotation_purge', reason: REASON });
      expect(row!.details).toMatchObject({
        quotations: dry.quotations, quotationVersions: dry.quotationVersions, itineraries: dry.itineraries,
        referralDrafts: dry.referralDrafts, files: dry.files, bookingLinksCleared: 1, bookingVersionIds: [s.draftId],
      });
      expect(row!.details).not.toHaveProperty('linkedBookings');
      expect(Array.isArray(row!.details['entityIds'])).toBe(true);
      expect(row!.details).not.toHaveProperty('storageObjects');

      // The guard triggers are on again: a delete of a new row is refused by its guard.
      const triggers = await owner<{ name: string; enabled: string }>(
        `select tgname as name, tgenabled::text as enabled from pg_trigger
         where not tgisinternal and tgname = any ($1::text[])`, [GUARDS]);
      expect(triggers.map((t) => t.name).sort()).toEqual([...GUARDS].sort());
      for (const t of triggers) expect(t.enabled, t.name).toBe('O');
      const again = await h.acceptedReferral();
      await expectDbError(db, () => owner('delete from public.quotations where id = $1', [again.quotationId]), { code: '42501' });

      // R1-10: a second real run never deletes again. The stored files of the first run are still pending (nobody marked
      // them done here), so it only hands them back (retry); the quotation made after the purge stays.
      const purged = await h.auditCount('admin.quotations_purged');
      const second = await one<Purge>(SUPER, PURGE, [WORDS, REASON, false]);
      expect(second).toMatchObject({
        dryRun: false, completed: true, retry: true, quotations: 0, quotationVersions: 0, itineraries: 0, referralDrafts: 0,
        bookingLinksCleared: 0, linkedBookings: [], files: dry.files,
      });
      expect([...second.storageObjects].sort((a, b) => `${a.bucket}/${a.path}`.localeCompare(`${b.bucket}/${b.path}`)))
        .toEqual([...dry.storageObjects].sort((a, b) => `${a.bucket}/${a.path}`.localeCompare(`${b.bucket}/${b.path}`)));
      expect(await h.count('select 1 from public.quotations where id = $1', [again.quotationId])).toBe(1);
      expect(await h.auditCount('admin.quotations_purged')).toBe(purged);
    });
  });

  // Review 1 finding R1-01 (migration header "What is kept"): only booking DRAFTS lose their link. A confirmed booking
  // keeps its link and its quotation stays whole; the mixed draft-and-confirmed case and the audit row are in
  // dc-purge-review-fixes.test.ts. Here: a confirmed booking alone, whose row must not change at all.
  it('a confirmed booking linked to a quotation version keeps its link and its quotation; its row does not change', async () => {
    await asOwner(db, async () => {
      await h.referralSwitch(true);
      const quote = await h.acceptedReferral();
      const ready = await h.readyHotel(OWNER, DEAL);
      await h.confirm(OWNER, ready.versionId, ready.hash);
      // The link a converted quotation leaves (confirmed versions are immutable: owner SQL with the guards off).
      await owner('alter table public.booking_versions disable trigger user');
      await owner(
        `update public.booking_versions set source_quotation_version_id = $2, source_quotation_hash = $3, source_accepted_tier = 'quoted'
         where id = $1`, [ready.versionId, quote.versionId, 'f'.repeat(64)]);
      await owner('alter table public.booking_versions enable trigger user');
      const snapshot = async () => (await owner<Record<string, unknown>>(
        `select to_jsonb(b) as row from public.booking_versions b where b.id = $1`, [ready.versionId]))[0]!;
      const before = await snapshot();
      const bookings = await h.count('select 1 from public.booking_versions');
      const tasks = await h.count('select 1 from public.fulfilment_tasks where booking_version_id = $1', [ready.versionId]);
      const versions = await h.count('select 1 from public.quotation_versions where quotation_id = $1', [quote.quotationId]);

      const dry = await one<Purge>(SUPER, PURGE, [WORDS, REASON, true]);
      expect(dry.bookingLinksCleared).toBe(0);
      expect(dry.linkedBookings).toEqual([]);
      expect(dry.kept).toMatchObject({ quotations: 1, quotationVersions: versions, referralDrafts: 1 });
      expect(dry.kept.bookings).toEqual([expect.objectContaining({
        bookingVersionId: ready.versionId, dealId: DEAL, status: 'confirmed', quotationId: quote.quotationId })]);
      expect(typeof dry.kept.bookings[0]!.dealReference).toBe('string');
      expect(Number.isInteger(dry.kept.bookings[0]!.versionNo)).toBe(true);

      const done = await one<Purge>(SUPER, PURGE, [WORDS, REASON, false]);
      expect(done).toEqual({ ...dry, dryRun: false, completed: true });
      // The kept quotation, its versions and its referral draft stay.
      expect(await h.count('select 1 from public.quotations where id = $1', [quote.quotationId])).toBe(1);
      expect(await h.count('select 1 from public.quotation_versions where quotation_id = $1', [quote.quotationId])).toBe(versions);
      expect(await h.count('select 1 from public.referral_drafts where id = $1', [quote.referralDraftId])).toBe(1);
      // The confirmed booking is the same row, link and content hash included; nothing else on it is removed.
      expect(await snapshot()).toEqual(before);
      expect(await h.count('select 1 from public.booking_versions')).toBe(bookings);
      expect(await h.count('select 1 from public.fulfilment_tasks where booking_version_id = $1', [ready.versionId])).toBe(tasks);
      // Every guard is on: the quotation tables again, the booking guards never turned off.
      const triggers = await owner<{ enabled: string }>(
        `select tgenabled::text as enabled from pg_trigger where not tgisinternal and tgname = any ($1::text[])`, [[...GUARDS, ...BOOKING_GUARDS]]);
      expect(triggers).toHaveLength(GUARDS.length + BOOKING_GUARDS.length);
      for (const t of triggers) expect(t.enabled).toBe('O');
      await expectDbError(db, () => owner(`update public.booking_versions set special_requests = 'x' where id = $1`, [ready.versionId]),
        { code: '42501' });
    });
  });
});

describe('admin_purge_quotations: definition', () => {
  it('the evidence foreign key is deferrable, initially immediate', async () => {
    const [c] = await db.query<{ deferrable: boolean; deferred: boolean }>(
      `select condeferrable as deferrable, condeferred as deferred from pg_constraint
       where conname = 'quotation_versions_evidence_fk' and conrelid = 'public.quotation_versions'::regclass`);
    expect(c).toEqual({ deferrable: true, deferred: false });
  });

  it('is volatile, security definer with an empty search_path, executable by authenticated only; not an admin_set_ command', async () => {
    const [f] = await db.query<{ secdef: boolean; config: string[] | null; volatile: string; anon: boolean; auth: boolean; svc: boolean }>(
      `select p.prosecdef as secdef, p.proconfig as config, p.provolatile::text as volatile,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p where p.oid = 'public.admin_purge_quotations(text, text, boolean)'::regprocedure`);
    expect(f).toEqual({ secdef: true, config: ['search_path=""'], volatile: 'v', anon: false, auth: true, svc: false });
  });
});
