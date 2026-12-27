import 'server-only';
import type { StaffContext } from '@/modules/identity/server/session';
import { toBookingFormVM, maskViewChecklist, type BookingFormStep, type BookingFormVM } from '../booking-form-vm';
import type { BookNowView } from '../contracts';
import { BOOK_NOW_NOT_INSTALLED, loadBookNowWithRecord } from './book-now';
import { loadServicePricesRead } from './service-prices-load';

/**
 * The one read behind the booking form (/app/deals/[id]/book and
 * /book/[step]): the Book now read under the viewer's own session (the
 * database authorizes; no privileged client), then the booking form view
 * model. Returns null for the same cases as loadBookNow (malformed id, Deal
 * not visible, a viewer who neither edits nor accepts the booking) and
 * 'not_installed' on a database without booking_form_get. Optional parts
 * that did not load are listed in view.partsNotLoaded (booking reliability
 * B1-3); a required read that fails throws, and the layout turns that into
 * { status: 'refresh_failed' } for the screen host.
 *
 * Privacy: `vm.prices` and item estimates exist only for viewers who may read
 * the deal's commercials; the view's price readiness texts are masked for
 * everyone else (Mercury money-privacy-copy.md B4, B9).
 *
 * Issues batch 6 (contract 8.2): for commercial readers the "Price per
 * service" read runs beside booking_form_get; it sets vm.pricingModel and,
 * for a model 2 version, vm.servicePrices. It is never called for anyone
 * else (and the database would return null for them anyway).
 */

type Staff = Pick<StaffContext, 'supabase' | 'access'>;

export { BOOK_NOW_NOT_INSTALLED };

/**
 * What one successful read gives the layout (named apart from the contract's
 * BookingFormLoad<Props>, which is what the layout hands the screen host).
 */
export interface BookingFormRead {
  view: BookNowView;
  vm: BookingFormVM;
}

export async function loadBookingForm(
  staff: Staff,
  dealId: string,
  opts: { step: BookingFormStep | null; ownerText: string | null },
): Promise<BookingFormRead | null | typeof BOOK_NOW_NOT_INSTALLED> {
  const loaded = await loadBookNowWithRecord(staff, dealId);
  if (loaded === null || loaded === BOOK_NOW_NOT_INSTALLED) return loaded;
  const view = maskViewChecklist(loaded.view, loaded.commercialAllowed);
  const servicePricesRead = loaded.commercialAllowed && view.version !== null ? await loadServicePricesRead(staff, dealId) : null;
  const vm = toBookingFormVM({
    view,
    form: loaded.form,
    commercialAllowed: loaded.commercialAllowed,
    step: opts.step,
    ownerText: opts.ownerText,
    servicePrices: servicePricesRead && servicePricesRead.model === 2 ? servicePricesRead : null,
    pricingModel: servicePricesRead?.model ?? 1,
  });
  return { view, vm };
}
