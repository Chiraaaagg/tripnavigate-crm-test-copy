import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, claimsFor, createTestDb, expectDbError, resetActor } from '../helpers/db';
import { TRAVELLERS } from './acc-support';
import { ACC, DEAL, HOTEL_ITEM, OWNER, REASON, SQLB, VISA_ITEM, rid } from './acc3-relb-support';
import { auditHelpers } from './audit-support';
import { TRAVELLERS_SQL } from './b1-support';
import { CONFLICT_STATE } from '../helpers/sqlstates';

/**
 * Batch 1 release 2 (20261228000100, 20261228000700): the images of the
 * accepted passengers while a draft that follows a confirmed version is open,
 * their guard, the draft an ID file was attached in, which files leave with a
 * name, the highest passenger number, and the passenger save in a fix and in a
 * change. State another command would write is set as table
 * owner. Every case runs in its own rolled-back transaction; synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = auditHelpers(() => db);
const { one, owner } = h;

type Kind = 'change' | 'fix';
/** Table owner with the Sales owner's sign-in, as inside a definer command. */
const asCommand = async () => {
  await resetActor(db);
  await owner(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claimsFor(OWNER))]);
};
const flagOn = () => owner(`select set_config('authz.passenger_draft', 'on:' || txid_current()::text, true)`);
const flagOff = () => owner(`select set_config('authz.passenger_draft', '', true)`);
const flagIsOn = async () => (await owner<{ v: boolean }>(
  `select coalesce(current_setting('authz.passenger_draft', true), '') = 'on:' || txid_current()::text as v`))[0]!.v;

/** A hotel and a visa for four accepted people, then the draft of a change or of a fix. */
async function draftOf(kind: Kind): Promise<{ versionId: string; baseId: string }> {
  const b = await h.approvedDeal([HOTEL_ITEM, VISA_ITEM]);
  let versionId: string;
  if (kind === 'change') {
    await h.supplierBooked(h.taskOf(b, 'hotel'));
    const cr = await h.requestChange({ itemIds: [b.itemIds[0]!] });
    versionId = (await h.openChange(cr.changeRequestId)).versionId;
  } else {
    await one(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [b.versionId, REASON, rid()]);
    versionId = (await one<{ versionId: string }>(OWNER, SQLB.openRevision, [b.versionId])).versionId;
  }
  await asCommand();
  return { versionId, baseId: b.versionId };
}
const take = async (versionId: string, seq: number) => (await owner<{ r: boolean }>(
  'select authz.draft_passenger_image_take(v, $2) as r from public.booking_versions v where v.id = $1', [versionId, seq]))[0]!.r;
/** The stored rows of one passenger, whole, as text. */
const live = async (seq: number) => (await owner<{ id: string; passenger: string; passport: string | null }>(
  `select t.id, to_jsonb(t)::text as passenger,
          (select to_jsonb(x)::text from public.traveller_identities x where x.traveller_id = t.id) as passport
   from public.deal_travellers t where t.deal_id = $1 and t.seq = $2`, [DEAL, seq]))[0]!;
const images = () => owner<{ seq: number; kind: string; name_changed: boolean; traveller_id: string; created_by: string;
  passenger: string | null; passport: string | null }>(
  `select seq, kind, name_changed, traveller_id, created_by, passenger::text as passenger, passport::text as passport
   from authz.booking_draft_passenger_images where deal_id = $1 order by seq`, [DEAL]);
const audits = (action: string) => owner<{ target_type: string; target_id: string; details: Record<string, unknown> }>(
  'select target_type, target_id, details from public.audit_events where action = $1 order by occurred_at, id', [action]);
const INSERT_ADDED = `insert into authz.booking_draft_passenger_images
  (booking_version_id, deal_id, legal_entity_id, seq, kind, traveller_id, created_by)
  select v.id, v.deal_id, v.legal_entity_id, $2::integer, 'added', gen_random_uuid(), $3::uuid from public.booking_versions v where v.id = $1`;

describe('the images are written by the passenger commands only', () => {
  it('no API role reaches the table or the two functions; row security is on', async () => {
    const rows = await owner<{ role: string; tbl: boolean; guard: boolean; take: boolean }>(
      `select r.role,
              has_table_privilege(r.role, 'authz.booking_draft_passenger_images', 'select, insert, update, delete') as tbl,
              has_function_privilege(r.role, 'authz.booking_draft_passenger_images_guard()', 'execute') as guard,
              has_function_privilege(r.role, 'authz.draft_passenger_image_take(public.booking_versions, integer)', 'execute') as take
       from unnest(array['anon', 'authenticated', 'service_role']) as r(role)`);
    expect(rows).toEqual(['anon', 'authenticated', 'service_role'].map((role) => ({ role, tbl: false, guard: false, take: false })));
    expect(await owner(`select c.relrowsecurity as rls, (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
      from pg_class c where c.oid = 'authz.booking_draft_passenger_images'::regclass`)).toEqual([{ rls: true, policies: 0 }]);
  });

  it('without the flag of this transaction no row is added, changed or deleted, also by the table owner', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      expect(await take(d.versionId, 1)).toBe(true);
      const refusedAll = async () => {
        for (const run of [
          () => owner(INSERT_ADDED, [d.versionId, 5, OWNER.userId]),
          () => owner('update authz.booking_draft_passenger_images set name_changed = true where deal_id = $1', [DEAL]),
          () => owner('delete from authz.booking_draft_passenger_images where deal_id = $1', [DEAL]),
        ]) await expectDbError(db, run, { code: '42501', message: /^passenger images are written by the passenger commands only$/ });
      };
      await refusedAll();
      await owner(`select set_config('authz.passenger_draft', 'on:1', true)`);
      await refusedAll();
      expect((await images()).map((i) => [i.seq, i.name_changed])).toEqual([[1, false]]);
    });
  });

  it('under the flag the mark and the two parts may change, the identity of the row may not', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      await take(d.versionId, 1);
      await flagOn();
      for (const set of [`booking_version_id = '${d.baseId}'`, 'deal_id = gen_random_uuid()', 'legal_entity_id = gen_random_uuid()', 'seq = 7',
        `kind = 'added'`, 'traveller_id = gen_random_uuid()', `created_by = '${ACC.userId}'`, `created_at = created_at - interval '1 day'`]) {
        await expectDbError(db, () => owner(`update authz.booking_draft_passenger_images set ${set} where deal_id = $1`, [DEAL]), { code: '42501' });
      }
      await owner(`update authz.booking_draft_passenger_images
        set name_changed = true, passport = null, passenger = passenger || '{"age_years": 3}'::jsonb, updated_at = now() where deal_id = $1`, [DEAL]);
      const [image] = await images();
      expect([image!.name_changed, image!.passport, (JSON.parse(image!.passenger!) as { age_years: number }).age_years]).toEqual([true, null, 3]);
      await owner('delete from authz.booking_draft_passenger_images where deal_id = $1', [DEAL]);
      expect(await images()).toEqual([]);
    });
  });

  it('an added mark holds no value, a touched image always holds the passenger, and a number has one row', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      await flagOn();
      await owner(INSERT_ADDED, [d.versionId, 5, OWNER.userId]);
      for (const set of [`passenger = '{}'::jsonb`, `passport = '{}'::jsonb`, 'name_changed = true']) {
        await expectDbError(db, () => owner(`update authz.booking_draft_passenger_images set ${set} where deal_id = $1`, [DEAL]), { code: '23514' });
      }
      await expectDbError(db, () => owner(INSERT_ADDED, [d.versionId, 5, OWNER.userId]), { code: '23505' });
      await take(d.versionId, 1);
      await flagOn();
      await expectDbError(db, () => owner('update authz.booking_draft_passenger_images set passenger = null where deal_id = $1 and seq = 1', [DEAL]),
        { code: '23514' });
    });
  });
});

describe.each<Kind>(['fix', 'change'])('one image is taken in a %s', (kind) => {
  it('it holds the whole passenger and passport rows, once, with one history row that carries no value', async () => {
    await asOwner(db, async () => {
      const d = await draftOf(kind);
      const [first, fourth] = [await live(1), await live(4)];
      expect(first.passport).not.toBeNull();
      expect(await take(d.versionId, 1)).toBe(true);
      const image = { kind: 'touched', name_changed: false, created_by: OWNER.userId };
      expect(await images()).toEqual([{ ...image, seq: 1, traveller_id: first.id, passenger: first.passenger, passport: first.passport }]);

      // A later write to the passenger leaves the image as it was; a second call takes nothing.
      await owner(`update public.deal_travellers set special_needs = 'Synthetic need' where id = $1`, [first.id]);
      await owner('update public.traveller_identities set row_version = row_version + 1 where traveller_id = $1', [first.id]);
      expect(await take(d.versionId, 1)).toBe(false);

      // A passenger without a passport row.
      await owner('delete from public.traveller_identities where traveller_id = $1', [fourth.id]);
      expect(await take(d.versionId, 4)).toBe(true);
      const all = await images();
      expect(all.map((i) => i.seq)).toEqual([1, 4]);
      expect([all[0]!.passenger, all[0]!.passport]).toEqual([first.passenger, first.passport]);
      expect([all[1]!.traveller_id, all[1]!.passport]).toEqual([fourth.id, null]);

      const [v] = await owner<{ version_no: number }>('select version_no from public.booking_versions where id = $1', [d.versionId]);
      const rows = await audits('booking.passenger_image_taken');
      expect(rows.map((r) => [r.target_type, r.target_id])).toEqual([['booking_version', d.versionId], ['booking_version', d.versionId]]);
      expect(rows.map((r) => r.details).sort((a, b) => Number(a.seq) - Number(b.seq))).toEqual([
        { dealId: DEAL, versionNo: v!.version_no, seq: 1, hasPassport: true },
        { dealId: DEAL, versionNo: v!.version_no, seq: 4, hasPassport: false }]);
    });
  });
});

describe('no image is taken', () => {
  it('for a number without a passenger, a number with an added mark, and a confirmed version', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      expect(await take(d.versionId, 9)).toBe(false);
      expect(await take(d.baseId, 1)).toBe(false);
      expect(await owner<{ r: boolean }>('select authz.draft_passenger_image_take(null::public.booking_versions, 1) as r')).toEqual([{ r: false }]);
      await flagOn();
      await owner(INSERT_ADDED, [d.versionId, 2, OWNER.userId]);
      expect(await take(d.versionId, 2)).toBe(false);
      expect((await images()).map((i) => [i.seq, i.kind])).toEqual([[2, 'added']]);
      expect(await audits('booking.passenger_image_taken')).toEqual([]);
    });
  });

  it('in a first draft', async () => {
    await asOwner(db, async () => {
      const first = await h.draft([HOTEL_ITEM, VISA_ITEM]);
      await asCommand();
      expect(await take(first.versionId, 1)).toBe(false);
      expect(await images()).toEqual([]);
    });
  });
});

describe('the flag', () => {
  it('is off again after an image when it was off, and stays on for a command that set it', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      await take(d.versionId, 1);
      expect(await flagIsOn()).toBe(false);
      await flagOn();
      await take(d.versionId, 2);
      expect(await flagIsOn()).toBe(true);
    });
  });
});

describe('the ID files of a passenger whose name or place changes', () => {
  /** The first passenger with one accepted file and one file attached in the draft (set as table owner). */
  async function twoFiles(kind: Kind) {
    const d = await draftOf(kind);
    const added = await h.storeIdProof(OWNER, DEAL, 1);
    await asCommand();
    await owner('update public.traveller_id_proofs set draft_version_id = $1 where id = $2', [d.versionId, added]);
    const files = async () => (await owner<{ f: string }>(
      `select case when id = $2 then 'draft' else 'accepted' end || ':' || status || coalesce(':' || removed_reason, '') as f
       from public.traveller_id_proofs where deal_id = $1 and traveller_seq = 1 order by 1`, [DEAL, added])).map((r) => r.f);
    expect(await files()).toEqual(['accepted:stored', 'draft:stored']);
    return { ...d, added, files };
  }
  const rename = (name: string) => owner('update public.deal_travellers set full_name = $2 where deal_id = $1 and seq = 1', [DEAL, name]);
  const NAME = TRAVELLERS[0]!.fullName;

  it.each<Kind>(['fix', 'change'])('in a %s another name removes the draft file and keeps the accepted one, with one history row', async (kind) => {
    await asOwner(db, async () => {
      const s = await twoFiles(kind);
      await take(s.versionId, 1);
      await flagOn();
      await rename(NAME.toUpperCase());
      expect(await s.files(), 'capital letters only').toEqual(['accepted:stored', 'draft:stored']);
      await rename('Synthetic Traveller Renamed');
      expect(await s.files()).toEqual(['accepted:stored', 'draft:removed:traveller_changed']);
      expect((await audits('booking.id_proof_detached')).map((r) => r.details)).toEqual([
        { dealId: DEAL, fileId: s.added, reason: 'traveller_changed' }]);
      expect(await owner('select removed_by, draft_version_id from public.traveller_id_proofs where id = $1', [s.added]),
        'a removed file keeps the draft it was attached in').toEqual([{ removed_by: OWNER.userId, draft_version_id: s.versionId }]);
      await expectDbError(db, () => owner('update public.traveller_id_proofs set draft_version_id = null where id = $1', [s.added]), { code: '42501' });
    });
  });

  it('typing the accepted name back removes the file attached under the other name', async () => {
    await asOwner(db, async () => {
      const s = await twoFiles('fix');
      await owner('update public.traveller_id_proofs set draft_version_id = null where id = $1', [s.added]);
      await take(s.versionId, 1);
      await flagOn();
      await rename('Synthetic Traveller Renamed');
      expect(await s.files()).toEqual(['accepted:stored', 'draft:stored']);
      await owner('update public.traveller_id_proofs set draft_version_id = $1 where id = $2', [s.versionId, s.added]);
      await rename(NAME);
      expect(await s.files()).toEqual(['accepted:stored', 'draft:removed:traveller_changed']);
    });
  });

  it('a removal removes the draft file and keeps the accepted one', async () => {
    await asOwner(db, async () => {
      const s = await twoFiles('fix');
      await take(s.versionId, 1);
      await flagOn();
      await owner('delete from public.deal_travellers where deal_id = $1 and seq = 1', [DEAL]);
      expect(await s.files()).toEqual(['accepted:stored', 'draft:removed:traveller_removed']);
    });
  });

  it('without the flag, without an image, or with an added mark, every open file goes', async () => {
    const both = ['accepted:removed:traveller_changed', 'draft:removed:traveller_changed'];
    await asOwner(db, async () => {
      const s = await twoFiles('fix');
      await take(s.versionId, 1);
      await flagOff();
      await rename('Synthetic Traveller Renamed');
      expect(await s.files(), 'no flag').toEqual(both);
    });
    await asOwner(db, async () => {
      const s = await twoFiles('fix');
      await flagOn();
      await rename('Synthetic Traveller Renamed');
      expect(await s.files(), 'no image').toEqual(both);
    });
    await asOwner(db, async () => {
      const s = await twoFiles('fix');
      await flagOn();
      await owner(`insert into authz.booking_draft_passenger_images (booking_version_id, deal_id, legal_entity_id, seq, kind, traveller_id, created_by)
        select $1::uuid, t.deal_id, t.legal_entity_id, t.seq, 'added', t.id, $3::uuid from public.deal_travellers t where t.deal_id = $2 and t.seq = 1`,
      [s.versionId, DEAL, OWNER.userId]);
      await rename('Synthetic Traveller Renamed');
      expect(await s.files(), 'added mark').toEqual(both);
    });
  });

  it('a file names only a version of its own Deal as its draft', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      expect(await owner('select count(*)::int as n from public.traveller_id_proofs where draft_version_id is not null')).toEqual([{ n: 0 }]);
      await expectDbError(db, () => owner('update public.traveller_id_proofs set draft_version_id = gen_random_uuid() where deal_id = $1', [DEAL]),
        { code: '23503' });
      await owner('update public.traveller_id_proofs set draft_version_id = $2 where deal_id = $1', [DEAL, d.versionId]);
    });
  });
});

describe('the highest passenger number', () => {
  it('counts the numbers held by the images of an open draft', async () => {
    await asOwner(db, async () => {
      const d = await draftOf('fix');
      const high = async () => (await owner<{ n: number }>('select authz.deal_traveller_seq_high($1) as n', [DEAL]))[0]!.n;
      expect(await high()).toBe(4);
      await flagOn();
      await owner(INSERT_ADDED, [d.versionId, 6, OWNER.userId]);
      expect(await high()).toBe(6);
      await owner('delete from authz.booking_draft_passenger_images where deal_id = $1', [DEAL]);
      expect(await high()).toBe(4);
    });
  });
});

type Passenger = { fullName: string; type: string; seq: number; ageYears?: number; specialNeeds?: string; specialRequests?: string[] };
const FIVE: Passenger = { fullName: 'Synthetic Traveller Five', type: 'adult', seq: 5 };
const RENAMED = 'Synthetic Traveller Renamed';
/** The accepted list with some passengers changed and some left out, by number. */
const listWith = (changed: Array<Partial<Passenger> & { seq: number }>, without: number[] = []): Passenger[] =>
  (TRAVELLERS as Passenger[]).filter((t) => !without.includes(t.seq)).map((t) => ({ ...t, ...changed.find((c) => c.seq === t.seq) }));
const rowVersion = async (versionId: string) => {
  await resetActor(db);
  return h.versionRv(versionId);
};
/** The real passenger save, as the Sales owner; the rest of the case reads as table owner. */
async function save(versionId: string, list: Passenger[]) {
  const r = await h.saveTravellers(OWNER, DEAL, await rowVersion(versionId), list);
  await asCommand();
  return r;
}
/** Every passenger, passport, file and image row of the Deal, whole. */
async function everything() {
  await resetActor(db);
  const rows = async (table: string, order: string) =>
    (await owner<{ j: string }>(`select to_jsonb(t)::text as j from ${table} t where t.deal_id = $1 order by ${order}`, [DEAL])).map((r) => r.j);
  return { passengers: await rows('public.deal_travellers', 'seq'), passports: await rows('public.traveller_identities', 'traveller_id'),
    files: await rows('public.traveller_id_proofs', 'id'), images: await rows('authz.booking_draft_passenger_images', 'seq') };
}
const marks = async () => (await images()).map((i) => `${i.seq}:${i.kind}${i.name_changed ? ':name' : ''}`);
/** Status, removal reason and draft of each ID file, by number. */
const fileList = async () => (await owner<{ f: string }>(
  `select traveller_seq || ':' || status || coalesce(':' || removed_reason, '') || case when draft_version_id is not null then ':draft' else '' end as f
   from public.traveller_id_proofs where deal_id = $1 order by 1`, [DEAL])).map((r) => r.f);
const ACCEPTED_FILES = ['1:stored', '2:stored', '3:stored', '4:stored'];
/** The counts of the last passenger save in the history. */
const lastSave = async () => {
  const d = (await audits('booking.travellers_saved')).at(-1)!.details;
  return { imagesTaken: d.imagesTaken, added: d.added, travellerCount: d.travellerCount, removedCount: d.removedCount };
};
/** A stored ID file of a passenger, attached in the draft (the draft is set as table owner). */
async function attach(versionId: string, seq: number): Promise<void> {
  const id = await h.storeIdProof(OWNER, DEAL, seq);
  await asCommand();
  await owner('update public.traveller_id_proofs set draft_version_id = $1 where id = $2', [versionId, id]);
}
/** A refused save leaves every stored row as it was. */
async function numberRefused(versionId: string, list: Passenger[], place: number): Promise<void> {
  const before = await everything();
  await h.refusedHint(OWNER, TRAVELLERS_SQL, [DEAL, await rowVersion(versionId), JSON.stringify(list)],
    'traveller_seq_reused', new RegExp(`^travellers\\[${place}\\]\\.seq$`), '22023');
  expect(await everything()).toEqual(before);
  await asCommand();
}

describe.each<Kind>(['fix', 'change'])('the passengers saved in a %s', (kind) => {
  it('each touched passenger has one image of the accepted rows, the mark tells whether the name differs, and an added one has a mark', async () => {
    await asOwner(db, async () => {
      const d = await draftOf(kind);
      const accepted = new Map<number, Awaited<ReturnType<typeof live>>>();
      for (const seq of [1, 2, 3, 4]) accepted.set(seq, await live(seq));
      await save(d.versionId, [...listWith([{ seq: 1, fullName: RENAMED }, { seq: 2, fullName: 'SYNTHETIC  traveller Two' },
        { seq: 3, type: 'child', ageYears: 10, specialNeeds: 'Synthetic need', specialRequests: ['vegetarian_meals'] }], [4]), FIVE]);

      expect(await marks()).toEqual(['1:touched:name', '2:touched', '3:touched', '4:touched:name', '5:added']);
      for (const i of (await images()).filter((x) => x.kind === 'touched')) {
        const was = accepted.get(i.seq)!;
        expect([i.traveller_id, i.passenger, i.passport, i.created_by], `passenger ${i.seq}`).toEqual([was.id, was.passenger, was.passport, OWNER.userId]);
      }
      expect((await images())[4]).toMatchObject({ traveller_id: (await live(5)).id, passenger: null, passport: null, created_by: OWNER.userId });
      expect(await owner(`select seq, id, full_name, traveller_type, age_years, special_needs, special_requests from public.deal_travellers
        where deal_id = $1 and seq < 5 order by seq`, [DEAL])).toEqual([
        { seq: 1, id: accepted.get(1)!.id, full_name: RENAMED, traveller_type: 'adult', age_years: null, special_needs: null, special_requests: [] },
        { seq: 2, id: accepted.get(2)!.id, full_name: 'SYNTHETIC  traveller Two', traveller_type: 'adult', age_years: null, special_needs: null, special_requests: [] },
        { seq: 3, id: accepted.get(3)!.id, full_name: 'Synthetic Traveller Three', traveller_type: 'child', age_years: 10, special_needs: 'Synthetic need', special_requests: ['vegetarian_meals'] }]);
      expect(await owner('select 1 from public.traveller_identities where traveller_id = $1', [accepted.get(4)!.id])).toEqual([]);
      expect(await fileList(), 'the accepted files stay').toEqual(ACCEPTED_FILES);
      expect(await flagIsOn()).toBe(false);

      const [v] = await owner<{ version_no: number }>('select version_no from public.booking_versions where id = $1', [d.versionId]);
      expect((await audits('booking.passenger_image_taken')).map((r) => r.details).sort((a, b) => Number(a.seq) - Number(b.seq)))
        .toEqual([1, 2, 3, 4].map((seq) => ({ dealId: DEAL, versionNo: v!.version_no, seq, hasPassport: true })));
      expect(await lastSave()).toEqual({ imagesTaken: 4, added: 1, travellerCount: 4, removedCount: 1 });

      // A second edit of the same passengers takes no second image and leaves the first as it is.
      const first = await images();
      await save(d.versionId, [...listWith([{ seq: 1, fullName: 'Synthetic Traveller Other' }, { seq: 2, specialNeeds: 'Synthetic need' }], [4]), FIVE]);
      expect(await images()).toEqual(first);
      expect(await lastSave()).toEqual({ imagesTaken: 0, added: 0, travellerCount: 4, removedCount: 0 });
    });
  });

  it('a save that changes nothing takes no image', async () => {
    await asOwner(db, async () => {
      const d = await draftOf(kind);
      await save(d.versionId, listWith([]));
      expect(await images()).toEqual([]);
      expect(await lastSave()).toEqual({ imagesTaken: 0, added: 0, travellerCount: 4, removedCount: 0 });
    });
  });

  it('the number of a removed passenger is not given again, under the same name or another', async () => {
    await asOwner(db, async () => {
      const d = await draftOf(kind);
      await save(d.versionId, listWith([], [4]));
      expect(await marks()).toEqual(['4:touched:name']);
      await numberRefused(d.versionId, listWith([]), 4);
      await numberRefused(d.versionId, listWith([{ seq: 4, fullName: 'Synthetic Other Person' }]), 4);
    });
  });

  it('the number of a passenger added and removed again is not given again in this draft', async () => {
    await asOwner(db, async () => {
      const d = await draftOf(kind);
      await save(d.versionId, [...listWith([]), FIVE]);
      await save(d.versionId, listWith([]));
      expect(await marks()).toEqual(['5:added']);
      expect(await lastSave()).toEqual({ imagesTaken: 0, added: 0, travellerCount: 4, removedCount: 1 });
      await numberRefused(d.versionId, [...listWith([]), FIVE], 5);
      await save(d.versionId, [...listWith([]), { ...FIVE, seq: 6 }]);
      expect(await marks()).toEqual(['5:added', '6:added']);
    });
  });

  it('an ID file attached in the draft goes with the name it was attached for; the accepted file stays', async () => {
    await asOwner(db, async () => {
      const d = await draftOf(kind);
      // Attached, then renamed.
      await attach(d.versionId, 1);
      await save(d.versionId, listWith([{ seq: 1, fullName: RENAMED }]));
      const gone = '1:removed:traveller_changed:draft';
      expect(await fileList()).toEqual([gone, ...ACCEPTED_FILES]);
      // Attached for the new name, then renamed again.
      await attach(d.versionId, 1);
      await save(d.versionId, listWith([{ seq: 1, fullName: RENAMED.toUpperCase() }]));
      expect(await fileList(), 'capital letters only').toEqual([gone, '1:stored', '1:stored:draft', '2:stored', '3:stored', '4:stored']);
      await save(d.versionId, listWith([{ seq: 1, fullName: 'Synthetic Traveller Other' }]));
      expect(await fileList()).toEqual([gone, gone, ...ACCEPTED_FILES]);
      // Attached, then the passenger removed.
      await attach(d.versionId, 2);
      await save(d.versionId, listWith([{ seq: 1, fullName: 'Synthetic Traveller Other' }], [2]));
      expect(await fileList()).toEqual([gone, gone, '1:stored', '2:removed:traveller_removed:draft', '2:stored', '3:stored', '4:stored']);
    });
  });

  it('the accepted name typed back brings the accepted passport row back, removes the draft file and keeps the image', async () => {
    await asOwner(db, async () => {
      const d = await draftOf(kind);
      const [first, fourth] = [await live(1), await live(4)];
      await owner('delete from public.traveller_identities where traveller_id = $1', [fourth.id]);
      const renamed = listWith([{ seq: 1, fullName: RENAMED }, { seq: 4, fullName: 'Synthetic Child Renamed' }]);
      await save(d.versionId, renamed);
      await attach(d.versionId, 1);
      // Passport details typed for the other names (set as table owner): one changed, one new.
      await owner(`update public.traveller_identities set passport_expiry = '2031-02-28', row_version = row_version + 1 where traveller_id = $1`, [first.id]);
      await owner(`insert into public.traveller_identities (traveller_id, deal_id, legal_entity_id, nationality, updated_by)
        select t.id, t.deal_id, t.legal_entity_id, 'Indian', $2::uuid from public.deal_travellers t where t.id = $1`, [fourth.id, OWNER.userId]);
      const held = await images();
      expect((await live(1)).passport).not.toBe(first.passport);

      await save(d.versionId, listWith([]));
      expect(await marks()).toEqual(['1:touched', '4:touched']);
      expect((await images()).map((i) => [i.passenger, i.passport])).toEqual(held.map((i) => [i.passenger, i.passport]));
      expect((await live(1)).id).toBe(first.id);
      expect((await live(1)).passport).toBe(first.passport);
      expect((await live(4)).passport, 'no accepted passport row').toBeNull();
      expect(await fileList()).toEqual(['1:removed:traveller_changed:draft', ...ACCEPTED_FILES]);
    });
  });
});

describe('the passengers saved in a first draft', () => {
  it('no image is taken, another name and a removal detach the ID file at once, and the two counts are zero', async () => {
    await asOwner(db, async () => {
      const first = await h.draft([HOTEL_ITEM, VISA_ITEM]);
      await save(first.versionId, [...listWith([{ seq: 1, fullName: RENAMED }], [4]), FIVE]);
      expect(await images()).toEqual([]);
      expect(await fileList()).toEqual(['1:removed:traveller_changed', '2:stored', '3:stored', '4:removed:traveller_removed']);
      expect(await audits('booking.passenger_image_taken')).toEqual([]);
      expect(await lastSave()).toEqual({ imagesTaken: 0, added: 0, travellerCount: 4, removedCount: 1 });
    });
  });
});

describe('a missing name filled on the confirmed booking while a fix is open', () => {
  it("takes no image and moves the draft's row version: a save from before the fill is refused and the filled passenger stays", async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      const b = await h.unnamedDeal();
      await one(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [b.versionId, REASON, rid()]);
      const d = await one<{ versionId: string }>(OWNER, SQLB.openRevision, [b.versionId]);
      const earlier = await rowVersion(d.versionId);
      await one(OWNER, 'select public.deal_traveller_name_fill($1, $2, $3, $4, $5, $6) as r',
        [DEAL, b.versionId, 5, 'Synthetic Late Named Five', 'adult', rid()]);
      await asCommand();
      expect(await images()).toEqual([]);
      expect(await rowVersion(d.versionId)).toBeGreaterThan(earlier);
      await h.refused(OWNER, TRAVELLERS_SQL, [DEAL, earlier, JSON.stringify(TRAVELLERS)], 'version_changed', CONFLICT_STATE);
      await resetActor(db);
      expect(await owner('select full_name from public.deal_travellers where deal_id = $1 and seq = 5', [DEAL])).toEqual([{ full_name: 'Synthetic Late Named Five' }]);
    });
  });
});
