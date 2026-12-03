import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntakeConfig } from '@/modules/integration/intake-config';

/*
 * Phone search, Bitrix Lead look-up (phone-search-contract.md 6.3 to 6.5;
 * tests T-U-4, T-U-5 timeout and retry, T-U-6 mapping). A fake privileged
 * client and a fake fetch: nothing here reaches a real Supabase or Bitrix.
 * Synthetic numbers and ids only.
 */

const adminCreated = vi.fn();
let configRows: unknown[] = [];
vi.mock('@/lib/supabase/admin', () => ({
  createSupabaseAdminClient: () => {
    adminCreated();
    return {
      from(table: string) {
        const chain = {
          select: () => chain,
          eq: () => chain,
          then: (resolve: (v: unknown) => void) =>
            resolve(table === 'integration_intake_config' ? { data: configRows, error: null } : { data: null, error: { code: '42P01' } }),
        };
        return chain;
      },
    };
  },
}));

const { lookupLeadsByMobile, createLeadLookupBitrixClient } = await import('@/modules/search/server/lead-phone-lookup');
const { BitrixClientError } = await import('@/modules/integration/bitrix/client');

const M = '9000000001';
const PORTAL = 'synthetic.bitrix24.example';
const MEMBER = 'synthetic-member-1';
const L1 = '10000000-0000-4000-8000-000000000001';
const L2 = '10000000-0000-4000-8000-000000000002';
const L3 = '10000000-0000-4000-8000-000000000003';
const WEBHOOK = 'http://127.0.0.1:9/rest/1/synthcode1234/';

const CONFIG: IntakeConfig = {
  portalDomain: PORTAL,
  portalMemberId: MEMBER,
  categoryId: '0',
  categoryIds: ['0'],
  eligibleStageIds: [],
  cutoffAt: '2026-10-01T00:00:00Z',
  pilotLegalEntityId: null,
  pilotBranchId: null,
  enabled: true,
  lastReconciledAt: null,
};

const configRow = {
  portal_domain: PORTAL,
  portal_member_id: MEMBER,
  category_id: '0',
  eligible_category_ids: ['0'],
  eligible_stage_ids: [],
  cutoff_at: '2026-10-01T00:00:00Z',
  pilot_legal_entity_id: null,
  pilot_branch_id: null,
  enabled: true,
  last_reconciled_at: null,
  lead_intake_mode: 'scope',
  deal_intake_mode: 'scope',
};

/** The person's own session client: only crm_leads, recorded. */
function staffWith(rows: Array<{ id: string; source_lead_id: number }>, error: { code?: string } | null = null) {
  const reads: Array<Array<[string, unknown[]]>> = [];
  const supabase = {
    from(table: string) {
      const ops: Array<[string, unknown[]]> = [['from', [table]]];
      reads.push(ops);
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'in']) {
        chain[m] = (...args: unknown[]) => {
          ops.push([m, args]);
          return chain;
        };
      }
      chain.then = (resolve: (v: unknown) => void) => resolve(error ? { data: null, error } : { data: rows, error: null });
      return chain;
    },
  };
  return { staff: { supabase } as never, reads };
}

const deps = (over: Partial<Parameters<typeof lookupLeadsByMobile>[2] & object> = {}) => {
  const findLeadIdsByMobile = vi.fn(async () => ({ ids: ['202', '101', '303'], capped: false }));
  const order: string[] = [];
  const d = {
    runtimeAllowed: vi.fn(() => {
      order.push('runtime');
      return true;
    }),
    loadConfig: vi.fn(async () => {
      order.push('config');
      return CONFIG;
    }),
    bitrix: vi.fn(() => {
      order.push('bitrix');
      return { findLeadIdsByMobile };
    }),
    ...over,
  };
  return { d, findLeadIdsByMobile, order };
};

const ENV_KEYS = ['APP_ENV', 'VERCEL_ENV', 'BITRIX_WEBHOOK_BASE_URL', 'INTAKE_WORKER_SECRET', 'CRON_SECRET'] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  configRows = [];
  // Two equal trigger secrets would refuse the runtime gate; these tests set what they need.
  delete process.env.INTAKE_WORKER_SECRET;
  delete process.env.CRON_SECRET;
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('lookupLeadsByMobile with the production wiring', () => {
  it('a Preview build never reads Bitrix and never creates the privileged client', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.BITRIX_WEBHOOK_BASE_URL = WEBHOOK;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const { staff, reads } = staffWith([]);
    expect(await lookupLeadsByMobile(staff, M)).toEqual({ state: 'unavailable' });
    expect(adminCreated).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(reads).toHaveLength(0);
  });

  it('reads the one enabled config, asks Bitrix once (POST body only) and maps under the person session', async () => {
    delete process.env.VERCEL_ENV;
    process.env.APP_ENV = 'local';
    process.env.BITRIX_WEBHOOK_BASE_URL = WEBHOOK;
    configRows = [configRow];
    const requests: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        requests.push({ url, init });
        return new Response(JSON.stringify({ result: { LEAD: [303, '101'] } }), { status: 200 });
      }),
    );
    const { staff, reads } = staffWith([
      { id: L1, source_lead_id: 101 },
      { id: L3, source_lead_id: 303 },
    ]);
    expect(await lookupLeadsByMobile(staff, M)).toEqual({ state: 'checked', leadIds: [L3, L1], capped: false });
    expect(adminCreated).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(`${WEBHOOK}crm.duplicate.findbycomm.json`);
    expect(requests[0]!.url).not.toContain(M);
    expect(requests[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      type: 'PHONE',
      entity_type: 'LEAD',
      values: [M, `+91${M}`, `91${M}`, `0${M}`],
    });
    expect(reads).toEqual([
      [
        ['from', ['crm_leads']],
        ['select', ['id, source_lead_id']],
        ['eq', ['source_system', 'bitrix']],
        ['eq', ['source_portal', MEMBER]],
        ['in', ['source_lead_id', [303, 101]]],
      ],
    ]);
  });

  it('no enabled config, or two, is unavailable without a Bitrix request', async () => {
    delete process.env.VERCEL_ENV;
    process.env.BITRIX_WEBHOOK_BASE_URL = WEBHOOK;
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    for (const rows of [[], [configRow, { ...configRow, portal_member_id: 'synthetic-member-2' }], [{ ...configRow, enabled: false }]]) {
      configRows = rows;
      expect(await lookupLeadsByMobile(staffWith([]).staff, M)).toEqual({ state: 'unavailable' });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a missing or mismatched webhook address is unavailable without a Bitrix request', async () => {
    delete process.env.VERCEL_ENV;
    configRows = [configRow];
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    for (const url of [undefined, 'https://other.example/rest/1/synthcode1234/', 'not a url']) {
      if (url === undefined) delete process.env.BITRIX_WEBHOOK_BASE_URL;
      else process.env.BITRIX_WEBHOOK_BASE_URL = url;
      expect(await lookupLeadsByMobile(staffWith([]).staff, M)).toEqual({ state: 'unavailable' });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('createLeadLookupBitrixClient: 3 s, one attempt (T-U-5)', () => {
  it('gives up at 3 s with provider_timeout', async () => {
    process.env.APP_ENV = 'local';
    process.env.BITRIX_WEBHOOK_BASE_URL = WEBHOOK;
    vi.useFakeTimers();
    let aborted = false;
    const hang = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    );
    const client = createLeadLookupBitrixClient(CONFIG, { fetchImpl: hang as unknown as typeof fetch });
    const pending = client.findLeadIdsByMobile(M).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await pending;
    expect(error).toBeInstanceOf(BitrixClientError);
    expect((error as InstanceType<typeof BitrixClientError>).code).toBe('provider_timeout');
    expect(String((error as Error).message)).not.toContain(M);
    expect(hang).toHaveBeenCalledTimes(1);
  });

  it('a rate-limit answer is not retried', async () => {
    process.env.APP_ENV = 'local';
    process.env.BITRIX_WEBHOOK_BASE_URL = WEBHOOK;
    for (const [status, code] of [
      [429, 'OPERATION_TIME_LIMIT'],
      [503, 'QUERY_LIMIT_EXCEEDED'],
    ] as const) {
      const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: code, error_description: 'synthetic' }), { status }));
      const client = createLeadLookupBitrixClient(CONFIG, { fetchImpl: fetchImpl as unknown as typeof fetch });
      await expect(client.findLeadIdsByMobile(M)).rejects.toMatchObject({ code: 'provider_rate_limited' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });
});

describe('lookupLeadsByMobile with test deps (T-U-4, T-U-6)', () => {
  it('order: runtime gate, config, Bitrix client, one request, then the mapping', async () => {
    const { d, findLeadIdsByMobile, order } = deps();
    const { staff } = staffWith([
      { id: L1, source_lead_id: 101 },
      { id: L2, source_lead_id: 202 },
    ]);
    const out = await lookupLeadsByMobile(staff, M, d);
    expect(order).toEqual(['runtime', 'config', 'bitrix']);
    expect(findLeadIdsByMobile).toHaveBeenCalledExactlyOnceWith(M);
    // 303 is not synced or not readable by this person: silently absent. Highest Bitrix number first.
    expect(out).toEqual({ state: 'checked', leadIds: [L2, L1], capped: false });
  });

  it('a refused runtime gate stops before the config and Bitrix', async () => {
    const { d, findLeadIdsByMobile } = deps({ runtimeAllowed: () => false });
    const { staff, reads } = staffWith([]);
    expect(await lookupLeadsByMobile(staff, M, d)).toEqual({ state: 'unavailable' });
    expect(d.loadConfig).not.toHaveBeenCalled();
    expect(findLeadIdsByMobile).not.toHaveBeenCalled();
    expect(reads).toHaveLength(0);
  });

  it('no config, no client, a Bitrix error or a thrown dependency is unavailable (never throws)', async () => {
    const failing = [
      deps({ loadConfig: async () => null }).d,
      deps({ bitrix: () => null }).d,
      deps({ bitrix: () => ({ findLeadIdsByMobile: async () => Promise.reject(new BitrixClientError('provider_timeout')) }) }).d,
      deps({ bitrix: () => ({ findLeadIdsByMobile: async () => Promise.reject(new BitrixClientError('provider_bad_response', 200)) }) }).d,
      deps({ loadConfig: async () => Promise.reject(new Error('db down')) }).d,
      deps({
        runtimeAllowed: () => {
          throw new Error('env');
        },
      }).d,
    ];
    for (const d of failing) {
      const { staff, reads } = staffWith([]);
      expect(await lookupLeadsByMobile(staff, M, d)).toEqual({ state: 'unavailable' });
      expect(reads).toHaveLength(0);
    }
  });

  it('a bad mobile asks nothing', async () => {
    const { d } = deps();
    for (const bad of ['900000000', '+919000000001', '5000000001']) {
      expect(await lookupLeadsByMobile(staffWith([]).staff, bad, d)).toEqual({ state: 'unavailable' });
    }
    expect(d.runtimeAllowed).not.toHaveBeenCalled();
  });

  it('no Bitrix match: checked with no ids and no mapping read', async () => {
    const { d } = deps({ bitrix: () => ({ findLeadIdsByMobile: async () => ({ ids: [], capped: false }) }) });
    const { staff, reads } = staffWith([]);
    expect(await lookupLeadsByMobile(staff, M, d)).toEqual({ state: 'checked', leadIds: [], capped: false });
    expect(reads).toHaveLength(0);
  });

  it('capped passes through; a failed mapping read is unavailable', async () => {
    const capped = deps({ bitrix: () => ({ findLeadIdsByMobile: async () => ({ ids: ['101'], capped: true }) }) });
    expect(await lookupLeadsByMobile(staffWith([{ id: L1, source_lead_id: 101 }]).staff, M, capped.d)).toEqual({
      state: 'checked',
      leadIds: [L1],
      capped: true,
    });
    const { d } = deps();
    expect(await lookupLeadsByMobile(staffWith([], { code: '57014' }).staff, M, d)).toEqual({ state: 'unavailable' });
    expect(await lookupLeadsByMobile(staffWith([], { code: '42501' }).staff, M, d)).toEqual({ state: 'unavailable' });
  });

  it('stores and logs nothing', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const { d } = deps({ bitrix: () => ({ findLeadIdsByMobile: async () => Promise.reject(new BitrixClientError('provider_unavailable')) }) });
    await lookupLeadsByMobile(staffWith([]).staff, M, d);
    await lookupLeadsByMobile(staffWith([{ id: L1, source_lead_id: 101 }]).staff, M, deps().d);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    for (const spy of spies) spy.mockRestore();
  });
});
