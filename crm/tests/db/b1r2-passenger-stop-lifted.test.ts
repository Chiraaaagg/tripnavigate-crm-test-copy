import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { TRAVELLERS } from './acc-support';
import { ACC, DEAL, HOTEL_ITEM, OWNER, REASON, SQLB, VISA_ITEM, rid } from './acc3-relb-support';
import { auditHelpers } from './audit-support';

/**
 * Batch 1 release 2 (20261228000700): the passengers of an accepted booking.
 * In a change after confirmation and in a fix of a returned booking, an accepted
 * passenger can be renamed or left out. The accepted row stays in the draft's
 * image and the accepted ID files stay stored until the draft is submitted or
 * applied. Same setups as the release 1 cases this file replaces.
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

/** The draft's image rows: number, kind and whether the live row stands for another name or for nobody. */
const images = async (d: Draft) => {
  await resetActor(db);
  return (await owner<{ m: string }>(`select seq || ':' || kind || case when name_changed then ':changed' else '' end as m
    from authz.booking_draft_passenger_images where booking_version_id = $1 order by seq`, [d.versionId])).map((r) => r.m);
};
/** The accepted name each image holds, by number. */
const imageNames = async (d: Draft) => {
  await resetActor(db);
  return (await owner<{ n: string }>(`select passenger ->> 'full_name' as n from authz.booking_draft_passenger_images
    where booking_version_id = $1 and kind = 'touched' order by seq`, [d.versionId])).map((r) => r.n);
};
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

for (const [door, open] of [['a change after confirmation', changeDraft], ['a fix of a returned booking', fixDraft]] as const) {
  describe(door, () => {
    it('an accepted passenger can be left out, with or without another person added; the accepted files stay', async () => {
      await asOwner(db, async () => {
        const d = await open();
        await save(d, [ONE, TWO, FOUR]);
        expect(await names()).toEqual([ONE.fullName, TWO.fullName, FOUR.fullName]);
        expect(await images(d)).toEqual(['3:touched:changed']);
        expect(await imageNames(d)).toEqual([THREE.fullName]);
        expect(await files()).toEqual(ALL_STORED);
        await save(d, [ONE, TWO, FOUR, FIVE]);
        expect(await names()).toEqual([ONE.fullName, TWO.fullName, FOUR.fullName, FIVE.fullName]);
        expect(await images(d)).toEqual(['3:touched:changed', '5:added']);
        expect(await files()).toEqual(ALL_STORED);
      });
    });

    it('another name for an accepted number is saved, also when two people change places', async () => {
      await asOwner(db, async () => {
        const d = await open();
        await save(d, listWith({ seq: 1, fullName: TWO.fullName }, { seq: 2, fullName: ONE.fullName }));
        expect((await names()).slice(0, 2)).toEqual([TWO.fullName, ONE.fullName]);
        expect(await images(d)).toEqual(['1:touched:changed', '2:touched:changed']);
        expect(await imageNames(d)).toEqual([ONE.fullName, TWO.fullName]);
        expect(await files()).toEqual(ALL_STORED);
      });
      await asOwner(db, async () => {
        const d = await open();
        await save(d, [...listWith({ seq: 4, fullName: 'Synthetic Traveller Renamed' }), FIVE]);
        expect((await names()).slice(3)).toEqual(['Synthetic Traveller Renamed', FIVE.fullName]);
        expect(await images(d)).toEqual(['4:touched:changed', '5:added']);
        expect(await files()).toEqual(ALL_STORED);
      });
    });

    it('a capital-letter and a spacing correction keep the person; another name does not', async () => {
      await asOwner(db, async () => {
        const d = await open();
        await save(d, listWith({ seq: 1, fullName: 'SYNTHETIC Traveller One' }, { seq: 2, fullName: ' Synthetic  Traveller Two ' }));
        expect((await names()).slice(0, 2)).toEqual(['SYNTHETIC Traveller One', 'Synthetic  Traveller Two']);
        expect(await images(d)).toEqual(['1:touched', '2:touched']);
        expect(await imageNames(d)).toEqual([ONE.fullName, TWO.fullName]);
        await save(d, listWith({ seq: 1, fullName: 'SYNTHETIC Traveller Uno' }));
        expect(await images(d)).toEqual(['1:touched:changed', '2:touched']);
        expect(await imageNames(d)).toEqual([ONE.fullName, TWO.fullName]);
        expect(await files()).toEqual(ALL_STORED);
      });
    });

    it('other details and an added passenger are saved; the added one can leave again, and so can an accepted one', async () => {
      await asOwner(db, async () => {
        const d = await open();
        const edited = listWith({ seq: 1, specialNeeds: 'Wheelchair at the airport' }, { seq: 4, ageYears: 10 });
        await save(d, [...edited, FIVE]);
        await resetActor(db);
        expect(await owner('select seq, age_years, special_needs from public.deal_travellers where deal_id = $1 order by seq', [DEAL])).toEqual([
          { seq: 1, age_years: null, special_needs: 'Wheelchair at the airport' }, { seq: 2, age_years: null, special_needs: null },
          { seq: 3, age_years: null, special_needs: null }, { seq: 4, age_years: 10, special_needs: null },
          { seq: 5, age_years: null, special_needs: null }]);
        await save(d, edited);
        expect(await names()).toEqual(TRAVELLERS.map((t) => t.fullName));
        await save(d, edited.filter((t) => t.seq !== THREE.seq));
        expect(await names()).toEqual([ONE.fullName, TWO.fullName, FOUR.fullName]);
        // The number of the person who was added and left stays taken in this draft.
        expect(await images(d)).toEqual(['1:touched', '3:touched:changed', '4:touched', '5:added']);
        expect(await files()).toEqual(ALL_STORED);
      });
    });
  });
}

describe('a first draft', () => {
  it('saves the same lists and takes no image', async () => {
    await asOwner(db, async () => {
      const first = await h.draft([HOTEL_ITEM, VISA_ITEM]);
      const d: Draft = { versionId: first.versionId };
      await save(d, listWith({ seq: 1, fullName: 'Synthetic Traveller Renamed' }));
      expect((await names())[0]).toBe('Synthetic Traveller Renamed');
      await save(d, [ONE, TWO, FOUR]);
      expect(await names()).toEqual([ONE.fullName, TWO.fullName, FOUR.fullName]);
      expect(await images(d)).toEqual([]);
    });
  });
});
