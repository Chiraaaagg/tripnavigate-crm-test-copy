import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountsDealLookupSchema } from '@/modules/finance/dto';
import { type TestDb, asOwner, createTestDb } from '../helpers/db';
import { ACC, DEAL, FLIGHT, MANAGER, OWNER, PURCHASE, accHelpers } from './acc-support';

/**
 * Issues batch 5 (QU5), migration 20261220000300_qu5_accounts_search
 * (contract-batch5-queues.md 3.3 and 9):
 *
 *   - public.accounts_deal_search(p_text): Deals whose reference contains the
 *     text, case-insensitive, exact match first, at most 10 with `more`;
 *     `%` and `_` match only literally; 1 character refuses invalid_input;
 *     another company's Deal is never returned; one audit row
 *     finance.deal_search with { found } and never the text.
 *   - public.accounts_payment_claims_search(p_filter, p_reference): the same
 *     items as accounts_payment_claims, narrowed to the reference, under the
 *     filter; nextAfter always null; refuses a non-Accounts caller.
 *
 * Extra Deals are copies of SYN-DEL-001 written with owner SQL under
 * session_replication_role = replica (same company, branch and owner, new
 * id and reference). Every scenario runs in one rolled-back owner
 * transaction. Synthetic data only.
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

const SEARCH = 'select public.accounts_deal_search($1) as r';
const CLAIMS = 'select public.accounts_payment_claims($1, null, null) as r';
const CLAIMS_SEARCH = 'select public.accounts_payment_claims_search($1, $2) as r';

type Found = { dealId: string; dealReference: string; dealTitle: string; branchName: string; hasConfirmedBooking: boolean };
type Search = { items: Found[]; more: boolean };
type ClaimsPage = { items: Array<Record<string, unknown> & { claimId: string; dealReference: string }>; hasMore: boolean; nextAfter: string | null; totalCount: number };

const search = async (text: string, actor = ACC) => one<Search>(actor, SEARCH, [text]);
const refs = (s: Search) => s.items.map((i) => i.dealReference);

/** Copies of SYN-DEL-001 with the given references. */
async function copies(references: string[]): Promise<void> {
  await owner('set local session_replication_role = replica');
  await owner(
    `insert into public.deals
     select (jsonb_populate_record(null::public.deals, to_jsonb(d) || jsonb_build_object('id', gen_random_uuid(), 'reference', r.ref))).*
     from public.deals d, unnest($2::text[]) as r(ref)
     where d.id = $1::uuid`,
    [DEAL, references]);
  await owner('set local session_replication_role = origin');
}

describe('accounts_deal_search: matching', () => {
  it('part of a reference, any case; the exact match first, then by reference; the lookup item shape', async () => {
    await asOwner(db, async () => {
      await copies(['SYN-QU5-B', 'ASYN-QU5-B', 'SYN-QU5-B1']);
      expect(refs(await search('qu5-b'))).toEqual(['ASYN-QU5-B', 'SYN-QU5-B', 'SYN-QU5-B1']);
      expect(refs(await search('syn-qu5-b'))).toEqual(['SYN-QU5-B', 'ASYN-QU5-B', 'SYN-QU5-B1']);
      const s = await search('  SYN-QU5-B1  ');
      expect(refs(s)).toEqual(['SYN-QU5-B1']);
      expect(s.more).toBe(false);
      expect(Object.keys(s.items[0]!).sort()).toEqual(['branchName', 'dealId', 'dealReference', 'dealTitle', 'hasConfirmedBooking']);
      expect(AccountsDealLookupSchema.parse(s.items[0])).toMatchObject({ branchName: expect.any(String), hasConfirmedBooking: false });
      // The fixture Deal still matches by part of its reference.
      expect(refs(await search('del-001'))).toContain('SYN-DEL-001');
    });
  });

  it('% and _ typed in the box match only literally', async () => {
    await asOwner(db, async () => {
      await copies(['SYN-Q%5-1', 'SYN-QA5-1', 'SYN-R_7-1', 'SYN-RX7-1', 'SYN-S\\9-1', 'SYN-SX9-1']);
      expect(refs(await search('Q%5'))).toEqual(['SYN-Q%5-1']);
      expect(refs(await search('R_7'))).toEqual(['SYN-R_7-1']);
      expect(refs(await search('S\\9'))).toEqual(['SYN-S\\9-1']);
      expect(refs(await search('%%'))).toEqual([]);
    });
  });

  it('at most 10, with more; fewer than 11 matches has no more', async () => {
    await asOwner(db, async () => {
      await copies(Array.from({ length: 12 }, (_, i) => `SYN-QC-${String(i + 1).padStart(2, '0')}`));
      const s = await search('SYN-QC-');
      expect(s.items).toHaveLength(10);
      expect(s.more).toBe(true);
      expect(refs(s)).toEqual(Array.from({ length: 10 }, (_, i) => `SYN-QC-${String(i + 1).padStart(2, '0')}`));
      const nine = await search('SYN-QC-0');
      expect(nine.items).toHaveLength(9);
      expect(nine.more).toBe(false);
    });
  });

  it('another company\'s Deal is never returned', async () => {
    await asOwner(db, async () => {
      expect(await search('SYN-B-001')).toEqual({ items: [], more: false });
      expect(refs(await search('SYN-')).filter((r) => r.startsWith('SYN-B-'))).toEqual([]);
    });
  });

  it('text shorter than 2, longer than 60 or with a control character refuses invalid_input', async () => {
    await asOwner(db, async () => {
      for (const text of ['Q', ' Q ', '', 'X'.repeat(61), 'SYN\nDEL', 'SYN\tDEL']) {
        await h.refused(ACC, SEARCH, [text], 'invalid_input', '22023');
      }
      await h.refused(ACC, SEARCH, [null], 'invalid_input', '22023');
    });
  });
});

describe('accounts_deal_search: audit', () => {
  it('one audit row finance.deal_search per search, with found and never the text', async () => {
    await asOwner(db, async () => {
      await copies(['SYN-QU5-AUD-1', 'SYN-QU5-AUD-2']);
      const count = async () => (await owner<{ n: number }>(`select count(*)::int as n from public.audit_events where action = 'finance.deal_search'`))[0]!.n;
      const before = await count();
      await search('qu5-aud');
      await search('SYN-NOTHING-HERE');
      expect(await count()).toBe(before + 2);
      const rows = await owner<{ details: Record<string, unknown>; target_type: string; target_id: string | null; legal_entity_id: string | null }>(
        `select details, target_type, target_id, legal_entity_id from public.audit_events where action = 'finance.deal_search'`);
      expect(rows.map((r) => r.details.found).sort()).toEqual([0, 2]);
      for (const r of rows) {
        expect(Object.keys(r.details)).toEqual(['found']);
        expect(r).toMatchObject({ target_type: 'deal', target_id: null });
        expect(r.legal_entity_id).not.toBeNull();
        expect(JSON.stringify(r).toLowerCase()).not.toMatch(/qu5-aud|nothing-here/);
      }
    });
  });
});

describe('accounts_payment_claims_search', () => {
  it('the same items as accounts_payment_claims, narrowed to the reference and the filter; no cursor', async () => {
    await asOwner(db, async () => {
      await h.cl.bookedDeal();
      const claim = await h.cl.report(OWNER, await h.cl.bankClaim({ amountPaise: '400000' }));
      const list = await one<ClaimsPage>(ACC, CLAIMS, ['all']);
      const mine = list.items.filter((i) => i.dealReference.includes('DEL-001'));
      expect(mine.map((i) => i.claimId)).toContain(claim.id);

      const found = await one<ClaimsPage>(ACC, CLAIMS_SEARCH, ['all', 'del-001']);
      expect(found.items).toEqual(mine);
      expect(found).toMatchObject({ nextAfter: null, hasMore: false, totalCount: mine.length });
      expect((await one<ClaimsPage>(ACC, CLAIMS_SEARCH, ['reported', 'DEL-001'])).items.map((i) => i.claimId)).toContain(claim.id);
      expect((await one<ClaimsPage>(ACC, CLAIMS_SEARCH, ['linked', 'DEL-001'])).items).toEqual([]);
      expect((await one<ClaimsPage>(ACC, CLAIMS_SEARCH, ['all', 'SYN-DEL-002'])).items).toEqual([]);
    });
  });

  it('refuses a bad filter, a short reference and a non-Accounts caller', async () => {
    await asOwner(db, async () => {
      await h.refused(ACC, CLAIMS_SEARCH, ['everything', 'DEL-001'], 'invalid_input', '22023');
      await h.refused(ACC, CLAIMS_SEARCH, ['all', 'D'], 'invalid_input', '22023');
      await h.refused(ACC, CLAIMS_SEARCH, ['all', 'X'.repeat(61)], 'invalid_input', '22023');
      for (const actor of [PURCHASE, OWNER, MANAGER]) await h.refused(actor, CLAIMS_SEARCH, ['all', 'DEL-001'], 'not_authorized', '42501');
    });
  });
});

describe('the finance gate', () => {
  async function setEnvironment(env: string): Promise<void> {
    await owner('alter table public.deployment_settings disable trigger deployment_settings_refuse_operational_with_synthetic');
    await owner('update public.deployment_settings set environment = $1 where id', [env]);
    await owner('alter table public.deployment_settings enable trigger deployment_settings_refuse_operational_with_synthetic');
  }

  it('both searches refuse every caller without Accounts (Sales, Purchase, the Manager, Flight)', async () => {
    await asOwner(db, async () => {
      for (const actor of [OWNER, PURCHASE, MANAGER, FLIGHT]) {
        await h.refused(actor, SEARCH, ['DEL-001'], 'not_authorized', '42501');
        await h.refused(actor, CLAIMS_SEARCH, ['all', 'DEL-001'], 'not_authorized', '42501');
      }
    });
  });

  it('a closed gate refuses both searches with its token: unset environment_unset, staging not_configured', async () => {
    await asOwner(db, async () => {
      for (const [env, token] of [['unset', 'environment_unset'], ['staging', 'not_configured']] as const) {
        await setEnvironment(env);
        await h.refused(ACC, SEARCH, ['DEL-001'], token, '55000');
        await h.refused(ACC, CLAIMS_SEARCH, ['all', 'DEL-001'], token, '55000');
      }
    });
  });

  it('a Deal behind the gate (a real Deal in the test environment) is never returned', async () => {
    await asOwner(db, async () => {
      await copies(['SYN-QU5-GATE-1', 'SYN-QU5-GATE-2']);
      // Rolled back with the test: lets one synthetic copy carry the real flag without Bitrix provenance (as finance-race-caps).
      await owner('alter table public.deals drop constraint deals_provenance');
      await owner('alter table public.deals drop constraint if exists deals_source_assigned_by_provenance');
      await owner('set local session_replication_role = replica');
      await owner(`update public.deals set is_synthetic = false where reference = 'SYN-QU5-GATE-2'`);
      await owner('set local session_replication_role = origin');
      expect(refs(await search('QU5-GATE'))).toEqual(['SYN-QU5-GATE-1']);
    });
  });
});

describe('privileges', () => {
  it('the two reads are security definer with an empty search_path, executable by authenticated only; the escape helper by nobody', async () => {
    const rows = await db.query<{ fn: string; secdef: boolean; config: string[] | null; volatile: string; anon: boolean; auth: boolean; svc: boolean }>(
      `select p.oid::regprocedure::text as fn, p.prosecdef as secdef, p.proconfig as config, p.provolatile::text as volatile,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth,
              has_function_privilege('service_role', p.oid, 'execute') as svc
       from pg_proc p
       where p.oid in ('public.accounts_deal_search(text)'::regprocedure, 'public.accounts_payment_claims_search(text,text,integer)'::regprocedure,
                       'authz.qu5_like_escape(text)'::regprocedure)
       order by 1`);
    expect(rows).toEqual([
      { fn: 'authz.qu5_like_escape(text)', secdef: true, config: ['search_path=""'], volatile: 'i', anon: false, auth: false, svc: false },
      { fn: 'accounts_deal_search(text)', secdef: true, config: ['search_path=""'], volatile: 'v', anon: false, auth: true, svc: false },
      { fn: 'accounts_payment_claims_search(text,text,integer)', secdef: true, config: ['search_path=""'], volatile: 's', anon: false, auth: true, svc: false },
    ].sort((a, b) => a.fn.localeCompare(b.fn)));
  });
});
