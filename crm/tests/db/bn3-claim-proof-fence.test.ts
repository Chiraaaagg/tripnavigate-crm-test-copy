import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Actor, FIXTURE_USERS as U, type TestDb, asOwner, createTestDb, resetActor } from '../helpers/db';
import { ACCOUNTS_DETAIL, CLAIMS_SUITE_LOCK, VISA, claimHelpers } from './b11-claims-support';
import { ANON, DEAL, PURCHASE, SALES, SALES_B, SUPER, rid, sha } from './finance-support';

/**
 * Batch 4 (BN3, owner issue 12), migrations 20261219000200 to 0220: who may
 * never touch a proof Sales attached to a reported customer payment.
 *
 *   - Purchase-only, Flight-only, Visa-only, Super Admin, Sales of another
 *     Deal and Accounts of another company: begin, finish, remove and
 *     download are refused (Purchase never sees customer payment proof);
 *   - deal_payment_claims is null and accounts_deal_detail answers nothing
 *     for the three desks;
 *   - the table has row level security, the restrictive session policy and
 *     no privilege; the four commands run for authenticated only; the two
 *     trigger helpers for nobody;
 *   - only the four commands and the two claim JSON builders read the table,
 *     so no Purchase, Flight or Visa task read can carry a proof.
 *
 * Every scenario runs in one rolled-back owner transaction. Synthetic data only.
 */

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb();
  if (db.mode === 'postgres') await db.query('select pg_advisory_lock($1::bigint)', [CLAIMS_SUITE_LOCK]);
});
afterAll(async () => {
  await db?.close();
});

const h = claimHelpers(() => db);

const BEGIN = 'select public.payment_claim_proof_begin($1, $2, $3, $4, $5, $6) as r';
const FINISH = 'select public.payment_claim_proof_finish($1, $2) as r';
const REMOVE = 'select public.payment_claim_proof_remove($1) as r';
const DOWNLOAD = 'select public.payment_claim_proof_authorize_download($1) as r';

/** Purchase Jodhpur becomes Flight-only (as b11-claims-access.test.ts). */
const FLIGHT_ONLY: Actor = { userId: U.purchaseJodhpur };
async function makeFlightOnly(): Promise<void> {
  await resetActor(db);
  await h.owner(`update public.memberships set status = 'inactive' where user_id = $1 and role_code = 'purchase'`, [U.purchaseJodhpur]);
  await h.owner(
    `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
     select $1, b.legal_entity_id, b.id, 'flight', 'active' from public.branches b where b.code = 'JDH'`,
    [U.purchaseJodhpur],
  );
}

/** Sales Entity B also becomes Accounts of its own company (another company than DEAL's). */
const OTHER_ACCOUNTS: Actor = { userId: U.salesEntityB };
async function makeOtherCompanyAccounts(): Promise<void> {
  await resetActor(db);
  await h.owner(
    `insert into public.memberships (user_id, legal_entity_id, branch_id, role_code, status)
     select m.user_id, m.legal_entity_id, m.branch_id, 'accounts', 'active' from public.memberships m
     where m.user_id = $1 and m.status = 'active' limit 1`,
    [U.salesEntityB],
  );
}

/** A reported cash claim on DEAL with one stored proof and one pending upload, both by SALES. */
async function scenario() {
  await h.bookedDeal();
  const claimId = (await h.report(SALES, h.cashClaim())).id;
  const stored = await h.one<{ proofId: string; objectPath: string }>(SALES, BEGIN, [claimId, 'synthetic-proof.pdf', 'application/pdf', 2048, sha(), rid()]);
  await resetActor(db);
  await h.owner(`insert into storage.objects (bucket_id, name, metadata) values ('finance-evidence', $1, jsonb_build_object('size', 2048::bigint))`, [stored.objectPath]);
  await h.one(SALES, FINISH, [stored.proofId, true]);
  const pending = await h.one<{ proofId: string }>(SALES, BEGIN, [claimId, 'synthetic-slip.pdf', 'application/pdf', 2048, sha(), rid()]);
  return { claimId, stored: stored.proofId, pending: pending.proofId };
}

async function allRefused(actor: Actor, s: { claimId: string; stored: string; pending: string }): Promise<void> {
  await h.refused(actor, BEGIN, [s.claimId, 'synthetic-proof.pdf', 'application/pdf', 2048, sha(), rid()], '42501', 'not_authorized');
  await h.refused(actor, FINISH, [s.pending, true], '42501', 'not_authorized');
  await h.refused(actor, REMOVE, [s.stored], '42501', 'not_authorized');
  await h.refused(actor, DOWNLOAD, [s.stored], '42501', 'not_authorized');
}

describe('people outside the Deal and Accounts', () => {
  it('Purchase-only, Visa-only, Super Admin, Sales of another Deal and Accounts of another company are refused', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await makeOtherCompanyAccounts();
      for (const actor of [PURCHASE, VISA, SUPER, SALES_B, OTHER_ACCOUNTS]) await allRefused(actor, s);
      await h.refused(ANON, DOWNLOAD, [s.stored], '42501');
      await h.refused({ ...SALES, aal: 'aal1' }, DOWNLOAD, [s.stored], '42501', 'not_authorized');
      // Nothing changed for the people refused.
      expect(await h.owner<{ status: string }>('select status from public.customer_payment_claim_proofs where id = $1', [s.stored])).toEqual([{ status: 'stored' }]);
    });
  });

  it('Flight-only is refused', async () => {
    await asOwner(db, async () => {
      const s = await scenario();
      await makeFlightOnly();
      await allRefused(FLIGHT_ONLY, s);
    });
  });

  it('the Sales and Accounts reads answer nothing to Purchase, Flight and Visa', async () => {
    await asOwner(db, async () => {
      await scenario();
      for (const actor of [PURCHASE, VISA]) {
        expect(await h.salesView(actor)).toBeNull();
        expect(await h.one(actor, ACCOUNTS_DETAIL, [DEAL])).toBeNull();
      }
      await makeFlightOnly();
      expect(await h.salesView(FLIGHT_ONLY)).toBeNull();
      expect(await h.one(FLIGHT_ONLY, ACCOUNTS_DETAIL, [DEAL])).toBeNull();
    });
  });
});

describe('table and function privileges', () => {
  it('the table has RLS, one restrictive policy and no privilege; rows are not readable directly', async () => {
    await asOwner(db, async () => {
      await scenario();
      const policies = await h.owner<{ policyname: string; permissive: string }>(
        `select policyname, permissive from pg_policies where schemaname = 'public' and tablename = 'customer_payment_claim_proofs'`,
      );
      expect(policies).toEqual([{ policyname: 'require_valid_session', permissive: 'RESTRICTIVE' }]);
      const [rls] = await h.owner<{ relrowsecurity: boolean }>(`select relrowsecurity from pg_class where oid = 'public.customer_payment_claim_proofs'::regclass`);
      expect(rls!.relrowsecurity).toBe(true);
      for (const role of ['anon', 'authenticated', 'service_role']) {
        for (const priv of ['select', 'insert', 'update', 'delete']) {
          const [row] = await h.owner<{ ok: boolean }>(`select has_table_privilege($1, 'public.customer_payment_claim_proofs', $2) as ok`, [role, priv]);
          expect(row!.ok, `${role} ${priv}`).toBe(false);
        }
      }
      for (const actor of [SALES, PURCHASE, SUPER]) await h.refused(actor, 'select * from public.customer_payment_claim_proofs limit 1', [], '42501');
    });
  });

  it('the four commands run for authenticated only; the trigger helpers for nobody', async () => {
    await asOwner(db, async () => {
      const commands = [
        'public.payment_claim_proof_begin(uuid, text, text, integer, text, uuid)',
        'public.payment_claim_proof_finish(uuid, boolean)',
        'public.payment_claim_proof_remove(uuid)',
        'public.payment_claim_proof_authorize_download(uuid)',
      ];
      for (const fn of commands) {
        for (const [role, expected] of [['authenticated', true], ['anon', false], ['service_role', false], ['public', false]] as const) {
          if (role === 'public') {
            const [row] = await h.owner<{ ok: boolean }>(
              `select exists (select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                 where p.oid = $1::regprocedure and a.grantee = 0 and a.privilege_type = 'EXECUTE') as ok`,
              [fn],
            );
            expect(row!.ok, `${fn} public`).toBe(expected);
          } else {
            const [row] = await h.owner<{ ok: boolean }>(`select has_function_privilege($1, $2, 'execute') as ok`, [role, fn]);
            expect(row!.ok, `${fn} ${role}`).toBe(expected);
          }
        }
        const [def] = await h.owner<{ secdef: boolean; config: string[] | null }>(
          `select p.prosecdef as secdef, p.proconfig as config from pg_proc p where p.oid = $1::regprocedure`,
          [fn],
        );
        expect(def!.secdef).toBe(true);
        expect(def!.config).toContain('search_path=""');
      }
      for (const fn of ['authz.claim_proof_no_delete()', 'authz.claim_proof_guard()']) {
        for (const role of ['anon', 'authenticated', 'service_role']) {
          const [row] = await h.owner<{ ok: boolean }>(`select has_function_privilege($1, $2, 'execute') as ok`, [role, fn]);
          expect(row!.ok, `${fn} ${role}`).toBe(false);
        }
      }
    });
  });

  it('only the four commands and the two claim JSON builders read the table (no task read carries a proof)', async () => {
    await asOwner(db, async () => {
      const readers = await h.owner<{ name: string }>(
        `select n.nspname || '.' || p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where p.prosrc ilike '%customer_payment_claim_proofs%' order by 1`,
      );
      expect(readers.map((r) => r.name)).toEqual([
        'authz.finance_claim_accounts_json',
        'authz.finance_claim_sales_json',
        'public.payment_claim_proof_authorize_download',
        'public.payment_claim_proof_begin',
        'public.payment_claim_proof_finish',
        'public.payment_claim_proof_remove',
      ]);
    });
  });
});
