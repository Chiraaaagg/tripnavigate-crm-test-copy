import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Actor,
  FIXTURE_USERS as U,
  type TestDb,
  asOwner,
  createTestDb,
  expectDbError,
  resetActor,
  setActor,
} from '../helpers/db';

/**
 * Phase 0, track 1 (migrations 20270103000100 and 20270103000110):
 *   - only the two health jobs are On; a new job starts Off;
 *   - admin_set_timer_task_enabled holds or starts one job, with an audit row;
 *   - a timer that is On but never ran is reported (audit finding S-13), by the
 *     health job and by a database-only watcher whose scheduler job is made paused.
 * Every scenario runs in a rolled-back transaction.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const SUPER: Actor = { userId: U.adminJodhpur };
const SERVICE: Actor = { userId: null, role: 'service_role' };
const REASON = 'Synthetic reason for the timer job test';
const HEALTH = ['customer_message_health', 'timer_health'];
const HELD = ['customer_documents_auto_sweep', 'customer_trip_reminders', 'flight_boarding_pass_due', 'push_cleanup', 'rate_contract_expiry'];
const SET_TASK = 'select public.admin_set_timer_task_enabled($1, $2, $3) as r';

/** One call as a person or the server, then back to the database owner. */
async function call<T>(actor: Actor, sql: string, params: unknown[] = []): Promise<T> {
  await setActor(db, actor);
  const [row] = await db.query<{ r: T }>(sql, params);
  await resetActor(db);
  return row!.r;
}

const enabledNames = async () =>
  (await db.query<{ name: string }>('select name from public.timer_tasks where enabled order by name')).map((r) => r.name);
const isEnabled = async (name: string) =>
  (await db.query<{ enabled: boolean }>('select enabled from public.timer_tasks where name = $1', [name]))[0]!.enabled;

interface AuditRow { actor: string | null; reason: string | null; target_type: string; details: Record<string, unknown> }
const taskAudits = () =>
  db.query<AuditRow>(
    `select actor_user_id as actor, reason, target_type, details from public.audit_events where action = 'settings.timer_task_changed' order by id`);

/** The timer was switched On by the command `minutes` ago and never ran since. */
async function switchedOnAgo(minutes: number, lastOkMinutesAgo: number | null = null): Promise<void> {
  await db.query(`update public.timer_settings set last_ok_at = now() - make_interval(mins => $1::integer) where id`, [lastOkMinutesAgo]);
  await call(SUPER, 'select public.admin_set_timer_enabled(true, $1) as r', [REASON]);
  await db.query(`update public.timer_settings set enabled_at = enabled_at - make_interval(mins => $1::integer) where id`, [minutes]);
}

const health = async () => (await db.query<{ r: { alerts: number } }>('select authz.timer_health() as r'))[0]!.r.alerts;
const watch = async () => (await db.query<{ r: { alerts: number } }>('select authz.timer_watch() as r'))[0]!.r.alerts;
const lateAlerts = () =>
  db.query<{ oldest_minutes: number }>(`select oldest_minutes from public.timer_alerts where kind = 'timer_late'`);

describe('single timer jobs: held Off or On', () => {
  it('after the migrations only the two health jobs are On, and the change is in the audit history', async () => {
    await asOwner(db, async () => {
      const rows = await db.query<{ name: string; enabled: boolean }>('select name, enabled from public.timer_tasks order by name');
      expect(rows.filter((r) => r.enabled).map((r) => r.name)).toEqual(HEALTH);
      expect(rows.filter((r) => !r.enabled).map((r) => r.name)).toEqual(HELD);
      const audits = (await taskAudits()).filter((a) => a.details.via === 'direct_sql');
      expect(audits.map((a) => a.details.task).sort()).toEqual(HELD);
      for (const a of audits) {
        expect(a).toMatchObject({ actor: null, target_type: 'timer_tasks', details: { enabled: { from: true, to: false }, reasonGiven: true } });
      }
    });
  });

  it('a timer call runs the two health jobs and nothing else, even when every job is due', async () => {
    await asOwner(db, async () => {
      await db.query('update public.timer_tasks set last_run_at = null');
      const r = await call<{ ran: number; failed: number; tasks: Record<string, unknown> }>(SERVICE, 'select public.timer_tick() as r');
      expect(Object.keys(r.tasks).sort()).toEqual(HEALTH);
      expect(r).toMatchObject({ ran: 2, failed: 0 });
      const ran = await db.query<{ name: string }>('select name from public.timer_tasks where last_run_at is not null order by name');
      expect(ran.map((t) => t.name)).toEqual(HEALTH);
    });
  });

  it('a job registered later starts Off; registering again changes the interval and never the switch', async () => {
    await asOwner(db, async () => {
      await db.exec(`create function public.p_new_task_fn() returns jsonb language sql as $f$ select '{}'::jsonb $f$`);
      await db.query(`select authz.timer_task_register('p_new_task', 'public.p_new_task_fn', 1)`);
      expect(await isEnabled('p_new_task')).toBe(false);
      await call(SERVICE, 'select public.timer_tick() as r');
      expect((await db.query<{ t: string | null }>(`select last_run_at::text as t from public.timer_tasks where name = 'p_new_task'`))[0]!.t).toBeNull();

      await call(SUPER, SET_TASK, ['p_new_task', true, REASON]);
      await db.query(`select authz.timer_task_register('p_new_task', 'public.p_new_task_fn', 30)`);
      const [t] = await db.query<{ enabled: boolean; every_minutes: number }>(
        `select enabled, every_minutes from public.timer_tasks where name = 'p_new_task'`);
      expect(t).toEqual({ enabled: true, every_minutes: 30 });
      // A row added without naming the switch starts Off too.
      await db.query(`insert into public.timer_tasks (name, function_name, every_minutes) values ('p_row_task', 'public.p_new_task_fn', 1)`);
      expect(await isEnabled('p_row_task')).toBe(false);
    });
  });

  it('the command starts and holds one job, with one audit row per change and none without a change', async () => {
    await asOwner(db, async () => {
      const before = (await taskAudits()).length;
      expect(await call(SUPER, SET_TASK, ['push_cleanup', true, `  ${REASON}  `]))
        .toEqual({ changed: true, name: 'push_cleanup', before: false, after: true });
      expect(await enabledNames()).toEqual([...HEALTH, 'push_cleanup'].sort());
      expect(await call(SUPER, SET_TASK, ['push_cleanup', true, REASON])).toMatchObject({ changed: false, before: true, after: true });
      expect(await call(SUPER, SET_TASK, ['push_cleanup', false, REASON])).toMatchObject({ changed: true, before: true, after: false });
      expect(await enabledNames()).toEqual(HEALTH);

      const rows = (await taskAudits()).slice(before);
      const row = (from: boolean, to: boolean) => ({
        actor: U.adminJodhpur, reason: REASON, target_type: 'timer_tasks',
        details: { operation: 'update', task: 'push_cleanup', enabled: { from, to }, via: 'command',
          command: 'admin_set_timer_task_enabled', reasonGiven: true },
      });
      expect(rows).toEqual([row(false, true), row(true, false)]);
      // The minute bookkeeping of a run is not a switch change.
      await call(SERVICE, 'select public.timer_tick() as r');
      expect(await taskAudits()).toHaveLength(before + 2);
    });
  });

  it('owner SQL on the switch is in the audit history too', async () => {
    await asOwner(db, async () => {
      const before = (await taskAudits()).length;
      await db.query(`update public.timer_tasks set enabled = true where name = 'rate_contract_expiry'`);
      const rows = (await taskAudits()).slice(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.details).toMatchObject({ task: 'rate_contract_expiry', enabled: { from: false, to: true }, via: 'direct_sql', reasonGiven: false });
    });
  });

  it('refuses everyone but a Super Admin, a bad reason, no value and an unknown job, and changes nothing', async () => {
    await asOwner(db, async () => {
      const before = (await taskAudits()).length;
      for (const userId of [U.salesDelhiA, U.accountsJodhpur, U.managerDelhi, U.purchaseJodhpur, U.formerStaff]) {
        await setActor(db, { userId });
        await expectDbError(db, () => db.query(SET_TASK, ['push_cleanup', true, REASON]), { code: '42501', message: /^not_authorized$/ });
      }
      // A Super Admin without the second sign-in step is refused as well.
      await setActor(db, { userId: U.adminJodhpur, aal: 'aal1' });
      await expectDbError(db, () => db.query(SET_TASK, ['push_cleanup', true, REASON]), { code: '42501', message: /^not_authorized$/ });
      for (const actor of [SERVICE, { userId: null }]) {
        await setActor(db, actor);
        await expectDbError(db, () => db.query(SET_TASK, ['push_cleanup', true, REASON]), { code: '42501', message: /permission denied/ });
      }
      await setActor(db, SUPER);
      const bad: unknown[][] = [
        ['push_cleanup', true, 'too short'], ['push_cleanup', true, ` ${' \t'.repeat(20)}`], ['push_cleanup', true, null],
        ['push_cleanup', true, 'x'.repeat(501)], ['push_cleanup', null, REASON], ['no_such_job', true, REASON], [null, true, REASON],
      ];
      for (const args of bad) {
        await expectDbError(db, () => db.query(SET_TASK, args), { code: '22023', message: /^invalid_input$/ });
      }
      await resetActor(db);
      expect(await enabledNames()).toEqual(HEALTH);
      expect(await taskAudits()).toHaveLength(before);
    });
  });
});

describe('a timer that is On but never ran', () => {
  it('On for 16 minutes without a run: one timer_late alert from the health job', async () => {
    await asOwner(db, async () => {
      await switchedOnAgo(16);
      expect(await health()).toBe(1);
      expect(await lateAlerts()).toEqual([{ oldest_minutes: 16 }]);
      expect(await health()).toBe(0);
    });
  });

  it('the watcher writes the same alert by itself; one row per hour for both', async () => {
    await asOwner(db, async () => {
      await switchedOnAgo(16);
      expect(await watch()).toBe(1);
      expect(await lateAlerts()).toEqual([{ oldest_minutes: 16 }]);
      expect(await watch()).toBe(0);
      expect(await health()).toBe(0);
      expect(await lateAlerts()).toHaveLength(1);
    });
  });

  it('no alert while On for 14 minutes, while Off, or just after a good run', async () => {
    await asOwner(db, async () => {
      await switchedOnAgo(14);
      expect([await health(), await watch()]).toEqual([0, 0]);
      await db.query(`update public.timer_settings set enabled_at = now() - interval '3 hours' where id`);
      await call(SERVICE, 'select public.timer_tick() as r');
      expect(await watch()).toBe(0);
    });
    await asOwner(db, async () => {
      await switchedOnAgo(16, 60);
      await call(SUPER, 'select public.admin_set_timer_enabled(false, $1) as r', [REASON]);
      expect([await health(), await watch()]).toEqual([0, 0]);
      expect(await lateAlerts()).toEqual([]);
    });
  });

  it('a timer that ran and then stopped is late from its last good run', async () => {
    await asOwner(db, async () => {
      await switchedOnAgo(300, 40);
      expect(await watch()).toBe(1);
      expect(await lateAlerts()).toEqual([{ oldest_minutes: 40 }]);
    });
  });

  it('switched On again after weeks Off: no false alarm from the old last run, and late again after 15 minutes', async () => {
    await asOwner(db, async () => {
      await switchedOnAgo(0, 30 * 24 * 60);
      expect([await health(), await watch()]).toEqual([0, 0]);
      await db.query(`update public.timer_settings set enabled_at = now() - interval '16 minutes' where id`);
      expect(await watch()).toBe(1);
      expect(await lateAlerts()).toEqual([{ oldest_minutes: 16 }]);
    });
  });

  it('enabled_at: set when the switch goes On, kept while it stays On, cleared when it goes Off', async () => {
    await asOwner(db, async () => {
      const at = async () => (await db.query<{ t: string | null; now: string }>(
        'select enabled_at::text as t, now()::text as now from public.timer_settings where id'))[0]!;
      expect((await at()).t).toBeNull();
      await call(SUPER, 'select public.admin_set_timer_enabled(true, $1) as r', [REASON]);
      const on = await at();
      expect(on.t).toBe(on.now);
      await db.query(`update public.timer_settings set enabled_at = now() - interval '1 hour' where id`);
      const earlier = (await at()).t;
      // Saving On again and the minute bookkeeping do not restart the clock.
      await call(SUPER, 'select public.admin_set_timer_enabled(true, $1) as r', [REASON]);
      await db.query('update public.timer_settings set last_dispatched_at = now() where id');
      expect((await at()).t).toBe(earlier);
      await call(SUPER, 'select public.admin_set_timer_enabled(false, $1) as r', [REASON]);
      expect((await at()).t).toBeNull();
      // Owner SQL follows the same rule (the switch trigger sets it, not only the command).
      await db.query('update public.timer_settings set enabled = true where id');
      expect((await at()).t).not.toBeNull();
    });
  });
});

describe('the watcher job', () => {
  it('no migration schedules it; the operator step makes it paused, every 15 minutes, and never changes an existing one', async () => {
    await asOwner(db, async () => {
      const [cron] = await db.query<{ has: boolean }>(`select to_regclass('cron.job') is not null as has`);
      if (!cron!.has) {
        await expectDbError(db, () => db.query('select authz.provision_timer_watch_job()'), { code: '55000', message: /pg_cron is not installed/ });
        // Stand-in for pg_cron inside this rolled-back transaction: the two functions the operator step calls.
        await db.exec(`
          create schema if not exists cron;
          create table cron.job (jobid bigint generated always as identity primary key, jobname text unique, schedule text, command text,
            active boolean not null default true);
          create function cron.schedule(job_name text, schedule text, command text) returns bigint language sql as
            $f$ insert into cron.job (jobname, schedule, command) values ($1, $2, $3) returning jobid $f$;
          create function cron.alter_job(job_id bigint, active boolean default null) returns void language sql as
            $f$ update cron.job set active = coalesce($2, cron.job.active) where jobid = $1 $f$;`);
      }
      const jobs = () => db.query<{ schedule: string; command: string; active: boolean }>(
        `select schedule, command, active from cron.job where jobname = 'crm-timer-watch'`);
      expect(await jobs()).toEqual([]);
      const provision = async () => (await db.query<{ r: unknown }>('select authz.provision_timer_watch_job() as r'))[0]!.r;
      expect(await provision()).toEqual([{ jobname: 'crm-timer-watch', schedule: '*/15 * * * *', active: false }]);
      expect(await jobs()).toEqual([{ schedule: '*/15 * * * *', command: 'select authz.timer_watch()', active: false }]);
      // The timer's own job is a separate operator step.
      expect(await db.query(`select 1 from cron.job where jobname = 'crm-timer'`)).toEqual([]);
      await db.query(`select cron.alter_job(j.jobid, active := true) from cron.job j where j.jobname = 'crm-timer-watch'`);
      await provision();
      expect((await jobs()).map((j) => j.active)).toEqual([true]);
    });
  });
});

describe('privileges', () => {
  it('only a signed-in person may call the new command; no API role may call the rest; fixed search_path everywhere', async () => {
    const rows = await db.query<{ name: string; anon: boolean; auth: boolean; svc: boolean; secdef: boolean; config: string[] | null }>(
      `select p.proname as name, has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth, has_function_privilege('service_role', p.oid, 'execute') as svc,
              p.prosecdef as secdef, p.proconfig as config
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname in ('authz', 'public') and p.proname in ('admin_set_timer_task_enabled', 'audit_timer_task_switch', 'timer_late_alert',
         'timer_watch', 'provision_timer_watch_job', 'timer_health', 'timer_task_register', 'timer_settings_touch')
       order by 1`);
    const closed = { anon: false, auth: false, svc: false, secdef: true, config: ['search_path=""'] };
    expect(rows).toEqual([
      { ...closed, name: 'admin_set_timer_task_enabled', auth: true },
      { ...closed, name: 'audit_timer_task_switch' },
      { ...closed, name: 'provision_timer_watch_job' },
      { ...closed, name: 'timer_health' },
      { ...closed, name: 'timer_late_alert' },
      { ...closed, name: 'timer_settings_touch', secdef: false },
      { ...closed, name: 'timer_task_register' },
      { ...closed, name: 'timer_watch' },
    ]);
  });
});
