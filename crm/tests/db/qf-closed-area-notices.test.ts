import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { ACC, ACC2, DEAL, HOTEL_ITEM, type Inbox, MANAGER, PURCHASE, SQL, accHelpers, rid } from './acc-support';

/**
 * Issues batch 1, QF "Dead notices" (plan.md Batch 1; verify-queues.md),
 * migration 20261216000100_qf_resolve_closed_area_notices:
 *
 *   - The data step resolves only open notices of the five kinds whose page is
 *     a hidden area (link kinds supplier_payment, funding, go_ahead; and the
 *     payment and funding approvals routed to the Manager, whose Approvals
 *     link no longer lists them since 20261214000500). Reason 'area_closed';
 *     one notice.resolved audit row per group with the count; every other
 *     notice is untouched.
 *   - The feed drops them from now on: the inbox items, the bell counts, the
 *     history and the own-row re-check (authz.staff_notice_visible) never
 *     return a notice of those kinds, resolved or not.
 *   - Static proof: authz.notice_row_visible is its newest source body
 *     (20261214000110_dc_notice_kinds.sql:192) with only the marked lines
 *     changed.
 *
 * The data step already ran when the test database was built (on no rows); here
 * it is run again from the migration file inside a rolled-back owner
 * transaction, after a scenario wrote fresh notices. Synthetic data only.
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

const MIGRATIONS = join(import.meta.dirname, '..', '..', 'supabase', 'migrations');
const MIGRATION = '20261216000100_qf_resolve_closed_area_notices.sql';
const CLOSED_LINKS = ['supplier_payment', 'funding', 'go_ahead'];
const CLOSED_KINDS = ['payment_to_record', 'payment_to_verify', 'go_ahead_to_approve', 'payment_to_approve', 'funding_to_approve'];

/** The data step of the migration (section 2), as written in the file. */
function resolveStep(): string {
  const text = readFileSync(join(MIGRATIONS, MIGRATION), 'utf8');
  const from = text.indexOf('do $$', text.indexOf('-- 2. Resolve the open notices of closed areas'));
  const to = text.indexOf('\n$$;\n', from);
  expect(from, 'section 2 found').toBeGreaterThan(0);
  expect(to, 'section 2 closes').toBeGreaterThan(from);
  return text.slice(from, to + 4);
}

/** The body of a function as written in its source migration: the text between "as $$" and the closing "$$;". */
function sourceBody(file: string, line: number): string {
  const lines = readFileSync(join(MIGRATIONS, file), 'utf8').split('\n');
  const end = lines.findIndex((l, i) => i >= line - 1 && l === '$$;');
  expect(end, `${file}:${line} closes`).toBeGreaterThan(line - 1);
  const text = lines.slice(line - 1, end + 1).join('\n');
  return text.slice(text.indexOf('$$') + 2, text.lastIndexOf('$$'));
}

type Row = { id: string; kind: string; recipient_user_id: string; link_kind: string | null; resolved_at: string | null; resolved_reason: string | null };
const rows = () =>
  owner<Row>(`select n.id, n.kind, n.recipient_user_id, n.resolved_at, n.resolved_reason,
                     authz.notice_link(n.kind, n.deal_id, n.task_id, n.subject_kind, n.subject_id) ->> 'kind' as link_kind
              from public.staff_notices n order by n.seq`);

/**
 * Hotel task through the go-ahead to a supplier payment request approved by Accounts (payment_to_record now open
 * for the other Accounts person), then a second request above the Accounts limit (routed to the Manager). The
 * go-ahead request is checked while it is still open.
 */
async function scenario() {
  await h.addAcc2();
  const b = await h.book([HOTEL_ITEM]);
  await h.approve(b.versionId);
  await h.receipt(DEAL, '30000000');
  const task = h.taskOf(b, 'hotel');
  await h.purchaseCost(task, await h.purchaseSupplier());
  await h.noticesOn();
  await h.goAhead(task, false);
  const goAheadOpen = (await h.notices('go_ahead_to_approve')).filter((n) => !n.resolved_at);
  const accBoxWithGoAhead = await h.inbox(ACC);
  const [g] = await owner<{ id: string; row_version: number }>(`select id, row_version from public.purchase_go_ahead_requests where task_id = $1`, [task]);
  await one(ACC, SQL.goAheadDecide, [g!.id, 'approve', null, g!.row_version, rid()]);
  const p = await h.purchaseRequest(task, 2_000_000);
  await h.payThrough(p.id, 'approved');
  const big = await h.purchaseRequest(task, 4_000_000);
  return { task, goAheadOpen, accBoxWithGoAhead, big };
}

const closedItems = (box: Inbox) => box.items.filter((n) => CLOSED_KINDS.includes(n.kind) || (n.link && CLOSED_LINKS.includes(n.link.kind)));

describe('the feed drops notices whose link is a closed area', () => {
  it('inbox items, bell counts, history and the own-row re-check leave them out, a Manager-routed approval included', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      // The go-ahead request was open for Accounts, yet the inbox never showed it or counted it.
      expect(s.goAheadOpen.length).toBeGreaterThan(0);
      expect(closedItems(s.accBoxWithGoAhead)).toEqual([]);
      expect(s.accBoxWithGoAhead.items.map((n) => n.kind)).not.toContain('go_ahead_to_approve');

      const all = await rows();
      const openClosed = all.filter((n) => !n.resolved_at && CLOSED_KINDS.includes(n.kind));
      expect(openClosed.map((n) => n.kind)).toContain('payment_to_record');
      // Every notice of a closed area's link kind is one of the five kinds (the hide rule and the links agree).
      for (const n of all.filter((x) => x.link_kind !== null && CLOSED_LINKS.includes(x.link_kind))) expect(CLOSED_KINDS, n.kind).toContain(n.kind);
      for (const actor of [ACC, ACC2, MANAGER]) {
        const box = await h.inbox(actor);
        expect(closedItems(box), `inbox of ${actor.userId}`).toEqual([]);
        // The counts are the visible open notices only (authz.notice_counts: not done, not resolved): nothing of a
        // closed area adds to them.
        const visibleUnread = box.items.filter((n) => !n.doneAt && !n.resolvedAt).length;
        expect(box.unreadCount, `unread of ${actor.userId}`).toBe(visibleUnread);
        expect(await one(actor, SQL.unread, [])).toMatchObject({ unreadCount: visibleUnread });
      }
      // The own-row re-check agrees with notice_link on every row of the scenario.
      const vis = await owner<{ kind: string; link_kind: string | null; visible: boolean }>(
        `select n.kind, authz.notice_link(n.kind, n.deal_id, n.task_id, n.subject_kind, n.subject_id) ->> 'kind' as link_kind,
                authz.staff_notice_visible(n.recipient_user_id, n.kind, n.legal_entity_id, n.deal_id, n.task_id, n.subject_kind, n.subject_id) as visible
         from public.staff_notices n`);
      for (const v of vis.filter((x) => CLOSED_KINDS.includes(x.kind))) expect(v, v.kind).toMatchObject({ visible: false });
      // The approval above the Accounts limit goes to the Manager (asserted first, so the check below always runs).
      // Its link would open Approvals, which no longer lists supplier payments: it is left out too.
      const [route] = await owner<{ route: string }>('select route from public.supplier_payment_requests where id = $1', [s.big.id]);
      expect(route!.route).toBe('manager');
      expect(all.some((n) => n.kind === 'payment_to_approve' && n.recipient_user_id === MANAGER.userId && !n.resolved_at)).toBe(true);
      const managerBox = await h.inbox(MANAGER);
      expect(managerBox.items.filter((n) => n.kind === 'payment_to_approve')).toEqual([]);
      // History never lists them either (read one so it qualifies for history).
      await resetActor(db);
      await owner(`update public.staff_notices set read_at = now() where recipient_user_id = $1 and read_at is null`, [ACC2.userId]);
      const hist = await one<{ items: Array<{ kind: string; link: { kind: string } | null }> }>(ACC2, SQL.history, [null, 50]);
      expect(hist.items.filter((n) => CLOSED_KINDS.includes(n.kind) || (n.link && CLOSED_LINKS.includes(n.link.kind)))).toEqual([]);
    });
  });
});

describe('the migration data step', () => {
  it('resolves only open notices of the closed areas\' kinds, as area_closed, with one audit row per group', async () => {
    await asOwner(db, async () => {
      await scenario();
      const before = await rows();
      const target = before.filter((n) => !n.resolved_at && CLOSED_KINDS.includes(n.kind));
      expect(target.map((n) => n.kind)).toContain('payment_to_approve');
      const others = before.filter((n) => !target.some((t) => t.id === n.id));
      expect(target.length).toBeGreaterThan(0);
      expect(others.some((n) => !n.resolved_at), 'an open notice of another link kind stays open').toBe(true);
      const auditsBefore = (await h.audits('notice.resolved')).length;

      await resetActor(db);
      await db.exec(resolveStep());

      const after = await rows();
      for (const t of target) expect(after.find((n) => n.id === t.id), t.kind).toMatchObject({ resolved_reason: 'area_closed', resolved_at: expect.anything() });
      for (const o of others) {
        const now = after.find((n) => n.id === o.id)!;
        expect({ at: now.resolved_at, reason: now.resolved_reason }, `${o.kind} untouched`).toEqual({ at: o.resolved_at, reason: o.resolved_reason });
      }
      expect(after.filter((n) => n.resolved_reason === 'area_closed')).toHaveLength(target.length);

      const audits = (await h.audits('notice.resolved')).slice(auditsBefore);
      expect(audits.length).toBeGreaterThan(0);
      for (const a of audits) {
        expect(a.details).toMatchObject({ reason: 'area_closed' });
        expect(a.reason).toMatch(/area the declutter closed/);
      }
      expect(audits.reduce((sum, a) => sum + Number(a.details.count), 0)).toBe(target.length);
      expect(new Set(audits.map((a) => a.details.kind))).toEqual(new Set(target.map((t) => t.kind)));

      // Run again: nothing left to resolve, no new audit row.
      await db.exec(resolveStep());
      expect((await h.audits('notice.resolved')).length).toBe(auditsBefore + audits.length);
    });
  });

  it('the resolved reason allows area_closed and still refuses an unknown value', async () => {
    await asOwner(db, async () => {
      await scenario();
      const [open] = await owner<{ id: string }>('select id from public.staff_notices where resolved_at is null order by seq limit 1');
      await resetActor(db);
      await expect(owner(`update public.staff_notices set resolved_at = now(), resolved_reason = 'not_a_reason' where id = $1`, [open!.id]))
        .rejects.toMatchObject({ code: '23514' });
    });
    await asOwner(db, async () => {
      await scenario();
      const [open] = await owner<{ id: string }>('select id from public.staff_notices where resolved_at is null order by seq limit 1');
      await resetActor(db);
      await owner(`update public.staff_notices set resolved_at = now(), resolved_reason = 'area_closed' where id = $1`, [open!.id]);
      const [row] = await owner<{ r: string }>('select resolved_reason as r from public.staff_notices where id = $1', [open!.id]);
      expect(row!.r).toBe('area_closed');
    });
  });
});

describe('static proof of the replaced body', () => {
  it('authz.notice_row_visible is the 20261214000110 body with only the marked QF and PA lines changed; attributes kept', async () => {
    const [live] = await db.query<{ src: string; secdef: boolean; config: string[] | null; volatile: string }>(
      `select p.prosrc as src, p.prosecdef as secdef, p.proconfig as config, p.provolatile as volatile
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'authz' and p.proname = 'notice_row_visible'`);
    const OLD = '  select coalesce(c.active, false) and coalesce(p_deal_live, false) and coalesce(case';
    const source = sourceBody('20261214000110_dc_notice_kinds.sql', 192);
    expect(source.split(OLD)).toHaveLength(2);
    // Every new line is one of the marked QF lines or the comment block they open.
    const qf = sourceBody(MIGRATION, readFileSync(join(MIGRATIONS, MIGRATION), 'utf8').split('\n').findIndex((l) => l.startsWith('create or replace function authz.notice_row_visible(')) + 1);
    const changed = qf.split('\n').filter((l) => !source.split('\n').includes(l));
    expect(changed.length).toBeGreaterThan(0);
    const removed = source.split('\n').filter((l) => !qf.split('\n').includes(l));
    expect(removed).toEqual([OLD]);
    for (const l of changed) expect(l.includes('QF (20261216000100)') || l.trimStart().startsWith('--'), l).toBe(true);
    // Issues batch 3 (20261218000500) re-created the body from this one: the live body is the PA body, and every
    // line it adds is marked PA or QF (or a comment), so the closed-area hiding above is kept.
    const PA_MIGRATION = '20261218000500_pa_notices.sql';
    const pa = sourceBody(PA_MIGRATION, readFileSync(join(MIGRATIONS, PA_MIGRATION), 'utf8').split('\n').findIndex((l) => l.startsWith('create or replace function authz.notice_row_visible(')) + 1);
    expect(pa).toContain("'payment_to_approve', 'funding_to_approve')");
    for (const l of pa.split('\n').filter((x) => !qf.split('\n').includes(x))) {
      expect(l.includes('PA (20261218000500)') || l.includes('QF (20261216000100)') || l.trimStart().startsWith('--'), l).toBe(true);
    }
    // Batch 1 release 2 (20261228000600) re-created it from the PA body: the live body is that one, nothing is
    // removed, and every line it adds is marked B1R2 (or a comment).
    const B1R2_MIGRATION = '20261228000600_b1r2_moved_notice.sql';
    const b1r2 = sourceBody(B1R2_MIGRATION, readFileSync(join(MIGRATIONS, B1R2_MIGRATION), 'utf8').split('\n').findIndex((l) => l.startsWith('create or replace function authz.notice_row_visible(')) + 1);
    expect(live!.src).toBe(b1r2);
    expect(pa.split('\n').filter((l) => !b1r2.split('\n').includes(l))).toEqual([]);
    for (const l of b1r2.split('\n').filter((x) => !pa.split('\n').includes(x))) {
      expect(l.includes('B1R2 (20261228000600)') || l.trimStart().startsWith('--'), l).toBe(true);
    }
    // Same attributes as before: immutable, no SET clause (inlined), not security definer.
    expect(live).toMatchObject({ secdef: false, config: null, volatile: 'i' });
  });
});
