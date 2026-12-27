import { CircleCheck } from 'lucide-react';
import type { ReactNode } from 'react';
import { StatusBadge } from '@/components/ui/badge';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/card';
import { NotEntered, SummaryList, SummaryRow } from '@/components/ui/summary-list';
import type { DealCheckedReceiptVM, DealMoneyVM } from '@/modules/deals/workspace-contract';
import type { ServicePricesCard } from '@/modules/fulfilment/service-prices';
import { ClaimStatusPill } from '../b11/book-claims';
import { dateText, RECEIPT_MODE_TEXT } from '../b11/book-fields';
import { ServicePricesTable } from './service-prices-table';

/*
 * Money tab (DE-02, FP-020, FP-026; money-privacy P6). Rendered only when the
 * route built a DealMoneyVM (price readers with no desk role) and the Money
 * tab is open. Figures are formatted on the server. Declutter DC1 (3 December
 * 2026): Booking (final selling total, payment plan), Payments (reported, not
 * checked yet; checked by Accounts; still to pay; open reports only) and
 * "Receipts checked by Accounts" (amount, how paid, received date, receipt
 * number). Gone: deal value, selling total by booking version, customer dues,
 * Tally invoice references, refunds and the closing note. Never cheque
 * numbers, proof files, company accounts or Accounts names.
 *
 * Issues batch 6 (contract 10.2): a booking priced service by service shows
 * the read-only "Price per service" table under Booking. The route passes
 * public.booking_service_prices only to readers who already see the selling
 * total here; the table draws nothing for a model 1 booking.
 */

/** An amount is one unit: it never breaks across lines. */
function Amount({ value }: { value: string }) {
  return <span className="font-semibold whitespace-nowrap tabular-nums">{value}</span>;
}

/*
 * Money rows: the shared label column is at least 10rem wide from the sm
 * breakpoint, which at 200% text on a 640px screen leaves an amount (one
 * unbreakable unit) too little room and scrolls the page sideways. Here the
 * label column is at most 40% and never narrower than its longest word, so
 * the amount always fits; at desktop widths 40% is wider than 10rem anyway.
 */
const MONEY_ROW = 'sm:grid-cols-[minmax(min-content,40%)_1fr]';

function SubHeading({ id, children }: { id: string; children: string }) {
  return (
    <h3 id={id} className="m-0 text-base font-semibold text-ink">
      {children}
    </h3>
  );
}

function Receipts({ receipts }: { receipts: DealCheckedReceiptVM[] | 'error' }) {
  return (
    <section aria-labelledby="money-receipts" className="flex flex-col gap-2" data-slot="money-receipts">
      <SubHeading id="money-receipts">Receipts checked by Accounts</SubHeading>
      {receipts === 'error' ? (
        <p className="m-0 text-copy" role="status">
          Receipts could not be loaded. Nothing was changed. Reload the page to try again.
        </p>
      ) : receipts.length === 0 ? (
        <p className="m-0 text-quiet">No receipt checked by Accounts yet.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col divide-y divide-line p-0" aria-label="Receipts checked by Accounts">
          {receipts.map((r) => (
            <li key={r.id} className="m-0 flex flex-wrap items-center justify-between gap-2 py-2">
              <span className="min-w-0">
                <Amount value={r.amount} />
                <span className="text-sm text-quiet">
                  {' '}
                  · {RECEIPT_MODE_TEXT[r.mode]} · received {dateText(r.receivedOn) ?? r.receivedOn} · <span className="wrap-anywhere">{r.receiptNo}</span>
                </span>
              </span>
              <StatusBadge tone="success" icon={CircleCheck}>
                <span className="sr-only">Receipt status: </span>
                Checked by Accounts
              </StatusBadge>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function DealMoneyTab({ money, reportPayment, servicePrices }: { money: DealMoneyVM; reportPayment?: ReactNode; /** Batch 6: the price per service read (model 2 only; null or absent shows nothing). */ servicePrices?: ServicePricesCard | null }) {
  const { booking, claims, receipts } = money;
  const nothingYet = !booking && !claims && (receipts === undefined || (Array.isArray(receipts) && receipts.length === 0));
  return (
    <Card id="deal-money">
      <section aria-labelledby="deal-money-heading">
        <CardHeader>
          <CardTitle id="deal-money-heading">Money</CardTitle>
          {/* R2: "Tell Accounts about a payment" (the existing claim panel in a dialog), price readers who may report only. */}
          {reportPayment}
        </CardHeader>
        <CardBody className="flex flex-col gap-6">
          {nothingYet ? (
            <p className="m-0 text-copy">No selling total yet. It shows here once the booking has a price.</p>
          ) : (
            <>
              {booking ? (
                <section aria-labelledby="money-booking" className="flex flex-col gap-2">
                  <SubHeading id="money-booking">Booking</SubHeading>
                  <SummaryList>
                    <SummaryRow className={MONEY_ROW} label="Final selling total" numeric>
                      {booking.finalSellingTotal ? <Amount value={booking.finalSellingTotal} /> : <NotEntered />}
                    </SummaryRow>
                    <SummaryRow className={MONEY_ROW} label="Payment plan">
                      {booking.plan === null || booking.plan.length === 0 ? (
                        <NotEntered />
                      ) : (
                        <ul className="m-0 flex list-none flex-col gap-1 p-0">
                          {booking.plan.map((part, i) => (
                            <li key={`${part.label}-${i}`} className="m-0 flex flex-wrap justify-between gap-x-3">
                              <span>
                                {part.label}
                                <span className="text-sm text-quiet"> · {part.dueDate ? `due ${dateText(part.dueDate)}` : 'due date not entered'}</span>
                              </span>
                              <Amount value={part.amount} />
                            </li>
                          ))}
                        </ul>
                      )}
                    </SummaryRow>
                  </SummaryList>
                </section>
              ) : null}

              <ServicePricesTable prices={servicePrices} id="money-service-prices" />

              {claims ? (
                <section aria-labelledby="money-claims" className="flex flex-col gap-2">
                  <SubHeading id="money-claims">Payments</SubHeading>
                  <SummaryList>
                    {claims.reportedIsZero ? null : (
                      <SummaryRow className={MONEY_ROW} label="Reported, not checked yet" numeric>
                        <Amount value={claims.reported} />
                      </SummaryRow>
                    )}
                    <SummaryRow className={MONEY_ROW} label="Checked by Accounts" numeric>
                      <Amount value={claims.confirmed} />
                    </SummaryRow>
                    <SummaryRow className={MONEY_ROW} label="Still to pay" numeric total>
                      {claims.balance ? <Amount value={claims.balance} /> : <NotEntered>Not known until the total is entered</NotEntered>}
                    </SummaryRow>
                  </SummaryList>
                  {claims.open.length > 0 ? (
                    <>
                      <h4 className="m-0 mt-2.5 text-sm font-semibold text-ink">Reported, waiting for Accounts</h4>
                      <ul className="m-0 flex list-none flex-col divide-y divide-line p-0" aria-label="Reported payments waiting for Accounts">
                        {claims.open.map((c) => (
                          <li key={c.claimId} className="m-0 flex flex-wrap items-center justify-between gap-2 py-2">
                            <span className="min-w-0">
                              <Amount value={c.amount} />
                              <span className="text-sm text-quiet">
                                {' '}
                                · {RECEIPT_MODE_TEXT[c.mode]} · paid {dateText(c.paidOn) ?? c.paidOn}
                              </span>
                            </span>
                            <ClaimStatusPill status={c.status} />
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                </section>
              ) : null}

              {receipts !== undefined ? <Receipts receipts={receipts} /> : null}
            </>
          )}
        </CardBody>
      </section>
    </Card>
  );
}
