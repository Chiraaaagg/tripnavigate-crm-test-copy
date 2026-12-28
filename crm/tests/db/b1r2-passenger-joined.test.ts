import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, SYNTHETIC_INTAKE_CONFIG as CONFIG, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { SQL, VISA_DESK } from './acc-support';
import { ACC, DEAL, HOTEL, HOTEL_ITEM, type Item, MANAGER, OWNER, PURCHASE, REASON, SQLB, VISA_ITEM, rid, sha } from './acc3-relb-support';
import { auditHelpers } from './audit-support';
import { SVC, TRAVELLERS } from './b1-support';
import { VISA_CLAIM_SQL } from './b11-support';
import { SQL as VSQL } from './visa-e-support';

/**
 * Batch 1 release 2: passengers, passport details and ID files together, end
 * to end through the commands the app calls. A draft that follows a confirmed
 * version (a fix of a returned booking, or a change after a supplier
 * confirmed) holds its own passengers; the accepted ones stay for the desks
 * until the draft is submitted or applied, and come back when it is given up.
 *
 * The cases carry the numbers J1 to J17 of the release contract. Every case
 * runs in its own rolled-back transaction; synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = auditHelpers(() => db);
const { one } = h;

const BEGIN = 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7) as r';
/** The same two commands with the name the form showed. */
const BEGIN_SHOWN = 'select public.traveller_id_proof_begin($1, $2, $3, true, $4, $5, $6, $7, $8) as r';
const PASSPORT_SHOWN = 'select public.traveller_identity_save($1, $2, $3, $4::jsonb, $5) as r';
const FINISH = 'select public.traveller_id_proof_finish($1, $2) as r';
const DOWNLOAD = 'select public.traveller_id_proof_authorize_download($1) as r';
const FOR_TASK = 'select public.traveller_id_proofs_for_task($1) as r';
const FOR_DEAL = 'select public.traveller_id_proofs_for_deal($1) as r';
const DOCUMENTS = 'select public.deal_documents_list($1) as r';
const CLAIM = 'select public.bitrix_id_proof_copy_claim($1, $2) as r';
const DISCARD = 'select public.booking_discard_draft($1, $2) as r';

const RENAMED = 'Synthetic Person Renamed';
const RENAMED_AGAIN = 'Synthetic Person Renamed Again';
const ADDED = 'Synthetic Person Added';
const NEW_NUMBER = 'SYNPASS77';
const DRAFT_NUMBER = 'SYNPASS88';
const TIMEOUT = 60_000;
/** The desk waits while the draft renames or removes the passenger. */
const DESK_WAITS = { ok: false, error: 'wrong_state', code: '55000', hint: 'passenger_name_change' };

/** Room for two of the four passengers to leave the booking. */
const SMALL_STAY = { adults: 2, children: 0 };
const SMALL_HOTEL: Item = { ...HOTEL_ITEM, facts: { ...HOTEL, ...SMALL_STAY } };

type Kind = 'fix' | 'change';
const KINDS: Kind[] = ['fix', 'change'];
type Booking = { baseId: string; itemIds: string[]; hotelTask: string; visaTask: string };
type Draft = Booking & { kind: Kind; versionId: string; changeId: string };
type Person = { fullName: string; type: string; seq: number; ageYears?: number; specialNeeds?: string };
type Row = Record<string, unknown>;
type Begun = { fileId: string; objectPath: string };
type Listed = { travellers: Array<{ seq: number; fullName: string; idProofs: Array<{ fileId: string }> }> };
type Applicant = { applicationId: string; seq: number; fullName: string; rowVersion: number; removed: boolean; remark: string | null;
  passport: { number: string | null; identityRowVersion: number | null } | null };

/** Owner read or fixture step, outside any sign-in. */
async function sql<T = Row>(text: string, params: unknown[] = []): Promise<T[]> {
  await resetActor(db);
  return h.owner<T>(text, params);
}

// ---------------------------------------------------------------------------
// The booking and its draft, through the commands
// ---------------------------------------------------------------------------
/** Gives the person the Visa role; they claim the visa task. */
async function takeVisaTask(actor: Actor, visaTask: string): Promise<void> {
  await h.addRole(actor.userId!, 'visa');
  await one(actor, VISA_CLAIM_SQL, [visaTask]);
}
/** Hotel and visa for four people, approved; the desk holds the visa task unless it is left open. */
async function accepted(claimed = true): Promise<Booking> {
  const b = await h.approvedDeal([SMALL_HOTEL, VISA_ITEM]);
  const visaTask = h.taskOf(b, 'visa');
  if (claimed) await takeVisaTask(VISA_DESK, visaTask);
  return { baseId: b.versionId, itemIds: b.itemIds, hotelTask: h.taskOf(b, 'hotel'), visaTask };
}
async function open(kind: Kind, b: Booking): Promise<Draft> {
  if (kind === 'fix') {
    await one(PURCHASE, SQL.purchaseClaim, [b.hotelTask]);
    await one(ACC, SQL.reviewReturn, [b.baseId, REASON, rid()]);
    return { ...b, kind, versionId: (await one<{ versionId: string }>(OWNER, SQLB.openRevision, [b.baseId])).versionId, changeId: '' };
  }
  await h.supplierBooked(b.hotelTask);
  const { changeRequestId } = await h.requestChange({ itemIds: b.itemIds });
  return { ...b, kind, versionId: (await h.openChange(changeRequestId)).versionId, changeId: changeRequestId };
}
const openDraft = async (kind: Kind) => open(kind, await accepted());
const rv = async (d: Draft) => {
  await resetActor(db);
  return h.versionRv(d.versionId);
};
/** The four accepted passengers with edits by number (null takes the passenger off), then new ones. */
const people = (edits: Record<number, Partial<Person> | null> = {}, more: Person[] = []): Person[] => [
  ...TRAVELLERS.filter((t) => edits[t.seq] !== null).map((t) => ({ ...t, ...edits[t.seq] })), ...more];
/** Sales saves the whole passenger list of the draft. */
const save = async (d: Draft, edits: Record<number, Partial<Person> | null>, more: Person[] = []) =>
  h.saveTravellers(OWNER, DEAL, await rv(d), people(edits, more));

/** The draft becomes the accepted booking: a fix is submitted, a change sent, approved and confirmed again by the supplier. */
async function submit(d: Draft): Promise<void> {
  if (d.kind === 'fix') {
    await one(OWNER, SQL.classify, [d.versionId, await rv(d), 'customer_material']);
    await h.storeEvidence(OWNER, d.versionId, 'acceptance_message', sha());
    const ready = await h.readiness(OWNER, d.versionId);
    expect(ready.issues, 'fix ready to submit').toEqual([]);
    expect((await h.confirm(OWNER, d.versionId, ready.contentHash)).outcome).toBe('revised');
    await resetActor(db);
    await h.approvePackage(d.versionId);
  } else {
    await h.newTotal(d.versionId, await h.editHotel(d.itemIds[0]!, d.versionId, await rv(d), { ...SMALL_STAY, roomType: 'Synthetic Suite' }));
    const [changed] = await sql<{ ids: string[] }>('select authz.cr_changed_item_ids($1) as ids', [d.versionId]);
    await h.submitChange(d.changeId, changed!.ids);
    await h.decideChange(d.changeId, 'approve');
    await resetActor(db);
    for (const r of await h.reconfirmations(d.changeId)) await h.recordReconfirm(r.id, r.task_id, { newRatePaise: '12000000' });
  }
  const [v] = await sql<{ status: string }>('select status from public.booking_versions where id = $1', [d.versionId]);
  expect(v!.status, 'the draft is the accepted version').toBe('confirmed');
}
/** The draft is given up: a fix is discarded, a change withdrawn. */
async function giveUp(d: Draft, by: Actor = OWNER): Promise<void> {
  if (d.kind === 'fix') expect(await one(by, DISCARD, [d.versionId, await rv(d)])).toMatchObject({ outcome: 'discarded' });
  else {
    await resetActor(db);
    await h.withdraw(d.changeId, by);
  }
  const [v] = await sql<{ status: string }>('select status from public.booking_versions where id = $1', [d.versionId]);
  expect(v!.status).toBe('discarded');
}

// ---------------------------------------------------------------------------
// ID files
// ---------------------------------------------------------------------------
const begin = (seq: number, content = sha()) => one<Begun>(OWNER, BEGIN, [DEAL, seq, rid(), 'id-file.jpg', 'image/jpeg', 2048, content]);
const uploaded = (file: Begun) => sql(
  `insert into storage.objects (bucket_id, name, metadata) values ('traveller-id-proofs', $1, jsonb_build_object('size', 2048::bigint))`, [file.objectPath]);
async function attach(seq: number, content?: string): Promise<string> {
  const file = await begin(seq, content);
  await uploaded(file);
  expect(await one(OWNER, FINISH, [file.fileId, true])).toMatchObject({ status: 'stored' });
  return file.fileId;
}
type FileRow = { id: string; seq: number; status: string; reason: string | null; draft: string | null };
const fileRows = () => sql<FileRow>(`select id, traveller_seq as seq, status, removed_reason as reason, draft_version_id as draft
  from public.traveller_id_proofs where deal_id = $1 order by traveller_seq, id`, [DEAL]);
const file = async (id: string) => (await fileRows()).find((f) => f.id === id)!;
/** Ids of the stored files, by passenger number. */
async function stored(): Promise<Record<number, string[]>> {
  const out: Record<number, string[]> = {};
  for (const f of await fileRows()) if (f.status === 'stored') (out[f.seq] ??= []).push(f.id);
  return out;
}
const sorted = (...ids: string[]) => [...ids].sort();
const listOf = (r: Listed) => r.travellers.map((t) => ({ seq: t.seq, name: t.fullName, files: sorted(...t.idProofs.map((p) => p.fileId)) }));
const idDocuments = async (actor: Actor) =>
  sorted(...(await one<{ files: Array<{ kind: string; id: string }> }>(actor, DOCUMENTS, [DEAL])).files.filter((f) => f.kind === 'id_proof').map((f) => f.id));
const issues = async (d: Draft) => (await h.readiness(OWNER, d.versionId)).issues;

// ---------------------------------------------------------------------------
// Passenger and passport rows, and the two doors of a passport save
// ---------------------------------------------------------------------------
const passport = async (seq: number) => (await sql<{ j: Row }>(`select to_jsonb(x) as j from public.traveller_identities x
  join public.deal_travellers t on t.id = x.traveller_id where t.deal_id = $1 and t.seq = $2`, [DEAL, seq]))[0]?.j ?? null;
const passenger = async (seq: number) => (await sql<{ j: Row }>(
  'select to_jsonb(t) as j from public.deal_travellers t where t.deal_id = $1 and t.seq = $2', [DEAL, seq]))[0]?.j ?? null;
/** Passport and passenger of the confirmed copy of a version. */
const confirmedCopy = async (versionId: string, seq: number) => (await sql<Row>(
  `select s.full_name, s.age_years, x.date_of_birth::text as date_of_birth, x.passport_number
   from public.booking_version_travellers s
   left join public.booking_version_traveller_identities x on x.booking_version_id = s.booking_version_id and x.seq = s.seq
   where s.booking_version_id = $1 and s.seq = $2`, [versionId, seq]))[0];
/** Everything a refused passport save leaves as it was. */
const everything = async () => (await sql<{ j: string }>(`
  select to_jsonb(t)::text as j from public.deal_travellers t where t.deal_id = $1
  union all select to_jsonb(t)::text from public.traveller_identities t where t.deal_id = $1
  union all select to_jsonb(t)::text from public.traveller_id_proofs t where t.deal_id = $1
  union all select to_jsonb(t)::text from public.visa_applications t where t.deal_id = $1
  union all select to_jsonb(t)::text from public.booking_versions t where t.deal_id = $1
  union all select to_jsonb(t)::text from authz.booking_draft_passenger_images t where t.deal_id = $1
  order by 1`, [DEAL])).map((r) => r.j);

/** The details every accepted passenger was booked with, with changes. */
const details = (seq: number, over: Row = {}) => ({
  dateOfBirth: '1990-05-17', nationality: 'Indian', passportNumber: `Z${1_000_000 + seq}`, passportExpiry: '2030-01-31', ...over });
/** The booking form's passenger drawer, with the live row version. */
const drawer = async (actor: Actor, seq: number, over: Row) =>
  h.attempt<Row>(actor, VSQL.identity, [DEAL, seq, (await passport(seq))?.row_version ?? 0, JSON.stringify(details(seq, over))]);
async function applicant(d: Booking, seq: number, actor: Actor = VISA_DESK): Promise<Applicant> {
  const w = await one<{ applicants: Applicant[] }>(actor, VSQL.workspace, [d.visaTask]);
  return w.applicants.find((a) => a.seq === seq && !a.removed)!;
}
/** A passport save by the Visa desk, with the row version its page shows. */
const deskSave = async (d: Booking, seq: number, over: Row) => {
  const a = await applicant(d, seq);
  return h.attempt<Row>(VISA_DESK, VSQL.identity, [DEAL, seq, a.passport?.identityRowVersion ?? 0, JSON.stringify(details(seq, over))]);
};
/** One row of the Visa work page. */
const visaPage = async (d: Booking, seq: number, fields: Row, actor: Actor = VISA_DESK) => {
  const a = await applicant(d, seq, actor);
  return h.attempt<Row>(actor, VSQL.setRow, [a.applicationId, a.rowVersion, JSON.stringify(fields), rid()]);
};

// ---------------------------------------------------------------------------
describe.each(KINDS)('an ID file and the name it was attached for, in a %s', (kind) => {
  it('J1: attached, then the passenger renamed: the file goes, a new ID is asked for, and only that one is left after the submit', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      const before = await stored();
      const own = await attach(1);
      expect(await issues(d)).not.toContain('id_proof_missing');
      await save(d, { 1: { fullName: RENAMED } });
      expect(await file(own)).toMatchObject({ status: 'removed', reason: 'traveller_changed' });
      expect(await issues(d)).toContain('id_proof_missing');
      expect(await stored()).toEqual(before);
      const fresh = await attach(1);
      expect(await issues(d)).not.toContain('id_proof_missing');
      await submit(d);
      expect(await stored()).toEqual({ ...before, 1: [fresh] });
      expect(await file(before[1]![0]!)).toMatchObject({ status: 'removed', reason: 'traveller_changed' });
      expect((await fileRows()).filter((f) => f.draft && f.status !== 'removed')).toEqual([]);
    });
  }, TIMEOUT);

  it('J2: renamed, a new ID attached, renamed again: the first new ID goes', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      const before = await stored();
      await save(d, { 1: { fullName: RENAMED } });
      const first = await attach(1);
      await save(d, { 1: { fullName: RENAMED_AGAIN } });
      expect(await file(first)).toMatchObject({ status: 'removed', reason: 'traveller_changed' });
      expect(await issues(d)).toContain('id_proof_missing');
      const second = await attach(1);
      await submit(d);
      expect(await stored()).toEqual({ ...before, 1: [second] });
    });
  }, TIMEOUT);

  it('J3: attached, then the passenger removed, then the submit: no stored file and no document of that passenger is left', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      const before = await stored();
      const own = await attach(3);
      await save(d, { 3: null });
      expect(await file(own)).toMatchObject({ status: 'removed', reason: 'traveller_removed' });
      expect(await stored()).toEqual(before);
      await submit(d);
      const left = await stored();
      expect(left).toEqual({ 1: before[1], 2: before[2], 4: before[4] });
      expect(await file(before[3]![0]!)).toMatchObject({ status: 'removed', reason: 'traveller_removed' });
      for (const actor of [OWNER, ACC, VISA_DESK]) expect(await idDocuments(actor)).toEqual(sorted(...Object.values(left).flat()));
    });
  }, TIMEOUT);

  it.each([['removed', null], ['renamed', { fullName: RENAMED }]] as Array<[string, Partial<Person> | null]>)(
    'J4: an upload begun, the passenger %s, the upload finished: refused, and the file is removed', async (_what, edit) => {
      await asOwner(db, async () => {
        const d = await openDraft(kind);
        const pending = await begin(3);
        await uploaded(pending);
        await save(d, { 3: edit });
        await h.refused(OWNER, FINISH, [pending.fileId, true], 'invalid_input', '22023');
        expect((await file(pending.fileId)).status).toBe('removed');
      });
    }, TIMEOUT);

  it('J5: the accepted name typed back after a new ID: that ID goes, the accepted file counts again and the accepted passport is back', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      const before = { files: await stored(), passport: await passport(1), passenger: await passenger(1) };
      await save(d, { 1: { fullName: RENAMED } });
      const own = await attach(1);
      expect(await drawer(OWNER, 1, { passportNumber: DRAFT_NUMBER })).toMatchObject({ ok: true });
      await save(d, {});
      expect(await file(own)).toMatchObject({ status: 'removed', reason: 'traveller_changed' });
      expect(await stored()).toEqual(before.files);
      expect(await passport(1)).toEqual(before.passport);
      expect(await passenger(1)).toMatchObject({ id: before.passenger!.id, full_name: before.passenger!.full_name });
      expect(await issues(d)).not.toContain('id_proof_missing');
    });
  }, TIMEOUT);

  it('J6: a renamed passenger needs a fresh ID before the draft is accepted; with it, the files of the earlier name go', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      const before = await stored();
      await save(d, { 2: { fullName: RENAMED } });
      const waiting = await h.readiness(OWNER, d.versionId);
      expect(waiting.issues).toContain('id_proof_missing');
      if (kind === 'fix') {
        await one(OWNER, SQL.classify, [d.versionId, await rv(d), 'customer_material']);
        await h.storeEvidence(OWNER, d.versionId, 'acceptance_message', sha());
        const only = await h.readiness(OWNER, d.versionId);
        expect(only.issues).toEqual(['id_proof_missing']);
        expect(await h.attempt(OWNER, SQL.confirm, [d.versionId, only.contentHash])).toMatchObject({ ok: false });
      } else {
        const [changed] = await sql<{ ids: string[] }>('select authz.cr_changed_item_ids($1) as ids', [d.versionId]);
        expect(await h.attempt(OWNER, SQLB.crSubmit, [d.changeId, waiting.contentHash, changed!.ids, rid()]))
          .toMatchObject({ ok: false, error: 'not_ready', hint: 'id_proof_missing' });
      }
      expect(await stored()).toEqual(before);
      const fresh = await attach(2);
      await submit(d);
      expect(await stored()).toEqual({ ...before, 2: [fresh] });
      expect(await file(before[2]![0]!)).toMatchObject({ status: 'removed', reason: 'traveller_changed' });
    });
  }, TIMEOUT);
});

describe.each(KINDS)('names and passport details, in a %s', (kind) => {
  it.each(['the passport first, then the name', 'the name first, then the passport'])(
    'J7: Sales edits %s: the desk reads the accepted passenger, and a give-up brings the accepted passport back', async (order) => {
      await asOwner(db, async () => {
        const d = await openDraft(kind);
        const before = { desk: await applicant(d, 1), passport: await passport(1), passenger: await passenger(1) };
        const steps = [
          async () => expect(await drawer(OWNER, 1, { passportNumber: DRAFT_NUMBER, dateOfBirth: '1985-02-03' })).toMatchObject({ ok: true }),
          async () => { await save(d, { 1: { fullName: RENAMED } }); },
        ];
        for (const step of order.startsWith('the passport') ? steps : steps.reverse()) {
          await step();
          expect(await applicant(d, 1)).toEqual(before.desk);
        }
        expect(await passenger(1)).toMatchObject({ full_name: RENAMED });
        expect(await passport(1)).toMatchObject({ passport_number: DRAFT_NUMBER, date_of_birth: '1985-02-03' });
        await giveUp(d);
        expect(await passport(1)).toEqual(before.passport);
        expect(await passenger(1)).toEqual(before.passenger);
        expect(await applicant(d, 1)).toEqual(before.desk);
      });
    }, TIMEOUT);

  it.each(['given up', 'submitted'])('J8: a desk entry on a passenger whose age changed in the draft is there after the draft is %s', async (end) => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      const before = { passport: await passport(4), passenger: await passenger(4) };
      await save(d, { 4: { ageYears: 8 } });
      expect(await deskSave(d, 4, { passportNumber: NEW_NUMBER })).toMatchObject({ ok: true });
      expect((await applicant(d, 4)).passport!.number).toBe(NEW_NUMBER);
      expect(await passport(4)).toMatchObject({ passport_number: NEW_NUMBER });
      if (end === 'given up') {
        await giveUp(d);
        expect(await passenger(4)).toEqual(before.passenger);
      } else {
        await submit(d);
        expect(await passenger(4)).toMatchObject({ age_years: 8 });
        expect(await confirmedCopy(d.versionId, 4)).toMatchObject({ age_years: 8, passport_number: NEW_NUMBER });
      }
      expect(await passport(4)).toMatchObject({ traveller_id: before.passport!.traveller_id, passport_number: NEW_NUMBER,
        date_of_birth: before.passport!.date_of_birth, updated_by: VISA_DESK.userId });
      expect((await applicant(d, 4)).passport!.number).toBe(NEW_NUMBER);
    });
  }, TIMEOUT);

  it.each(['given up', 'submitted'])('J9: a desk save on a renamed passenger waits, and succeeds once the draft is %s', async (end) => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      await save(d, { 1: { fullName: RENAMED } });
      await attach(1);
      const during = await everything();
      expect(await deskSave(d, 1, { passportNumber: NEW_NUMBER })).toMatchObject(DESK_WAITS);
      expect(await visaPage(d, 1, { passportNumber: NEW_NUMBER })).toMatchObject(DESK_WAITS);
      expect(await everything()).toEqual(during);
      if (end === 'given up') await giveUp(d);
      else await submit(d);
      expect(await deskSave(d, 1, { passportNumber: NEW_NUMBER })).toMatchObject({ ok: true });
      expect(await passenger(1)).toMatchObject({ full_name: end === 'given up' ? TRAVELLERS[0]!.fullName : RENAMED });
      expect(await passport(1)).toMatchObject({ passport_number: NEW_NUMBER, updated_by: VISA_DESK.userId });
      expect((await applicant(d, 1)).passport!.number).toBe(NEW_NUMBER);
    });
  }, TIMEOUT);

  it('J10: a date of birth corrected by Sales stays when the desk then saves a passport number, and both are submitted', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      expect(await drawer(OWNER, 2, { dateOfBirth: '1991-06-18' })).toMatchObject({ ok: true });
      // The desk posts the date of birth of the accepted record, which is the one it knows.
      expect(await deskSave(d, 2, { passportNumber: NEW_NUMBER })).toMatchObject({ ok: true });
      expect(await passport(2)).toMatchObject({ date_of_birth: '1991-06-18', passport_number: NEW_NUMBER });
      await submit(d);
      expect(await passport(2)).toMatchObject({ date_of_birth: '1991-06-18', passport_number: NEW_NUMBER });
      expect(await confirmedCopy(d.versionId, 2)).toMatchObject({ date_of_birth: '1991-06-18', passport_number: NEW_NUMBER });
    });
  }, TIMEOUT);

  it('J11: on the Visa page a passport number for a removed passenger waits; the other fields of the row save', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      await save(d, { 3: null });
      const during = await everything();
      expect(await visaPage(d, 3, { passportNumber: NEW_NUMBER, remark: 'Synthetic remark with a number' })).toMatchObject(DESK_WAITS);
      expect(await everything()).toEqual(during);
      const shown = (await applicant(d, 3)).passport!.number;
      expect(shown).toBe(details(3).passportNumber);
      expect(await visaPage(d, 3, { passportNumber: shown, remark: 'Synthetic remark' })).toMatchObject({ ok: true });
      expect(await applicant(d, 3)).toMatchObject({ remark: 'Synthetic remark', passport: { number: shown } });
    });
  }, TIMEOUT);

  it('J14: a desk entry on an edited passenger is on the live row and in the new confirmed copy after the submit', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      await save(d, { 2: { specialNeeds: 'Synthetic: aisle seat' } });
      expect(await deskSave(d, 2, { passportNumber: NEW_NUMBER, passportExpiry: '2031-02-28' })).toMatchObject({ ok: true });
      await submit(d);
      expect(await passport(2)).toMatchObject({ passport_number: NEW_NUMBER, passport_expiry: '2031-02-28' });
      expect(await confirmedCopy(d.versionId, 2)).toMatchObject({ passport_number: NEW_NUMBER });
    });
  }, TIMEOUT);

  it('J15: a person with Sales and Visa who renames a passenger: the Visa page waits, the passenger drawer saves for the draft', async () => {
    await asOwner(db, async () => {
      // A person with the Visa role cannot ask for a change or withdraw one, so the role comes after the draft is open
      // and the Manager gives it up.
      const d = await open(kind, await accepted(false));
      await takeVisaTask(OWNER, d.visaTask);
      const before = await passport(1);
      await save(d, { 1: { fullName: RENAMED } });
      const during = await everything();
      expect(await visaPage(d, 1, { passportNumber: NEW_NUMBER }, OWNER)).toMatchObject(DESK_WAITS);
      expect(await everything()).toEqual(during);
      expect(await drawer(OWNER, 1, { passportNumber: NEW_NUMBER })).toMatchObject({ ok: true });
      expect(await passport(1)).toMatchObject({ passport_number: NEW_NUMBER });
      expect((await applicant(d, 1, OWNER)).passport!.number).toBe(before!.passport_number);
      await giveUp(d, MANAGER);
      expect(await passport(1)).toEqual(before);
    });
  }, TIMEOUT);
});

describe.each(KINDS)('who sees which passengers and ID files, in a %s', (kind) => {
  it('J12: the desks and Accounts read the accepted booking as before; Sales and the Manager read the draft', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      const files = await stored();
      const outside: Actor[] = [VISA_DESK, PURCHASE, ACC];
      const inside: Actor[] = [OWNER, MANAGER];
      const taskReads: Array<[Actor, string]> = [[VISA_DESK, d.visaTask], [PURCHASE, d.hotelTask], [MANAGER, d.visaTask], [MANAGER, d.hotelTask]];
      const readOutside = async () => {
        const lists: Listed[] = [];
        for (const [actor, task] of taskReads) lists.push(await one<Listed>(actor, FOR_TASK, [task]));
        for (const actor of outside) lists.push(await one<Listed>(actor, FOR_DEAL, [DEAL]));
        const documents: string[][] = [];
        for (const actor of outside) documents.push(await idDocuments(actor));
        return { lists, documents };
      };
      const before = await readOutside();
      const acceptedList = TRAVELLERS.map((t) => ({ seq: t.seq, name: t.fullName, files: files[t.seq] }));
      for (const list of before.lists) expect(listOf(list)).toEqual(acceptedList);

      await save(d, { 1: { fullName: RENAMED }, 2: { specialNeeds: 'Synthetic: aisle seat' }, 3: null }, [{ fullName: ADDED, type: 'adult', seq: 5 }]);
      const own = { 1: await attach(1), 2: await attach(2), 5: await attach(5) };
      const draftFiles = Object.values(own);

      const during = await readOutside();
      expect(during).toEqual(before);
      const text = JSON.stringify(during);
      for (const needle of [RENAMED, ADDED, ...draftFiles]) expect(text.includes(needle), needle).toBe(false);
      for (const actor of outside) {
        for (const id of draftFiles) await h.refused(actor, DOWNLOAD, [id], 'not_found', 'P0002');
        for (const id of Object.values(files).flat()) expect(await one(actor, DOWNLOAD, [id])).toMatchObject({ mime: 'image/jpeg' });
      }
      for (const actor of inside) {
        expect(listOf(await one<Listed>(actor, FOR_DEAL, [DEAL]))).toEqual([
          { seq: 1, name: RENAMED, files: [own[1]] },
          { seq: 2, name: TRAVELLERS[1]!.fullName, files: sorted(...files[2]!, own[2]) },
          { seq: 4, name: TRAVELLERS[3]!.fullName, files: files[4] },
          { seq: 5, name: ADDED, files: [own[5]] },
        ]);
        for (const id of draftFiles) expect(await one(actor, DOWNLOAD, [id])).toMatchObject({ mime: 'image/jpeg' });
      }
      expect(await one(OWNER, FOR_TASK, [d.visaTask])).toBeNull();
    });
  }, TIMEOUT);
});

describe.each(KINDS)('the copy of an ID file to Bitrix, in a %s', (kind) => {
  type Job = { proof: string; status: string; code: string | null };
  const jobs = () => sql<Job>(`select id_proof_id as proof, status, last_error_code as code
    from public.bitrix_id_proof_copy_jobs where deal_id = $1 order by created_at, id`, [DEAL]);
  const jobOf = async (id: string) => (await jobs()).find((j) => j.proof === id);
  /** Claims once, as the copy worker, and puts the claimed job aside; returns the files handed out. */
  async function claimed(): Promise<string[]> {
    const got = await one<Array<{ jobId: string }>>(SVC, CLAIM, [10, 60]);
    const ids = got.map((j) => j.jobId);
    const rows = await sql<{ proof: string }>('select id_proof_id as proof from public.bitrix_id_proof_copy_jobs where id = any($1::uuid[])', [ids]);
    await sql(`update public.bitrix_id_proof_copy_jobs set lease_token = null, locked_until = null, next_attempt_at = now() + interval '1 hour'
      where id = any($1::uuid[])`, [ids]);
    return rows.map((r) => r.proof);
  }
  /**
   * SYNTHETIC FIXTURE STEP: the Deal carries its Bitrix origin only while files are attached and claimed. The booking and
   * Accounts commands of the test environment act on synthetic Deals, so the origin is taken off again before they run.
   */
  const ORIGIN = ['source_system', 'source_portal', 'source_deal_id', 'source_stage_id', 'source_category_id', 'source_created_at',
    'source_modified_at', 'last_synced_at', 'last_verified_at', 'source_assigned_by_id', 'intake_inbox_id'];
  async function originOf(): Promise<{ on: () => Promise<unknown>; off: () => Promise<unknown> }> {
    await sql('update public.integration_intake_config set bitrix_id_proof_copy = true where id = $1', [CONFIG]);
    await h.liveDeal(DEAL);
    const [row] = await sql<{ j: string }>('select to_jsonb(d)::text as j from public.deals d where d.id = $1', [DEAL]);
    const on = () => sql(`update public.deals d set is_synthetic = false, ${ORIGIN.map((c) => `${c} = o.${c}`).join(', ')}
      from jsonb_populate_record(null::public.deals, $2::jsonb) o where d.id = $1`, [DEAL, row!.j]);
    const off = () => sql(`update public.deals set is_synthetic = true, ${ORIGIN.map((c) => `${c} = null`).join(', ')} where id = $1`, [DEAL]);
    return { on, off };
  }

  it('J13: a file of the draft waits, and is handed out after the submit; the job of an accepted file is not cancelled by a rename', async () => {
    await asOwner(db, async () => {
      const b = await accepted();
      const origin = await originOf();
      const acceptedFile = await attach(1);
      await origin.off();
      const d = await open(kind, b);
      await origin.on();
      await save(d, { 1: { fullName: RENAMED } });
      const own = await attach(1);
      const other = await attach(2);
      expect(await claimed()).toEqual([acceptedFile]);
      expect(await claimed()).toEqual([]);
      expect(await jobOf(acceptedFile)).toMatchObject({ status: 'pending', code: null });
      for (const id of [own, other]) expect(await jobOf(id)).toEqual({ proof: id, status: 'pending', code: null });
      await origin.off();
      await submit(d);
      await origin.on();
      expect(sorted(...(await claimed()), ...(await claimed()))).toEqual(sorted(own, other));
      expect(await claimed()).toEqual([]);
    });
  }, TIMEOUT);

  it('J13: a scan attached, the spelling of the name corrected and the same scan attached again: it is copied once after the submit', async () => {
    await asOwner(db, async () => {
      const b = await accepted();
      const origin = await originOf();
      await origin.off();
      const d = await open(kind, b);
      await origin.on();
      const scan = sha();
      await save(d, { 1: { fullName: RENAMED } });
      const first = await attach(1, scan);
      await save(d, { 1: { fullName: RENAMED_AGAIN } });
      expect(await file(first)).toMatchObject({ status: 'removed', reason: 'traveller_changed' });
      const again = await attach(1, scan);
      expect(await claimed()).toEqual([]);
      expect(await jobs()).toEqual([{ proof: again, status: 'pending', code: null }]);
      await origin.off();
      await submit(d);
      await origin.on();
      expect(await claimed()).toEqual([again]);
      expect(await claimed()).toEqual([]);
    });
  }, TIMEOUT);

  it('J13: the job of a draft file is cancelled after the draft is given up, and the accepted file is still copied', async () => {
    await asOwner(db, async () => {
      const b = await accepted();
      const origin = await originOf();
      const acceptedFile = await attach(1);
      await origin.off();
      const d = await open(kind, b);
      await origin.on();
      await save(d, { 1: { fullName: RENAMED } });
      const own = await attach(1);
      await origin.off();
      await giveUp(d);
      await origin.on();
      expect([...(await claimed()), ...(await claimed())]).toEqual([acceptedFile]);
      expect(await jobOf(own)).toEqual({ proof: own, status: 'cancelled', code: 'proof_removed' });
    });
  }, TIMEOUT);

  it('J3: the files of a passenger removed in the draft are not handed out after the submit', async () => {
    await asOwner(db, async () => {
      const b = await accepted();
      const origin = await originOf();
      const acceptedFile = await attach(3);
      await origin.off();
      const d = await open(kind, b);
      await origin.on();
      const own = await attach(3);
      await save(d, { 3: null });
      await origin.off();
      await submit(d);
      await origin.on();
      expect(await claimed()).toEqual([]);
      for (const id of [acceptedFile, own]) expect(await jobOf(id)).toMatchObject({ status: 'cancelled', code: 'proof_removed' });
    });
  }, TIMEOUT);
});

describe.each(KINDS)('a form that still shows the name of a draft that was given up, after a %s', (kind) => {
  it('J16: an ID upload for the replacement is refused, and there is no file row', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      await save(d, { 1: { fullName: RENAMED } });
      await giveUp(d);
      const before = await everything();
      await h.refused(OWNER, BEGIN_SHOWN, [DEAL, 1, rid(), 'id-file.jpg', 'image/jpeg', 2048, sha(), RENAMED], 'not_found', 'P0002');
      expect(await everything()).toEqual(before);
      expect(await one(OWNER, BEGIN_SHOWN, [DEAL, 1, rid(), 'id-file.jpg', 'image/jpeg', 2048, sha(), TRAVELLERS[0]!.fullName]))
        .toMatchObject({ outcome: 'created' });
    });
  }, TIMEOUT);

  it('J17: a passport save for the replacement is refused, and the accepted passport is unchanged', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      await save(d, { 1: { fullName: RENAMED } });
      await giveUp(d);
      const before = await everything();
      const held = (await passport(1))!;
      const params = (name: string) => [DEAL, 1, held.row_version, JSON.stringify(details(1, { passportNumber: DRAFT_NUMBER })), name];
      expect(await h.attempt(OWNER, PASSPORT_SHOWN, params(RENAMED))).toMatchObject({ ok: false, error: 'not_found', code: 'P0002' });
      expect(await passport(1)).toEqual(held);
      expect(await everything()).toEqual(before);
      expect(await h.attempt(OWNER, PASSPORT_SHOWN, params(TRAVELLERS[0]!.fullName))).toMatchObject({ ok: true });
      expect(await passport(1)).toMatchObject({ passport_number: DRAFT_NUMBER });
    });
  }, TIMEOUT);
});

describe.each(KINDS)('an upload that spans the start or the end of a %s', (kind) => {
  it('begun before the draft and finished after a rename in it: a file of the accepted passenger until the submit', async () => {
    await asOwner(db, async () => {
      const b = await accepted();
      const pending = await begin(1);
      await uploaded(pending);
      const d = await open(kind, b);
      await save(d, { 1: { fullName: RENAMED } });
      expect(await one(OWNER, FINISH, [pending.fileId, true])).toMatchObject({ status: 'stored' });
      expect(await file(pending.fileId)).toMatchObject({ status: 'stored', draft: null });
      const [first] = listOf(await one<Listed>(VISA_DESK, FOR_TASK, [d.visaTask]));
      expect(first).toMatchObject({ seq: 1, name: TRAVELLERS[0]!.fullName });
      expect(first!.files).toContain(pending.fileId);
      // It is not an ID of the person under the new name.
      expect(await issues(d)).toContain('id_proof_missing');
      const own = await attach(1);
      await submit(d);
      expect(await file(pending.fileId)).toMatchObject({ status: 'removed', reason: 'traveller_changed' });
      expect((await stored())[1]).toEqual([own]);
    });
  }, TIMEOUT);

  it('begun in the draft and finished after the submit: an ordinary file of the present passenger', async () => {
    await asOwner(db, async () => {
      const d = await openDraft(kind);
      await save(d, { 1: { fullName: RENAMED } });
      const own = await attach(1);
      const pending = await begin(1);
      await uploaded(pending);
      expect(await file(pending.fileId)).toMatchObject({ status: 'pending_upload', draft: d.versionId });
      await submit(d);
      expect(await one(OWNER, FINISH, [pending.fileId, true])).toMatchObject({ status: 'stored' });
      expect(await file(pending.fileId)).toMatchObject({ status: 'stored', draft: null });
      const [first] = listOf(await one<Listed>(VISA_DESK, FOR_TASK, [d.visaTask]));
      expect(first).toEqual({ seq: 1, name: RENAMED, files: sorted(own, pending.fileId) });
    });
  }, TIMEOUT);
});
