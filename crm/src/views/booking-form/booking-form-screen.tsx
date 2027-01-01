'use client';

import { ArrowLeft, ArrowRight, CalendarDays, ChevronLeft, CircleCheck, Compass, Lock, MapPin, ReceiptText, TriangleAlert, Users } from 'lucide-react';
import Link from 'next/link';
import { useSelectedLayoutSegment } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn, focusRing } from '@/components/ui/cn';
import { Notice } from '@/components/ui/notice';
import { BOOKING_FORM_STEP_LABEL } from '@/modules/fulfilment/booking-form-contract';
import { formatInr, partyFromSaved, tripNights } from '@/modules/fulfilment/booking-form-model';
import { PREFILL_FIELD } from '@/modules/fulfilment/b11-forms';
import { BOOK_SAVE_REFRESH_MODE } from '@/modules/fulfilment/book-refresh';
import { BOOK_RELIABILITY_TEXT } from '@/modules/fulfilment/contracts';
import { dateText } from '../b11/book-fields';
import { DraftSyncProvider, SaveRulesProvider, useDraftSync, useSectionForm, type SaveRules } from '../b11/draft-sync';
import { PrefillInlineProvider } from '../b11/prefill-inline';
import { AUTOSAVE_LABEL, AUTOSAVE_TARGET, SaveQueueProvider, useKeepFocus, unsavedCardsText, useSaveQueue, type AutosaveKey } from './autosave-queue';
import { ClaimCard, OkCard, PlanCard, ReviewCard, SUBMIT_TRIGGER_ID, SubmitCard } from './before-submit';
import { BillToCard } from './bill-to-card';
import { countsOf, CustomerTripCard, customerInitial, customerIssues, travellersText, type CustomerValues } from './customer-trip-card';
import { FormToastProvider } from './form-toast';
import { PackagePriceCard, PriceLockedCard } from './package-price-card';
import { PricePerServiceCard, SP_TEXT, type ServicePriceActions } from './service-prices-card';
import type { BillFlightsChoice } from '@/modules/fulfilment/bill-groups';
import { displayRows, PassengersCard, savedPassengerRows } from './passengers-card';
import type { PassengerRow } from './passenger-drawer';
import { ID_PROOF_NOT_NEEDED_TEXT, READY_FALLBACK_HEADING, READY_LABEL, READY_STEP, ReadyList, readyItems, readyNextLine, type ReadyItem } from './ready-list';
import { SERVICE_CHIPS } from './service-labels';
import { isScreenshotFlight, legsOf } from './service-model';
import { ServicesStep } from './services-step';
import type { ServiceType } from '@/modules/fulfilment/contracts';
import { FormStepProvider, stepHeadingId, useFormStep } from './step-context';
import { editableOf } from './form-helpers';
import { ChangeModeProvider } from './change-mode-context';
import { FORM_STEPS, type BookingFormHostExtras, type BookingFormScreenProps, type FormStep } from './types';

/*
 * The booking form, Book now v2 (owner-approved prototype of 26 October 2026,
 * docs/implementation/booking-form-v2-2026-10-26/; declutter of 3 December
 * 2026, fixes-booknow.md). Three steps on one client screen inside the staff
 * frame: the step bar (a green check when a step is complete, an amber mark
 * for missing flight times, nothing while unfinished), the cards, the booking
 * summary beside them on wide screens, and a
 * footer that moves between steps without blocking and says what is not
 * saved ("Not saved: Package price · Go to fix"). Cards save themselves
 * through one page-level save queue; service drawers keep their Save button.
 * The browser keeps unsaved entries only while the page is open; the
 * leave-page warning stays.
 */

const SINGULAR: Record<string, [string, string]> = { hotel: ['hotel', 'hotels'], transfer: ['car', 'cars'], flight: ['flight', 'flights'], activity: ['activity', 'activities'], visa: ['visa', 'visas'], passport: ['passport', 'passports'] };
const STEP_OF_KEY: Record<AutosaveKey, FormStep> = { customer: 'travellers', passengers: 'travellers', fares: 'stay', price: 'finish', billTo: 'finish', plan: 'finish' };

/**
 * Booking reliability B1-4 and B1-6: in 'server' mode the save action re-renders
 * the page, so the forms here do not also refresh; a save is not sent while
 * the browser is offline.
 */
const BOOK_SAVE_RULES: SaveRules = { serverRefreshes: BOOK_SAVE_REFRESH_MODE === 'server', offlineCheck: true };

/**
 * Issues batch 6 (contract-batch6-billing.md 10.1): what the page adds for a
 * booking priced per service. `billFlights` is the flights tick read
 * (loadBillFlightsChoice); the actions carry the card's two saves. Absent =
 * the card reads only and shows no tick.
 */
export interface ServicePriceScreenExtras {
  billFlights?: BillFlightsChoice | null;
}
type ScreenActions = BookingFormScreenProps['actions'] & ServicePriceActions;

export function BookingFormScreen(props: BookingFormScreenProps & BookingFormHostExtras & ServicePriceScreenExtras) {
  const { vm, view, links, prefillUi = null, actions } = props;
  const editable = editableOf(view);
  const hrefs = links.steps as Record<FormStep, string>;
  const auto = vm.prefillMode === 'auto' && prefillUi?.mode === 'inline';
  const segment = useSelectedLayoutSegment();
  const initialStep: FormStep = (FORM_STEPS as readonly string[]).includes(segment ?? '') ? (segment as FormStep) : vm.initialStep;
  // Owner ruling: passive "From Bitrix" markers only; no per-value "Bitrix now says … Use it / Keep mine".
  const markersOnly = useMemo(() => (prefillUi?.mode === 'inline' ? { ...prefillUi, sections: prefillUi.sections.map((sec) => ({ ...sec, notices: [] })) } : null), [prefillUi]);
  return (
    <SaveRulesProvider rules={BOOK_SAVE_RULES}>
    <DraftSyncProvider view={view}>
      <PrefillInlineProvider
        ui={auto ? markersOnly : null}
        panel={null}
        target="booking_version"
        versionId={view.version?.versionId ?? ''}
        dealId={view.dealId}
        rowVersion={view.version?.rowVersion ?? 0}
        editable={editable}
        actions={{ fillEmpty: actions.fillEmptyPrefill }}
        reloadHref={links.reload}
      >
        <FormStepProvider initialStep={initialStep} hrefs={hrefs}>
          <SaveQueueProvider scope={view.version?.versionId ?? view.dealId}>
            <FormToastProvider>
              <ChangeModeProvider value={props.changeMode}>
                <ScreenBody {...props} />
              </ChangeModeProvider>
              {auto ? <AutoFillOnOpen {...props} /> : null}
            </FormToastProvider>
          </SaveQueueProvider>
        </FormStepProvider>
      </PrefillInlineProvider>
    </DraftSyncProvider>
    </SaveRulesProvider>
  );
}

/** Switch on: one automatic "fill empty fields" run when the page opens with nothing unsaved (change 15). */
function AutoFillOnOpen({ view, prefillUi, actions }: BookingFormScreenProps) {
  const sync = useDraftSync();
  const queue = useSaveQueue();
  const ran = useRef(false);
  const f = useSectionForm({
    id: 'bf-auto-fill',
    section: 'customer',
    label: 'Automatic filling',
    order: 0,
    action: actions.fillEmptyPrefill ?? actions.saveCustomer,
    initial: {},
    versionBound: true,
    rowVersion: view.version?.rowVersion ?? 0,
    saveable: false,
    tracksDirty: false,
  });
  const { post } = f;
  const offered = prefillUi?.mode === 'inline' && prefillUi.fillEmpty.offered && !prefillUi.fillEmpty.disabledReason;
  useEffect(() => {
    if (ran.current || !offered || !actions.fillEmptyPrefill || sync.anyDirty || !editableOf(view)) return;
    ran.current = true;
    const fd = new FormData();
    fd.set(PREFILL_FIELD.target, 'booking_version');
    fd.set('versionId', view.version?.versionId ?? '');
    fd.set('dealId', view.dealId);
    void queue.run(() => post(fd));
  }, [offered, actions.fillEmptyPrefill, sync.anyDirty, view, post, queue]);
  return null;
}

function ScreenBody({ vm, view, actions, links, ownerText, vn, refreshFailed = false, onRefreshAgain, refreshing = false, billFlights = null }: BookingFormScreenProps & BookingFormHostExtras & ServicePriceScreenExtras) {
  const { step, go, focusField, hrefs, stepButtonReady } = useFormStep();
  // When "Refresh again" works the notice and its button go away: focus moves to the page heading.
  const keepFocus = useKeepFocus('book-heading');
  // B1-3: optional parts that did not load on this render (a missing checklist never reads as ready).
  const checklistMissing = (view.partsNotLoaded ?? []).includes('checklist');
  const queue = useSaveQueue();
  const reload = hrefs[step];
  const editable = editableOf(view);
  const dealFacts = vn?.dealFacts !== undefined ? vn.dealFacts : (vm.dealFacts ?? null);
  const [customer, setCustomer] = useState<CustomerValues>(() => customerInitial(vm, view, dealFacts));
  const onCustomer = useCallback((v: CustomerValues) => setCustomer(v), []);
  const [paxState, setPaxState] = useState<{ rows: PassengerRow[]; slots: number; firstBlank: number | null } | null>(null);
  const onRows = useCallback((rows: PassengerRow[], slots: number, firstBlank: number | null) => setPaxState({ rows, slots, firstBlank }), []);
  // Issues batch 6: a version priced per service shows "Price per service" in place of the Package price card.
  const servicePrices = vm.pricingModel === 2 && vm.servicePrices?.model === 2 ? vm.servicePrices : null;
  const perService = vm.pricingModel === 2;
  const spActions = actions as ScreenActions;
  const [liveTotal, setLiveTotal] = useState<{ paise: string | null; settled: boolean; gap: string | null }>({ paise: vm.prices?.sellingTotalPaise ?? servicePrices?.sellingTotalPaise ?? null, settled: true, gap: null });
  const onTotal = useCallback((paise: string | null, settled: boolean, gap: string | null) => setLiveTotal({ paise, settled, gap }), []);
  const [chosen, setChosen] = useState<ServiceType[]>(() => SERVICE_CHIPS.map((c) => c.type).filter((t) => vm.items.some((i) => i.serviceType === t)));

  const n = countsOf(customer);
  const name = customer.contactName.trim() || view.contacts?.contactName || '';
  const nights = tripNights(customer.start || null, customer.end || null);
  const savedParty = partyFromSaved(vm.party);
  const countsSaved = vm.party.total !== null && n.total !== null && savedParty.total === n.total && (savedParty.children ?? 0) === n.c && (savedParty.infants ?? 0) === n.i;
  // Until the passengers card reports, the saved passengers are laid out the way the card lays them out
  // (by type against the counts), so the first paint never shows the row done and then flips to "Name 1 passenger".
  const savedShown = useMemo(() => (paxState ? null : displayRows(savedPassengerRows(view), { adults: n.a, children: n.c, infants: n.i })), [paxState, view, n.a, n.c, n.i]);
  const savedBlankAt = savedShown ? savedShown.findIndex((d) => !d.row?.name.trim()) : -1;
  const named = paxState ? paxState.rows.filter((r) => r.name.trim()).length : savedShown!.filter((d) => d.row?.name.trim()).length;
  const slots = paxState?.slots ?? savedShown!.length;
  const items = vm.items;
  const typedFlights = items.filter((i) => i.serviceType === 'flight' && !isScreenshotFlight(i.facts));
  const flightFlags = typedFlights.filter((i) => {
    const g = legsOf(i.facts)[0];
    return !g?.flightNo || !g?.departTime;
  }).length;

  // The seven "Before you submit" rows (contract section 7 keys): the screen's own state merged with the server's readiness.
  const custIssues = customerIssues(customer, dealFacts);
  // Prototype svcIssues: a chosen service with no rows counts, even when it is only a chip choice.
  const svcIssues = serviceStepIssues(chosen, items);
  const unnamedIndex = paxState ? paxState.firstBlank : savedBlankAt >= 0 ? savedBlankAt + 1 : null;
  const rawTotal = liveTotal.paise ?? vm.prices?.sellingTotalPaise ?? (liveTotal.settled ? servicePrices?.sellingTotalPaise : null) ?? view.commercials?.sellingTotalPaise ?? null;
  // Nobody priced yet is "Not worked out yet", never ₹0.
  const total = rawTotal && BigInt(rawTotal) > 0n ? rawTotal : null;
  const cards = queue.cards;
  // "Name 4 passengers" (at least one when a slot is still blank).
  const unnamed = Math.max(1, slots - named);
  const ready = readyItems(vm.checklist, {
    passengers: {
      done: custIssues.length === 0 && unnamedIndex === null && cards.customer?.state !== 'fix' && cards.passengers?.state !== 'fix',
      why: custIssues[0] ?? (unnamedIndex !== null ? `Name ${unnamed} ${unnamed === 1 ? 'passenger' : 'passengers'}` : null),
      // The customer details come first: while they need a fix the row puts the cursor in the first field to fix.
      focusId: custIssues.length > 0 || cards.customer?.state === 'fix' ? 'bf-focus-contact' : 'bf-focus-passenger-name',
    },
    // Stored data (ID proof, Bill To, plan, the customer's yes): the server's readiness decides, so the list never
    // counts as missing what the server says is fine; the screen adds only a card that is saving or needs a fix.
    // As the prototype: nothing to prove before anyone travels (the server decides the rest).
    // Accounts phase 0 (contract 11.6): flight-only bookings need no adult ID proof; shown done with the reason.
    'id-proofs': vm.idProofRequired ? { done: slots > 0, why: slots > 0 ? 'Upload ID proof on step 1' : 'Add the passengers first' } : { done: true, why: null, doneNote: ID_PROOF_NOT_NEEDED_TEXT },
    services: { done: svcIssues.length === 0, why: svcIssues[0] ?? null },
    ...(perService
      ? {
          'service-prices': {
            done: !servicePrices || (liveTotal.settled && total !== null && liveTotal.gap === null && cards.price?.state !== 'fix'),
            why: liveTotal.gap ?? 'Add the price for each service',
            // Review minor 9: without the price card the locked "Package price" card shows; the row uses its name.
            ...(servicePrices ? {} : { label: READY_LABEL['package-price'] }),
          },
        }
      : { 'package-price': { done: !vm.prices || (liveTotal.settled && total !== null && cards.price?.state !== 'fix'), why: liveTotal.gap ?? (!countsSaved ? 'Finish step 1 first' : 'Type the selling price per person') } }),
    'bill-to': { done: cards.billTo?.state !== 'fix' && cards.billTo?.state !== 'saving', why: cards.billTo?.reason ?? 'Choose who gets the bill' },
    'payment-plan': { done: cards.plan?.state !== 'fix' && cards.plan?.state !== 'saving', why: cards.plan?.reason ?? 'Instalments must add up to the total' },
    'customer-ok': { done: true, why: 'Upload the customer’s yes' },
  });
  const left = ready.filter((r) => !r.done).length;
  // B1-7: the footer step buttons ignore a second activation right after a step change.
  const goStep = (s: FormStep) => {
    if (!stepButtonReady()) return;
    go(s);
  };
  const s2Bad = ready.find((r) => r.key === 'services')!.done === false;
  const status: Record<FormStep, StepMark> = {
    // As the prototype's stepState: customer and passenger names only (ID proof shows in step 3's list).
    // B1-3: without the server's checklist no step reads as complete.
    travellers: !ready.find((r) => r.key === 'passengers')!.done || checklistMissing ? 'unfinished' : 'complete',
    stay: s2Bad || checklistMissing ? 'unfinished' : flightFlags > 0 ? 'flight-times' : 'complete',
    finish: left === 0 && !checklistMissing ? 'complete' : 'unfinished',
  };
  // A row opens its step and puts the cursor in the field (contract section 7); a card that is not shown falls back to its heading.
  const goReady = (item: Pick<ReadyItem, 'key' | 'focusId'>) => {
    if (focusField(item.focusId)) return;
    if (focusField(READY_FALLBACK_HEADING[item.key])) return;
    go(READY_STEP[item.key]);
  };

  // Footer: what is not saved, in words, with a link to the first card to fix.
  const fixes = (Object.entries(cards) as Array<[AutosaveKey, { state: string; reason: string | null }]>).filter(([, s]) => s.state === 'fix');
  // The footer names the price card the page shows ("Price per service" on a booking priced per service).
  const cardLabel = (k: AutosaveKey) => (k === 'price' && perService ? SP_TEXT.title : AUTOSAVE_LABEL[k]);
  const fixesText = unsavedCardsText(fixes.map(([k, s]) => ({ label: cardLabel(k), reason: s.reason })));
  const saving = queue.pending > 0 || Object.values(cards).some((s) => s?.state === 'saving');
  const goFix = (key: AutosaveKey) => {
    const target = AUTOSAVE_TARGET[key];
    if (STEP_OF_KEY[key] !== step) go(STEP_OF_KEY[key], { fieldId: `${target}-heading` });
    else if (!focusField(`${target}-heading`)) focusField(target);
  };
  // O1 (owner, 16 November 2026): the footer "Review and submit" moves to the submit card's own button and
  // focuses it, so there is one final action. The scroll is instant under reduced motion. Without that
  // button (no version yet, or a change version sent from the banner) it still opens "Before you submit".
  const reviewAndSubmit = () => {
    const trigger = document.getElementById(SUBMIT_TRIGGER_ID);
    if (!trigger) {
      focusField('bf-ready-heading');
      return;
    }
    const reduce = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    trigger.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
    trigger.focus({ preventScroll: true });
  };
  const stepIndex = FORM_STEPS.indexOf(step);
  const back = stepIndex > 0 ? FORM_STEPS[stepIndex - 1] : null;
  const next = stepIndex < 2 ? FORM_STEPS[stepIndex + 1] : null;
  const serviceCounts = SERVICE_CHIPS.map((c) => ({ type: c.type, n: items.filter((i) => i.serviceType === c.type).length })).filter((c) => c.n > 0);
  const travellers = n.a !== null ? travellersText(n.a, n.c, n.i) : null;
  // Declutter: "Draft, saves as you type · Owner: You". Only a booking Accounts actually returned says
  // "Sent back by Accounts, being fixed": a change-after-confirmation draft also revises a version, and it
  // keeps the plain draft line (its change banner says what is being changed). A reader who cannot edit
  // sees "Draft" (nothing saves for them).
  const revision = Boolean(view.version?.revisesVersionId);
  const returned = revision && view.accountsReview?.status === 'returned' ? view.accountsReview : null;
  const draftText = returned ? 'Returned by Accounts, being fixed' : editable ? 'Draft, saves as you type' : 'Draft';
  const stateText = view.version?.status === 'draft' ? draftText : vm.statusLine.state;
  const statusLine = [stateText, vm.statusLine.owner ?? (ownerText ? `Sales owner: ${ownerText}` : null)].filter(Boolean).join(' · ');

  const stepBox = (key: FormStep, children: ReactNode) => (
    <section key={key} data-form-step={key} aria-labelledby={stepHeadingId(key)} hidden={step !== key} className={cn('flex min-w-0 flex-col gap-4.5', step !== key && 'hidden')}>
      <h2 id={stepHeadingId(key)} tabIndex={-1} className="sr-only">
        Step {FORM_STEPS.indexOf(key) + 1}: {BOOKING_FORM_STEP_LABEL[key]}
      </h2>
      {children}
    </section>
  );

  return (
    <div className="font-sans text-base text-copy">
      <Link href={links.deal} className={cn('mb-3 inline-flex items-center gap-1 rounded-chip font-semibold text-brand-strong no-underline hover:underline', focusRing)}>
        <ChevronLeft aria-hidden="true" className="size-4" />
        Back to Deal
      </Link>
      <h1 id="book-heading" tabIndex={-1} className="m-0 text-2xl font-semibold tracking-[-0.02em] wrap-anywhere text-ink outline-none max-sm:text-xl">
        Book now{name ? ` · ${name}` : ''}
      </h1>
      <p className="m-0 mt-[0.25rem] text-sm text-quiet">
        <span className="sr-only">Status: </span>
        {statusLine}
      </p>
      <p className="m-0 mt-0.5 text-sm text-copy">{checklistMissing && left === 0 ? BOOK_RELIABILITY_TEXT.checklistNotLoaded : readyNextLine(ready, step)}</p>
      {returned ? (
        <Notice tone="danger" className="mt-[0.5rem]">
          <p>
            <b>Returned by Accounts.</b> {returned.reason ? `${returned.reason} ` : ''}Fix it and submit again. Teams keep their tasks.
          </p>
        </Notice>
      ) : null}
      {view.dealNotActive ? (
        <Notice tone="warning" className="mt-[0.5rem]">
          Lost or rejected in Bitrix, so the booking cannot change.
        </Notice>
      ) : !view.canEdit ? (
        <p className="m-0 mt-[0.25rem] flex gap-2 text-sm text-quiet">
          <Lock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-faint" />
          Only the Sales owner, assigned Sales or Manager can change it.
        </p>
      ) : null}
      {/* W2 is announced from a live region that is always in the page (rule 12, review P2-4). */}
      <span className="sr-only" role="status">
        {refreshFailed ? BOOK_RELIABILITY_TEXT.refreshFailed : ''}
      </span>
      {refreshFailed ? (
        <Notice tone="warning" role="none" className="mt-[0.5rem]">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span>{BOOK_RELIABILITY_TEXT.refreshFailed}</span>
            {onRefreshAgain ? (
              <Button size="sm" data-recovery="refresh-again" loading={refreshing} onClick={keepFocus(onRefreshAgain)}>
                {BOOK_RELIABILITY_TEXT.refreshAgain}
              </Button>
            ) : null}
          </p>
        </Notice>
      ) : null}

      <FormStepsBar status={status} />

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_14.75rem]">
        <div className="flex min-w-0 flex-col gap-4.5">
          {stepBox(
            'travellers',
            <>
              <CustomerTripCard vm={vm} view={view} action={actions.saveCustomer} onValues={onCustomer} dealFacts={dealFacts} />
              <PassengersCard
                view={view}
                counts={{ adults: n.a, children: n.c, infants: n.i }}
                onRows={onRows}
                copyApplies={vm.idProofCopyApplies}
                idProofRequired={vm.idProofRequired}
                actions={{ saveTravellers: actions.saveTravellers, saveIdentity: actions.saveIdentity, uploadIdProof: actions.uploadIdProof, removeIdProof: actions.removeIdProof, retryIdProofCopy: actions.retryIdProofCopy, readTravellers: actions.readTravellers }}
              />
            </>,
          )}
          {stepBox(
            'stay',
            <ServicesStep selected={chosen} setSelected={setChosen} vm={vm} view={view} actions={actions} party={{ total: n.total, children: n.c, infants: n.i }} tripStart={customer.start} tripEnd={customer.end} searchHotels={vn?.searchHotels ?? null} />,
          )}
          {stepBox(
            'finish',
            <>
              <ReadyList items={ready} onGo={goReady} checklistMissing={checklistMissing} />
              {perService ? (
                servicePrices ? (
                  <PricePerServiceCard card={servicePrices} items={items} view={view} action={spActions.saveServicePrices} flights={billFlights} flightsAction={spActions.saveFlightsSeparate} onTotal={onTotal} onGoServices={() => go('stay')} />
                ) : (
                  <PriceLockedCard />
                )
              ) : vm.prices ? (
                <PackagePriceCard prices={vm.prices} view={view} party={savedParty} countsSaved={countsSaved} action={actions.savePrices} onTotal={onTotal} onGoStep1={() => go('travellers')} />
              ) : (
                <PriceLockedCard />
              )}
              <BillToCard billTo={vm.billTo} view={view} action={actions.saveBillTo} contact={{ name: customer.contactName, phone: customer.mobile, email: customer.email }} parties={vn?.parties ?? null} />
              {view.commercials ? <PlanCard view={view} action={actions.savePlan} totalPaise={total} /> : null}
              <OkCard view={view} actions={actions} onRecord={!checklistMissing && ready.find((r) => r.key === 'customer-ok')!.done} />
              <ClaimCard view={view} actions={actions} />
              <ReviewCard vm={vm} view={view} travellersText={travellers} />
              <SubmitCard view={view} actions={actions} left={left} reloadHref={reload} onShowList={() => focusField('bf-ready-heading')} checklistMissing={checklistMissing} />
            </>,
          )}
        </div>
        <aside aria-label="Booking summary" className="sticky top-19 hidden rounded-card border border-line bg-card p-4.5 shadow-card xl:block">
          <h2 className="m-0 mb-3 text-base font-semibold text-ink">Booking summary</h2>
          <SummaryItem icon={MapPin} label="Destination" value={customer.destination || 'Not entered'} />
          <SummaryItem icon={CalendarDays} label="Travel date" value={customer.start ? `${dateText(customer.start)}${nights !== null ? ` · ${nights} ${nights === 1 ? 'night' : 'nights'}` : ''}` : 'Not entered'} />
          <SummaryItem icon={Users} label="Passengers" value={travellers ?? 'Not entered'} />
          {serviceCounts.length > 0 ? <SummaryItem icon={Compass} label="Services" value={serviceCounts.map((c) => `${c.n} ${SINGULAR[c.type]![c.n === 1 ? 0 : 1]}`).join(' · ')} /> : null}
          {step === 'finish' && vm.prices ? <SummaryItem icon={ReceiptText} label="Package selling price" value={total ? formatInr(total) : 'Not worked out yet'} /> : null}
          {step === 'finish' && servicePrices ? <SummaryItem icon={ReceiptText} label={SP_TEXT.dealTotal} value={total ? formatInr(total) : SP_TEXT.notWorkedOut} /> : null}
        </aside>
      </div>

      {/* Room for the fixed footer (prototype: 120 px under the content). */}
      <div aria-hidden="true" className="h-30 max-sm:h-32" />
      <div data-slot="step-footer" className="fixed inset-x-0 bottom-0 z-40 flex items-center justify-between gap-4 border-t border-line bg-card/97 px-8 py-3 max-lg:px-5 max-sm:flex-col max-sm:items-stretch max-sm:gap-2 max-sm:px-3.5 max-sm:py-2.5 lg:left-64">
        {/* Only the save state is announced, when it changes (not every keystroke). */}
        <span className="sr-only" aria-live="polite">
          {!editable ? '' : fixes.length > 0 ? fixesText : saving ? '' : 'All changes saved'}
        </span>
        <p className="m-0 min-w-0 text-sm text-quiet">
          Step {stepIndex + 1} of 3 ·{' '}
          {!editable ? (
            'View only'
          ) : fixes.length > 0 ? (
            <>
              {fixesText} ·{' '}
              <button type="button" onClick={() => goFix(fixes[0]![0])} className={cn('cursor-pointer border-0 bg-transparent p-0 font-semibold text-brand-strong hover:underline', focusRing)}>
                Go to fix
              </button>
            </>
          ) : saving ? (
            'Saving…'
          ) : (
            'All changes saved'
          )}
          {step === 'stay' && svcIssues.length > 0 ? <span className="text-status-warning"> · {svcIssues[0]}</span> : null}
        </p>
        <div className="flex justify-end gap-2.5">
          {back ? (
            <Button size="lg" onClick={() => goStep(back)}>
              <ArrowLeft aria-hidden="true" />
              Back
            </Button>
          ) : null}
          {next ? (
            <Button variant="primary" size="lg" onClick={() => goStep(next)}>
              Go to step {stepIndex + 2}
              <ArrowRight aria-hidden="true" />
            </Button>
          ) : (
            <Button variant="primary" size="lg" onClick={reviewAndSubmit}>
              Review and submit
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

type StepMark = 'complete' | 'flight-times' | 'unfinished';
const STEP_MARK_TEXT: Record<StepMark, string> = { complete: '(complete)', 'flight-times': '(flight details to add)', unfinished: '(not finished)' };

/**
 * Step bar (declutter, 3 December 2026): three equal buttons with a number, the current one underlined in brand
 * blue; on the right a green check when the step is complete, an amber mark for flight times still to add, and
 * nothing while the step is unfinished (the old red alert greeted staff before they had typed anything). The state
 * is also said in words for screen readers. Kept here because steps-bar.tsx is outside this slice's files; that
 * file stays as it was, unused.
 */
function FormStepsBar({ status }: { status: Record<FormStep, StepMark> }) {
  const { step, go } = useFormStep();
  return (
    <nav aria-label="Booking steps" className="my-5">
      <ol className="m-0 grid list-none grid-cols-3 overflow-hidden rounded-card border border-line bg-card p-0">
        {FORM_STEPS.map((key, i) => {
          const current = key === step;
          const s = status[key];
          return (
            <li key={key} className="m-0 min-w-0 border-line not-first:border-l">
              <button
                type="button"
                aria-current={current ? 'step' : undefined}
                data-step-mark={s}
                onClick={() => go(key)}
                className={cn(
                  'flex h-full min-h-14 w-full cursor-pointer items-center gap-2.5 border-0 border-b-3 border-transparent bg-card px-4.5 py-3 text-left text-base text-quiet',
                  'hover:bg-wash hover:text-ink max-sm:min-h-13 max-sm:gap-1.5 max-sm:px-2 max-sm:py-2.5 max-sm:text-xs',
                  current && 'border-b-brand-strong bg-brand-tint/50 font-semibold text-brand-deep hover:bg-brand-tint/50 hover:text-brand-deep',
                  focusRing,
                  '-outline-offset-2',
                )}
              >
                <span aria-hidden="true" className={cn('grid size-6.5 shrink-0 place-items-center rounded-full border border-line-strong text-sm tabular-nums max-sm:size-5.5 max-sm:text-xs', current && 'border-brand-strong bg-brand-strong text-white')}>
                  {i + 1}
                </span>
                <span className="min-w-0">
                  <span className="sr-only">Step {i + 1}: </span>
                  {BOOKING_FORM_STEP_LABEL[key]}
                  <span className="sr-only"> {STEP_MARK_TEXT[s]}</span>
                </span>
                {s === 'complete' ? <CircleCheck aria-hidden="true" className="ml-auto size-4.5 shrink-0 text-status-success" /> : s === 'flight-times' ? <TriangleAlert aria-hidden="true" className="ml-auto size-4.5 shrink-0 text-status-warning" /> : null}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** Step 2 problems in the prototype's words (svcIssues), before the server's readiness. */
export function serviceStepIssues(chosen: readonly ServiceType[], items: ReadonlyArray<{ serviceType: ServiceType }>): string[] {
  const on = SERVICE_CHIPS.filter((c) => chosen.includes(c.type) || items.some((i) => i.serviceType === c.type));
  if (on.length === 0) return ['Add at least one service.'];
  return on.filter((c) => !items.some((i) => i.serviceType === c.type)).map((c) => `${c.label}: add one, or untick it.`);
}

function SummaryItem({ icon: Icon, label, value }: { icon: typeof MapPin; label: string; value: string }) {
  return (
    <div className="my-3 flex items-start gap-2.25 text-sm">
      <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-faint" />
      <div className="min-w-0">
        <div>{label}</div>
        <div className="font-medium wrap-anywhere text-ink">{value}</div>
      </div>
    </div>
  );
}
