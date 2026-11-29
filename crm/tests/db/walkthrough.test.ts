import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadWalkthrough, loadWalkthroughEnabled, readWalkthroughState } from '@/modules/walkthrough/server/load';
import { markTour } from '@/modules/walkthrough/server/mark';
import { TOURS } from '@/modules/walkthrough/tours';
import { type Actor, FIXTURE_EMAILS, FIXTURE_USERS as U, type TestDb, amrAt, asOwner, createTestDb, migrationFiles } from '../helpers/db';
import { ACCOUNTS as ACCOUNTS_ANY, ANON, MANAGER as MANAGER_ANY, OWNER as OWNER_ANY, PURCHASE as PURCHASE_ANY, REASON, SALES_B as SALES_B_ANY, SUPER as SUPER_ANY, SVC, b1Helpers } from './b1-support';
import { staffAs } from './b12-ts-support';

/**
 * Staff walkthrough, migration 20261211000300_staff_walkthrough (plan.md
 * section 5.2 and 5.4, redesign leftovers 2026-11-28).
 *
 *   - public.walkthrough_state(): the caller's own rows only; switch Off gives
 *     enabled false and no rows, whatever is stored.
 *   - public.walkthrough_mark(): one upsert of the caller's own row; the three
 *     state words only; version, 'later' and replay rules; switch Off stores
 *     nothing; refusals with fixed tokens and hints.
 *   - No direct table access for any API role; both commands are security
 *     definer with an empty search_path, executable by authenticated only.
 *   - The staff_walkthrough switch through the settings command and reads,
 *     and the audit trigger.
 *   - The TS wrappers (server/load.ts, server/mark.ts) on the real SQL.
 *   - The migration file, and the three restated functions are their earlier
 *     bodies plus the lines marked "Staff walkthrough" (PGlite only).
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

const h = b1Helpers(() => db);
const { one, owner, refused, refusedWithHint } = h;

const STATE_SQL = 'select public.walkthrough_state() as r';
const MARK_SQL = 'select public.walkthrough_mark($1, $2, $3) as r';
const MIGRATION = '20261211000300_staff_walkthrough.sql';

/*
 * Sign-in times are fixed once for the file: the default actor's amr is "60 s
 * before each call", which would make every call a new sign-in once the clock
 * passes a second. SESSION is the current sign-in; EARLIER and NEXT are the
 * same person's sign-ins before and after it.
 */
const EARLIER = amrAt(900);
const SESSION = amrAt(600);
const NEXT = amrAt(300);
const signedIn = (a: Actor, amr: unknown = SESSION): Actor => ({ ...a, amr });
const OWNER = signedIn(OWNER_ANY);
const OWNER_EARLIER = signedIn(OWNER_ANY, EARLIER);
const OWNER_NEXT = signedIn(OWNER_ANY, NEXT);
const SALES_B = signedIn(SALES_B_ANY);
const MANAGER = signedIn(MANAGER_ANY);
const PURCHASE = signedIn(PURCHASE_ANY);
const ACCOUNTS = signedIn(ACCOUNTS_ANY);
const SUPER = signedIn(SUPER_ANY);
const FORMER: Actor = { userId: U.formerStaff };
const AAL1: Actor = { userId: U.salesDelhiA, aal: 'aal1' };

type Row = { tourKey: string; tourVersion: number; state: string; laterCount: number; laterThisSession: boolean };
type StateReply = { enabled: boolean; dealsWorkFilters: boolean; intakePrompt: boolean; phoneSearch: boolean; tours: Row[] };
type MarkReply =
  | { status: 'ok'; changed: boolean; tourKey: string; tourVersion: number; state: string; laterCount: number }
  | { status: 'switched_off' };

const state = (actor: Actor) => one<StateReply>(actor, STATE_SQL);
const mark = (actor: Actor, key: unknown, version: unknown, s: unknown) => one<MarkReply>(actor, MARK_SQL, [key, version, s]);
const rows = (actor: Actor) => state(actor).then((r) => r.tours);

/** Owner SQL: the switch (audited by the settings trigger as direct SQL) and an empty state table for this transaction. */
async function fresh(on = true): Promise<void> {
  await owner('delete from public.staff_walkthrough_state');
  await owner('update public.workflow_settings set staff_walkthrough = $1 where id', [on]);
}

// ===========================================================================
// Switch Off
// ===========================================================================

describe('switch Off: nothing shows and nothing is stored', () => {
  it('walkthrough_state answers enabled false with no rows, even when rows exist', async () => {
    await asOwner(db, async () => {
      await fresh(true);
      expect(await mark(OWNER, 'everyone', 1, 'done')).toMatchObject({ status: 'ok' });
      await owner('update public.workflow_settings set staff_walkthrough = false where id');
      expect(await state(OWNER)).toEqual({ enabled: false, dealsWorkFilters: false, intakePrompt: false, phoneSearch: false, tours: [] });
      // The stored row is kept for when it is turned on again.
      const [kept] = await owner<{ n: number }>('select count(*)::int as n from public.staff_walkthrough_state');
      expect(kept!.n).toBe(1);
      await owner('update public.workflow_settings set staff_walkthrough = true where id');
      expect((await rows(OWNER)).map((r) => r.tourKey)).toEqual(['everyone']);
    });
  });

  it('walkthrough_mark answers switched_off and writes no row', async () => {
    await asOwner(db, async () => {
      await fresh(false);
      expect(await mark(OWNER, 'sales', 1, 'done')).toEqual({ status: 'switched_off' });
      expect(await mark(OWNER, 'everyone', 1, 'later')).toEqual({ status: 'switched_off' });
      const [n] = await owner<{ n: number }>('select count(*)::int as n from public.staff_walkthrough_state');
      expect(n!.n).toBe(0);
    });
  });

  it('the TS wrappers read Off as nothing to show', async () => {
    await asOwner(db, async () => {
      await fresh(false);
      const staff = staffAs(() => db, OWNER, [{ legalEntityId: 'e', branchId: 'b', roleCode: 'sales' }]) as never;
      expect(await loadWalkthroughEnabled(staff)).toBe(false);
      // A real answer (Off): the frame may remember "nothing to show" for the sign-in (plan 5.3).
      expect(await loadWalkthrough(staff)).toEqual({ enabled: false, tours: [], due: [], dueReasons: {}, answered: true });
      expect(await markTour(staff, { tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'done' })).toEqual({ ok: false, code: 'switched_off' });
    });
  });
});

// ===========================================================================
// Own rows only
// ===========================================================================

describe('a person reads and writes only their own rows', () => {
  it('each person sees only what they marked; another person marking the same tour changes nothing for them', async () => {
    await asOwner(db, async () => {
      await fresh();
      expect(await rows(OWNER)).toEqual([]);
      await mark(OWNER, 'everyone', 1, 'done');
      await mark(OWNER, 'sales', 1, 'skipped');
      await mark(SALES_B, 'everyone', 1, 'later');
      await mark(MANAGER, 'manager', 1, 'done');
      expect(await rows(OWNER)).toEqual([
        { tourKey: 'everyone', tourVersion: 1, state: 'done', laterCount: 0, laterThisSession: false },
        { tourKey: 'sales', tourVersion: 1, state: 'skipped', laterCount: 0, laterThisSession: false },
      ]);
      expect(await rows(SALES_B)).toEqual([{ tourKey: 'everyone', tourVersion: 1, state: 'later', laterCount: 1, laterThisSession: true }]);
      expect((await rows(MANAGER)).map((r) => r.tourKey)).toEqual(['manager']);
      for (const actor of [PURCHASE, ACCOUNTS, SUPER]) expect(await rows(actor)).toEqual([]);
      const stored = await owner<{ user_id: string; tour_key: string; state: string }>(
        'select user_id, tour_key, state from public.staff_walkthrough_state order by user_id, tour_key');
      expect(stored).toEqual([
        { user_id: U.salesDelhiA, tour_key: 'everyone', state: 'done' },
        { user_id: U.salesDelhiA, tour_key: 'sales', state: 'skipped' },
        { user_id: U.salesDelhiB, tour_key: 'everyone', state: 'later' },
        { user_id: U.managerDelhi, tour_key: 'manager', state: 'done' },
      ].sort((a, b) => (a.user_id + a.tour_key).localeCompare(b.user_id + b.tour_key)));
    });
  });

  it('no API role can read or write the table directly', async () => {
    await asOwner(db, async () => {
      await fresh();
      await mark(OWNER, 'everyone', 1, 'done');
      for (const actor of [OWNER, SALES_B, ANON, SVC]) {
        await refused(actor, 'select * from public.staff_walkthrough_state', [], '42501');
        await refused(actor,
          `insert into public.staff_walkthrough_state (user_id, tour_key, tour_version, state) values ($1, 'sales', 1, 'done')`,
          [U.salesDelhiB], '42501');
        await refused(actor, `update public.staff_walkthrough_state set state = 'skipped'`, [], '42501');
        await refused(actor, 'delete from public.staff_walkthrough_state', [], '42501');
      }
      const privs = await owner<Record<string, boolean>>(
        `select ${['anon', 'authenticated', 'service_role'].flatMap((r) => ['select', 'insert', 'update', 'delete']
          .map((p) => `has_table_privilege('${r}', 'public.staff_walkthrough_state', '${p}') as "${r}_${p}"`)).join(', ')}`);
      expect(Object.values(privs[0]!).every((v) => v === false)).toBe(true);
    });
  });

  it('row level security is on with the restrictive session policy only', async () => {
    const [t] = await db.query<{ rls: boolean; policies: string[] }>(
      `select c.relrowsecurity as rls,
              coalesce((select array_agg(p.policyname::text order by p.policyname) from pg_policies p
                        where p.schemaname = 'public' and p.tablename = 'staff_walkthrough_state'), '{}') as policies
       from pg_class c where c.oid = 'public.staff_walkthrough_state'::regclass`);
    expect(t).toEqual({ rls: true, policies: ['require_valid_session'] });
    const [p] = await db.query<{ permissive: string; cmd: string }>(
      `select permissive, cmd from pg_policies where schemaname = 'public' and tablename = 'staff_walkthrough_state'`);
    expect(p).toEqual({ permissive: 'RESTRICTIVE', cmd: 'ALL' });
    // No customer or branch data: the person, the tour and what they did, nothing else.
    const cols = await db.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_schema = 'public' and table_name = 'staff_walkthrough_state'
       order by ordinal_position`);
    expect(cols.map((c) => c.column_name)).toEqual(['user_id', 'tour_key', 'tour_version', 'state', 'later_count', 'later_session_at', 'updated_at']);
  });
});

// ===========================================================================
// State words and inputs
// ===========================================================================

describe('inputs: the eight tours, versions 1 to 1000, three state words', () => {
  it('refuses anything else with invalid_input and a hint, and stores nothing', async () => {
    await asOwner(db, async () => {
      await fresh();
      for (const key of [null, '', 'Everyone', 'viewer', 'sales ', 'admin', "everyone' or '1'='1"]) {
        await refusedWithHint(OWNER, MARK_SQL, [key, 1, 'done'], /^tour_key$/);
      }
      for (const version of [null, 0, -1, 1001]) await refusedWithHint(OWNER, MARK_SQL, ['everyone', version, 'done'], /^tour_version$/);
      for (const s of [null, '', 'Done', 'seen', 'started', 'closed', 'later ']) {
        await refusedWithHint(OWNER, MARK_SQL, ['everyone', 1, s], /^state$/);
      }
      const [n] = await owner<{ n: number }>('select count(*)::int as n from public.staff_walkthrough_state');
      expect(n!.n).toBe(0);
    });
  });

  it('accepts each of the eight tours and the three words', async () => {
    await asOwner(db, async () => {
      await fresh();
      const keys = ['everyone', 'sales', 'manager', 'accounts', 'purchase', 'flight', 'visa', 'super_admin'];
      const words = ['done', 'skipped', 'later'];
      for (const [i, key] of keys.entries()) {
        expect(await mark(SUPER, key, 1, words[i % 3]), key).toMatchObject({ status: 'ok', changed: true, tourKey: key, state: words[i % 3] });
      }
      expect((await rows(SUPER)).map((r) => r.tourKey)).toEqual([...keys].sort());
    });
  });

  it('the table itself allows only the three words, the eight keys and a consistent later row', async () => {
    await asOwner(db, async () => {
      await fresh();
      const insert = (key: string, s: string, laterCount = 0, at: string | null = null) =>
        owner(`insert into public.staff_walkthrough_state (user_id, tour_key, tour_version, state, later_count, later_session_at)
               values ($1, $2, 1, $3, $4, $5)`, [U.salesDelhiA, key, s, laterCount, at]);
      for (const [key, s, count, at] of [
        ['everyone', 'seen', 0, null],
        ['admin', 'done', 0, null],
        ['everyone', 'later', 0, null],
        ['everyone', 'later', 1, null],
        ['everyone', 'done', 101, null],
      ] as const) {
        await db.exec('savepoint t');
        await expect(insert(key, s, count, at)).rejects.toMatchObject({ code: '23514' });
        await db.exec('rollback to savepoint t');
      }
    });
  });

  it('refuses a person without a valid staff session (anonymous, aal1, former staff) with not_authorized', async () => {
    await asOwner(db, async () => {
      await fresh();
      for (const actor of [AAL1, FORMER]) {
        await refused(actor, STATE_SQL, [], '42501', 'not_authorized');
        await refused(actor, MARK_SQL, ['everyone', 1, 'done'], '42501', 'not_authorized');
      }
      // Anonymous and the secret-key client have no execute privilege at all.
      for (const actor of [ANON, SVC]) {
        await refused(actor, STATE_SQL, [], '42501');
        await refused(actor, MARK_SQL, ['everyone', 1, 'done'], '42501');
      }
    });
  });
});

// ===========================================================================
// Mark rules
// ===========================================================================

describe('mark rules', () => {
  it("'later' counts per sign-in: offered once more on the next sign-in, then never by itself", async () => {
    await asOwner(db, async () => {
      await fresh();
      expect(await mark(OWNER_EARLIER, 'everyone', 1, 'later')).toMatchObject({ status: 'ok', changed: true, laterCount: 1 });
      // Same sign-in: put off in this session.
      expect(await rows(OWNER_EARLIER)).toEqual([{ tourKey: 'everyone', tourVersion: 1, state: 'later', laterCount: 1, laterThisSession: true }]);
      // Next sign-in: not in this session any more (the app offers it once more).
      expect(await rows(OWNER)).toEqual([{ tourKey: 'everyone', tourVersion: 1, state: 'later', laterCount: 1, laterThisSession: false }]);
      // Put off again in that sign-in: twice, so only from "Show me around".
      expect(await mark(OWNER, 'everyone', 1, 'later')).toMatchObject({ status: 'ok', changed: true, laterCount: 2 });
      expect(await rows(OWNER_NEXT)).toEqual([{ tourKey: 'everyone', tourVersion: 1, state: 'later', laterCount: 2, laterThisSession: false }]);
    });
  });

  it("'later' never replaces done or skipped at the same version (a replay closed by a click outside)", async () => {
    await asOwner(db, async () => {
      await fresh();
      for (const first of ['done', 'skipped'] as const) {
        await owner('delete from public.staff_walkthrough_state');
        await mark(OWNER, 'sales', 1, first);
        expect(await mark(OWNER, 'sales', 1, 'later')).toEqual({ status: 'ok', changed: false, tourKey: 'sales', tourVersion: 1, state: first, laterCount: 0 });
        expect(await rows(OWNER)).toEqual([{ tourKey: 'sales', tourVersion: 1, state: first, laterCount: 0, laterThisSession: false }]);
        // A replay finished or skipped is stored as such.
        const other = first === 'done' ? 'skipped' : 'done';
        expect(await mark(OWNER, 'sales', 1, other)).toMatchObject({ changed: true, state: other });
      }
      // From later to done keeps the count and clears the sign-in time.
      await mark(OWNER, 'everyone', 1, 'later');
      expect(await mark(OWNER, 'everyone', 1, 'done')).toMatchObject({ changed: true, state: 'done', laterCount: 1 });
      const [r] = await owner<{ later_session_at: string | null }>(
        `select later_session_at from public.staff_walkthrough_state where user_id = $1 and tour_key = 'everyone'`, [U.salesDelhiA]);
      expect(r!.later_session_at).toBeNull();
    });
  });

  it('a newer version replaces the row and starts the count again; an older version changes nothing', async () => {
    await asOwner(db, async () => {
      await fresh();
      await mark(OWNER_EARLIER, 'sales', 1, 'later');
      await mark(OWNER, 'sales', 1, 'later');
      expect((await rows(OWNER))[0]).toMatchObject({ tourVersion: 1, laterCount: 2 });
      expect(await mark(OWNER, 'sales', 2, 'later')).toMatchObject({ changed: true, tourVersion: 2, state: 'later', laterCount: 1 });
      expect(await mark(OWNER, 'sales', 3, 'done')).toMatchObject({ changed: true, tourVersion: 3, state: 'done', laterCount: 0 });
      // An older screen still open (version 2) cannot bring the tour back or change it.
      for (const s of ['later', 'skipped', 'done']) {
        expect(await mark(OWNER, 'sales', 2, s), s).toEqual({ status: 'ok', changed: false, tourKey: 'sales', tourVersion: 3, state: 'done', laterCount: 0 });
      }
    });
  });

  it('the count stops at 100', async () => {
    await asOwner(db, async () => {
      await fresh();
      await mark(OWNER, 'everyone', 1, 'later');
      await owner(`update public.staff_walkthrough_state set later_count = 100 where user_id = $1`, [U.salesDelhiA]);
      expect(await mark(OWNER, 'everyone', 1, 'later')).toMatchObject({ changed: true, laterCount: 100 });
    });
  });

  it('walkthrough_state carries the three switch facts of the wording', async () => {
    await asOwner(db, async () => {
      await fresh();
      await owner('update public.workflow_settings set deals_work_filters = true, intake_prompt_enabled = false, phone_search = false where id');
      expect(await state(OWNER)).toMatchObject({ enabled: true, dealsWorkFilters: true, intakePrompt: false, phoneSearch: false });
      await owner('update public.workflow_settings set deals_work_filters = false, intake_prompt_enabled = true, phone_search = true where id');
      expect(await state(OWNER)).toMatchObject({ enabled: true, dealsWorkFilters: false, intakePrompt: true, phoneSearch: true });
    });
  });
});

// ===========================================================================
// TS wrappers on the real SQL
// ===========================================================================

describe('TS wrappers (server/load.ts and server/mark.ts)', () => {
  const SALES_M = [{ legalEntityId: 'e', branchId: 'b', roleCode: 'sales' }];

  it('a Sales person gets the shared tour and the Sales tour, both due the first time; marks come back', async () => {
    await asOwner(db, async () => {
      await fresh();
      const staff = staffAs(() => db, OWNER, SALES_M) as never;
      const first = await loadWalkthrough(staff);
      expect(first.enabled).toBe(true);
      expect(first.tours.map((t) => t.key)).toEqual(['everyone', 'sales']);
      expect(first.due).toEqual(['everyone', 'sales']);
      expect(first.dueReasons).toEqual({ everyone: 'first_time', sales: 'first_time' });
      expect(await markTour(staff, { tourKey: 'everyone', tourVersion: TOURS.everyone.version, state: 'done' })).toEqual({ ok: true, state: 'done' });
      expect(await markTour(staff, { tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'later' })).toEqual({ ok: true, state: 'later' });
      // 'later' in this sign-in: not due again until the next sign-in.
      expect((await loadWalkthrough(staff)).due).toEqual([]);
      const next = await loadWalkthrough(staffAs(() => db, OWNER_NEXT, SALES_M) as never);
      expect(next.due).toEqual(['sales']);
      expect(next.dueReasons).toEqual({ sales: 'offered_again' });
      // A replay closed by a click outside keeps 'done'.
      expect(await markTour(staff, { tourKey: 'everyone', tourVersion: TOURS.everyone.version, state: 'later' })).toEqual({ ok: true, state: 'done' });
    });
  });

  it('refuses a tour the person does not hold, another version or a forged field before the database', async () => {
    await asOwner(db, async () => {
      await fresh();
      const staff = staffAs(() => db, OWNER, SALES_M) as never;
      for (const input of [
        { tourKey: 'manager', tourVersion: TOURS.manager.version, state: 'done' },
        { tourKey: 'super_admin', tourVersion: TOURS.super_admin.version, state: 'skipped' },
        { tourKey: 'sales', tourVersion: TOURS.sales.version + 1, state: 'done' },
        { tourKey: 'sales', tourVersion: 999, state: 'done' },
        { tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'seen' },
        { tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'done', userId: U.salesDelhiB },
        null,
        'sales',
      ]) {
        expect(await markTour(staff, input), JSON.stringify(input)).toEqual({ ok: false, code: 'invalid_input' });
      }
      expect(await rows(OWNER)).toEqual([]);
    });
  });

  it('a database error is Off for the reader and a code for the mark', async () => {
    await asOwner(db, async () => {
      await fresh();
      const former = staffAs(() => db, FORMER, SALES_M) as never;
      // Not answered: never remembered, so a passing error does not hide the tours for the sign-in.
      expect(await readWalkthroughState(former)).toEqual({ answered: false, enabled: false, dealsWorkFilters: false, intakePrompt: false, phoneSearch: false, stored: [] });
      expect(await markTour(former, { tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'done' })).toEqual({ ok: false, code: 'not_authorized' });
    });
  });
});

// ===========================================================================
// The switch through the settings command and reads
// ===========================================================================

type Setting = { key: string; changed: boolean; before: boolean; after: boolean; updatedAt: string };
type SwitchStates = { workflow: { switches: Array<{ key: string; state: string }> } | null };

describe('the staff_walkthrough switch', () => {
  it('Super Admin switches it with a reason (audited); others are refused; the reads show it last; older keys still work', async () => {
    await asOwner(db, async () => {
      await owner('delete from public.staff_walkthrough_state');
      expect(await one<Record<string, unknown>>(OWNER, 'select public.workflow_settings_get() as r')).toMatchObject({ staffWalkthrough: false });
      for (const actor of [MANAGER, OWNER, ACCOUNTS, PURCHASE]) {
        await refused(actor, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['staff_walkthrough', true, REASON], '42501', 'not_authorized');
      }
      const on = await one<Setting>(SUPER, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['staff_walkthrough', true, REASON]);
      expect(on).toMatchObject({ key: 'staff_walkthrough', changed: true, before: false, after: true });
      const [audit] = await owner<{ details: Record<string, unknown>; reason: string | null; actor_user_id: string | null }>(
        `select details, reason, actor_user_id from public.audit_events
         where action = 'settings.workflow_changed' and (details -> 'changes') ? 'staff_walkthrough'`);
      expect(audit).toMatchObject({ reason: REASON, actor_user_id: U.adminJodhpur, details: { changes: { staff_walkthrough: { from: false, to: true } } } });
      expect(await one<Record<string, unknown>>(OWNER, 'select public.workflow_settings_get() as r'))
        .toMatchObject({ staffWalkthrough: true, phoneSearch: false, dealsWorkFilters: false });
      expect((await state(OWNER)).enabled).toBe(true);
      const states = await one<SwitchStates>(SUPER, 'select public.settings_switch_states() as r');
      expect(states.workflow!.switches.map((x) => x.key)).toEqual(['service_items_enabled', 'intake_prompt_enabled', 'visa_passport_tasks_enabled',
        'prefill_auto_fill', 'referral_drafts', 'deals_work_filters', 'phone_search', 'staff_walkthrough']);
      expect(states.workflow!.switches.find((x) => x.key === 'staff_walkthrough')).toMatchObject({ state: 'on' });
      const off = await one<Setting>(SUPER, 'select public.admin_set_workflow_setting($1, $2, $3) as r', ['staff_walkthrough', false, REASON]);
      expect(off).toMatchObject({ changed: true, before: true, after: false });
      expect((await state(OWNER)).enabled).toBe(false);
      for (const key of ['service_items_enabled', 'intake_prompt_enabled', 'prefill_auto_fill', 'referral_drafts', 'deals_work_filters', 'phone_search']) {
        expect(await one<Setting>(SUPER, 'select public.admin_set_workflow_setting($1, $2, $3) as r', [key, true, REASON]), key)
          .toMatchObject({ key, after: true });
        expect(await one<Setting>(SUPER, 'select public.admin_set_workflow_setting($1, $2, $3) as r', [key, false, REASON]), key)
          .toMatchObject({ key, after: false });
      }
    });
  });

  it('the settings audit trigger lists every earlier column and staff_walkthrough', async () => {
    const [trigger] = await db.query<{ def: string }>(`select pg_get_triggerdef(t.oid) as def from pg_trigger t
      where t.tgrelid = 'public.workflow_settings'::regclass and t.tgname = 'workflow_settings_audit'`);
    for (const col of ['intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled', 'prefill_auto_fill', 'referral_drafts',
      'referral_auto_close_resumed_at', 'deals_work_filters', 'phone_search', 'staff_walkthrough']) {
      expect(trigger!.def).toContain(`'${col}'`);
    }
    await asOwner(db, async () => {
      await owner('update public.workflow_settings set staff_walkthrough = true where id');
      const [last] = await owner<{ details: Record<string, unknown> }>(
        `select details from public.audit_events where action = 'settings.workflow_changed' and (details -> 'changes') ? 'staff_walkthrough'`);
      expect(last!.details).toMatchObject({ via: 'direct_sql', changes: { staff_walkthrough: { from: false, to: true } } });
    });
  });

  it('a mark writes no audit row (a screen preference, not a business change)', async () => {
    await asOwner(db, async () => {
      await fresh();
      const [before] = await owner<{ n: number }>('select count(*)::int as n from public.audit_events');
      await mark(OWNER, 'everyone', 1, 'done');
      await mark(OWNER, 'sales', 1, 'later');
      const [after] = await owner<{ n: number }>('select count(*)::int as n from public.audit_events');
      expect(after!.n).toBe(before!.n);
    });
  });
});

// ===========================================================================
// Functions: definer, search_path, grants
// ===========================================================================

describe('the two commands', () => {
  it('are security definer with an empty search_path, executable by authenticated only', async () => {
    const fns = await db.query<{ sig: string; secdef: boolean; config: string[] | null; anon: boolean; auth: boolean; svc: boolean; pub: boolean }>(
      `select p.oid::regprocedure::text as sig, p.prosecdef as secdef, p.proconfig as config,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc,
              coalesce(p.proacl::text ~ '(^|[{,])=X/', true) as pub
       from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('walkthrough_state', 'walkthrough_mark')
       order by 1`);
    expect(fns.map((f) => f.sig)).toEqual(['walkthrough_mark(text,integer,text)', 'walkthrough_state()']);
    for (const f of fns) {
      expect(f, f.sig).toMatchObject({ secdef: true, config: ['search_path=""'], anon: false, auth: true, svc: false, pub: false });
    }
  });
});

// ===========================================================================
// The migration file and the restated functions
// ===========================================================================

describe('migration file', () => {
  const files = migrationFiles().map((f) => basename(f));

  it('exists once, after the phone search migration, as one transaction with a lock timeout, dropping nothing', () => {
    expect(files.filter((f) => f.startsWith('20261211000300'))).toEqual([MIGRATION]);
    const at = files.indexOf(MIGRATION);
    expect(files.indexOf('20261211000200_phone_search.sql')).toBeGreaterThan(-1);
    expect(files.indexOf('20261211000200_phone_search.sql')).toBeLessThan(at);
    const code = readFileSync(migrationFiles()[at]!, 'utf8');
    const sql = code.split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n').trim();
    expect(sql.startsWith("begin;\nset local lock_timeout = '15s';")).toBe(true);
    expect(sql.endsWith('commit;')).toBe(true);
    expect(sql.match(/^(begin|commit);$/gm)).toEqual(['begin;', 'commit;']);
    expect(sql).not.toMatch(/\bdrop\s+(table|column|function|index|schema|policy)\b/i);
  });
});

/**
 * The three restated functions are their definitions in 20261211000200 plus
 * the lines marked "Staff walkthrough": put the change back and the body is
 * byte for byte the previous one; attributes, grants and owner unchanged.
 * PGlite only (one database built twice).
 */
const url = process.env.TEST_DATABASE_URL;
type FnRow = { sig: string; def: string; src: string; attrs: string };
const SNAPSHOT_SQL = `
  select n.nspname || '.' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')' as sig,
         pg_get_functiondef(p.oid) as def, p.prosrc as src,
         json_build_object('secdef', p.prosecdef, 'config', p.proconfig, 'volatile', p.provolatile::text, 'strict', p.proisstrict,
           'lang', p.prolang, 'rettype', p.prorettype::regtype::text, 'acl', p.proacl::text, 'owner', pg_get_userbyid(p.proowner),
           'comment', obj_description(p.oid, 'pg_proc'))::text as attrs
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%' and p.prokind in ('f', 'p')`;

const ADMIN = 'public.admin_set_workflow_setting(text, boolean, text)';
const GET = 'public.workflow_settings_get()';
const STATES = 'public.settings_switch_states()';
const NEW_FUNCTIONS = ['public.walkthrough_mark(text, integer, text)', 'public.walkthrough_state()'];

/** [text after this migration, text before it]; each must occur exactly once. */
const SWAPS: Record<string, Array<[string, string]>> = {
  [ADMIN]: [
    [
      `                                    'phone_search',  -- Phone search (20261211000200)\n                                    'staff_walkthrough')  -- Staff walkthrough (20261211000300)\n`,
      `                                    'phone_search')  -- Phone search (20261211000200)\n`,
    ],
    [
      `      phone_search = case when p_key = 'phone_search' then p_value else s.phone_search end,  -- Phone search\n      staff_walkthrough = case when p_key = 'staff_walkthrough' then p_value else s.staff_walkthrough end  -- Staff walkthrough\n`,
      `      phone_search = case when p_key = 'phone_search' then p_value else s.phone_search end  -- Phone search\n`,
    ],
    [`                      when 'staff_walkthrough' then v_before.staff_walkthrough  -- Staff walkthrough\n`, ''],
    [`                      when 'staff_walkthrough' then v_after.staff_walkthrough  -- Staff walkthrough\n`, ''],
  ],
  [GET]: [[`    -- Staff walkthrough (20261211000300)\n    'staffWalkthrough', s.staff_walkthrough,\n`, '']],
  [STATES]: [
    [
      `                             'phone_search' /* Phone search */,\n                             'staff_walkthrough' /* Staff walkthrough */] loop\n`,
      `                             'phone_search' /* Phone search */] loop\n`,
    ],
  ],
};

function undo(sig: string, text: string): string {
  let s = text;
  for (const [after, before] of SWAPS[sig]!) {
    expect(s.split(after).length - 1, `${sig}: ${after}`).toBe(1);
    s = s.replace(after, before);
  }
  return s;
}

describe.skipIf(!!url)('restated functions: definition diff (PGlite)', () => {
  let pg: PGlite;
  let before: Map<string, FnRow>;
  let after: Map<string, FnRow>;
  let triggerBefore: string;
  let triggerAfter: string;
  const root = join(import.meta.dirname, '..', '..');
  const snapshot = async () => new Map((await pg.query<FnRow>(SNAPSHOT_SQL)).rows.map((r) => [r.sig, r]));
  const trigger = async () =>
    (await pg.query<{ def: string }>(`select pg_get_triggerdef(t.oid) as def from pg_trigger t
      where t.tgrelid = 'public.workflow_settings'::regclass and t.tgname = 'workflow_settings_audit'`)).rows[0]!.def;

  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(readFileSync(join(root, 'tests', 'helpers', 'supabase-shim.sql'), 'utf8'));
    const users = Object.entries(U).map(([key, id]) => `('${id}', '${FIXTURE_EMAILS[key as keyof typeof U]}')`).join(',\n');
    await pg.exec(`insert into auth.users (id, email) values ${users};`);
    const all = migrationFiles();
    for (const f of all.filter((x) => basename(x) < MIGRATION)) await pg.exec(readFileSync(f, 'utf8'));
    before = await snapshot();
    triggerBefore = await trigger();
    await pg.exec(readFileSync(all.find((x) => basename(x) === MIGRATION)!, 'utf8'));
    after = await snapshot();
    triggerAfter = await trigger();
  }, 300_000);
  afterAll(async () => {
    await pg?.close();
  });

  it('adds exactly the two new functions and removes none', () => {
    expect([...after.keys()].filter((k) => !before.has(k)).sort()).toEqual([...NEW_FUNCTIONS].sort());
    expect([...before.keys()].filter((k) => !after.has(k))).toEqual([]);
  });

  it('changes only the three restated functions', () => {
    const changed = [...before.keys()].filter((k) => JSON.stringify(before.get(k)) !== JSON.stringify(after.get(k))).sort();
    expect(changed).toEqual([ADMIN, GET, STATES].sort());
  });

  it.each([ADMIN, GET, STATES])('%s: identical to its earlier definition once the marked lines are put back; attributes and grants unchanged', (sig) => {
    const b = before.get(sig)!;
    const a = after.get(sig)!;
    expect(a.src).not.toBe(b.src);
    expect(undo(sig, a.src)).toBe(b.src);
    expect(undo(sig, a.def)).toBe(b.def);
    expect(a.attrs).toBe(b.attrs);
  });

  it('the audit trigger gains staff_walkthrough only', () => {
    expect(triggerAfter.split(", 'staff_walkthrough')").length - 1).toBe(1);
    expect(triggerAfter.replace(", 'staff_walkthrough')", ')')).toBe(triggerBefore);
  });
});
