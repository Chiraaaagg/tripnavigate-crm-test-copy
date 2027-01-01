import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isRealStackRequired } from '@/lib/config';
import { createRealtimeLinks, createRealtimeTokenSource, type RealtimeLinkStatus, type RealtimeTokenSource } from '@/modules/notices/realtime-link';
import { createRealStack, resolveRealStackEnv, sleep, type SignedIn } from '../helpers/real-stack';

/**
 * Speed plan A4: the bell's live link (src/modules/notices/realtime-link.ts)
 * against a REAL Realtime service, with real aal2 sessions, the real column
 * grants and the real row access of public.staff_notices.
 *
 * Only the CI job supabase-integration starts Realtime (START_REALTIME=1 for
 * scripts/ci/supabase-start.sh).
 *
 * Synthetic people made for this run only: two Accounts people (JDH). Notice
 * rows cannot be deleted, so no fixture person gets one; afterAll removes the
 * memberships and switches the two people off.
 *
 * Fails (never skips) when REQUIRE_REAL_STACK=1 and the stack or
 * TEST_DATABASE_URL is missing.
 */

const env = resolveRealStackEnv();
const stack = env ? createRealStack(env) : null;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function databaseUrl(): string | null {
  const url = process.env.TEST_DATABASE_URL?.trim();
  if (!url) {
    if (env && isRealStackRequired(process.env)) throw new Error('REQUIRE_REAL_STACK=1 but TEST_DATABASE_URL is missing');
    return null;
  }
  if (!LOCAL_HOSTS.has(new URL(url).hostname)) throw new Error('the live link test runs only against a local database');
  return url;
}
const dbUrl = env ? databaseUrl() : null;
const enabled = env !== null && dbUrl !== null;

interface Person extends SignedIn {
  id: string;
}

const runTag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const made: string[] = [];
let db: pg.Client;
let anna: Person;
let ben: Person;

async function createPerson(label: string): Promise<Person> {
  const email = `realtime-link.${label}.${runTag}@example.test`;
  const created = await stack!.admin().auth.admin.createUser({ email, password: env!.fixturePassword, email_confirm: true });
  if (created.error) throw created.error;
  const id = created.data.user!.id;
  made.push(id);
  await db.query(
    `insert into public.staff_profiles (user_id, display_name, work_email, status, activated_at)
     values ($1, $2, $3, 'active', now())`,
    [id, `Synthetic live link ${label}`, email],
  );
  await db.query(
    `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
     select $1, b.legal_entity_id, b.id, 'accounts', 'active'
     from public.branches b join public.legal_entities e on e.id = b.legal_entity_id
     where e.code = 'HOLIDAY_CHACHA' and b.code = 'JDH'`,
    [id],
  );
  const signedIn = await stack!.signInAal2(email, id);
  return { ...signedIn, id };
}

/** One new notice for this person, as the database owner. */
async function notify(userId: string): Promise<void> {
  const { rowCount } = await db.query(
    `insert into public.staff_notices (legal_entity_id, recipient_user_id, kind, priority, subject_kind, subject_id, dedup_key)
     select m.legal_entity_id, m.user_id, 'tally_exception', 'normal', 'tally_record', $2, $3
     from public.memberships m where m.user_id = $1`,
    [userId, randomUUID(), `realtime-link-${randomUUID()}`],
  );
  expect(rowCount, 'the synthetic notice was written').toBe(1);
}

const rowsOf = (userId: string) => ({ event: '*' as const, schema: 'public', table: 'staff_notices', filter: `recipient_user_id=eq.${userId}` });
const fixedToken = (person: Person, token: string, expiresInMs = 600_000) => createRealtimeTokenSource(person.id, async () => ({ ok: true, token, expiresInMs }));

/** The bell's link on this person's rows; counts the events that arrive. */
function openLink(userId: string, tokens: RealtimeTokenSource) {
  const statuses: RealtimeLinkStatus[] = [];
  const seen = { events: 0 };
  const links = createRealtimeLinks({
    supabaseUrl: env!.url,
    supabasePublishableKey: env!.publishableKey,
    tokens,
    // Short heartbeat: the library asks for its token on each one.
    realtime: { heartbeatIntervalMs: 2_000 },
  });
  const close = links.open({
    topic: `notices-${userId}`,
    bind: (channel) => {
      channel.on('postgres_changes', rowsOf(userId), () => {
        seen.events += 1;
      });
    },
    onStatus: (s) => statuses.push(s),
  });
  return { statuses, seen, close };
}

/** Joins with the plain library and returns the server's answer about the table subscription. */
async function rawAnswer(userId: string, token: string | null, timeoutMs: number): Promise<{ status: string; message: string } | null> {
  const client = createClient(env!.url, env!.publishableKey, { auth: { persistSession: false, autoRefreshToken: false } });
  let answer: { status: string; message: string } | null = null;
  if (token) await client.realtime.setAuth(token);
  client
    .channel(`raw-${randomUUID()}`)
    .on('system', {}, (m: { extension?: string; status?: string; message?: string }) => {
      if (m.extension === 'postgres_changes' || m.status === 'error') answer ??= { status: m.status ?? '', message: m.message ?? '' };
    })
    .on('postgres_changes', rowsOf(userId), () => undefined)
    .subscribe();
  const until = Date.now() + timeoutMs;
  while (answer === null && Date.now() < until) await sleep(100);
  await client.removeAllChannels();
  return answer;
}

describe.skipIf(!enabled)('the live link against a real Realtime service', () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: dbUrl! });
    await db.connect();
    const published = await db.query(
      `select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'staff_notices'`,
    );
    expect(published.rowCount, 'staff_notices is published for Realtime').toBe(1);
    anna = await createPerson('anna');
    ben = await createPerson('ben');
    // `supabase db reset` ran just before and restarts Realtime: wait until it serves table
    // subscriptions at all. The tests below keep their own short limits.
    const started = Date.now();
    let answer: Awaited<ReturnType<typeof rawAnswer>> = null;
    while (answer?.status !== 'ok' && Date.now() - started < 90_000) {
      answer = await rawAnswer(anna.id, anna.session.access_token, 15_000);
      if (answer?.status !== 'ok') await sleep(1_000);
    }
    expect(answer, 'Realtime serves table subscriptions').toMatchObject({ status: 'ok' });
    console.info(`Realtime ready after ${Date.now() - started} ms`);
  }, 180_000);

  afterAll(async () => {
    if (!db) return;
    await db.query('delete from public.memberships where user_id = any ($1::uuid[])', [made]);
    await db.query(
      `update public.staff_profiles set status = 'inactive', deactivated_at = now(), deactivation_reason = 'SYNTHETIC CI live link'
       where user_id = any ($1::uuid[]) and status = 'active'`,
      [made],
    );
    await db.end();
    await stack!.cleanup();
  });

  it('is confirmed within 10 s, delivers own rows only, and goes on after a token renewal', async () => {
    let token = anna.session.access_token;
    let life = 100_000; // renewed about 20 s from now
    const link = openLink(anna.id, createRealtimeTokenSource(anna.id, async () => ({ ok: true, token, expiresInMs: life })));
    const other = openLink(ben.id, fixedToken(ben, ben.session.access_token));
    try {
      await expect.poll(() => link.statuses, { timeout: 10_000 }).toEqual(['SUBSCRIBED']);
      await expect.poll(() => other.statuses, { timeout: 10_000 }).toEqual(['SUBSCRIBED']);
      await notify(anna.id);
      await expect.poll(() => link.seen.events, { timeout: 10_000 }).toBe(1);
      await notify(ben.id);
      await expect.poll(() => other.seen.events, { timeout: 10_000 }).toBe(1);
      expect(link.seen.events, 'nothing for another person’s notice').toBe(1);

      await sleep(1_100); // a new second, so the new token differs
      const renewed = await anna.client.auth.refreshSession();
      expect(renewed.error).toBeNull();
      expect(renewed.data.session!.access_token).not.toBe(token);
      token = renewed.data.session!.access_token;
      life = 600_000;
      await expect.poll(() => link.statuses, { timeout: 40_000 }).toEqual(['SUBSCRIBED', 'SUBSCRIBED']);
      await notify(anna.id);
      await expect.poll(() => link.seen.events, { timeout: 10_000 }).toBe(2);
    } finally {
      link.close();
      other.close();
    }
  });

  it('the old fault: a join without a staff token is refused in a system message', async () => {
    const answer = await rawAnswer(anna.id, null, 15_000);
    console.info(`Realtime refused the join without a token: ${JSON.stringify(answer)}`);
    // Any other error must not pass for this one.
    expect(answer).toMatchObject({ status: 'error', message: expect.stringContaining('invalid column for filter') });
  });

  it('a token of another person never counts as live, and the server sends that person nothing', async () => {
    // Signed in as Ben, page opened for Anna: the link's own check.
    const wrong = openLink(anna.id, fixedToken(anna, ben.session.access_token));
    // The same without that check: row access on the server still holds.
    const unchecked = openLink(anna.id, { get: async () => ben.session.access_token });
    const control = openLink(anna.id, fixedToken(anna, (await stack!.currentSession(anna.client)).access_token));
    try {
      await expect.poll(() => wrong.statuses, { timeout: 10_000 }).toEqual(['CHANNEL_ERROR']);
      await expect.poll(() => control.statuses, { timeout: 10_000 }).toEqual(['SUBSCRIBED']);
      // It must be up, or "0 events" below would prove nothing.
      await expect.poll(() => unchecked.statuses, { timeout: 10_000 }).toEqual(['SUBSCRIBED']);
      await notify(anna.id);
      await expect.poll(() => control.seen.events, { timeout: 10_000 }).toBe(1);
      await sleep(2_000);
      expect(unchecked.seen.events).toBe(0);
      expect(unchecked.statuses).toEqual(['SUBSCRIBED']);
      expect(wrong.seen.events).toBe(0);
      expect(wrong.statuses).toEqual(['CHANNEL_ERROR']);
    } finally {
      wrong.close();
      unchecked.close();
      control.close();
    }
  });

  // Last: Ben stays switched off.
  it('a person who is deactivated while the link is open gets no more events', async () => {
    const link = openLink(ben.id, fixedToken(ben, ben.session.access_token));
    const control = openLink(anna.id, fixedToken(anna, (await stack!.currentSession(anna.client)).access_token));
    try {
      await expect.poll(() => link.statuses, { timeout: 10_000 }).toEqual(['SUBSCRIBED']);
      await expect.poll(() => control.statuses, { timeout: 10_000 }).toEqual(['SUBSCRIBED']);
      await notify(ben.id);
      await expect.poll(() => link.seen.events, { timeout: 10_000 }).toBe(1);
      await db.query(
        `update public.staff_profiles set status = 'inactive', deactivated_at = now(), deactivation_reason = 'SYNTHETIC CI live link' where user_id = $1`,
        [ben.id],
      );
      await notify(ben.id);
      // Written after Ben's notice: once this one arrives, his would have arrived too.
      await notify(anna.id);
      await expect.poll(() => control.seen.events, { timeout: 10_000 }).toBe(1);
      await sleep(2_000);
      expect(link.seen.events).toBe(1);
    } finally {
      link.close();
      control.close();
    }
  });
});
