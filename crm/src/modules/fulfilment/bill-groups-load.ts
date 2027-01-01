import 'server-only';
import type { StaffContext } from '@/modules/identity/server/session';
import { type BillFlightsChoice, showFlightsTick } from './bill-groups';
import { BillCommandError, billFlightsChoice } from './bill-groups-commands';
import { asRpcClient } from './commands';

/**
 * Bills per service (issues batch 6): the Book now flights tick read, for the
 * "Price per service" card (the card and its loader are implementer A's and
 * C's; they call this beside loadServicePricesCard).
 *
 * Under the viewer's own session (the database authorizes; no privileged
 * client). An optional part of the page: a refused or failed read gives null,
 * never an error page. Null as well when the tick must not show: no package
 * booking, a version priced as one package, fewer than two flights, a viewer
 * who may not read the selling prices (the database returns null for
 * Purchase, Flight, Visa and readers without commercial scope), or a database
 * without migration 20261221000520.
 */

type Staff = Pick<StaffContext, 'supabase'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function loadBillFlightsChoice(staff: Staff, dealId: string): Promise<BillFlightsChoice | null> {
  if (!UUID.test(dealId)) return null;
  try {
    const choice = await billFlightsChoice(asRpcClient(staff.supabase), dealId);
    return showFlightsTick(choice) ? choice : null;
  } catch (error) {
    if (error instanceof BillCommandError) return null;
    throw error;
  }
}
