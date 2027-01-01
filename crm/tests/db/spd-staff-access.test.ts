import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ACC2_FIXTURE_USERS as A2,
  type Actor,
  FIXTURE_USERS as U,
  type TestDb,
  activateAcc2People,
  amrAt,
  asOwner,
  createTestDb,
  expectDbError,
  insertFactor,
  insertSession,
  resetActor,
  setActor,
} from '../helpers/db';

/**
 * Speed work part B: public.my_staff_access() (20270101000100) gives in one call
 * what the access check read in eight: my_session_status() and seven table
 * reads. The eight reads are kept here as they were in
 * src/modules/identity/server/session.ts, and both are compared for every
 * synthetic person. Then: refused at the very next call after sign-out,
 * deactivation, role removal and an expired session.
 *
 * Each scenario is one rolled-back transaction, so the same token is used
 * before and after the change, as an open browser tab would.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const LISTS = ['memberships', 'branches', 'legalEntities', 'roles', 'rolePermissions', 'accessGrants'] as const;
type ListName = (typeof LISTS)[number];
type Row = Record<string, unknown>;
type Access = { userId: string | null; session: Row & { state: string } } & { profile?: Row | null } & Partial<Record<ListName, Row[]>>;

async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  const rows = await db.query<{ r: T }>(sql, params);
  return rows[0]!.r;
}

/** The one call. */
const myAccess = () => one<Access>('select public.my_staff_access() as r');

/** One former table read: a separate statement under the person's own row rules. */
const read = (select: string, params: unknown[] = []) =>
  one<Row[]>(`select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as r from (${select}) t`, params);

/** The eight former calls, with the same columns and filters. */
async function eightCalls(userId: string): Promise<Access> {
  const session = await one<Access['session']>('select public.my_session_status() as r');
  const profile = await read('select display_name, work_email, status from public.staff_profiles where user_id = $1', [userId]);
  return {
    userId,
    session,
    profile: profile[0] ?? null,
    memberships: await read(
      `select legal_entity_id, branch_id, role_code from public.memberships where user_id = $1 and status = 'active'`, [userId]),
    branches: await read('select id, name, is_head_office from public.branches'),
    legalEntities: await read('select id, legal_name from public.legal_entities'),
    roles: await read('select code, name from public.roles'),
    rolePermissions: await read('select role_code, permission_code, scope from public.role_permissions'),
    accessGrants: await read(
      `select permission_code, legal_entity_id, branch_id, starts_at, expires_at from public.access_grants
       where user_id = $1 and revoked_at is null`, [userId]),
  };
}

/** Neither version promises an order of rows; compare them sorted. */
function sorted(access: Access): Access {
  const out = { ...access };
  const key = (row: Row) => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));
  for (const list of LISTS) {
    const rows = out[list];
    if (rows) out[list] = [...rows].sort((a, b) => key(a).localeCompare(key(b)));
  }
  return out;
}

/** The answer for a person who may not work: the decision and nothing else. */
async function expectRefused(state: string): Promise<void> {
  const access = await myAccess();
  expect(access.session.state).toBe(state);
  expect(Object.keys(access).sort()).toEqual(['session', 'userId']);
}

async function expectAllowed(): Promise<Access> {
  const access = await myAccess();
  expect(access.session.state).toBe('ok');
  return access;
}

/** Runs one change as the database owner. */
async function owner(sql: string, params: unknown[] = []): Promise<void> {
  await resetActor(db);
  await db.query(sql, params);
}

/** Branch codes are unique across the two fixture companies. */
async function addRole(userId: string, branch: string, role: string): Promise<void> {
  await owner(
    `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
     select $1, b.legal_entity_id, b.id, $3, 'active' from public.branches b where b.code = $2`,
    [userId, branch, role],
  );
}

/** The second synthetic company is disabled in the fixtures, so its person has no access until this. */
const setCompanyB = (status: 'enabled' | 'disabled') =>
  owner(`update public.legal_entities set status = $1 where code = 'SYNTHETIC_B'`, [status]);

/** One call and the eight calls agree for this request, and the state is the expected one. */
async function expectSame(actor: Actor & { userId: string }, state: string): Promise<Access> {
  await setActor(db, actor);
  const now = await myAccess();
  const before = await eightCalls(actor.userId);
  expect(now.userId).toBe(actor.userId);
  expect(now.session).toEqual(before.session);
  expect(now.session.state).toBe(state);
  if (state === 'ok') expect(sorted(now)).toEqual(sorted(before));
  else await expectRefused(state);
  return now;
}

describe('one call equals the eight calls', () => {
  it('for every synthetic person, in every state', async () => {
    await asOwner(db, async () => {
      await activateAcc2People(db);
      // One more person with two roles (Sales in Delhi, Super Admin in Jodhpur).
      await addRole(U.salesDelhiB, 'JDH', 'super_admin');

      const states: Record<string, string> = {};
      for (const [name, userId] of Object.entries({ ...U, ...A2 })) {
        await setActor(db, { userId });
        const now = await myAccess();
        const before = await eightCalls(userId);
        states[name] = now.session.state;
        expect(now.userId, name).toBe(userId);
        expect(now.session, name).toEqual(before.session);
        if (now.session.state === 'ok') expect(sorted(now), name).toEqual(sorted(before));
        else await expectRefused(before.session.state);
      }
      expect(states).toMatchObject({
        salesDelhiA: 'ok', salesDelhiB: 'ok', purchaseJodhpur: 'ok', managerDelhi: 'ok', accountsJodhpur: 'ok',
        adminJodhpur: 'ok', visaJodhpur: 'ok', flightJodhpur: 'ok', managerFlightDelhi: 'ok',
        formerStaff: 'inactive', movedStaff: 'no_membership', invitedStaff: 'onboarding_incomplete',
        // Their company is disabled in the fixtures.
        salesEntityB: 'no_membership',
      });
    });
  });

  it('the comparison has something to compare: roles, grants and the limits of the row rules', async () => {
    await asOwner(db, async () => {
      await activateAcc2People(db);
      await setActor(db, { userId: A2.managerFlightDelhi });
      expect((await expectAllowed()).memberships!.map((m) => m.role_code).sort()).toEqual(['flight', 'manager']);

      await setActor(db, { userId: U.accountsJodhpur });
      const accounts = await expectAllowed();
      expect(accounts.accessGrants!.length).toBeGreaterThan(0);
      expect(accounts.rolePermissions!.length).toBeGreaterThan(0);

      // An administrator may read other people's rows; the answer holds only their own.
      await setActor(db, { userId: U.adminJodhpur });
      const admin = await expectAllowed();
      const readable = await read('select user_id from public.memberships');
      expect(readable.length).toBeGreaterThan(1);
      expect(admin.memberships).toHaveLength(1);
      expect(admin.accessGrants).toHaveLength(0);

      // Another company: its own entity and branches only.
      await setCompanyB('enabled');
      const entityB = await expectSame({ userId: U.salesEntityB }, 'ok');
      const mine = entityB.memberships![0]!;
      expect(entityB.legalEntities!.map((e) => e.id)).toEqual([mine.legal_entity_id]);
      expect(entityB.branches!.map((b) => b.id)).toContain(mine.branch_id);
      const everyBranch = await (async () => {
        await resetActor(db);
        return read('select id from public.branches');
      })();
      expect(entityB.branches!.length).toBeLessThan(everyBranch.length);
    });
  });

  it('with the recovery details', async () => {
    await asOwner(db, async () => {
      await setActor(db, { userId: U.adminJodhpur });
      await db.query(`select public.begin_mfa_recovery($1, 'Lost phone, verified by callback')`, [U.salesDelhiA]);
      await setActor(db, { userId: U.salesDelhiA, amr: amrAt(-2) });
      const access = await myAccess();
      expect(access.session).toEqual(await one('select public.my_session_status() as r'));
      expect(access.session.recovery).toBeDefined();
      await expectRefused('recovery_pending');
    });
  });
});

describe('one call equals the eight calls in the less common cases', () => {
  it('a person in two companies, one of them switched off', async () => {
    await asOwner(db, async () => {
      await addRole(U.salesDelhiA, 'SB1', 'sales');
      const off = await expectSame({ userId: U.salesDelhiA }, 'ok');
      // Their own membership rows stay readable; the switched-off company and its branch do not.
      expect(off.memberships).toHaveLength(2);
      expect(off.legalEntities).toHaveLength(1);
      await setCompanyB('enabled');
      const on = await expectSame({ userId: U.salesDelhiA }, 'ok');
      expect(on.legalEntities).toHaveLength(2);
      expect(on.branches!.length).toBe(off.branches!.length + 1);
    });
  });

  it('a person in two branches, one of them disabled; then both', async () => {
    await asOwner(db, async () => {
      await addRole(U.salesDelhiA, 'AMD', 'sales');
      await owner(`update public.branches set status = 'disabled' where code = 'AMD'`);
      expect((await expectSame({ userId: U.salesDelhiA }, 'ok')).memberships).toHaveLength(2);
      await owner(`update public.branches set status = 'disabled' where code = 'DEL'`);
      await expectSame({ userId: U.salesDelhiA }, 'no_membership');
    });
  });

  it('a grant that starts tomorrow is in both answers with its dates (the app leaves it out)', async () => {
    await asOwner(db, async () => {
      await owner(
        `insert into public.access_grants (user_id, permission_code, legal_entity_id, reason, granted_by, starts_at, expires_at)
         select $1, 'deal.read', e.id, 'SYNTHETIC test: starts tomorrow', $2, now() + interval '1 day', now() + interval '2 days'
         from public.legal_entities e where e.code = 'HOLIDAY_CHACHA'`, [U.salesDelhiA, U.adminJodhpur]);
      const { accessGrants } = await expectSame({ userId: U.salesDelhiA }, 'ok');
      expect(accessGrants).toHaveLength(1);
      expect(Date.parse(accessGrants![0]!.starts_at as string)).toBeGreaterThan(Date.now());
    });
  });

  it('after a completed recovery: the approved authenticator works, another one does not', async () => {
    await asOwner(db, async () => {
      const userId = U.salesDelhiA;
      const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
      const asService = () => setActor(db, { userId: null, role: 'service_role' });

      await setActor(db, { userId: U.adminJodhpur });
      const { caseId } = await one<{ caseId: string }>(
        `select public.begin_mfa_recovery($1, 'Lost phone, verified by callback') as r`, [userId]);
      await asService();
      await db.query('select public.record_mfa_recovery_provider_result($1, true, null)', [caseId]);
      // The provider step finished an hour ago; the new authenticator was added after it.
      await owner(
        `update public.mfa_recovery_cases set opened_at = opened_at - interval '1 hour',
           provider_completed_at = provider_completed_at - interval '1 hour' where id = $1`, [caseId]);
      await owner(
        `update public.staff_security_state set sessions_valid_after = sessions_valid_after - interval '1 hour' where user_id = $1`, [userId]);
      const approved = await insertFactor(db, { userId, createdAt: ago(3000) });
      const approvedSession = await insertSession(db, { userId, factorId: approved });
      await setActor(db, { userId, amr: amrAt(2700), sessionId: approvedSession });
      const { confirmation_code: code } = await one<{ confirmation_code: string }>('select public.register_my_recovery_factor() as r');
      await setActor(db, { userId: U.adminJodhpur });
      const done = await one<{ status: string }>(
        `select public.confirm_mfa_recovery($1, 'SYNTHETIC_TEST_CALLBACK', $2, 'callback on file number') as r`, [caseId, code]);
      expect(done.status).toBe('completed');
      await asService();
      await db.query('select public.record_mfa_recovery_cleanup_result($1, true, null)', [caseId]);

      await expectSame({ userId, amr: amrAt(-2), sessionId: approvedSession }, 'ok');
      await resetActor(db);
      const unapproved = await insertFactor(db, { userId });
      const unapprovedSession = await insertSession(db, { userId, factorId: unapproved });
      await expectSame({ userId, amr: amrAt(-2), sessionId: unapprovedSession }, 'session_expired');
      await expectSame({ userId, amr: amrAt(-2) }, 'session_expired');
    });
  });

  it('a signed-in account without a staff profile', async () => {
    await asOwner(db, async () => {
      await expectSame({ userId: 'a0000000-0000-4000-8000-0000000000ff' }, 'no_membership');
    });
  });

  it('a signed-in token that names no person', async () => {
    await asOwner(db, async () => {
      await resetActor(db);
      await db.query(`select set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ role: 'authenticated', aal: 'aal2', amr: amrAt(60) }),
      ]);
      await db.exec('set local role authenticated');
      const access = await myAccess();
      expect(access.userId).toBeNull();
      expect(access.session).toEqual(await one('select public.my_session_status() as r'));
      await expectRefused('no_session');
    });
  });

  it('memberships come oldest first, and by id when added together', async () => {
    await asOwner(db, async () => {
      await owner(
        `insert into public.memberships (id, user_id, legal_entity_id, branch_id, role_code, status, created_at)
         select v.id::uuid, $1, b.legal_entity_id, b.id, v.role, 'active', now() + v.age::interval
         from (values ('f0000000-0000-4000-8000-000000000001', 'JDH', 'manager', '1 day'),
                      ('10000000-0000-4000-8000-000000000001', 'AMD', 'accounts', '1 day'),
                      ('20000000-0000-4000-8000-000000000001', 'AMD', 'manager', '-900 days')) as v(id, branch, role, age)
         join public.branches b on b.code = v.branch`, [U.salesDelhiA]);
      const { memberships } = await expectSame({ userId: U.salesDelhiA }, 'ok');
      expect(memberships!.map((m) => m.role_code)).toEqual(['manager', 'sales', 'accounts', 'manager']);
    });
  });
});

describe('refused at the very next call', () => {
  it('after "sign out of all devices"; a new sign-in works again', async () => {
    await asOwner(db, async () => {
      await setActor(db, { userId: U.salesDelhiA });
      await expectAllowed();
      await db.query('select public.revoke_my_sessions()');
      await expectRefused('session_revoked');
      await setActor(db, { userId: U.salesDelhiA, amr: amrAt(-2) });
      await expectAllowed();
    });
  });

  it('after deactivation', async () => {
    await asOwner(db, async () => {
      await setActor(db, { userId: U.salesDelhiB });
      await expectAllowed();
      await setActor(db, { userId: U.adminJodhpur });
      await db.query(`select public.deactivate_staff_member($1, 'left the company (test)')`, [U.salesDelhiB]);
      await setActor(db, { userId: U.salesDelhiB });
      await expectRefused('inactive');
    });
  });

  it('after the only role is removed; with two roles, only the removed one is gone', async () => {
    await asOwner(db, async () => {
      const removeRole = async (role: string) => {
        await owner(
          `update public.memberships set status = 'inactive', deactivated_at = now() where user_id = $1 and role_code = $2`,
          [U.salesDelhiB, role]);
        await setActor(db, { userId: U.salesDelhiB });
      };
      await addRole(U.salesDelhiB, 'JDH', 'super_admin');
      await setActor(db, { userId: U.salesDelhiB });
      expect((await expectAllowed()).memberships!.map((m) => m.role_code).sort()).toEqual(['sales', 'super_admin']);
      await removeRole('super_admin');
      expect((await expectAllowed()).memberships!.map((m) => m.role_code)).toEqual(['sales']);
      await removeRole('sales');
      await expectRefused('no_membership');
    });
  });

  it('after the company is switched off', async () => {
    await asOwner(db, async () => {
      await setCompanyB('enabled');
      await setActor(db, { userId: U.salesEntityB });
      await expectAllowed();
      await setCompanyB('disabled');
      await setActor(db, { userId: U.salesEntityB });
      await expectRefused('no_membership');
    });
  });

  it('a revoked grant is gone', async () => {
    await asOwner(db, async () => {
      await setActor(db, { userId: U.accountsJodhpur });
      const before = (await expectAllowed()).accessGrants!.length;
      expect(before).toBeGreaterThan(0);
      await owner(
        `update public.access_grants set revoked_at = now(), revoked_by = $2, revocation_reason = 'test: revoked'
         where user_id = $1 and revoked_at is null`, [U.accountsJodhpur, U.adminJodhpur]);
      await setActor(db, { userId: U.accountsJodhpur });
      expect((await expectAllowed()).accessGrants).toEqual([]);
    });
  });

  it('when the session is too old, has no sign-in time, or has no second step', async () => {
    await asOwner(db, async () => {
      const maxAge = await one<number>('select session_max_age_seconds as r from public.security_policy where id');
      const cases: Array<[Actor, string]> = [
        [{ userId: U.salesDelhiA, amr: amrAt(maxAge + 5) }, 'session_expired'],
        [{ userId: U.salesDelhiA, amr: null }, 'session_expired'],
        [{ userId: U.salesDelhiA, aal: 'aal1' }, 'mfa_required'],
      ];
      for (const [actor, state] of cases) {
        await setActor(db, actor);
        await expectRefused(state);
      }
    });
  });
});

describe('who may call it, and how it runs', () => {
  it('signed-in people only', async () => {
    await asOwner(db, async () => {
      for (const actor of [{ userId: null }, { userId: null, role: 'service_role' }] as Actor[]) {
        await setActor(db, actor);
        await expectDbError(db, () => myAccess(), { code: '42501' });
      }
    });
  });

  it('runs with the rights of the caller, changes nothing and takes no argument', async () => {
    const rows = await db.query(
      `select p.prosecdef as definer, p.provolatile::text as volatility, p.proconfig as config, p.pronargs::int as args
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'my_staff_access'`);
    expect(rows).toEqual([{ definer: false, volatility: 's', config: ['search_path=""'], args: 0 }]);
  });
});
