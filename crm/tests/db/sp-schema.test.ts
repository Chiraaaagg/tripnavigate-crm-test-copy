import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, expectDbError } from '../helpers/db';
import { model2Helpers } from '../fixtures/billing/model2';
import { DEAL, OWNER, TRAVELLERS, TRIP, rid } from './acc-support';
import { acc3Helpers } from './acc3-support';
import { ACTIVITY, HOTEL } from './b1-support';
import { LINES, PARTY, PRICES_SQL } from './booking-form-support';

/**
 * Price per service (issues batch 6): the pricing model of a booking version
 * and the two new tables (20261221000200, contract 3 D2 and 6.2).
 *
 *   - booking_versions.pricing_model is set once, at insert: 2 for a first
 *     package draft of the booking form (form rules 2, no quotation) while the
 *     workflow switch service_prices is On; 1 otherwise (switch Off, a B1 draft,
 *     an existing booking); a revision keeps its base's model whatever the switch;
 *   - an update of the column is refused;
 *   - package price lines are refused on a model 2 version (priced_per_service);
 *     price per service rows and discounts are refused on a model 1 version;
 *   - rows of a confirmed version are immutable;
 *   - row level security on, no table privilege for any API role.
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

const h = acc3Helpers(() => db);
const m2 = model2Helpers(h, () => db);
const { one, owner } = h;

const START_SQL = 'select public.booking_form_start($1) as r';
const SERVICE_SQL = 'select public.booking_service_save($1, $2, $3, $4, $5::jsonb, $6::bigint, $7::jsonb, $8::integer[], $9) as r';
const HOTEL_RATE = { kind: 'hotel', roomRatePaise: '450000', extraBedRatePaise: null, noBedRatePaise: null };

const modelOf = async (versionId: string) =>
  (await owner<{ m: number }>('select pricing_model as m from public.booking_versions where id = $1', [versionId]))[0]!.m;

/** Owner SQL insert of one price per service row (the guards are what is tested). */
const insertRow = (versionId: string, itemId: string) => owner(
  `insert into public.booking_version_service_prices (booking_version_id, service_item_id, legal_entity_id, deal_id, basis, quantity, selling_paise, updated_by)
   select v.id, $2, v.legal_entity_id, v.deal_id, 'service', 1, 100, $3 from public.booking_versions v where v.id = $1`,
  [versionId, itemId, OWNER.userId]);

describe('pricing model at insert', () => {
  it('switch On: a first booking form package draft is model 2; switch Off: model 1', async () => {
    await asOwner(db, async () => {
      await m2.servicePricesOn(true);
      const on = await one<{ versionId: string }>(OWNER, START_SQL, [DEAL]);
      expect(await modelOf(on.versionId)).toBe(2);
      expect(await m2.model(on.versionId)).toBe(2);
    });
    await asOwner(db, async () => {
      await m2.servicePricesOn(false);
      const off = await one<{ versionId: string }>(OWNER, START_SQL, [DEAL]);
      expect(await modelOf(off.versionId)).toBe(1);
    });
  });

  it('a B1 draft (form rules 1) is model 1 even with the switch On', async () => {
    await asOwner(db, async () => {
      await m2.servicePricesOn(true);
      const opened = await h.openDraft(OWNER, DEAL);
      expect(await modelOf(opened.versionId)).toBe(1);
    });
  });

  it('the model of every existing booking version is 1 (column default; today\'s bookings are ignored)', async () => {
    await asOwner(db, async () => {
      const col = await owner<{ d: string | null; n: string }>(
        `select column_default as d, is_nullable as n from information_schema.columns
         where table_schema = 'public' and table_name = 'booking_versions' and column_name = 'pricing_model'`);
      expect(col[0]?.n).toBe('NO');
      expect(col[0]?.d ?? '').toMatch(/1/);
    });
  });

  it('a revision keeps its base model whatever the switch says', async () => {
    await asOwner(db, async () => {
      await h.people();
      const b = await m2.book2([{ type: 'hotel', facts: HOTEL, unitPaise: '7777700', budget: '4500000' }]);
      await m2.servicePricesOn(false);
      await h.attempt(h.ACC, 'select public.accounts_review_return($1, $2, $3) as r', [b.versionId, 'Synthetic return for the model test', rid()]);
      const opened = await one<{ versionId: string }>(OWNER, 'select public.booking_open_revision($1) as r', [b.versionId]);
      expect(await modelOf(opened.versionId)).toBe(2);
    });
  });

  it('an update of pricing_model is refused, for every caller including the owner', async () => {
    await asOwner(db, async () => {
      await m2.servicePricesOn(true);
      const s = await one<{ versionId: string }>(OWNER, START_SQL, [DEAL]);
      await expectDbError(db, () => owner('update public.booking_versions set pricing_model = 1 where id = $1', [s.versionId]),
        { code: '42501', message: /immutable/ });
      expect(await modelOf(s.versionId)).toBe(2);
    });
  });
});

describe('which price tables a model may use', () => {
  it('package price lines are refused on model 2 (priced_per_service), through the command and directly', async () => {
    await asOwner(db, async () => {
      await m2.servicePricesOn(true);
      const s = await one<{ versionId: string; rowVersion: number }>(OWNER, START_SQL, [DEAL]);
      let rv = (await h.saveTravellers(OWNER, DEAL, s.rowVersion, TRAVELLERS)).rowVersion;
      rv = (await one<{ rowVersion: number }>(OWNER, 'select public.booking_trip_save($1, $2, $3::jsonb) as r',
        [s.versionId, rv, JSON.stringify({ ...TRIP, ...PARTY })])).rowVersion;
      const r = await h.attempt(OWNER, PRICES_SQL, [s.versionId, rv, JSON.stringify(LINES), rid()]);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toBe('priced_per_service');
        expect(r.code).toBe('55000');
      }
      await expectDbError(db, () => owner(
        `insert into public.booking_version_price_lines (booking_version_id, legal_entity_id, deal_id, category, quantity)
         select v.id, v.legal_entity_id, v.deal_id, 'adult', 1 from public.booking_versions v where v.id = $1`, [s.versionId]),
      { code: '55000', message: /^priced_per_service$/ });
      expect(await owner('select 1 from public.booking_version_price_lines where booking_version_id = $1', [s.versionId])).toEqual([]);
    });
  });

  it('price per service rows and discounts are refused on model 1', async () => {
    await asOwner(db, async () => {
      await m2.servicePricesOn(false);
      const s = await one<{ versionId: string; rowVersion: number }>(OWNER, START_SQL, [DEAL]);
      let rv = (await h.saveTravellers(OWNER, DEAL, s.rowVersion, TRAVELLERS)).rowVersion;
      const saved = await one<{ rowVersion: number; itemId: string }>(OWNER, SERVICE_SQL, [s.versionId, rv, null, 'hotel', JSON.stringify(HOTEL),
        '4500000', JSON.stringify(HOTEL_RATE), [1, 2, 3, 4], rid()]);
      rv = saved.rowVersion;
      await expectDbError(db, () => insertRow(s.versionId, saved.itemId), { code: '42501', message: /priced per service/ });
      await expectDbError(db, () => owner(
        `insert into public.booking_version_service_discounts (booking_version_id, service_item_id, legal_entity_id, deal_id, amount_paise, updated_by)
         select v.id, $2, v.legal_entity_id, v.deal_id, 100, $3 from public.booking_versions v where v.id = $1`,
        [s.versionId, saved.itemId, OWNER.userId]), { code: '42501', message: /priced per service/ });
    });
  });

  it('rows of a confirmed version are immutable', async () => {
    await asOwner(db, async () => {
      await h.people();
      const b = await m2.book2([{ type: 'hotel', facts: HOTEL, unitPaise: '7777700', budget: '4500000' },
        { type: 'activity', facts: ACTIVITY, unitPaise: '333300', discountPaise: '1111100' }]);
      await expectDbError(db, () => owner('update public.booking_version_service_prices set selling_paise = 1 where booking_version_id = $1', [b.versionId]),
        { code: '42501', message: /immutable/ });
      await expectDbError(db, () => owner('delete from public.booking_version_service_prices where booking_version_id = $1', [b.versionId]),
        { code: '42501', message: /immutable/ });
      await expectDbError(db, () => owner('update public.booking_version_service_discounts set amount_paise = 1 where booking_version_id = $1', [b.versionId]),
        { code: '42501', message: /immutable/ });
    });
  });
});

describe('tables: security', () => {
  it('row level security is on and no API role holds a table privilege', async () => {
    await asOwner(db, async () => {
      for (const t of ['booking_version_service_prices', 'booking_version_service_discounts']) {
        const rls = await owner<{ on: boolean }>('select relrowsecurity as on from pg_class where oid = $1::regclass', [`public.${t}`]);
        expect(rls[0]!.on, t).toBe(true);
        for (const role of ['anon', 'authenticated', 'service_role']) {
          for (const p of ['select', 'insert', 'update', 'delete']) {
            const ok = await owner<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [role, `public.${t}`, p]);
            expect(ok[0]!.ok, `${role} ${p} ${t}`).toBe(false);
          }
        }
      }
    });
  });

  it('the new helpers are not callable by any API role; the read and the save are callable by authenticated only', async () => {
    await asOwner(db, async () => {
      for (const sig of ['authz.sp_expected(uuid)', 'authz.sp_state(uuid)', 'authz.sp_total(uuid)', 'authz.sp_below_cost(uuid)',
        'authz.sp_item_gross(uuid,uuid)', 'authz.sp_model(uuid)']) {
        for (const role of ['anon', 'authenticated', 'service_role']) expect(await h.canExecute(role, sig), `${role} ${sig}`).toBe(false);
      }
      for (const sig of ['public.booking_service_prices(uuid)', 'public.booking_service_prices_save(uuid,integer,jsonb,jsonb,uuid)']) {
        expect(await h.canExecute('authenticated', sig)).toBe(true);
        expect(await h.canExecute('anon', sig)).toBe(false);
      }
    });
  });

  it('TRIP and PARTY are the fixture values the model 2 drafts use (guard against a silent fixture change)', () => {
    expect(TRIP.start <= TRIP.end).toBe(true);
    expect(PARTY.paxTotal).toBe(TRAVELLERS.length);
  });
});
