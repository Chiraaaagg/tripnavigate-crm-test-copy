'use client';

import { CircleAlert, UserRound } from 'lucide-react';
import { useCallback, useEffect, useRef } from 'react';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NumberStepper } from '@/components/ui/number-stepper';
import { SaveStatus } from '@/components/ui/save-status';
import { BOOKING_FORM_FIELD_ID as F, EMAIL_SHAPE, normalisePhone, parseCount, partyCounts, tripNights } from '@/modules/fulfilment/booking-form-model';
import { PAX_TOTAL_MAX, type BookingFormCore, type CustomerMarket, type CustomerType } from '@/modules/fulfilment/booking-form-contract';
import { TRIP_SCOPE_LABEL, type TripScope } from '@/modules/fulfilment/contracts';
import { SelectField, TextField } from '../b11/controls';
import { dateText } from '../b11/book-fields';
import { useSectionForm } from '../b11/draft-sync';
import type { FieldRef, UiResult } from '../b11/form-kit';
import type { B11Action, BookNowView } from '../b11/shapes';
import { reasonRole, SAVED_ALREADY, SaveRecovery, useAutosave, useCardLatest } from './autosave-queue';
import { HiddenDraftInputs, editableOf, errFor, useShownRefusal } from './form-helpers';
import { SectionCard } from './parts';
import type { DealTripFactsView } from './vn-types';
import { countsProblem, effectiveAdults } from './count-rules';

export { countsProblem, effectiveAdults };

/*
 * Step 1 · "Customer & trip" (Book now v2, owner-approved prototype step1;
 * declutter of 3 December 2026, fixes-booknow.md item 1). Destination, dates,
 * trip type and the traveller counts are ordinary labelled fields. A value the
 * Bitrix Deal sends shows as a grey read-only field (rule 1 b: it changes only
 * on the Deal) with one line saying so; a value the Deal leaves empty stays
 * editable. Name, phone and email fill in on their own, with no "From Bitrix"
 * tag. Travellers are three steppers (Adults, Children, Infants); the total is
 * their sum. The card saves itself (owner answer 2): a moment after typing
 * stops it runs the checks below and saves only when all pass (lead ruling
 * D1); otherwise the pill says "Not saved · needs a fix" with the reason under
 * the card. The leave-page warning stays. There is no contact tick (owner,
 * 24 November 2026): the card neither sends nor requires it. "Customer type &
 * market" is hidden (owner answer Q17); its saved values still post, so a save
 * never clears them. Element ids are BOOKING_FORM_FIELD_ID.
 */

/** The one line under Deal-sent (grey, read-only) fields. */
export const DEAL_FIELDS_NOTE = 'Grey fields come from the Deal. To change them, change the Deal.';
export const DEAL_FIELDS_REFRESH_NOTE = 'Changes made on the Deal show here within a few minutes.';
const TRIP_NOTE_ID = 'bf-trip-note';
/** Grey read-only look for a value the Deal sends (the text keeps full contrast). */
const readOnlyClass = 'read-only:border-line-strong read-only:bg-wash read-only:text-copy read-only:hover:border-line-strong';

export const CUSTOMER_TYPE_LABEL: Record<CustomerType, string> = { individual: 'Individual', b2d: 'B2D', corporate: 'Corporate', travel_agent: 'Travel agent' };
export const MARKET_LABEL: Record<CustomerMarket, string> = { india: 'India', uae: 'UAE', other: 'Other' };

export const CUSTOMER_REFS: FieldRef[] = [
  { field: 'contactName', id: F.contactName, label: 'Enter the customer name.' },
  { field: 'mobile', id: F.mobile, label: 'Mobile number: 10 digits starting with 6 to 9.' },
  { field: 'email', id: F.email, label: 'Check the email address.' },
  { field: 'destination', id: F.destination, label: 'Enter the destination.' },
  { field: 'tripScope', id: F.tripScope, label: 'Choose domestic or international.' },
  { field: 'tripStart', id: F.tripStart, label: 'Choose a valid travel date.' },
  { field: 'tripEnd', id: F.tripEnd, label: 'Return date must be on or after the travel date.' },
  { field: 'paxTotal', id: F.adults, label: `Travellers: 1 to ${PAX_TOTAL_MAX} in all.` },
  { field: 'adults', id: F.adults, label: 'Enter the number of adults.' },
  { field: 'children', id: F.children, label: 'Children: a whole number.' },
  { field: 'infants', id: F.infants, label: 'Infants: a whole number.' },
  { field: 'customerType', id: F.customerType, label: 'Choose the customer type.' },
  { field: 'market', id: F.market, label: 'Choose the market.' },
];

const num = (n: number | null | undefined) => (n === null || n === undefined ? '' : String(n));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Party counts of the typed values (empty child/infant counts read as 0, as on screen). */
export function typedParty(v: Pick<CustomerValues, 'paxTotal' | 'children' | 'infants'>) {
  return partyCounts({ total: v.paxTotal, children: v.children.trim() === '' ? '0' : v.children, infants: v.infants.trim() === '' ? '0' : v.infants });
}

/** Which typed value a refused field name is about (a corrected field loses its error). */
const PICK: Record<string, (v: CustomerValues) => unknown> = {
  contactName: (v) => v.contactName,
  mobile: (v) => v.mobile,
  email: (v) => v.email,
  destination: (v) => v.destination,
  tripScope: (v) => v.scope,
  tripStart: (v) => v.start,
  tripEnd: (v) => v.end,
  paxTotal: (v) => [v.adults, v.children, v.infants],
  adults: (v) => [v.adults, v.children, v.infants],
  children: (v) => v.children,
  infants: (v) => v.infants,
  customerType: (v) => v.customerType,
  market: (v) => v.market,
};

export interface CustomerValues {
  contactName: string;
  mobile: string;
  email: string;
  destination: string;
  /** '' until somebody chooses (never a silent Domestic, Echo B-M3). */
  scope: TripScope | '';
  start: string;
  end: string;
  /** The Deal's total when it sends one without a split, else adults + children + infants. */
  paxTotal: string;
  adults: string;
  children: string;
  infants: string;
  customerType: string;
  market: string;
}

/** Which trip values the Bitrix Deal supplies (grey read-only fields; the rest stay editable). */
export function dealBacked(d: DealTripFactsView | null | undefined) {
  return {
    destination: Boolean(d?.destination),
    start: Boolean(d?.start),
    end: Boolean(d?.end),
    total: d?.total !== null && d?.total !== undefined,
    adults: d?.adults !== null && d?.adults !== undefined,
    children: d?.children !== null && d?.children !== undefined,
    infants: d?.infants !== null && d?.infants !== undefined,
    scope: Boolean(d?.scope),
  };
}

export function customerInitial(vm: BookingFormCore, view: BookNowView, deal?: DealTripFactsView | null): CustomerValues {
  const c = view.contacts;
  const d = deal ?? null;
  const children = d?.children ?? vm.party.children ?? 0;
  const infants = d?.infants ?? vm.party.infants ?? 0;
  // Saved adults (voice-note batch); on older versions worked out from the total.
  const savedAdults = (vm as { partyAdults?: number | null }).partyAdults ?? null;
  const total = d?.total ?? vm.party.total;
  // A total with no adult count (the Deal's or the stored party's): adults = total − children − infants (the live rule).
  const adults = d?.adults ?? savedAdults ?? (total !== null && total !== undefined ? Math.max(0, total - (children ?? 0) - (infants ?? 0)) : null);
  return {
    contactName: c?.contactName ?? '',
    mobile: c?.mobile ?? '',
    email: c?.email ?? '',
    destination: d?.destination ?? vm.trip.destination ?? '',
    scope: d?.scope ?? vm.trip.scope ?? '',
    start: d?.start ?? vm.trip.start ?? '',
    end: d?.end ?? vm.trip.end ?? '',
    paxTotal: num(total),
    adults: num(adults),
    children: String(children),
    infants: String(infants),
    customerType: vm.customerType ?? '',
    market: vm.market ?? '',
  };
}

/** Adults, children and infants as numbers (empty child and infant boxes read as 0). */
export function countsOf(v: Pick<CustomerValues, 'adults' | 'children' | 'infants'>) {
  const a = v.adults.trim() === '' ? null : parseCount(v.adults);
  const c = parseCount(v.children.trim() || '0') ?? 0;
  const i = parseCount(v.infants.trim() || '0') ?? 0;
  return { a, c, i, total: a === null ? null : a + c + i };
}

/** The total the form posts: the Deal's total when it sends one without a split, else the sum. */
export function postedTotal(v: CustomerValues, deal: DealTripFactsView | null): string {
  const from = dealBacked(deal);
  if (from.total && !from.adults) return v.paxTotal;
  const n = countsOf(v);
  return n.total === null ? '' : String(n.total);
}

/** The card's checks before it saves, in the live CRM wording (prototype custIssues). The server checks again. */
export function customerIssues(v: CustomerValues, deal: DealTripFactsView | null): string[] {
  const out: string[] = [];
  const n = countsOf(v);
  if (!v.contactName.trim()) out.push('Enter the customer name.');
  if (v.mobile.trim() && normalisePhone(v.mobile) === undefined) out.push('Mobile number: 10 digits starting with 6 to 9.');
  if (v.email.trim() && !EMAIL_SHAPE.test(v.email.trim())) out.push('Check the email address.');
  if (!v.mobile.trim() && !v.email.trim()) out.push('Enter a mobile number or email.');
  if (!v.destination.trim()) out.push('Enter the destination.');
  if (!v.start) out.push('Choose a valid travel date.');
  if (v.start && v.end && v.end < v.start) out.push('Return date must be on or after the travel date.');
  if (!v.scope) out.push('Choose domestic or international.');
  if (n.a === null) out.push('Enter the number of adults.');
  else if (n.a < 1) out.push('At least one adult travels.');
  else if (n.total !== null && n.total > PAX_TOTAL_MAX) out.push(`Travellers: 1 to ${PAX_TOTAL_MAX} in all.`);
  const from = dealBacked(deal);
  if (n.a !== null && from.total && !from.adults) {
    const split = countsProblem(v, true);
    if (split) out.push(split);
  }
  return out;
}

/**
 * The field to put the cursor in for the card's first problem (the "Before you
 * submit" row jumps here through the bf-focus-contact alias).
 */
export function customerFirstFieldId(v: CustomerValues, deal: DealTripFactsView | null): string {
  const n = countsOf(v);
  if (!v.contactName.trim()) return F.contactName;
  if ((!v.mobile.trim() && !v.email.trim()) || (v.mobile.trim() && normalisePhone(v.mobile) === undefined)) return F.mobile;
  if (v.email.trim() && !EMAIL_SHAPE.test(v.email.trim())) return F.email;
  if (!v.destination.trim()) return F.destination;
  if (!v.start) return F.tripStart;
  if (v.start && v.end && v.end < v.start) return F.tripEnd;
  if (!v.scope) return F.tripScope;
  if (n.a === null || n.a < 1) return F.adults;
  const from = dealBacked(deal);
  if (from.total && !from.adults && countsProblem(v, true)) return F.adults;
  return F.contactName;
}

/** "3 travellers (2 adults, 1 child)" */
export function travellersText(a: number, c: number, i: number) {
  return `${plural(a + c + i, 'traveller', 'travellers')} (${plural(a, 'adult', 'adults')}${c ? `, ${plural(c, 'child', 'children')}` : ''}${i ? `, ${plural(i, 'infant', 'infants')}` : ''})`;
}

/** A Deal-sent value: a labelled, grey, read-only field. The value posts through its own hidden input. */
/**
 * A Deal-sent value as a grey read-only input. A read-only input cannot wrap, so
 * anything beyond the value itself (the number of nights on the return date) goes
 * in the hint below it, as on the editable field; the value then fits at 1280, 390
 * and 200% zoom.
 */
function DealField({ id, label, value, hint }: { id: string; label: string; value: string; hint?: string }) {
  return (
    <Field htmlFor={id} label={label} hint={hint}>
      <Input id={id} value={value} readOnly aria-describedby={hint ? `${TRIP_NOTE_ID} ${id}-hint` : TRIP_NOTE_ID} className={readOnlyClass} data-from-deal="true" />
    </Field>
  );
}

export function CustomerTripCard({
  vm,
  view,
  action,
  onValues,
  dealFacts = null,
}: {
  vm: BookingFormCore;
  view: BookNowView;
  action: B11Action;
  /** Live typed values (the summary, the passenger rows and the price table follow them). */
  onValues?: (v: CustomerValues) => void;
  /** Trip facts read from the Bitrix Deal (null = none: every value is asked here). */
  dealFacts?: DealTripFactsView | null;
}) {
  const from = dealBacked(dealFacts);
  const initial = customerInitial(vm, view, dealFacts);
  const editable = editableOf(view);
  const f = useSectionForm({
    id: 'customer',
    section: 'customer',
    label: 'Customer & trip',
    order: 10,
    action,
    initial,
    versionBound: true,
    rowVersion: view.version?.rowVersion ?? 0,
    // Saved by the card itself (auto-save), never by a footer button.
    saveable: false,
    tracksDirty: true,
  });
  const v = f.values;
  useEffect(() => {
    onValues?.(v);
  }, [v, onValues]);
  const refusal = useShownRefusal(f, (name) => PICK[name]);
  const err = errFor(CUSTOMER_REFS, refusal.fields);
  const set = <K extends keyof CustomerValues>(k: K, x: CustomerValues[K]) => {
    f.setValues((s) => ({ ...s, [k]: x }));
  };

  // When the Deal's values differ from the stored ones (Book now reads the Deal on every open): store them once.
  const stored = customerInitial(vm, view, null);
  const dealNewer = Boolean(dealFacts) && (['destination', 'start', 'end', 'scope', 'adults', 'children', 'infants'] as const).some((k) => from[k] && String(initial[k]) !== String(stored[k]));

  const formRef = useRef<HTMLFormElement | null>(null);
  const bindForm = f.bindForm;
  const setForm = useCallback(
    (el: HTMLFormElement | null) => {
      formRef.current = el;
      bindForm(el);
    },
    [bindForm],
  );
  const save = useAutosave({
    key: 'customer',
    values: v,
    dirty: f.dirty || dealNewer,
    enabled: editable,
    hasStored: Boolean(view.contacts?.contactName),
    check: () => customerIssues(f.values, dealFacts),
    send: () => (formRef.current ? f.post(new FormData(formRef.current)) : Promise.resolve<UiResult>({ ok: false, code: 'unexpected', message: '' } as UiResult)),
    refs: CUSTOMER_REFS,
    // Re-review N3: only the first of the card's two database steps can be replayed, so "Try again" reads first.
    retry: async () => ((await f.readLatestFirst()) ? SAVED_ALREADY : (formRef.current ? f.post(new FormData(formRef.current)) : Promise.resolve<UiResult>({ ok: false, code: 'unexpected', message: '' } as UiResult))),
  });
  const latest = useCardLatest(f, save);

  const n = countsOf(v);
  const nights = tripNights(v.start || null, v.end || null);
  const anyFromDeal = Boolean(dealFacts) && (['destination', 'start', 'end', 'scope', 'adults', 'children', 'infants'] as const).some((k) => from[k]);
  const stepper = (key: 'adults' | 'children' | 'infants', label: string, id: string) =>
    from[key] ? (
      <div key={key}>
        <DealField id={id} label={label} value={v[key]} />
        <input type="hidden" name={key} value={v[key]} />
      </div>
    ) : (
      <Field key={key} htmlFor={id} label={label}>
        <NumberStepper
          id={id}
          name={key}
          min={0}
          max={PAX_TOTAL_MAX}
          value={v[key]}
          onChange={(x) => set(key, x)}
          unitLabel={{ decrease: 'One fewer', increase: 'One more' }}
          statusLabel={`${label}: `}
          invalid={Boolean(err(key))}
          disabled={!editable}
        />
      </Field>
    );
  const allCountsFromDeal = from.adults && from.children && from.infants;
  const totalHint =
    from.total && !from.adults
      ? `Total: ${v.paxTotal} (from the Deal). A passenger row appears for each one below.`
      : n.total !== null
        ? `Total: ${n.total}. A passenger row appears for each one below.`
        : 'Set how many travel. A passenger row appears for each one below.';
  const reason = save.state === 'fix' ? save.reason : null;
  const scopeLabel = v.scope ? TRIP_SCOPE_LABEL[v.scope] : null;
  return (
    <SectionCard id="customer" title="Customer & trip" icon={UserRound} action={<SaveStatus id="pill-customer" state={save.state} reason={save.reason} label="Customer & trip" />}>
      <form ref={setForm} onSubmit={(e) => e.preventDefault()} noValidate aria-labelledby="customer-heading">
        <div className="p-5 max-sm:p-4">
          {/* Old links to #trip land here. */}
          <span id="trip" data-focus-target="customer-heading" />
          {/* "Before you submit" (contract section 7): the customer row's focus id points at the first field to fix. */}
          <span id="bf-focus-contact" data-focus-target={customerFirstFieldId(v, dealFacts)} hidden />
          <HiddenDraftInputs view={view} base={f.base} result={f.state} />
          <input type="hidden" name="paxTotal" value={postedTotal(v, dealFacts)} />
          <div className="grid grid-cols-1 gap-4 min-[381px]:grid-cols-2 sm:grid-cols-3">
            <TextField id={F.contactName} name="contactName" label="Name" value={v.contactName} onChange={(x) => set('contactName', x)} error={err('contactName')} maxLength={120} autoComplete="name" disabled={!editable} />
            <TextField id={F.mobile} name="mobile" label="Phone" type="tel" inputMode="tel" value={v.mobile} onChange={(x) => set('mobile', x)} error={err('mobile')} maxLength={16} autoComplete="tel-national" disabled={!editable} />
            <TextField id={F.email} name="email" label="Email" type="email" inputMode="email" value={v.email} onChange={(x) => set('email', x)} error={err('email')} maxLength={254} autoComplete="email" disabled={!editable} />
          </div>
          {/* Deal-sent values post through hidden inputs, so the booking keeps its copy; the server takes the Deal's value. */}
          {from.destination ? <input type="hidden" name="destination" value={v.destination} /> : null}
          {from.start ? <input type="hidden" name="tripStart" value={v.start} /> : null}
          {from.end ? <input type="hidden" name="tripEnd" value={v.end} /> : null}
          {from.scope ? <input type="hidden" name="tripScope" value={v.scope} /> : null}
          <div className="mt-4 grid grid-cols-1 gap-4 min-[381px]:grid-cols-2 sm:grid-cols-4">
            {from.destination ? (
              <DealField id={F.destination} label="Destination" value={v.destination} />
            ) : (
              <TextField id={F.destination} name="destination" label="Destination" value={v.destination} onChange={(x) => set('destination', x)} error={err('destination')} maxLength={200} disabled={!editable} />
            )}
            {from.start ? (
              <DealField id={F.tripStart} label="Travel date" value={dateText(v.start) ?? v.start} />
            ) : (
              <TextField id={F.tripStart} name="tripStart" label="Travel date" type="date" value={v.start} onChange={(x) => set('start', x)} error={err('tripStart')} disabled={!editable} />
            )}
            {from.end ? (
              <DealField id={F.tripEnd} label="Return date" value={dateText(v.end) ?? v.end} hint={nights !== null ? plural(nights, 'night', 'nights') : undefined} />
            ) : (
              <TextField
                id={F.tripEnd}
                name="tripEnd"
                label="Return date"
                type="date"
                min={v.start || undefined}
                value={v.end}
                onChange={(x) => set('end', x)}
                error={err('tripEnd')}
                hint={nights !== null ? plural(nights, 'night', 'nights') : undefined}
                disabled={!editable}
              />
            )}
            {from.scope ? (
              <DealField id={F.tripScope} label="Trip type" value={scopeLabel ?? ''} />
            ) : (
              <SelectField
                id={F.tripScope}
                name="tripScope"
                label="Trip type"
                value={v.scope}
                onChange={(x) => set('scope', x as TripScope | '')}
                options={[{ value: '', label: 'Choose' }, ...(['domestic', 'international'] as const).map((s) => ({ value: s, label: TRIP_SCOPE_LABEL[s] }))]}
                error={err('tripScope')}
                disabled={!editable}
              />
            )}
          </div>
          <div role="group" aria-labelledby="bf-travellers-label" className="mt-4.5 border-t border-line pt-4">
            <div id="bf-travellers-label" className="mb-2.5 font-semibold text-ink">
              Travellers
            </div>
            <div className="grid grid-cols-1 gap-4 min-[381px]:grid-cols-2 sm:grid-cols-3">
              {stepper('adults', 'Adults', F.adults)}
              {stepper('children', 'Children', F.children)}
              {stepper('infants', 'Infants', F.infants)}
            </div>
            <p id={F.paxTotal} tabIndex={-1} className={allCountsFromDeal ? 'sr-only' : 'm-0 mt-[0.5rem] text-sm text-quiet outline-none'} aria-live="polite">
              {totalHint}
            </p>
          </div>
          {anyFromDeal ? (
            <p id={TRIP_NOTE_ID} className="m-0 mt-3 text-sm text-quiet" data-slot="deal-fields-note">
              {DEAL_FIELDS_NOTE} {DEAL_FIELDS_REFRESH_NOTE}
            </p>
          ) : null}
          {/* Customer type & market are hidden (owner answer Q17); the saved values still post, so a save keeps them. */}
          <input type="hidden" name="customerType" value={v.customerType} />
          <input type="hidden" name="market" value={v.market} />
          {reason ? (
            <p id="why-customer" role={reasonRole(save)} className="m-0 mt-3 flex items-start gap-1.5 text-sm font-medium text-status-danger">
              <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span>{reason}</span>
            </p>
          ) : null}
          {editable ? <SaveRecovery save={save} describedBy="why-customer" focusId="customer-heading" latest={latest.latest} onLoadLatest={latest.onLoadLatest} className="mt-2" /> : null}
        </div>
      </form>
    </SectionCard>
  );
}
