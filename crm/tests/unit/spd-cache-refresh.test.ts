import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Speed work of 1 January 2027, part F: what a desk action refreshes.
 *
 * Every page under /app is rendered per request and nothing there is cached
 * on the server, so revalidatePath() expired nothing. In the browser it drops
 * the pages already visited (wanted: the next page and Back are read again)
 * AND every prefetch (not wanted: each visible link prefetches again).
 * refresh() does the first and not the second.
 *
 * This file pins:
 * 1. the claims and the proof uploads call refresh() once whenever something
 *    changed or a colleague was first, and nothing when nothing was done;
 * 2. which actions in the same files still call revalidatePath();
 * 3. the facts in the installed Next.js and in the CRM that make refresh()
 *    enough. If one of them changes, a list could go stale: decide again.
 */

const requireStaff = vi.fn();
const rpc = vi.fn();
const upload = vi.fn();
const refresh = vi.fn();
const revalidatePath = vi.fn();

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => requireStaff() }));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => ({ storage: { from: () => ({ upload }) } }) }));
vi.mock('next/cache', () => ({ refresh: () => refresh(), revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));

vi.mock('@/modules/flight/money-forms', async (original) => ({
  ...(await original<typeof import('@/modules/flight/money-forms')>()),
  parseFareFieldsForm: () => ({ ok: true, value: { dealId: DEAL, requestId: REQUEST, fields: {} } }),
}));
vi.mock('next/navigation', async (original) => ({ ...(await original<typeof import('next/navigation')>()), useRouter: () => ({ push: vi.fn() }) }));

const booking = await import('@/modules/fulfilment/server/actions');
const oldFlight = await import('@/modules/fulfilment/server/flight-actions');
const department = await import('@/modules/fulfilment/server/department-actions');
const flight = await import('@/modules/flight/server/actions');
const purchase = await import('@/modules/procurement/server/actions');
const flightMoney = await import('@/modules/flight/server/money-actions');
const visa = await import('@/modules/visa/server/actions');
const { QueueTakeButton } = await import('@/views/department/queue-take');

const USER = 'a0000000-0000-4000-8000-000000000001';
const DEAL = 'd0000000-0000-4000-8000-000000000001';
const ENTITY = 'e0000000-0000-4000-8000-000000000001';
const VERSION = '11111111-1111-4111-8111-111111111111';
const TASK = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const EVIDENCE = '44444444-4444-4444-8444-444444444444';

const pdf = () => {
  const bytes = new Uint8Array(128);
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
  return new File([bytes], 'synthetic.pdf', { type: 'application/pdf' });
};
function form(fields: Record<string, string | Blob>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}
type Reply = { data?: unknown; error?: { code: string; message: string } };
const replies = (map: Record<string, Reply>) =>
  rpc.mockImplementation(async (fn: string) => {
    const reply = map[fn];
    if (!reply) throw new Error(`unexpected rpc ${fn}`);
    return { data: reply.data ?? null, error: reply.error ?? null };
  });

beforeEach(() => {
  vi.clearAllMocks();
  requireStaff.mockResolvedValue({ userId: USER, supabase: { rpc } });
  upload.mockResolvedValue({ data: { path: 'x' }, error: null });
});

const taskClaim = { taskId: TASK, status: 'in_progress', assignedToYou: true, alreadyYours: false };
const CLAIMS = [
  { name: 'Purchase claim', fn: 'purchase_task_claim', reply: taskClaim, run: (id: string) => booking.claimPurchaseTaskAction(null, form({ taskId: id })) },
  { name: 'Flight claim (old task form)', fn: 'flight_task_claim', reply: taskClaim, run: (id: string) => oldFlight.claimFlightTaskAction(null, form({ taskId: id })) },
  { name: 'Flight claim (Deal page)', fn: 'flight_group_claim', reply: null, run: (id: string) => flight.claimFlightGroupAction(null, form({ dealId: id, requestId: REQUEST })) },
  { name: 'Flight claim (queue row)', fn: 'flight_group_claim', reply: null, run: (id: string) => flight.takeFlightGroupFromQueueAction(null, form({ dealId: id })) },
] as const;

describe.each(CLAIMS)('$name', ({ fn, reply, run }) => {
  const data = reply ?? { dealId: DEAL, taskIds: [TASK], claimedTaskIds: [TASK], outcome: 'created' };

  it('taken: one refresh, no revalidatePath', async () => {
    replies({ [fn]: { data } });
    await expect(run(TASK)).resolves.toMatchObject({ ok: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('a colleague was first: one refresh, so the person sees who has it', async () => {
    replies({ [fn]: { error: { code: 'PT409', message: 'task_conflict' } } });
    await expect(run(TASK)).resolves.toMatchObject({ ok: false, code: 'task_conflict' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('not allowed, or a broken form: nothing changed, nothing is refreshed', async () => {
    replies({ [fn]: { error: { code: '42501', message: 'not_authorized' } } });
    await expect(run(TASK)).resolves.toMatchObject({ ok: false });
    await expect(run('not-an-id')).resolves.toMatchObject({ ok: false, code: 'invalid_input' });
    expect(refresh).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('stops at the session gate before anything else', async () => {
    requireStaff.mockRejectedValue(new Error('NEXT_REDIRECT /sign-in'));
    await expect(run(TASK)).rejects.toThrow('NEXT_REDIRECT');
    expect(rpc).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('Take on a queue row (openTask=1)', () => {
  const claimed = { dealId: DEAL, taskIds: [TASK], claimedTaskIds: [TASK], outcome: 'created' };
  const TAKES = [
    { name: 'Purchase', fn: 'purchase_task_claim', data: taskClaim as unknown, to: `/app/purchase/${TASK}?tab=work`,
      run: (id: string) => booking.claimPurchaseTaskAction(null, form({ taskId: id, openTask: '1' })), id: TASK,
      taken: 'Another Purchase colleague has already taken this task.' },
    { name: 'Flight', fn: 'flight_group_claim', data: claimed as unknown, to: `/app/flight/deals/${DEAL}?tab=work`,
      run: (id: string) => flight.takeFlightGroupFromQueueAction(null, form({ dealId: id, openTask: '1' })), id: DEAL,
      taken: 'Another Flight colleague took these flights first.' },
    { name: 'Visa', fn: 'visa_task_claim', data: taskClaim as unknown, to: `/app/visa/${TASK}?tab=work`,
      run: (id: string) => visa.claimVisaTaskAction(null, form({ taskId: id, openTask: '1' })), id: TASK,
      taken: 'Someone at the desk took this task first.' },
  ];

  it.each(TAKES)('$name: taken, the answer is the Work tab itself, and visited pages are dropped', async ({ fn, data, to, run, id }) => {
    replies({ [fn]: { data } });
    const error = (await run(id).catch((e: unknown) => e)) as { digest?: string };
    expect(error.digest).toContain(`NEXT_REDIRECT;push;${to};`);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each(TAKES)('$name: a colleague was first, every press asks the database and is refused in the same words, with no refresh, so the row stays', async ({ fn, run, id, taken }) => {
    replies({ [fn]: { error: { code: 'PT409', message: 'task_conflict' } } });
    for (const press of [1, 2]) {
      await expect(run(id)).resolves.toMatchObject({ ok: false, code: 'task_conflict', message: taken });
      expect(rpc).toHaveBeenCalledTimes(press);
    }
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(TAKES)('$name: an unexplained failure or a broken id never opens a task', async ({ fn, run, id }) => {
    replies({ [fn]: { error: { code: 'XX000', message: 'synthetic' } } });
    const error = (await run(id).catch((e: unknown) => e)) as { digest?: string };
    expect(error).toBeInstanceOf(Error);
    expect(error.digest).toBeUndefined();
    await expect(run('//evil.example')).resolves.toMatchObject({ ok: false, code: 'invalid_input' });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('the row button posts openTask=1 beside its id, with the same words as before', () => {
    const html = renderToStaticMarkup(createElement(QueueTakeButton, { taskId: TASK, context: 'Synthetic Hotel', action: (async () => ({ ok: true })) as never, workHref: '/x' }));
    expect(html).toContain('<input type="hidden" name="openTask" value="1"/>');
    expect(html).toContain(`<input type="hidden" name="taskId" value="${TASK}"/>`);
    expect(html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, '')).toBe('Take Synthetic Hotel');
  });
});

describe('Flight tickets confirm and Visa claim', () => {
  const confirmed = { outcome: 'created', batchId: EVIDENCE, batchNo: 1, ticketCount: 2, travellersConfirmed: 2, stillPending: 0 };
  const confirm = () => flightMoney.confirmFlightTicketsAction(null, new FormData());
  const claim = () => visa.claimVisaTaskAction(null, form({ taskId: TASK, dealId: DEAL }));

  it('confirm: one refresh, no revalidatePath', async () => {
    replies({ flight_tickets_confirm: { data: confirmed } });
    await expect(confirm()).resolves.toMatchObject({ ok: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('confirm refused because nothing was allowed: no refresh', async () => {
    replies({ flight_tickets_confirm: { error: { code: '42501', message: 'not_authorized' } } });
    await expect(confirm()).resolves.toMatchObject({ ok: false });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('Visa claim on the task page, taken or refused because a colleague was first: one refresh, no revalidatePath, no redirect', async () => {
    replies({ visa_task_claim: { data: taskClaim } });
    await expect(claim()).resolves.toMatchObject({ ok: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    replies({ visa_task_claim: { error: { code: 'PT409', message: 'task_conflict' } } });
    await expect(claim()).resolves.toMatchObject({ ok: false, code: 'task_conflict' });
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

const UPLOADS = [
  { name: 'booking proof', begin: 'booking_begin_evidence', finish: 'booking_finish_evidence', path: `${ENTITY}/${DEAL}/${VERSION}/${EVIDENCE}`,
    run: (file: File) => booking.uploadBookingEvidenceAction(null, form({ dealId: DEAL, versionId: VERSION, kind: 'ticket', file })) },
  { name: 'Purchase file', begin: 'purchase_evidence_begin', finish: 'purchase_evidence_finish', path: `${ENTITY}/${TASK}/${EVIDENCE}`,
    run: (file: File) => purchase.uploadPurchaseEvidenceAction(null, form({ taskId: TASK, kind: 'supplier_confirmation', file })) },
  { name: 'department file', begin: 'department_evidence_begin', finish: 'department_evidence_finish', path: `${ENTITY}/${TASK}/${EVIDENCE}`,
    run: (file: File) => department.uploadDepartmentEvidenceAction(null, form({ taskId: TASK, kind: 'direct_payment_proof', file })) },
  { name: 'e-ticket', begin: 'department_evidence_begin', finish: 'department_evidence_finish', path: `${ENTITY}/${TASK}/${EVIDENCE}`,
    run: (file: File) => flight.uploadFlightETicketAction(null, form({ dealId: DEAL, taskId: TASK, file })) },
] as const;

describe.each(UPLOADS)('upload: $name', ({ begin, finish, path, run }) => {
  it('stored: one refresh, no revalidatePath', async () => {
    replies({ [begin]: { data: { evidenceId: EVIDENCE, objectPath: path } }, [finish]: { data: { evidenceId: EVIDENCE, status: 'stored' } } });
    await expect(run(pdf())).resolves.toMatchObject({ ok: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('Storage refused the file: one refresh, because the list now holds a failed row', async () => {
    upload.mockResolvedValue({ data: null, error: { message: 'synthetic' } });
    replies({ [begin]: { data: { evidenceId: EVIDENCE, objectPath: path } }, [finish]: { data: { evidenceId: EVIDENCE, status: 'failed' } } });
    await expect(run(pdf())).resolves.toMatchObject({ ok: false, code: 'upload_failed' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('refused before anything was stored: nothing is refreshed', async () => {
    replies({ [begin]: { error: { code: '42501', message: 'not_authorized' } } });
    await expect(run(pdf())).resolves.toMatchObject({ ok: false });
    expect(refresh).not.toHaveBeenCalled();
  });
});

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = (file: string) => readFileSync(`${root}${file}`, 'utf8');

describe('which desk actions still use revalidatePath()', () => {
  /** The exported actions of a file whose own body calls revalidatePath(). */
  const stillWide = (file: string) =>
    source(file)
      .split(/^export async function /m)
      .slice(1)
      .filter((body) => /\brevalidatePath\(/.test(body))
      .map((body) => body.slice(0, body.indexOf('(')));

  it.each([
    // Starting, saving and confirming a booking on the Deal keep it (B1-6: status changes are left alone).
    ['src/modules/fulfilment/server/actions.ts', ['openBookingDraftAction', 'saveBookingDraftAction', 'confirmBookingAction']],
    ['src/modules/fulfilment/server/flight-actions.ts', []],
    ['src/modules/fulfilment/server/department-actions.ts', []],
    ['src/modules/flight/server/actions.ts', []],
    ['src/modules/visa/server/results.ts', []],
    // Supplier set-up from the Flight page: not part of this change.
    ['src/modules/flight/server/money-actions.ts', ['createFlightSupplierAction', 'updateFlightSupplierAction', 'addFlightSupplierBeneficiaryAction']],
    // A redirect to a new page, a hidden area, and the Super Admin e-mail switch.
    ['src/modules/procurement/server/actions.ts', ['createSupplierAction', 'decideGoAheadAction', 'setSupplierEmailSendingAction']],
  ] as const)('%s', (file, expected) => {
    expect(stillWide(file)).toEqual(expected);
  });
});

describe('why refresh() is enough', () => {
  const require = createRequire(import.meta.url);
  const next = (file: string) => readFileSync(require.resolve(`next/dist/${file}`), 'utf8');

  it('the browser drops every visited page for refresh() too; only the prefetches are spared', () => {
    const reducer = next('client/components/router-reducer/reducers/server-action-reducer.js');
    expect(reducer).toMatch(
      /if \(revalidationKind !== _actionrevalidationkind\.ActionDidNotRevalidate\) \{[^{}]*\(0, _bfcache\.invalidateBfCache\)\(\);[\s\S]*?if \(revalidationKind === _actionrevalidationkind\.ActionDidRevalidateStaticAndDynamic\) \{\s*\(0, _cache\.invalidateEntirePrefetchCache\)/,
    );
    expect(reducer).toMatch(/ActionDidNotRevalidate \? _pprnavigations\.FreshnessPolicy\.Default : _pprnavigations\.FreshnessPolicy\.RefreshAll/);
  });

  it('with no call at all the server sends no new page, so an action must keep one', () => {
    expect(next('server/app-render/action-handler.js')).toMatch(/skipPageRendering \|\|= workStore\.pathWasRevalidated === undefined/);
  });

  it('a visited page can enter the prefetch cache only through a full prefetch', () => {
    const scheduler = next('client/components/segment-cache/scheduler.js');
    expect(scheduler.match(/attemptToFulfillDynamicSegmentFromBFCache/g)).toHaveLength(1);
    expect(scheduler).toMatch(/if \(fetchStrategy === _types\.FetchStrategy\.Full\) \{[^{}]*attemptToFulfillDynamicSegmentFromBFCache/);
  });

  it('the CRM asks for no full prefetch, keeps no page in the browser for a time, and caches nothing on the server', () => {
    const files = readdirSync(`${root}src`, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f)).map((f) => `src/${f}`);
    expect(files.length).toBeGreaterThan(500);
    const using = (pattern: RegExp) => [...files, 'next.config.ts'].filter((f) => pattern.test(source(f)));
    expect(using(/prefetch=\{true\}|<Link[^>]*\sprefetch[\s>]|router\.prefetch\(/)).toEqual([]);
    expect(using(/staleTimes|cacheComponents|unstable_cache\(|^\s*['"]use cache/m)).toEqual([]);
    expect(source('src/app/app/layout.tsx')).toMatch(/export const dynamic = 'force-dynamic'/);
    // No page below it (approvals and the Accounts lists included) sets a caching rule of its own.
    const own = files.filter((f) => f.startsWith('src/app/app/') && /export const (dynamic|revalidate|fetchCache)\b/.test(source(f)));
    expect(own).toEqual(['src/app/app/layout.tsx']);
  });

  it('a redirect answer carries the whole target page, and the browser uses it without asking again', () => {
    expect(next('server/app-render/action-handler.js')).toMatch(/forwardedHeaders\.delete\(_approuterheaders\.NEXT_ROUTER_STATE_TREE_HEADER\)/);
    expect(next('client/components/router-reducer/ppr-navigations.js')).toMatch(/if \(seedRsc !== null\) \{[\s\S]{0,1200}?doesSegmentNeedDynamicRequest = false;\s*\} else/);
  });
});
