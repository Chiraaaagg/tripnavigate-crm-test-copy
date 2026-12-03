import { Fold } from '@/components/ui/fold';
import { Notice } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { Status } from '@/components/ui/status';
import type { FinancePolicyPage, FinancePolicyView } from '@/modules/finance/contracts';
import type { MoneyRulesModel } from '@/modules/settings/server/queries';
import { finDateTime, formatInr, isZero } from '../finance-common';
import { type FinanceActions, type FinanceActionState, PolicyEditForm } from '../finance-policy-forms';
import { SettingsSectionView } from './setting-rows';
import { FormChangeDialog } from './setting-switch-form';
import { SettingsSectionHeading } from './settings-frame';

/*
 * Settings · Money rules after the declutter (DC6, owner 3 December 2026).
 * The same page as before (R1, audit S13; DA-264), with less on it:
 *  - the receipt limit in force (₹1,00,00,000 today) and the two cash limits,
 *    the legal ceilings, and one "Change the policy" dialog with a required
 *    reason (the policy is a live finance rule);
 *  - no "Days to deposit cash", no "Daily cash count" and no disclaimer
 *    paragraph (cash custody is hidden). A new version still carries both
 *    values unchanged (PolicyEditForm sends them as hidden fields), so no rule
 *    value changes by itself;
 *  - the payment modes as read-only rows, with no link to the company bank and
 *    UPI accounts page (hidden, owner answer 7).
 * Inside the Settings frame, so the page heading is a section heading.
 */

export const MONEY_RULES_TEXT = {
  title: 'Money rules',
  line: 'Limits for receipts and cash at {company}. Each change is a new version with a reason.',
  current: 'Current policy',
  inForce: 'Version {n} in force',
  since: 'Since {at}.',
  receiptMax: 'Largest single receipt',
  cashPayerDay: 'Cash per payer per day',
  cashTrip: 'Cash per trip',
  cashOff: 'Cash off (₹0.00)',
  ceilings: 'Legal ceilings',
  ceilingsLine: 'Set by the owner after the CA confirms the law. Read only here; policy values must stay within them.',
  cashCeiling: 'Cash limit ceiling',
  receiptCeiling: 'Receipt maximum ceiling',
  change: 'Change the policy',
  changeLine: 'Creates a new version; earlier versions and every recorded receipt stay unchanged.',
  readOnly: 'You can read this policy but not change it.',
  readOnlyWho: 'Only a Super Admin who does not also hold the Accounts role can change it.',
  scheduled: 'Scheduled changes',
  modes: 'Payment modes',
  history: 'History',
} as const;

function PolicyFacts({ v }: { v: FinancePolicyView }) {
  return (
    <dl className="facts">
      <dt>{MONEY_RULES_TEXT.receiptMax}</dt>
      <dd>{formatInr(v.receiptMaxPaise)}</dd>
      <dt>{MONEY_RULES_TEXT.cashPayerDay}</dt>
      <dd>{isZero(v.cashPayerDayCapPaise) ? MONEY_RULES_TEXT.cashOff : formatInr(v.cashPayerDayCapPaise)}</dd>
      <dt>{MONEY_RULES_TEXT.cashTrip}</dt>
      <dd>{isZero(v.cashTripCapPaise) ? MONEY_RULES_TEXT.cashOff : formatInr(v.cashTripCapPaise)}</dd>
    </dl>
  );
}

function VersionStep({ v, tag }: { v: FinancePolicyView; tag: 'current' | 'scheduled' | 'past' }) {
  return (
    <li className={`cost-step${tag === 'current' ? ' is-committed' : tag === 'scheduled' ? ' is-latest' : ''}`}>
      <span className="cost-dot" aria-hidden="true">
        {v.versionNo}
      </span>
      <div>
        <p className="m-0">
          <strong>
            Version {v.versionNo} · {tag === 'current' ? 'in force' : tag === 'scheduled' ? 'scheduled' : 'replaced'}
          </strong>
        </p>
        <p className="offer-meta">
          {tag === 'scheduled' ? 'Takes effect' : 'Effective'} {finDateTime(v.effectiveAt)} · saved {finDateTime(v.createdAt)}
          {v.createdByName ? ` by ${v.createdByName}` : ''}
        </p>
        <p className="offer-meta">
          Receipt max {formatInr(v.receiptMaxPaise)} · cash per payer per day {formatInr(v.cashPayerDayCapPaise)} · cash per trip {formatInr(v.cashTripCapPaise)}
        </p>
        <p className="offer-meta prewrap">Reason: {v.reason}</p>
      </div>
    </li>
  );
}

export function MoneyRulesView({
  page,
  actions,
  editInitialState = null,
  paymentModes,
}: {
  page: FinancePolicyPage;
  actions: Pick<FinanceActions, 'updatePolicyAction'>;
  editInitialState?: FinanceActionState | null;
  /** Read-only payment modes per company (moneyRulesModel). Absent: no section. */
  paymentModes?: MoneyRulesModel;
}) {
  const history = page.history.filter((h) => h.versionNo !== page.current.versionNo);
  const versions = history.length + 1;
  return (
    <>
      <SettingsSectionHeading description={MONEY_RULES_TEXT.line.replace('{company}', page.legalEntityName)}>{MONEY_RULES_TEXT.title}</SettingsSectionHeading>

      <section className="flex flex-col gap-4 rounded-card border border-line bg-card px-4.5 py-4 shadow-card" aria-labelledby="pol-current" data-slot="money-rules-current">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 id="pol-current" className="m-0 text-lg font-semibold text-ink">
            {MONEY_RULES_TEXT.current}
          </h3>
          <Status kind="on" label={MONEY_RULES_TEXT.inForce.replace('{n}', String(page.current.versionNo))} srPrefix="Policy: " />
        </div>
        <p className="m-0 text-sm text-quiet">{MONEY_RULES_TEXT.since.replace('{at}', finDateTime(page.current.effectiveAt))}</p>
        <div className="grid gap-4 md:grid-cols-2">
          <PolicyFacts v={page.current} />
          <section aria-labelledby="pol-ceilings" className="flex flex-col gap-1.5">
            <h4 id="pol-ceilings" className="m-0 text-base font-semibold text-ink">
              {MONEY_RULES_TEXT.ceilings}
            </h4>
            <p className="m-0 text-sm text-quiet">{MONEY_RULES_TEXT.ceilingsLine}</p>
            <dl className="facts">
              <dt>{MONEY_RULES_TEXT.cashCeiling}</dt>
              <dd>{formatInr(page.ceilings.cashCapCeilingPaise)}</dd>
              <dt>{MONEY_RULES_TEXT.receiptCeiling}</dt>
              <dd>{formatInr(page.ceilings.receiptMaxCeilingPaise)}</dd>
            </dl>
          </section>
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3">
          {page.canEdit ? (
            <FormChangeDialog label={MONEY_RULES_TEXT.change} title={MONEY_RULES_TEXT.change} description={MONEY_RULES_TEXT.changeLine} initialOpen={editInitialState !== null}>
              <PolicyEditForm page={page} action={actions.updatePolicyAction} initialState={editInitialState} />
            </FormChangeDialog>
          ) : (
            <StateBlock kind="readOnly" text={MONEY_RULES_TEXT.readOnly} who={MONEY_RULES_TEXT.readOnlyWho} />
          )}
        </div>
      </section>

      {page.scheduled.length > 0 ? (
        <section className="fin-card" aria-labelledby="pol-scheduled">
          <h3 id="pol-scheduled">{MONEY_RULES_TEXT.scheduled}</h3>
          <ol className="cost-timeline" aria-label="Scheduled policy versions">
            {page.scheduled.map((v) => (
              <VersionStep key={v.versionNo} v={v} tag="scheduled" />
            ))}
          </ol>
        </section>
      ) : null}

      {paymentModes ? (
        <section className="flex flex-col gap-3" aria-labelledby="pay-modes-heading">
          <h3 id="pay-modes-heading" className="m-0 text-lg font-semibold text-ink">
            {MONEY_RULES_TEXT.modes}
          </h3>
          {paymentModes.sectionText ? (
            <Notice tone="warning" role="status">
              <p>{paymentModes.sectionText}</p>
            </Notice>
          ) : null}
          {paymentModes.companies.map((c) => (
            <SettingsSectionView key={c.legalEntityId} id={`pay-modes-${c.legalEntityId}`} title={c.legalName} section={{ rows: c.rows, sectionText: null, canSwitch: false }} />
          ))}
        </section>
      ) : null}

      <Fold summary={MONEY_RULES_TEXT.history} meta={versions === 1 ? '1 version' : `${versions} versions`} id="pol-history">
        <ol className="cost-timeline" aria-label="Policy versions, newest first">
          <VersionStep v={page.current} tag="current" />
          {history.map((v) => (
            <VersionStep key={v.versionNo} v={v} tag="past" />
          ))}
        </ol>
      </Fold>
    </>
  );
}
