import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatInr } from '@/modules/fulfilment/booking-form-model';
import { itemLabelsByNo } from '@/modules/fulfilment/booking-form-vm';
import type { ServiceType } from '@/modules/fulfilment/contracts';
import type { PriceBasis, ServicePriceRow, ServicePricesCard } from '@/modules/fulfilment/service-prices';

/*
 * Read-only "Price per service" table (issues batch 6, contract section 10.2):
 * shown under the selling total on the Accounts review card and on the Deal
 * Money tab, only when the read returns a model 2 booking. Columns: service,
 * row, cost ("Not typed" when none), markup, selling price, travellers and
 * total; one "Discount on <service>" line per discount; then the Deal selling
 * total. Viewers are those who already see the selling total there
 * (public.booking_service_prices returns null to everyone else, and to every
 * Purchase, Flight or Visa holder). No input, no action.
 *
 * Under 640 px the shared table stacks each row into a labelled card
 * (Table stackOnMobile), so nothing scrolls sideways at 390 px or 200% zoom.
 * Amounts are formatted from whole paise strings (BigInt, never floating
 * point). Server-renderable: no hooks, no client code.
 */

const BASIS_LABEL: Record<Exclude<PriceBasis, 'service'>, string> = { adult: 'Adult', child: 'Child', infant: 'Infant' };

/** "Whole stay" (hotel) · "Whole booking" (car) · "Whole service" (other per-service rows) · "Adult" · "Child" · "Infant". */
export function servicePriceRowLabel(row: Pick<ServicePriceRow, 'basis' | 'serviceType'>): string {
  if (row.basis !== 'service') return BASIS_LABEL[row.basis];
  if (row.serviceType === 'hotel') return 'Whole stay';
  if (row.serviceType === 'transfer') return 'Whole booking';
  return 'Whole service';
}

const KIND_WORD: Record<ServiceType, string> = { hotel: 'Hotel', transfer: 'Car', flight: 'Flight', activity: 'Activity', visa: 'Visa', passport: 'Passport' };

/** Fallback name when the booking's numbering is not known: the kind and the item number. */
export function serviceName(serviceType: ServiceType, itemNo: number): string {
  return `${KIND_WORD[serviceType]} ${itemNo}`;
}

/**
 * Names as the booking form numbers them, within each type ("Hotel 1",
 * "Car 1", "Flight 2"; itemLabelsByNo), from the services the read carries.
 */
export function rowNames(prices: Pick<ServicePricesCard, 'rows'>): Map<number, string> {
  const byNo = new Map<number, { itemNo: number; serviceType: ServiceType }>();
  for (const r of prices.rows) byNo.set(r.itemNo, { itemNo: r.itemNo, serviceType: r.serviceType });
  return itemLabelsByNo([...byNo.values()]);
}

/**
 * The full service line: "Hotel 1 · Hilltone · Mount Abu". The read's title is
 * authz.service_item_title (place or route only); the name is put in front
 * unless the title already starts with it.
 */
export function serviceLabel(row: Pick<ServicePriceRow, 'serviceType' | 'itemNo' | 'title'>, name: string = serviceName(row.serviceType, row.itemNo)): string {
  const title = (row.title ?? '').trim();
  if (!title) return name;
  return title.startsWith(name) ? title : `${name} · ${title}`;
}

/** The short name of a service: "Hotel 1" from "Hotel 1 · Hilltone, Mount Abu · 2 nights". */
export function serviceShortName(title: string): string {
  return title.split(' · ')[0]?.trim() || title;
}

/**
 * The markup shown for a row. With a cost it is the stored markup (selling
 * minus cost, may be below zero). Without a cost the typed markup is the
 * selling price (owner, 16 December 2026, question 1).
 */
export function shownMarkupPaise(row: Pick<ServicePriceRow, 'costPaise' | 'markupPaise' | 'sellingPaise'>): string | null {
  if (row.costPaise !== null) return row.markupPaise;
  return row.sellingPaise;
}

function Money({ paise, missing }: { paise: string | null; missing: string }) {
  if (paise === null) return <span className="font-normal text-quiet">{missing}</span>;
  return <span className="whitespace-nowrap tabular-nums">{formatInr(paise)}</span>;
}

/** Null unless the read is a model 2 (price per service) booking; no rows yet shows one line saying so. */
export function ServicePricesTable({ prices, id = 'service-prices', headingLevel = 3 }: { prices: ServicePricesCard | null | undefined; id?: string; headingLevel?: 3 | 4 }) {
  if (!prices || prices.model !== 2) return null;
  const H = headingLevel === 3 ? 'h3' : 'h4';
  const headingId = `${id}-heading`;
  const hasDiscount = prices.discounts.length > 0;
  const names = rowNames(prices);
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2" data-slot="service-prices-table">
      <H id={headingId} className="m-0 text-base font-semibold text-ink">
        Price per service
      </H>
      {prices.rows.length === 0 ? (
        <p className="m-0 text-quiet">No service is priced yet.</p>
      ) : (
        <Table label="Price per service" stackOnMobile wrapperClassName="rounded-control border border-line">
          <TableCaption className="sr-only">Price per service: cost, markup, selling price, travellers and total for each service of this booking.</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead>Service</TableHead>
              <TableHead>Row</TableHead>
              <TableHead numeric>Cost</TableHead>
              <TableHead numeric>Markup</TableHead>
              <TableHead numeric>Selling price</TableHead>
              <TableHead numeric>Travellers</TableHead>
              <TableHead numeric>Total</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {prices.rows.map((row) => (
              <TableRow key={`${row.itemId}:${row.basis}`} data-item-no={row.itemNo}>
                <TableCell label="Service" className="font-medium wrap-anywhere text-ink">
                  {serviceLabel(row, names.get(row.itemNo))}
                </TableCell>
                <TableCell label="Row">{servicePriceRowLabel(row)}</TableCell>
                <TableCell label="Cost" numeric>
                  <Money paise={row.costPaise} missing="Not typed" />
                </TableCell>
                <TableCell label="Markup" numeric>
                  <Money paise={shownMarkupPaise(row)} missing="Not priced" />
                </TableCell>
                <TableCell label="Selling price" numeric>
                  <Money paise={row.sellingPaise} missing="Not priced" />
                </TableCell>
                <TableCell label="Travellers" numeric>
                  {row.basis === 'service' ? (
                    <span className="font-normal text-quiet">
                      <span aria-hidden="true">—</span>
                      <span className="sr-only">Not per traveller</span>
                    </span>
                  ) : (
                    row.quantity
                  )}
                </TableCell>
                <TableCell label="Total" numeric>
                  <Money paise={row.lineTotalPaise} missing="Not priced" />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <dl className="m-0 flex flex-col gap-1 border-t border-line pt-2.5" aria-label="Totals">
        {hasDiscount ? (
          <>
            <TotalLine label="Services" value={formatInr(prices.grossTotalPaise, 'Not worked out yet')} />
            {prices.discounts.map((d) => (
              <TotalLine key={d.itemId} label={`Discount on ${discountName(prices, d)}`} value={`− ${formatInr(d.amountPaise)}`} srValue={`minus ${formatInr(d.amountPaise)}`} />
            ))}
          </>
        ) : null}
        <TotalLine label="Deal selling total" value={formatInr(prices.sellingTotalPaise, 'Not worked out yet')} strong />
      </dl>
    </section>
  );
}

/** "Hotel 1" for a discount line, from the service's own rows (the discount carries no service type). */
export function discountName(prices: Pick<ServicePricesCard, 'rows'>, d: { itemId: string; itemNo: number; title: string }): string {
  return rowNames(prices).get(d.itemNo) ?? serviceShortName(d.title);
}

function TotalLine({ label, value, srValue, strong = false }: { label: string; value: string; srValue?: string; strong?: boolean }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
      <dt className={strong ? 'm-0 font-semibold text-ink' : 'm-0 text-sm text-quiet'}>{label}</dt>
      <dd className={strong ? 'm-0 font-semibold whitespace-nowrap text-ink tabular-nums' : 'm-0 whitespace-nowrap tabular-nums'}>
        {srValue ? (
          <>
            <span aria-hidden="true">{value}</span>
            <span className="sr-only">{srValue}</span>
          </>
        ) : (
          value
        )}
      </dd>
    </div>
  );
}
