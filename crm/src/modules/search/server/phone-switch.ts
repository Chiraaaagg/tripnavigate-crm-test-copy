import 'server-only';
import { cache } from 'react';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';

/**
 * Phone search switch for the screens (phone-search-contract.md 4.1 row 10
 * and 7.3): public.phone_search_enabled() under the person's own session.
 * Any error, a missing function or an answer other than true is false, so an
 * older database behaves exactly as today.
 *
 * The flag only decides hints and the hold-back of incomplete numbers. The
 * server never trusts it: every phone search is checked by the database.
 * Cached per request (React cache). Used by the lead in app/app/layout.tsx.
 */
export const loadPhoneSearchEnabled = cache(async (staff: Pick<StaffContext, 'supabase'>): Promise<boolean> => {
  try {
    const { data, error } = await asRpcClient(staff.supabase).rpc('phone_search_enabled');
    return !error && data === true;
  } catch {
    return false;
  }
});
