import { HandCoins } from 'lucide-react';
import { FLIGHT_PURCHASE_HOLDER_TEXT } from '@/modules/flight/money-contracts';
import { PA_FLIGHT_TEXT } from '@/modules/payment-approval/contracts';
import { StatusBadge } from '@/components/ui/badge';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { budgetText } from '../department/task-frame';
import { formatIst } from '../deal-labels';
import type { FlightWorkActions } from './actions';
import { PaymentBadge } from './bits';
import { inr } from './format';
import { PAX_LABEL } from './labels';
import { FlightInvoicesSection } from './invoices';
import { TicketsCancelledBadge } from './trip-cancelled';
import type { FlightMoney, MoneyBatch, PaymentState } from './types';

/*
 * Cost and payment (contract 11.1, replaces the dead prototype costCard
 * FV:954): budget against supplier cost, then per ticket batch its fare
 * breakup (only the keys the server sent this viewer: the money fence is
 * built by the database per role).
 *
 * Declutter DC3 (owner, 3 December 2026): the CRM no longer pays suppliers
 * or sends payment requests. The direct payment and payment request drawers,
 * "Cancel request", the "Returned" and "On hold" notices and the ₹50,000
 * reason are gone; the fare paid outside the CRM is recorded under the shared
 * "Payments made" card below this one. A batch paid under the old records
 * keeps its badge and "Paid earlier" figures. The supplier invoices stay.
 *
 * Payment approval batch, item 24 (owner, 16 December 2026; contract batch 3
 * section 8.5): the card is titled "Fare breakup and supplier invoices" and
 * sits in a fold on the Work tab (work-tab.tsx FareFold); the fare payment
 * is recorded under "Fare payment" in "Finish this flight". Its content and
 * data entry are unchanged; billing reads them. The id stays `cost-payment`.
 */

/** Old payment records that mean the fare was paid (shown as a record; no action follows). */
const PAID_EARLIER: ReadonlySet<PaymentState> = new Set<PaymentState>(['direct_submitted', 'direct_accepted', 'request_paid', 'request_verified']);

/**
 * Lead decision (5 Nov 2026): on a flight-only Deal a Flight person who also
 * works in Purchase may not enter or see markup and discount. The money read
 * says so explicitly (marginsAllowed false on a flight-only Deal).
 */
export function marginsBlocked(money: FlightMoney | null): boolean {
  return !!money && money.dealKind === 'flight_only' && money.marginsAllowed === false;
}

export const MARGINS_BLOCKED_TEXT = FLIGHT_PURCHASE_HOLDER_TEXT;

/** PA item 24: the card's title (was "Cost and payment"). */
export const FARE_BREAKUP_TITLE = PA_FLIGHT_TEXT.foldTitle;

function FareTable({ batch, flightOnly: flightOnlyDeal }: { batch: MoneyBatch; flightOnly: boolean }) {
  if (!batch.fares?.length) return null;
  // Markup, discount and customer amounts only when the server sent them for this viewer (never shown as ₹0 or blank).
  const flightOnly = flightOnlyDeal && batch.fares.some((f) => typeof f.markupPaise === 'string' || typeof f.customerAmountPaise === 'string');
  const heads = ['Type', 'Basic', 'K', 'YQ', 'YR', 'Other', 'Supplier / person', ...(flightOnly ? ['Markup', 'Discount', 'Total / person'] : []), 'Count', 'Supplier amount', ...(flightOnly ? ['Customer amount'] : [])];
  return (
    <div className="min-w-0 overflow-x-auto rounded-control border border-line" role="region" aria-label={`Fares of batch ${batch.batchNo}`} tabIndex={0}>
      <table className="w-full border-collapse text-sm max-sm:block">
        <thead className="bg-wash text-left text-xs font-semibold text-quiet max-sm:sr-only">
          <tr>
            {heads.map((h) => (
              <th key={h} scope="col" className="px-2 py-1.5 align-bottom">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="max-sm:block">
          {batch.fares.map((f) => {
            const cells: Array<[string, string]> = [
              ['Type', PAX_LABEL[f.paxType]],
              ['Basic', inr(f.basicPaise)],
              ['K', inr(f.kPaise)],
              ['YQ', inr(f.yqPaise)],
              ['YR', inr(f.yrPaise)],
              ['Other', inr(f.otherPaise)],
              ['Supplier / person', inr(f.supplierPerPersonPaise)],
              ...(flightOnly
                ? ([
                    ['Markup', inr(f.markupPaise)],
                    ['Discount', inr(f.discountPaise)],
                    ['Total / person', inr(f.totalPerPersonPaise)],
                  ] as Array<[string, string]>)
                : []),
              ['Count', String(f.paxCount)],
              ['Supplier amount', inr(f.supplierAmountPaise)],
              ...(flightOnly ? ([['Customer amount', inr(f.customerAmountPaise)]] as Array<[string, string]>) : []),
            ];
            return (
              <tr key={f.paxType} className="border-t border-line max-sm:grid max-sm:grid-cols-2 max-sm:gap-x-3 max-sm:px-3 max-sm:py-2">
                {cells.map(([label, value]) => (
                  <td key={label} className="px-2 py-1.5 tabular-nums max-sm:p-0">
                    <span aria-hidden="true" className="block text-xs text-quiet sm:hidden">
                      {label}
                    </span>
                    {value}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function CostAndPaymentCard({
  money,
  canUploadInvoice,
  dealId,
  actions,
}: {
  money: FlightMoney | null | 'error';
  /** The Deal's Flight colleague, also after "done" (decision 10). */
  canUploadInvoice: boolean;
  dealId: string;
  actions: FlightWorkActions;
}) {
  return (
    <Card id="cost-payment">
      <section aria-labelledby="cost-heading">
        <CardHeader>
          <div className="min-w-0">
            <CardTitle id="cost-heading">{FARE_BREAKUP_TITLE}</CardTitle>
            <CardDescription>The fares confirmed with the tickets are the flight cost.</CardDescription>
          </div>
          <HandCoins aria-hidden="true" className="size-4 text-faint" />
        </CardHeader>
        <CardBody className="flex flex-col gap-4">
          {money === 'error' ? (
            <Notice tone="warning" role="status">
              <p>The cost and payment details did not load. Nothing was changed. Reload the page.</p>
            </Notice>
          ) : money === null ? (
            <p className="m-0 text-quiet">Cost and payment are shown to the Flight team, the branch Manager and Accounts.</p>
          ) : (
            <>
              <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-[minmax(8rem,12rem)_1fr]">
                <dt className="text-sm font-medium text-quiet">Approved budget</dt>
                <dd className="m-0 tabular-nums text-ink">{budgetText(money.budget.dealPaise)}</dd>
                {money.batches.length > 0 ? (
                  <>
                    <dt className="text-sm font-medium text-quiet">Supplier cost so far</dt>
                    <dd className="m-0 flex flex-wrap items-center gap-2 tabular-nums text-ink">
                      {inr(money.supplierCostPaise)}
                      {money.overBudget ? (
                        <StatusBadge tone="warning" wrap>
                          Above budget
                        </StatusBadge>
                      ) : null}
                    </dd>
                  </>
                ) : null}
                {money.dealKind === 'flight_only' && typeof money.customerTotalPaise === 'string' ? (
                  <>
                    <dt className="text-sm font-medium text-quiet">Customer total (flight-only)</dt>
                    <dd className="m-0 tabular-nums text-ink">{inr(money.customerTotalPaise)}</dd>
                  </>
                ) : null}
              </dl>
              {money.batches.length === 0 ? <p className="m-0 text-copy">No ticket batch yet. The cost appears here after Confirm tickets.</p> : null}
              {money.batches.map((b) => {
                const paidEarlier = PAID_EARLIER.has(b.payment.state);
                return (
                  <section key={b.batchId} aria-labelledby={`batch-${b.batchId}`} className="flex flex-col gap-2 rounded-control border border-line p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 id={`batch-${b.batchId}`} className="m-0 text-base font-semibold text-ink">
                        Batch {b.batchNo} · {b.supplierName}
                      </h3>
                      <div className="flex flex-wrap gap-2">
                        <TicketsCancelledBadge batch={b} />
                        {paidEarlier ? <PaymentBadge state={b.payment.state} /> : null}
                      </div>
                    </div>
                    <p className="m-0 text-sm text-quiet">
                      Confirmed {formatIst(b.confirmedAt)}
                      {b.confirmedByName ? ` by ${b.confirmedByName}` : ''}
                      {b.supplierCostPaise ? ` · supplier cost ${inr(b.supplierCostPaise)}` : ''}
                      {typeof b.customerTotalPaise === 'string' ? ` · customer total ${inr(b.customerTotalPaise)}` : ''}
                      {paidEarlier && b.payment.refNo ? ` · ${b.payment.refNo}` : ''}
                    </p>
                    {b.legacyPaidPaise && BigInt(b.legacyPaidPaise) > 0n ? (
                      <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-0.5 text-sm sm:grid-cols-[minmax(10rem,14rem)_1fr]">
                        <dt className="font-medium text-quiet">Paid earlier (old fare record)</dt>
                        <dd className="m-0 tabular-nums">{inr(b.legacyPaidPaise)}</dd>
                        <dt className="font-medium text-quiet">Still to pay</dt>
                        <dd className="m-0 font-semibold tabular-nums text-ink">{inr(b.duePaise)}</dd>
                      </dl>
                    ) : null}
                    <FareTable batch={b} flightOnly={money.dealKind === 'flight_only'} />
                  </section>
                );
              })}
              <FlightInvoicesSection money={money} canUpload={canUploadInvoice} actions={actions.invoices} dealId={dealId} />
            </>
          )}
        </CardBody>
      </section>
    </Card>
  );
}
