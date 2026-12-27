import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { CAR_COST_CASES } from '../helpers/bn3-car-cases';
import { HOTEL, OWNER, TRANSFER, rid } from './b1-support';
import { ACC } from './finance-support';
import { SERVICE_SQL, formHelpers } from './booking-form-support';

/**
 * Batch 4 (BN3, owner issue 05), migration 20261219000100: a full-trip car
 * priced per vehicle per day. The basis is the transfer fact rateBasis
 * ('trip' | 'day'; absent or null = whole trip). The budget set from the
 * estimate (authz.bf2_estimate_total) multiplies by the days from first to
 * last day inclusive when the basis is 'day', on the same case table the app
 * uses (tests/helpers/bn3-car-cases.ts). A car without the basis keeps
 * vehicles × rate. In a revision the basis is an internal change and the
 * budget stays as copied. Synthetic data only; every scenario runs in a
 * rolled-back owner transaction.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = formHelpers(() => db);
const { one, owner, refusedWithHint } = h;

const FULL_TRIP = { ...TRANSFER, carKind: 'full_trip', route: 'Synthetic City – Synthetic Fort – Synthetic City' };

const budgetOf = async (itemId: string, versionId: string) =>
  (await owner<{ b: string }>('select purchase_budget_paise::text as b from public.service_item_facts where service_item_id = $1 and booking_version_id = $2',
    [itemId, versionId]))[0]!.b;
const factsOf = async (itemId: string, versionId: string) =>
  (await owner<{ facts: Record<string, unknown> }>('select facts from public.service_item_facts where service_item_id = $1 and booking_version_id = $2',
    [itemId, versionId]))[0]!.facts;
const rowVersion = async (versionId: string) =>
  (await owner<{ row_version: number }>('select row_version from public.booking_versions where id = $1', [versionId]))[0]!.row_version;

describe('rateBasis in the transfer facts', () => {
  it('accepts null, trip and day; refuses day off a full-trip car, without a valid end date, over 365 days, and any other value', async () => {
    await asOwner(db, async () => {
      const r = await h.readyForm();
      const params = (facts: Record<string, unknown>) => [r.versionId, r.rowVersion, null, 'transfer', JSON.stringify(facts), null,
        JSON.stringify({ vehicleRatePaise: '100000' }), null, rid()];
      // Day on an airport pickup (a valid end date): the basis is refused.
      await refusedWithHint(OWNER, SERVICE_SQL, params({ ...TRANSFER, carKind: 'airport_pickup', endDate: '2026-12-12', rateBasis: 'day' }), /^rateBasis$/);
      await refusedWithHint(OWNER, SERVICE_SQL, params({ ...TRANSFER, rateBasis: 'day' }), /rateBasis/);
      // Day without an end date, or 366 days later: the end date is refused (once).
      await refusedWithHint(OWNER, SERVICE_SQL, params({ ...FULL_TRIP, rateBasis: 'day' }), /^endDate$/);
      await refusedWithHint(OWNER, SERVICE_SQL, params({ ...FULL_TRIP, endDate: '2027-12-11', rateBasis: 'day' }), /^endDate$/);
      await refusedWithHint(OWNER, SERVICE_SQL, params({ ...FULL_TRIP, endDate: '2026-12-09', rateBasis: 'day' }), /^endDate$/);
      // Any other value or JSON type. (A blank string is not here: every save stores blank text as
      // absent (authz.normalize_service_facts), so it clears the basis like null; checked below.)
      for (const bad of ['week', 'DAY', 1, true, ['day']]) {
        await refusedWithHint(OWNER, SERVICE_SQL, params({ ...FULL_TRIP, endDate: '2026-12-12', rateBasis: bad }), /^rateBasis$/);
      }
      // 365 days after the start is the longest per-day span.
      const longest = await h.saveService(OWNER, r.versionId, r.rowVersion, { type: 'transfer', facts: { ...FULL_TRIP, endDate: '2027-12-10', rateBasis: 'day' },
        estimate: { vehicleRatePaise: '100' } });
      expect(await budgetOf(longest.itemId, r.versionId)).toBe('36600');
      // trip and null are accepted on any car kind.
      const trip = await h.saveService(OWNER, r.versionId, longest.rowVersion, { type: 'transfer', facts: { ...TRANSFER, carKind: 'airport_pickup', rateBasis: 'trip' } });
      const cleared = await h.saveService(OWNER, r.versionId, trip.rowVersion, { itemId: trip.itemId, facts: { ...TRANSFER, carKind: 'airport_pickup', rateBasis: null } });
      expect(cleared.rowVersion).toBeGreaterThan(trip.rowVersion);
      expect((await factsOf(trip.itemId, r.versionId)).rateBasis ?? null).toBeNull();
      // A blank basis on the per-day car is stored as absent: the car is whole-trip again.
      await h.saveService(OWNER, r.versionId, cleared.rowVersion, { itemId: longest.itemId, facts: { ...FULL_TRIP, endDate: '2027-12-10', rateBasis: '' },
        estimate: { vehicleRatePaise: '100' } });
      expect(await factsOf(longest.itemId, r.versionId)).not.toHaveProperty('rateBasis');
      expect(await budgetOf(longest.itemId, r.versionId)).toBe('100');
    });
  });
});

describe('the Purchase budget from the car estimate', () => {
  it('equals the shared case table: vehicles × rate, times the days when per day', async () => {
    await asOwner(db, async () => {
      const r = await h.readyForm();
      let rv = r.rowVersion;
      for (const c of CAR_COST_CASES) {
        const facts = { ...(c.facts.carKind === 'full_trip' ? FULL_TRIP : TRANSFER), ...c.facts, quantity: c.quantity };
        const saved = await h.saveService(OWNER, r.versionId, rv, { type: 'transfer', facts, estimate: { vehicleRatePaise: c.vehicleRatePaise } });
        rv = saved.rowVersion;
        expect({ name: c.name, budget: await budgetOf(saved.itemId, r.versionId) }).toEqual({ name: c.name, budget: c.totalPaise });
      }
    });
  });

  it('a car saved before (no rateBasis, a stored rate) keeps vehicles × rate; switching it to per day multiplies; hotel totals unchanged', async () => {
    await asOwner(db, async () => {
      const r = await h.readyForm();
      const hotelBudget = await budgetOf(r.itemIds[0]!, r.versionId);
      expect(hotelBudget).toBe('2700000');
      const facts = { ...FULL_TRIP, endDate: '2026-12-13', quantity: 2 };
      const legacy = await h.saveService(OWNER, r.versionId, r.rowVersion, { type: 'transfer', facts, estimate: { vehicleRatePaise: '1000000' } });
      expect(await factsOf(legacy.itemId, r.versionId)).not.toHaveProperty('rateBasis');
      expect(await budgetOf(legacy.itemId, r.versionId)).toBe('2000000');
      // The same car re-saved with the per-day basis and a per-day rate: 4 days × 2 × ₹3,500.
      await h.saveService(OWNER, r.versionId, legacy.rowVersion, { itemId: legacy.itemId, facts: { ...facts, rateBasis: 'day' },
        estimate: { vehicleRatePaise: '350000' } });
      expect(await budgetOf(legacy.itemId, r.versionId)).toBe('2800000');
      expect(await budgetOf(r.itemIds[0]!, r.versionId)).toBe(hotelBudget);
      // The helper itself returns the whole-trip figure for a row without the basis.
      await owner(`update public.service_item_facts set facts = facts - 'rateBasis' where service_item_id = $1 and booking_version_id = $2`,
        [legacy.itemId, r.versionId]);
      expect(await owner('select authz.bf2_estimate_total($1, $2)::text as t', [legacy.itemId, r.versionId])).toEqual([{ t: '700000' }]);
    });
  });
});

describe('revisions', () => {
  it('copy the basis and the budget; changing only the basis is internal and the budget stays as copied', async () => {
    await asOwner(db, async () => {
      const r = await h.readyForm();
      const car = await h.saveService(OWNER, r.versionId, r.rowVersion, { type: 'transfer',
        facts: { ...FULL_TRIP, endDate: '2026-12-13', quantity: 2, rateBasis: 'day' }, participants: [1, 2, 3, 4],
        estimate: { vehicleRatePaise: '350000' } });
      expect(await budgetOf(car.itemId, r.versionId)).toBe('2800000');
      const confirmed = await h.confirm(OWNER, r.versionId, (await h.readiness(OWNER, r.versionId)).contentHash);
      expect(confirmed.taskIds!.length).toBeGreaterThan(0);
      await one(ACC, 'select public.accounts_review_return($1, $2, $3) as r', [r.versionId, 'Synthetic return: change the car', rid()]);
      const opened = await one<{ versionId: string; rowVersion: number }>(OWNER, 'select public.booking_open_revision($1) as r', [r.versionId]);
      expect((await factsOf(car.itemId, opened.versionId)).rateBasis).toBe('day');
      expect(await budgetOf(car.itemId, opened.versionId)).toBe('2800000');
      await h.saveService(OWNER, opened.versionId, await rowVersion(opened.versionId), { itemId: car.itemId,
        facts: { ...FULL_TRIP, endDate: '2026-12-13', quantity: 2, rateBasis: 'trip' } });
      expect(await budgetOf(car.itemId, opened.versionId)).toBe('2800000');
      const fields = (await owner<{ f: string[] }>('select authz.revision_changed_fields($1) as f', [opened.versionId]))[0]!.f;
      expect(fields).toContain(`items.${car.itemNo}.rateBasis`);
      expect(fields).not.toContain(`items.${car.itemNo}.purchaseBudgetPaise`);
      expect(fields).not.toContain(`items.${car.itemNo}.estimate`);
      // Only internal fields changed: 'internal_only' is offered (staff may still choose a fresh acceptance).
      expect(await owner<{ c: string[] }>('select authz.revision_allowed_classes(authz.revision_changed_fields($1)) as c', [opened.versionId]))
        .toEqual([{ c: ['internal_only', 'customer_material'] }]);
      expect(await owner('select authz.revision_field_class($1) as c', [`items.${car.itemNo}.rateBasis`])).toEqual([{ c: 'internal' }]);
      expect(await owner(`select authz.revision_field_class('items.1.isReturn') as a, authz.revision_field_class('items.1.carKind') as b,
        authz.revision_field_class('items.1.endDate') as c`)).toEqual([{ a: 'internal', b: 'choice', c: 'material' }]);
    });
  });
});

describe('stored rows', () => {
  it('a hotel and a car without the key still validate (the package hash input is unchanged)', async () => {
    await asOwner(db, async () => {
      expect(await owner(`select authz.validate_service_facts('transfer', $1::jsonb) as a, authz.validate_service_facts('hotel', $2::jsonb) as b`,
        [JSON.stringify({ ...FULL_TRIP, endDate: '2026-12-13', quantity: 1 }), JSON.stringify(HOTEL)])).toEqual([{ a: [], b: [] }]);
    });
  });
});
