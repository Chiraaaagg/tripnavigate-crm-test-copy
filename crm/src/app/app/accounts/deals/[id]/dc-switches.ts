import 'server-only';
import { cache } from 'react';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import type { DcAccountsSwitches } from '@/views/finance-common';

const OFF: DcAccountsSwitches = { packageSingleApproval: false, receiptOnePerson: false };

/**
 * Declutter DC4: the two changeover switches the Accounts screens follow,
 * read with public.dc_switches_get() (DC0, 20261214000100; any signed-in
 * staff member, under the person's own session). A failed or unexpected
 * answer reads as Off: the new actions are then shown disabled with one plain
 * line, and the database refuses them anyway while a switch is Off
 * (`feature_off`). Display only; it never grants anything.
 *
 * The function is not in the generated database types yet, so the call goes
 * through the untyped RPC surface and the answer is checked field by field.
 * Used by the deal page, Packages to approve and Customer payments.
 */
export const loadDcAccountsSwitches = cache(async (staff: StaffContext): Promise<DcAccountsSwitches> => {
  try {
    const { data, error } = await asRpcClient(staff.supabase).rpc('dc_switches_get', {});
    if (error || data === null || typeof data !== 'object' || Array.isArray(data)) return OFF;
    const value = data as Record<string, unknown>;
    return { packageSingleApproval: value.packageSingleApproval === true, receiptOnePerson: value.receiptOnePerson === true };
  } catch {
    return OFF;
  }
});
