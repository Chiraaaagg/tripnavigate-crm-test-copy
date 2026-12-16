import type { Metadata } from 'next';
import { searchHotelsAction } from '@/modules/hotels/server/hotel-actions';
import { requireStaff, type StaffContext } from '@/modules/identity/server/session';
import { loadPaymentsMadeForSupplier } from '@/modules/payments-made/server/queries';
import { addBankDetailsAction, checkBankDetailsAction } from '@/modules/payment-approval/server/actions';
import { loadBankCard } from '@/modules/payment-approval/server/queries';
import type { SupplierViewer } from '@/modules/suppliers/contracts';
import {
  linkSupplierHotelAction,
  removeSupplierContactAction,
  saveSupplierContactAction,
  unlinkSupplierHotelAction,
  updateSupplierAction,
} from '@/modules/suppliers/server/actions';
import { loadSupplierMaster } from '@/modules/suppliers/server/queries';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { GST_STATES } from '@/views/b11/book-fields';
import { SupplierNotFoundView } from '@/views/procurement-views';
import { BankCard } from '@/views/suppliers/bank-card';
import { SupplierMasterPage, SupplierPageError } from '@/views/suppliers/supplier-page';
import { supplierTabFrom } from '@/views/suppliers/tabs';

export const metadata: Metadata = { title: 'Supplier' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const act = (a: unknown) => a as unknown as DecisionAction;

function viewerOf(staff: StaffContext, flightSupplier: boolean): SupplierViewer {
  const holds = (code: string) => staff.memberships.some((m) => m.roleCode === code);
  if (flightSupplier && holds('flight')) return 'flight';
  if (holds('purchase')) return 'purchase';
  if (holds('flight')) return 'flight';
  if (holds('manager')) return 'manager';
  return 'accounts';
}

/**
 * Supplier page (Accounts phase 2, R-A2, contract 11.9): details, contacts,
 * hotels sold, history and possible duplicates. Readers per section 10
 * (Purchase non-flight, Flight flight suppliers, Managers, Accounts); the
 * read returns null for everyone else (same words as "does not exist").
 * Declutter DC3 (3 Dec 2026): no verify form and no bank details section
 * (the old ?tab=bank opens Details). Details ends with "Payments made", the
 * payments recorded on tasks to this supplier (the payments-made read
 * decides who may see them; a refusal gives an empty list).
 */
export default async function SupplierRoute({
  params,
  searchParams,
}: {
  params: Promise<{ supplierId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ supplierId }, query] = await Promise.all([params, searchParams]);
  const staff = await requireStaff();
  if (!UUID.test(supplierId)) return <SupplierNotFoundView />;
  // Old addresses keep their tab (details, contacts, hotels, history); the old ?tab=bank opens Details.
  const tab = supplierTabFrom(query.tab);
  const fromFlight = (Array.isArray(query.from) ? query.from[0] : query.from) === 'flight';
  const [master, paymentsMade, bank] = await Promise.all([
    loadSupplierMaster(staff, supplierId).catch(() => 'error' as const),
    // Only the Details tab shows the card; the read is skipped on the other tabs.
    // A refused read (null) hides the card: it never reads as "No payments recorded".
    tab === 'details' ? loadPaymentsMadeForSupplier(staff, supplierId).then((rows) => rows ?? undefined).catch(() => 'error' as const) : Promise.resolve(undefined),
    // Payment approval (batch 3, contract 8.4): the "Bank details" card, Details tab only; shown only while the
    // read says open (switch On, or a request to this supplier still waits). A refused or failed read hides it.
    tab === 'details' ? loadBankCard(staff, supplierId).catch(() => null) : Promise.resolve(null),
  ]);
  if (master === 'error') return <SupplierPageError backHref={fromFlight ? '/app/flight' : '/app/purchase/suppliers'} />;
  if (!master) return <SupplierNotFoundView />;
  const viewer = viewerOf(staff, master.serviceTypes.includes('flight'));
  const created = (Array.isArray(query.created) ? query.created[0] : query.created) === '1';
  return (
    <SupplierMasterPage
      supplier={master}
      tab={tab}
      viewer={viewer}
      back={fromFlight ? { href: '/app/flight', label: 'Back to Flight tasks' } : undefined}
      states={GST_STATES}
      actions={
        master.can.edit
          ? {
              update: act(updateSupplierAction),
              saveContact: act(saveSupplierContactAction),
              removeContact: act(removeSupplierContactAction),
              linkHotel: act(linkSupplierHotelAction),
              unlinkHotel: act(unlinkSupplierHotelAction),
            }
          : master.can.linkHotel
            ? { linkHotel: act(linkSupplierHotelAction), unlinkHotel: act(unlinkSupplierHotelAction) }
            : null
      }
      searchHotels={master.can.linkHotel ? searchHotelsAction : null}
      paymentsMade={paymentsMade}
      bankCard={
        bank?.open ? (
          <BankCard
            supplierId={master.supplierId}
            supplierName={master.name}
            card={bank}
            actions={{ add: act(addBankDetailsAction), check: act(checkBankDetailsAction) }}
          />
        ) : null
      }
      justCreated={created}
    />
  );
}
