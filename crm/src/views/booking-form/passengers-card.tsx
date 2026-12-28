'use client';

import { CircleAlert, CircleCheck, Clock, MoreHorizontal, Paperclip, Trash2, TriangleAlert, Users } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/components/ui/cn';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { fieldDescribedBy } from '@/components/ui/field';
import { SaveStatus } from '@/components/ui/save-status';
import { BOOK_RELIABILITY_TEXT, ERROR_TEXT, ID_PROOF_TEXT, type BookTravellerView, type SavedTravellersRead, type TravellerType } from '@/modules/fulfilment/contracts';
import { adoptSavedNumbers, checkLostTravellersSave, renamesThatDetachProofs, travellerNameKey, travellersRetryStep, type TravellerAnswerRow } from '@/modules/fulfilment/passenger-slots';
import { PartNotLoadedNotice } from '../b11/book-views';
import { ID_PROOF_FIELD, SHOWN_NAME_FIELD, TRAVELLER_SEQ_FIELD, TRAVELLER_SEQ_MAX_FIELD } from '@/modules/fulfilment/b11-forms';
import { guard } from '../booking-forms';
import { idProofsDetachedByRename, travellerSeqHighWater } from '../b11/book-fields';
import { useSectionForm } from '../b11/draft-sync';
import { normaliseResult, type FieldRef, type UiResult } from '../b11/form-kit';
import type { B11Action, BookNowView } from '../b11/shapes';
import type { BookingFormActions } from './types';
import { cardStateOf, reasonRole, refusalReason, SaveRecovery, useAutosave, useCardLatest, useSaveQueue, type SendOutcome } from './autosave-queue';
import { useChangeMode } from './change-mode-context';
import { ConfirmDialog } from './confirm-dialog';
import { HiddenDraftInputs, editableOf, useShownRefusal } from './form-helpers';
import { useFormToast } from './form-toast';
import { IdProofDialog } from './id-proof-dialog';
import { PassengerDrawer, type PassengerRow } from './passenger-drawer';
import { displayRows, isRealPassenger, mergePassengerRows, overCount, passengersContent, postedTravellers, REMOVE_TRAVELLER_FIELD, type DisplayRow, type PartyCountsTyped } from './passenger-display';
import { CountPill, SectionCard } from './parts';

export { displayRows, isRealPassenger, overCount, type DisplayRow, type PartyCountsTyped };

/*
 * Step 1 · Passengers (Book now v2, owner-approved prototype paxCard). One
 * row per counted traveller (adults, then children, then infants), "N of M
 * named" and the save pill in the header. The rows save themselves (owner
 * answer 2): an empty slot is never saved, so a named row is stored as soon as
 * it is typed (an unnamed slot is listed under "Before you submit"). Each row
 * has "Attach ID proof" (private, with the customer's consent) and the
 * Details drawer. The footer says how many adults still need ID proof
 * (declutter, 3 December 2026: "2 adults still need ID proof. Type the name
 * first, then attach it."); the copy to the Deal is quiet unless it fails.
 * Lowering a count never removes a named or saved passenger: the card says
 * which type is over the count, and those rows keep a Remove button.
 */

export const TYPE_TEXT: Record<TravellerType, string> = { adult: 'Adult', child: 'Child', infant: 'Infant' };
const TYPE_PLURAL: Record<TravellerType, [string, string]> = { adult: ['adult', 'adults'], child: ['child', 'children'], infant: ['infant', 'infants'] };

export interface PassengerActions {
  saveTravellers: B11Action;
  saveIdentity: B11Action;
  uploadIdProof: B11Action;
  removeIdProof: B11Action;
  retryIdProofCopy?: B11Action;
  /** Booking reliability B1-4: reads the saved passengers (writes nothing). */
  readTravellers?: BookingFormActions['readTravellers'];
}

const plural = (n: number, t: TravellerType) => `${n} ${TYPE_PLURAL[t][n === 1 ? 0 : 1]}`;

type PaxValues = { travellers: PassengerRow[]; removed: number[] };

const cardOutcome = (card: NonNullable<SendOutcome['card']>): SendOutcome => ({ ok: false, code: 'unexpected', message: card.reason ?? '', card }) as SendOutcome;

const NOT_ON_SCREEN: UiResult = { ok: false, code: 'unexpected', message: '' } as UiResult;

/** The read after a lost answer: the saved passengers, "signed out", or null (could not check). */
async function readSaved(read: PassengerActions['readTravellers'], dealId: string): Promise<SavedTravellersRead | 'session' | null> {
  if (!read) return null;
  try {
    const r = await read(dealId);
    if (r.ok) return r.data;
    return r.code === 'session' ? 'session' : null;
  } catch {
    return null;
  }
}

/** Live ID proofs (uploading or stored) per saved passenger: a rename removes them (B1-9). */
const storedWithProofs = (travellers: readonly BookTravellerView[]) =>
  travellers.map((t) => ({ seq: t.seq, fullName: t.fullName, liveProofs: (t.idProofs ?? []).filter((p) => p.status === 'pending_upload' || p.status === 'stored').length }));

/** The saved passengers as rows, in saved order (the card's start values; the screen counts them until the card reports). */
export function savedPassengerRows(view: BookNowView): PassengerRow[] {
  return [...view.travellers]
    .sort((a, b) => a.seq - b.seq)
    .map((t) => ({ seq: t.seq, name: t.fullName, type: t.type, age: t.ageYears === null ? '' : String(t.ageYears), needs: t.specialNeeds ?? '', requests: [...(t.specialRequests ?? [])] }));
}

export function PassengersCard({
  view,
  actions,
  counts,
  onRows,
  copyApplies,
  idProofRequired = true,
}: {
  view: BookNowView;
  reloadHref?: string;
  actions: PassengerActions;
  /** The adult, child and infant counts of step 1 (the slots follow them). */
  counts: PartyCountsTyped;
  /** Passenger rows on screen (step 1 checks use what is on screen). Empty slots are left out. */
  onRows?: (rows: PassengerRow[], slots: number, firstBlank: number | null) => void;
  /** The ID-proof copy to the Bitrix Deal applies (BookingFormCore.idProofCopyApplies; lead ruling D5). */
  copyApplies: boolean;
  /** Accounts phase 0 (contract 5.1, 11.6): false on a flight-only booking (no adult ID proof needed). */
  idProofRequired?: boolean;
}) {
  const editable = editableOf(view);
  const toast = useFormToast();
  const queue = useSaveQueue();
  const router = useRouter();
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  });
  const [renameBase, setRenameBase] = useState<Pick<BookNowView, 'travellers'> | null>(null);
  const [detached, setDetached] = useState<Array<{ seq: number; fullName: string }>>([]);
  // Batch 1 release 2: in a change or a fix the accepted booking keeps its passengers and ID files until it is settled.
  const changeMode = useChangeMode();
  const revising = changeMode !== null ? 'change' : view.version?.revisesVersionId ? 'fix' : null;
  if (renameBase && renameBase.travellers !== view.travellers) {
    setDetached(idProofsDetachedByRename(renameBase, view));
    setRenameBase(null);
  }
  const f = useSectionForm({
    id: 'passengers',
    section: 'passengers',
    label: 'Passengers',
    order: 20,
    action: actions.saveTravellers,
    initial: { travellers: savedPassengerRows(view), removed: [] as number[] },
    versionBound: true,
    rowVersion: view.version?.rowVersion ?? 0,
    saveable: false,
    tracksDirty: true,
    // B1-4 (b): the saved list arriving while nothing is typed keeps every row in its place.
    merge: (current: PaxValues, incoming: PaxValues): PaxValues => ({ travellers: mergePassengerRows(current.travellers, incoming.travellers), removed: incoming.removed }),
    same: (a: PaxValues, b: PaxValues) => passengersContent(a) === passengersContent(b),
    onSuccess: (result, { submitted, adopt }) => {
      setDetached([]);
      setRenameBase({ travellers: viewRef.current.travellers });
      // B1-4 (a): the answer numbers every posted row by its posted position; the rows learn them now.
      const answer = result.ok ? (result.data as { travellers?: unknown } | undefined)?.travellers : undefined;
      if (Array.isArray(answer)) {
        const posted = postedTravellers(submitted.travellers);
        adopt((v) => ({ ...v, travellers: adoptSavedNumbers(v.travellers, posted, answer as TravellerAnswerRow[]) }));
      }
    },
  });
  const rows = f.values.travellers;
  const shown = displayRows(rows, counts);
  // The first row without a name, by its position on screen (1-based).
  const blankAt = shown.findIndex((d) => !d.row?.name.trim());
  const firstBlank = blankAt >= 0 ? blankAt + 1 : null;
  useEffect(() => {
    onRows?.(rows.filter(isRealPassenger), shown.length, firstBlank);
  }, [rows, onRows, shown.length, firstBlank]);
  const countsRef = useRef(counts);
  useEffect(() => {
    countsRef.current = counts;
  });
  const refusal = useShownRefusal(f, (name) => {
    const m = /^traveller(Name|Age|Needs|Requests)\[(\d+)\]$/.exec(name);
    if (!m) return undefined;
    const key = ({ Name: 'name', Age: 'age', Needs: 'needs', Requests: 'requests' } as const)[m[1] as 'Name'];
    const i = Number(m[2]);
    return (v: { travellers: PassengerRow[]; removed: number[] }) => displayRows(v.travellers, counts)[i]?.row?.[key];
  });
  const fields = refusal.fields;
  const refs: FieldRef[] = shown.flatMap((_, i) => [
    { field: `travellerName[${i}]`, id: `passengers-${i + 1}-name`, label: `Passenger ${i + 1}: full name as on the ID.` },
    { field: `travellerAge[${i}]`, id: `passengers-${i + 1}-details`, label: `Passenger ${i + 1}: age 0 to 17 (in Details).` },
    { field: `travellerNeeds[${i}]`, id: `passengers-${i + 1}-details`, label: `Passenger ${i + 1}: other requirements up to 500 characters (in Details).` },
    { field: `travellerRequests[${i}]`, id: `passengers-${i + 1}-details`, label: `Passenger ${i + 1}: choose the requests from the list (in Details).` },
  ]);
  const nameErr = (i: number) => (fields?.includes(`travellerName[${i}]`) ? refs.find((r) => r.field === `travellerName[${i}]`)!.label : null);
  const setRows = (fn: (x: PassengerRow[]) => PassengerRow[]) => f.setValues((s) => ({ ...s, travellers: fn(s.travellers) }));
  const removed = f.values.removed;

  /** Writes a row on screen; an empty slot first becomes a row (with the slots before it, so nothing moves). */
  const writeRow = (d: DisplayRow, patch: Partial<PassengerRow>) =>
    setRows((x) => {
      if (d.stateIndex !== null && x[d.stateIndex]) return x.map((r, j) => (j === d.stateIndex ? { ...r, ...patch } : r));
      const have = displayRows(x, countsRef.current).filter((r) => r.type === d.type && r.row !== null).length;
      const added: PassengerRow[] = [];
      for (let p = have; p <= d.pos; p += 1) added.push({ seq: null, name: '', type: d.type, age: '', needs: '', requests: [], key: `${d.type}-slot-${p}` });
      Object.assign(added[added.length - 1]!, patch);
      return [...x, ...added];
    });

  const formRef = useRef<HTMLFormElement | null>(null);
  const bindForm = f.bindForm;
  const setForm = useCallback(
    (el: HTMLFormElement | null) => {
      formRef.current = el;
      bindForm(el);
    },
    [bindForm],
  );
  const fRef = useRef(f);
  useEffect(() => {
    fRef.current = f;
  });

  /**
   * Batch 1 release 2: a Details save and an ID upload carry the name this
   * form holds for the passenger, so the database can refuse them when the
   * number holds someone else by then.
   */
  const nameShown = useCallback((formData: FormData, seqField: string) => {
    const seq = Number(formData.get(seqField));
    const name = fRef.current.values.travellers.find((t) => t.seq === seq)?.name.trim();
    if (name) formData.set(SHOWN_NAME_FIELD, name);
  }, []);
  const namedActions = useMemo<PassengerActions>(
    () => ({
      ...actions,
      saveIdentity: (prev, formData) => {
        nameShown(formData, 'seq');
        return actions.saveIdentity(prev, formData);
      },
      uploadIdProof: (prev, formData) => {
        nameShown(formData, ID_PROOF_FIELD.travellerSeq);
        return actions.uploadIdProof(prev, formData);
      },
    }),
    [actions, nameShown],
  );

  /**
   * B1-4 (c): a save whose answer was lost. One read (never a send) tells
   * what happened: stored → the numbers are adopted and the rows are saved
   * (W5); not stored → values stay with "Try again" (W6b); unclear → values
   * stay, nothing adopted (W6c). Runs inside the same queue job as the save.
   */
  const checkAfterLostAnswer = useCallback(
    async (lost: UiResult, posted: PaxValues, postedRowVersion: number): Promise<SendOutcome> => {
      const read = await readSaved(actions.readTravellers, viewRef.current.dealId);
      if (read === 'session') return { ...lost, card: cardStateOf({ ok: false, code: 'session', message: ERROR_TEXT.session }) };
      const rows = postedTravellers(posted.travellers);
      const check = checkLostTravellersSave({ posted: rows, removed: posted.removed, postedRowVersion, read });
      if (check.kind === 'stored' && read) {
        const answer: TravellerAnswerRow[] = check.seqs.map((seq, index) => ({ index, seq, fullName: rows[index]!.fullName, type: rows[index]!.type }));
        const found: UiResult = { ok: true, data: { rowVersion: read.rowVersion }, message: BOOK_RELIABILITY_TEXT.passengersFoundSaved };
        fRef.current.markSaved(posted, check.ownStep ? { from: postedRowVersion, to: read.rowVersion } : null, (v) => ({ ...v, travellers: adoptSavedNumbers(v.travellers, rows, answer) }), found);
        // The answer with the new page was lost too: read the page once (a read, not a save).
        router.refresh();
        return { ...found, card: { state: 'saved', reason: null, note: BOOK_RELIABILITY_TEXT.passengersFoundSaved } };
      }
      if (check.kind === 'not_stored') return { ...lost, card: { state: 'fix', reason: BOOK_RELIABILITY_TEXT.passengersNotStored, retry: true, paused: true } };
      return { ...lost, card: { state: 'fix', reason: BOOK_RELIABILITY_TEXT.passengersCheckUnclear, paused: true } };
    },
    [actions.readTravellers, router],
  );

  /** One passengers save (the caller holds the page queue). The passengers save has no request id. */
  const sendOnce = useCallback(async (): Promise<SendOutcome> => {
    const form = formRef.current;
    if (!form) return NOT_ON_SCREEN;
    const fd = new FormData(form);
    const r = await fRef.current.post(fd);
    if (r.ok || r.code !== 'unexpected' || ('offline' in r && r.offline)) return r;
    const posted = fRef.current.getSubmitted();
    if (!posted) return r;
    return checkAfterLostAnswer(r, posted, Number(fd.get('rowVersion')));
  }, [checkAfterLostAnswer]);

  /**
   * B1-4 (e): "Try again" on passengers always reads first, and sends only
   * when the post is not stored and the card's base is the stored version.
   */
  const retryPassengers = useCallback(async (): Promise<SendOutcome> => {
    const cur = fRef.current;
    const read = await readSaved(actions.readTravellers, viewRef.current.dealId);
    if (read === 'session') return cardOutcome(cardStateOf({ ok: false, code: 'session', message: ERROR_TEXT.session }));
    const rows = postedTravellers(cur.values.travellers);
    const check = checkLostTravellersSave({ posted: rows, removed: cur.values.removed, postedRowVersion: cur.base, read });
    const step = travellersRetryStep(check, cur.base, read);
    if (step === 'send') return sendOnce();
    if (step === 'adopt' && check.kind === 'stored' && read) {
      const answer: TravellerAnswerRow[] = check.seqs.map((seq, index) => ({ index, seq, fullName: rows[index]!.fullName, type: rows[index]!.type }));
      const found: UiResult = { ok: true, data: { rowVersion: read.rowVersion }, message: BOOK_RELIABILITY_TEXT.passengersFoundSaved };
      cur.markSaved(cur.values, check.ownStep ? { from: cur.base, to: read.rowVersion } : null, (v) => ({ ...v, travellers: adoptSavedNumbers(v.travellers, rows, answer) }), found);
      router.refresh();
      return { ...found, card: { state: 'saved', reason: null, note: BOOK_RELIABILITY_TEXT.passengersFoundSaved } };
    }
    if (step === 'conflict') return cardOutcome({ state: 'fix', reason: ERROR_TEXT.version_changed, conflict: true });
    return cardOutcome({ state: 'fix', reason: BOOK_RELIABILITY_TEXT.passengersCheckUnclear, paused: true });
  }, [actions.readTravellers, router, sendOnce]);

  // B1-9 (W12): ask before a save that renames a passenger with ID proofs (the rename removes them).
  const [renameAsk, setRenameAsk] = useState<{ renames: Array<{ seq: number; from: string; to: string }>; resolve: (go: boolean) => void } | null>(null);
  const confirmedRenames = useRef(new Map<number, string>());
  const confirmRename = useCallback((): Promise<boolean> => {
    const renames = renamesThatDetachProofs(fRef.current.values.travellers, storedWithProofs(viewRef.current.travellers)).filter((r) => confirmedRenames.current.get(r.seq) !== travellerNameKey(r.to));
    if (renames.length === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => setRenameAsk({ renames, resolve }));
  }, []);
  const answerRename = (go: boolean) => {
    const ask = renameAsk;
    if (!ask) return;
    setRenameAsk(null);
    if (go) for (const r of ask.renames) confirmedRenames.current.set(r.seq, travellerNameKey(r.to));
    // "Keep the old name": the stored name comes back and nothing is sent for it.
    else f.setValues((v) => ({ ...v, travellers: v.travellers.map((row) => ask.renames.find((x) => x.seq === row.seq) ? { ...row, name: ask.renames.find((x) => x.seq === row.seq)!.from } : row) }));
    ask.resolve(go);
  };

  const over = overCount(rows, counts);
  const save = useAutosave({
    key: 'passengers',
    values: f.values,
    dirty: f.dirty,
    enabled: editable,
    hasStored: view.travellers.length > 0,
    check: () => overCount(f.values.travellers, countsRef.current).map((o) => `${plural(o.named, o.type)} named, but the booking has ${o.booked}. Remove ${o.named - o.booked === 1 ? 'one' : o.named - o.booked}, or change the counts above.`),
    send: sendOnce,
    refs,
    confirm: confirmRename,
    retry: retryPassengers,
  });
  const latest = useCardLatest(f, save);

  // A save started by the drawer or by "Attach ID proof" runs after the edited row is on screen.
  const pendingSave = useRef<null | ((ok: boolean) => void)>(null);
  const [saveTick, setSaveTick] = useState(0);
  useEffect(() => {
    if (saveTick === 0 || !pendingSave.current) return;
    const done = pendingSave.current;
    pendingSave.current = null;
    void confirmRename().then((go) => {
      if (!go) {
        done(false);
        return;
      }
      void queue.run(sendOnce).then((r) => {
        // The card's line says what this save did (a lost answer, offline, signed out).
        save.settle(cardStateOf(r, refs));
        done(r.ok);
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per requested save, after the row is committed
  }, [saveTick]);
  const saveNow = () =>
    new Promise<boolean>((resolve) => {
      pendingSave.current = resolve;
      setSaveTick((n) => n + 1);
    });

  const [openKey, setOpenKey] = useState<string | null>(null);
  const [removeKey, setRemoveKey] = useState<string | null>(null);
  const [proofFor, setProofFor] = useState<number | null>(null);
  const [rowNote, setRowNote] = useState<{ key: string; text: string } | null>(null);
  const [proofWanted, setProofWanted] = useState<{ name: string; type: TravellerType; known: number[] } | null>(null);

  // "Attach ID proof" on a passenger saved just now: open the dialog once the refreshed list has them.
  const [seenTravellers, setSeenTravellers] = useState(view.travellers);
  if (proofWanted && seenTravellers !== view.travellers) {
    setSeenTravellers(view.travellers);
    const match = view.travellers
      .filter((t) => !proofWanted.known.includes(t.seq) && t.fullName.trim() === proofWanted.name && t.type === proofWanted.type)
      .sort((a, b) => b.seq - a.seq)[0];
    if (match) {
      setProofWanted(null);
      setProofFor(match.seq);
    }
  }

  const attachProof = async (d: DisplayRow) => {
    const row = d.row;
    const name = row?.name.trim() ?? '';
    if (!name) {
      toast('Enter the name first, then attach the ID proof.');
      return;
    }
    setRowNote(null);
    if (row && row.seq !== null && !f.dirty) {
      setProofFor(row.seq);
      return;
    }
    const known = view.travellers.map((t) => t.seq);
    const ok = await saveNow();
    if (!ok) {
      setRowNote({ key: d.key, text: 'The passengers were not saved, so the ID proof cannot be attached yet. The reason is shown under the card.' });
      return;
    }
    if (row && row.seq !== null) setProofFor(row.seq);
    else setProofWanted({ name, type: d.type, known });
  };

  const saved = new Map(view.travellers.map((t) => [t.seq, t]));
  const proofsVisible = Boolean(view.idProofLimits);
  const named = shown.filter((d) => d.row && d.row.name.trim()).length;
  const needId = shown.filter((d) => idProofRequired && d.type === 'adult' && proofsVisible && !((d.row?.seq != null ? saved.get(d.row.seq)?.idProofs : undefined) ?? []).some((p) => p.status === 'stored'));
  const openIndex = openKey !== null ? shown.findIndex((d) => d.key === openKey) : -1;
  const openRow = openIndex >= 0 ? shown[openIndex]! : null;
  const removeIndex = removeKey !== null ? shown.findIndex((d) => d.key === removeKey) : -1;
  const removing = removeIndex >= 0 ? shown[removeIndex]! : null;
  const proofTraveller: BookTravellerView | null = proofFor !== null ? (saved.get(proofFor) ?? null) : null;
  const noCounts = counts.adults === null;
  const reason = save.state === 'fix' ? save.reason : null;
  const copiesNotLoaded = proofsVisible && copyApplies && (view.partsNotLoaded ?? []).includes('idProofCopies');
  // Named rows save at once; the pill is honest ("Saved") and a warning names the travellers still unnamed.
  const unnamedCount = shown.filter((d) => !d.row?.name.trim()).length;
  // The first adult without ID proof: its "Attach ID proof" button once it has a name (and the button shows), else its name box.
  const firstNeedAt = needId.length > 0 ? shown.indexOf(needId[0]!) : -1;
  const firstNeedRow = firstNeedAt >= 0 ? shown[firstNeedAt]!.row : null;
  const firstNeedSaved = firstNeedRow && firstNeedRow.seq !== null ? saved.get(firstNeedRow.seq) : undefined;
  const firstNeedButton = firstNeedRow !== null && Boolean(firstNeedRow.name.trim()) && proofsVisible && editable && view.idProofCanEdit && (firstNeedSaved === undefined || firstNeedSaved.idProofs !== undefined);
  const idProofFocusTarget = firstNeedAt < 0 ? 'passengers-heading' : firstNeedButton ? `passengers-${firstNeedAt + 1}-idproof-open` : `passengers-${firstNeedAt + 1}-name`;
  // A type over its count: the rows past the count keep a Remove button (lead ruling).
  const overTypes = new Set(over.map((o) => o.type));
  const posOverCount = (d: DisplayRow) => overTypes.has(d.type) && d.pos >= ((d.type === 'adult' ? counts.adults : d.type === 'child' ? counts.children : counts.infants) ?? 0);

  if (noCounts) {
    return (
      <SectionCard id="passengers" title="Passengers" icon={Users}>
        <p className="m-0 p-5 text-quiet max-sm:p-4">Set how many adults, children and infants travel. A row appears for each one.</p>
      </SectionCard>
    );
  }
  return (
    <SectionCard
      id="passengers"
      title={
        <>
          Passengers <CountPill n={shown.length} noun={['passenger', 'passengers']} />
        </>
      }
      icon={Users}
      action={
        <span className="flex flex-wrap items-center gap-2.5">
          <span id="bf-pax-named" className="text-sm text-quiet" aria-live="polite">
            {named} of {shown.length} named
          </span>
          <SaveStatus id="pill-passengers" state={save.state} reason={save.reason} label="Passengers" />
        </span>
      }
    >
      <form id="passengers-form" ref={setForm} onSubmit={(e) => e.preventDefault()} noValidate aria-labelledby="passengers-heading">
        <HiddenDraftInputs view={view} base={f.base} result={f.state} extra={{ [TRAVELLER_SEQ_MAX_FIELD]: travellerSeqHighWater(view) }} />
        {removed.map((seq) => (
          <input key={seq} type="hidden" name={REMOVE_TRAVELLER_FIELD} value={seq} />
        ))}
        {detached.length > 0 ? (
          <div className="px-5 pt-4 max-sm:px-4">
            <Notice tone="warning" role="status">
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {detached.map((d) => (
                  <li key={d.seq}>{(revising ? ID_PROOF_TEXT.replacedWhenApproved : ID_PROOF_TEXT.detachedOnRename).replace('{name}', d.fullName || `passenger ${d.seq}`)}</li>
                ))}
              </ul>
            </Notice>
          </div>
        ) : null}
        {over.length > 0 ? (
          <div className="px-5 pt-4 max-sm:px-4">
            <Notice tone="warning" role="status" title="More passengers than the counts">
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {over.map((o) => (
                  <li key={o.type}>
                    {plural(o.named, o.type)} named, but the booking has {o.booked}. Remove {o.named - o.booked === 1 ? 'one' : o.named - o.booked}, or change the counts above.
                  </li>
                ))}
              </ul>
              <p>Nobody is removed unless you choose.</p>
            </Notice>
          </div>
        ) : null}
        {/* "Before you submit" focus ids (contract section 7): aliases for the first unnamed passenger and the first adult without ID proof. */}
        <span id="bf-focus-passenger-name" data-focus-target={blankAt >= 0 ? `passengers-${blankAt + 1}-name` : 'passengers-heading'} hidden />
        <span id="bf-focus-id-proof" data-focus-target={idProofFocusTarget} hidden />
        <ol className="m-0 list-none p-0" aria-label="Passengers">
          {shown.map((d, i) => {
            const r = d.row;
            const nameId = `passengers-${i + 1}-name`;
            const err = nameErr(i);
            const t = r && r.seq !== null ? saved.get(r.seq) : undefined;
            const storedProofs = (t?.idProofs ?? []).filter((p) => p.status === 'stored');
            const real = r !== null && isRealPassenger(r);
            const who = r?.name.trim() || `passenger ${i + 1}`;
            const canProof = proofsVisible && editable && view.idProofCanEdit && (t === undefined || t.idProofs !== undefined);
            const note = rowNote?.key === d.key ? rowNote.text : null;
            const hasName = Boolean(r?.name.trim());
            return (
              <li key={d.key} className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-3 border-b border-line px-5 py-3 last:border-b-0 max-sm:grid-cols-[1.25rem_minmax(0,1fr)_auto] max-sm:px-4">
                <span className="text-xs text-quiet tabular-nums" aria-hidden="true">
                  {i + 1}
                </span>
                <div className="min-w-0">
                  <Input
                    id={nameId}
                    name="travellerName"
                    aria-label={`Passenger ${i + 1} full name`}
                    placeholder="Full name as on the ID"
                    maxLength={120}
                    value={r?.name ?? ''}
                    invalid={Boolean(err)}
                    aria-describedby={fieldDescribedBy(nameId, { error: err ?? note })}
                    onChange={(e) => writeRow(d, { name: e.target.value })}
                    disabled={!editable}
                  />
                  {err || note ? (
                    <p id={`${nameId}-error`} role={note && !err ? 'alert' : undefined} className="m-0 mt-[0.25rem] text-sm font-medium text-status-danger">
                      {err ?? note}
                    </p>
                  ) : null}
                  {proofsVisible ? (
                    <p className="m-0 mt-[0.25rem] flex flex-wrap items-center gap-1 text-xs">
                      <span className="text-quiet">{TYPE_TEXT[d.type]}</span>
                      <span aria-hidden="true" className="text-quiet">
                        ·
                      </span>
                      {storedProofs.length > 0 ? (
                        <>
                          <CircleCheck aria-hidden="true" className="size-3.25 text-status-success" />
                          <span>ID proof attached{storedProofs.length > 1 ? ` (${storedProofs.length} files)` : ''}</span> <CopyState proofs={storedProofs} dealId={view.dealId} retry={actions.retryIdProofCopy} />
                        </>
                      ) : d.type === 'adult' && idProofRequired ? (
                        <>
                          <CircleAlert aria-hidden="true" className="size-3.25 text-status-danger" />
                          <span className="text-status-danger">ID proof needed</span>
                        </>
                      ) : (
                        <span className="text-quiet">ID proof optional</span>
                      )}
                    </p>
                  ) : (
                    <p className="m-0 mt-[0.25rem] text-xs text-quiet">{TYPE_TEXT[d.type]}</p>
                  )}
                </div>
                <input type="hidden" name="travellerType" value={real ? d.type : ''} />
                <input type="hidden" name={TRAVELLER_SEQ_FIELD} value={r?.seq ?? ''} />
                <input type="hidden" name="travellerAge" value={!r || d.type === 'adult' ? '' : r.age} />
                <input type="hidden" name="travellerNeeds" value={r?.needs ?? ''} />
                <input type="hidden" name="travellerRequests" value={(r?.requests ?? []).join(',')} />
                <div className="flex items-center gap-1">
                  {canProof ? (
                    <Button
                      id={`passengers-${i + 1}-idproof-open`}
                      variant="secondary"
                      size="sm"
                      aria-label={`Attach ID proof for ${who}`}
                      aria-disabled={hasName ? undefined : true}
                      title={hasName ? undefined : 'Enter the name first'}
                      onClick={() => void attachProof(d)}
                    >
                      <Paperclip aria-hidden="true" />
                      Attach ID proof
                    </Button>
                  ) : null}
                  <Button id={`passengers-${i + 1}-details`} variant="ghost" size="sm" aria-label={`Details for passenger ${i + 1}`} onClick={() => setOpenKey(d.key)}>
                    <MoreHorizontal aria-hidden="true" />
                  </Button>
                  {editable && real && posOverCount(d) ? (
                    <Button variant="ghost" size="sm" aria-label={`Remove ${who}`} onClick={() => setRemoveKey(d.key)}>
                      <Trash2 aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
        <div className="flex flex-wrap justify-between gap-2.5 border-t border-line px-5 py-3 text-sm text-quiet max-sm:px-4">
          <span>{proofsVisible && !idProofRequired ? 'ID proof is optional for flight-only bookings.' : proofsVisible ? (needId.length > 0 ? idProofStillNeededText(needId.length) : 'All adults have ID proof.') : null}</span>
        </div>
        {!reason && editable && unnamedCount > 0 && (save.state === 'saved' || save.state === 'idle') && view.travellers.length > 0 ? (
          <p id="warn-passengers" className="m-0 flex items-start gap-1.5 px-5 pb-3 text-sm font-medium text-status-warning max-sm:px-4">
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>
              {unnamedCount === 1 ? '1 traveller' : `${unnamedCount} travellers`} not named yet
            </span>
          </p>
        ) : null}
        {copiesNotLoaded ? <PartNotLoadedNotice part="idProofCopies" className="mx-5 mb-3 max-sm:mx-4" /> : null}
        {reason ? (
          <p id="why-passengers" role={reasonRole(save)} className="m-0 flex items-start gap-1.5 px-5 pb-3 text-sm font-medium text-status-danger max-sm:px-4">
            <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{reason}</span>
          </p>
        ) : null}
        {editable ? <SaveRecovery save={save} describedBy="why-passengers" focusId="passengers-heading" latest={latest.latest} onLoadLatest={latest.onLoadLatest} className="px-5 pb-3 max-sm:px-4" /> : null}
      </form>
      {openRow ? (
        <PassengerDrawer
          key={openRow.key}
          view={view}
          rowNo={openIndex + 1}
          row={openRow.row ?? { seq: null, name: '', type: openRow.type, age: '', needs: '', requests: [] }}
          traveller={openRow.row && openRow.row.seq !== null ? (saved.get(openRow.row.seq) ?? null) : null}
          editable={editable}
          actions={namedActions}
          passengersResult={f.state}
          passengerRefs={refs}
          onSave={(row) => {
            writeRow(openRow, row);
            return saveNow();
          }}
          onClose={() => {
            const back = `passengers-${openIndex + 1}-details`;
            setOpenKey(null);
            requestAnimationFrame(() => document.getElementById(back)?.focus());
          }}
        />
      ) : null}
      {proofTraveller ? (
        <IdProofDialog
          view={view}
          traveller={proofTraveller}
          actions={namedActions}
          copiesToBitrix={copyApplies}
          onClose={() => {
            const at = shown.findIndex((d) => d.row?.seq === proofTraveller.seq);
            setProofFor(null);
            requestAnimationFrame(() => document.getElementById(`passengers-${at + 1}-idproof-open`)?.focus());
          }}
        />
      ) : null}
      <ConfirmDialog
        open={renameAsk !== null}
        onOpenChange={(o) => {
          if (!o) answerRename(false);
        }}
        title={revising ? BOOK_RELIABILITY_TEXT.renameRevisingTitle : BOOK_RELIABILITY_TEXT.renameRemovesIdProofs}
        description={
          <span className="flex flex-col gap-0.5">
            {revising ? <span>{revising === 'change' ? BOOK_RELIABILITY_TEXT.renameInChange : BOOK_RELIABILITY_TEXT.renameInFix}</span> : null}
            {(renameAsk?.renames ?? []).map((r) => (
              <span key={r.seq}>
                {r.from} → {r.to}
              </span>
            ))}
          </span>
        }
        confirmLabel={BOOK_RELIABILITY_TEXT.renameConfirm}
        cancelLabel={BOOK_RELIABILITY_TEXT.renameKeep}
        onConfirm={() => answerRename(true)}
      />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => {
          if (!o) setRemoveKey(null);
        }}
        title={`Remove ${removing?.row?.name.trim() || `passenger ${removeIndex + 1}`} from this booking?`}
        description={
          revising === 'change'
            ? BOOK_RELIABILITY_TEXT.removeInChange
            : revising === 'fix'
              ? BOOK_RELIABILITY_TEXT.removeInFix
              : 'The passenger is removed from this booking draft. Their ID proof files go with them.'
        }
        confirmLabel="Remove passenger"
        cancelLabel="Keep passenger"
        onConfirm={() => {
          const at = removing?.stateIndex;
          const seq = removing?.row?.seq ?? null;
          if (at !== null && at !== undefined) f.setValues((s) => ({ travellers: s.travellers.filter((_, j) => j !== at), removed: seq !== null ? [...s.removed, seq] : s.removed }));
          setRemoveKey(null);
        }}
      />
    </SectionCard>
  );
}

/** "2 adults still need ID proof. Type the name first, then attach it." */
export function idProofStillNeededText(n: number): string {
  return `${n} ${n === 1 ? 'adult still needs' : 'adults still need'} ID proof. Type the name first, then attach it.`;
}

/** Change 10: the newest proof's copy to the Bitrix Deal, shown only while saving or when it failed. */
function CopyState({ proofs, dealId, retry }: { proofs: NonNullable<BookTravellerView['idProofs']>; dealId: string; retry?: B11Action }) {
  const queue = useSaveQueue();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const copy = [...proofs].reverse().find((p) => p.bitrixCopy)?.bitrixCopy;
  if (!copy || copy.status === 'cancelled') return null;
  if (copy.status === 'pending' || copy.status === 'unknown') {
    return (
      <span className="inline-flex items-center gap-1 font-medium text-quiet">
        <Clock aria-hidden="true" className="size-3.25" />
        Saving…
      </span>
    );
  }
  // Declutter (3 December 2026): quiet when the copy to the Deal worked; only a failure shows.
  if (copy.status === 'sent') return null;
  const doRetry = async () => {
    if (!retry || busy) return;
    setBusy(true);
    const fd = new FormData();
    fd.set('dealId', dealId);
    fd.set('copyJobId', copy.jobId);
    const r = await queue.run(async () => normaliseResult(await guard(retry as never)(null, fd)) as UiResult);
    setBusy(false);
    setProblem(r.ok ? null : refusalReason(r));
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-1 font-medium text-status-danger">
      <CircleAlert aria-hidden="true" className="size-3.25" />
      Not saved to the Deal.
      {copy.canRetry && retry ? (
        <Button variant="link" size="sm" className={cn('text-xs')} loading={busy} onClick={() => void doRetry()}>
          Try again
        </Button>
      ) : null}
      {problem ? <span role="alert">{problem}</span> : null}
    </span>
  );
}
