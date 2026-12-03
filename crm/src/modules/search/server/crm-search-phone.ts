import 'server-only';
import { z } from 'zod';
import { type RpcError, asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { PHONE_SEARCH, type PhoneSearchKind, type SearchHitRecord } from '../contracts';

/**
 * Phone search (phone-search-contract.md sections 4.3 to 4.5 and 7.2): one
 * call to public.crm_search_phone under the signed-in person's OWN session.
 *
 * That database call is the authorisation, the phone_search switch check,
 * the per-person count and the 30-an-hour limit; it returns ids and
 * references only, already filtered by the existing open rules. The Bitrix
 * Lead look-up (lead-phone-lookup.ts) runs only after it answered ok with
 * leadLookup true.
 *
 * Privacy: supabase-js sends rpc as a POST, so the number travels only in the
 * request body. Nothing here logs, stores or reports it, and no outcome
 * carries it. runPhoneSearch never throws.
 */

export type PhoneSearchOutcome =
  | {
      status: 'ok';
      deals: SearchHitRecord[];
      leads: SearchHitRecord[];
      dealsMore: boolean;
      leadsMore: boolean;
      leadLookup: boolean;
      remaining: number;
    }
  | { status: 'switched_off' }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'not_installed' | 'not_authorized' | 'invalid_number' | 'unexpected' };

type PhoneSearchRefusal = Extract<PhoneSearchOutcome, { status: 'not_installed' | 'not_authorized' | 'invalid_number' | 'unexpected' }>;

const FUNCTION_MISSING_STATES = new Set(['PGRST202', '42883']);
const MOBILE = /^[6-9][0-9]{9}$/;
const KINDS: ReadonlySet<string> = new Set<PhoneSearchKind>(['deal', 'lead', 'all']);

/** Error mapping of contract 7.2. Anything unexplained (including an ended sign-in) is 'unexpected'. */
export function mapPhoneSearchError(error: RpcError): PhoneSearchRefusal['status'] {
  const state = error.code ?? '';
  if (FUNCTION_MISSING_STATES.has(state)) return 'not_installed';
  if (state === '42501') return 'not_authorized';
  if (state === '22023' && (error.message ?? '').trim() === 'invalid_input' && (error.hint ?? '').trim() === 'phone') return 'invalid_number';
  return 'unexpected';
}

const HitSchema = z.strictObject({
  id: z.uuid(),
  reference: z.string().min(1).max(40),
});

const ReplySchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    deals: z.array(HitSchema).max(PHONE_SEARCH.maxHits),
    leads: z.array(HitSchema).max(PHONE_SEARCH.maxHits),
    dealsMore: z.boolean(),
    leadsMore: z.boolean(),
    leadLookup: z.boolean(),
    remaining: z
      .number()
      .int()
      .min(0)
      .max(PHONE_SEARCH.perHour - 1),
  }),
  z.strictObject({ status: z.literal('switched_off') }),
  z.strictObject({
    status: z.literal('rate_limited'),
    retryAfterSeconds: z.number().int().min(1).max(3600),
  }),
]);

function hitsOf(kind: 'deal' | 'lead', raw: Array<{ id: string; reference: string }>): SearchHitRecord[] | null {
  const seen = new Set<string>();
  const hits: SearchHitRecord[] = [];
  for (const hit of raw) {
    if (seen.has(hit.id)) return null;
    seen.add(hit.id);
    hits.push({ kind, id: hit.id, reference: hit.reference });
  }
  return hits;
}

/**
 * Parses the database reply strictly (contract 4.4; fail closed to
 * 'unexpected'): known keys only, at most PHONE_SEARCH.maxHits per kind, ids
 * unique, nothing for a kind not asked for, and leadLookup never true for a
 * Deals-only search. Hits are copied key by key.
 */
export function parsePhoneSearchReply(kind: PhoneSearchKind, data: unknown): PhoneSearchOutcome {
  const parsed = ReplySchema.safeParse(data);
  if (!parsed.success) return { status: 'unexpected' };
  const reply = parsed.data;
  if (reply.status === 'switched_off') return { status: 'switched_off' };
  if (reply.status === 'rate_limited') return { status: 'rate_limited', retryAfterSeconds: reply.retryAfterSeconds };
  if (kind === 'deal' && (reply.leads.length > 0 || reply.leadsMore || reply.leadLookup)) return { status: 'unexpected' };
  if (kind === 'lead' && (reply.deals.length > 0 || reply.dealsMore)) return { status: 'unexpected' };
  const deals = hitsOf('deal', reply.deals);
  const leads = hitsOf('lead', reply.leads);
  if (deals === null || leads === null) return { status: 'unexpected' };
  return {
    status: 'ok',
    deals,
    leads,
    dealsMore: reply.dealsMore,
    leadsMore: reply.leadsMore,
    leadLookup: reply.leadLookup,
    remaining: reply.remaining,
  };
}

/**
 * One phone search with the person's own client. `mobile` is the ten digits
 * from normaliseMobile; anything else is invalid_number without a database
 * call. Never throws.
 */
export async function runPhoneSearch(
  staff: Pick<StaffContext, 'supabase'>,
  kind: PhoneSearchKind,
  mobile: string,
): Promise<PhoneSearchOutcome> {
  if (!KINDS.has(kind)) return { status: 'unexpected' };
  if (typeof mobile !== 'string' || !MOBILE.test(mobile)) return { status: 'invalid_number' };
  let result: { data: unknown; error: RpcError | null };
  try {
    result = await asRpcClient(staff.supabase).rpc('crm_search_phone', { p_phone: mobile, p_kind: kind, p_limit: PHONE_SEARCH.maxHits });
  } catch {
    return { status: 'unexpected' };
  }
  if (result.error) return { status: mapPhoneSearchError(result.error) };
  return parsePhoneSearchReply(kind, result.data);
}
