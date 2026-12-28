import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { ACCOUNTS, DEAL, OWNER, rid } from './b1-support';
import { LINES, LINES_TOTAL, formHelpers } from './booking-form-support';

/**
 * Price per service (issues batch 6): model 1 bookings behave exactly as
 * before under both states of the workflow switch service_prices
 * (contract 3 D2, 13.1; owner: today's bookings are ignored).
 *
 *   - a booking form draft opened with the switch Off is model 1: package
 *     price lines, the derived total, readiness and confirm as before;
 *   - a B1 draft (form rules 1) stays model 1 with the switch On: typed total
 *     and list price / discount as before;
 *   - turning the switch On later changes nothing for an open model 1 draft,
 *     its confirm, or its revision (which keeps model 1 and its price lines);
 *   - the price per service read gives model 1 alone; the save refuses.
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

const h = formHelpers(() => db);
const { one, owner } = h;

async function servicePrices(on: boolean): Promise<void> {
  await resetActor(db);
  await owner('update public.workflow_settings set service_prices = $1 where id', [on]);
}
const modelOf = async (versionId: string) =>
  (await owner<{ m: number }>('select pricing_model as m from public.booking_versions where id = $1', [versionId]))[0]!.m;
const commercials = (versionId: string) => owner<{ t: string | null; l: string | null; d: string | null }>(
  'select selling_total_paise::text as t, list_price_paise::text as l, discount_paise::text as d from public.booking_version_commercials where version_id = $1',
  [versionId]);
const SP_SAVE_SQL = 'select public.booking_service_prices_save($1, $2, $3::jsonb, $4::jsonb, $5) as r';

/** Runs a statement inside a savepoint; the error (message, code, hint) or null. */
async function attempt(actor: typeof OWNER, sql: string, params: unknown[]): Promise<{ message?: string; code?: string; hint?: string } | null> {
  await db.exec('savepoint sp_m1');
  try {
    await h.run(actor, sql, params);
    await db.exec('release savepoint sp_m1');
    return null;
  } catch (e) {
    await db.exec('rollback to savepoint sp_m1');
    return e as { message?: string; code?: string; hint?: string };
  } finally {
    await resetActor(db);
  }
}

describe('model 1 under both switch states', () => {
  it('switch Off: a booking form draft is model 1, priced with package lines, ready and confirmed as before', async () => {
    await asOwner(db, async () => {
      await servicePrices(false);
      const d = await h.readyForm(OWNER, DEAL);
      expect(await modelOf(d.versionId)).toBe(1);
      expect(d.issues).toEqual([]);
      expect(await commercials(d.versionId)).toEqual([{ t: LINES_TOTAL, l: null, d: null }]);
      expect(await one(OWNER, 'select public.booking_service_prices($1) as r', [DEAL])).toEqual({ versionId: d.versionId, versionNo: expect.any(Number), model: 1 });
      // Switch On afterwards: the open draft keeps model 1 and confirms.
      await servicePrices(true);
      expect(await modelOf(d.versionId)).toBe(1);
      const ready = await h.readiness(OWNER, d.versionId);
      expect(ready.issues).toEqual([]);
      expect(await h.confirm(OWNER, d.versionId, ready.contentHash)).toBeTruthy();
      expect(await modelOf(d.versionId)).toBe(1);
    });
  });

  it('switch On: a B1 draft keeps model 1 with a typed total, list price and discount', async () => {
    await asOwner(db, async () => {
      await servicePrices(true);
      const d = await h.draftWithTravellers();
      expect(await modelOf(d.versionId)).toBe(1);
      const rv = (await h.saveCommercials(OWNER, d.versionId, d.rowVersion, '150', '50', '100')).rowVersion;
      expect(await commercials(d.versionId)).toEqual([{ t: '100', l: '150', d: '50' }]);
      expect(await attempt(OWNER, SP_SAVE_SQL, [d.versionId, rv, '[]', '[]', rid()])).toMatchObject({ message: 'wrong_state', code: '55000', hint: 'pricingModel' });
    });
  });

  it('a revision of a model 1 booking stays model 1 with the switch On and keeps its package lines', async () => {
    await asOwner(db, async () => {
      await servicePrices(false);
      const d = await h.readyForm(OWNER, DEAL);
      await h.confirm(OWNER, d.versionId, d.hash);
      await servicePrices(true);
      await attempt(ACCOUNTS, 'select public.accounts_review_return($1, $2, $3) as r', [d.versionId, 'Synthetic return for the model 1 test', rid()]);
      const opened = await one<{ versionId: string; rowVersion: number }>(OWNER, 'select public.booking_open_revision($1) as r', [d.versionId]);
      expect(await modelOf(opened.versionId)).toBe(1);
      const lines = await owner<{ n: number }>('select count(*)::int as n from public.booking_version_price_lines where booking_version_id = $1',
        [opened.versionId]);
      expect(lines[0]!.n).toBe(LINES.length);
      expect(await commercials(opened.versionId)).toEqual([{ t: LINES_TOTAL, l: null, d: null }]);
      expect(await owner('select 1 from public.booking_version_service_prices where booking_version_id = $1', [opened.versionId])).toEqual([]);
      expect((await owner<{ c: string[] }>('select authz.bf_form_codes($1) as c', [opened.versionId]))[0]!.c).not.toContain('price_missing');
    });
  });
});
