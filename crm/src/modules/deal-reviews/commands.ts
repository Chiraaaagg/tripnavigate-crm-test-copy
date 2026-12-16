import type { z } from 'zod';
import type { RpcClient, RpcError } from '@/modules/fulfilment/commands';
import { isConflictSqlState } from '@/lib/sqlstate';
import type { GoogleReviewRefusal } from './contracts';
import { GoogleReviewDbSchema, GoogleReviewResultSchema, type GoogleReviewDb, type GoogleReviewResult } from './dto';

/**
 * Typed wrappers of deal_google_review_get, _mark and _undo (contract 3.5).
 * Calls run under the caller's own client; replies are validated with zod and
 * anything unexpected throws GoogleReviewCommandError with code 'failed'
 * (fail closed). Database messages never reach the browser.
 */

const SESSION_STATES = new Set(['PGRST301', 'PGRST302', 'PGRST303', '401']);
const INPUT_STATES = new Set(['22023', '22P02', '22001', '22007', '22008', '23514', '23502']);

export class GoogleReviewCommandError extends Error {
  override name = 'GoogleReviewCommandError';
  constructor(
    readonly command: string,
    readonly code: GoogleReviewRefusal | 'session',
    readonly sqlState: string | null,
    readonly hint: string | null = null,
  ) {
    super(`${command} failed${sqlState ? ` (${sqlState})` : ''}: ${code}`);
  }
}

export function mapGoogleReviewError(error: RpcError): GoogleReviewRefusal | 'session' {
  const state = error.code ?? '';
  if (SESSION_STATES.has(state)) return 'session';
  if (state === '42501') return 'not_authorized';
  if (state === 'P0002') return 'not_found';
  if (state === '55000') return 'wrong_state';
  if (isConflictSqlState(state)) return 'version_changed';
  if (INPUT_STATES.has(state)) return 'invalid_input';
  return 'failed';
}

async function invoke(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<unknown> {
  let result: { data: unknown; error: RpcError | null };
  try {
    result = await client.rpc(fn, args);
  } catch {
    throw new GoogleReviewCommandError(fn, 'failed', null);
  }
  if (result.error) throw new GoogleReviewCommandError(fn, mapGoogleReviewError(result.error), result.error.code ?? null, result.error.hint ?? null);
  return result.data;
}

function parse<T>(fn: string, schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new GoogleReviewCommandError(fn, 'failed', null);
  return parsed.data;
}

/** null = not shown (no id, not allowed to read, or no confirmed booking). */
export async function dealGoogleReviewGet(client: RpcClient, dealId: string): Promise<GoogleReviewDb | null> {
  const fn = 'deal_google_review_get';
  const data = await invoke(client, fn, { p_deal_id: dealId });
  return data === null ? null : parse(fn, GoogleReviewDbSchema, data);
}

export async function dealGoogleReviewMark(
  client: RpcClient,
  input: { dealId: string; expectedRowVersion: number; receivedOn: string; reviewUrl: string | null; requestId: string },
): Promise<GoogleReviewResult> {
  const fn = 'deal_google_review_mark';
  return parse(fn, GoogleReviewResultSchema, await invoke(client, fn, {
    p_deal_id: input.dealId,
    p_expected_row_version: input.expectedRowVersion,
    p_received_on: input.receivedOn,
    p_review_url: input.reviewUrl,
    p_request_id: input.requestId,
  }));
}

export async function dealGoogleReviewUndo(
  client: RpcClient,
  input: { dealId: string; expectedRowVersion: number; requestId: string },
): Promise<GoogleReviewResult> {
  const fn = 'deal_google_review_undo';
  return parse(fn, GoogleReviewResultSchema, await invoke(client, fn, {
    p_deal_id: input.dealId,
    p_expected_row_version: input.expectedRowVersion,
    p_request_id: input.requestId,
  }));
}
