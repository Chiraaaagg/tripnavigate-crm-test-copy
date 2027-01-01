import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Actor,
  FIXTURE_USERS as U,
  type TestDb,
  asOwner,
  assertDatabaseUrlNotOperational,
  claimsFor,
  createTestDb,
  resetActor,
} from '../helpers/db';
import { HOTEL_ITEM, MANAGER, OWNER, PURCHASE, SQL, TRANSFER_ITEM, accHelpers, rid } from './acc-support';

/**
 * Issues batch 2 (PU2), items 16 and 13b: a hotel of the hotel list as the
 * supplier of a rate, and every supplier of the company that is not
 * flight-only (owner Q5). Contract-batch2-purchase.md sections 3.2 and 3.3;
 * migrations 20261217000110 and 20261217000120.
 *
 *   - Picking a hotel finds its supplier record (made from this hotel
 *     earlier; the hotel's own direct supplier linked to it; a hotel supplier
 *     with the same name in the same city) or creates one from the hotel's
 *     name and city: direct, hotel, unverified, no contact, no bank details,
 *     source reference hotel:<hotel id>, audited supplier.created_from_hotel.
 *   - Nothing existing is rewritten; every lookup is scoped to the company.
 *   - Only the task holder can get that far (authorization runs first).
 *
 * Every PGlite scenario runs in one rolled-back owner transaction. The race
 * of two people picking the same hotel at once needs two real connections:
 * it runs only on a local Postgres (TEST_DATABASE_URL) and commits its rows,
 * which afterAll deletes. Synthetic data only.
 */

const url = process.env.TEST_DATABASE_URL;

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = accHelpers(() => db);
const { one, owner } = h;

const EMAIL_RECORD = 'select public.purchase_email_record($1, $2, $3, $4, $5::text[], $6, $7, $8) as r';

type Added = { quoteId: string; created: boolean; supplierId: string; quotedCostPaise: string };
type SupplierRow = {
  id: string; name: string; service_types: string[]; city: string | null; supplier_kind: string; verification_status: string; status: string;
  source_ref: string | null; contact_name: string | null; contact_phone: string | null; contact_email: string | null; created_by: string;
};

const fields = (over: Record<string, unknown>) => JSON.stringify({
  hotelName: 'Synthetic Hotel (fixture)', roomType: null, mealPlan: null, holdUntil: null, cancellationTerms: null, quotedCostPaise: '3600000', ...over,
});

async function entity(code = 'HOLIDAY_CHACHA'): Promise<string> {
  const [row] = await owner<{ id: string }>(code === 'HOLIDAY_CHACHA'
    ? `select id from public.legal_entities where code = 'HOLIDAY_CHACHA'`
    : `select id from public.legal_entities where code <> 'HOLIDAY_CHACHA' order by code limit 1`);
  return row!.id;
}

/** SYNTHETIC FIXTURE STEP: a hotel of the hotel list (table owner). */
async function catalogueHotel(name: string, city = 'Synthetic Town', opts: { otherCompany?: boolean; inactive?: boolean } = {}): Promise<string> {
  await resetActor(db);
  const [row] = await owner<{ id: string }>(
    `insert into public.hotel_catalogue (legal_entity_id, name, city, source_ref, status, created_by, updated_by)
     values ($1, $2, $3, $4, $5, $6, $6) returning id`,
    [await entity(opts.otherCompany ? 'OTHER' : 'HOLIDAY_CHACHA'), name, city, `SYN-H-${rid().slice(0, 8)}`, opts.inactive ? 'inactive' : 'active',
      U.adminJodhpur]);
  return row!.id;
}

async function supplier(name: string, over: Record<string, unknown> = {}): Promise<string> {
  const { supplierId } = await one<{ supplierId: string }>(PURCHASE, SQL.supplierCreate, [await entity(), JSON.stringify({
    name, serviceTypes: ['hotel'], city: 'Synthetic Town', contactName: null, contactPhone: null, contactEmail: 'desk@example.test',
    paymentTerms: null, ...over })]);
  return supplierId;
}

/** A confirmed hotel task taken by PURCHASE. */
async function hotelTask(): Promise<string> {
  const b = await h.book([HOTEL_ITEM]);
  const task = h.taskOf(b, 'hotel');
  await one(PURCHASE, SQL.purchaseClaim, [task]);
  return task;
}

const supplierRow = async (id: string) => (await owner<SupplierRow>(
  `select id, name, service_types, city, supplier_kind, verification_status, status, source_ref, contact_name, contact_phone, contact_email, created_by
   from public.suppliers where id = $1`, [id]))[0]!;
const madeFrom = async (hotel: string) =>
  (await owner<{ n: number }>('select count(*)::int as n from public.suppliers where source_ref = $1', [`hotel:${hotel}`]))[0]!.n;
const supplierCount = async () => (await owner<{ n: number }>('select count(*)::int as n from public.suppliers'))[0]!.n;

describe('creating a supplier from a hotel (3.2 step 5)', () => {
  it('creates one supplier from the hotel name and city, links it through the quote and audits it once', async () => {
    await asOwner(db, async () => {
      const task = await hotelTask();
      const hotel = await catalogueHotel('Synthetic Lakeside Palace');
      const added = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel })]);
      expect(added.created).toBe(true);
      expect(await supplierRow(added.supplierId)).toEqual({
        id: added.supplierId, name: 'Synthetic Lakeside Palace', service_types: ['hotel'], city: 'Synthetic Town', supplier_kind: 'direct',
        verification_status: 'unverified', status: 'active', source_ref: `hotel:${hotel}`, contact_name: null, contact_phone: null,
        contact_email: null, created_by: U.purchaseJodhpur,
      });
      // No bank details, no contact rows.
      expect(await owner('select id from public.supplier_beneficiary_revisions where supplier_id = $1', [added.supplierId])).toEqual([]);
      expect(await owner('select id from public.supplier_contacts where supplier_id = $1', [added.supplierId])).toEqual([]);
      // The quote names the supplier and the hotel; the quote links them (source quote).
      expect(await owner('select supplier_id, catalogue_hotel_id from public.purchase_quotes where id = $1', [added.quoteId]))
        .toEqual([{ supplier_id: added.supplierId, catalogue_hotel_id: hotel }]);
      expect(await owner(`select source, first_quote_id, status from public.supplier_hotels where supplier_id = $1 and hotel_id = $2`,
        [added.supplierId, hotel])).toEqual([{ source: 'quote', first_quote_id: added.quoteId, status: 'active' }]);
      const audits = await h.audits('supplier.created_from_hotel');
      expect(audits).toEqual([{ target_type: 'supplier', target_id: added.supplierId, reason: null,
        details: { hotelId: hotel, serviceTypes: ['hotel'] } }]);
      expect((await h.audits('purchase.quote_added')).at(-1)!.details).toMatchObject({ supplierId: added.supplierId, supplierFromHotel: true });

      // A second pick of the same hotel (new request) returns the same supplier: one row, one audit.
      const again = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel, quotedCostPaise: '3700000' })]);
      expect(again.supplierId).toBe(added.supplierId);
      expect(await madeFrom(hotel)).toBe(1);
      expect(await h.audits('supplier.created_from_hotel')).toHaveLength(1);
      expect(await owner('select count(*)::int as n from public.supplier_hotels where supplier_id = $1', [added.supplierId])).toEqual([{ n: 1 }]);
    });
  });

  it('the hotel is the offered hotel unless catalogueHotelId names another one; both are kept', async () => {
    await asOwner(db, async () => {
      const task = await hotelTask();
      const own = await catalogueHotel('Synthetic Sister Stays');
      const offered = await catalogueHotel('Synthetic Garden Court');
      const added = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: own, catalogueHotelId: offered })]);
      expect((await supplierRow(added.supplierId)).source_ref).toBe(`hotel:${own}`);
      expect(await owner('select catalogue_hotel_id from public.purchase_quotes where id = $1', [added.quoteId]))
        .toEqual([{ catalogue_hotel_id: offered }]);
    });
  });

  it('a name taken by a supplier in another city gives "Name, City"; both taken is supplier_exists', async () => {
    await asOwner(db, async () => {
      const task = await hotelTask();
      await supplier('Synthetic Fort View', { city: 'Other City' });
      const hotel = await catalogueHotel('Synthetic Fort View');
      const added = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel })]);
      expect(await supplierRow(added.supplierId)).toMatchObject({ name: 'Synthetic Fort View, Synthetic Town', city: 'Synthetic Town',
        source_ref: `hotel:${hotel}` });
      // Same name in a third hotel of the same town: the plain name and "Name, City" are both taken (a transfer supplier owns the
      // plain name, so it is not reused as the hotel's supplier).
      const other = await catalogueHotel('Synthetic Ridge Inn');
      await supplier('Synthetic Ridge Inn', { serviceTypes: ['transfer'] });
      await supplier('Synthetic Ridge Inn, Synthetic Town', { serviceTypes: ['transfer'] });
      const before = await supplierCount();
      await h.refused(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: other })], 'supplier_exists', '23505');
      expect(await supplierCount()).toBe(before);
    });
  });
});

describe('reusing an existing supplier (3.2 steps 2 to 4)', () => {
  it('reuses the hotel\'s own direct supplier linked to it with the same name key; nothing is rewritten', async () => {
    await asOwner(db, async () => {
      const task = await hotelTask();
      const hotel = await catalogueHotel('Synthetic Lake Pavilion');
      const own = await supplier('The Synthetic Lake Pavilion Hotel', { supplierKind: 'direct', city: null });
      await one(PURCHASE, 'select public.supplier_hotel_link($1, $2, $3) as r', [own, hotel, rid()]);
      const before = await supplierRow(own);
      const count = await supplierCount();
      const added = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel })]);
      expect(added.supplierId).toBe(own);
      expect(await supplierCount()).toBe(count);
      expect(await supplierRow(own)).toEqual(before);
      expect(await h.audits('supplier.created_from_hotel')).toEqual([]);
      // A channel supplier linked to the hotel is not the hotel itself: not reused by step 3.
      const hotel2 = await catalogueHotel('Synthetic Dune Camp');
      const channel = await supplier('Synthetic Dune Camp Hotels', { supplierKind: 'channel', city: 'Elsewhere' });
      await one(PURCHASE, 'select public.supplier_hotel_link($1, $2, $3) as r', [channel, hotel2, rid()]);
      const made = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel2 })]);
      expect(made.supplierId).not.toBe(channel);
      expect((await supplierRow(made.supplierId)).source_ref).toBe(`hotel:${hotel2}`);
    });
  });

  it('reuses an active hotel supplier with the exact name in the hotel\'s city (or no city); not one in another city', async () => {
    await asOwner(db, async () => {
      const task = await hotelTask();
      const hotel = await catalogueHotel('Synthetic Haveli Retreat');
      const same = await supplier('synthetic haveli retreat', { city: 'SYNTHETIC TOWN' });
      const added = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel })]);
      expect(added.supplierId).toBe(same);
      expect(await madeFrom(hotel)).toBe(0);
      const hotel2 = await catalogueHotel('Synthetic Blue Door');
      const noCity = await supplier('Synthetic Blue Door', { city: null });
      expect((await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel2 })])).supplierId).toBe(noCity);
    });
  });

  it('a supplier made from the hotel and later archived: supplier_archived, nothing created', async () => {
    await asOwner(db, async () => {
      const task = await hotelTask();
      const hotel = await catalogueHotel('Synthetic Closed Court');
      const added = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel })]);
      await resetActor(db);
      await owner('set local session_replication_role = replica');
      await owner(`update public.suppliers set status = 'archived' where id = $1`, [added.supplierId]);
      await owner('set local session_replication_role = origin');
      const count = await supplierCount();
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel })], 'supplier_archived', /^supplierHotelId$/, '55000');
      expect(await supplierCount()).toBe(count);
    });
  });
});

describe('refusals (3.2 step 1, 3.3 points 1 and 2)', () => {
  it('another company\'s hotel, an inactive hotel or an unknown id: invalid_input hint supplierHotelId, nothing created', async () => {
    await asOwner(db, async () => {
      const task = await hotelTask();
      const foreign = await catalogueHotel('Synthetic Foreign Lodge', 'Synthetic Town', { otherCompany: true });
      const inactive = await catalogueHotel('Synthetic Shut Lodge', 'Synthetic Town', { inactive: true });
      const count = await supplierCount();
      for (const id of [foreign, inactive, rid()]) {
        await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: id })], 'invalid_input', /^supplierHotelId$/, '22023');
      }
      expect(await supplierCount()).toBe(count);
    });
  });

  it('exactly one of supplierId and supplierHotelId; a hotel on a transfer task is refused', async () => {
    await asOwner(db, async () => {
      const b = await h.book([HOTEL_ITEM, TRANSFER_ITEM]);
      const task = h.taskOf(b, 'hotel');
      const transferTask = h.taskOf(b, 'transfer');
      await one(PURCHASE, SQL.purchaseClaim, [task]);
      await one(PURCHASE, SQL.purchaseClaim, [transferTask]);
      const hotel = await catalogueHotel('Synthetic Twin Gate');
      const s = await supplier('Synthetic Gate Stays');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: s, supplierHotelId: hotel })], 'invalid_input', /^supplierId$/, '22023');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({})], 'invalid_input', /^supplierId$/, '22023');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: null, supplierHotelId: null })], 'invalid_input', /^supplierId$/, '22023');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: 'not-a-uuid' })], 'invalid_input', /^supplierId$/, '22023');
      // JSON null for the other key is fine.
      expect((await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: s, supplierHotelId: null })])).supplierId).toBe(s);
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [transferTask, rid(), fields({ hotelName: 'Synthetic cab', supplierHotelId: hotel })],
        'invalid_input', /^supplierHotelId$/, '22023');
      expect(await madeFrom(hotel)).toBe(0);
    });
  });

  it('someone who is not the task holder is refused before any supplier is created', async () => {
    await asOwner(db, async () => {
      const b = await h.book([HOTEL_ITEM]);
      const task = h.taskOf(b, 'hotel');
      const hotel = await catalogueHotel('Synthetic Gatekeeper House');
      // Not taken yet: nobody holds it.
      await h.refused(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel })], 'not_authorized', '42501');
      await one(PURCHASE, SQL.purchaseClaim, [task]);
      for (const actor of [OWNER, MANAGER] as Actor[]) {
        await h.refused(actor, SQL.quoteAdd, [task, rid(), fields({ supplierHotelId: hotel })], 'not_authorized', '42501');
      }
      expect(await madeFrom(hotel)).toBe(0);
      expect(await h.audits('supplier.created_from_hotel')).toEqual([]);
      // The helpers are not callable through the API (no execute for any API role).
      const privs = await owner<{ f: string; anon: boolean; auth: boolean; svc: boolean; secdef: boolean; config: string[] | null }>(
        `select p.proname as f, has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as auth,
                has_function_privilege('service_role', p.oid, 'execute') as svc, p.prosecdef as secdef, p.proconfig as config
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'authz' and p.proname in ('supplier_for_hotel', 'pu2_hotel_counts') order by 1`);
      expect(privs).toEqual(['pu2_hotel_counts', 'supplier_for_hotel'].map((f) => ({ f, anon: false, auth: false, svc: false, secdef: true,
        config: ['search_path=""'] })));
    });
  });
});

describe('supplier rule: any Purchase service type, never flight-only (owner Q5, 3.3 point 3)', () => {
  it('a transfer-only supplier is accepted on a hotel task; a flight-only one is refused, in the rate and the rate request', async () => {
    await asOwner(db, async () => {
      const task = await hotelTask();
      const transferOnly = await supplier('Synthetic Cab Co', { serviceTypes: ['transfer'] });
      const added = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: transferOnly })]);
      expect(added).toMatchObject({ created: true, supplierId: transferOnly });
      // A transfer supplier is not linked to the hotel (only hotel suppliers are).
      expect(await owner('select id from public.supplier_hotels where supplier_id = $1', [transferOnly])).toEqual([]);
      const mail = await one<{ outcome: string; status: string }>(PURCHASE, EMAIL_RECORD, [task, 'rate_request', transferOnly, 'cab@example.test', [],
        'Rate request · SYN', 'Synthetic body.', rid()]);
      expect(mail.outcome).toBe('created');

      await resetActor(db);
      const [air] = await owner<{ id: string }>(
        `insert into public.suppliers (legal_entity_id, name, service_types, city, created_by, updated_by)
         values ($1, $2, array['flight'], 'Synthetic Town', $3, $3) returning id`, [await entity(), `Synthetic Air ${rid().slice(0, 6)}`, U.adminJodhpur]);
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: air!.id })], 'invalid_input', /^supplierId$/, '22023');
      await h.refusedHint(PURCHASE, EMAIL_RECORD, [task, 'rate_request', air!.id, 'air@example.test', [], 'Rate request · SYN', 'Synthetic body.', rid()],
        'invalid_input', undefined, '22023');
      // A supplier that sells flights and hotels stays usable.
      await resetActor(db);
      await owner('set local session_replication_role = replica');
      await owner(`update public.suppliers set service_types = array['flight', 'hotel'] where id = $1`, [air!.id]);
      await owner('set local session_replication_role = origin');
      expect((await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: air!.id })])).supplierId).toBe(air!.id);
    });
  });

  it('another company\'s supplier and an archived supplier stay refused', async () => {
    await asOwner(db, async () => {
      const task = await hotelTask();
      await resetActor(db);
      const [foreign] = await owner<{ id: string }>(
        `insert into public.suppliers (legal_entity_id, name, service_types, city, created_by, updated_by)
         values ($1, $2, array['hotel'], 'Synthetic Town', $3, $3) returning id`, [await entity('OTHER'), `Synthetic Elsewhere ${rid().slice(0, 6)}`,
          U.adminJodhpur]);
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: foreign!.id })], 'invalid_input', /^supplierId$/, '22023');
      await h.refusedHint(PURCHASE, EMAIL_RECORD, [task, 'rate_request', foreign!.id, 'x@example.test', [], 'Rate request · SYN', 'Synthetic body.', rid()],
        'invalid_input', undefined, '22023');
      const s = await supplier('Synthetic Old Stays');
      await resetActor(db);
      await owner('set local session_replication_role = replica');
      await owner(`update public.suppliers set status = 'archived' where id = $1`, [s]);
      await owner('set local session_replication_role = origin');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: s })], 'invalid_input', /^supplierId$/, '22023');
    });
  });
});

// ---------------------------------------------------------------------------
// Two people pick the same hotel at once (real Postgres only)
// ---------------------------------------------------------------------------

describe.skipIf(!url)('two people at once (3.2 step 5, real Postgres)', () => {
  let c1: pg.Client;
  let c2: pg.Client;
  let monitor: pg.Client;
  let c2Pid = 0;
  let auditStart = '0';
  const hotels: string[] = [];

  const connect = async () => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    return c;
  };

  beforeAll(async () => {
    await assertDatabaseUrlNotOperational(url!);
    c1 = await connect();
    c2 = await connect();
    monitor = await connect();
    c2Pid = (await c2.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
    auditStart = (await db.query<{ m: string }>('select coalesce(max(id), 0)::text as m from public.audit_events'))[0]!.m;
  });

  afterAll(async () => {
    try {
      await db.exec('begin');
      try {
        await db.exec('set local session_replication_role = replica');
        const refs = hotels.map((id) => `hotel:${id}`);
        const made = (await db.query<{ id: string }>('select id from public.suppliers where source_ref = any($1::text[])', [refs])).map((r) => r.id);
        await db.query('delete from public.suppliers where id = any($1::uuid[])', [made]);
        await db.query('delete from public.hotel_catalogue where id = any($1::uuid[])', [hotels]);
        await db.query('delete from public.audit_events where id > $1::bigint', [auditStart]);
        await db.exec('commit');
      } catch (error) {
        await db.exec('rollback');
        throw error;
      }
    } finally {
      await Promise.allSettled([c1?.end(), c2?.end(), monitor?.end()]);
    }
  });

  /** True when the second connection is waiting on a lock (polled up to ~1.5 s). */
  async function waitsOnLock(): Promise<boolean> {
    for (let i = 0; i < 15; i += 1) {
      const { rows } = await monitor.query<{ w: string | null }>('select wait_event_type as w from pg_stat_activity where pid = $1', [c2Pid]);
      if (rows[0]?.w === 'Lock') return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  it('the second waits, then finds the first one\'s supplier: one row, one audit', async () => {
    const [ent] = await db.query<{ id: string }>(`select id from public.legal_entities where code = 'HOLIDAY_CHACHA'`);
    const [hotel] = await db.query<{ id: string }>(
      `insert into public.hotel_catalogue (legal_entity_id, name, city, source_ref, created_by, updated_by)
       values ($1, $2, 'Synthetic Town', $3, $4, $4) returning id`,
      [ent!.id, `Synthetic Race Palace ${rid().slice(0, 6)}`, `SYN-HR-${rid().slice(0, 8)}`, U.adminJodhpur]);
    hotels.push(hotel!.id);
    const call = 'select authz.supplier_for_hotel($1, $2) as r';
    for (const c of [c1, c2]) {
      await c.query('begin');
      await c.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claimsFor(PURCHASE))]);
    }
    const a = (await c1.query<{ r: string }>(call, [ent!.id, hotel!.id])).rows[0]!.r;
    const pending = c2.query<{ r: string }>(call, [ent!.id, hotel!.id]);
    const waited = await waitsOnLock();
    await c1.query('commit');
    const b = (await pending).rows[0]!.r;
    await c2.query('commit');
    expect(waited).toBe(true);
    expect(b).toBe(a);
    const rows = await db.query<{ id: string }>('select id from public.suppliers where source_ref = $1', [`hotel:${hotel!.id}`]);
    expect(rows.map((r) => r.id)).toEqual([a]);
    const audits = await db.query<{ n: number }>(
      `select count(*)::int as n from public.audit_events where action = 'supplier.created_from_hotel' and target_id = $1`, [a]);
    expect(audits[0]!.n).toBe(1);
  });
});
