'use client';

import { Plus } from 'lucide-react';
import Link from 'next/link';
import { useActionState, useId, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { HandForm, useSavedKey } from '@/components/hand-form';
import { Button } from '@/components/ui/button';
import { Drawer, DrawerBody, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle, DrawerTrigger } from '@/components/ui/drawer';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { MoneyInput } from '@/components/ui/money-input';
import { Notice } from '@/components/ui/notice';
import { Input } from '@/components/ui/input';
import { SearchCombobox } from '@/components/ui/search-combobox';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { formatPaise } from '@/modules/deals/dto';
import { paiseToRupeesInput } from '@/modules/fulfilment/forms';
import { type NightCounts, PU2_TEXT, QUOTE_FIELD_TEXT, type SupplierChoice } from '@/modules/procurement/contracts';
import { formatEmailRupees } from '@/modules/procurement/email-draft';
import { PFIELD } from '@/modules/procurement/forms';
import {
  DOCUMENT_KIND_LABEL,
  SM_FIELD,
  SUPPLIER_MONEY_FILE_HINT,
  SUPPLIER_MONEY_MIME,
  SUPPLIER_MONEY_UNKNOWN_OUTCOME_TEXT,
  type SupplierDocumentKind,
} from '@/modules/supplier-money/contracts';
import { guard, Hidden, ResultLine, Submit, useRequestId, type DecisionAction, type UiResult } from '../accounts/supplier-forms';
import type { CatalogueHotelOption, CatalogueHotelSearch, QuoteCatalogueHotel } from '../suppliers/types';
import { canUsePerNight, paiseToRupeesText, rupeesToPaise, stayBreakdownText, stayTotalPaise } from './purchase-vm';
import { SupplierPicker, type SupplierPickValue } from './supplier-picker';
import { OfferContractBlock, type RawRateLookupAction } from '@/views/rate-contracts/offer-block';

/*
 * Client forms of the Purchase Work and Files tabs (Purchase build, Track C).
 * Every action arrives as a prop: the route passes the real server action,
 * the preview gallery a stub. One request id per form, renewed only after a
 * confirmed success. Refusals keep what was typed.
 */

const ACCEPT = SUPPLIER_MONEY_MIME.join(',');

// ---------------------------------------------------------------------------
// Rates
// ---------------------------------------------------------------------------

/** Group ids of the suppliers who sell the hotel offered: the booked catalogue hotel's sellers, in the given list. */
function sellerIdsFor(catalogue: QuoteCatalogueHotel | null | undefined, hotelId: string, suppliers: readonly SupplierChoice[]): string[] {
  if (!catalogue || !hotelId || hotelId !== catalogue.catalogueHotelId) return [];
  const known = new Set(suppliers.map((s) => s.supplierId));
  return catalogue.hotelSuppliers.map((h) => h.supplierId).filter((id) => known.has(id));
}

/** Preselection (PU2 5.1): the first "Sell this hotel" supplier; else the only supplier; else nothing. */
export function initialRatePick(firstIds: readonly string[], suppliers: readonly SupplierChoice[]): SupplierPickValue {
  const first = firstIds[0];
  if (first) return { supplierId: first };
  return suppliers.length === 1 ? { supplierId: suppliers[0]!.supplierId } : null;
}

type RateProblem = 'supplier' | 'room' | 'extraBed' | 'noBed' | 'amount';

/** Which form field a refusal from the server names (PU2 5.6), when it names one. */
function refusedRateField(field: string | undefined): RateProblem | null {
  switch (field) {
    case 'supplierId':
    case 'supplierHotelId':
      return 'supplier';
    case 'roomNightPaise':
      return 'room';
    case 'extraBedNightPaise':
      return 'extraBed';
    case 'noBedNightPaise':
      return 'noBed';
    default:
      return null;
  }
}

/**
 * "Add rate" (PU2, items 14 and 16): "Supplier or hotel" (one type-ahead over
 * every supplier that is not flight-only and, on a hotel task, the hotel
 * list; a hotel without a supplier record gets one when the rate is saved),
 * then, on a hotel task with rooms and dates, three per-night rates and the
 * worked-out "Total for the stay" (or "The hotel gave one amount": the
 * whole-stay amount), and a short note. Values of the hidden mode stay in
 * state and are not sent. Refusals keep what was typed.
 */
export function AddRateForm({
  taskId,
  action,
  suppliers,
  serviceName,
  hotel,
  catalogue,
  searchHotels,
  contract,
  stayCounts,
}: {
  /**
   * Accounts phase 3 (contract 9.2, 9.3 E9, screen 15.9): the contract rate block for a hotel offer from
   * the hotel list. Absent or `enabled: false` = the form is exactly as before.
   */
  contract?: { enabled: boolean; rawLookup: RawRateLookupAction; stay: { checkIn: string; checkOut: string; rooms: number } } | null;
  taskId: string;
  action: DecisionAction;
  suppliers: SupplierChoice[];
  /** Hotel name (hotel) or the service title: the offer is for this service. */
  serviceName: string;
  /** Kept for callers; PU2 reads the counts from stayCounts. */
  rooms?: number;
  nights?: number;
  hotel: boolean;
  /**
   * Accounts phase 2 (contract 13.4): the booking's catalogue hotel and the suppliers who sell it
   * (purchase_workspace). The hotel defaults to it and its suppliers are listed first.
   */
  catalogue?: QuoteCatalogueHotel | null;
  /** Hotel list type-ahead (another catalogue hotel may be chosen; free text stays allowed). */
  searchHotels?: CatalogueHotelSearch | null;
  /** PU2: the booking's counts (purchase_workspace stayCounts); per-night rates need at least 1 room and 1 night. */
  stayCounts?: NightCounts | null;
}) {
  const [state, run] = useActionState((prev: UiResult | null, fd: FormData) => guard(action)(prev as never, fd), null);
  const requestId = useRequestId(state);
  const base = useId();
  const T = PU2_TEXT;
  const picker = hotel && (!!catalogue || !!searchHotels);
  const defaultHotelText = catalogue?.catalogueHotelName ?? serviceName;
  const defaultHotelId = catalogue?.catalogueHotelId ?? '';
  const [hotelText, setHotelText] = useState(defaultHotelText);
  const [hotelId, setHotelId] = useState(defaultHotelId);
  const firstIdsKey = sellerIdsFor(catalogue, hotelId, suppliers).join(',');
  const firstIds = useMemo(() => (firstIdsKey ? firstIdsKey.split(',') : []), [firstIdsKey]);
  const hotelSearch = hotel ? (searchHotels ?? null) : null;
  const [pick, setPick] = useState<SupplierPickValue>(() => initialRatePick(firstIds, suppliers));
  const [pickedHotel, setPickedHotel] = useState<CatalogueHotelOption | null>(null);
  const counts = hotel && canUsePerNight(stayCounts) ? stayCounts : null;
  const [mode, setMode] = useState<'night' | 'lump'>(counts ? 'night' : 'lump');
  const perNight = mode === 'night' && counts !== null;
  const [room, setRoom] = useState('');
  const [extraBed, setExtraBed] = useState('');
  const [noBed, setNoBed] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [problems, setProblems] = useState<Partial<Record<RateProblem, string>>>({});
  // What was submitted, to tell a supplier record made from a hotel now (PU2 5.1 success line).
  const [submitted, setSubmitted] = useState<{ hotelName: string; knownIds: Set<string> } | null>(null);
  const [seen, setSeen] = useState(state);
  if (state !== seen) {
    setSeen(state);
    if (state?.ok) {
      setRoom('');
      setExtraBed('');
      setNoBed('');
      setAmount('');
      setNote('');
      setProblems({});
      const data = state.data as { supplierId?: string | null } | undefined;
      if (data?.supplierId) {
        setPick({ supplierId: data.supplierId });
        setPickedHotel(null);
      }
    }
  }

  const total = counts ? stayTotalPaise({ roomRupees: room, extraBedRupees: extraBed, noBedRupees: noBed }, counts) : null;
  const totalRupees = total?.ok ? paiseToRupeesText(total.paise) : '';
  const breakdown = counts ? stayBreakdownText({ roomRupees: room, extraBedRupees: extraBed, noBedRupees: noBed }, counts) : null;
  // The supplier the contract block compares against (a hotel pick has no supplier record yet).
  const supplierIdForContract = pick && 'supplierId' in pick ? pick.supplierId : '';

  // A hotel can be picked on a hotel task even when no supplier exists yet.
  if (suppliers.length === 0 && !(hotel && hotelSearch)) {
    return (
      <Notice tone="info">
        <p>
          No active supplier for this service yet. <Link href={T.addSupplierHref}>{T.addSupplierLink}</Link> first, then come back.
        </p>
      </Notice>
    );
  }

  const refused = state && !state.ok ? refusedRateField((state as { field?: string }).field) : null;
  const problemOf = (k: RateProblem): string | undefined => problems[k] ?? (refused === k && state && !state.ok ? state.message : undefined);
  const fid = (k: RateProblem) => `${base}-${k}`;
  // The link that was clicked unmounts with the mode it belongs to: render the
  // other mode now and move focus to its first field, so focus never drops to the page.
  const switchMode = (next: 'night' | 'lump') => {
    flushSync(() => setMode(next));
    document.getElementById(fid(next === 'night' ? 'room' : 'amount'))?.focus();
  };

  const check = (): Partial<Record<RateProblem, string>> => {
    const p: Partial<Record<RateProblem, string>> = {};
    if (!pick) p.supplier = T.pickRequired;
    if (perNight && counts) {
      const t = stayTotalPaise({ roomRupees: room, extraBedRupees: extraBed, noBedRupees: noBed }, counts);
      if (!t.ok) {
        if (t.field === 'room' || t.field === 'total') p.room = T.roomRequired;
        else if (t.field === 'extraBed') p.extraBed = counts.extraBeds > 0 ? T.extraBedRequired(counts.extraBeds) : QUOTE_FIELD_TEXT.extraBedNightPaise;
        else p.noBed = counts.childrenWithoutBed > 0 ? T.noBedRequired(counts.childrenWithoutBed) : QUOTE_FIELD_TEXT.noBedNightPaise;
      }
    } else if (!rupeesToPaise(amount)) {
      p.amount = 'Enter the supplier’s amount in rupees, for example 42000.';
    }
    return p;
  };

  const hiddenSupplier: Record<string, string> = pick ? ('supplierId' in pick ? { [PFIELD.supplierId]: pick.supplierId } : { [PFIELD.supplierHotelId]: pick.hotelId }) : {};
  const hiddenBase: Record<string, string> = picker
    ? { [PFIELD.taskId]: taskId, [PFIELD.requestId]: requestId, [PFIELD.catalogueHotelId]: hotelId }
    : { [PFIELD.taskId]: taskId, [PFIELD.requestId]: requestId, [PFIELD.hotelName]: serviceName };
  const created =
    state?.ok && submitted && (state.data as { fromHotel?: boolean; supplierId?: string | null } | undefined)?.fromHotel
      ? (() => {
          const id = (state.data as { supplierId?: string | null }).supplierId;
          return id && !submitted.knownIds.has(id) ? submitted.hotelName : null;
        })()
      : null;
  const shownState: UiResult | null = created && state?.ok ? { ...state, message: T.supplierCreated(created) } : state;

  const supplierLabel = hotel ? T.pickerLabelHotel : T.pickerLabel;
  const supplierHint = hotel ? T.pickerHintHotel : undefined;
  const extraCount = counts?.extraBeds ?? 0;
  const noBedCount = counts?.childrenWithoutBed ?? 0;

  return (
    <HandForm
      action={run}
      noValidate
      aria-label="Add a rate"
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        const p = check();
        setProblems(p);
        const order: RateProblem[] = ['supplier', 'room', 'extraBed', 'noBed', 'amount'];
        const first = order.find((k) => p[k]);
        if (first) {
          e.preventDefault();
          document.getElementById(fid(first))?.focus();
          return;
        }
        setSubmitted({
          hotelName: pickedHotel?.name ?? '',
          knownIds: new Set(suppliers.map((s) => s.supplierId)),
        });
      }}
      onKeyDown={(e) => {
        // Enter in the type-ahead picks an option; it never submits the form.
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement && e.target.getAttribute('role') === 'combobox') e.preventDefault();
      }}
    >
      <ResultLine state={shownState} />
      <Hidden fields={{ ...hiddenBase, ...hiddenSupplier, ...(perNight ? { [PFIELD.quotedCostRupees]: totalRupees } : {}) }} />
      {picker ? (
        <Field
          htmlFor={`${base}-hotel`}
          label="Hotel offered"
          hint={hotelId ? (catalogue && hotelId === catalogue.catalogueHotelId ? 'The hotel Sales booked, from the hotel list.' : 'Chosen from the hotel list.') : 'Not from the hotel list: typed by hand.'}
        >
          {searchHotels ? (
            <SearchCombobox<CatalogueHotelOption>
              id={`${base}-hotel`}
              name={PFIELD.hotelName}
              value={hotelText}
              placeholder="Type 2 letters to search"
              onValueChange={(x) => {
                setHotelText(x);
                setHotelId('');
              }}
              search={searchHotels}
              keyOf={(h) => h.hotelId}
              textOf={(h) => [h.name, h.city, h.area, h.category].filter(Boolean).join(', ')}
              renderOption={(h) => (
                <>
                  <span className="font-semibold text-ink">{h.name}</span>
                  <span className="text-sm text-quiet">{[h.city, h.area, h.category].filter(Boolean).join(' · ')}</span>
                </>
              )}
              onPick={(h) => {
                setHotelText(h.name);
                setHotelId(h.hotelId);
              }}
              noMatchText="Not in the hotel list. Keep typing the name."
              maxLength={200}
              aria-describedby={`${base}-hotel-hint`}
            />
          ) : (
            <Input id={`${base}-hotel`} name={PFIELD.hotelName} value={hotelText} onChange={(e) => { setHotelText(e.target.value); setHotelId(e.target.value === catalogue?.catalogueHotelName ? (catalogue?.catalogueHotelId ?? '') : ''); }} maxLength={200} required aria-describedby={`${base}-hotel-hint`} />
          )}
        </Field>
      ) : null}
      <Field htmlFor={fid('supplier')} label={supplierLabel} hint={supplierHint} error={problemOf('supplier')}>
        <SupplierPicker
          id={fid('supplier')}
          suppliers={suppliers}
          firstIds={firstIds}
          searchHotels={hotelSearch}
          value={pick}
          onChange={(value, picked) => {
            setPick(value);
            setPickedHotel(picked ?? null);
            if (problems.supplier) setProblems((p) => ({ ...p, supplier: undefined }));
            // Picking a hotel also fills "Hotel offered" while it still shows the booked hotel.
            if (picked && picker && hotelId === defaultHotelId && hotelText === defaultHotelText) {
              setHotelText(picked.name);
              setHotelId(picked.hotelId);
            }
          }}
          invalid={!!problemOf('supplier')}
          aria-describedby={fieldDescribedBy(fid('supplier'), { hint: supplierHint, error: problemOf('supplier') })}
        />
      </Field>
      {perNight && counts ? (
        <>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <Field htmlFor={fid('room')} label={T.roomLabel} hint={T.roomHint(counts.rooms, counts.nights)} error={problemOf('room')}>
              <MoneyInput
                id={fid('room')}
                name={PFIELD.roomNightRupees}
                value={room}
                onChange={(e) => setRoom(e.target.value)}
                invalid={!!problemOf('room')}
                aria-required="true"
                aria-describedby={fieldDescribedBy(fid('room'), { hint: true, error: problemOf('room') })}
              />
            </Field>
            <Field htmlFor={fid('extraBed')} label={T.extraBedLabel} optional={extraCount === 0} hint={T.extraBedHint(extraCount)} error={problemOf('extraBed')}>
              <MoneyInput
                id={fid('extraBed')}
                name={PFIELD.extraBedNightRupees}
                value={extraBed}
                onChange={(e) => setExtraBed(e.target.value)}
                invalid={!!problemOf('extraBed')}
                aria-required={extraCount > 0 ? 'true' : undefined}
                aria-describedby={fieldDescribedBy(fid('extraBed'), { hint: true, error: problemOf('extraBed') })}
              />
            </Field>
            <Field htmlFor={fid('noBed')} label={T.noBedLabel} optional={noBedCount === 0} hint={T.noBedHint(noBedCount)} error={problemOf('noBed')}>
              <MoneyInput
                id={fid('noBed')}
                name={PFIELD.noBedNightRupees}
                value={noBed}
                onChange={(e) => setNoBed(e.target.value)}
                invalid={!!problemOf('noBed')}
                aria-required={noBedCount > 0 ? 'true' : undefined}
                aria-describedby={fieldDescribedBy(fid('noBed'), { hint: true, error: problemOf('noBed') })}
              />
            </Field>
          </div>
          <div role="status" aria-live="polite" className="flex flex-col gap-0.5 rounded-control border border-line bg-wash px-3 py-2">
            {total?.ok ? (
              <>
                <p className="m-0 font-semibold text-ink">{T.totalLine(formatEmailRupees(total.paise.toString()))}</p>
                {breakdown ? <p className="m-0 text-sm text-quiet">{breakdown}</p> : null}
              </>
            ) : (
              <p className="m-0 text-copy">{T.totalIncomplete}</p>
            )}
          </div>
          <div>
            <Button type="button" variant="link" onClick={() => switchMode('lump')}>
              {T.lumpLink}
            </Button>
          </div>
        </>
      ) : (
        <>
          {hotel && !counts ? (
            <Notice tone="info">
              <p>{T.noCountsNotice}</p>
            </Notice>
          ) : null}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
            <Field
              htmlFor={fid('amount')}
              label={hotel ? T.lumpLabel : 'Amount for the service (₹)'}
              hint={hotel ? T.lumpHint : undefined}
              error={problemOf('amount')}
            >
              <MoneyInput
                id={fid('amount')}
                name={PFIELD.quotedCostRupees}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                invalid={!!problemOf('amount')}
                aria-describedby={fieldDescribedBy(fid('amount'), { hint: hotel, error: problemOf('amount') })}
              />
            </Field>
          </div>
          {counts ? (
            <div>
              <Button type="button" variant="link" onClick={() => switchMode('night')}>
                {T.perNightLink}
              </Button>
            </div>
          ) : null}
        </>
      )}
      {hotel && contract?.enabled ? (
        <OfferContractBlock
          enabled
          rawLookup={contract.rawLookup}
          taskId={taskId}
          supplierId={supplierIdForContract}
          hotelId={hotelId}
          hotelName={hotelId ? hotelText : null}
          stay={contract.stay}
          quotedRupees={perNight ? totalRupees : amount}
          reasonError={state && !state.ok && (state as { field?: string }).field === 'contractDeviationReason' ? state.message : null}
        />
      ) : null}
      <Field htmlFor={`${base}-note`} label="Note" optional hint="For example: “Revised after our call” or “Includes the gala dinner”.">
        <Input id={`${base}-note`} name={PFIELD.quoteNote} value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} aria-describedby={`${base}-note-hint`} />
      </Field>
      <div>
        <Submit label="Add rate" pendingLabel="Adding…" variant="secondary" />
      </div>
    </HandForm>
  );
}

/** "Use as final rate": a new agreed cost version at this rate's amount (append-only). */
export function UseFinalRateForm({
  taskId,
  quoteId,
  amountPaise,
  latestVersionNo,
  supplierName,
  action,
}: {
  taskId: string;
  quoteId: string;
  amountPaise: string;
  latestVersionNo: number;
  supplierName: string;
  action: DecisionAction;
}) {
  const [state, run] = useActionState((prev: UiResult | null, fd: FormData) => guard(action)(prev as never, fd), null);
  const requestId = useRequestId(state);
  return (
    <HandForm action={run} noValidate aria-label={`Use the ${supplierName} rate as the final rate`} className="flex flex-col gap-2">
      <Hidden
        fields={{
          [PFIELD.taskId]: taskId,
          [PFIELD.quoteId]: quoteId,
          [PFIELD.amountRupees]: paiseToRupeesInput(amountPaise),
          [PFIELD.expectedVersionNo]: latestVersionNo,
          [PFIELD.requestId]: requestId,
        }}
      />
      <div>
        <Submit label="Use as final rate" pendingLabel="Saving…" variant="secondary" />
      </div>
      {state && !state.ok ? <ResultLine state={state} /> : null}
    </HandForm>
  );
}

// ---------------------------------------------------------------------------
// Supplier invoice or credit note (Files tab)
// ---------------------------------------------------------------------------

export function SupplierDocumentDrawer({
  taskId,
  action,
  uploadAction,
  triggerVariant = 'secondary',
  invoices = [],
  linkAction,
}: {
  taskId: string;
  action: DecisionAction;
  /** B's supplier-money file upload (kind invoice or credit_note): runs first and returns the evidence id. */
  uploadAction: DecisionAction;
  triggerVariant?: 'primary' | 'secondary';
  /**
   * Accounts phase (contract 6.2.2): invoices of this task (not returned) a credit note can be for.
   * The credit note form offers them as a choice ("creditsDocumentId"), so nothing is typed twice.
   */
  invoices?: Array<{ id: string; label: string }>;
  /**
   * Accounts phase (contract 7.3 S1): when the upload is refused as a duplicate and the database names the
   * existing bill, offer "Link the existing bill to this task" instead (nothing is typed again).
   */
  linkAction?: DecisionAction;
}) {
  const base = useId();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<SupplierDocumentKind>('invoice');
  const [gst, setGst] = useState(true);
  const [evidence, setEvidence] = useState<{ id: string; kind: SupplierDocumentKind } | null>(null);
  const [uploadRequestId, setUploadRequestId] = useState(() => crypto.randomUUID());
  const [state, run] = useActionState(async (prev: UiResult | null, fd: FormData): Promise<UiResult> => {
    let evidenceId = evidence && evidence.kind === kind ? evidence.id : null;
    if (!evidenceId) {
      const file = fd.get(SM_FIELD.file);
      if (!(file instanceof File) || file.size === 0) return { ok: false, code: 'invalid_input', message: 'Choose the document file first.' };
      const up = new FormData();
      up.set(SM_FIELD.taskId, taskId);
      up.set(SM_FIELD.kind, kind);
      up.set(SM_FIELD.file, file);
      up.set(SM_FIELD.requestId, uploadRequestId);
      const uploaded = await guard(uploadAction)(prev as never, up);
      if (!uploaded.ok) return uploaded;
      evidenceId = (uploaded as { data?: { evidenceId?: string } }).data?.evidenceId ?? null;
      if (!evidenceId) return { ok: false, code: 'unexpected', message: SUPPLIER_MONEY_UNKNOWN_OUTCOME_TEXT };
      setEvidence({ id: evidenceId, kind });
    }
    fd.delete(SM_FIELD.file);
    fd.set(SM_FIELD.evidenceId, evidenceId);
    const result = await guard(action)(prev as never, fd);
    if (result.ok) {
      setEvidence(null);
      setUploadRequestId(crypto.randomUUID());
    }
    return result;
  }, null);
  const requestId = useRequestId(state);
  const savedKey = useSavedKey(state && state.ok ? state : null);
  const f = (n: string) => `${base}-${n}`;
  const existingId = state && !state.ok ? ((state as { existingDocumentId?: unknown }).existingDocumentId as string | undefined) : undefined;
  const [linked, setLinked] = useState<UiResult | null>(null);
  return (
    <Drawer open={open} onOpenChange={setOpen}>
      <DrawerTrigger asChild>
        <Button variant={triggerVariant}>
          <Plus aria-hidden="true" />
          Upload invoice or credit note
        </Button>
      </DrawerTrigger>
      <DrawerContent className="w-[min(32rem,100vw)] max-sm:rounded-none" closeLabel="Close without uploading">
        <DrawerHeader>
          <DrawerTitle className="m-0 text-lg font-semibold text-ink">Upload a supplier invoice or credit note</DrawerTitle>
          <DrawerDescription className="m-0 text-sm text-quiet">Kept with this task’s files.</DrawerDescription>
        </DrawerHeader>
        <DrawerBody>
          {linked?.ok ? (
            <div className="flex flex-col gap-3">
              <ResultLine state={linked} />
              <div>
                <Button variant="secondary" onClick={() => setOpen(false)}>
                  Close
                </Button>
              </div>
            </div>
          ) : state?.ok ? (
            <div className="flex flex-col gap-3">
              <ResultLine state={state} />
              <div>
                <Button variant="secondary" onClick={() => setOpen(false)}>
                  Close
                </Button>
              </div>
            </div>
          ) : (
            <HandForm action={run} noValidate aria-label="Upload a supplier document" className="flex flex-col gap-4" encType="multipart/form-data">
              <ResultLine state={state} />
              {existingId && linkAction ? <LinkExistingBill documentId={existingId} taskId={taskId} action={linkAction} onDone={setLinked} /> : null}
              <Hidden fields={{ [SM_FIELD.taskId]: taskId, [SM_FIELD.requestId]: requestId, [SM_FIELD.gstIncluded]: gst ? 'true' : 'false' }} />
              <Field htmlFor={f('kind')} label="What is it?">
                <Select id={f('kind')} name={SM_FIELD.kind} value={kind} onChange={(e) => setKind(e.target.value as SupplierDocumentKind)}>
                  {(Object.keys(DOCUMENT_KIND_LABEL) as SupplierDocumentKind[]).map((k) => (
                    <option key={k} value={k}>
                      {DOCUMENT_KIND_LABEL[k]}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field htmlFor={f('number')} label={kind === 'invoice' ? 'Invoice number' : 'Credit note number'}>
                  <Input id={f('number')} name={SM_FIELD.number} maxLength={60} required autoComplete="off" />
                </Field>
                <Field htmlFor={f('date')} label="Date on the document">
                  <Input id={f('date')} name={SM_FIELD.docDate} type="date" required />
                </Field>
                <Field htmlFor={f('total')} label="Total (₹)">
                  <MoneyInput id={f('total')} name={SM_FIELD.totalRupees} required />
                </Field>
              </div>
              {kind === 'credit_note' && invoices.length > 0 ? (
                <Field htmlFor={f('credits')} label="Credit note for invoice" optional hint="Choose the invoice this credit note reduces. Accounts can add it later too.">
                  <Select id={f('credits')} name={SM_FIELD.creditsDocumentId} defaultValue="" aria-describedby={`${f('credits')}-hint`}>
                    <option value="">Not sure / not listed</option>
                    {invoices.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              <label className="flex items-start gap-2 font-medium text-ink">
                <input type="checkbox" className="mt-1.5 size-4" checked={gst} onChange={(e) => setGst(e.target.checked)} />
                The total includes GST
              </label>
              {evidence && evidence.kind === kind ? (
                <Notice tone="success" role="status">
                  <p>File uploaded. Press “Upload document” again to finish.</p>
                </Notice>
              ) : (
                <Field htmlFor={f('file')} label="File" hint={SUPPLIER_MONEY_FILE_HINT}>
                  <input key={savedKey} id={f('file')} name={SM_FIELD.file} type="file" accept={ACCEPT} required aria-describedby={`${f('file')}-hint`} className="block w-full max-w-full text-base" />
                </Field>
              )}
              <div>
                <Submit label="Upload document" pendingLabel="Uploading…" />
              </div>
            </HandForm>
          )}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Trip cancellation: what the supplier keeps and refunds
// ---------------------------------------------------------------------------

export function CancellationChargeForm({
  taskId,
  expectedRevisionNo,
  committedCostPaise,
  defaults,
  action,
  uploadAction,
}: {
  taskId: string;
  /** 0 when no charge was entered yet. */
  expectedRevisionNo: number;
  committedCostPaise: string | null;
  defaults: { keepsPaise: string | null; refundPaise: string | null; note: string | null };
  action: DecisionAction;
  /** B's supplier-money upload (kind credit_note); optional credit note file. */
  uploadAction: DecisionAction;
}) {
  const base = useId();
  const [keeps, setKeeps] = useState(defaults.keepsPaise ? paiseToRupeesInput(defaults.keepsPaise) : '');
  const [refund, setRefund] = useState(defaults.refundPaise ? paiseToRupeesInput(defaults.refundPaise) : '');
  const [note, setNote] = useState(defaults.note ?? '');
  const [creditNoteId, setCreditNoteId] = useState<string | null>(null);
  const [uploadRequestId] = useState(() => crypto.randomUUID());
  const [state, run] = useActionState(async (prev: UiResult | null, fd: FormData): Promise<UiResult> => {
    let evidenceId = creditNoteId;
    const file = fd.get('file');
    if (!evidenceId && file instanceof File && file.size > 0) {
      const up = new FormData();
      up.set(SM_FIELD.taskId, taskId);
      up.set(SM_FIELD.kind, 'credit_note');
      up.set(SM_FIELD.file, file);
      up.set(SM_FIELD.requestId, uploadRequestId);
      const uploaded = await guard(uploadAction)(prev as never, up);
      if (!uploaded.ok) return uploaded;
      evidenceId = (uploaded as { data?: { evidenceId?: string } }).data?.evidenceId ?? null;
      if (evidenceId) setCreditNoteId(evidenceId);
    }
    fd.delete('file');
    if (evidenceId) fd.set('creditNoteEvidenceId', evidenceId);
    return guard(action)(prev as never, fd);
  }, null);
  const requestId = useRequestId(state);
  const keepsP = rupeesToPaise(keeps) ?? (keeps.trim() === '0' ? 0n : null);
  const refundP = rupeesToPaise(refund) ?? (refund.trim() === '0' ? 0n : null);
  let sumNote: string | null = null;
  if (committedCostPaise && keepsP !== null && refundP !== null) {
    const diff = BigInt(committedCostPaise) - (keepsP + refundP);
    if (diff !== 0n) sumNote = `Keeps plus refund is ${formatPaise((keepsP + refundP).toString())}; the agreed cost was ${formatPaise(committedCostPaise)}. Check the numbers or explain in the note.`;
  }
  return (
    <HandForm action={run} noValidate aria-label="Supplier cancellation charges" className="flex flex-col gap-3" encType="multipart/form-data">
      <ResultLine state={state} />
      <Hidden fields={{ taskId, expectedRevisionNo, requestId }} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field htmlFor={`${base}-keeps`} label="Supplier keeps (₹)" hint="Their cancellation charge.">
          <MoneyInput id={`${base}-keeps`} name="keepsRupees" value={keeps} onChange={(e) => setKeeps(e.target.value)} aria-describedby={`${base}-keeps-hint`} />
        </Field>
        <Field htmlFor={`${base}-refund`} label="Supplier refunds (₹)" hint="What comes back to the company.">
          <MoneyInput id={`${base}-refund`} name="refundRupees" value={refund} onChange={(e) => setRefund(e.target.value)} aria-describedby={`${base}-refund-hint`} />
        </Field>
      </div>
      {sumNote ? (
        <Notice tone="warning" role="status">
          <p>{sumNote}</p>
        </Notice>
      ) : null}
      <Field htmlFor={`${base}-note`} label="Note" optional>
        <Textarea id={`${base}-note`} name="note" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {creditNoteId ? (
        <p className="m-0 text-sm text-copy" role="status">
          Credit note uploaded.
        </p>
      ) : (
        <Field htmlFor={`${base}-file`} label="Supplier’s credit note" optional hint={SUPPLIER_MONEY_FILE_HINT}>
          <input id={`${base}-file`} name="file" type="file" accept={ACCEPT} aria-describedby={`${base}-file-hint`} className="block w-full max-w-full text-base" />
        </Field>
      )}
      <div>
        <Submit label={expectedRevisionNo > 0 ? 'Change charges' : 'Save charges'} pendingLabel="Saving…" variant="secondary" />
      </div>
    </HandForm>
  );
}

/** One press, no fields: "Send charges to the Manager", "Cancel request". */
export function OnePressForm({
  fields,
  action,
  label,
  pendingLabel,
  variant = 'secondary',
  formLabel,
}: {
  fields: Record<string, string | number>;
  action: DecisionAction;
  label: string;
  pendingLabel: string;
  variant?: 'primary' | 'secondary';
  formLabel: string;
}) {
  const [state, run] = useActionState((prev: UiResult | null, fd: FormData) => guard(action)(prev as never, fd), null);
  const requestId = useRequestId(state);
  return (
    <HandForm action={run} noValidate aria-label={formLabel} className="flex flex-col gap-2">
      <Hidden fields={{ ...fields, requestId }} />
      <div>
        <Submit label={label} pendingLabel={pendingLabel} variant={variant} />
      </div>
      {state ? <ResultLine state={state} /> : null}
    </HandForm>
  );
}

/**
 * Accounts phase (contract 7.3 S1, H11): the bill is already recorded (same supplier, number and financial
 * year), so link that bill to this task instead of uploading it again. The amount is not split.
 */
function LinkExistingBill({ documentId, taskId, action, onDone }: { documentId: string; taskId: string; action: DecisionAction; onDone: (r: UiResult) => void }) {
  const [state, run] = useActionState(async (_prev: UiResult | null, fd: FormData): Promise<UiResult> => {
    const r = await guard(action)(null as never, fd);
    if (r.ok) onDone(r);
    return r;
  }, null);
  const requestId = useRequestId(state);
  return (
    <div className="flex flex-col items-start gap-2 rounded-control border border-line bg-canvas px-3.5 py-3">
      <p className="m-0 text-sm text-copy">The same bill can count for this task too. Nothing is paid and the amount is not split.</p>
      {state && !state.ok ? <ResultLine state={state} /> : null}
      <HandForm action={run} aria-label="Link the existing bill to this task">
        <Hidden fields={{ documentId, taskId, requestId }} />
        <Submit label="Link the existing bill to this task" pendingLabel="Linking…" variant="secondary" />
      </HandForm>
    </div>
  );
}
