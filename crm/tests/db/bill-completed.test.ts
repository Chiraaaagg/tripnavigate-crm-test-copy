import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, DEAL, HOTEL_ITEM, MANAGER, OWNER, PURCHASE, REASON, SALES_B, SUPER, rid } from './acc-support';
import { SQL3 } from './acc3-support';
import { relbHelpers } from './acc3-relb-support';

/**
 * Issues batch 6 (bills, implementer B): "Deal completed" and the release of
 * group bills when it turns true (contract-batch6-billing.md sections 7.2 and
 * 7.3, D10; migrations 20261221000630, 0670 and 0750).
 *
 *   - authz.deal_completed: a confirmed version, at least one live service,
 *     every live service has a task and every open task is done (completed;
 *     Purchase: supplier_confirmed), and no live change request.
 *   - public.deal_completion: {completed, completedAt, openServices} for any
 *     reader of the Deal; null otherwise. No money.
 *   - With automatic release On, a group Invoice drafted at approval waits as
 *     a ready draft (waitingFor 'completed') and is released in the same
 *     transaction that completes the last task. Running again makes no second
 *     bill. Reopening the Deal does not un-release it.
 *   - Review M2 (review-batch6-db.md, lead decision 17 December 2026): the
 *     completion is recorded (deal_completions row, deal.completed /
 *     deal.reopened audit, bill run) only while customer documents are On;
 *     Off writes nothing (the read still computes live). An error while
 *     recording never fails the desk's task write. A repeat touch of a
 *     completed Deal writes nothing more. The two-session race (M1) is in
 *     acc3-concurrency.test.ts (real Postgres only).
 *
 * Every scenario runs inside ONE rolled-back owner transaction. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
});
afterAll(async () => {
  await db?.close();
});

const h = relbHelpers(() => db);
const { one, owner } = h;

const SQL = {
  completion: 'select public.deal_completion($1) as r',
  setPilot: 'select public.admin_set_bill_pilot_branches($1, $2::uuid[], $3) as r',
  summary: 'select public.deal_bill_summary($1) as r',
  list: 'select public.bills_by_deal($1::jsonb, $2, $3) as r',
};

type Completion = { completed: boolean; completedAt: string | null; openServices: number };

const completed = async (deal: string = DEAL) => (await owner<{ c: boolean }>('select authz.deal_completed($1) as c', [deal]))[0]!.c;
const completionRow = async (deal: string = DEAL) => (await owner<{ first: string; at: string | null }>(
  'select first_completed_at::text as first, completed_at::text as at from public.deal_completions where deal_id = $1', [deal]))[0] ?? null;
const invoices = (deal: string = DEAL) => owner<{ id: string; status: string; number: string | null; auto_state: string | null; bill_group_id: string | null }>(
  `select id, status, number, auto_state, bill_group_id from public.customer_documents where deal_id = $1 and kind = 'invoice' order by created_at, id`, [deal]);

async function pilotOn(deal: string = DEAL): Promise<void> {
  const [d] = await owner<{ e: string; b: string }>('select legal_entity_id as e, branch_id as b from public.deals where id = $1', [deal]);
  await one(SUPER, SQL.setPilot, [d!.e, [d!.b], REASON]);
}

describe('authz.deal_completed and public.deal_completion', () => {
  it('no confirmed booking: not completed; tasks open: not completed with the open services counted; last task done: completed', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      expect(await completed()).toBe(false);
      expect(await one<Completion>(OWNER, SQL.completion, [DEAL])).toMatchObject({ completed: false, completedAt: null });

      const b = await h.approvedBooking(DEAL, { items: [HOTEL_ITEM, HOTEL_ITEM] });
      expect(await completed()).toBe(false);
      expect(await one<Completion>(OWNER, SQL.completion, [DEAL])).toEqual({ completed: false, completedAt: null, openServices: 2 });
      expect(await completionRow()).toBeNull();

      const supplierId = await h.supplierConfirmed(h.taskOf(b, 'hotel', 0));
      expect(await completed(), 'one hotel task still open').toBe(false);
      expect((await one<Completion>(OWNER, SQL.completion, [DEAL])).openServices).toBe(1);

      await h.supplierConfirmed(h.taskOf(b, 'hotel', 1), supplierId);
      expect(await completed()).toBe(true);
      const read = await one<Completion>(OWNER, SQL.completion, [DEAL]);
      expect(read).toMatchObject({ completed: true, openServices: 0 });
      expect(read.completedAt).not.toBeNull();
      const row = await completionRow();
      expect(row).not.toBeNull();
      expect(row!.at).not.toBeNull();
      const audits = await h.audits('deal.completed');
      expect(audits).toHaveLength(1);
      expect(audits[0]!.details).toMatchObject({ dealId: DEAL, rule: 'deal_completed' });
      // No money in the read, and every reader of the Deal gets the same answer (desks included).
      expect(JSON.stringify(read)).not.toMatch(/paise|selling|cost|price|total/i);
      for (const actor of [MANAGER, ACC]) expect(await one<Completion>(actor, SQL.completion, [DEAL]), String(actor.userId)).toMatchObject({ completed: true });
    });
  });

  it('a live change request reopens the Deal (audited); withdrawing it completes it again', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      const c = await h.committedDeal([]);
      expect(await completed()).toBe(true);
      const cr = await h.requestChange({ itemIds: [c.hotelItem] });
      expect(await completed(), 'a requested change is live').toBe(false);
      expect(await one<Completion>(OWNER, SQL.completion, [DEAL])).toMatchObject({ completed: false, completedAt: null });
      expect((await completionRow())!.at).toBeNull();
      expect(await h.audits('deal.reopened')).toHaveLength(1);
      await one(OWNER, 'select public.booking_change_request_withdraw($1, $2, $3, $4) as r',
        [cr.changeRequestId, (await h.crRow(cr.changeRequestId)).row_version, REASON, rid()]);
      expect(await completed()).toBe(true);
      expect(await h.audits('deal.completed')).toHaveLength(2);
    });
  });

  it('a cancelled service does not count; a service without any task keeps the Deal open', async () => {
    await asOwner(db, async () => {
      const b = await h.approvedBooking(DEAL, { items: [HOTEL_ITEM, HOTEL_ITEM] });
      await h.supplierConfirmed(h.taskOf(b, 'hotel', 0));
      expect(await completed()).toBe(false);
      // SYNTHETIC FIXTURE STEP (rolled back): the second hotel cancelled with its task closed, bypassing the guards
      // (replica mode skips the foreign keys; fulfilment_tasks_closed_together still needs every closed column).
      await owner(`set local session_replication_role = replica`);
      await owner(`update public.service_items set state = 'cancelled' where id = $1`, [b.itemIds[1]]);
      await owner(`update public.fulfilment_tasks set closed_state = 'cancelled', closed_at = now(), closed_by = $2, closed_change_request_id = gen_random_uuid()
                   where service_item_id = $1`, [b.itemIds[1], OWNER.userId]);
      await owner(`set local session_replication_role = origin`);
      expect(await completed(), 'the cancelled hotel is ignored').toBe(true);
      // The live hotel without any open task: the rule needs a task per live service.
      await owner(`set local session_replication_role = replica`);
      await owner(`update public.fulfilment_tasks set closed_state = 'withdrawn', closed_at = now(), closed_by = $2, closed_change_request_id = gen_random_uuid()
                   where service_item_id = $1`, [b.itemIds[0], OWNER.userId]);
      await owner(`set local session_replication_role = origin`);
      expect(await completed(), 'no task left on a live service').toBe(false);
    });
  });

  it('readers who cannot read the Deal get null; the table is closed to every API role', async () => {
    await asOwner(db, async () => {
      await h.approvedBooking();
      expect(await one(SALES_B, SQL.completion, [DEAL]), 'Sales who does not own or share the Deal').toBeNull();
      expect(await one(OWNER, SQL.completion, [rid()])).toBeNull();
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const [p] = await owner<{ ok: boolean }>(`select has_table_privilege($1, 'public.deal_completions', 'select') as ok`, [role]);
        expect(p!.ok, role).toBe(false);
      }
      expect(await h.canExecute('authenticated', 'public.deal_completion(uuid)')).toBe(true);
      expect(await h.canExecute('anon', 'public.deal_completion(uuid)')).toBe(false);
      for (const sig of ['authz.deal_completed(uuid)', 'authz.deal_open_services(uuid)']) {
        for (const role of ['anon', 'authenticated', 'service_role']) expect(await h.canExecute(role, sig), `${role} ${sig}`).toBe(false);
      }
    });
  });
});

/** Fires authz.deal_completion_touch for `deal` through a temp table insert trigger (test probe, dropped at the end of the rolled-back transaction). */
async function touch(deal: string = DEAL): Promise<void> {
  await owner('create temporary table if not exists b6_touch_probe (deal_id uuid) on commit drop');
  await owner('drop trigger if exists b6_touch_probe on b6_touch_probe');
  await owner('create trigger b6_touch_probe after insert on b6_touch_probe for each row execute function authz.deal_completion_touch()');
  await owner('insert into b6_touch_probe values ($1)', [deal]);
}
const docsEnabled = async (deal: string = DEAL) => (await owner<{ on: boolean }>(
  'select authz.cdoc_enabled(d.legal_entity_id) as on from public.deals d where d.id = $1', [deal]))[0]!.on;

describe('review M2: recorded only while customer documents are On; never fails the desk', () => {
  it('documents Off: the Deal completes (live read) but nothing is written: no row, no audit', async () => {
    await asOwner(db, async () => {
      await h.people();
      expect(await docsEnabled(), 'fixture: customer documents Off').toBe(false);
      const b = await h.approvedBooking();
      await h.supplierConfirmed(h.taskOf(b, 'hotel'));
      expect(await completed()).toBe(true);
      expect(await one<Completion>(OWNER, SQL.completion, [DEAL])).toEqual({ completed: true, completedAt: null, openServices: 0 });
      expect(await completionRow()).toBeNull();
      expect(await h.audits('deal.completed')).toHaveLength(0);
      await touch();
      expect(await completionRow()).toBeNull();
      expect(await h.audits('deal.completed')).toHaveLength(0);
    });
  });

  it('documents On: recorded once; a repeat touch of the completed Deal writes nothing more', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      const b = await h.approvedBooking();
      await h.supplierConfirmed(h.taskOf(b, 'hotel'));
      const row = await completionRow();
      expect(row).not.toBeNull();
      expect(row!.at).not.toBeNull();
      expect(await h.audits('deal.completed')).toHaveLength(1);
      await touch();
      await touch();
      expect(await completionRow()).toEqual(row);
      expect(await h.audits('deal.completed')).toHaveLength(1);
      expect(await h.audits('deal.reopened')).toHaveLength(0);
    });
  });

  it('an error while recording the completion never fails the task update: the confirmation commits, nothing is recorded', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      const b = await h.approvedBooking();
      const task = h.taskOf(b, 'hotel');
      // SYNTHETIC FAULT (rolled back with the scenario): every new deal_completions row is refused.
      await owner('alter table public.deal_completions add constraint b6_test_completion_fails check (deal_id is null) not valid');
      await h.supplierConfirmed(task);
      expect((await h.taskRow(task)).status, 'the desk command went through').toBe('supplier_confirmed');
      expect(await completed()).toBe(true);
      expect(await completionRow()).toBeNull();
      expect(await h.audits('deal.completed')).toHaveLength(0);
      expect((await h.pending()).filter((p) => p.deal_id === DEAL), 'automatic bills Off: nothing queued').toEqual([]);
      // The fault gone, the next touch records it.
      await owner('alter table public.deal_completions drop constraint b6_test_completion_fails');
      await touch();
      expect(await completionRow()).not.toBeNull();
      expect(await h.audits('deal.completed')).toHaveLength(1);
    });
  });

  it('with automatic bills On, the same error queues the Deal for the sweep (SQLSTATE only)', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, true);
      const b = await h.approvedBooking();
      await owner('alter table public.deal_completions add constraint b6_test_completion_fails check (deal_id is null) not valid');
      await h.supplierConfirmed(h.taskOf(b, 'hotel'));
      expect(await completionRow()).toBeNull();
      expect((await h.pending()).filter((p) => p.deal_id === DEAL)).toEqual([{ deal_id: DEAL, reason_code: '23514' }]);
    });
  });
});

describe('group bills wait for "Deal completed" (D10)', () => {
  it('automatic release On: the approval draft waits; completing the last task releases it in the same transaction, once', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, true);
      await pilotOn();
      const b = await h.approvedBooking();
      let [inv] = await invoices();
      expect(inv).toMatchObject({ status: 'draft', auto_state: 'ready', number: null });
      expect(inv!.bill_group_id).not.toBeNull();

      // Reads: the Accounts row says it waits for completion; the ready filter lists it.
      type Summary = { dealCompleted: boolean; dealCompletedAt: string | null };
      expect(await one<Summary>(ACC, SQL.summary, [DEAL])).toMatchObject({ dealCompleted: false, dealCompletedAt: null });
      type List = { items: Array<{ dealId: string }> };
      expect((await one<List>(ACC, SQL.list, [JSON.stringify({ ready: true }), null, 25])).items).toEqual([]);
      await h.refusedHint(ACC, SQL.list, [JSON.stringify({ ready: 'yes' }), null, 25], 'invalid_input', /ready/, '22023');

      // Re-running the rule while the task is open changes nothing.
      await owner(SQL3.autoRun, [DEAL, 'inv_on_approval']);
      expect((await invoices()).map((d) => d.status)).toEqual(['draft']);

      await h.supplierConfirmed(h.taskOf(b, 'hotel'));
      expect(await completed()).toBe(true);
      [inv] = await invoices();
      expect(inv).toMatchObject({ status: 'released' });
      expect(inv!.number).toMatch(/-HTL-INV-1$/);
      expect(await one<Summary>(ACC, SQL.summary, [DEAL])).toMatchObject({ dealCompleted: true });

      // Running twice makes no second bill.
      await owner(SQL3.autoRun, [DEAL, 'deal_completed']);
      await owner(SQL3.autoRun, [DEAL, 'inv_on_approval']);
      expect(await invoices()).toHaveLength(1);
    });
  });

  it('the ready filter lists a Deal whose waiting bill can now be released (automatic release Off)', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, false);
      await pilotOn();
      const b = await h.approvedBooking();
      await h.supplierConfirmed(h.taskOf(b, 'hotel'));
      const [inv] = await invoices();
      expect(inv).toMatchObject({ status: 'draft', auto_state: 'ready' });
      type List = { items: Array<{ dealId: string; bills: Array<{ waitingFor: string | null; dealCompleted: boolean }> }> };
      const ready = await one<List>(ACC, SQL.list, [JSON.stringify({ ready: true }), null, 25]);
      expect(ready.items.map((i) => i.dealId)).toEqual([DEAL]);
      for (const actor of [PURCHASE, OWNER]) expect(await one(actor, SQL.list, [JSON.stringify({ ready: true }), null, 25]), String(actor.userId)).toBeNull();
    });
  });

  it('reopening the Deal never un-releases a bill', async () => {
    await asOwner(db, async () => {
      await h.people();
      await h.docsOn();
      await h.autoBills(true, true);
      await pilotOn();
      const b = await h.approvedBooking();
      await h.supplierConfirmed(h.taskOf(b, 'hotel'));
      expect((await invoices())[0]).toMatchObject({ status: 'released' });
      await h.changesOn();
      await h.requestChange({ itemIds: [b.itemIds[0]!] });
      expect(await completed()).toBe(false);
      expect((await invoices())[0]).toMatchObject({ status: 'released' });
    });
  });
});
