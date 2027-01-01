import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FIXTURE_USERS as U, type TestDb, asOwner, createTestDb, expectDbError, resetActor } from '../helpers/db';
import { CONFLICT_STATE } from '../helpers/sqlstates';
import { HOTEL, HOTEL_ITEM, PURCHASE, SQL, TRANSFER_ITEM, accHelpers, containsToken, rid } from './acc-support';

/**
 * Issues batch 2 (PU2), item 14: per-night rates on a hotel rate
 * (contract-batch2-purchase.md sections 3.1, 3.3 and 3.4; migrations
 * 20261217000100, 20261217000120 and 20261217000130).
 *
 *   - Total for the stay = (room x rooms + extra bed x extra beds + child
 *     without bed x children without a bed) x nights, worked out by the
 *     database from the booking's own counts.
 *   - The whole-stay path ("The hotel gave one amount", and every older
 *     client) is unchanged.
 *   - The split and the counts it came from are stored on the quote; a later
 *     booking change never alters them.
 *   - The audit row says how the rate was typed, never an amount.
 *
 * The fixture hotel has 2 rooms and 3 nights (10 to 13 December 2026). Other
 * counts are set on the stored booking facts as the table owner with triggers
 * off (SYNTHETIC FIXTURE STEP), the same way a revision would give the task
 * new facts. Every scenario runs in one rolled-back owner transaction.
 * Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = accHelpers(() => db);
const { one, owner } = h;

const WORKSPACE = 'select public.purchase_workspace($1) as r';

type Added = { quoteId: string; created: boolean; supplierId?: string; quotedCostPaise?: string; contractState?: string };
type QuoteRow = {
  quoted_cost_paise: string; per_room_night_paise: string | null; room_night_paise: string | null; extra_bed_night_paise: string | null;
  no_bed_night_paise: string | null; night_rooms: number | null; night_nights: number | null; night_extra_beds: number | null; night_no_bed: number | null;
};
type NightCounts = { rooms: number; nights: number; extraBeds: number; childrenWithoutBed: number };
type WsQuote = { quoteId: string; quotedCostPaise: string; perRoomNightPaise: string | null; roomNightPaise: string | null;
  extraBedNightPaise: string | null; noBedNightPaise: string | null; nightCounts: NightCounts | null };
type Workspace = { quotes: WsQuote[]; stayCounts: NightCounts | null };

/** The same six input sets the unit test of the form total uses (tests/unit/pu2-rate-form.test.ts). */
const CASES: Array<{ name: string; facts: Record<string, unknown>; rates: Record<string, string>; total: string; counts: NightCounts }> = [
  { name: '2 rooms, 3 nights, no extras', facts: {}, rates: { roomNightPaise: '600000' }, total: '3600000',
    counts: { rooms: 2, nights: 3, extraBeds: 0, childrenWithoutBed: 0 } },
  { name: '1 room, 1 night', facts: { rooms: 1, checkOut: '2026-12-11' }, rates: { roomNightPaise: '650000' }, total: '650000',
    counts: { rooms: 1, nights: 1, extraBeds: 0, childrenWithoutBed: 0 } },
  { name: '2 rooms, 3 nights, 1 extra bed, 1 child without bed', facts: { extraBeds: 1, childrenWithoutBed: 1 },
    rates: { roomNightPaise: '600000', extraBedNightPaise: '100000', noBedNightPaise: '50000' }, total: '4050000',
    counts: { rooms: 2, nights: 3, extraBeds: 1, childrenWithoutBed: 1 } },
  { name: 'extra bed rate 0', facts: { extraBeds: 1 }, rates: { roomNightPaise: '600000', extraBedNightPaise: '0' }, total: '3600000',
    counts: { rooms: 2, nights: 3, extraBeds: 1, childrenWithoutBed: 0 } },
  { name: 'extra bed rate typed with no extra bed on the booking', facts: {}, rates: { roomNightPaise: '600000', extraBedNightPaise: '150000' },
    total: '3600000', counts: { rooms: 2, nights: 3, extraBeds: 0, childrenWithoutBed: 0 } },
  { name: '366 nights', facts: { rooms: 1, checkOut: '2027-12-11' }, rates: { roomNightPaise: '500000' }, total: '183000000',
    counts: { rooms: 1, nights: 366, extraBeds: 0, childrenWithoutBed: 0 } },
];

/** Quote fields without an amount or a supplier (each test adds them). */
const fields = (over: Record<string, unknown>) => JSON.stringify({
  hotelName: 'Synthetic Hotel (fixture)', roomType: null, mealPlan: null, holdUntil: null, cancellationTerms: null, ...over,
});

async function supplier(serviceTypes: string[] = ['hotel']): Promise<string> {
  const { supplierId } = await one<{ supplierId: string }>(PURCHASE, SQL.supplierCreate, [await h.entityId(), JSON.stringify({
    name: `Synthetic Nights ${rid().slice(0, 8)}`, serviceTypes, city: 'Synthetic City', contactName: null, contactPhone: null,
    contactEmail: 'nights@example.test', paymentTerms: null })]);
  return supplierId;
}

/** A confirmed hotel task (2 rooms, 3 nights) taken by PURCHASE, and a hotel supplier. */
async function hotelTask(): Promise<{ task: string; supplierId: string }> {
  const b = await h.book([HOTEL_ITEM]);
  const task = h.taskOf(b, 'hotel');
  await one(PURCHASE, SQL.purchaseClaim, [task]);
  return { task, supplierId: await supplier() };
}

/** SYNTHETIC FIXTURE STEP: new facts on the task's current booking version (table owner, triggers off). */
async function setFacts(task: string, patch: Record<string, unknown>, drop: string[] = []): Promise<void> {
  await resetActor(db);
  await owner('set local session_replication_role = replica');
  try {
    await owner(
      `update public.service_item_facts f set facts = (f.facts || $2::jsonb) - $3::text[]
       from public.fulfilment_tasks t
       where t.id = $1 and f.service_item_id = t.service_item_id and f.booking_version_id = authz.task_current_version(t.id)`,
      [task, JSON.stringify({ ...HOTEL, ...patch }), drop]);
  } finally {
    await owner('set local session_replication_role = origin');
  }
}

const quoteRow = async (id: string) => (await owner<QuoteRow>(
  `select quoted_cost_paise::text, per_room_night_paise::text, room_night_paise::text, extra_bed_night_paise::text, no_bed_night_paise::text,
          night_rooms, night_nights, night_extra_beds, night_no_bed
   from public.purchase_quotes where id = $1`, [id]))[0]!;

describe('per-night total (3.3 point 4)', () => {
  it('works out the total from the booking counts for each input set and stores the split and the counts', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      for (const c of CASES) {
        // The facts are merged onto the stored ones: drop the extra counts an earlier case set and this one does not.
        await setFacts(task, c.facts, ['extraBeds', 'childrenWithoutBed'].filter((k) => !(k in c.facts)));
        const added = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, ...c.rates })]);
        expect(added, c.name).toMatchObject({ created: true, supplierId, quotedCostPaise: c.total });
        const row = await quoteRow(added.quoteId);
        expect(row, c.name).toEqual({
          quoted_cost_paise: c.total,
          per_room_night_paise: c.rates.roomNightPaise,
          room_night_paise: c.rates.roomNightPaise,
          extra_bed_night_paise: c.rates.extraBedNightPaise ?? null,
          no_bed_night_paise: c.rates.noBedNightPaise ?? null,
          night_rooms: c.counts.rooms, night_nights: c.counts.nights, night_extra_beds: c.counts.extraBeds, night_no_bed: c.counts.childrenWithoutBed,
        });
        // The workspace offers the same counts the command used.
        const ws = await one<Workspace>(PURCHASE, WORKSPACE, [task]);
        expect(ws.stayCounts, c.name).toEqual(c.counts);
      }
    });
  });

  it('an extra bed or child-without-bed rate is required when the booking has that count above 0', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      await setFacts(task, { extraBeds: 2, childrenWithoutBed: 1 });
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '600000', noBedNightPaise: '0' })],
        'invalid_input', /^extraBedNightPaise$/, '22023');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '600000', extraBedNightPaise: '0' })],
        'invalid_input', /^noBedNightPaise$/, '22023');
      // Room rate 0, missing, or not whole paise: hint roomNightPaise.
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '0', extraBedNightPaise: '0', noBedNightPaise: '0' })],
        'invalid_input', /^roomNightPaise$/, '22023');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '6000.50', extraBedNightPaise: '0', noBedNightPaise: '0' })],
        'invalid_input', /^roomNightPaise$/, '22023');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '600000', extraBedNightPaise: '-1', noBedNightPaise: '0' })],
        'invalid_input', /^extraBedNightPaise$/, '22023');
      // An extra bed or no-bed rate without a room rate: hint roomNightPaise.
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, quotedCostPaise: '3600000', extraBedNightPaise: '100000' })],
        'invalid_input', /^roomNightPaise$/, '22023');
      expect(await owner('select id from public.purchase_quotes where task_id = $1', [task])).toEqual([]);
      // Both typed: saved.
      const ok = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(),
        fields({ supplierId, roomNightPaise: '600000', extraBedNightPaise: '100000', noBedNightPaise: '0' })]);
      expect(ok.quotedCostPaise).toBe(String((600000 * 2 + 100000 * 2 + 0 * 1) * 3));
    });
  });

  it('a total above the 10-digit rupee limit is refused, never overflowing', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      // 2 rooms x 3 nights x INR 2,00,00,00,000 = 1200000000000 paise, above 999999999999.
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '200000000000' })],
        'invalid_input', /^roomNightPaise$/, '22023');
      // 18 digits (the largest amount the reader accepts) multiplies without a numeric error.
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '999999999999999999' })],
        'invalid_input', /^roomNightPaise$/, '22023');
      // Exactly at the limit is fine: 1 room, 1 night.
      await setFacts(task, { rooms: 1, checkOut: '2026-12-11' });
      expect((await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '999999999999' })])).quotedCostPaise)
        .toBe('999999999999');
    });
  });

  it('quotedCostPaise sent with the rates: the same total is saved; a different one is total_changed and nothing is saved', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      const same = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '600000', quotedCostPaise: '3600000' })]);
      expect(same.quotedCostPaise).toBe('3600000');
      // The booking gained a room between page load and save.
      await setFacts(task, { rooms: 3 });
      await h.refused(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '600000', quotedCostPaise: '3600000' })],
        'total_changed', CONFLICT_STATE);
      expect(await owner('select count(*)::int as n from public.purchase_quotes where task_id = $1', [task])).toEqual([{ n: 1 }]);
    });
  });

  it('stay_incomplete when the booking has no room count or dates', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      await setFacts(task, { mode: 'preferences', preferences: 'Synthetic: any 4-star near the lake' }, ['rooms']);
      await h.refused(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '600000' })], 'stay_incomplete', '55000');
      expect((await one<Workspace>(PURCHASE, WORKSPACE, [task])).stayCounts).toBeNull();
      await setFacts(task, {}, ['checkOut']);
      await h.refused(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '600000' })], 'stay_incomplete', '55000');
      // The whole-stay amount still works for such a booking.
      const lump = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, quotedCostPaise: '3500000' })]);
      expect(lump.quotedCostPaise).toBe('3500000');
    });
  });

  it('counts the rate command refuses are not offered to the form (367 nights, 0 rooms)', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      // 10 December 2026 to 12 December 2027 is 367 nights, one more than the command accepts.
      await setFacts(task, { rooms: 1, checkOut: '2027-12-12' });
      expect((await one<Workspace>(PURCHASE, WORKSPACE, [task])).stayCounts).toBeNull();
      await h.refused(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '500000' })], 'stay_incomplete', '55000');
      await setFacts(task, { rooms: 0 });
      expect((await one<Workspace>(PURCHASE, WORKSPACE, [task])).stayCounts).toBeNull();
      await h.refused(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '500000' })], 'stay_incomplete', '55000');
    });
  });

  it('per-night keys on a transfer task are refused', async () => {
    await asOwner(db, async () => {
      const b = await h.book([TRANSFER_ITEM]);
      const task = h.taskOf(b, 'transfer');
      await one(PURCHASE, SQL.purchaseClaim, [task]);
      const s = await supplier(['transfer']);
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: s, hotelName: 'Synthetic cab', roomNightPaise: '600000' })],
        'invalid_input', /^roomNightPaise$/, '22023');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: s, hotelName: 'Synthetic cab', roomNightPaise: '600000',
        quotedCostPaise: '600000' })], 'invalid_input', /^roomNightPaise$/, '22023');
      // The transfer workspace has no stay counts; the plain amount works as before.
      expect((await one<Workspace>(PURCHASE, WORKSPACE, [task])).stayCounts).toBeNull();
      const ok = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId: s, hotelName: 'Synthetic cab', quotedCostPaise: '800000' })]);
      expect(ok).toMatchObject({ created: true, quotedCostPaise: '800000' });
    });
  });
});

describe('whole-stay path and older clients (3.3 point 4, section 7)', () => {
  it('quotedCostPaise alone, and the old perRoomNightPaise key, work as before with no split stored', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      const plain = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, quotedCostPaise: '3500000' })]);
      expect(await quoteRow(plain.quoteId)).toEqual({ quoted_cost_paise: '3500000', per_room_night_paise: null, room_night_paise: null,
        extra_bed_night_paise: null, no_bed_night_paise: null, night_rooms: null, night_nights: null, night_extra_beds: null, night_no_bed: null });
      const old = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, quotedCostPaise: '3600000', perRoomNightPaise: '600000' })]);
      expect(await quoteRow(old.quoteId)).toMatchObject({ quoted_cost_paise: '3600000', per_room_night_paise: '600000', room_night_paise: null,
        night_rooms: null });
      // Still required and above 0 on this path.
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId })], 'invalid_input', undefined, '22023');
      await h.refusedHint(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, quotedCostPaise: '0' })], 'invalid_input', undefined, '22023');
    });
  });

  it('a quote stored the old way (no split columns written) reads with a null split and its old total', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      await resetActor(db);
      const [row] = await owner<{ id: string }>(
        `insert into public.purchase_quotes (task_id, legal_entity_id, supplier_id, request_id, hotel_name, quoted_cost_paise, per_room_night_paise, created_by)
         select t.id, t.legal_entity_id, $2, gen_random_uuid(), 'Synthetic Hotel (fixture)', 4200000, 700000, $3
         from public.fulfilment_tasks t where t.id = $1 returning id`, [task, supplierId, U.purchaseJodhpur]);
      const ws = await one<Workspace>(PURCHASE, WORKSPACE, [task]);
      expect(ws.quotes.find((q) => q.quoteId === row!.id)).toMatchObject({ quotedCostPaise: '4200000', perRoomNightPaise: '700000',
        roomNightPaise: null, extraBedNightPaise: null, noBedNightPaise: null, nightCounts: null });
    });
  });
});

describe('table constraints (3.1)', () => {
  it('a hand-made row whose total does not match its split, or whose split is incomplete, is refused', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      const q = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '600000' })]);
      await resetActor(db);
      const copy = (cols: string, values: string) => owner(
        `insert into public.purchase_quotes (task_id, legal_entity_id, supplier_id, request_id, hotel_name, created_by, ${cols})
         select task_id, legal_entity_id, supplier_id, gen_random_uuid(), hotel_name, created_by, ${values}
         from public.purchase_quotes where id = $1`, [q.quoteId]);
      // Mismatching total.
      await expectDbError(db, () => copy('quoted_cost_paise, room_night_paise, night_rooms, night_nights, night_extra_beds, night_no_bed',
        '3600001, 600000, 2, 3, 0, 0'), { code: '23514' });
      // Room rate without its counts.
      await expectDbError(db, () => copy('quoted_cost_paise, room_night_paise', '3600000, 600000'), { code: '23514' });
      // Extra bed rate without a room rate.
      await expectDbError(db, () => copy('quoted_cost_paise, extra_bed_night_paise', '3600000, 100000'), { code: '23514' });
      // Counts out of range.
      await expectDbError(db, () => copy('quoted_cost_paise, room_night_paise, night_rooms, night_nights, night_extra_beds, night_no_bed',
        '220200000, 600000, 1, 367, 0, 0'), { code: '23514' });
      // A matching row is accepted (the check is exact, not a refusal of every split).
      await copy('quoted_cost_paise, room_night_paise, night_rooms, night_nights, night_extra_beds, night_no_bed', '3600000, 600000, 2, 3, 0, 0');
      // Quotes stay immutable.
      await expectDbError(db, () => owner('update public.purchase_quotes set room_night_paise = 700000 where id = $1', [q.quoteId]), { code: '42501' });
    });
  });
});

describe('workspace read (3.4)', () => {
  it('returns the three rates, the stored counts and the stay counts; a booking change does not move a stored quote', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      await setFacts(task, { extraBeds: 1, childrenWithoutBed: 1 });
      const q = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(),
        fields({ supplierId, roomNightPaise: '600000', extraBedNightPaise: '100000', noBedNightPaise: '0' })]);
      const counts = { rooms: 2, nights: 3, extraBeds: 1, childrenWithoutBed: 1 };
      let ws = await one<Workspace>(PURCHASE, WORKSPACE, [task]);
      expect(ws.stayCounts).toEqual(counts);
      expect(ws.quotes.find((x) => x.quoteId === q.quoteId)).toMatchObject({ quotedCostPaise: '3900000', perRoomNightPaise: '600000',
        roomNightPaise: '600000', extraBedNightPaise: '100000', noBedNightPaise: '0', nightCounts: counts });
      // The booking changes (one more room, one night less): the stored quote keeps its counts and total.
      await setFacts(task, { rooms: 3, checkOut: '2026-12-12', extraBeds: 0, childrenWithoutBed: 0 });
      ws = await one<Workspace>(PURCHASE, WORKSPACE, [task]);
      expect(ws.stayCounts).toEqual({ rooms: 3, nights: 2, extraBeds: 0, childrenWithoutBed: 0 });
      expect(ws.quotes.find((x) => x.quoteId === q.quoteId)).toMatchObject({ quotedCostPaise: '3900000', nightCounts: counts });
      expect(await quoteRow(q.quoteId)).toMatchObject({ quoted_cost_paise: '3900000', night_rooms: 2, night_nights: 3 });
    });
  });
});

describe('replay and audit (3.3 points 6 and 7)', () => {
  it('the same request id returns the first quote and creates no second supplier', async () => {
    await asOwner(db, async () => {
      const { task } = await hotelTask();
      await resetActor(db);
      const [hotel] = await owner<{ id: string }>(
        `insert into public.hotel_catalogue (legal_entity_id, name, city, source_ref, created_by, updated_by)
         select e.id, 'Synthetic Replay Palace', 'Synthetic City', $1, $2, $2 from public.legal_entities e where e.code = 'HOLIDAY_CHACHA' returning id`,
        [`SYN-H-${rid().slice(0, 8)}`, U.adminJodhpur]);
      const req = rid();
      const body = fields({ supplierHotelId: hotel!.id, roomNightPaise: '600000' });
      const first = await one<Added>(PURCHASE, SQL.quoteAdd, [task, req, body]);
      expect(first.created).toBe(true);
      const again = await one<Added>(PURCHASE, SQL.quoteAdd, [task, req, body]);
      expect(again).toEqual({ quoteId: first.quoteId, created: false });
      expect(await owner('select count(*)::int as n from public.suppliers where source_ref = $1', [`hotel:${hotel!.id}`])).toEqual([{ n: 1 }]);
      expect(await owner('select count(*)::int as n from public.purchase_quotes where task_id = $1', [task])).toEqual([{ n: 1 }]);
      expect(await h.audits('supplier.created_from_hotel')).toHaveLength(1);
    });
  });

  it('purchase.quote_added says perNight and supplierFromHotel, never an amount', async () => {
    await asOwner(db, async () => {
      const { task, supplierId } = await hotelTask();
      const night = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, roomNightPaise: '612345' })]);
      const lump = await one<Added>(PURCHASE, SQL.quoteAdd, [task, rid(), fields({ supplierId, quotedCostPaise: '3654321' })]);
      const audits = await h.audits('purchase.quote_added');
      const byQuote = (id: string) => audits.find((a) => a.details.quoteId === id)!;
      expect(byQuote(night.quoteId)).toMatchObject({ target_type: 'fulfilment_task', target_id: task });
      expect(byQuote(night.quoteId).details).toEqual({ quoteId: night.quoteId, supplierId, contractState: 'none', perNight: true,
        supplierFromHotel: false });
      expect(byQuote(lump.quoteId).details).toEqual({ quoteId: lump.quoteId, supplierId, contractState: 'none', perNight: false,
        supplierFromHotel: false });
      const text = JSON.stringify(audits);
      for (const amount of ['612345', '3674070', '3654321']) expect(containsToken(text, amount), amount).toBe(false);
    });
  });
});
