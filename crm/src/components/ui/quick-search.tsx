'use client';

import { Briefcase, CircleAlert, Inbox, Info, Search, Smartphone } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { createContext, type KeyboardEvent, type ReactNode, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DealListRowModel, LeadListRowModel } from '@/modules/deals/list-model';
import {
  type DealSearchResult,
  type LeadSearchResult,
  normaliseSearchQuery,
  type PhoneSearchResult,
  queryShape,
  SEARCH_FIELD,
  SEARCH_LIMITS,
  searchesTitles,
  searchQueryLength,
} from '@/modules/search/contracts';
import { SEARCH_TEXT } from '@/modules/search/text';
import { Button } from './button';
import { cn, focusRing } from './cn';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './dialog';
import { Input } from './input';
import { Notice } from './notice';
import { usePhoneSearchEnabled } from './phone-search-flag';

/*
 * C9 quick search (owner choice A: the CRM's search box, shugar Combobox
 * source, in a dialog). Opens from the sidebar find box, the phone top bar
 * search button, or the "/" key (never while the person is typing in a field
 * or while another dialog is open).
 *
 * It uses only the two existing search actions (searchDealsAction,
 * searchLeadsAction, Batch 5): the same rules as the Deals and Leads lists
 * (reference, Bitrix number, customer and trip; never phone or e-mail, D10 is
 * deferred), run under the person's own session, so the database decides
 * every row. The Leads search is passed only to people the Leads page lets
 * in. The words travel only in the actions' POST body, never in an address.
 * Results show the reference, the customer and trip words and the branch:
 * the list rows' own fields, no money.
 *
 * Keyboard: type, arrow keys move through the matches, Enter opens the one
 * marked, Escape closes and focus returns to where it was. The number of
 * matches is announced politely; a failed search is an alert and keeps the
 * typed words.
 *
 * Look (owner pick C12, 28 November 2026): the layout of 21st.dev "Search
 * Input Group" by sean0205 (id 29850): a visible label, the field with a
 * leading search icon, the hint under the field. Rebuilt with the CRM's own
 * Input, label and tokens; no new package, nothing animates.
 *
 * Phone search (phone-search-contract.md section 8), only while the
 * `phone_search` switch is On (usePhoneSearchEnabled): a full 10-digit
 * mobile is one call to `searchPhone` (Deals and Leads, one count). A number
 * that is not complete yet, or not a mobile, sends nothing and says so. The
 * number is never shown outside the field, never in a result, a "no results"
 * line or the address, and never kept anywhere but this dialog's own state,
 * which goes when the dialog closes. With the switch Off everything is as
 * before.
 */

export type DealSearchAction = (formData: FormData) => Promise<DealSearchResult>;
export type LeadSearchAction = (formData: FormData) => Promise<LeadSearchResult>;
/** One call for both kinds by full mobile number (phone-search-contract.md section 7.3). */
export type PhoneSearchAction = (formData: FormData) => Promise<PhoneSearchResult>;

/** The first matches shown per kind; the lists show the rest. */
export const QUICK_SEARCH_SHOWN = 6;
/** Wait after the last key before searching (one search per pause, not per key). */
const DEBOUNCE_MS = 300;

/** True when a key press is typing: in a text field, a select, or editable text. "/" there is a character, not a shortcut. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false;
  const el = target as HTMLElement;
  if (el.isContentEditable) return true;
  return !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"]');
}

/** Whether a key press should open the quick search ("/", no modifier, not typing, no dialog already open). */
export function opensQuickSearch(event: Pick<globalThis.KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'isComposing' | 'defaultPrevented' | 'target'>, dialogOpen: boolean): boolean {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.defaultPrevented) return false;
  if (dialogOpen || isTypingTarget(event.target)) return false;
  return true;
}

type Hit = { kind: 'deal'; row: DealListRowModel; href: string } | { kind: 'lead'; row: LeadListRowModel; href: string };

type Outcome =
  | { state: 'idle' }
  | { state: 'short'; query: string }
  /** Phone search only: a number that is not complete (MI-1) or not a mobile (MI-2). Nothing was sent. */
  | { state: 'mobile_hint'; query: string; shape: 'mobile_incomplete' | 'mobile_invalid' }
  | { state: 'searching'; query: string }
  | {
      state: 'done';
      /** The typed words, for the Enter-to-open check only; never shown for a phone search. */
      query: string;
      deals: DealListRowModel[];
      leads: LeadListRowModel[];
      moreDeals: boolean;
      moreLeads: boolean;
      titlesSearched: boolean;
      /** 'phone': matched by full mobile number (PH texts, never the number). */
      matchedBy: 'text' | 'phone';
      /** Phone search only: Leads could not be checked in Bitrix (PH-6). */
      leadsUnchecked: boolean;
      /** Messages of a kind that was not searched (not installed, not allowed). */
      notes: string[];
    }
  /** Phone search only: the hourly limit was reached (PH-7). */
  | { state: 'rate_limited'; query: string; minutes: number }
  | { state: 'error'; query: string };

const QuickSearchContext = createContext<{ open: () => void; label: string } | null>(null);

/**
 * Holds the one quick search dialog of the staff frame and the "/" key.
 * Render it around the frame; put a QuickSearchBox or QuickSearchButton
 * wherever the search should open from. Without a Deals search action it
 * renders its children only (nothing to search with).
 */
export function QuickSearchRoot({
  searchDeals,
  searchLeads,
  searchPhone,
  defaultOpen = false,
  defaultQuery = '',
  children,
}: {
  searchDeals?: DealSearchAction;
  /** Only for people who may open Leads (the action would refuse anyone else). */
  searchLeads?: LeadSearchAction;
  /** Phone search by full mobile number (used only while the phone_search switch is On). */
  searchPhone?: PhoneSearchAction;
  /** Preview gallery only: open on first load with these words. */
  defaultOpen?: boolean;
  defaultQuery?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const label = searchLeads ? 'Find a Deal or Lead' : 'Find a Deal';
  const ctx = useMemo(() => ({ open: () => setOpen(true), label }), [label]);

  useEffect(() => {
    if (!searchDeals) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const dialogOpen = !!document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]');
      if (!opensQuickSearch(event, dialogOpen)) return;
      event.preventDefault();
      setOpen(true);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [searchDeals]);

  if (!searchDeals) return <>{children}</>;
  return (
    <QuickSearchContext.Provider value={ctx}>
      {children}
      <Dialog open={open} onOpenChange={setOpen}>
        {open ? <QuickSearchDialog label={label} searchDeals={searchDeals} searchLeads={searchLeads} searchPhone={searchPhone} defaultQuery={defaultQuery} onDone={() => setOpen(false)} /> : null}
      </Dialog>
    </QuickSearchContext.Provider>
  );
}

/** The sidebar find box: looks like a search field, is a button that opens the dialog. */
export function QuickSearchBox({ className }: { className?: string }) {
  const ctx = useContext(QuickSearchContext);
  if (!ctx) return null;
  return (
    <button
      type="button"
      onClick={ctx.open}
      aria-haspopup="dialog"
      aria-keyshortcuts="/"
      className={cn(
        'flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-control border border-line-strong bg-card px-2.5 py-1.5 text-left font-sans text-sm text-quiet hover:border-control hover:text-ink',
        focusRing,
        className,
      )}
      data-slot="quick-search-box"
      data-tour="find-box"
    >
      <Search aria-hidden="true" className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{ctx.label}</span>
      <kbd aria-hidden="true" className="rounded-[0.25rem] border border-line-strong bg-wash px-1.5 font-sans text-xs leading-4.5 text-quiet">
        /
      </kbd>
    </button>
  );
}

/** The phone top bar search button (icon, named in words for screen readers). */
export function QuickSearchButton({ className }: { className?: string }) {
  const ctx = useContext(QuickSearchContext);
  if (!ctx) return null;
  return (
    <Button variant="ghost" size="icon" onClick={ctx.open} aria-haspopup="dialog" aria-keyshortcuts="/" aria-label={ctx.label} className={className} data-slot="quick-search-button" data-tour="find-button">
      <Search aria-hidden="true" />
    </Button>
  );
}

function rowText(hit: Hit): { reference: string; title: string; second: string } {
  return { reference: hit.row.reference, title: hit.row.title, second: hit.row.branchName ? `${hit.row.branchName} branch` : '' };
}

/** Today's find box hint (switch Off), split from its keyboard line by the C12 layout; read together they are today's sentence. */
const TEXT_HINT = 'By reference, Bitrix number, or customer and trip. Not by phone or e-mail.';
const PHONE = SEARCH_TEXT.phone;

type ListReply = DealSearchResult | LeadSearchResult;

/** A list reply that matched by mobile number (the server routes a full mobile there itself). */
function phoneMatched(r: ListReply | null | undefined): boolean {
  return !!r && r.ok && r.matchedBy === 'phone';
}

/** More rows than shown: a later page (text) or more than the phone search returns. */
function hasMore(r: ListReply | null | undefined): boolean {
  if (!r || !r.ok) return false;
  return r.rows.length > QUICK_SEARCH_SHOWN || r.nextAfter !== null || (r.matchedBy === 'phone' && r.more);
}

function QuickSearchDialog({
  label,
  searchDeals,
  searchLeads,
  searchPhone,
  defaultQuery,
  onDone,
}: {
  label: string;
  searchDeals: DealSearchAction;
  searchLeads?: LeadSearchAction;
  searchPhone?: PhoneSearchAction;
  defaultQuery: string;
  onDone: () => void;
}) {
  const router = useRouter();
  const phoneOn = usePhoneSearchEnabled();
  const id = useId();
  const inputId = `${id}-input`;
  const listId = `${id}-list`;
  const hintId = `${id}-hint`;
  const keysId = `${id}-keys`;
  const mobileHintId = `${id}-mobile-hint`;
  const [query, setQuery] = useState(defaultQuery);
  const [outcome, setOutcome] = useState<Outcome>({ state: 'idle' });
  // Where focus was when the search opened (the find box, or the page for "/"). The dialog has no
  // Radix Trigger, so Radix would leave focus on the page body on close; it goes back here instead.
  const [returnFocusTo] = useState<HTMLElement | null>(() => (typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)));
  const [active, setActive] = useState(0);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const run = useCallback(
    async (raw: string) => {
      const q = normaliseSearchQuery(raw);
      const mine = ++seq.current;
      if (searchQueryLength(q) === 0) {
        setOutcome({ state: 'idle' });
        return;
      }
      // Switch Off: queryShape is never consulted; every query is today's search (contract 8.2).
      const shape = phoneOn ? queryShape(q) : 'text';
      if (shape === 'mobile_incomplete' || shape === 'mobile_invalid') {
        setOutcome({ state: 'mobile_hint', query: q, shape });
        return;
      }
      if (searchQueryLength(q) < SEARCH_LIMITS.minLength) {
        setOutcome({ state: 'short', query: q });
        return;
      }
      setOutcome({ state: 'searching', query: q });
      const form = () => {
        const data = new FormData();
        data.set(SEARCH_FIELD.query, q);
        return data;
      };

      if (shape === 'mobile' && searchPhone) {
        const phone = await searchPhone(form()).catch((): null => null);
        if (mine !== seq.current) return;
        if (phone === null) {
          setOutcome({ state: 'error', query: q });
          return;
        }
        if (phone.ok) {
          setActive(0);
          setOutcome({
            state: 'done',
            query: q,
            deals: phone.deals,
            leads: phone.leads,
            moreDeals: phone.moreDeals || phone.deals.length > QUICK_SEARCH_SHOWN,
            moreLeads: phone.moreLeads || phone.leads.length > QUICK_SEARCH_SHOWN,
            titlesSearched: false,
            matchedBy: 'phone',
            leadsUnchecked: phone.leadCheck === 'unavailable',
            notes: [],
          });
          return;
        }
        if (phone.code === 'rate_limited') {
          setOutcome({ state: 'rate_limited', query: q, minutes: phone.retryAfterMinutes ?? 60 });
          return;
        }
        if (phone.code === 'invalid_number') {
          setOutcome({ state: 'mobile_hint', query: q, shape: 'mobile_invalid' });
          return;
        }
        if (phone.code !== 'switched_off' && phone.code !== 'not_installed') {
          // not_authorized or unexpected: the error alert, words kept (no reason text names the number).
          setOutcome({ state: 'error', query: q });
          return;
        }
        // Switched off or not installed: today's search with the same words (below).
      }

      // Today's two actions. Without a searchPhone action a full mobile goes here too: the server routes it to
      // the phone path itself and answers with matchedBy 'phone' (two counts, contract 8.1 step 4).
      const [deals, leads] = await Promise.all([
        searchDeals(form()).catch((): null => null),
        searchLeads ? searchLeads(form()).catch((): null => null) : Promise.resolve(undefined),
      ]);
      if (mine !== seq.current) return;
      const unexpected = (r: ListReply | null | undefined) => r === null || (!!r && !r.ok && r.code === 'unexpected');
      if (deals === null || unexpected(deals) || unexpected(leads)) {
        setOutcome({ state: 'error', query: q });
        return;
      }
      const limited = [deals, leads].find((r) => !!r && !r.ok && r.code === 'rate_limited');
      if (limited && !limited.ok) {
        setOutcome({ state: 'rate_limited', query: q, minutes: limited.retryAfterMinutes ?? 60 });
        return;
      }
      const notes = [deals, leads].flatMap((r) => (r && !r.ok && r.code !== 'too_short' ? [r.message] : []));
      const byPhone = phoneMatched(deals) || phoneMatched(leads);
      setActive(0);
      setOutcome({
        state: 'done',
        query: q,
        deals: deals.ok ? deals.rows : [],
        leads: leads && leads.ok ? leads.rows : [],
        moreDeals: hasMore(deals),
        moreLeads: hasMore(leads),
        titlesSearched: deals.ok ? deals.titlesSearched : searchesTitles(q),
        matchedBy: byPhone ? 'phone' : 'text',
        leadsUnchecked: !!leads && leads.ok && leads.matchedBy === 'phone' && leads.leadCheck === 'unavailable',
        notes,
      });
    },
    [phoneOn, searchDeals, searchLeads, searchPhone],
  );

  // Preview gallery: words given on first load are searched at once.
  useEffect(() => {
    if (defaultQuery) timer.current = setTimeout(() => void run(defaultQuery), 0);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [defaultQuery, run]);

  const hits: Hit[] =
    outcome.state === 'done'
      ? [
          ...outcome.deals.slice(0, QUICK_SEARCH_SHOWN).map((row): Hit => ({ kind: 'deal', row, href: `/app/deals/${row.id}` })),
          ...outcome.leads.slice(0, QUICK_SEARCH_SHOWN).map((row): Hit => ({ kind: 'lead', row, href: `/app/leads/${row.id}` })),
        ]
      : [];
  const optionId = (index: number) => `${id}-option-${index}`;
  const activeIndex = hits.length > 0 ? Math.min(active, hits.length - 1) : -1;
  const byPhone = outcome.state === 'done' && outcome.matchedBy === 'phone';
  const mobileHint = outcome.state === 'mobile_hint' ? outcome.shape : null;

  const go = (hit: Hit | undefined) => {
    if (!hit) return;
    onDone();
    router.push(hit.href);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (hits.length === 0) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = (activeIndex + step + hits.length) % hits.length;
      setActive(next);
      document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeIndex >= 0 && outcome.state === 'done' && outcome.query === normaliseSearchQuery(query)) go(hits[activeIndex]);
      else {
        if (timer.current) clearTimeout(timer.current);
        void run(query);
      }
    }
  };

  const onChange = (value: string) => {
    setQuery(value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void run(value), DEBOUNCE_MS);
  };

  const moreShown = outcome.state === 'done' && (outcome.moreDeals || outcome.moreLeads);
  const status =
    outcome.state === 'searching'
      ? 'Searching…'
      : outcome.state === 'done'
        ? byPhone
          ? hits.length === 0
            ? PHONE.noResultsTitleFind
            : PHONE.found(hits.length, moreShown)
          : hits.length === 0
            ? 'No matches.'
            : `${hits.length === 1 ? '1 match' : `${hits.length} matches`} shown.`
        : outcome.state === 'rate_limited'
          ? PHONE.rateLimited(outcome.minutes)
          : '';

  const group = (kind: 'deal' | 'lead', heading: string) => {
    const list = hits.map((hit, index) => ({ hit, index })).filter((x) => x.hit.kind === kind);
    if (list.length === 0) return null;
    const headingId = `${id}-${kind}-heading`;
    return (
      <div role="group" aria-labelledby={headingId}>
        <div id={headingId} role="presentation" className="px-2.5 pt-2 pb-1 text-xs font-semibold text-quiet">
          {heading}
        </div>
        {list.map(({ hit, index }) => {
          const text = rowText(hit);
          const Icon = kind === 'deal' ? Briefcase : Inbox;
          const selected = index === activeIndex;
          return (
            <div
              key={`${kind}-${hit.row.id}`}
              id={optionId(index)}
              role="option"
              aria-selected={selected}
              onClick={() => go(hit)}
              onMouseMove={() => setActive(index)}
              className={cn(
                'flex cursor-pointer items-center gap-2.5 rounded-control px-2.5 py-2',
                selected ? 'bg-brand-tint shadow-[inset_3px_0_0_var(--color-brand-strong)]' : 'hover:bg-wash',
              )}
              data-href={hit.href}
            >
              <Icon aria-hidden="true" className="size-4 shrink-0 text-quiet" />
              <span className="min-w-0 flex-1">
                <span className="block truncate">
                  <span className="font-semibold text-ink tabular-nums">{text.reference}</span> <span className="text-copy">{text.title}</span>
                </span>
                {text.second ? <span className="block truncate text-sm text-quiet">{text.second}</span> : null}
              </span>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <DialogContent
      closeLabel="Close search"
      aria-describedby={`${hintId} ${keysId}`}
      className="top-[10dvh] max-h-[80dvh] max-w-xl translate-y-0"
      data-slot="quick-search"
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        document.getElementById(inputId)?.focus();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (returnFocusTo && returnFocusTo !== document.body && returnFocusTo.isConnected) returnFocusTo.focus();
      }}
    >
      <div className="px-5 pt-5 pr-14 pb-2">
        <DialogTitle className="text-lg leading-6">{label}</DialogTitle>
      </div>
      {/* C12 (21st.dev Search Input Group, id 29850): visible label, field with a leading icon, hint under the field. */}
      <div className="flex flex-col gap-1.5 px-5" data-slot="quick-search-field">
        <label htmlFor={inputId} className="text-sm font-semibold text-ink">
          {PHONE.findLabel}
        </label>
        <div className="relative">
          <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-quiet" />
          <Input
            id={inputId}
            type="search"
            role="combobox"
            aria-expanded={hits.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
            aria-describedby={mobileHint ? `${mobileHintId} ${hintId} ${keysId}` : `${hintId} ${keysId}`}
            invalid={mobileHint !== null}
            autoComplete="off"
            inputMode="search"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            enterKeyHint="go"
            maxLength={SEARCH_LIMITS.maxLength * 2}
            placeholder={SEARCH_TEXT.placeholder}
            value={query}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
            className="pl-9"
          />
        </div>
        <DialogDescription id={hintId} className="text-sm">
          {phoneOn ? PHONE.findHint : TEXT_HINT}
        </DialogDescription>
        <p id={keysId} className="m-0 text-sm text-quiet">
          {PHONE.findKeys}
        </p>
      </div>
      <p role="status" aria-live="polite" className="sr-only">
        {status}
      </p>
      <div className="min-h-16 overflow-y-auto px-5 pt-2 pb-5" data-slot="quick-search-results">
        {outcome.state === 'short' ? <p className="m-0 py-2 text-sm text-quiet">{SEARCH_TEXT.tooShort}</p> : null}
        {mobileHint ? (
          <p
            id={mobileHintId}
            className={cn('m-0 flex items-start gap-1.5 py-2 text-sm', mobileHint === 'mobile_invalid' ? 'font-medium text-status-danger' : 'text-copy')}
            data-slot="quick-search-mobile-hint"
          >
            {mobileHint === 'mobile_invalid' ? <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" /> : <Info aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-quiet" />}
            <span>{mobileHint === 'mobile_invalid' ? PHONE.invalid : PHONE.incomplete}</span>
          </p>
        ) : null}
        {outcome.state === 'searching' ? <p className="m-0 py-2 text-sm text-quiet">Searching…</p> : null}
        {outcome.state === 'error' ? (
          <Notice tone="danger" role="alert" title="Search did not finish">
            <p>Nothing was changed. Your words are still in the box, so you can try again.</p>
            <div>
              <Button size="sm" onClick={() => void run(query)}>
                Try again
              </Button>
            </div>
          </Notice>
        ) : null}
        {outcome.state === 'rate_limited' ? (
          <Notice tone="info">
            <p>{PHONE.rateLimited(outcome.minutes)}</p>
          </Notice>
        ) : null}
        {outcome.state === 'done' ? (
          <>
            {outcome.notes.map((note) => (
              <Notice key={note} tone="info" className="mb-2">
                <p>{note}</p>
              </Notice>
            ))}
            {byPhone && outcome.leadsUnchecked ? (
              <Notice tone="info" className="mb-2">
                <p>{PHONE.leadsUnavailable}</p>
              </Notice>
            ) : null}
            {byPhone && hits.length > 0 ? (
              <p className="m-0 flex items-center gap-1.5 pb-1 text-sm text-quiet" data-slot="quick-search-matched-by">
                <Smartphone aria-hidden="true" className="size-4 shrink-0" />
                <span>{PHONE.matched}</span>
              </p>
            ) : null}
            {!byPhone && !outcome.titlesSearched && hits.length > 0 ? <p className="m-0 pb-1 text-sm text-quiet">{SEARCH_TEXT.referencesOnly(outcome.query)}</p> : null}
            {hits.length === 0 ? (
              <div className="py-2" data-slot="quick-search-empty">
                {byPhone ? (
                  <>
                    <p className="m-0 font-semibold text-ink">{PHONE.noResultsTitleFind}</p>
                    <p className="m-0 mt-1 text-sm text-quiet">{PHONE.noResultsBody}</p>
                  </>
                ) : (
                  <>
                    <p className="m-0 font-semibold text-ink">{`Nothing you can see matches “${outcome.query}”.`}</p>
                    <p className="m-0 mt-1 text-sm text-quiet">
                      {outcome.titlesSearched
                        ? 'Search checks the reference, Bitrix number and customer and trip only. Check the spelling, or find it in Bitrix.'
                        : `${SEARCH_TEXT.referencesOnly(outcome.query)} Check the reference, or find it in Bitrix.`}
                    </p>
                  </>
                )}
              </div>
            ) : null}
          </>
        ) : null}
        <div id={listId} role="listbox" aria-label="Matches" className="empty:hidden">
          {group('deal', 'Deals')}
          {group('lead', 'Leads')}
        </div>
        {moreShown && outcome.state === 'done' ? (
          <p className="m-0 mt-2 text-sm text-quiet">
            {outcome.moreDeals && outcome.moreLeads
              ? 'More Deals and Leads match. Search the Deals or Leads list to see all of them.'
              : outcome.moreDeals
                ? 'More Deals match. Search the Deals list to see all of them.'
                : 'More Leads match. Search the Leads list to see all of them.'}
          </p>
        ) : null}
      </div>
    </DialogContent>
  );
}
