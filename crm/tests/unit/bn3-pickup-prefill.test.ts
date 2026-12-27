import { describe, expect, it } from 'vitest';
import { carDriftText, carFlightDateChanged, carFlightDrift, flightChoices, flightToMeet, type FlightChoice, type FlightLeg } from '@/views/booking-form/service-model';

/*
 * Batch 4 (BN3, owner issue 04): Airport pickup and drop preselect the flight
 * when there is one sensible choice, and say when the linked flight no longer
 * matches the car. Synthetic flights only.
 */

const leg = (over: Partial<FlightLeg> = {}): FlightLeg => ({ from: 'DEL', to: 'JDH', date: '2027-02-12', arrivalDate: '', flightNo: 'AI - 470', departTime: '10:00', arriveTime: '11:30', ...over });
const choice = (itemId: string, over: Partial<FlightChoice> = {}): FlightChoice => ({ itemId, screenshot: false, isReturn: false, leg: leg(), ...over });

describe('flightToMeet', () => {
  it('one typed flight: that one, for a pickup and for a drop', () => {
    expect(flightToMeet('airport_pickup', [choice('f1')])).toBe('f1');
    expect(flightToMeet('airport_drop', [choice('f1')])).toBe('f1');
  });
  it('outbound and return: the pickup meets the outbound one, the drop goes to the return one', () => {
    const flights = [choice('out'), choice('back', { isReturn: true, leg: leg({ from: 'JDH', to: 'DEL', date: '2027-02-16' }) })];
    expect(flightToMeet('airport_pickup', flights)).toBe('out');
    expect(flightToMeet('airport_drop', flights)).toBe('back');
  });
  it('two outbound flights give null (staff choose); a screenshot or a leg without destination or date does not count', () => {
    expect(flightToMeet('airport_pickup', [choice('a'), choice('b')])).toBeNull();
    expect(flightToMeet('airport_drop', [choice('a'), choice('b')])).toBeNull();
    expect(flightToMeet('airport_pickup', [choice('s1', { screenshot: true, leg: null }), choice('s2', { screenshot: true, leg: null })])).toBeNull();
    expect(flightToMeet('airport_pickup', [choice('s', { screenshot: true, leg: null }), choice('t')])).toBe('t');
    expect(flightToMeet('airport_pickup', [choice('x', { leg: leg({ to: '' }) }), choice('y', { leg: leg({ date: '' }) })])).toBeNull();
    expect(flightToMeet('airport_pickup', [])).toBeNull();
  });
  it('flightChoices reads the first leg, the return flag and screenshots from stored facts', () => {
    const items = [
      { itemId: 'f1', facts: { segments: [{ from: 'DEL', to: 'JDH', date: '2027-02-12', arriveTime: '11:30' }], isReturn: true } },
      { itemId: 'f2', facts: { segments: [], entryMode: 'screenshot' } },
    ];
    const out = flightChoices(items);
    expect(out[0]).toMatchObject({ itemId: 'f1', screenshot: false, isReturn: true, leg: { to: 'JDH', arriveTime: '11:30' } });
    expect(out[1]).toMatchObject({ itemId: 'f2', screenshot: true, isReturn: false, leg: null });
  });
});

describe('carFlightDrift', () => {
  it('pickup: the landing date (else departure date) and, when the flight has a landing time, the time', () => {
    expect(carFlightDrift('airport_pickup', { date: '2027-02-12', time: '11:30' }, leg())).toBeNull();
    expect(carFlightDrift('airport_pickup', { date: '2027-02-11', time: '11:30' }, leg())).toEqual({ date: true, time: false, flightDate: '2027-02-12', flightTime: '11:30' });
    expect(carFlightDrift('airport_pickup', { date: '2027-02-12', time: '09:00' }, leg())).toEqual({ date: false, time: true, flightDate: '2027-02-12', flightTime: '11:30' });
    // Overnight: the landing date counts.
    expect(carFlightDrift('airport_pickup', { date: '2027-02-12', time: '01:20' }, leg({ arrivalDate: '2027-02-13', arriveTime: '01:20' })))
      .toEqual({ date: true, time: false, flightDate: '2027-02-13', flightTime: '01:20' });
  });
  it('pickup with no landing time compares the date only', () => {
    expect(carFlightDrift('airport_pickup', { date: '2027-02-12', time: '14:00' }, leg({ arriveTime: '' }))).toBeNull();
    expect(carFlightDrift('airport_pickup', { date: '2027-02-10', time: '' }, leg({ arriveTime: '' }))).toEqual({ date: true, time: false, flightDate: '2027-02-12', flightTime: '' });
  });
  it('drop ignores the time (staff set their own pickup time before a departure)', () => {
    expect(carFlightDrift('airport_drop', { date: '2027-02-12', time: '04:00' }, leg())).toBeNull();
    expect(carFlightDrift('airport_drop', { date: '2027-02-13', time: '07:00' }, leg())).toEqual({ date: true, time: false, flightDate: '2027-02-12', flightTime: '10:00' });
  });
  it('a missing flight (gone or a screenshot) gives null', () => {
    expect(carFlightDrift('airport_pickup', { date: '2027-02-12', time: '' }, null)).toBeNull();
    expect(carFlightDrift('airport_pickup', { date: '2027-02-12', time: '' }, undefined)).toBeNull();
  });
});

describe('the drift words and the services list line', () => {
  const day = (iso: string) => ({ '2027-02-12': '12 Feb 2027', '2027-02-11': '11 Feb 2027', '2027-02-13': '13 Feb 2027' })[iso] ?? iso;
  it('pickup with a landing time, without one, and a drop', () => {
    const car = { date: '2027-02-11', time: '09:00' };
    expect(carDriftText('airport_pickup', '2', carFlightDrift('airport_pickup', car, leg())!, car, day))
      .toBe('Flight 2 now lands on 12 Feb 2027 at 11:30. This pickup says 11 Feb 2027 at 09:00.');
    expect(carDriftText('airport_pickup', '1', carFlightDrift('airport_pickup', car, leg({ arriveTime: '' }))!, car, day))
      .toBe('Flight 1 now lands on 12 Feb 2027. This pickup says 11 Feb 2027.');
    const drop = { date: '2027-02-13', time: '07:00' };
    expect(carDriftText('airport_drop', '3', carFlightDrift('airport_drop', drop, leg())!, drop, day))
      .toBe('Flight 3 now leaves on 12 Feb 2027. This drop says 13 Feb 2027.');
  });
  it('the car row warns only when the linked typed flight has another date', () => {
    const flight = { itemId: 'f1', serviceType: 'flight' as const, facts: { segments: [{ from: 'DEL', to: 'JDH', date: '2027-02-12', arriveTime: '11:30' }] } };
    const car = (date: string, time = '11:30') => ({ facts: { carKind: 'airport_pickup', flightItemId: 'f1', date, pickupTime: time } });
    expect(carFlightDateChanged(car('2027-02-11'), [flight])).toBe(true);
    expect(carFlightDateChanged(car('2027-02-12', '15:00'), [flight])).toBe(false);
    expect(carFlightDateChanged(car('2027-02-11'), [])).toBe(false);
    expect(carFlightDateChanged({ facts: { carKind: 'full_trip', flightItemId: 'f1', date: '2027-02-11' } }, [flight])).toBe(false);
    expect(carFlightDateChanged(car('2027-02-11'), [{ ...flight, facts: { segments: [], entryMode: 'screenshot' } }])).toBe(false);
  });
});
