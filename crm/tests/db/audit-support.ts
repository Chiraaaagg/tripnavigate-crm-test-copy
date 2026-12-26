import { type Actor, type TestDb, asOwner, resetActor } from '../helpers/db';
import {
  ACC, DEAL, HOTEL, HOTEL_ITEM, type Item, PURCHASE, SQLB, relbHelpers, rid,
} from './acc3-relb-support';
import { SQL } from './acc-support';

/**
 * Support of the audit scenarios (branch claude/bug-audit-tests). A scenario
 * runs once inside one rolled-back owner transaction and returns plain values;
 * the tests then compare those values with what the workflow rules say. The
 * same observation serves a normal test ("today") and, where the two differ,
 * an `it.fails` test ("expected"), so the rest of the run stays readable.
 * Synthetic data only.
 */

/** Runs `scenario` once per file, in its own rolled-back transaction, and prints what it saw. */
export function observed<T>(name: string, getDb: () => TestDb, scenario: () => Promise<T>): () => Promise<T> {
  let seen: Promise<T> | undefined;
  return () => {
    seen ??= asOwner(getDb(), scenario).then((value) => {
      console.info(`[audit] ${name} | ${JSON.stringify(value)}`);
      return value;
    });
    return seen;
  };
}

export type Answer = { ok: true; value: unknown } | { ok: false; error: string; code?: string };
/** One word for a command's answer: 'ok' or the refusal it gave. */
export const word = (a: Answer): string => (a.ok ? 'ok' : a.error);

export const SECOND_HOTEL: Item = { ...HOTEL_ITEM, facts: { ...HOTEL, hotelName: 'Synthetic Second Hotel (fixture)' } };

export function auditHelpers(getDb: () => TestDb) {
  const h = relbHelpers(getDb);
  const db = () => getDb();
  const { one, owner } = h;

  const packageApproval = async (on: boolean) => {
    await resetActor(db());
    await owner('update public.workflow_settings set package_single_approval = $1 where id', [on]);
  };
  /** The one approval of the package by Accounts, which also opens every hotel. */
  async function approvePackage(versionId: string): Promise<void> {
    const [r] = await owner<{ row_version: number }>(
      'select row_version from public.accounts_booking_reviews where booking_version_id = $1', [versionId]);
    await one(ACC, SQL.reviewApprove, [versionId, r?.row_version ?? 0, rid()]);
  }
  /** Package approval On, both booking-change switches On, the items booked on DEAL and the package approved. */
  async function approvedDeal(items: Item[], opts: Parameters<typeof h.draft>[1] = {}) {
    await h.people();
    await packageApproval(true);
    const b = await h.book(items, opts);
    await approvePackage(b.versionId);
    await h.changesOn();
    await h.serviceChangesOn();
    return b;
  }
  /** Cost agreed and booking request sent: the task waits only for the supplier's confirmation. */
  async function readyToConfirm(taskId: string, cost = '10000000', actor: Actor = PURCHASE): Promise<string> {
    const supplierId = await h.purchaseSupplier();
    await h.purchaseCost(taskId, supplierId, cost, actor);
    await h.goAhead(taskId, false);
    return supplierId;
  }
  async function supplierBooked(taskId: string, cost = '10000000'): Promise<string> {
    const supplierId = await readyToConfirm(taskId, cost);
    await h.confirmSupplier(taskId);
    return supplierId;
  }
  /** Any helper call as an answer: a refusal is rolled back to a savepoint and named. */
  async function trying(run: () => Promise<unknown>): Promise<Answer> {
    await resetActor(db());
    await db().exec('savepoint audit_try');
    try {
      const value = await run();
      await resetActor(db());
      await db().exec('release savepoint audit_try');
      return { ok: true, value };
    } catch (e) {
      await db().exec('rollback to savepoint audit_try');
      await resetActor(db());
      const err = e as { message: string; code?: string };
      if (!err.code) throw e;
      return { ok: false, error: err.message, code: err.code };
    }
  }
  const versionRv = async (id: string) =>
    (await owner<{ v: number }>('select row_version as v from public.booking_versions where id = $1', [id]))[0]!.v;
  const withdraw = async (id: string, actor: Actor) =>
    one(actor, SQLB.crWithdraw, [id, (await h.crRow(id)).row_version, 'Synthetic reason: the customer changed the plan again', rid()]);

  /** What is stored about the passengers of a Deal, next to the list accepted with `versionId`. */
  async function passengers(versionId: string, deal: string = DEAL) {
    await resetActor(db());
    const accepted = (await owner<{ t: string }>(
      `select seq || ':' || full_name as t from public.booking_version_travellers where booking_version_id = $1 order by seq`, [versionId])).map((r) => r.t);
    const live = await owner<{ t: string; identity: boolean; files: number }>(
      `select t.seq || ':' || t.full_name as t,
              exists (select 1 from public.traveller_identities x where x.traveller_id = t.id) as identity,
              (select count(*)::int from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored') as files
       from public.deal_travellers t where t.deal_id = $1 order by t.seq`, [deal]);
    return { accepted, live: live.map((r) => r.t), identities: live.filter((r) => r.identity).length, files: live.reduce((n, r) => n + r.files, 0) };
  }

  return { ...h, packageApproval, approvePackage, approvedDeal, readyToConfirm, supplierBooked, trying, versionRv, withdraw, passengers };
}
