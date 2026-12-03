import 'server-only';
import type { StaffContext } from '@/modules/identity/server/session';
import type { BillPricesCard } from './bill-groups';
import { BillCommandError, billPricesCard } from './bill-groups-commands';
import { asRpcClient } from './commands';

/**
 * Billing S1 (slice A): the Book now price box read, for the booking form
 * view model (the lead wires it into server/book-form-load.ts).
 *
 * Under the viewer's own session (the database authorizes; no privileged
 * client). An optional part of the page: a refused or failed read gives
 * null, never an error page. Returns null when the card must not show: no
 * package booking, the switch Off, neither the price rows (show) nor the
 * flight tick box (showFlightChoice), a viewer who may not read the selling
 * total (the database refuses Purchase, Flight, Visa and readers without
 * commercial scope), or a database without migration 20261215000230.
 */

type Staff = Pick<StaffContext, 'supabase'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function loadBillPricesCard(staff: Staff, dealId: string): Promise<BillPricesCard | null> {
  if (!UUID.test(dealId)) return null;
  try {
    const card = await billPricesCard(asRpcClient(staff.supabase), dealId);
    return card && (card.show || card.showFlightChoice) ? card : null;
  } catch (error) {
    if (error instanceof BillCommandError) return null;
    throw error;
  }
}
