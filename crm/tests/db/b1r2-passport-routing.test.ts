import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, type TestDb, asOwner, claimsFor, createTestDb, expectDbError, resetActor, setActor } from '../helpers/db';
import { HOTEL_ITEM, VISA_ITEM } from './acc3-relb-support';
import { auditHelpers } from './audit-support';
import { TRIP } from './b1-support';
import { ACC, ANON, DEAL, MANAGER, OWNER, SQL, VISA_A, passportOf, rid, visaHelpers } from './visa-e-support';

/**
 * Batch 1 release 2 (20261228000400): who writes and who reads a passenger's
 * passport details while a draft that follows a confirmed version is open.
 * What the draft's editor types follows the draft; what a desk types goes to
 * the accepted record and to the same person's live row; while the draft
 * renames or removes a passenger, the desk waits. Desks read the accepted
 * details.
 *
 * Only this migration's functions are tested here: image rows and renamed,
 * removed or added passengers are SYNTHETIC FIXTURE STEPS written as the table
 * owner. Every case runs in its own rolled-back transaction; synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = visaHelpers(() => db);
const c = auditHelpers(() => db);
const { one, owner, attempt } = h;

type Row = Record<string, unknown>;
type Image = { kind: string; name_changed: boolean; traveller_id: string; passenger: Row | null; passport: Row | null };
type IdentityAnswer = { seq: number; rowVersion: number; ageYears?: number; draftRowVersion?: { from: number; to: number } };

/** What the four accepted passengers hold after the booking (visaHelpers.book), as posted. */
const details = (seq: number, over: Row = {}) => ({
  dateOfBirth: '1990-05-17', nationality: 'Indian', passportNumber: passportOf(seq), passportExpiry: '2030-01-31', ...over,
});
const NEW_NUMBER = 'SYNPASS77';
const DRAFT_NAME = 'Synthetic Replacement Person';
const REFUSED_NAME_CHANGE = { ok: false, error: 'wrong_state', code: '55000', hint: 'passenger_name_change' };

// ---------------------------------------------------------------------------
// Scenario and fixture steps
// ---------------------------------------------------------------------------
/** Accounts returns the accepted booking and the Sales owner opens a fix; returns the draft. */
async function openFix(versionId: string): Promise<string> {
  await one(ACC, SQL.reviewReturn, [versionId, 'Synthetic return: please check the passengers', rid()]);
  return (await one<{ versionId: string }>(OWNER, SQL.openRevision, [versionId])).versionId;
}
/** A visa for the four passengers, taken by the desk, with a fix open. */
async function fix() {
  const s = await h.stickerTask();
  return { ...s, draftId: await openFix(s.versionId) };
}

/** Runs owner statements the way the passenger commands of an open draft do. */
async function inPassengerCommand(run: () => Promise<unknown>): Promise<void> {
  await resetActor(db);
  await owner(`select set_config('authz.passenger_draft', 'on:' || txid_current()::text, true)`);
  await run();
  await owner(`select set_config('authz.passenger_draft', '', true)`);
}
/** An image row of the passenger as they are now ('touched' with values, 'added' without). */
const setImage = (draftId: string, seq: number, opts: { kind?: 'touched' | 'added'; nameChanged?: boolean } = {}) =>
  inPassengerCommand(() => owner(
    `insert into authz.booking_draft_passenger_images (booking_version_id, deal_id, legal_entity_id, seq, kind, traveller_id, name_changed,
       passenger, passport, created_by)
     select $1::uuid, t.deal_id, t.legal_entity_id, t.seq, $3::text, t.id, $4::boolean,
       case when $3::text = 'touched' then to_jsonb(t) end,
       case when $3::text = 'touched' then (select to_jsonb(x) from public.traveller_identities x where x.traveller_id = t.id) end, $5::uuid
     from public.deal_travellers t where t.deal_id = $2::uuid and t.seq = $6::integer`,
    [draftId, DEAL, opts.kind ?? 'touched', opts.nameChanged ?? false, OWNER.userId, seq]));
/** The draft gives the number to another person. */
async function renamed(draftId: string, seq: number): Promise<void> {
  await setImage(draftId, seq, { nameChanged: true });
  await inPassengerCommand(() => owner('update public.deal_travellers set full_name = $3 where deal_id = $1 and seq = $2', [DEAL, seq, DRAFT_NAME]));
}
/** The draft takes the passenger off the booking. */
async function removed(draftId: string, seq: number): Promise<void> {
  await setImage(draftId, seq, { nameChanged: true });
  await inPassengerCommand(() => owner('delete from public.deal_travellers where deal_id = $1 and seq = $2', [DEAL, seq]));
}
/** The draft adds a passenger under a new number. */
async function added(draftId: string, seq: number): Promise<void> {
  await resetActor(db);
  await owner(`insert into public.deal_travellers (deal_id, legal_entity_id, seq, full_name, traveller_type)
    select id, legal_entity_id, $2, $3, 'adult' from public.deals where id = $1`, [DEAL, seq, DRAFT_NAME]);
  await setImage(draftId, seq, { kind: 'added' });
}
/** The draft's editor corrected the live passport row. */
async function corrected(seq: number, set: string): Promise<void> {
  await resetActor(db);
  await owner(`update public.traveller_identities x set ${set}, row_version = x.row_version + 1
    from public.deal_travellers t where t.id = x.traveller_id and t.deal_id = $1 and t.seq = $2`, [DEAL, seq]);
}

/** The whole live passport row, or null. */
async function live(seq: number): Promise<Row | null> {
  await resetActor(db);
  const [r] = await owner<{ j: Row }>(`select to_jsonb(x) as j from public.traveller_identities x
    join public.deal_travellers t on t.id = x.traveller_id where t.deal_id = $1 and t.seq = $2`, [DEAL, seq]);
  return r?.j ?? null;
}
async function passenger(seq: number): Promise<Row | null> {
  await resetActor(db);
  const [r] = await owner<{ j: Row }>('select to_jsonb(t) as j from public.deal_travellers t where t.deal_id = $1 and t.seq = $2', [DEAL, seq]);
  return r?.j ?? null;
}
async function image(seq: number): Promise<Image | null> {
  await resetActor(db);
  const [r] = await owner<Image>(`select kind, name_changed, traveller_id, passenger, passport
    from authz.booking_draft_passenger_images where deal_id = $1 and seq = $2`, [DEAL, seq]);
  return r ?? null;
}
const imageCount = async () => {
  await resetActor(db);
  return (await owner<{ n: number }>('select count(*)::int as n from authz.booking_draft_passenger_images'))[0]!.n;
};
/** Details of the passport saves recorded so far, oldest first. */
const saves = async () => (await h.audits('booking.traveller_identity_saved')).map((a) => a.details);
/** Everything a refused save must leave as it was. */
async function stored() {
  await resetActor(db);
  const rows = async (sql: string) => (await owner<{ j: string }>(sql, [DEAL])).map((r) => r.j);
  return {
    passengers: await rows('select to_jsonb(t)::text as j from public.deal_travellers t where t.deal_id = $1 order by t.seq'),
    passports: await rows('select to_jsonb(t)::text as j from public.traveller_identities t where t.deal_id = $1 order by t.traveller_id'),
    images: await rows('select to_jsonb(t)::text as j from authz.booking_draft_passenger_images t where t.deal_id = $1 order by t.seq'),
    applications: await rows('select to_jsonb(t)::text as j from public.visa_applications t where t.deal_id = $1 order by t.id'),
    versions: await rows('select to_jsonb(t)::text as j from public.booking_versions t where t.deal_id = $1 order by t.id'),
    saves: (await saves()).length,
  };
}

/** The passenger drawer (or a direct call) as `actor`. */
const drawer = (actor: Actor, seq: number, expected: number, fields: Row) =>
  one<IdentityAnswer>(actor, SQL.identity, [DEAL, seq, expected, JSON.stringify(fields)]);
const tryDrawer = (actor: Actor, seq: number, expected: number, fields: Row) =>
  attempt<IdentityAnswer>(actor, SQL.identity, [DEAL, seq, expected, JSON.stringify(fields)]);
/** The Visa work page: one row, with the application as the page shows it. */
async function visaPage(taskId: string, seq: number, fields: Row, actor: Actor = VISA_A) {
  const a = await h.app(taskId, seq, actor);
  return attempt<Row>(actor, SQL.setRow, [a.applicationId, a.rowVersion, JSON.stringify(fields), rid()]);
}
/** An internal function as the table owner, with the claims of `actor`; a refusal is rolled back and named. */
async function internal<T>(actor: Actor, sql: string, params: unknown[]): Promise<{ ok: true; value: T } | { ok: false; error: string; code?: string; hint?: string }> {
  await resetActor(db);
  await db.exec('savepoint internal_call');
  try {
    await owner(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claimsFor(actor))]);
    const [r] = await owner<{ r: T }>(sql, params);
    await resetActor(db);
    await db.exec('release savepoint internal_call');
    return { ok: true, value: r!.r };
  } catch (e) {
    await db.exec('rollback to savepoint internal_call');
    await resetActor(db);
    const err = e as { message: string; code?: string; hint?: string };
    return { ok: false, error: err.message, code: err.code, hint: err.hint };
  }
}
const WRITE = 'select authz.traveller_identity_write($1, $2, $3, $4::jsonb, $5, null) as r';

// ---------------------------------------------------------------------------
describe('without a draft that follows a confirmed version (W1)', () => {
  it('a first draft and an accepted booking without a draft: every save writes the live row and keeps no image', async () => {
    await asOwner(db, async () => {
      const s = await h.stickerTask(); // the first draft saved the details of all four
      expect(await imageCount()).toBe(0);
      expect(new Set((await saves()).map((d) => d.route))).toEqual(new Set(['editor']));

      expect(await visaPage(s.taskId, 1, { passportNumber: NEW_NUMBER })).toMatchObject({ ok: true });
      expect(await live(1)).toMatchObject({ passport_number: NEW_NUMBER, date_of_birth: '1990-05-17', row_version: 2, updated_by: VISA_A.userId });
      expect(await drawer(VISA_A, 2, 1, details(2, { nationality: 'Nepali' }))).toEqual({ seq: 2, rowVersion: 2 });
      expect(await drawer(OWNER, 3, 1, details(3, { nationality: 'Nepali' }))).toEqual({ seq: 3, rowVersion: 2 });
      expect([(await live(2))!.nationality, (await live(3))!.nationality]).toEqual(['Nepali', 'Nepali']);
      expect((await saves()).slice(-3)).toEqual([
        { seq: 1, changedFields: ['passportNumber'], rowVersion: 2, route: 'desk' },
        { seq: 2, changedFields: ['nationality'], rowVersion: 2, route: 'desk' },
        { seq: 3, changedFields: ['nationality'], rowVersion: 2, route: 'editor' },
      ]);
      expect(await imageCount()).toBe(0);
    });
  });
});

describe('the draft editor in a fix (W2, W3)', () => {
  it('W2: the accepted rows are kept before the first write, and the draft gets the new values', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      const before = { passenger: await passenger(2), passport: await live(2) };
      // A refused save keeps nothing.
      expect(await tryDrawer(OWNER, 2, 7, details(2))).toMatchObject({ ok: false, error: 'version_changed', code: 'PT409' });
      expect(await tryDrawer(OWNER, 2, 1, details(2, { passportNumber: 'AB1' }))).toMatchObject({ ok: false, error: 'invalid_input', hint: 'passportNumber' });
      expect(await imageCount()).toBe(0);

      expect(await drawer(OWNER, 2, 1, details(2, { passportNumber: NEW_NUMBER }))).toEqual({ seq: 2, rowVersion: 2 });
      expect(await image(2)).toEqual({ kind: 'touched', name_changed: false, traveller_id: before.passenger!.id, ...before });
      expect(await live(2)).toMatchObject({ passport_number: NEW_NUMBER, row_version: 2 });
      expect((await saves()).at(-1)).toEqual({ seq: 2, changedFields: ['passportNumber'], rowVersion: 2, route: 'editor' });
      // The desk goes on reading the accepted number and its row version.
      expect((await h.app(s.taskId, 2)).passport).toEqual({ number: passportOf(2), identityRowVersion: 1 });
    });
  });

  it('W3: with an image the live row alone is written, for an edited, a renamed and an added passenger', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await setImage(s.draftId, 1);
      await renamed(s.draftId, 2);
      await added(s.draftId, 5);
      const images = (await stored()).images;
      expect(await drawer(OWNER, 1, 1, details(1, { passportNumber: 'SYNPASS1' }))).toEqual({ seq: 1, rowVersion: 2 });
      expect(await drawer(OWNER, 2, 1, details(2, { passportNumber: 'SYNPASS2' }))).toEqual({ seq: 2, rowVersion: 2 });
      expect(await drawer(OWNER, 5, 0, details(5, { passportNumber: 'SYNPASS5' }))).toEqual({ seq: 5, rowVersion: 1 });
      expect([(await live(1))!.passport_number, (await live(2))!.passport_number, (await live(5))!.passport_number])
        .toEqual(['SYNPASS1', 'SYNPASS2', 'SYNPASS5']);
      expect((await stored()).images).toEqual(images);
    });
  });
});

describe('a desk in a fix, the passenger unchanged or edited under the same name (W4, W5)', () => {
  it('W4: without an image the live row is written and no image is taken, from the Visa page and by a direct call', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      expect(await visaPage(s.taskId, 1, { passportNumber: NEW_NUMBER })).toMatchObject({ ok: true });
      expect(await drawer(VISA_A, 1, 2, details(1, { passportNumber: 'SYNPASS1' }))).toEqual({ seq: 1, rowVersion: 3 });
      expect(await live(1)).toMatchObject({ passport_number: 'SYNPASS1', row_version: 3, updated_by: VISA_A.userId });
      expect(await imageCount()).toBe(0);
      expect((await saves()).at(-1)).toEqual({ seq: 1, changedFields: ['passportNumber'], rowVersion: 3, route: 'desk' });
    });
  });

  it('W5: the accepted record gets every value; the live row only the fields the desk changed', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await setImage(s.draftId, 2);
      await corrected(2, `date_of_birth = '1991-06-18', email = 'draft@example.test'`);
      const before = (await image(2))!;

      expect(await visaPage(s.taskId, 2, { passportNumber: NEW_NUMBER })).toMatchObject({ ok: true });
      const kept = (await image(2))!;
      expect(kept).toMatchObject({ kind: 'touched', name_changed: false, traveller_id: before.traveller_id, passenger: before.passenger });
      expect({ ...kept.passport, updated_at: null }).toEqual({
        ...before.passport, passport_number: NEW_NUMBER, row_version: 2, updated_by: VISA_A.userId, updated_at: null });
      // The correction made in the draft is still there.
      expect(await live(2)).toMatchObject({ passport_number: NEW_NUMBER, date_of_birth: '1991-06-18', email: 'draft@example.test', row_version: 3 });
      expect((await saves()).at(-1)).toEqual({ seq: 2, changedFields: ['passportNumber'], rowVersion: 2, route: 'desk', target: 'both' });
      expect((await h.app(s.taskId, 2)).passport).toEqual({ number: NEW_NUMBER, identityRowVersion: 2 });
    });
  });

  it('W5: the row version is checked against the accepted record, not the live row', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await setImage(s.draftId, 2);
      await corrected(2, `nationality = 'Nepali'`);
      await corrected(2, `nationality = 'Bhutanese'`);
      expect((await live(2))!.row_version).toBe(3);
      expect(await tryDrawer(VISA_A, 2, 3, details(2, { passportNumber: NEW_NUMBER }))).toMatchObject({ ok: false, error: 'version_changed', code: 'PT409' });
      expect(await drawer(VISA_A, 2, 1, details(2, { passportExpiry: '2031-02-28' }))).toEqual({ seq: 2, rowVersion: 2 });
      expect((await image(2))!.passport).toMatchObject({ passport_expiry: '2031-02-28', nationality: 'Indian', row_version: 2 });
      expect(await live(2)).toMatchObject({ passport_expiry: '2031-02-28', nationality: 'Bhutanese', row_version: 4 });
    });
  });

  it('W5: a first entry and a cleared entry of the accepted record; a save that changes nothing leaves the live row', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await resetActor(db);
      await owner(`delete from public.traveller_identities x using public.deal_travellers t
        where t.id = x.traveller_id and t.deal_id = $1 and t.seq = 3`, [DEAL]);
      await setImage(s.draftId, 3);
      expect((await image(3))!.passport).toBeNull();
      expect((await h.app(s.taskId, 3)).passport).toEqual({ number: null, identityRowVersion: null });

      // First entry: no live row yet, then the same person's row.
      expect(await drawer(VISA_A, 3, 0, details(3))).toEqual({ seq: 3, rowVersion: 1 });
      const first = (await image(3))!;
      expect(first.passport).toMatchObject({ traveller_id: first.traveller_id, deal_id: DEAL, passport_number: passportOf(3),
        date_of_birth: '1990-05-17', row_version: 1, updated_by: VISA_A.userId, extra_phones: [] });
      expect(await live(3)).toMatchObject({ passport_number: passportOf(3), row_version: 1 });

      // Nothing changed: the accepted row moves, the live row does not.
      const same = await live(3);
      expect(await drawer(VISA_A, 3, 1, details(3))).toEqual({ seq: 3, rowVersion: 2 });
      expect(await live(3)).toEqual(same);

      // Cleared: the accepted row is empty; what only the draft holds stays on the live row.
      await corrected(3, `email = 'draft@example.test'`);
      expect(await drawer(VISA_A, 3, 2, { dateOfBirth: null, nationality: null, passportNumber: null, passportExpiry: null }))
        .toEqual({ seq: 3, rowVersion: 0 });
      expect((await image(3))!.passport).toBeNull();
      expect(await live(3)).toMatchObject({ email: 'draft@example.test', date_of_birth: null, nationality: null, passport_number: null, passport_expiry: null });
    });
  });

  it('W5: the accepted age of a child follows a new date of birth on the accepted trip start', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      // The draft moves the trip start across the birthday below.
      await h.saveTrip(OWNER, s.draftId, await h.versionRv(s.draftId), { ...TRIP, start: '2026-12-20', end: '2026-12-23' });
      await setImage(s.draftId, 4);
      await setImage(s.draftId, 2);
      expect((await image(4))!.passenger!.age_years).toBe(9);
      expect(await drawer(VISA_A, 4, 1, details(4, { dateOfBirth: '2019-12-15' }))).toEqual({ seq: 4, rowVersion: 2, ageYears: 6 });
      expect((await image(4))!.passenger!.age_years).toBe(6); // on 2026-12-10
      expect((await passenger(4))!.age_years).toBe(7); // the draft: on 2026-12-20
      // A date of birth outside 0 to 17 years leaves the age as it is; an adult has none.
      expect(await drawer(VISA_A, 4, 2, details(4))).toEqual({ seq: 4, rowVersion: 3 });
      expect((await image(4))!.passenger!.age_years).toBe(6);
      const adult = (await image(2))!.passenger;
      expect(await drawer(VISA_A, 2, 1, details(2, { dateOfBirth: '2019-12-15' }))).toEqual({ seq: 2, rowVersion: 2 });
      expect((await image(2))!.passenger).toEqual(adult);
    });
  });

  it('W4: the answer to a desk shows the age on the accepted trip and no draft row version', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await h.saveTrip(OWNER, s.draftId, await h.versionRv(s.draftId), { ...TRIP, start: '2026-12-20', end: '2026-12-23' });
      expect(await drawer(VISA_A, 4, 1, details(4, { dateOfBirth: '2019-12-15' }))).toEqual({ seq: 4, rowVersion: 2, ageYears: 6 }); // on 2026-12-10
      expect((await passenger(4))!.age_years).toBe(7); // the draft: on 2026-12-20
      expect(await imageCount()).toBe(0);
      // The draft's editor gets the draft's age, as before.
      expect(await drawer(OWNER, 4, 2, details(4, { dateOfBirth: '2018-12-15' }))).toMatchObject({ seq: 4, rowVersion: 3, ageYears: 8 });
    });
  });

  it('W5: a date of birth after a marriage date held by the draft is refused in the function\'s own words and nothing is written', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await setImage(s.draftId, 2);
      await corrected(2, `date_of_marriage = '2015-02-14'`);
      const before = await stored();
      expect(await tryDrawer(VISA_A, 2, 1, details(2, { dateOfBirth: '2016-03-01' })))
        .toMatchObject({ ok: false, error: 'invalid_input', code: '22023', hint: 'dateOfMarriage' });
      expect(await stored()).toEqual(before);
    });
  });
});

describe('a desk in a fix, the passenger renamed, removed or added by the draft (W6, W7)', () => {
  it('W6: a passport save waits for the draft; nothing is written, and the other fields of the row still save', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await renamed(s.draftId, 2);
      await removed(s.draftId, 3);
      const before = await stored();
      for (const seq of [2, 3]) {
        expect(await tryDrawer(VISA_A, seq, 1, details(seq, { passportNumber: NEW_NUMBER })), `direct, ${seq}`).toMatchObject(REFUSED_NAME_CHANGE);
        expect(await visaPage(s.taskId, seq, { passportNumber: NEW_NUMBER, remark: 'Synthetic remark' }), `page, ${seq}`).toMatchObject(REFUSED_NAME_CHANGE);
      }
      expect(await stored()).toEqual(before);

      // The page posts the number it shows: unchanged, so the rest of the row saves.
      for (const seq of [2, 3]) {
        expect(await visaPage(s.taskId, seq, { passportNumber: passportOf(seq), remark: 'Synthetic remark' })).toMatchObject({ ok: true });
        expect(await h.app(s.taskId, seq)).toMatchObject({ remark: 'Synthetic remark', passport: { number: passportOf(seq), identityRowVersion: 1 } });
      }
      const after = await stored();
      expect({ ...after, applications: null }).toEqual({ ...before, applications: null });
    });
  });

  it('W6: a passport number of the wrong form is still refused as such', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await removed(s.draftId, 3);
      expect(await visaPage(s.taskId, 3, { passportNumber: 'AB1' })).toMatchObject({ ok: false, error: 'invalid_input', code: '22023', hint: 'passportNumber' });
    });
  });

  it('W7: a passenger the draft added is not found by a desk', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await added(s.draftId, 5);
      const before = await stored();
      // The desk's right covers the passengers of the accepted visa only.
      expect(await tryDrawer(VISA_A, 5, 0, details(5))).toMatchObject({ ok: false, error: 'not_authorized', code: '42501' });
      // The writer itself, on the desk route, for a caller who may edit the draft.
      expect(await internal(OWNER, WRITE, [DEAL, 5, 0, JSON.stringify(details(5)), 'desk'])).toMatchObject({ ok: false, error: 'not_found', code: 'P0002' });
      expect(await stored()).toEqual(before);
    });
  });
});

describe('a person who is both an editor of the draft and the desk (3.4)', () => {
  it.each([['Sales', OWNER], ['the branch Manager', MANAGER]] as Array<[string, Actor]>)(
    '%s with the Visa role: the passenger drawer follows the draft, the Visa work page is the desk', async (_who, person) => {
      await asOwner(db, async () => {
        const s = await h.stickerTask({ take: false });
        const draftId = await openFix(s.versionId);
        await h.addRole(person.userId!, 'visa');
        await one(person, SQL.claim, [s.taskId]);

        // Visa page, no image: the live row, and no image is taken.
        expect(await visaPage(s.taskId, 1, { passportNumber: NEW_NUMBER }, person)).toMatchObject({ ok: true });
        expect(await live(1)).toMatchObject({ passport_number: NEW_NUMBER, row_version: 2 });
        expect(await image(1)).toBeNull();
        expect((await saves()).at(-1)).toMatchObject({ seq: 1, route: 'desk' });
        // Drawer, no image: the image first.
        expect(await drawer(person, 2, 1, details(2, { passportNumber: NEW_NUMBER }))).toEqual({ seq: 2, rowVersion: 2 });
        expect((await image(2))!.passport).toMatchObject({ passport_number: passportOf(2), row_version: 1 });
        expect((await saves()).at(-1)).toMatchObject({ seq: 2, route: 'editor' });
        // Renamed in the draft: the page waits, the drawer saves for the draft.
        await renamed(draftId, 3);
        expect(await visaPage(s.taskId, 3, { passportNumber: NEW_NUMBER }, person)).toMatchObject(REFUSED_NAME_CHANGE);
        expect(await drawer(person, 3, 1, details(3, { passportNumber: NEW_NUMBER }))).toEqual({ seq: 3, rowVersion: 2 });
        expect(await live(3)).toMatchObject({ passport_number: NEW_NUMBER });
        expect((await image(3))!.passport).toMatchObject({ passport_number: passportOf(3), row_version: 1 });
      });
    });
});

describe('what the desks read (2.8)', () => {
  it('the accepted passport of a renamed and a removed passenger, none for an added one, the live row otherwise', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await setImage(s.draftId, 1, { kind: 'added' });
      await renamed(s.draftId, 2);
      await corrected(2, `passport_number = 'SYNPASS2'`);
      await removed(s.draftId, 3);
      await corrected(4, `passport_number = 'SYNPASS4'`);
      const accepted = [null, passportOf(2), passportOf(3), 'SYNPASS4'];

      type Identity = { passportNumber: string | null };
      const applicants = await internal<Array<{ seq: number; identity: (Identity & { rowVersion: number }) | null }>>(
        VISA_A, 'select authz.visa_applicants_json($1, true) as r', [s.taskId]);
      const flight = await internal<Array<{ seq: number; identity: Identity }>>(
        VISA_A, 'select authz.flight_travellers_json($1, $2, true) as r', [s.taskId, s.versionId]);
      const participants = await internal<Array<{ seq: number } & Identity>>(
        VISA_A, 'select authz.task_participants_json($1, true) as r', [s.taskId]);
      if (!applicants.ok || !flight.ok || !participants.ok) throw new Error(JSON.stringify([applicants, flight, participants]));
      expect(applicants.value.map((x) => x.identity?.passportNumber ?? null)).toEqual(accepted);
      expect(applicants.value.map((x) => x.identity?.rowVersion ?? null)).toEqual([null, 1, 1, 2]);
      expect(flight.value.map((x) => x.identity.passportNumber)).toEqual(accepted);
      expect(participants.value.map((x) => x.passportNumber)).toEqual(accepted);

      const page = await h.applicants(s.taskId);
      expect(page.map((a) => [a.seq, a.passport])).toEqual([
        [1, { number: null, identityRowVersion: null }], [2, { number: passportOf(2), identityRowVersion: 1 }],
        [3, { number: passportOf(3), identityRowVersion: 1 }], [4, { number: 'SYNPASS4', identityRowVersion: 2 }]]);
      // No name and no number of the draft reaches the desk.
      const seen = JSON.stringify([await h.workspace(s.taskId), applicants.value, flight.value, participants.value]);
      expect(seen).not.toContain(DRAFT_NAME);
      expect(seen).not.toContain('SYNPASS2');
    });
  });

  it('one row at most: none for a number the Deal does not have or a passenger without details', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      await added(s.draftId, 5);
      await drawer(OWNER, 5, 0, details(5));
      await resetActor(db);
      const n = async (seq: number) => (await owner<{ n: number }>('select count(*)::int as n from authz.traveller_identity_current($1, $2)', [DEAL, seq]))[0]!.n;
      expect([await n(1), await n(5), await n(9)]).toEqual([1, 0, 0]);
    });
  });
});

describe('a change after confirmation', () => {
  it('open: as in a fix. Sent to the Manager: an accepted passenger answers wrong_state without a hint and nothing moves', async () => {
    await asOwner(db, async () => {
      const b = await c.approvedDeal([HOTEL_ITEM, VISA_ITEM]);
      await c.supplierBooked(c.taskOf(b, 'hotel'));
      await one(VISA_A, SQL.claim, [c.taskOf(b, 'visa')]);
      const cr = await c.requestChange({ itemIds: [b.itemIds[0]!] });
      const v = await c.openChange(cr.changeRequestId);
      await setImage(v.versionId, 2);
      await setImage(v.versionId, 3, { nameChanged: true });
      const accepted = (await image(2))!.passport!;
      const fields = { dateOfBirth: accepted.date_of_birth, nationality: accepted.nationality, passportExpiry: accepted.passport_expiry };
      const rv = accepted.row_version as number;

      expect(await drawer(VISA_A, 2, rv, { ...fields, passportNumber: NEW_NUMBER })).toEqual({ seq: 2, rowVersion: rv + 1 });
      expect((await image(2))!.passport).toMatchObject({ passport_number: NEW_NUMBER, row_version: rv + 1 });
      expect(await live(2)).toMatchObject({ passport_number: NEW_NUMBER });
      expect(await tryDrawer(VISA_A, 3, rv, { ...fields, passportNumber: NEW_NUMBER })).toMatchObject(REFUSED_NAME_CHANGE);

      const edited = await c.editHotel(b.itemIds[0]!, v.versionId, await c.versionRv(v.versionId));
      await c.newTotal(v.versionId, edited);
      // A changed name needs an ID attached in this draft before the change can be sent (20261228000500).
      await h.storeIdProof(OWNER, DEAL, 3);
      await c.submitChange(cr.changeRequestId, [b.itemIds[0]!]);
      const before = await stored();
      for (const seq of [1, 2]) {
        const expected = seq === 2 ? rv + 1 : ((await live(1))!.row_version as number);
        const answer = await tryDrawer(VISA_A, seq, expected, { ...fields, passportNumber: 'SYNPASS9' });
        expect(answer).toMatchObject({ ok: false, error: 'wrong_state', code: '55000' });
        expect(answer.ok ? null : (answer.hint || null)).toBeNull();
      }
      expect(await tryDrawer(VISA_A, 3, rv, { ...fields, passportNumber: 'SYNPASS9' })).toMatchObject(REFUSED_NAME_CHANGE);
      expect(await stored()).toEqual(before);
      expect((await c.crRow(cr.changeRequestId)).status).toBe('requested');
    });
  });
});

describe('the name the form showed', () => {
  const SHOWN = 'select public.traveller_identity_save($1, $2, $3, $4::jsonb, $5) as r';
  const save = (actor: Actor, seq: number, expected: number, fields: Row, name: string | null) =>
    attempt<IdentityAnswer>(actor, SHOWN, [DEAL, seq, expected, JSON.stringify(fields), name]);
  const respelled = (name: string) => `  ${name.toUpperCase().replace(/ /g, '  ')} `;

  it('without a draft: the same name saves, also with other capitals and spaces; another name is not_found and writes nothing', async () => {
    await asOwner(db, async () => {
      await h.stickerTask();
      const name = (await passenger(1))!.full_name as string;
      expect(await save(OWNER, 1, 1, details(1, { nationality: 'Nepali' }), name)).toMatchObject({ ok: true, value: { seq: 1, rowVersion: 2 } });
      expect(await save(VISA_A, 1, 2, details(1, { nationality: 'Bhutanese' }), respelled(name))).toMatchObject({ ok: true, value: { seq: 1, rowVersion: 3 } });
      const before = await stored();
      for (const actor of [OWNER, VISA_A]) {
        for (const other of [DRAFT_NAME, '']) {
          expect(await save(actor, 1, 3, details(1, { passportNumber: NEW_NUMBER }), other)).toMatchObject({ ok: false, error: 'not_found', code: 'P0002' });
        }
      }
      // A person without a right to the Deal learns nothing about the name.
      for (const other of [name, DRAFT_NAME]) expect(await save(ACC, 1, 3, details(1), other)).toMatchObject({ ok: false, error: 'not_authorized', code: '42501' });
      expect(await stored()).toEqual(before);
      expect(await save(OWNER, 1, 3, details(1), null)).toMatchObject({ ok: true, value: { seq: 1, rowVersion: 4 } });
      expect(await drawer(OWNER, 1, 4, details(1, { nationality: 'Nepali' }))).toEqual({ seq: 1, rowVersion: 5 });
    });
  });

  it('in a fix: the name of the draft saves for a renamed passenger, the accepted name does not', async () => {
    await asOwner(db, async () => {
      const s = await fix();
      const name = (await passenger(2))!.full_name as string;
      await renamed(s.draftId, 2);
      const before = await stored();
      expect(await save(OWNER, 2, 1, details(2, { passportNumber: NEW_NUMBER }), name)).toMatchObject({ ok: false, error: 'not_found', code: 'P0002' });
      expect(await stored()).toEqual(before);
      expect(await save(OWNER, 2, 1, details(2, { passportNumber: NEW_NUMBER }), DRAFT_NAME)).toMatchObject({ ok: true, value: { seq: 2, rowVersion: 2 } });
      expect(await live(2)).toMatchObject({ passport_number: NEW_NUMBER });
      expect((await stored()).images).toEqual(before.images);
    });
  });
});

describe('access', () => {
  it('the route is one of two words', async () => {
    await asOwner(db, async () => {
      await fix();
      for (const route of ['accounts', null]) {
        expect(await internal(OWNER, WRITE, [DEAL, 1, 1, JSON.stringify(details(1)), route])).toMatchObject({ ok: false, error: 'invalid_input', code: '22023', hint: 'route' });
      }
    });
  });

  it('no API role may call the two new functions; the replaced commands keep their callers', async () => {
    await asOwner(db, async () => {
      const calls = [
        `select authz.traveller_identity_write('${DEAL}'::uuid, 1, 1, '{}'::jsonb, 'desk', null)`,
        `select * from authz.traveller_identity_current('${DEAL}'::uuid, 1)`,
      ];
      for (const actor of [VISA_A, OWNER, MANAGER, ACC, ANON, { userId: null, role: 'service_role' as const }]) {
        for (const sql of calls) {
          await setActor(db, actor);
          await expectDbError(db, () => db.query(sql), { code: '42501' });
          await resetActor(db);
        }
      }
      expect(await owner(`select p.oid::regprocedure::text as name, has_function_privilege('anon', p.oid, 'execute') as anon,
          has_function_privilege('authenticated', p.oid, 'execute') as staff
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname in ('traveller_identity_save', 'visa_application_set_row') order by p.oid::regprocedure::text collate "C"`)).toEqual([
        { name: 'traveller_identity_save(uuid,integer,integer,jsonb)', anon: false, staff: true },
        { name: 'traveller_identity_save(uuid,integer,integer,jsonb,text)', anon: false, staff: true },
        { name: 'visa_application_set_row(uuid,integer,jsonb,uuid)', anon: false, staff: true }]);
    });
  });
});
