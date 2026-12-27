import { CircleCheck, CircleDashed, UserRound } from 'lucide-react';
import Link from 'next/link';
import { Card, CardBody, CardHeader, CardTitle } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { NotEntered, SummaryList, SummaryRow } from '@/components/ui/summary-list';
import type { DealOverviewVM } from '@/modules/deals/workspace-contract';
import { BitrixName } from '../list-parts';
import { GoogleReviewLine } from './google-review';

/*
 * Overview tab (DE-02, FP-020, D-14, D-15, D-19; R2 one-screen summary,
 * design plan 2.4 "Deal › Overview"): trip, travellers, the services with
 * their status, money lines for price readers only, and the team; each block
 * links to its tab. Declutter DC1: one "Bitrix" row (Deal number, stage,
 * "from lead") replaces the "Details and Bitrix facts" fold; branch, created
 * date, "why you can see this deal", sync times and the lock note are gone.
 * Money appears only when the route built `overview.money` (never for
 * Purchase, Flight or Visa). Team keeps kind words only (no staff names).
 * Issues batch 5: a "Google review" row after Team when the route read it.
 */

const LINK = cn('rounded-chip font-semibold text-brand-strong underline decoration-1 underline-offset-4 hover:text-brand-deep', focusRing);

function TabLink({ href, children }: { href: string; children: string }) {
  return (
    <Link href={href} className={cn('w-fit text-sm', LINK)}>
      {children}
    </Link>
  );
}

/** An amount is one unit: it never breaks across lines. */
function Amount({ value }: { value: string }) {
  return <span className="font-semibold whitespace-nowrap tabular-nums">{value}</span>;
}

export function DealOverviewTab({ overview }: { overview: DealOverviewVM }) {
  const bitrix = overview.bitrix;
  const leadLink = overview.leadLink;
  const services = overview.services ?? [];
  const links = overview.links;
  const money = overview.money;
  return (
    <Card>
      <section aria-labelledby="deal-overview-heading">
        <CardHeader className="sr-only">
          <CardTitle id="deal-overview-heading">Overview</CardTitle>
        </CardHeader>
        <CardBody className="flex flex-col gap-4">
          <SummaryList>
            <SummaryRow label="Trip">{overview.tripText ?? <NotEntered>Not known yet</NotEntered>}</SummaryRow>
            {overview.travellersText !== null ? <SummaryRow label="Travellers">{overview.travellersText}</SummaryRow> : null}
            <SummaryRow label="Services">
              <div className="flex flex-col gap-1.5" data-slot="overview-services">
                {services.length === 0 ? (
                  <span className="text-quiet">No services yet</span>
                ) : (
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {services.map((s) => (
                      <li key={s.itemNo} className="m-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        {s.done ? (
                          <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-status-success" />
                        ) : (
                          <CircleDashed aria-hidden="true" className="size-4 shrink-0 text-faint" />
                        )}
                        <span className="min-w-0 wrap-break-word text-ink">{s.title}</span>
                        <span className="text-sm text-quiet">
                          · {s.departmentLabel} · {s.statusWord}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {overview.servicesProgressText ? <span className="text-sm text-copy">{overview.servicesProgressText}</span> : null}
                {links ? <TabLink href={links.services}>Open Services and tasks</TabLink> : null}
              </div>
            </SummaryRow>
            {money ? (
              <SummaryRow label="Money">
                <div className="flex flex-col gap-1" data-slot="overview-money">
                  <span>Selling total: {money.sellingTotal ? <Amount value={money.sellingTotal} /> : <NotEntered />}</span>
                  <span>Still to pay: {money.stillToPay ? <Amount value={money.stillToPay} /> : <NotEntered>Not known yet</NotEntered>}</span>
                  {links?.money ? <TabLink href={links.money}>Open Money</TabLink> : null}
                </div>
              </SummaryRow>
            ) : null}
            <SummaryRow label="Team">
              {overview.team.length === 0 ? (
                <span className="text-quiet">No one assigned yet</span>
              ) : (
                <ul className="m-0 flex list-none flex-col gap-1 p-0">
                  {overview.team.map((member, i) => (
                    // Several people can share one kind; the order is kept, so the position tells them apart.
                    <li key={`${member.kindLabel}-${i}`} className="m-0 inline-flex items-center gap-1.5">
                      <UserRound aria-hidden="true" className="size-4 shrink-0 text-faint" />
                      {member.kindLabel}: {member.isYou ? 'You' : 'a colleague'}
                    </li>
                  ))}
                </ul>
              )}
            </SummaryRow>
            {/* QU5 (contract batch 5, 5.6): only when the route passed the read (confirmed booking, allowed reader). */}
            {overview.googleReview ? (
              <SummaryRow label="Google review">
                <GoogleReviewLine review={overview.googleReview} />
              </SummaryRow>
            ) : null}
            {bitrix ? (
              <SummaryRow label="Bitrix">
                <span className="wrap-anywhere" data-slot="overview-bitrix">
                  Deal #{bitrix.sourceDealId} · <BitrixName name={bitrix.stage} kind="stage" codeInline />
                  {leadLink ? (
                    <>
                      {' '}
                      · from lead{' '}
                      {/* Underlined: a link is never told apart by colour alone (WCAG 1.4.1). */}
                      <Link href={leadLink.href} className={LINK}>
                        {leadLink.reference}
                      </Link>
                    </>
                  ) : null}
                </span>
              </SummaryRow>
            ) : (
              <SummaryRow label="Source">
                <span className="wrap-anywhere" data-slot="overview-bitrix">
                  Test record (not from Bitrix)
                  {leadLink ? (
                    <>
                      {' '}
                      · from lead{' '}
                      <Link href={leadLink.href} className={LINK}>
                        {leadLink.reference}
                      </Link>
                    </>
                  ) : null}
                </span>
              </SummaryRow>
            )}
          </SummaryList>
        </CardBody>
      </section>
    </Card>
  );
}
