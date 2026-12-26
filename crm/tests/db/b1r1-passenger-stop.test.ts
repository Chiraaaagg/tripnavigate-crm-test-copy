import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { TRAVELLERS } from './acc-support';
import { ACC, DEAL, HOTEL_ITEM, OWNER, REASON, SQLB, VISA_ITEM, rid } from './acc3-relb-support';
import { auditHelpers } from './audit-support';
import { TRAVELLERS_SQL } from './b1-support';

/**
 * Batch 1 release 1 (20261227000300): the passengers of an accepted booking.
 * In a change after confirmation each accepted passenger keeps their number
 * and name (capital letters and spacing may be corrected); in a fix of a
 * returned booking each keeps their number. A refused save changes nothing.
 * Every case runs in its own rolled-back transaction; synthetic data only.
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

type Passenger = (typeof TRAVELLERS)[number] & { specialNeeds?: string };
type Draft = { versionId: string };
const [ONE, TWO, THREE, FOUR] = TRAVELLERS as unknown as [Passenger, Passenger, Passenger, Passenger];
const FIVE = { fullName: 'Synthetic Traveller Five', type: 'adult', seq: 5 };
/** The accepted list with some passengers replaced, by number. */
const listWith = (...changed: Array<Partial<Passenger> & { seq: number }>): Passenger[] =>
  TRAVELLERS.map((t) => ({ ...t, ...changed.find((c) => c.seq === t.seq) }));

/** A hotel and a visa for four people, every passport detail and ID file stored, the package approved. */
const accepted = () => h.approvedDeal([HOTEL_ITEM, VISA_ITEM]);
/** The draft of a change after a supplier confirmed. */
async function changeDraft(): Promise<Draft> {
  const b = await accepted();
  await h.supplierBooked(h.taskOf(b, 'hotel'));
  const cr = await h.requestChange({ itemIds: [b.itemIds[0]!] });
  const v = await h.openChange(cr.changeRequestId);
  return { versionId: v.versionId };
}
/** The draft of a fix after Accounts returned the package. */
async function fixDraft(): Promise<Draft> {
  const b = await accepted();
  await one(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [b.versionId, REASON, rid()]);
  const v = await one<{ versionId: string }>(OWNER, SQLB.openRevision, [b.versionId]);
  return { versionId: v.versionId };
}

/** Everything stored about the passengers of the Deal and of the draft, whole rows. */
async function stored(versionId: string) {
  await resetActor(db);
  const rows = async (sql: string, params: unknown[]) => (await owner<{ j: string }>(sql, params)).map((r) => r.j);
  return {
    passengers: await rows('select to_jsonb(t)::text as j from public.deal_travellers t where t.deal_id = $1 order by t.seq', [DEAL]),
    passports: await rows('select to_jsonb(t)::text as j from public.traveller_identities t where t.deal_id = $1 order by t.traveller_id', [DEAL]),
    files: await rows('select to_jsonb(t)::text as j from public.traveller_id_proofs t where t.deal_id = $1 order by t.id', [DEAL]),
    services: await rows(`select to_jsonb(t)::text as j from public.service_item_travellers t where t.booking_version_id = $1
      order by t.service_item_id, t.traveller_seq`, [versionId]),
    version: await rows('select to_jsonb(v)::text as j from public.booking_versions v where v.id = $1', [versionId]),
  };
}
async function refusedUnchanged(d: Draft, list: unknown[], hint: 'change_draft' | 'fix_draft'): Promise<void> {
  const before = await stored(d.versionId);
  expect([before.passengers.length, before.passports.length, before.files.length]).toEqual([4, 4, 4]);
  await h.refusedHint(OWNER, TRAVELLERS_SQL, [DEAL, await h.versionRv(d.versionId), JSON.stringify(list)],
    'traveller_identity_locked', new RegExp(`^${hint}$`), '55000');
  expect(await stored(d.versionId)).toEqual(before);
}
const save = async (d: Draft, list: unknown[]) => {
  await resetActor(db);
  return h.saveTravellers(OWNER, DEAL, await h.versionRv(d.versionId), list);
};
const names = async () => {
  await resetActor(db);
  return (await owner<{ n: string }>('select full_name as n from public.deal_travellers where deal_id = $1 order by seq', [DEAL])).map((r) => r.n);
};
/** Status and removal reason of each passenger's ID file, by number. */
const files = async () => {
  await resetActor(db);
  return (await owner<{ f: string }>(`select traveller_seq || ':' || status || coalesce(':' || removed_reason, '') as f
    from public.traveller_id_proofs where deal_id = $1 order by traveller_seq`, [DEAL])).map((r) => r.f);
};
const ALL_STORED = ['1:stored', '2:stored', '3:stored', '4:stored'];

describe('a change after confirmation', () => {
  it('an accepted passenger cannot be left out, with or without another person added', async () => {
    await asOwner(db, async () => {
      const d = await changeDraft();
      await refusedUnchanged(d, [ONE, TWO, FOUR], 'change_draft');
      await refusedUnchanged(d, [ONE, TWO, FOUR, FIVE], 'change_draft');
      await refusedUnchanged(d, [], 'change_draft');
    });
  });

  it('another name for an accepted number is refused, also when two people change places', async () => {
    await asOwner(db, async () => {
      const d = await changeDraft();
      await refusedUnchanged(d, listWith({ seq: 1, fullName: 'Synthetic Traveller Renamed' }), 'change_draft');
      await refusedUnchanged(d, listWith({ seq: 1, fullName: TWO.fullName }, { seq: 2, fullName: ONE.fullName }), 'change_draft');
      await refusedUnchanged(d, [...listWith({ seq: 4, fullName: 'Synthetic Traveller Renamed' }), FIVE], 'change_draft');
    });
  });

  it('a capital-letter and a spacing correction are saved and detach no file; another name is not', async () => {
    await asOwner(db, async () => {
      const d = await changeDraft();
      await save(d, listWith({ seq: 1, fullName: 'SYNTHETIC Traveller One' }));
      expect((await names())[0]).toBe('SYNTHETIC Traveller One');
      expect(await files()).toEqual(ALL_STORED);
      await save(d, listWith({ seq: 1, fullName: 'SYNTHETIC Traveller One' }, { seq: 2, fullName: ' Synthetic  Traveller Two ' }));
      expect((await names())[1]).toBe('Synthetic  Traveller Two');
      expect(await files()).toEqual(ALL_STORED);
      const now = await stored(d.versionId);
      expect([now.passengers.length, now.passports.length]).toEqual([4, 4]);
      await refusedUnchanged(d, listWith({ seq: 1, fullName: 'SYNTHETIC Traveller Uno' }), 'change_draft');
    });
  });

  it('other details and an added passenger are saved; the added one can leave again, an accepted one cannot', async () => {
    await asOwner(db, async () => {
      const d = await changeDraft();
      const edited = listWith({ seq: 1, specialNeeds: 'Wheelchair at the airport' }, { seq: 4, ageYears: 10 });
      await save(d, [...edited, FIVE]);
      await resetActor(db);
      expect(await owner('select seq, age_years, special_needs from public.deal_travellers where deal_id = $1 order by seq', [DEAL])).toEqual([
        { seq: 1, age_years: null, special_needs: 'Wheelchair at the airport' }, { seq: 2, age_years: null, special_needs: null },
        { seq: 3, age_years: null, special_needs: null }, { seq: 4, age_years: 10, special_needs: null },
        { seq: 5, age_years: null, special_needs: null }]);
      expect(await files()).toEqual(ALL_STORED);
      await save(d, edited);
      expect(await names()).toEqual(TRAVELLERS.map((t) => t.fullName));
      await refusedUnchanged(d, edited.filter((t) => t.seq !== THREE.seq), 'change_draft');
    });
  });
});

describe('a fix of a returned booking', () => {
  it('an accepted passenger cannot be left out, with or without another person added', async () => {
    await asOwner(db, async () => {
      const d = await fixDraft();
      await refusedUnchanged(d, [ONE, TWO, FOUR], 'fix_draft');
      await refusedUnchanged(d, [ONE, TWO, FOUR, FIVE], 'fix_draft');
      await refusedUnchanged(d, [], 'fix_draft');
    });
  });

  it('a new name, other details and an added passenger are saved; a new name detaches that ID file; the numbers stay', async () => {
    await asOwner(db, async () => {
      const d = await fixDraft();
      await refusedUnchanged(d, [TWO, THREE, FOUR], 'fix_draft');
      const edited = listWith({ seq: 1, fullName: 'Synthetic Traveller Renamed' }, { seq: 4, ageYears: 10 });
      await save(d, [...edited, FIVE]);
      expect(await names()).toEqual(['Synthetic Traveller Renamed', TWO.fullName, THREE.fullName, FOUR.fullName, FIVE.fullName]);
      expect(await files()).toEqual(['1:removed:traveller_changed', '2:stored', '3:stored', '4:stored']);
      await save(d, edited);
      expect((await names()).length).toBe(4);
    });
  });
});

describe('a first draft', () => {
  it('saves the lists that a change and a fix refuse', async () => {
    const renamed = listWith({ seq: 1, fullName: 'Synthetic Traveller Renamed' });
    const fewer = [ONE, TWO, FOUR];
    await asOwner(db, async () => {
      await refusedUnchanged(await changeDraft(), renamed, 'change_draft');
    });
    await asOwner(db, async () => {
      await refusedUnchanged(await fixDraft(), fewer, 'fix_draft');
    });
    await asOwner(db, async () => {
      const first = await h.draft([HOTEL_ITEM, VISA_ITEM]);
      const d: Draft = { versionId: first.versionId };
      await save(d, renamed);
      expect((await names())[0]).toBe('Synthetic Traveller Renamed');
      await save(d, fewer);
      expect(await names()).toEqual([ONE.fullName, TWO.fullName, FOUR.fullName]);
    });
  });
});
