import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { type Browser, type BrowserContext, expect, type Page, type Request, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { enrolTotpViaUi, signInViaUi } from '../helpers/browser-journey';
import {
  configured as bookingConfigured,
  db,
  ENTITY_ID,
  fillCustomer,
  footerSettled,
  loadFixture,
  newDeal,
  Recorder,
  requestedFile,
  requestSummary,
  restoreSwitch,
  type SeenRequest,
  signInKeepSecret,
  sleep,
  startBooking,
  storedHotels,
  storedNames,
  TRIP,
  watchRequests,
} from './booking-reliability-support';
import {
  approveBooking,
  bookingWithTrip,
  configured as desksConfigured,
  dayFromToday,
  FLIGHT,
  freshDeal,
  HOTEL,
  prepareUsers,
  q,
  restoreSwitches3,
  saveSwitches3,
  signIn,
  stamp,
  switchesOn3,
  type UserKey,
  USERS,
} from './acc3-real-support';

/**
 * Speed work of 1 January 2027: the same staff actions, measured before and
 * after. MEASUREMENT ONLY. The file runs UNCHANGED on the live code and on the
 * joined speed branch, so it uses only screens, words and tables that both
 * have. It never fails on a count or a time. It fails when an action did not
 * really happen (the database and the screen are both checked).
 *
 * Real local Supabase stack, production build, synthetic people and Deals.
 * Runs only when targeted.yml names this file (JOURNEY_FILES).
 *
 * HOW ONE ACTION IS MEASURED
 *   Each action runs RUNS times. The first is a warm-up and is left out of the
 *   median and the slowest (the JSON keeps it, marked).
 *   Before: the page is quiet (no request open, none for IDLE_MS).
 *   Time: taken inside the browser, from the click (or the last key typed) to
 *   the first frame that shows the new content. A passenger saves by itself
 *   0.7 s after the last key, on both versions, and that wait is in the time.
 *   Counts: until the page is quiet again. "AtContent" is what had finished
 *   when the content was on screen; the rest is follow-up work of the action
 *   (menu numbers that stream in, menu links fetched ahead).
 *
 * HOW DATABASE CALLS ARE COUNTED
 *   pg_stat_statements, top-level statements of the Data API roles only. Auth,
 *   Storage and this file's own checks use other roles and are not in it.
 *   - calls: the set_config line the Data API runs once per request, also for
 *     a request that is then refused;
 *   - answered: the main statement of each request that did not fail. Equal to
 *     `calls` unless something was refused;
 *   - a function called inside a function is part of its caller, never a call;
 *   - dbMs: working time of all those statements added up. Calls that ran at
 *     the same time are added, so it can be more than the time on the clock.
 *
 *   - byName (JSON) and the SPD-DETAIL lines: the same numbers per function or
 *     table, statements inside a function included, with `blocks`: the 8 kB
 *     database pages it touched, found in memory or not.
 *   Time is clock time of the statement, so it also holds waiting for the
 *   processor or for a lock. Blocks do not grow while a statement waits. Same
 *   calls and blocks with more ms: it waited. More blocks: it did more work,
 *   which can also be a fresh database connection that loads its catalogue and
 *   plans first. Blocks do not show work that only calculates.
 *
 * HOW ACCESS-CHECK CALLS ARE COUNTED
 *   Older code: one check is my_session_status plus seven table reads, 8 calls.
 *   Newer code: one check is my_staff_access, 1 call (it runs
 *   my_session_status inside, which is not a call of its own).
 *   accessChecks = complete sets of the eight + my_staff_access calls, and
 *   accessCalls = 8 x complete sets + my_staff_access calls. A name that a
 *   version does not have counts 0. Access calls are included in `calls`.
 *
 * KEPT OUT OF THE WINDOWS
 *   Notices reads and live link tokens are held in the browser, never answered
 *   and never sent to the server; `held` counts them. They are not refused,
 *   because the newer code answers a refused token with a refresh of the Deals
 *   page one second later and the older code does not. Held, both versions wait
 *   10 s for the link before they refresh by themselves, and every window on
 *   those pages should end before that. `lateGets` counts page reads after the
 *   content was on screen: more than 0 means a refresh got in.
 *   Only one page is open at any time.
 *
 * LEFT OUT, ON PURPOSE
 *   - Idle tabs (visible and hidden). This CI job runs without Realtime, so a
 *     tab can only show the "live link down" case, and a headless page does
 *     not become hidden in a dependable way.
 *   - "Extra wait at N ms per call in a row". pg_stat_statements has no order
 *     and no overlap, so calls that wait for each other cannot be counted.
 *
 * Output: one console line per action starting with SPD-MEASURE, one more per
 * save starting with SPD-DETAIL, and
 * test-results/real-journey/spd-before-after.json with every single run.
 */

const FILE = 'spd-before-after.real.e2e.ts';
const requested = requestedFile(FILE);
const configured = bookingConfigured && desksConfigured;
const BRANCH = process.env.GITHUB_REF_NAME ?? 'unknown';
const COMMIT = process.env.GITHUB_SHA ?? 'unknown';
const OUT_DIR = 'test-results/real-journey';
const OUT_FILE = `${OUT_DIR}/spd-before-after.json`;
/** Runs per action, the warm-up included. */
const RUNS = 6;
const IDLE_MS = 1_000;
const SHOWN_TIMEOUT_MS = 30_000;

// No trace and no video: both slow the page that is being timed.
test.use({ trace: 'off', screenshot: 'only-on-failure', video: 'off', actionTimeout: 20_000, navigationTimeout: 45_000 });

// ---------------------------------------------------------------------------
// Database counters
// ---------------------------------------------------------------------------

const DATA_API_ROLES = ['authenticator', 'authenticated', 'anon', 'service_role'];
const ACCESS_SET = ['my_session_status', 'staff_profiles', 'memberships', 'branches', 'legal_entities', 'roles', 'role_permissions', 'access_grants'] as const;
const ACCESS_ONE = 'my_staff_access';

interface Counter {
  query: string;
  calls: number;
  ms: number;
  blocks: number;
}
type Counters = Map<string, Counter>;

async function readCounters(): Promise<Counters> {
  return db(async (c) => {
    const { rows } = await c.query<{ id: string; query: string; calls: string; ms: string; blocks: string }>(
      `select r.rolname || ':' || s.queryid::text as id, s.query, s.calls::text as calls, s.total_exec_time::text as ms,
              (s.shared_blks_hit + s.shared_blks_read)::text as blocks
         from extensions.pg_stat_statements s join pg_roles r on r.oid = s.userid
        where s.toplevel and r.rolname = any($1::text[]) and s.dbid = (select oid from pg_database where datname = current_database())`,
      [DATA_API_ROLES],
    );
    return new Map(rows.map((r) => [r.id, { query: r.query, calls: Number(r.calls), ms: Number(r.ms), blocks: Number(r.blocks) }]));
  });
}

interface Share {
  calls: number;
  ms: number;
  blocks: number;
}
/** Names for the statements that are not a request of their own. */
const SET_UP_LINE = '(set_config line)';
const OTHER = '(begin, commit, other)';

interface DbWork {
  calls: number;
  answered: number;
  accessChecks: number;
  accessCalls: number;
  dbMs: number;
  blocks: number;
  byName: Record<string, Share>;
}

function dbWork(before: Counters, after: Counters): DbWork {
  let calls = 0;
  let answered = 0;
  let dbMs = 0;
  let blocks = 0;
  const byName: Record<string, Share> = {};
  for (const [id, now] of after) {
    const was = before.get(id);
    const n = now.calls - (was?.calls ?? 0);
    if (n <= 0) continue;
    const ms = now.ms - (was?.ms ?? 0);
    const touched = now.blocks - (was?.blocks ?? 0);
    dbMs += ms;
    blocks += touched;
    let name = OTHER;
    if (/pgrst_source/i.test(now.query)) {
      // The function or table the request names first: "public"."booking_form_get"( ... ), "public"."branches"."id" ...
      name = /"public"\."([a-z0-9_]+)"/.exec(now.query)?.[1] ?? 'other';
      answered += n;
    } else if (/set_config\s*\(/i.test(now.query)) {
      calls += n;
      name = SET_UP_LINE;
    }
    const share = (byName[name] ??= { calls: 0, ms: 0, blocks: 0 });
    share.calls += n;
    share.ms += ms;
    share.blocks += touched;
  }
  for (const share of Object.values(byName)) share.ms = Math.round(share.ms * 10) / 10;
  const sets = Math.min(...ACCESS_SET.map((name) => byName[name]?.calls ?? 0));
  const single = byName[ACCESS_ONE]?.calls ?? 0;
  return { calls, answered, accessChecks: sets + single, accessCalls: sets * ACCESS_SET.length + single, dbMs: Math.round(dbMs * 10) / 10, blocks, byName };
}

// ---------------------------------------------------------------------------
// The page under measurement
// ---------------------------------------------------------------------------

interface Watched {
  page: Page;
  seen: SeenRequest[];
  open: Set<Request>;
  lastActivity: number;
  held: number;
}

const BACKGROUND = /\/api\/(notices|realtime-token)(\?|$)/;
const isBackground = (r: SeenRequest) => /^\/api\/(notices|realtime-token)$/.test(r.path);

const heading = (page: Page, text: string) => page.locator('main h1').filter({ hasText: text }).first();

/** Keeps background traffic out of this context and watches every request of its page. Opens a fresh document at the end. */
async function watchPage(context: BrowserContext, page: Page): Promise<Watched> {
  const w: Watched = { page, seen: watchRequests(page), open: new Set(), lastActivity: Date.now(), held: 0 };
  await context.route(BACKGROUND, () => {
    w.held += 1;
  });
  // The page believes its live link is open; nothing ever answers.
  await context.routeWebSocket(/\/realtime\//, () => undefined);
  page.on('request', (r) => {
    if (BACKGROUND.test(r.url())) return;
    w.open.add(r);
    w.lastActivity = Date.now();
  });
  const ended = (r: Request) => {
    if (w.open.delete(r)) w.lastActivity = Date.now();
  };
  page.on('requestfinished', ended);
  page.on('requestfailed', ended);
  // The page from the sign-in opened its link before the lines above.
  await page.goto('/app');
  await expect(heading(page, 'Welcome')).toBeVisible();
  await quiet(w);
  return w;
}

/** Waits until no request is open and none started or ended for IDLE_MS. False when that did not happen in 15 s. */
async function quiet(w: Watched): Promise<boolean> {
  const from = Date.now();
  while (Date.now() - from < 15_000) {
    if (w.open.size === 0 && Date.now() - Math.max(from, w.lastActivity) >= IDLE_MS) return true;
    await sleep(25);
  }
  return false;
}

/** A move inside the app (no document load), like a click on a link. */
async function go(page: Page, href: string) {
  await page.evaluate((to) => (window as unknown as { next: { router: { push: (href: string) => void } } }).next.router.push(to), href);
  await expect.poll(() => new URL(page.url()).pathname + new URL(page.url()).search).toBe(href);
}

/** One thing that must be true on screen: a visible element (with this text), or none when `gone`. */
interface Sight {
  selector: string;
  text?: string;
  gone?: boolean;
}

/**
 * Starts the clock inside the page: from the last `startOn` event to the first
 * frame in which every sight of each stage was true, stage after stage.
 */
async function startClock(page: Page, startOn: 'click' | 'keydown', stages: Sight[][]) {
  await page.evaluate(
    ({ startOn: event, stages: list }) => {
      const holds = (s: { selector: string; text?: string; gone?: boolean }) => {
        const found = [...document.querySelectorAll(s.selector)].some(
          (el) => el.getClientRects().length > 0 && (s.text === undefined || (el.textContent ?? '').replace(/\s+/g, ' ').includes(s.text)),
        );
        return s.gone ? !found : found;
      };
      (window as unknown as { __spdClock: Promise<number> }).__spdClock = new Promise<number>((resolve) => {
        let startedAt = 0;
        let stage = 0;
        const onStart = () => {
          startedAt = performance.now();
        };
        document.addEventListener(event, onStart, true);
        const tick = () => {
          while (startedAt > 0 && stage < list.length && list[stage]!.every(holds)) stage += 1;
          if (stage < list.length) {
            requestAnimationFrame(tick);
            return;
          }
          document.removeEventListener(event, onStart, true);
          resolve(performance.now() - startedAt);
        };
        requestAnimationFrame(tick);
      });
    },
    { startOn, stages },
  );
}

async function readClock(page: Page, action: string): Promise<number> {
  const shown = page.evaluate(() => (window as unknown as { __spdClock: Promise<number> }).__spdClock);
  // When the wait below gives up first, this answer comes late or never: nobody listens to it any more.
  shown.catch(() => undefined);
  const late = sleep(SHOWN_TIMEOUT_MS).then(() => null);
  const ms = await Promise.race([shown, late]);
  if (ms === null) throw new Error(`${action}: the new content was not on screen within ${SHOWN_TIMEOUT_MS} ms`);
  return Math.round(ms);
}

// ---------------------------------------------------------------------------
// One action, RUNS times
// ---------------------------------------------------------------------------

interface Run {
  warmUp: boolean;
  shownMs: number;
  total: DbWork;
  atContent: DbWork;
  requests: { action: number; page: number; prefetch: number; other: number };
  requestsAtContent: number;
  lateGets: number;
  held: number;
  windowMs: number;
  /** False: the page never became quiet, so the counts may miss or hold something. */
  wentQuiet: boolean;
  detail: string[];
}

interface Action {
  name: string;
  startOn?: 'click' | 'keydown';
  /** Also prints the SPD-DETAIL line: calls, time and blocks per function or table. */
  detail?: boolean;
  /** Brings the page to the place where the action starts. Not measured. */
  prepare: (run: number) => Promise<void>;
  /** The click or the typing. */
  act: (run: number) => Promise<void>;
  /** What is on screen when the person has the new content. */
  shown: (run: number) => Sight[][];
  /** Throws unless the action really happened. Not measured. */
  proof: (run: number) => Promise<void>;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : Math.round(((s[mid - 1]! + s[mid]!) / 2) * 10) / 10;
};
const spread = (xs: number[]) => ({ median: median(xs), slowest: Math.max(...xs) });

/** Median calls, time and blocks per function or table over the kept runs (0 in a run without it), most time first. */
function detailLine(action: string, kept: Run[]): string {
  const names = [...new Set(kept.flatMap((r) => Object.keys(r.total.byName)))];
  const rows = names.map((name) => {
    const of = (key: keyof Share) => median(kept.map((r) => r.total.byName[name]?.[key] ?? 0));
    return { name, calls: of('calls'), ms: of('ms'), blocks: of('blocks') };
  });
  rows.sort((a, b) => b.ms - a.ms);
  const all = `all: ${median(kept.map((r) => r.total.dbMs))} ms, ${median(kept.map((r) => r.total.blocks))} blocks`;
  return `SPD-DETAIL ${BRANCH} | ${action} | ${[all, ...rows.map((r) => `${r.name}: ${r.calls}, ${r.ms} ms, ${r.blocks} blocks`)].join('; ')}`;
}

/** Adds one action to the JSON file. Playwright empties the folder at the start of a run, so the file is always of this run. */
function store(action: string, entry: Record<string, unknown>) {
  mkdirSync(OUT_DIR, { recursive: true });
  const old = existsSync(OUT_FILE) ? (JSON.parse(readFileSync(OUT_FILE, 'utf8')) as { actions: Record<string, unknown> }) : null;
  const body = {
    branch: BRANCH,
    commit: COMMIT,
    note: 'GitHub runner + local Supabase stack (production build). Almost no delay between app and database here: NOT live timings. How each number is counted: see the top of the test file.',
    runsPerAction: RUNS,
    leftOut: ['idle tabs: no Realtime in this job', 'extra wait per call in a row: the counters have no order'],
    actions: { ...old?.actions, [action]: entry },
  };
  writeFileSync(OUT_FILE, JSON.stringify(body, null, 2));
}

async function measure(w: Watched, a: Action): Promise<void> {
  await test.step(a.name, async () => {
    const runs: Run[] = [];
    for (let i = 0; i < RUNS; i += 1) {
      await a.prepare(i);
      const quietBefore = await quiet(w);
      const from = w.seen.length;
      const heldBefore = w.held;
      const before = await readCounters();
      const windowStart = Date.now();
      await startClock(w.page, a.startOn ?? 'click', a.shown(i));
      await a.act(i);
      const shownMs = await readClock(w.page, a.name);
      const contentAt = w.seen.length;
      const atContent = await readCounters();
      const quietAfter = await quiet(w);
      const after = await readCounters();
      const windowMs = Date.now() - windowStart;
      const rows = w.seen.slice(from).filter((r) => !isBackground(r));
      const late = w.seen.slice(contentAt).filter((r) => !isBackground(r));
      const sum = requestSummary(rows);
      await a.proof(i);
      runs.push({
        warmUp: i === 0,
        shownMs,
        total: dbWork(before, after),
        atContent: dbWork(before, atContent),
        requests: { action: sum.serverActionPosts, page: sum.pageGets, prefetch: sum.prefetchGets, other: rows.length - sum.serverActionPosts - sum.pageGets - sum.prefetchGets },
        requestsAtContent: rows.length - late.length,
        lateGets: requestSummary(late).pageGets,
        held: w.held - heldBefore,
        windowMs,
        wentQuiet: quietBefore && quietAfter,
        detail: sum.detail,
      });
    }
    const kept = runs.filter((r) => !r.warmUp);
    const of = (pick: (r: Run) => number) => spread(kept.map(pick));
    const summary = {
      shownMs: of((r) => r.shownMs),
      calls: of((r) => r.total.calls),
      callsAnswered: of((r) => r.total.answered),
      callsAtContent: of((r) => r.atContent.calls),
      accessChecks: of((r) => r.total.accessChecks),
      accessCalls: of((r) => r.total.accessCalls),
      dbMs: of((r) => r.total.dbMs),
      blocks: of((r) => r.total.blocks),
      requests: { action: of((r) => r.requests.action), page: of((r) => r.requests.page), prefetch: of((r) => r.requests.prefetch), other: of((r) => r.requests.other) },
      lateGets: of((r) => r.lateGets),
      held: of((r) => r.held),
      notQuiet: kept.filter((r) => !r.wentQuiet).length,
    };
    store(a.name, { summary, runs });
    const show = (s: { median: number; slowest: number }) => `${s.median} (max ${s.slowest})`;
    console.log(
      [
        `SPD-MEASURE ${BRANCH}`,
        a.name,
        `runs ${kept.length}`,
        `shown ms ${show(summary.shownMs)}`,
        `db calls ${show(summary.calls)}`,
        `answered ${show(summary.callsAnswered)}`,
        `at content ${show(summary.callsAtContent)}`,
        `access checks ${show(summary.accessChecks)}`,
        `access calls ${show(summary.accessCalls)}`,
        `db ms ${show(summary.dbMs)}`,
        `browser: action ${show(summary.requests.action)}, page ${show(summary.requests.page)}, prefetch ${show(summary.requests.prefetch)}, other ${show(summary.requests.other)}`,
        `late page reads ${show(summary.lateGets)}`,
        `not quiet ${summary.notQuiet}`,
      ].join(' | '),
    );
    if (a.detail) console.log(detailLine(a.name, kept));
  });
}

// ---------------------------------------------------------------------------
// Actions that more than one role does
// ---------------------------------------------------------------------------

/** A page every role has and that reads nothing of its own (its list is the notices feed, which is held here). */
const RESTING_PAGE = '/app/notices';
const rest = async (page: Page) => {
  await go(page, RESTING_PAGE);
  await expect(heading(page, 'Notices')).toBeVisible();
};

const openHome = (w: Watched, role: string): Action => ({
  name: `${role}: open Home`,
  prepare: () => rest(w.page),
  act: () => w.page.locator('nav[aria-label="Main"] a[href="/app"]:visible').first().click(),
  shown: () => [[{ selector: 'main h1', text: 'Welcome, ' }]],
  proof: async () => {
    expect(new URL(w.page.url()).pathname, 'Home is open').toBe('/app');
  },
});

const FOOTER = '[data-slot="step-footer"] p';

/** Types the next passenger's name on step 1, which saves by itself. */
const savePassenger = (w: Watched, role: string, dealId: string): Action => {
  const WORDS = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'];
  const name = (run: number) => `Synthetic ${role} Adult ${WORDS[run]}`;
  const box = (run: number) => w.page.locator('main').getByLabel(`Passenger ${run + 1} full name`);
  return {
    name: `${role}: save a passenger in Book now`,
    startOn: 'keydown',
    detail: true,
    prepare: async (run) => {
      await expect(box(run)).toBeVisible();
      await footerSettled(w.page);
    },
    act: (run) => box(run).pressSequentially(name(run), { delay: 15 }),
    // The footer already says "All changes saved" before the typing, so it must say "Saving…" first.
    shown: () => [[{ selector: FOOTER, text: 'Saving…' }], [{ selector: FOOTER, text: 'All changes saved' }]],
    proof: async (run) => {
      expect(await storedNames(dealId), 'the passenger is stored').toContain(name(run));
    },
  };
};

const recordHeader = 'main [data-slot="record-header"]';
/** A row of a task queue, by the address its link opens. */
const queueRow = (page: Page, href: string) => page.locator('main tr').filter({ has: page.locator(`a[href="${href}"]`) });

// ---------------------------------------------------------------------------
// A branch Manager who may edit the booking (made by this file only)
// ---------------------------------------------------------------------------

const MANAGER = { id: 'a0000000-0000-4000-8000-0000000001f4', email: 'manager.fin@example.test', name: 'Synthetic Manager Finance' } as const;
const GRANTED_BY = 'a0000000-0000-4000-8000-000000000101';
const GRANT_REASON = 'SYNTHETIC FIXTURE: branch read scope for the before and after measurement';

/** SYNTHETIC FIXTURE STEP: the Manager's sign-in, profile, membership in the Deal's branch and read grant. */
async function prepareManager(dealId: string): Promise<void> {
  const admin = createClient((process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL)!, process.env.SUPABASE_SECRET_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const { error } = await admin.auth.admin.createUser({ id: MANAGER.id, email: MANAGER.email, password: process.env.LOCAL_FIXTURE_PASSWORD!, email_confirm: true });
  if (error && !/already/i.test(error.message)) throw new Error(`could not create ${MANAGER.email}: ${error.message}`);
  await db(async (client) => {
    await client.query(
      `insert into public.staff_profiles (user_id, display_name, work_email, status, activated_at)
       values ($1, $2, $3, 'active', now()) on conflict (user_id) do nothing`,
      [MANAGER.id, MANAGER.name, MANAGER.email],
    );
    await client.query(
      `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
       select $1, d.legal_entity_id, d.branch_id, 'manager', 'active' from public.deals d
       where d.id = $2 and d.legal_entity_id = $3
       on conflict (user_id, branch_id, role_code) do update set status = 'active', deactivated_at = null`,
      [MANAGER.id, dealId, ENTITY_ID],
    );
    await client.query(
      `insert into public.access_grants (user_id, permission_code, legal_entity_id, branch_id, reason, granted_by, starts_at)
       select $1, 'deal.read', d.legal_entity_id, d.branch_id, $3, $4, now() - interval '1 hour' from public.deals d where d.id = $2`,
      [MANAGER.id, dealId, GRANT_REASON, GRANTED_BY],
    );
    // A fresh sign-in enrols a new authenticator.
    await client.query('delete from auth.mfa_factors where user_id = $1', [MANAGER.id]);
  });
}

/** Ends what prepareManager gave (a repeat run makes it active again). */
async function endManagerAccess(): Promise<void> {
  await db(async (client) => {
    await client.query('update public.access_grants set revoked_at = now(), revoked_by = $2, revocation_reason = $3 where user_id = $1 and reason = $3 and revoked_at is null', [
      MANAGER.id,
      GRANTED_BY,
      GRANT_REASON,
    ]);
    await client.query(`update public.memberships set status = 'inactive', deactivated_at = now() where user_id = $1 and role_code = 'manager' and status = 'active'`, [MANAGER.id]);
  });
}

async function managerPage(browser: Browser): Promise<Watched> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signInViaUi(page, MANAGER.email, process.env.LOCAL_FIXTURE_PASSWORD!);
  await enrolTotpViaUi(page);
  await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
  return watchPage(context, page);
}

// ---------------------------------------------------------------------------

test.describe('Speed work: staff actions before and after @measurement', () => {
  test.skip(!requested, 'Measurement only: runs when targeted.yml names this file (JOURNEY_FILES).');
  test.skip(requested && !configured, 'Real local Supabase stack not configured.');

  test.beforeAll(async () => {
    if (!requested || !configured) return;
    await db((c) => c.query('create extension if not exists pg_stat_statements with schema extensions'));
    await readCounters();
  });

  test.describe('booking', () => {
    test.afterAll(async () => {
      if (!requested || !configured) return;
      await endManagerAccess();
      await restoreSwitch(FILE);
    });

    test('Sales and Manager @measurement', async ({ browser }, testInfo) => {
      test.setTimeout(9 * 60_000);
      await loadFixture(testInfo);
      // newDeal adds up to 999 to the number in the tag, so the two Deals stay apart.
      const salesDeal = await newDeal(String(Date.now()).slice(-8), 'Synthetic speed measurement, Sales');
      const managerDeal = await newDeal(String(Date.now() + 5_000).slice(-8), 'Synthetic speed measurement, Manager');
      // Both versions must measure the same kind of Deal; compare this line between the two logs.
      console.log(`SPD-SETUP ${BRANCH} | Sales Deal ${salesDeal.kind} | Manager Deal ${managerDeal.kind}`);

      const context = await browser.newContext();
      const { page } = await signInKeepSecret(context);
      // Only the shared set-up steps need a recorder. It is not attached to the page and writes nothing.
      const rec = new Recorder('spd-before-after-setup', testInfo);
      const main = page.locator('main');
      const counts = { adults: String(RUNS), children: '0', infants: '0' };
      for (const deal of [managerDeal, salesDeal]) {
        await startBooking(rec, page, deal.id);
        await fillCustomer(rec, page, counts);
        await footerSettled(page);
      }

      const sales = await watchPage(context, page);
      await measure(sales, openHome(sales, 'Sales'));

      await page.goto(`/app/deals/${salesDeal.id}/book/travellers`);
      await measure(sales, savePassenger(sales, 'Sales', salesDeal.id));

      await main.getByRole('button', { name: 'Go to step 2' }).click();
      await expect(page).toHaveURL(/\/book\/stay/, { timeout: 30_000 });
      await main.getByRole('group', { name: 'Choose services' }).getByRole('button', { name: /Hotels/ }).click();
      await footerSettled(page);
      const hotel = (run: number) => `Synthetic Speed Hotel No ${run + 1}`;
      const drawer = page.getByRole('dialog', { name: 'Add hotel stay' });
      await measure(sales, {
        name: 'Sales: save a hotel in Book now',
        detail: true,
        // The form is filled before the window: the hotel search asks the server while the person types.
        prepare: async (run) => {
          await main.getByRole('button', { name: 'Add hotel', exact: true }).click();
          await drawer.getByLabel('City').fill('Jodhpur');
          await drawer.getByLabel('Hotel', { exact: true }).fill(hotel(run));
          await drawer.getByLabel('Check-in').fill(TRIP.start);
          await drawer.getByLabel('Nights').fill(TRIP.nights);
          await drawer.getByLabel('Rooms: our cost per night').fill('7000');
        },
        act: () => drawer.getByRole('button', { name: 'Save hotel' }).click(),
        shown: (run) => [
          [
            { selector: '[role="dialog"], dialog[open]', gone: true },
            { selector: 'main', text: hotel(run) },
          ],
        ],
        proof: async (run) => {
          const stored = await storedHotels(salesDeal.id);
          expect(stored, 'one more hotel is stored').toHaveLength(run + 1);
          expect(stored.some((h) => (h.facts ?? '').includes(hotel(run))), 'the hotel is stored').toBe(true);
          await footerSettled(page);
        },
      });

      const dealHref = `/app/deals/${salesDeal.id}`;
      await measure(sales, {
        name: 'Sales: open a Deal from the Deals list',
        prepare: async () => {
          await go(page, '/app/deals');
          await expect(main.locator(`a[href="${dealHref}"]`).first()).toBeVisible();
        },
        act: () => main.locator(`a[href="${dealHref}"]`).first().click(),
        shown: () => [[{ selector: 'main a', text: 'Continue booking' }]],
        proof: async () => {
          expect(new URL(page.url()).pathname, 'the Deal is open').toBe(dealHref);
        },
      });

      await measure(sales, {
        name: 'Sales: Continue booking to the form',
        prepare: async () => {
          // Through the resting page, so every run opens the Deal afresh.
          await rest(page);
          await go(page, dealHref);
          await expect(main.getByRole('link', { name: 'Continue booking' }).first()).toBeVisible();
        },
        act: () => main.getByRole('link', { name: 'Continue booking' }).first().click(),
        shown: () => [[{ selector: FOOTER, text: 'of 3' }]],
        proof: async () => {
          expect(new URL(page.url()).pathname, 'a step of the form is open').toMatch(new RegExp(`^${dealHref}/book/(travellers|stay|finish)$`));
        },
      });
      await context.close();

      await prepareManager(managerDeal.id);
      const manager = await managerPage(browser);
      await measure(manager, openHome(manager, 'Manager'));
      await manager.page.goto(`/app/deals/${managerDeal.id}/book/travellers`);
      await measure(manager, savePassenger(manager, 'Manager', managerDeal.id));
      await manager.page.context().close();
    });
  });

  test.describe('desks', () => {
    let secrets: Record<UserKey, string>;
    test.beforeAll(async () => {
      if (!requested || !configured) return;
      await saveSwitches3();
      secrets = await prepareUsers();
      await switchesOn3();
    });
    test.afterAll(async () => {
      if (requested && configured) await restoreSwitches3();
    });

    async function deskPage(browser: Browser, key: 'purchase' | 'flight'): Promise<Watched> {
      const context = await browser.newContext();
      const page = await context.newPage();
      await signIn(page, key, secrets);
      await expect(page).toHaveURL(/\/app$/, { timeout: 30_000 });
      return watchPage(context, page);
    }

    test('Purchase and Flight @measurement', async ({ browser }) => {
      test.setTimeout(9 * 60_000);
      const runs = Array.from({ length: RUNS }, (_, i) => i);

      // One approved Deal with a hotel per run: each Take has its own task.
      const purchaseRef = `SPDBAP-${stamp}`;
      const stay = { ...HOTEL, checkIn: dayFromToday(10), checkOut: dayFromToday(16) };
      const purchaseDeal = await freshDeal(purchaseRef);
      const booked = await bookingWithTrip(purchaseDeal, 10, 16, 81, { items: runs.map((i) => ['hotel', { ...stay, hotelName: `Synthetic Speed Desk Hotel ${i + 1}` }]) });
      await approveBooking(purchaseDeal, booked.versionId);
      const tasks = (await q<{ id: string }>(`select id from public.fulfilment_tasks where deal_id = $1 and department = 'purchase' order by id`, [purchaseDeal])).map((t) => t.id);
      expect(tasks, 'one Purchase task per hotel').toHaveLength(RUNS);

      // Flights are taken per Deal, so each run has its own Deal.
      const flightRef = (run: number) => `SPDBAF${run + 1}-${stamp}`;
      const flightDeals: string[] = [];
      for (const i of runs) {
        const dealId = await freshDeal(flightRef(i));
        const flight = await bookingWithTrip(dealId, 10, 16, 82 + i, { items: [['flight', { ...FLIGHT, segments: [{ ...FLIGHT.segments[0], date: dayFromToday(10) }] }]] });
        await approveBooking(dealId, flight.versionId);
        flightDeals.push(dealId);
      }

      const holders = async (where: string, id: string) =>
        (await q<{ who: string | null }>(`select distinct assignee_user_id as who from public.fulfilment_tasks where ${where}`, [id])).map((r) => r.who);

      const purchase = await deskPage(browser, 'purchase');
      const taskHref = (run: number) => `/app/purchase/${tasks[run]}`;
      await measure(purchase, openHome(purchase, 'Purchase'));
      await measure(purchase, {
        name: 'Purchase: Take a task from the queue',
        prepare: async (run) => {
          await go(purchase.page, `/app/purchase?show=not_taken&q=${purchaseRef}`);
          await expect(queueRow(purchase.page, taskHref(run)).getByRole('button', { name: /^Take/ })).toBeVisible();
        },
        act: (run) => queueRow(purchase.page, taskHref(run)).getByRole('button', { name: /^Take/ }).click(),
        shown: () => [[{ selector: recordHeader, text: 'Taken by: You' }]],
        proof: async (run) => {
          await expect(purchase.page).toHaveURL(new RegExp(`${taskHref(run)}\\?tab=work$`));
          expect(await holders('id = $1', tasks[run]!), 'the task is theirs').toEqual([USERS.purchase.id]);
        },
      });
      await measure(purchase, {
        name: 'Purchase: open a task from the queue',
        prepare: async (run) => {
          await go(purchase.page, `/app/purchase?show=mine&q=${purchaseRef}`);
          await expect(queueRow(purchase.page, taskHref(run))).toBeVisible();
        },
        act: (run) => queueRow(purchase.page, taskHref(run)).locator(`a[href="${taskHref(run)}"]`).first().click(),
        shown: () => [[{ selector: recordHeader, text: 'Taken by: You' }]],
        proof: async (run) => {
          expect(new URL(purchase.page.url()).pathname, 'the task is open').toBe(taskHref(run));
        },
      });
      await purchase.page.context().close();

      const flight = await deskPage(browser, 'flight');
      const flightHref = (run: number) => `/app/flight/deals/${flightDeals[run]}`;
      await measure(flight, {
        name: 'Flight: Take flights from the queue',
        prepare: async (run) => {
          await go(flight.page, `/app/flight?show=not_taken&q=${flightRef(run)}`);
          await expect(queueRow(flight.page, flightHref(run)).getByRole('button', { name: /^Take/ })).toBeVisible();
        },
        act: (run) => queueRow(flight.page, flightHref(run)).getByRole('button', { name: /^Take/ }).click(),
        shown: () => [[{ selector: recordHeader, text: 'Taken by: You' }]],
        proof: async (run) => {
          await expect(flight.page).toHaveURL(new RegExp(`${flightHref(run)}\\?tab=work$`));
          expect(await holders(`department = 'flight' and deal_id = $1`, flightDeals[run]!), 'the flights are theirs').toEqual([USERS.flight.id]);
        },
      });
      await flight.page.context().close();
    });
  });
});
