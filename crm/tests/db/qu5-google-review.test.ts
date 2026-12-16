import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, expectDbError } from '../helpers/db';
import { ACC, DEAL, DEAL2, FLIGHT, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, SALES_B, VISA, accHelpers, rid } from './acc-support';

/**
 * Issues batch 5, item 22 (contract 3.5, migration 20261220000500): the
 * Google review mark on a Deal. The Deal's Sales person or the branch Manager
 * marks it (date, optional https link) and may undo it; Accounts may read it;
 * nobody else sees it. Authorization comes before every other check; a
 * repeated request id replays without a second audit row; each command writes
 * one audit row in its own transaction, never with the link. The table has
 * RLS, no grants and no permissive policy; rows are never deleted and their
 * keys never change. Synthetic fixtures only (example.com links).
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = accHelpers(() => db);
const { one, owner, refused, refusedHint } = h;

const GET = 'select public.deal_google_review_get($1) as r';
const MARK = 'select public.deal_google_review_mark($1, $2, $3::date, $4, $5) as r';
const UNDO = 'select public.deal_google_review_undo($1, $2, $3) as r';
const LINK = 'https://example.com/synthetic-review/22';

type Review = { dealId: string; status: string; receivedOn: string | null; reviewUrl: string | null; markedByName: string | null; markedAt: string | null; canMark: boolean; rowVersion: number };
type Result = { outcome: string; dealId: string; status: string; rowVersion: number };

const istDay = async (offset: number) => (await owner<{ d: string }>(`select (((now() at time zone 'Asia/Kolkata')::date) + $1::int)::text as d`, [offset]))[0]!.d;
const row = async (deal: string) =>
  (await owner<{ status: string; received_on: string | null; review_url: string | null; marked_by: string | null; undone_by: string | null; row_version: number }>(
    'select status, received_on::text, review_url, marked_by, undone_by, row_version from public.deal_google_reviews where deal_id = $1', [deal]))[0];

describe('who may mark and read', () => {
  it('the Sales owner marks; the branch Manager marks; others are refused not_authorized before any other check', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      const today = await istDay(0);
      // Refused even with bad input: authorization is checked first.
      for (const actor of [SALES_B, ACC, PURCHASE, VISA]) {
        await refused(actor, MARK, [DEAL, 0, today, null, rid()], 'not_authorized', '42501');
        await refused(actor, MARK, [DEAL, 0, '2019-01-01', 'http://x', null], 'not_authorized', '42501');
      }
      // An unknown Deal is refused the same way.
      await refused(OWNER, MARK, [crypto.randomUUID(), 0, today, null, rid()], 'not_authorized', '42501');

      const marked = await one<Result>(OWNER, MARK, [DEAL, 0, today, LINK, rid()]);
      expect(marked).toEqual({ outcome: 'created', dealId: DEAL, status: 'received', rowVersion: 1 });
      const undone = await one<Result>(MANAGER, UNDO, [DEAL, 1, rid()]);
      expect(undone).toEqual({ outcome: 'updated', dealId: DEAL, status: 'not_received', rowVersion: 2 });
      const again = await one<Result>(MANAGER, MARK, [DEAL, 2, today, null, rid()]);
      expect(again).toMatchObject({ outcome: 'updated', status: 'received', rowVersion: 3 });
      for (const actor of [SALES_B, ACC, PURCHASE, VISA]) await refused(actor, UNDO, [DEAL, 3, rid()], 'not_authorized', '42501');
    });
  });

  it('a Flight-only person is refused mark and undo not_authorized, before any other check, and reads null', async () => {
    await asOwner(db, async () => {
      await h.addFlightPeople();
      await h.book([HOTEL_ITEM]);
      const today = await istDay(0);
      await refused(FLIGHT, MARK, [DEAL, 0, today, null, rid()], 'not_authorized', '42501');
      await refused(FLIGHT, MARK, [DEAL, 0, '2019-01-01', 'http://x', null], 'not_authorized', '42501');
      await one(OWNER, MARK, [DEAL, 0, today, LINK, rid()]);
      await refused(FLIGHT, UNDO, [DEAL, 1, rid()], 'not_authorized', '42501');
      expect(await one(FLIGHT, GET, [DEAL])).toBeNull();
      // Nothing changed: still received, row version 1, one mark audit row.
      expect(await one<Review>(OWNER, GET, [DEAL])).toMatchObject({ status: 'received', rowVersion: 1 });
    });
  });

  it('the read: owner and Manager may mark, Accounts reads only, everyone else gets null', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      const empty = await one<Review>(OWNER, GET, [DEAL]);
      expect(empty).toEqual({ dealId: DEAL, status: 'not_received', receivedOn: null, reviewUrl: null, markedByName: null, markedAt: null, canMark: true, rowVersion: 0 });
      expect(await one<Review>(MANAGER, GET, [DEAL])).toMatchObject({ canMark: true });
      expect(await one<Review>(ACC, GET, [DEAL])).toMatchObject({ canMark: false, status: 'not_received' });
      for (const actor of [SALES_B, PURCHASE, VISA]) expect(await one(actor, GET, [DEAL]), actor.userId!).toBeNull();
      expect(await one(OWNER, GET, [null])).toBeNull();

      await one(OWNER, MARK, [DEAL, 0, await istDay(-1), LINK, rid()]);
      const read = await one<Review>(ACC, GET, [DEAL]);
      expect(read).toMatchObject({ status: 'received', receivedOn: await istDay(-1), reviewUrl: LINK, canMark: false, rowVersion: 1 });
      expect(read.markedByName).toEqual(expect.any(String));
      expect(read.markedAt).toEqual(expect.any(String));
    });
  });

  it('no confirmed booking: the read is null and the mark is refused wrong_state', async () => {
    await asOwner(db, async () => {
      expect(await one(SALES_B, GET, [DEAL2])).toBeNull();
      await refusedHint(SALES_B, MARK, [DEAL2, 0, await istDay(0), null, rid()], 'wrong_state', /^booking_not_confirmed$/, '55000');
      expect(await row(DEAL2)).toBeUndefined();
    });
  });
});

describe('input checks', () => {
  it('request id, date and link are checked with the field as the hint', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      const today = await istDay(0);
      await refusedHint(OWNER, MARK, [DEAL, 0, today, null, null], 'invalid_input', /^requestId$/, '22023');
      for (const date of [await istDay(1), '2019-12-31', null]) {
        await refusedHint(OWNER, MARK, [DEAL, 0, date, null, rid()], 'invalid_input', /^receivedOn$/, '22023');
      }
      const long = `https://example.com/${'a'.repeat(481)}`;
      expect(long).toHaveLength(501);
      for (const url of ['http://example.com/review', 'https://example.com/a review', 'javascript:alert(1)', 'https://a.b', long]) {
        await refusedHint(OWNER, MARK, [DEAL, 0, today, url, rid()], 'invalid_input', /^reviewUrl$/, '22023');
      }
      expect(await row(DEAL)).toBeUndefined();
      // 2020-01-01, today, 500 characters and a link with spaces around it are accepted (trimmed).
      const r = await one<Result>(OWNER, MARK, [DEAL, 0, '2020-01-01', `  ${long.slice(0, 500)}  `, rid()]);
      expect(r.status).toBe('received');
      expect((await row(DEAL))?.review_url).toBe(long.slice(0, 500));
    });
  });

  it('an empty link is stored as no link', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      await one(OWNER, MARK, [DEAL, 0, await istDay(0), '   ', rid()]);
      expect((await row(DEAL))?.review_url).toBeNull();
      expect((await one<Review>(OWNER, GET, [DEAL])).reviewUrl).toBeNull();
    });
  });
});

describe('replay, versions and states', () => {
  it('the same request id replays as existing with no second audit row; a wrong version is version_changed; a second mark is already_received', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      const today = await istDay(0);
      const req = rid();
      expect(await one<Result>(OWNER, MARK, [DEAL, 0, today, LINK, req])).toMatchObject({ outcome: 'created', rowVersion: 1 });
      expect(await one<Result>(OWNER, MARK, [DEAL, 0, today, LINK, req])).toMatchObject({ outcome: 'existing', status: 'received', rowVersion: 1 });
      expect(await h.audits('deals.google_review_marked')).toHaveLength(1);

      await refused(OWNER, MARK, [DEAL, 7, today, null, rid()], 'version_changed', 'PT409');
      await refusedHint(OWNER, MARK, [DEAL, 1, today, null, rid()], 'wrong_state', /^already_received$/, '55000');
    });
  });

  it('a first mark that names another version is version_changed and leaves no row', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      await refused(OWNER, MARK, [DEAL, 3, await istDay(0), null, rid()], 'version_changed', 'PT409');
      expect(await row(DEAL)).toBeUndefined();
    });
  });

  it('undo clears date and link, keeps who marked it, and refuses on a row that is not received', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      await refused(OWNER, UNDO, [DEAL, 0, rid()], 'not_found', 'P0002');
      await refusedHint(OWNER, UNDO, [DEAL, 0, null], 'invalid_input', /^requestId$/, '22023');
      await one(OWNER, MARK, [DEAL, 0, await istDay(0), LINK, rid()]);
      const req = rid();
      expect(await one<Result>(MANAGER, UNDO, [DEAL, 1, req])).toEqual({ outcome: 'updated', dealId: DEAL, status: 'not_received', rowVersion: 2 });
      expect(await one<Result>(MANAGER, UNDO, [DEAL, 1, req])).toMatchObject({ outcome: 'existing', rowVersion: 2 });
      const after = await row(DEAL);
      expect(after).toMatchObject({ status: 'not_received', received_on: null, review_url: null, marked_by: OWNER.userId, undone_by: MANAGER.userId, row_version: 2 });
      await refused(OWNER, UNDO, [DEAL, 1, rid()], 'version_changed', 'PT409');
      await refusedHint(OWNER, UNDO, [DEAL, 2, rid()], 'wrong_state', /^not_received$/, '55000');
      expect(await one<Review>(OWNER, GET, [DEAL])).toMatchObject({ status: 'not_received', receivedOn: null, reviewUrl: null, markedByName: null, rowVersion: 2 });
    });
  });
});

describe('audit rows', () => {
  it('one row per mark and undo, with the named keys and never the link', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      const today = await istDay(0);
      await one(OWNER, MARK, [DEAL, 0, today, LINK, rid()]);
      await one(OWNER, UNDO, [DEAL, 1, rid()]);
      await one(OWNER, MARK, [DEAL, 2, today, null, rid()]);
      const marks = await h.audits('deals.google_review_marked');
      const undos = await h.audits('deals.google_review_undone');
      expect(marks).toHaveLength(2);
      expect(undos).toHaveLength(1);
      for (const a of marks) {
        expect(a).toMatchObject({ target_type: 'deal', target_id: DEAL });
        expect(Object.keys(a.details).sort()).toEqual(['dealId', 'hasLink', 'receivedOn']);
      }
      expect(marks.map((a) => a.details.hasLink)).toEqual([true, false]);
      expect(Object.keys(undos[0]!.details)).toEqual(['dealId']);
      expect(JSON.stringify([...marks, ...undos])).not.toContain('example.com');
    });
  });
});

describe('table safety', () => {
  it('rows are never deleted and their keys never change', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      await one(OWNER, MARK, [DEAL, 0, await istDay(0), null, rid()]);
      await expectDbError(db, () => owner('delete from public.deal_google_reviews where deal_id = $1', [DEAL]), { code: '55000' });
      await expectDbError(db, () => owner('update public.deal_google_reviews set deal_id = $2 where deal_id = $1', [DEAL, DEAL2]), { code: '55000' });
      await expectDbError(db, () => owner(`update public.deal_google_reviews set created_at = now() - interval '1 day' where deal_id = $1`, [DEAL]), { code: '55000' });
      await expectDbError(db, () => owner('update public.deal_google_reviews set legal_entity_id = gen_random_uuid() where deal_id = $1', [DEAL]), { code: '55000' });
      expect(await row(DEAL)).toMatchObject({ status: 'received' });
    });
  });

  it('a signed-in user cannot read or write the table directly', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      await one(OWNER, MARK, [DEAL, 0, await istDay(0), LINK, rid()]);
      for (const sql of ['select * from public.deal_google_reviews', `update public.deal_google_reviews set review_url = null`, 'delete from public.deal_google_reviews']) {
        const r = await h.attempt(OWNER, sql);
        expect(r.ok, sql).toBe(false);
        if (!r.ok) expect(r.code, sql).toBe('42501');
      }
      const [rls] = await owner<{ on: boolean; permissive: number }>(
        `select c.relrowsecurity as on, (select count(*)::int from pg_policies p where p.schemaname = 'public' and p.tablename = 'deal_google_reviews' and p.permissive = 'PERMISSIVE') as permissive
         from pg_class c where c.oid = 'public.deal_google_reviews'::regclass`);
      expect(rls).toEqual({ on: true, permissive: 0 });
    });
  });

  it('nothing is written to deals or the outbox', async () => {
    await asOwner(db, async () => {
      await h.book([HOTEL_ITEM]);
      const [before] = await owner<{ deal: string; outbox: number }>(
        `select (select row_to_json(d)::text from public.deals d where d.id = $1) as deal, (select count(*)::int from public.outbox_events) as outbox`, [DEAL]);
      await one(OWNER, MARK, [DEAL, 0, await istDay(0), LINK, rid()]);
      await one(OWNER, UNDO, [DEAL, 1, rid()]);
      const [after] = await owner<{ deal: string; outbox: number }>(
        `select (select row_to_json(d)::text from public.deals d where d.id = $1) as deal, (select count(*)::int from public.outbox_events) as outbox`, [DEAL]);
      expect(after).toEqual(before);
    });
  });
});
