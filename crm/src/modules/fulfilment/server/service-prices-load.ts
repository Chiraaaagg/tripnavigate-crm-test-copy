import 'server-only';
import type { StaffContext } from '@/modules/identity/server/session';
import { BookingCommandError, asRpcClient } from '../commands';
import type { ServicePricesCard } from '../service-prices';
import { bookingServicePrices, isServicePricesCard, type ServicePricesRead } from '../service-prices-commands';

/**
 * Price per service (issues batch 6, contract 8.2): the "Price per service"
 * card read, under the viewer's own session (the database authorizes; no
 * privileged client). The database returns null for Purchase, Flight, the
 * Visa desk, Super Admin and Sales without the commercial right, so this
 * never fetches selling prices for them.
 *
 * An optional part of the page: null when there is no card (model 1, no
 * booking, a refused viewer) and null as well when the read failed; the page
 * then says "Prices could not be loaded" where the card would be (contract 8.2).
 */

type Staff = Pick<StaffContext, 'supabase'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The page text when the card could not be loaded (contract 8.2). */
export const SERVICE_PRICES_LOAD_FAILED_TEXT = 'Prices could not be loaded';

/** The read as the database gave it (model 1 shape included); null on refusal or failure. */
export async function loadServicePricesRead(staff: Staff, dealId: string): Promise<ServicePricesRead | null> {
  if (!UUID.test(dealId)) return null;
  try {
    return await bookingServicePrices(asRpcClient(staff.supabase), dealId);
  } catch (error) {
    // Server log only: the command name and state (never database text or arguments).
    console.error('[booking] service prices read failed:', error instanceof BookingCommandError ? error.message : error instanceof Error ? error.name : typeof error);
    return null;
  }
}

/** The model 2 card, or null (model 1, not allowed, or the read failed). */
export async function loadServicePricesCard(staff: Staff, dealId: string): Promise<ServicePricesCard | null> {
  const read = await loadServicePricesRead(staff, dealId);
  return isServicePricesCard(read) ? read : null;
}
