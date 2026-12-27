import { describe, expect, it } from 'vitest';
import type { BookingFormServiceItemView } from '@/modules/fulfilment/booking-form-contract';
import { flightFareSummary, type FlightFareRow } from '@/modules/fulfilment/booking-form-model';
import { allFlightsFare, fareTypes, flyersOn, sameFlyersOnEachFlight } from '@/views/booking-form/service-model';

/*
 * CRM issues batch 1, item 08: "All flights" under the flights list is the
 * sum of each flight's own subtotal (its fare × the travellers of each type
 * on that flight), not the per-person sum × everyone who flies. Typed totals
 * (one ticket for several flights) keep working. Amounts are paise strings.
 * Synthetic data only.
 */

const travellers = [
  { seq: 1, type: 'adult' as const },
  { seq: 2, type: 'adult' as const },
  { seq: 3, type: 'child' as const },
  { seq: 4, type: 'child' as const },
];
const rupees = (n: number | null) => (n === null ? null : String(n * 100));
const flight = (no: number, participants: number[], adult: number | null, child: number | null): BookingFormServiceItemView => ({
  itemId: `id-${no}`,
  itemNo: no,
  serviceType: 'flight',
  facts: {},
  summary: '',
  participants,
  locked: false,
  estimate: { estimate: { kind: 'flight', fareTotalPaise: null, fareAdultPaise: rupees(adult), fareChildPaise: rupees(child), fareInfantPaise: null }, totalPaise: null },
});
const types = fareTypes({ children: 2, infants: 0 });

describe('All flights fare total (item 08)', () => {
  it('the owner screenshot: flights 1 and 2 carry one adult and one child each, flight 3 all four -> ₹50,000, not ₹64,000', () => {
    const flights = [flight(1, [1, 3], 5000, 4000), flight(2, [2, 4], 3000, 2000), flight(3, [1, 2, 3, 4], 10000, 8000)];
    const all = allFlightsFare(flights, types, travellers, null);
    expect(all.byFlight).toEqual(['adult', 'child']);
    expect(all.perType).toEqual([]);
    expect(all.perFlight.map((f) => [f.flightNo, f.paise])).toEqual([
      [1, '900000'],
      [2, '500000'],
      [3, '3600000'],
    ]);
    expect(all.perFlight[2]!.parts).toEqual([
      { k: 'adult', n: 2, fare: '1000000' },
      { k: 'child', n: 2, fare: '800000' },
    ]);
    expect(all.totalPaise).toBe('5000000');
    expect(sameFlyersOnEachFlight(flights, 'adult', travellers)).toBe(false);
    expect(flyersOn(flights[0]!, 'child', travellers)).toBe(1);
  });

  it('all travellers on all flights: per-person boxes and lines, same total as before (₹64,000)', () => {
    const flights = [flight(1, [1, 2, 3, 4], 5000, 4000), flight(2, [1, 2, 3, 4], 3000, 2000), flight(3, [1, 2, 3, 4], 10000, 8000)];
    const all = allFlightsFare(flights, types, travellers, null);
    expect(all.byFlight).toEqual([]);
    expect(all.perFlight).toEqual([]);
    expect(all.perType).toEqual([
      { k: 'adult', n: 2, per: '1800000', sum: '3600000' },
      { k: 'child', n: 2, per: '1400000', sum: '2800000' },
    ]);
    expect(all.totalPaise).toBe('6400000');
  });

  it('both adults on flights 1 and 2, every traveller on flight 3 -> ₹52,000 (each type flies every flight carrying it)', () => {
    const flights = [flight(1, [1, 2], 5000, 4000), flight(2, [1, 2], 3000, 2000), flight(3, [1, 2, 3, 4], 10000, 8000)];
    const all = allFlightsFare(flights, types, travellers, null);
    expect(all.byFlight).toEqual([]);
    expect(all.perType).toEqual([
      { k: 'adult', n: 2, per: '1800000', sum: '3600000' },
      { k: 'child', n: 2, per: '800000', sum: '1600000' },
    ]);
    expect(all.totalPaise).toBe('5200000');
  });

  it('recalculates when a traveller selection or a fare changes', () => {
    const before = [flight(1, [1, 3], 5000, 4000), flight(2, [2, 4], 3000, 2000), flight(3, [1, 2, 3, 4], 10000, 8000)];
    expect(allFlightsFare(before, types, travellers, null).totalPaise).toBe('5000000');
    // Adult 2 joins flight 1: flight 1 becomes 2 × 5,000 + 1 × 4,000.
    const moreOnFlight1 = [flight(1, [1, 2, 3], 5000, 4000), before[1]!, before[2]!];
    expect(allFlightsFare(moreOnFlight1, types, travellers, null).perFlight[0]!.paise).toBe('1400000');
    expect(allFlightsFare(moreOnFlight1, types, travellers, null).totalPaise).toBe('5500000');
    // Flight 3's child fare goes from 8,000 to 7,000.
    const cheaper = [before[0]!, before[1]!, flight(3, [1, 2, 3, 4], 10000, 7000)];
    expect(allFlightsFare(cheaper, types, travellers, null).totalPaise).toBe('4800000');
  });

  it('typed totals (one ticket for several flights) keep working: per person × the travellers of the type who fly', () => {
    const flights = [flight(1, [1, 2, 3], null, null), flight(2, [1, 2, 3], null, null)];
    const typed = { adultPaise: '1400000', childPaise: '1050000', infantPaise: null };
    const all = allFlightsFare(flights, types, travellers, typed);
    expect(all.byFlight).toEqual([]);
    expect(all.perType).toEqual([
      { k: 'adult', n: 2, per: '1400000', sum: '2800000' },
      { k: 'child', n: 1, per: '1050000', sum: '1050000' },
    ]);
    expect(all.totalPaise).toBe('3850000');
    // Nothing typed and no fare: nothing to add up yet.
    expect(allFlightsFare(flights, types, travellers, null).totalPaise).toBeNull();
  });

  it('a type with a fare on only some flights is typed as before; the other type still adds up per flight', () => {
    // Adults: flight 2 has no adult fare (typed 14,000 per person). Children differ by flight (per-flight subtotal).
    const flights = [flight(1, [1, 2, 3], 6000, 4500), flight(2, [1, 2, 4], null, 3000)];
    const all = allFlightsFare(flights, types, travellers, { adultPaise: '1400000', childPaise: null, infantPaise: null });
    expect(all.perType).toEqual([{ k: 'adult', n: 2, per: '1400000', sum: '2800000' }]);
    expect(all.byFlight).toEqual(['child']);
    expect(all.perFlight.map((f) => f.paise)).toEqual(['450000', '300000']);
    expect(all.totalPaise).toBe('3550000');
  });
});

describe('flightFareSummary follows the same rule (item 08)', () => {
  const a = (seq: number) => ({ seq, type: 'adult' as const });
  const c = (seq: number) => ({ seq, type: 'child' as const });
  const fares = (adult: number, child: number) => ({ fareAdultPaise: rupees(adult), fareChildPaise: rupees(child), fareInfantPaise: null });

  it('the owner screenshot gives ₹50,000; the per-person figure is left out when travellers differ by flight', () => {
    const rows: FlightFareRow[] = [
      { label: 'Flight 1', fares: fares(5000, 4000), travellers: [a(1), c(3)] },
      { label: 'Flight 2', fares: fares(3000, 2000), travellers: [a(2), c(4)] },
      { label: 'Flight 3', fares: fares(10000, 8000), travellers: [a(1), a(2), c(3), c(4)] },
    ];
    const s = flightFareSummary(rows, null);
    expect(s.types[0]).toMatchObject({ type: 'adult', mode: 'sum', travellers: 2, perPersonPaise: null, totalPaise: '2800000' });
    expect(s.types[1]).toMatchObject({ type: 'child', mode: 'sum', travellers: 2, perPersonPaise: null, totalPaise: '2200000' });
    expect(s.allFlightsPaise).toBe('5000000');
  });

  it('everyone on every flight: per person × travellers, as before', () => {
    const rows: FlightFareRow[] = [
      { label: 'Flight 1', fares: fares(5000, 4000), travellers: [a(1), a(2), c(3), c(4)] },
      { label: 'Flight 2', fares: fares(3000, 2000), travellers: [a(1), a(2), c(3), c(4)] },
    ];
    const s = flightFareSummary(rows, null);
    expect(s.types[0]).toMatchObject({ perPersonPaise: '800000', totalPaise: '1600000' });
    expect(s.allFlightsPaise).toBe('2800000');
  });
});
