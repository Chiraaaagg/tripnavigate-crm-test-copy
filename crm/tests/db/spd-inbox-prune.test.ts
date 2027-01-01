import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Actor,
  FIXTURE_USERS as U,
  SYNTHETIC_INTAKE_CONFIG as CONFIG,
  type TestDb,
  asOwner,
  createTestDb,
  expectDbError,
  resetActor,
  setActor,
} from '../helpers/db';

/**
 * Nightly clean-up of old Bitrix inbox rows (20270101000300).
 *
 * Off after the migration. On, it deletes only superseded processed and ignored rows; the rows something still
 * needs stay: the row a Deal or Lead points at, the newest row of a Bitrix record, the newest one per reason a
 * record was turned down, rows refused by an intake list, and every row that waits or needs a person.
 * Synthetic rows only (Bitrix ids 41000+); every case is rolled back.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const SVC: Actor = { userId: null, role: 'service_role' };
const ADMIN: Actor = { userId: U.adminJodhpur };
const MEMBER = 'SYNTHETIC_MEMBER_0001';
const REASON = 'Owner approval APPROVE, synthetic test run';

type SourceObject = 'deal' | 'lead';
type Counts = { total: number; old: number; wouldDelete: number };
type Preview = {
  days: number; currentSetting: number | null; total: number; wouldDelete: number;
  byStatus: Record<string, Counts>; keptBecause: Record<string, number>;
};
type Inbox = { status: string; code?: string; days?: number; processed?: number; ignored?: number; more?: boolean };
type Nightly = { status: string; workerRuns?: number; inbox?: Inbox };

const owner = async <T>(sql: string, params: unknown[] = []) => (await db.query<{ r: T }>(sql, params))[0]!.r;
async function one<T>(actor: Actor, sql: string, params: unknown[] = []): Promise<T> {
  await setActor(db, actor);
  const rows = await db.query<{ r: T }>(sql, params);
  await resetActor(db);
  return rows[0]!.r;
}

type Switched = { inboxRetentionDays: number | null; wouldDelete: number | null; note: string };
const setPrune = (days: number | null, expected: number | null, reason: string | null = REASON) =>
  owner<Switched>('select authz.set_inbox_prune($1::integer, $2::integer, $3) as r', [days, expected, reason]);
/** Switches it with the number of the preview of this moment, as an approved switch-on does. */
const switchTo = async (days: number | null) => setPrune(days, days === null ? null : (await preview(days)).wouldDelete);
const preview = (days = 30) => owner<Preview>('select authz.inbox_prune_preview($1::integer) as r', [days]);
const nightly = () => owner<Nightly>('select authz.prune_machine_logs() as r');
const audits = (action: string) =>
  db.query<{ reason: string | null; target_id: string; details: Record<string, unknown> }>(
    'select reason, target_id, details from public.audit_events where action = $1 order by occurred_at, id', [action]);
const countOf = (table: 'audit_events' | 'integration_inbox' | 'deals' | 'crm_leads') => owner<number>(`select count(*)::int as r from public.${table}`);

/** One inbox row, received (and, when finished, processed and last changed) `days` ago. */
async function row(
  sourceId: number, days: number, status: string,
  o: { reason?: string; object?: SourceObject; changedDays?: number; portal?: string } = {},
): Promise<string> {
  const object = o.object ?? 'deal';
  const done = ['processed', 'ignored', 'needs_review'].includes(status);
  return owner<string>(
    `insert into public.integration_inbox (portal_member_id, source_object, event_type, source_deal_id, source_ts, dedupe_key, status, reason_code,
       received_at, updated_at, processed_at, next_attempt_at, lock_token, locked_until)
     values ($1, $2, $3, $4, 1700000000, encode(sha256(convert_to($5, 'UTF8')), 'hex'), $6, $7,
       now() - make_interval(days => $8::integer), now() - make_interval(days => $9::integer),
       case when $10::boolean then now() - make_interval(days => $9::integer) end,
       case when $10::boolean then null else now() end,
       case when $6 = 'processing' then gen_random_uuid() end, case when $6 = 'processing' then now() + interval '1 minute' end)
     returning id as r`,
    [o.portal ?? MEMBER, object, object === 'deal' ? 'ONCRMDEALUPDATE' : 'ONCRMLEADUPDATE', sourceId, `spd-inbox-${randomUUID()}`, status, o.reason ?? null,
      days, o.changedDays ?? days, done],
  );
}
/** The sync has run lately (otherwise nothing is ever deleted). */
const syncRuns = () => row(41999, 0, 'processed');
const left = async (ids: string[]) =>
  (await db.query<{ id: string }>('select id from public.integration_inbox where id = any($1::uuid[])', [ids])).map((r) => r.id).sort();
const keepReasons = async (ids: Record<string, string>) => {
  const rows = await db.query<{ inbox_id: string; keep_reason: string | null }>(
    'select inbox_id, keep_reason from authz.inbox_prune_rows(30) where inbox_id = any($1::uuid[])', [Object.values(ids)]);
  const byId = new Map(rows.map((r) => [r.inbox_id, r.keep_reason]));
  return Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, byId.has(id) ? byId.get(id) : 'not looked at']));
};

describe('after the migration', () => {
  it('the clean-up is Off: the nightly run deletes no inbox row and answers as before', async () => {
    await asOwner(db, async () => {
      expect(await owner('select inbox_retention_days as r from public.integration_sync_schedule')).toBeNull();
      await syncRuns();
      const ids = [await row(41001, 90, 'processed'), await row(41001, 80, 'processed')];
      const before = await countOf('integration_inbox');
      const r = await nightly();
      expect(r.status).toBe('ok');
      expect(r).not.toHaveProperty('inbox');
      expect(await owner('select authz.prune_integration_inbox() as r')).toEqual({ status: 'off' });
      expect(await countOf('integration_inbox')).toBe(before);
      expect(await left(ids)).toEqual([...ids].sort());
      expect(await audits('integration.inbox_pruned')).toEqual([]);
    });
  });

  it('no API role may call the functions, and staff cannot read the setting', async () => {
    const functions = ['inbox_prune_rows(integer)', 'inbox_prune_preview(integer)', 'prune_integration_inbox(integer, integer, integer)',
      'set_inbox_prune(integer, integer, text)', 'prune_machine_logs(integer, integer)'];
    for (const role of ['anon', 'authenticated', 'service_role']) {
      for (const f of functions) {
        expect(await owner('select has_function_privilege($1, $2, $3) as r', [role, `authz.${f}`, 'execute']), `${role} ${f}`).toBe(false);
      }
    }
    for (const role of ['anon', 'authenticated']) {
      expect(await owner(`select has_column_privilege($1, 'public.integration_sync_schedule', 'inbox_retention_days', 'select') as r`, [role])).toBe(false);
    }
  });
});

describe('which rows may go', () => {
  it('only a superseded row goes; each other old row stays for its reason', async () => {
    await asOwner(db, async () => {
      await syncRuns();
      const ids = {
        // Record 41101: two finished rows and a later one.
        oldProcessed: await row(41101, 70, 'processed'),
        oldStale: await row(41101, 60, 'ignored', { reason: 'stale_ignored' }),
        newestProcessed: await row(41101, 50, 'processed'),
        // Record 41102: turned down twice for one reason, once for another, then stored.
        downOld: await row(41102, 70, 'ignored', { reason: 'not_eligible_stage' }),
        downNewest: await row(41102, 60, 'ignored', { reason: 'not_eligible_stage' }),
        downOther: await row(41102, 55, 'ignored', { reason: 'before_cutoff' }),
        // Record 41103: refused by an intake list.
        listOld: await row(41103, 70, 'ignored', { reason: 'not_in_manifest' }),
        listNewest: await row(41103, 60, 'ignored', { reason: 'not_in_manifest' }),
        // Record 41104: received long ago, handed back to the sync and finished lately.
        requeued: await row(41104, 70, 'processed', { changedDays: 5 }),
        // Record 41105: inside the 30 days.
        recent: await row(41105, 29, 'processed'),
        // A Lead and a Deal with the same Bitrix id are two records.
        sameIdLead: await row(41101, 90, 'processed', { object: 'lead' }),
        // And the same Bitrix id on another portal is another record.
        sameIdOtherPortal: await row(41101, 90, 'processed', { portal: 'SYNTHETIC_MEMBER_0002' }),
        // Record 41106: two rows received at the same moment; neither is later than the other.
        tieA: await row(41106, 70, 'processed'),
        tieB: await row(41106, 70, 'processed'),
      };
      await row(41102, 10, 'processed');
      await row(41104, 1, 'processed');
      await row(41105, 1, 'processed');
      expect(await keepReasons(ids)).toEqual({
        oldProcessed: null, oldStale: null, newestProcessed: 'newest_of_record',
        downOld: null, downNewest: 'newest_of_reason', downOther: 'newest_of_reason',
        listOld: 'refused_by_list', listNewest: 'refused_by_list',
        requeued: 'changed_since', recent: 'not looked at', sameIdLead: 'newest_of_record',
        sameIdOtherPortal: 'newest_of_record', tieA: 'newest_of_record', tieB: 'newest_of_record',
      });
    });
  });

  it('a row that waits or needs a person is never looked at, however old and superseded', async () => {
    await asOwner(db, async () => {
      await syncRuns();
      const ids: string[] = [];
      let record = 41200;
      for (const status of ['pending', 'processing', 'needs_review', 'failed', 'dead_letter']) {
        record += 1;
        ids.push(await row(record, 300, status, status === 'needs_review' ? { reason: 'unmapped_owner' } : {}));
        await row(record, 1, 'processed');
      }
      expect(await db.query('select 1 from authz.inbox_prune_rows(30) where inbox_id = any($1::uuid[])', [ids])).toEqual([]);
      await switchTo(30);
      expect((await nightly()).inbox).toMatchObject({ status: 'ok' });
      expect(await left(ids)).toEqual([...ids].sort());
    });
  });

  it('the kept time is the one that was set: at 60 days a 45-day-old row stays', async () => {
    await asOwner(db, async () => {
      await syncRuns();
      const [old, middle] = [await row(41107, 70, 'processed'), await row(41107, 45, 'processed')];
      await row(41107, 10, 'processed');
      expect(await keepReasons({ old, middle })).toEqual({ old: null, middle: null }); // at 30 days both may go
      await switchTo(60);
      expect((await nightly()).inbox).toMatchObject({ status: 'ok', days: 60 });
      expect(await left([old, middle])).toEqual([middle]);
    });
  });

  it('a quiet spell: with no row processed inside the 30 days, nothing goes', async () => {
    await asOwner(db, async () => {
      const ids = { a: await row(41301, 90, 'processed'), b: await row(41301, 80, 'processed') };
      await db.query(`update public.integration_inbox set processed_at = processed_at - interval '400 days' where processed_at is not null`);
      const last = await owner('select max(processed_at)::text as r from public.integration_inbox');
      expect(await keepReasons(ids)).toEqual({ a: 'sync_quiet', b: 'sync_quiet' });
      expect(await preview()).toMatchObject({ wouldDelete: 0 });
      await switchTo(30);
      expect((await nightly()).inbox).toEqual({ status: 'ok', days: 30, processed: 0, ignored: 0, more: false });
      expect(await owner('select max(processed_at)::text as r from public.integration_inbox')).toBe(last);
    });
  });
});

describe('preview and clean-up', () => {
  it('the preview changes nothing and gives exactly the rows the nightly run then deletes', async () => {
    await asOwner(db, async () => {
      await syncRuns();
      const gone = [await row(41401, 70, 'processed'), await row(41401, 60, 'ignored', { reason: 'stale_ignored' }),
        await row(41402, 70, 'ignored', { reason: 'not_eligible_stage' })];
      const stays = [await row(41401, 50, 'processed'), await row(41402, 60, 'ignored', { reason: 'not_eligible_stage' }),
        await row(41402, 65, 'needs_review', { reason: 'unmapped_owner' })];
      const total = await countOf('integration_inbox');
      const p = await preview();
      expect(p).toMatchObject({ days: 30, currentSetting: null, total });
      expect(Object.keys(p.byStatus).sort()).toEqual(['dead_letter', 'failed', 'ignored', 'needs_review', 'pending', 'processed', 'processing']);
      expect(p.byStatus.processed!.wouldDelete).toBeGreaterThanOrEqual(1);
      expect(p.byStatus.ignored!.wouldDelete).toBeGreaterThanOrEqual(2);
      expect(p.byStatus.needs_review).toMatchObject({ wouldDelete: 0 });
      expect(p.byStatus.needs_review!.old).toBeGreaterThanOrEqual(1);
      // Every old processed or ignored row is either deleted or kept for a named reason.
      const kept = Object.values(p.keptBecause).reduce((a, n) => a + n, 0);
      expect(p.byStatus.processed!.old + p.byStatus.ignored!.old).toBe(p.wouldDelete + kept);
      expect(await countOf('integration_inbox')).toBe(total);

      expect(await switchTo(30)).toEqual({ inboxRetentionDays: 30, wouldDelete: p.wouldDelete, note: expect.stringMatching(/^On\. .*any that pass the kept time before it runs\. Later nights delete more rows/) });
      expect(await countOf('integration_inbox')).toBe(total); // the switch itself deletes nothing
      const answer = { days: 30, processed: p.byStatus.processed!.wouldDelete, ignored: p.byStatus.ignored!.wouldDelete, more: false };
      expect((await nightly()).inbox).toEqual({ status: 'ok', ...answer });
      expect(await countOf('integration_inbox')).toBe(total - p.wouldDelete);
      expect(await left(gone)).toEqual([]);
      expect(await left(stays)).toEqual([...stays].sort());
      expect(await audits('integration.inbox_pruned')).toEqual([{ reason: null, target_id: CONFIG, details: answer }]);

      // The next night finds nothing, and still records that it ran well.
      expect(await preview()).toMatchObject({ currentSetting: 30, wouldDelete: 0 });
      expect((await nightly()).inbox).toMatchObject({ processed: 0, ignored: 0 });
      const nights = await audits('integration.inbox_pruned');
      expect(nights).toHaveLength(2);
      expect(nights.map((a) => a.details)).toContainEqual({ days: 30, processed: 0, ignored: 0, more: false });
    });
  });

  it('works in bounded rounds, oldest rows first', async () => {
    await asOwner(db, async () => {
      await syncRuns();
      await db.query(
        `insert into public.integration_inbox (portal_member_id, event_type, source_deal_id, source_ts, dedupe_key, status, received_at, updated_at,
           processed_at, next_attempt_at)
         select $1, 'ONCRMDEALUPDATE', 41501, g, encode(sha256(convert_to('spd-inbox-round-' || g, 'UTF8')), 'hex'), 'processed', t, t, t, null
         from generate_series(1, 251) g, lateral (select now() - interval '900 days' + make_interval(mins => g) as t) x`, [MEMBER]);
      await switchTo(30);
      const prune = (batch: number, rounds: number, seconds = 30) =>
        owner<Inbox>('select authz.prune_integration_inbox($1, $2, $3) as r', [batch, rounds, seconds]);
      expect(await prune(100, 1)).toMatchObject({ processed: 100, more: true });
      expect(await owner('select min(source_ts)::int as r from public.integration_inbox where source_deal_id = 41501')).toBe(101);
      // The time budget is used up after the first round: no second one, although ten are allowed.
      expect(await prune(100, 10, 0)).toMatchObject({ processed: 100, more: true });
      expect(await prune(100, 10)).toMatchObject({ more: false });
      // The newest row of the record stays.
      expect(await db.query('select source_ts::int as ts from public.integration_inbox where source_deal_id = 41501')).toEqual([{ ts: 251 }]);
    });
  });

  // 57014 is what a statement timeout raises; "others" alone would not catch it. The timer itself is proved in
  // tests/db/spd-inbox-prune-real.test.ts.
  it.each([['a refused delete', '23503'], ['a statement timeout', '57014']])('%s in this step keeps the other clean-ups and is recorded', async (_name, code) => {
    await asOwner(db, async () => {
      await syncRuns();
      const old = await row(41601, 70, 'processed');
      await row(41601, 1, 'processed');
      await db.exec(`create function public.spd_synthetic_refusal() returns trigger language plpgsql as $$
        begin raise exception 'synthetic' using errcode = '${code}'; end; $$;
        create trigger spd_synthetic_refusal before delete on public.integration_inbox for each row execute function public.spd_synthetic_refusal();`);
      await db.query(`insert into public.integration_worker_runs (kind, started_at, finished_at, outcome)
        values ('worker', now() - interval '40 days', now() - interval '40 days', 'ok')`);
      await switchTo(30);
      const r = await nightly();
      expect(r).toMatchObject({ status: 'ok', inbox: { status: 'failed', code } });
      expect(r.workerRuns).toBeGreaterThanOrEqual(1);
      expect(await owner(`select count(*)::int as r from public.integration_worker_runs where finished_at < now() - interval '39 days'`)).toBe(0);
      expect(await left([old])).toEqual([old]);
      expect(await audits('integration.inbox_pruned')).toEqual([]);
      expect(await audits('integration.inbox_prune_failed')).toEqual([{ reason: null, target_id: CONFIG, details: { code } }]);
    });
  });

  it('without an intake configuration to record against, it deletes nothing and the switch refuses', async () => {
    await asOwner(db, async () => {
      await syncRuns();
      const old = await row(41602, 70, 'processed');
      await row(41602, 1, 'processed');
      await switchTo(30);
      await db.exec(`set local session_replication_role = replica;
        delete from public.integration_intake_config;
        set local session_replication_role = origin;`);
      const r = await nightly();
      expect(r).toMatchObject({ status: 'ok', inbox: { status: 'no_config' } });
      expect(await left([old])).toEqual([old]);
      await expectDbError(db, () => setPrune(null, null), { code: '55000' });
    });
  });
});

describe('the switch', () => {
  it('needs a reason and 30 to 365 days; On and Off are both recorded', async () => {
    await asOwner(db, async () => {
      for (const days of [0, 29, 366]) {
        await expectDbError(db, () => setPrune(days, 0), { code: '22023' });
        await expectDbError(db, () => preview(days), { code: '22023' });
      }
      const { wouldDelete } = await preview();
      for (const reason of [null, 'too short']) await expectDbError(db, () => setPrune(30, wouldDelete, reason), { code: '22023' });
      expect(await audits('integration.inbox_prune_changed')).toEqual([]);

      const on = await switchTo(30);
      expect(on.inboxRetentionDays).toBe(30);
      expect(await switchTo(null)).toEqual({ inboxRetentionDays: null, wouldDelete: null, note: expect.stringMatching(/^Off\./) });
      const rows = await audits('integration.inbox_prune_changed');
      expect(rows).toHaveLength(2);
      expect(rows.map((a) => a.details)).toEqual(expect.arrayContaining([
        { fromDays: null, toDays: 30, wouldDelete: on.wouldDelete },
        { fromDays: 30, toDays: null, wouldDelete: null },
      ]));
      expect(rows.every((a) => a.reason === REASON && a.target_id === CONFIG)).toBe(true);
      expect(await nightly()).not.toHaveProperty('inbox');
    });
  });

  it('refuses when the count is no longer the approved one, or none is given', async () => {
    await asOwner(db, async () => {
      await syncRuns();
      await row(41603, 70, 'processed');
      await row(41603, 1, 'processed');
      const approved = (await preview()).wouldDelete;
      await expectDbError(db, () => setPrune(30, null), { code: '22023' });
      await row(41604, 70, 'processed');
      await row(41604, 1, 'processed');
      await expectDbError(db, () => setPrune(30, approved), { code: '55000', message: new RegExp(`now ${approved + 1}, not the approved ${approved}`) });
      expect(await owner('select inbox_retention_days as r from public.integration_sync_schedule')).toBeNull();
      expect(await audits('integration.inbox_prune_changed')).toEqual([]);
      expect(await setPrune(30, approved + 1)).toMatchObject({ inboxRetentionDays: 30, wouldDelete: approved + 1 });
    });
  });
});

// ===========================================================================
// What the old rows are still needed for
// ===========================================================================

type Result = { outcome: string; reasonCode: string | null };
type Recorded = { inboxId: string; duplicate: boolean };

const scopeMode = () =>
  db.query(`update public.integration_intake_config set deal_intake_mode = 'scope', lead_intake_mode = 'scope' where id = $1`, [CONFIG]);
const record = (object: SourceObject, id: number, ts: number) =>
  one<Recorded>(SVC, 'select public.integration_record_bitrix_event($1, $2, $3, $4) as r', [
    MEMBER, object === 'deal' ? 'ONCRMDEALUPDATE' : 'ONCRMLEADUPDATE', id, ts]);
/** The worker's part: claim the row, then apply the record as Bitrix has it now. */
async function applyRow(object: SourceObject, inboxId: string, source: Record<string, unknown>): Promise<Result> {
  await setActor(db, SVC);
  const claimed = await db.query<{ r: { inboxId: string; lockToken: string } }>('select r from public.integration_claim_inbox(100, 60) as r');
  await resetActor(db);
  const item = claimed.map((c) => c.r).find((c) => c.inboxId === inboxId);
  if (!item) throw new Error('row was not claimed');
  return one<Result>(SVC, `select public.integration_apply_bitrix_${object}($1, $2, $3::jsonb) as r`, [item.inboxId, item.lockToken, JSON.stringify(source)]);
}
const age = (id: string, days: number) =>
  db.query(`update public.integration_inbox set received_at = now() - make_interval(days => $2::integer),
    updated_at = now() - make_interval(days => $2::integer), processed_at = now() - make_interval(days => $2::integer) where id = $1`, [id, days]);
const source = (object: SourceObject, id: number, hour: number, o: Record<string, unknown> = {}) => ({
  id: String(id), title: `Synthetic inbox ${object} ${id} v${hour}`, assignedById: '101',
  dateCreate: '2026-10-02T09:00:00+05:30', dateModify: `2026-10-03T${hour}:00:00+05:30`,
  ...(object === 'deal' ? { stageId: 'C7:NEW', categoryId: '7', leadId: '' } : { statusId: 'NEW', sourceId: 'WEBFORM' }),
  ...o,
});
/** The stored record without the time it was last checked. */
const stored = (object: SourceObject, id: number) =>
  db.query<{ r: Record<string, unknown> }>(
    object === 'deal'
      ? `select to_jsonb(d) - 'last_verified_at' as r from public.deals d where d.source_portal = $1 and d.source_deal_id = $2`
      : `select to_jsonb(l) - 'last_verified_at' as r from public.crm_leads l where l.source_portal = $1 and l.source_lead_id = $2`, [MEMBER, id]);

describe('an old Bitrix event that comes again after its row is gone', () => {
  it.each([['deal', 41701], ['lead', 41702]] as const)('a stored %s: read once more from Bitrix, and nothing changes', async (object, id) => {
    await asOwner(db, async () => {
      await scopeMode();
      await syncRuns();
      const [t1, t2] = [1_831_000_001, 1_831_000_002];
      const first = await record(object, id, t1);
      expect(await applyRow(object, first.inboxId, source(object, id, 10))).toMatchObject({ outcome: 'created' });
      const second = await record(object, id, t2);
      const live = source(object, id, 11);
      expect(await applyRow(object, second.inboxId, live)).toMatchObject({ outcome: 'updated' });
      await age(first.inboxId, 60);
      await age(second.inboxId, 50);

      // The row the record points at cannot be deleted at all: this is why a plain delete by age is unsafe.
      await expectDbError(db, () => db.query('delete from public.integration_inbox where id = $1', [second.inboxId]), { code: '23503' });
      expect(await keepReasons({ first: first.inboxId, second: second.inboxId })).toEqual({ first: null, second: `used_by_${object}` });
      await switchTo(30);
      await nightly();
      expect(await left([first.inboxId, second.inboxId])).toEqual([second.inboxId]);

      const before = { record: await stored(object, id), audit: await countOf('audit_events') };
      expect(before.record).toHaveLength(1);
      // The event whose row stayed is still a duplicate.
      expect(await record(object, id, t2)).toEqual({ inboxId: second.inboxId, duplicate: true });
      // The event whose row is gone queues one new row, and its own repeats are duplicates again.
      const again = await record(object, id, t1);
      expect(again.duplicate).toBe(false);
      expect(await record(object, id, t1)).toEqual({ inboxId: again.inboxId, duplicate: true });
      expect(await applyRow(object, again.inboxId, live)).toMatchObject({ outcome: 'stale_ignored' });
      // Even an old version of the record is refused.
      const older = await record(object, id, t1 - 1);
      expect(await applyRow(object, older.inboxId, source(object, id, 10))).toMatchObject({ outcome: 'stale_ignored' });
      expect({ record: await stored(object, id), audit: await countOf('audit_events') }).toEqual(before);
    });
  });

  it.each([['deal', 41704], ['lead', 41705]] as const)('a stored %s keeps the older row it points at, though a later one exists', async (object, id) => {
    await asOwner(db, async () => {
      await scopeMode();
      await syncRuns();
      const live = source(object, id, 10);
      const first = await record(object, id, 1_831_000_021);
      expect(await applyRow(object, first.inboxId, live)).toMatchObject({ outcome: 'created' });
      const second = await record(object, id, 1_831_000_022);
      expect(await applyRow(object, second.inboxId, live)).toMatchObject({ outcome: 'stale_ignored' });
      const third = await record(object, id, 1_831_000_023);
      expect(await applyRow(object, third.inboxId, live)).toMatchObject({ outcome: 'stale_ignored' });
      for (const [r, days] of [[first, 60], [second, 50], [third, 40]] as const) await age(r.inboxId, days);
      expect(await keepReasons({ first: first.inboxId, second: second.inboxId, third: third.inboxId }))
        .toEqual({ first: `used_by_${object}`, second: null, third: 'newest_of_record' });
      await switchTo(30);
      expect((await nightly()).inbox).toMatchObject({ status: 'ok' });
      expect(await left([first.inboxId, second.inboxId, third.inboxId])).toEqual([first.inboxId, third.inboxId].sort());
      expect(await stored(object, id)).toHaveLength(1);
    });
  });

  it('a stored Deal whose Bitrix owner is no longer linked goes to review once, and the Deal stays as it was', async () => {
    await asOwner(db, async () => {
      await scopeMode();
      await syncRuns();
      const first = await record('deal', 41706, 1_831_000_031);
      await applyRow('deal', first.inboxId, source('deal', 41706, 10));
      const second = await record('deal', 41706, 1_831_000_032);
      const live = source('deal', 41706, 11);
      await applyRow('deal', second.inboxId, live);
      await age(first.inboxId, 60);
      await age(second.inboxId, 50);
      await switchTo(30);
      await nightly();
      expect(await left([first.inboxId])).toEqual([]);
      await db.query('update public.bitrix_user_mappings set active = false where portal_member_id = $1 and bitrix_user_id = 101', [MEMBER]);
      const before = await stored('deal', 41706);
      const again = await record('deal', 41706, 1_831_000_031);
      expect(await applyRow('deal', again.inboxId, live)).toMatchObject({ outcome: 'needs_review', reasonCode: 'unmapped_owner' });
      expect(await stored('deal', 41706)).toEqual(before);
      expect((await audits('integration.deal_needs_review')).filter((a) => a.target_id === again.inboxId)).toHaveLength(1);
    });
  });

  it('a Deal that was turned down is judged by the rules of today, and stays out', async () => {
    await asOwner(db, async () => {
      await scopeMode();
      await syncRuns();
      const down = source('deal', 41703, 10, { stageId: 'C7:WON' });
      const ids: string[] = [];
      for (const ts of [1_831_000_011, 1_831_000_012]) {
        const r = await record('deal', 41703, ts);
        expect(await applyRow('deal', r.inboxId, down)).toMatchObject({ outcome: 'ignored', reasonCode: 'not_eligible_stage' });
        ids.push(r.inboxId);
      }
      await age(ids[0]!, 60);
      await age(ids[1]!, 50);
      await switchTo(30);
      await nightly();
      expect(await left(ids)).toEqual([ids[1]]);
      const before = { deals: await countOf('deals'), audit: await countOf('audit_events') };
      const again = await record('deal', 41703, 1_831_000_011);
      expect(again.duplicate).toBe(false);
      expect(await applyRow('deal', again.inboxId, down)).toMatchObject({ outcome: 'ignored', reasonCode: 'not_eligible_stage' });
      expect({ deals: await countOf('deals'), audit: await countOf('audit_events') }).toEqual(before);
    });
  });
});

describe('the checks that look for missed records, after a clean-up', () => {
  type Reconciled = { inboxId: string | null; duplicate: boolean; upToDate: boolean };
  const reconcile = (object: SourceObject, id: number, modified: number) =>
    one<Reconciled>(SVC, `select public.integration_enqueue_reconcile${object === 'lead' ? '_lead' : ''}($1, $2, $3) as r`, [MEMBER, id, modified]);
  const seconds = (s: Record<string, unknown>) => Math.floor(Date.parse(String(s.dateModify)) / 1000);

  it.each([['deal', 41711], ['lead', 41712]] as const)('a stored, current %s is up to date: nothing is queued', async (object, id) => {
    await asOwner(db, async () => {
      await scopeMode();
      await syncRuns();
      const live = source(object, id, 11);
      const first = await reconcile(object, id, seconds(source(object, id, 10)));
      await applyRow(object, first.inboxId!, source(object, id, 10));
      const second = await reconcile(object, id, seconds(live));
      expect(await applyRow(object, second.inboxId!, live)).toMatchObject({ outcome: 'updated' });
      await age(first.inboxId!, 60);
      await age(second.inboxId!, 50);
      await switchTo(30);
      await nightly();
      expect(await left([first.inboxId!, second.inboxId!])).toEqual([second.inboxId]);
      const total = await countOf('integration_inbox');
      for (const at of [seconds(live), seconds(source(object, id, 10))]) {
        expect(await reconcile(object, id, at)).toMatchObject({ inboxId: null, upToDate: true });
      }
      expect(await countOf('integration_inbox')).toBe(total);
    });
  });

  it.each([['deal', 41713, 'not_eligible_stage'], ['lead', 41714, 'owner_not_eligible']] as const)(
    'a turned-down %s is read once more at most, then the check is quiet again', async (object, id, reason) => {
      await asOwner(db, async () => {
        await scopeMode();
        await syncRuns();
        const down = source(object, id, 10, object === 'deal' ? { stageId: 'C7:WON' } : { assignedById: '555' });
        const first = await reconcile(object, id, seconds(down));
        expect(await applyRow(object, first.inboxId!, down)).toMatchObject({ outcome: 'ignored', reasonCode: reason });
        const second = await record(object, id, 1_831_000_041);
        expect(await applyRow(object, second.inboxId, down)).toMatchObject({ outcome: 'ignored', reasonCode: reason });
        await age(first.inboxId!, 60);
        await age(second.inboxId, 50);
        await switchTo(30);
        await nightly();
        expect(await left([first.inboxId!, second.inboxId])).toEqual([second.inboxId]);
        const again = await reconcile(object, id, seconds(down));
        expect(again).toMatchObject({ duplicate: false, upToDate: false });
        expect(await applyRow(object, again.inboxId!, down)).toMatchObject({ outcome: 'ignored', reasonCode: reason });
        // Its new row is now the newest of the record, so the next checks find it.
        expect(await reconcile(object, id, seconds(down))).toMatchObject({ inboxId: again.inboxId, duplicate: true });
      });
    });

  it('a full check still repairs the Lead link of a stored Deal', async () => {
    await asOwner(db, async () => {
      await scopeMode();
      await syncRuns();
      const live = source('deal', 41715, 10);
      const ids: string[] = [];
      for (const ts of [1_831_000_051, 1_831_000_052, 1_831_000_053]) {
        const r = await record('deal', 41715, ts);
        await applyRow('deal', r.inboxId, live);
        ids.push(r.inboxId);
      }
      await age(ids[0]!, 60);
      await age(ids[1]!, 50);
      await age(ids[2]!, 40);
      await switchTo(30);
      await nightly();
      expect(await left(ids)).toEqual([ids[0], ids[2]].sort());
      await one(SVC, 'select public.integration_queue_resync($1) as r', [MEMBER]);
      const job = await one<{ jobId: string; lockToken: string }>(SVC, 'select public.integration_resync_next($1, 60) as r', [MEMBER]);
      const page = await one(SVC, 'select public.integration_resync_page($1, $2, $3::jsonb, 1, true) as r',
        [job.jobId, job.lockToken, JSON.stringify([{ id: 41715, modified: seconds(live), leadId: '41799' }])]);
      expect(page).toMatchObject({ leadLinkRequeued: 1 });
      expect(await applyRow('deal', ids[2]!, { ...live, leadId: '41799' })).toMatchObject({ outcome: 'updated' });
      expect((await stored('deal', 41715))[0]!.r).toMatchObject({ source_lead_id: 41799 });
    });
  });
});

describe('what staff see and what a settings change hands back', () => {
  it('the sync settings preview counts the same records, and saving still hands a turned-down Deal back', async () => {
    await asOwner(db, async () => {
      await syncRuns();
      const older = await row(41801, 70, 'ignored', { reason: 'not_eligible_stage' });
      const newest = await row(41801, 60, 'ignored', { reason: 'not_eligible_stage' });
      const check = () => one<{ previewId: string; changed: boolean; recheck: number }>(ADMIN,
        'select public.integration_preview_sync_settings($1::bigint[], $2::text[], $3::timestamptz, $4) as r',
        [[7], ['C7:NEW', 'C7:PREPARATION', 'C7:WON'], '2026-09-01T00:00:00+05:30', false]);
      const before = await check();
      expect(before.changed).toBe(true);
      expect(before.recheck).toBeGreaterThanOrEqual(1);
      await switchTo(30);
      await nightly();
      expect(await left([older, newest])).toEqual([newest]);
      const after = await check();
      expect(after.recheck).toBe(before.recheck);
      await one(ADMIN, 'select public.integration_apply_sync_settings($1, $2) as r', [after.previewId, REASON]);
      expect(await db.query('select status, reason_code from public.integration_inbox where id = $1', [newest])).toEqual([{ status: 'pending', reason_code: null }]);
    });
  });

  it('the entry stages switch still hands a turned-down Deal back', async () => {
    await asOwner(db, async () => {
      await scopeMode();
      await syncRuns();
      const ids = [await row(41804, 70, 'ignored', { reason: 'not_eligible_stage' }), await row(41804, 60, 'ignored', { reason: 'not_eligible_stage' })];
      await switchTo(30);
      await nightly();
      expect(await left(ids)).toEqual([ids[1]]);
      const r = await one<{ changed: boolean; requeued: number }>(ADMIN, 'select public.integration_set_deal_entry_stages($1::text[], $2) as r', [['C7:WON'], REASON]);
      expect(r.changed).toBe(true);
      expect(r.requeued).toBeGreaterThanOrEqual(1);
      expect(await db.query('select status, origin from public.integration_inbox where id = $1', [ids[1]])).toEqual([{ status: 'pending', origin: 'manual_retry' }]);
    });
  });

  it('the "Leads without an owner" switch still hands a turned-down Lead back', async () => {
    await asOwner(db, async () => {
      await scopeMode();
      await syncRuns();
      const o = { reason: 'owner_not_eligible', object: 'lead' } as const;
      const ids = [await row(41805, 70, 'ignored', o), await row(41805, 60, 'ignored', o)];
      await switchTo(30);
      await nightly();
      expect(await left(ids)).toEqual([ids[1]]);
      const r = await one<{ changed: boolean; requeued: number }>(ADMIN, 'select public.integration_set_bitrix_read_switches($1, $2, $3) as r', [null, true, REASON]);
      expect(r.changed).toBe(true);
      expect(r.requeued).toBeGreaterThanOrEqual(1);
      expect(await db.query('select status, origin from public.integration_inbox where id = $1', [ids[1]])).toEqual([{ status: 'pending', origin: 'manual_retry' }]);
    });
  });

  it('the intake scope panel shows the same numbers', async () => {
    await asOwner(db, async () => {
      await scopeMode();
      await syncRuns();
      const older = await row(41802, 70, 'ignored', { reason: 'owner_not_eligible', object: 'lead' });
      await row(41802, 60, 'ignored', { reason: 'owner_not_eligible', object: 'lead' });
      await row(41803, 70, 'processed', { object: 'lead' });
      await row(41803, 60, 'needs_review', { reason: 'unmapped_owner', object: 'lead' });
      // The time of the last run comes from the worker log, which the same nightly run cleans by its own rule.
      const panel = () => one<Record<string, unknown>>(ADMIN, `select public.intake_scope_status() - 'lastSuccessfulSyncAt' as r`);
      const before = await panel();
      expect(before).toMatchObject({ scopeIntake: { leads: { ownerNotEligible: expect.any(Number) } } });
      await switchTo(30);
      expect((await nightly()).inbox).toMatchObject({ status: 'ok' });
      expect(await left([older])).toEqual([]);
      expect(await panel()).toEqual(before);
    });
  });
});
