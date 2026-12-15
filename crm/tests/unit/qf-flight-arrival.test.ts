import { describe, expect, it } from 'vitest';
import { BOOKING_FORM_FIELD as B, parseBookingServiceForm } from '@/modules/fulfilment/booking-form-forms';
import {
  ARRIVAL_TIME_PROBLEM,
  arrivalTimeRefused,
  earliestSameDayArrival,
  landsSameDay,
  nextDay,
  nextDayArrivalFill,
} from '@/modules/flight/arrival-rule';

/*
 * CRM issues batch 1, item 06: one arrival time rule for the Book now flight
 * drawer and the server. A blank arrival date means the departure date; on
 * that date the arrival time must be after the departure time. A later
 * arrival date allows any clock time. On the form, an earlier arrival time
 * with no arrival date moves the arrival to the next day; equal times are
 * refused. Synthetic ids only.
 */

const leg = (arrivalDate: string, departTime: string, arriveTime: string) => ({ departDate: '2026-12-10', arrivalDate, departTime, arriveTime });

describe('arrival rule (item 06)', () => {
  it('22:30 departure, 01:15 arrival and no arrival date: the form sets the next day', () => {
    expect(nextDayArrivalFill(leg('', '22:30', '01:15'))).toBe('2026-12-11');
    expect(arrivalTimeRefused(leg('2026-12-11', '22:30', '01:15'))).toBe(false);
    // The last day of a month and of a year roll over.
    expect(nextDayArrivalFill({ departDate: '2026-12-31', arrivalDate: '', departTime: '23:10', arriveTime: '01:20' })).toBe('2027-01-01');
    expect(nextDay('2028-02-28')).toBe('2028-02-29');
  });

  it('01:15 with a next-day arrival date is allowed, and the form leaves a typed date alone', () => {
    expect(arrivalTimeRefused(leg('2026-12-11', '22:30', '01:15'))).toBe(false);
    expect(nextDayArrivalFill(leg('2026-12-11', '22:30', '01:15'))).toBeNull();
    expect(landsSameDay(leg('2026-12-11', '22:30', '01:15'))).toBe(false);
  });

  it('equal times on the same day are refused, never moved', () => {
    expect(arrivalTimeRefused(leg('', '19:10', '19:10'))).toBe(true);
    expect(arrivalTimeRefused(leg('2026-12-10', '19:10', '19:10'))).toBe(true);
    expect(nextDayArrivalFill(leg('', '19:10', '19:10'))).toBeNull();
  });

  it('an earlier time with the same arrival date typed is refused (westbound same-day landing included)', () => {
    expect(arrivalTimeRefused(leg('2026-12-10', '22:30', '01:15'))).toBe(true);
    expect(nextDayArrivalFill(leg('2026-12-10', '22:30', '01:15'))).toBeNull();
  });

  it('a later time on the same day is allowed; missing or badly formed times are left to the other checks', () => {
    expect(arrivalTimeRefused(leg('', '08:10', '10:40'))).toBe(false);
    expect(arrivalTimeRefused(leg('2026-12-10', '08:10', '08:11'))).toBe(false);
    expect(nextDayArrivalFill(leg('', '08:10', '10:40'))).toBeNull();
    expect(arrivalTimeRefused(leg('', '', '01:15'))).toBe(false);
    expect(arrivalTimeRefused(leg('', '22:30', ''))).toBe(false);
    expect(arrivalTimeRefused(leg('', '22:30', '1:15'))).toBe(false);
  });

  it('the time box min is one minute after departure; none after 23:59 or without a departure time', () => {
    expect(earliestSameDayArrival('22:30')).toBe('22:31');
    expect(earliestSameDayArrival('09:59')).toBe('10:00');
    expect(earliestSameDayArrival('23:59')).toBeNull();
    expect(earliestSameDayArrival('')).toBeNull();
  });
});

describe('server applies the same rule when saving typed values (item 06)', () => {
  const draft = { dealId: 'd0000000-0000-4000-8000-000000000001', versionId: '11111111-1111-4111-8111-111111111111', rowVersion: '5', requestId: '77777777-7777-4777-8777-777777777777' };
  function form(fields: Record<string, string | string[]>): FormData {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) {
      if (Array.isArray(v)) v.forEach((x) => fd.append(k, x));
      else fd.set(k, v);
    }
    return fd;
  }
  const flight = (arrivalDate: string, departTime: string, arriveTime: string) =>
    parseBookingServiceForm(
      form({
        ...draft,
        serviceType: 'flight',
        entryMode: 'typed',
        participantSeq: ['1'],
        segmentFrom: ['DEL'],
        segmentTo: ['JDH'],
        segmentDate: ['2026-12-10'],
        segmentArrivalDate: [arrivalDate],
        segmentDepartTime: [departTime],
        segmentArriveTime: [arriveTime],
      }),
    );

  it('refuses an equal or earlier arrival time on the departure date with a field error on the arrival time', () => {
    for (const p of [flight('', '19:10', '19:10'), flight('', '22:30', '01:15'), flight('2026-12-10', '22:30', '01:15')]) {
      expect(p.ok).toBe(false);
      expect(p.ok ? [] : p.fields).toEqual([`${B.segmentArriveTime}[0]`]);
    }
    expect(ARRIVAL_TIME_PROBLEM).toMatch(/after the departure time/);
  });

  it('saves a next-day arrival date with an earlier clock time, and a later time on the same day', () => {
    const overnight = flight('2026-12-11', '22:30', '01:15');
    if (!overnight.ok) throw new Error(overnight.fields.join());
    expect((overnight.value.facts.facts as unknown as { segments: Array<Record<string, unknown>> }).segments[0]).toMatchObject({ arrivalDate: '2026-12-11', departTime: '22:30', arriveTime: '01:15' });
    const sameDay = flight('', '08:10', '10:40');
    if (!sameDay.ok) throw new Error(sameDay.fields.join());
    expect((sameDay.value.facts.facts as unknown as { segments: Array<Record<string, unknown>> }).segments[0]).toMatchObject({ departTime: '08:10', arriveTime: '10:40' });
    expect((sameDay.value.facts.facts as unknown as { segments: Array<Record<string, unknown>> }).segments[0]).not.toHaveProperty('arrivalDate');
  });
});
