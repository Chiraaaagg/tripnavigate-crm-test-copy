'use client';

import { Info } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NumberStepper } from '@/components/ui/number-stepper';
import { Select } from '@/components/ui/select';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { CAR_KIND_LABEL, CAR_KINDS, type CarEstimate, type CarKind } from '@/modules/fulfilment/booking-form-contract';
import { carEstimatePaise, carRateDays, formatInr, isIsoDate, paiseToRupeesText, parseCount, rupeesToPaise } from '@/modules/fulfilment/booking-form-model';
import { loadAirports, type Airport } from '@/lib/airports/search';
import { MoneyField, TextField } from '../b11/controls';
import { dateText } from '../b11/book-fields';
import { refusalReason } from './autosave-queue';
import { useFormToast } from './form-toast';
import { appendParticipants, EditorShell, initialWho, useLiveProblem, WhoChips, type EditorEnv } from './service-editor';
import { carDriftText, carFillFromFlight, carFlightDrift, carKindOf, flightChoices, flightToMeet, isScreenshotFlight, itemLabels, legsOf, plural, postedRateBasis, str, type HotelStay } from './service-model';

/*
 * Car drawer (Book now v2, change 14). Car type is a switch: Airport pickup ·
 * Airport drop · Full trip · Point to point. Pickup, drop, date and time are
 * visible. Airport pickup: choose the flight it meets; pickup = the arrival
 * airport and flight number, date and time = landing, drop = the hotel for
 * that night. Airport drop: the reverse, with the pickup time 3 hours before
 * departure. A screenshot flight fills nothing. Every field stays editable.
 * Included kilometres and preferred vendor are no longer asked (kept on
 * older cars by the server); "Other" keeps its typed vehicle (lead ruling).
 *
 * Batch 4 (BN3, owner issues 04 and 05). Airport pickup and drop preselect the
 * flight when there is one sensible choice (flightToMeet) and fill at once, on
 * a new car or after staff switch to one of those kinds, at most once per kind
 * per opening and never over typed text. A drift line with "Update from
 * flight" shows when the linked flight no longer matches. A Full trip car is
 * priced per vehicle per day (fact rateBasis 'day'): days count the first and
 * the last day, with the total shown. A Full trip car saved before with a rate
 * and no basis stays whole-trip until staff choose "Enter a rate per day
 * instead". The basis is posted whether or not the rate box is visible, so a
 * person who cannot see estimates never changes it.
 */

const VEHICLES = ['Innova', 'Innova Crysta', 'Sedan', 'Tempo Traveller'];
const KIND_OPTIONS = CAR_KINDS.map((k) => ({ value: k, label: CAR_KIND_LABEL[k] }));
type MeetKind = 'airport_pickup' | 'airport_drop';
const isMeetKind = (k: CarKind): k is MeetKind => k === 'airport_pickup' || k === 'airport_drop';

const FILLED_PICK = 'Filled from the flight and hotel. Check and change if needed.';
const FILLED_AUTO = (n: string) => `Filled from flight ${n} and the hotel. Check and change if needed.`;
const FILLED_UPDATE = 'Updated from the flight. Check and change if needed.';
const NO_LANDING_TIME = 'The flight has no landing time yet. Add the pickup time.';
const NEED_TOUR_END = 'Add the tour end date. The cost is worked out per day.';

export function CarEditor({ env }: { env: EditorEnv }) {
  const toast = useFormToast();
  const src = env.item ?? env.copyOf;
  const f = src?.facts ?? null;
  const est = src?.estimate?.estimate?.kind === 'transfer' ? (src.estimate.estimate as CarEstimate) : null;
  const vehicle = str(f?.vehicleType);
  // Item 05: a Full trip car saved before with no per-day basis stays whole-trip. When estimates are
  // hidden the stored rate cannot be seen, so any saved Full trip car keeps its stored basis.
  const legacy = carKindOf(f) === 'full_trip' && str(f?.rateBasis) !== 'day' && (est?.vehicleRatePaise != null || (!env.estimatesVisible && src !== null));
  const openingDate = str(f?.date) || env.trip.start;
  const [v, setV] = useState(() => ({
    kind: carKindOf(f),
    flight: str(f?.flightItemId),
    vehicleChoice: vehicle === '' ? '' : VEHICLES.includes(vehicle) ? vehicle : 'other',
    vehicle,
    qty: str(f?.quantity) || '1',
    pickup: str(f?.pickup),
    drop: str(f?.drop),
    date: str(f?.date) || env.trip.start,
    time: str(f?.pickupTime),
    route: str(f?.route),
    start: str(f?.date) || env.trip.start,
    end: str(f?.endDate) || (src ? '' : env.trip.end),
    rate: paiseToRupeesText(est?.vehicleRatePaise ?? null),
    basis: (legacy ? 'trip' : 'day') as 'trip' | 'day',
    notes: str(f?.notes),
    who: initialWho(env, 'transfer'),
  }));
  const set = <K extends keyof typeof v>(k: K, x: (typeof v)[K]) => setV((s) => ({ ...s, [k]: x }));
  const [busy, setBusy] = useState(false);
  const [airports, setAirports] = useState<Airport[] | null>(null);
  // Item 04: the latest values for the airport-list callback, the kinds already tried, and whether
  // staff switched the kind in this opening (refs: read and written only in callbacks and effects).
  const latest = useRef(v);
  useEffect(() => {
    latest.current = v;
  });
  const autoTried = useRef(new Set<CarKind>());
  const kindSwitched = useRef(false);
  // What the automatic fill wrote, so a later pick of a screenshot flight, or a switch to the other
  // airport kind, can take it back out while staff have not changed it.
  const autoFilled = useRef<{ flight: string; pickup: string; drop: string; time: string } | null>(null);
  const full = v.kind === 'full_trip';
  const perDay = full && v.basis === 'day';
  const live = useLiveProblem(() =>
    !v.vehicle.trim()
      ? 'Choose the vehicle.'
      : full && !v.route.trim()
        ? 'Add the route.'
        : !full && (!v.pickup.trim() || !v.drop.trim())
          ? 'Add pickup and drop.'
          : !isIsoDate(full ? v.start : v.date)
            ? 'Add the date.'
            : full && v.end && v.end < v.start
              ? 'Tour end: on or after the start.'
              : v.rate.trim() !== '' && rupeesToPaise(v.rate) === undefined
                ? 'Enter a valid supplier rate.'
                : perDay && !v.end && (v.rate.trim() !== '' || str(f?.rateBasis) === 'day')
                  ? NEED_TOUR_END
                  : '',
  );
  const flights = env.items.filter((i) => i.serviceType === 'flight').sort((a, b) => a.itemNo - b.itemNo);
  const labels = itemLabels(env.items);
  const hotels: HotelStay[] = env.items.filter((i) => i.serviceType === 'hotel').map((h) => ({ hotelName: str(h.facts.hotelName), city: str(h.facts.city), checkIn: str(h.facts.checkIn), checkOut: str(h.facts.checkOut) }));
  const flightNoOf = (id: string) => (labels.get(id) ?? '').replace(/^Flight /, '');
  /** Fills pickup or drop place, date, time and the hotel side from a flight (pick, automatic or "Update from flight"). */
  const fillFrom = (id: string, kind: MeetKind, how: 'pick' | 'auto' | 'update', list: readonly Airport[] | null) => {
    const fl = flights.find((x) => x.itemId === id);
    if (!fl) return;
    if (isScreenshotFlight(fl.facts)) {
      // A screenshot fills nothing; text the automatic fill wrote (still unchanged) is cleared.
      const a = autoFilled.current;
      autoFilled.current = null;
      if (a) setV((s) => ({ ...s, ...(s.pickup === a.pickup ? { pickup: '' } : {}), ...(s.drop === a.drop ? { drop: '' } : {}), ...(s.time === a.time ? { time: '' } : {}) }));
      toast('This flight is a screenshot. Type the pickup, drop, date and time.');
      return;
    }
    const leg = legsOf(fl.facts)[0];
    if (!leg) return;
    const fill = carFillFromFlight(kind, leg, hotels, list);
    // Item 04: with no landing time the time box is left as it was.
    const noLanding = kind === 'airport_pickup' && !leg.arriveTime;
    setV((s) => {
      // The automatic fill keeps a date staff typed before the airport list loaded (one that differs
      // from the date the drawer opened with); a pick or "Update from flight" sets it as asked.
      const keepDate = how === 'auto' && s.date !== openingDate;
      const next = { ...s, flight: id, ...(fill.pickup !== undefined ? { pickup: fill.pickup } : {}), ...(fill.drop !== undefined ? { drop: fill.drop } : {}), ...(fill.date && !keepDate ? { date: fill.date } : {}), ...(fill.time !== undefined && !noLanding ? { time: fill.time } : {}) };
      autoFilled.current = how === 'auto' ? { flight: next.flight, pickup: next.pickup, drop: next.drop, time: next.time } : null;
      return next;
    });
    toast(noLanding ? NO_LANDING_TIME : how === 'auto' ? FILLED_AUTO(flightNoOf(id)) : how === 'update' ? FILLED_UPDATE : FILLED_PICK);
  };
  const pickFlight = (id: string) => {
    set('flight', id);
    if (!isMeetKind(v.kind)) return;
    fillFrom(id, v.kind, 'pick', airports);
  };
  /**
   * Item 04: preselect the flight on a new car, or after staff switch to Airport pickup or drop:
   * once per kind per opening, after the airport list has loaded, only when no flight is chosen
   * and Pickup, Drop and Pickup time are empty, and only when there is one sensible flight.
   */
  function tryAutoFill(s: typeof v, list: readonly Airport[] | null) {
    if (!isMeetKind(s.kind) || !env.editable || list === null) return;
    if ((env.item !== null || env.copyOf !== null) && !kindSwitched.current) return;
    if (autoTried.current.has(s.kind)) return;
    autoTried.current.add(s.kind);
    if (s.flight !== '' || s.pickup.trim() !== '' || s.drop.trim() !== '' || s.time !== '') return;
    const id = flightToMeet(s.kind, flightChoices(flights));
    if (id) fillFrom(id, s.kind, 'auto', list);
  }
  useEffect(() => {
    let live = true;
    void loadAirports().then((a) => {
      if (!live) return;
      setAirports(a);
      tryAutoFill(latest.current, a);
    });
    return () => {
      live = false;
    };
    // Runs once per opening; tryAutoFill reads the latest values through `latest`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const changeKind = (k: CarKind) => {
    if (k === v.kind) return;
    kindSwitched.current = true;
    // Item 04: an automatic fill nobody changed belongs to the kind it was made for. Switching to
    // the other airport kind takes it back out, so that kind fills from its own flight (a new car
    // opens as Airport pickup and fills at once, so Airport drop could otherwise never fill).
    const a = autoFilled.current;
    const untouched = a !== null && isMeetKind(k) && v.flight === a.flight && v.pickup === a.pickup && v.drop === a.drop && v.time === a.time;
    const cleared = untouched ? { flight: '', pickup: '', drop: '', time: '' } : {};
    if (untouched) autoFilled.current = null;
    setV((s) => ({ ...s, kind: k, ...cleared }));
    tryAutoFill({ ...v, kind: k, ...cleared }, airports);
  };
  const flightOption = (fl: (typeof flights)[number]) => {
    const leg = legsOf(fl.facts)[0];
    const label = labels.get(fl.itemId) ?? 'Flight';
    if (isScreenshotFlight(fl.facts) || !leg) return `${label} · from screenshot`;
    const when = v.kind === 'airport_pickup' && leg.arriveTime ? ` · lands ${leg.arriveTime}` : v.kind === 'airport_drop' && leg.departTime ? ` · leaves ${leg.departTime}` : '';
    return `${label} · ${leg.from} – ${leg.to} · ${dateText(leg.date) ?? ''}${when}`;
  };

  const save = async () => {
    if (!live.gate()) return;
    setBusy(true);
    const r = await env.save((fd) => {
      fd.set('carKind', v.kind);
      fd.set('flightItemId', v.kind === 'airport_pickup' || v.kind === 'airport_drop' ? v.flight : '');
      fd.set('vehicleType', v.vehicle.trim());
      fd.set('quantity', v.qty.trim());
      if (full) {
        fd.set('route', v.route.trim());
        fd.set('date', v.start);
        fd.set('endDate', v.end);
      } else {
        fd.set('pickup', v.pickup.trim());
        fd.set('drop', v.drop.trim());
        fd.set('date', v.date);
        fd.set('pickupTime', v.time);
      }
      if (env.estimatesVisible) fd.set('vehicleRateRupees', v.rate.trim());
      // Item 05: always posted. 'day' only for a per-day Full trip car with a tour end; empty for a
      // legacy whole-trip car and the three other kinds (which clears a stored value). A person who
      // cannot see estimates keeps a saved car's stored basis (postedRateBasis).
      fd.set('rateBasis', postedRateBasis({ estimatesVisible: env.estimatesVisible, saved: src !== null, storedBasis: str(f?.rateBasis), fullTrip: full, perDay, end: v.end }));
      fd.set('notes', v.notes);
      appendParticipants(fd, v.who);
    }, v);
    setBusy(false);
    if (r.ok) {
      toast('Car saved.');
      env.onClose();
    } else live.setServer(refusalReason(r, [{ field: 'rateBasis', id: 'svc-endDate', label: NEED_TOUR_END }]));
  };

  const picker = isMeetKind(v.kind);
  // Item 04: the linked flight no longer matches this car.
  const linked = picker && v.flight ? flights.find((x) => x.itemId === v.flight) : undefined;
  const linkedLeg = linked && !isScreenshotFlight(linked.facts) ? legsOf(linked.facts)[0] : undefined;
  const drift = picker && linkedLeg ? carFlightDrift(v.kind as MeetKind, { date: v.date, time: v.time }, linkedLeg) : null;
  // Item 05: the per-day total line.
  const days = carRateDays({ rateBasis: 'day', date: v.start, endDate: v.end });
  const qty = parseCount(v.qty);
  const ratePaise = rupeesToPaise(v.rate);
  const total = v.rate.trim() !== '' && typeof ratePaise === 'string' ? carEstimatePaise(qty, ratePaise, days) : null;
  const totalLine = total !== null && days !== null && qty !== null ? `${plural(days, 'day')} × ${plural(qty, 'vehicle')} × ${formatInr(ratePaise)} = ${formatInr(total)}` : 'Add the tour dates and the rate to see the total.';
  const enterPerDay = () => {
    setV((s) => ({ ...s, basis: 'day', rate: '' }));
    requestAnimationFrame(() => document.getElementById('svc-vehicleRateRupees')?.focus());
  };
  return (
    <EditorShell title={env.item ? 'Edit car' : 'Add car'} saveLabel="Save car" editable={env.editable} busy={busy} problem={live.problem} onSave={save} onClose={env.onClose}>
      <div className="flex flex-col gap-1.5">
        <span id="svc-carKind-label" className="font-semibold text-ink">
          Type of car booking
        </span>
        <SegmentedControl<CarKind> id="svc-carKind" labelledBy="svc-carKind-label" options={KIND_OPTIONS} value={v.kind} onChange={changeKind} disabled={!env.editable} className="self-start" />
      </div>
      {full ? (
        <div className="grid grid-cols-1 gap-4 min-[381px]:grid-cols-2">
          <TextField id="svc-date" name="date" label="Tour start" type="date" value={v.start} onChange={(x) => set('start', x)} disabled={!env.editable} />
          <TextField id="svc-endDate" name="endDate" label="Tour end" type="date" min={v.start || undefined} value={v.end} onChange={(x) => set('end', x)} disabled={!env.editable} />
          <Field htmlFor="svc-route" label="Route" className="min-[381px]:col-span-2">
            <Input id="svc-route" value={v.route} onChange={(e) => set('route', e.target.value)} maxLength={250} placeholder="For example: Jodhpur – Jaisalmer – Jodhpur" disabled={!env.editable} />
          </Field>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 min-[381px]:grid-cols-2">
          {picker ? (
            <Field htmlFor="svc-flightItemId" label={<>{v.kind === 'airport_pickup' ? 'Meets which flight' : 'For which flight'} <span className="font-normal text-quiet">(fills the rest)</span></>} className="min-[381px]:col-span-2">
              {flights.length > 0 ? (
                <Select id="svc-flightItemId" value={v.flight} onChange={(e) => pickFlight(e.target.value)} disabled={!env.editable}>
                  <option value="">Choose a flight</option>
                  {flights.map((fl) => (
                    <option key={fl.itemId} value={fl.itemId}>
                      {flightOption(fl)}
                    </option>
                  ))}
                </Select>
              ) : (
                <p id="svc-flightItemId" className="m-0 text-sm text-quiet">
                  Add the flights first and this fills itself. Or type below. For a train, choose Point to point and type the station, date and time.
                </p>
              )}
              {drift && linked ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-control border border-status-info-line bg-status-info-tint px-3 py-2 text-sm text-copy">
                  <p role="status" className="m-0 flex min-w-0 flex-1 basis-56 items-start gap-1.5">
                    <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-status-info" />
                    <span>{carDriftText(v.kind as MeetKind, flightNoOf(linked.itemId), drift, { date: v.date, time: v.time }, (d) => dateText(d) ?? d)}</span>
                  </p>
                  {env.editable ? (
                    <Button type="button" variant="secondary" size="sm" onClick={() => fillFrom(linked.itemId, v.kind as MeetKind, 'update', airports)}>
                      Update from flight
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </Field>
          ) : null}
          <TextField id="svc-pickup" name="pickup" label="Pickup" value={v.pickup} onChange={(x) => set('pickup', x)} maxLength={200} disabled={!env.editable} />
          <TextField id="svc-drop" name="drop" label="Drop" value={v.drop} onChange={(x) => set('drop', x)} maxLength={200} disabled={!env.editable} />
          <TextField id="svc-date" name="date" label="Date" type="date" value={v.date} onChange={(x) => set('date', x)} disabled={!env.editable} />
          <TextField id="svc-pickupTime" name="pickupTime" label="Pickup time" type="time" value={v.time} onChange={(x) => set('time', x)} disabled={!env.editable} />
          {v.kind === 'airport_drop' ? <p className="m-0 text-sm text-quiet min-[381px]:col-span-2">Pickup time is set 3 hours before the flight. Change it if needed.</p> : null}
        </div>
      )}
      <div className="grid grid-cols-1 gap-4 min-[381px]:grid-cols-2">
        <div className="flex flex-col gap-3">
          <Field htmlFor="svc-vehicleType" label="Vehicle">
            <Select
              id="svc-vehicleType"
              value={v.vehicleChoice}
              disabled={!env.editable}
              onChange={(e) => {
                const next = e.target.value;
                setV((s) => ({ ...s, vehicleChoice: next, vehicle: next === 'other' ? (VEHICLES.includes(s.vehicle) ? '' : s.vehicle) : next }));
                if (next === 'other') requestAnimationFrame(() => document.getElementById('svc-vehicleOther')?.focus());
              }}
            >
              <option value="">Choose</option>
              {VEHICLES.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
              <option value="other">Other (type it)</option>
            </Select>
          </Field>
          {v.vehicleChoice === 'other' ? <TextField id="svc-vehicleOther" name="vehicleType" label="Other vehicle" maxLength={60} value={v.vehicle} onChange={(x) => set('vehicle', x)} disabled={!env.editable} /> : null}
        </div>
        <Field htmlFor="svc-quantity" label="Number of vehicles">
          <NumberStepper id="svc-quantity" name="quantity" min={1} max={100} value={v.qty} onChange={(x) => set('qty', x)} unitLabel={{ decrease: 'One vehicle fewer', increase: 'One vehicle more' }} statusLabel="Number of vehicles: " disabled={!env.editable} />
        </Field>
        {env.estimatesVisible ? (
          <MoneyField
            id="svc-vehicleRateRupees"
            name="vehicleRateRupees"
            label={perDay ? 'Our cost per vehicle, per day' : full ? 'Our cost per vehicle, whole trip' : 'Our cost per vehicle'}
            optional
            value={v.rate}
            onChange={(x) => set('rate', x)}
            hint={perDay ? 'Days count the first and the last day.' : full ? 'Saved as one amount for the whole trip.' : undefined}
            extra={
              perDay ? (
                <p aria-live="polite" className="m-0 text-sm font-medium text-ink">
                  {totalLine}
                </p>
              ) : full && env.editable ? (
                <Button type="button" variant="link" size="sm" className="self-start" onClick={enterPerDay}>
                  Enter a rate per day instead
                </Button>
              ) : null
            }
            disabled={!env.editable}
          />
        ) : null}
      </div>
      <WhoChips env={env} label="Who rides" value={v.who} onChange={(x) => set('who', x)} />
      <TextField id="svc-notes" name="notes" label="Remarks for Purchase" optional value={v.notes} onChange={(x) => set('notes', x)} maxLength={2000} disabled={!env.editable} />
    </EditorShell>
  );
}
