import { z } from 'zod';
import type { RpcClient, RpcError } from '@/modules/fulfilment/commands';
import { DocumentCommandError, mapDocumentError } from './commands';
import type { BillPilotBranchesResult, ServicePricesSwitchResult } from './contracts';

/**
 * Billing (release 2), S0: typed wrappers of the two billing switch setters
 * (build contract 1.1; migration 20261215000110). Same rules as the other
 * customer document wrappers (commands.ts): every call runs under the
 * CALLER's client (the staff member's own session), replies are validated with
 * zod, and anything unexpected throws DocumentCommandError with code null
 * (fail closed). Database messages never reach the browser.
 *
 * Kept out of commands.ts on purpose (build contract section 3): that file is
 * agent B's during the billing build.
 */

/** Most branches one pilot list may hold (the database check says the same). */
export const BILL_PILOT_MAX_BRANCHES = 50;

/**
 * wrong_state from admin_set_bill_pilot_branches (contract D9 d): the list would
 * become empty while customer documents are On. Wording to the owner with Q5.
 */
export const BILL_PILOT_EMPTY_TEXT = 'Bills are switched on, so keep at least one branch in the billing pilot. Switch bills off first to empty the list.';

const ServicePricesSwitchSchema = z
  .object({
    changed: z.boolean(),
    servicePricesEnabled: z.boolean(),
    rowVersion: z.number().int().nonnegative(),
    updatedAt: z.string().nullable(),
  })
  .strict() satisfies z.ZodType<ServicePricesSwitchResult>;

const BillPilotBranchesSchema = z
  .object({
    changed: z.boolean(),
    billPilotBranchIds: z.array(z.uuid()).max(BILL_PILOT_MAX_BRANCHES),
    rowVersion: z.number().int().nonnegative(),
    updatedAt: z.string().nullable(),
  })
  .strict() satisfies z.ZodType<BillPilotBranchesResult>;

async function invoke(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<unknown> {
  let result: { data: unknown; error: RpcError | null };
  try {
    result = await client.rpc(fn, args);
  } catch {
    throw new DocumentCommandError(fn, null, null);
  }
  if (result.error) throw new DocumentCommandError(fn, mapDocumentError(result.error), result.error.code ?? null, result.error.hint ?? null);
  return result.data;
}

function parse<T>(fn: string, schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new DocumentCommandError(fn, null, null);
  return parsed.data;
}

/** The Book now "Services billed separately" box for the company (finance policy managers). */
export async function setServicePrices(client: RpcClient, entityId: string, enabled: boolean, reason: string): Promise<ServicePricesSwitchResult> {
  const fn = 'admin_set_service_prices';
  return parse(fn, ServicePricesSwitchSchema, await invoke(client, fn, { p_entity: entityId, p_enabled: enabled, p_reason: reason }));
}

/** The company's billing pilot branches (finance policy managers). The database stores the list sorted. */
export async function setBillPilotBranches(client: RpcClient, entityId: string, branchIds: readonly string[], reason: string): Promise<BillPilotBranchesResult> {
  const fn = 'admin_set_bill_pilot_branches';
  return parse(fn, BillPilotBranchesSchema, await invoke(client, fn, { p_entity: entityId, p_branch_ids: [...branchIds], p_reason: reason }));
}
