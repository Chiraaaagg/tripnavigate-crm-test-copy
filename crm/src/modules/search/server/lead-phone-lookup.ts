import 'server-only';
import { intakeRuntimeRefusal } from '@/lib/config';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import type { StaffContext } from '@/modules/identity/server/session';
import { type BitrixClient, createBitrixClient } from '@/modules/integration/bitrix/client';
import { getIntegrationEnv, resolveBitrixRestTarget } from '@/modules/integration/bitrix/config';
import { type IntakeConfig, parseIntakeConfigRow, selectIntakeConfig } from '@/modules/integration/intake-config';
import { PHONE_SEARCH } from '../contracts';

/**
 * Phone search, Bitrix Lead look-up (phone-search-contract.md section 6;
 * owner answers 28 November 2026: the Lead's own phone number only).
 *
 * The CALLER runs this only after public.crm_search_phone answered ok with
 * leadLookup true under the person's own session: that database call is the
 * authorisation, the switch check, the count and the rate limit. Then:
 *
 *   1. the intake runtime gate (a Preview build never reads Bitrix);
 *   2. the one enabled Bitrix intake config, read with the privileged client
 *      (allowed here: src/modules/search/server/**, after the database
 *      authorised the person);
 *   3. the webhook address from the server environment, checked against the
 *      config's portal domain;
 *   4. one read-only crm.duplicate.findbycomm request (PHONE, LEAD only; 3 s,
 *      no retry), through BitrixClient.findLeadIdsByMobile;
 *   5. the Bitrix Lead ids mapped to CRM Leads under the person's OWN
 *      session, so the Leads row policy decides. A Bitrix Lead the CRM has not
 *      synced, or the person cannot open, is silently absent. This read is a
 *      GET whose query string carries the matched Bitrix Lead ids (never the
 *      number), so the Supabase API log holds those ids, as it does for
 *      today's search, which loads rows by id the same way (review P3-7).
 *
 * Any failure is 'unavailable' (Deals still show, with the one-line Leads
 * note). Nothing from Bitrix is stored: no row, no cache, no cookie, no
 * module-level variable. Nothing is logged: no console, no logger, no audit
 * row, no provider text, no id list. Never throws. The CRM never writes to
 * Bitrix: only the read webhook and its allow-listed read method are used.
 */

export type LeadLookupResult = { state: 'checked'; leadIds: string[]; capped: boolean } | { state: 'unavailable' };

export type LeadLookupBitrix = Pick<BitrixClient, 'findLeadIdsByMobile'>;

/** Test seam. Production uses the intake config, the server environment and the read-only Bitrix client. */
export interface LeadLookupDeps {
  /** The intake runtime gate (a Preview build never reads Bitrix). */
  runtimeAllowed: () => boolean;
  /** The one enabled Bitrix intake config (privileged read), or null. */
  loadConfig: () => Promise<IntakeConfig | null>;
  /** A read-only Bitrix client for the config's portal, or null when not configured. */
  bitrix: (config: IntakeConfig) => LeadLookupBitrix | null;
}

const MOBILE = /^[6-9][0-9]{9}$/;
const BITRIX_ID = /^[1-9][0-9]{0,15}$/;
const UNAVAILABLE: LeadLookupResult = { state: 'unavailable' };

let admin: ReturnType<typeof createSupabaseAdminClient> | undefined;
function adminClient() {
  admin ??= createSupabaseAdminClient();
  return admin;
}

async function loadEnabledBitrixConfig(): Promise<IntakeConfig | null> {
  const { data, error } = await selectIntakeConfig((columns) =>
    adminClient().from('integration_intake_config').select(columns).eq('source_system', 'bitrix').eq('enabled', true),
  );
  if (error) return null;
  const rows = (data ?? []).map(parseIntakeConfigRow).filter((c): c is IntakeConfig => c !== null && c.enabled);
  return rows.length === 1 ? rows[0]! : null;
}

/** The read-only client the look-up uses: 3 s, one attempt, a rate limit is not retried. */
export function createLeadLookupBitrixClient(config: IntakeConfig, options: { fetchImpl?: typeof fetch } = {}): LeadLookupBitrix {
  const target = resolveBitrixRestTarget(getIntegrationEnv().bitrixWebhookBaseUrl, config.portalDomain, process.env.APP_ENV);
  return createBitrixClient({
    target,
    fetchImpl: options.fetchImpl,
    timeoutMs: PHONE_SEARCH.bitrixTimeoutMs,
    maxRateLimitRetries: 0,
  });
}

const PRODUCTION_DEPS: LeadLookupDeps = {
  runtimeAllowed: () => intakeRuntimeRefusal(process.env.APP_ENV, process.env.VERCEL_ENV, getIntegrationEnv()) === null,
  loadConfig: loadEnabledBitrixConfig,
  bitrix: (config) => {
    try {
      return createLeadLookupBitrixClient(config);
    } catch {
      // BitrixConfigError (missing, invalid or mismatched webhook address): not configured.
      return null;
    }
  },
};

/**
 * Bitrix Lead ids holding `mobile`, mapped to CRM Lead ids the person can
 * open, highest Bitrix number first. `capped` when Bitrix sent more than 20.
 */
export async function lookupLeadsByMobile(
  staff: Pick<StaffContext, 'supabase'>,
  mobile: string,
  deps: LeadLookupDeps = PRODUCTION_DEPS,
): Promise<LeadLookupResult> {
  if (typeof mobile !== 'string' || !MOBILE.test(mobile)) return UNAVAILABLE;
  try {
    if (!deps.runtimeAllowed()) return UNAVAILABLE;
    const config = await deps.loadConfig();
    if (!config) return UNAVAILABLE;
    const bitrix = deps.bitrix(config);
    if (!bitrix) return UNAVAILABLE;
    const found = await bitrix.findLeadIdsByMobile(mobile);
    const bitrixIds = [...new Set(found.ids)].filter((id) => BITRIX_ID.test(id) && Number.isSafeInteger(Number(id)));
    if (bitrixIds.length === 0) return { state: 'checked', leadIds: [], capped: found.capped };
    const { data, error } = await staff.supabase
      .from('crm_leads')
      .select('id, source_lead_id')
      .eq('source_system', 'bitrix')
      .eq('source_portal', config.portalMemberId)
      .in('source_lead_id', bitrixIds.map(Number));
    if (error) return UNAVAILABLE;
    const rows = ((data ?? []) as Array<{ id?: unknown; source_lead_id?: unknown }>)
      .map((row) => ({ id: row.id, n: Number(row.source_lead_id) }))
      .filter((row): row is { id: string; n: number } => typeof row.id === 'string' && Number.isSafeInteger(row.n));
    rows.sort((a, b) => b.n - a.n || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { state: 'checked', leadIds: [...new Set(rows.map((row) => row.id))], capped: found.capped };
  } catch {
    return UNAVAILABLE;
  }
}
