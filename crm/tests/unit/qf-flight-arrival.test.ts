import { describe, expect, it } from 'vitest';
import { BOOKING_FORM_FIELD as B, parseBookingServiceForm } from '@/modules/fulfilment/booking-form-forms';
import { autoArrivalDate } from '@/modules/flight/forms';
import {
  ARRIVAL_TIME_PROBLEM,
  arrivalDateToStore,
  arrivalTimeRefused,
  landsSameDay,
  nextDay,
  nextDayArrivalFill,
} from '@/modules/flight/arrival-rule';

/*
 * CRM issues batch 1, item 06 (plan row 06; owner answer 8(e)): one arrival
 * time rule for the Book now flight drawer and the server. No arrival date and
 * an earlier arrival time = the next day (the form shows it, the server stores
 * it; never refused). Equal times on the same date are refused. A typed
 * same-date earlier time is allowed (westbound). A later arrival date allows
 * any clock time. Synthetic ids only.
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

  it('westbound: an earlier time with the same arrival date typed is allowed and kept on that date', () => {
    expect(arrivalTimeRefused(leg('2026-12-10', '20:00', '08:00'))).toBe(false);
    expect(nextDayArrivalFill(leg('2026-12-10', '20:00', '08:00'))).toBeNull();
    expect(arrivalDateToStore(leg('2026-12-10', '20:00', '08:00'))).toBe('2026-12-10');
  });

  it('an overnight leg with no arrival date is never refused and reads as the next day, as on the Flight desk', () => {
    expect(arrivalTimeRefused(leg('', '22:30', '01:15'))).toBe(false);
    expect(arrivalDateToStore(leg('', '22:30', '01:15'))).toBe('2026-12-11');
    expect(autoArrivalDate('2026-12-10', '22:30', '01:15')).toBe(arrivalDateToStore(leg('', '22:30', '01:15')));
    expect(arrivalDateToStore(leg('', '08:10', '10:40'))).toBe('');
    expect(arrivalDateToStore(leg('', '19:10', '19:10'))).toBe('');
  });

  it('a later time on the same day is allowed; missing or badly formed times are left to the other checks', () => {
    expect(arrivalTimeRefused(leg('', '08:10', '10:40'))).toBe(false);
    expect(arrivalTimeRefused(leg('2026-12-10', '08:10', '08:11'))).toBe(false);
    expect(nextDayArrivalFill(leg('', '08:10', '10:40'))).toBeNull();
    expect(arrivalTimeRefused(leg('', '', '01:15'))).toBe(false);
    expect(arrivalTimeRefused(leg('', '22:30', ''))).toBe(false);
    expect(arrivalTimeRefused(leg('', '22:30', '1:15'))).toBe(false);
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
  const flight = (arrivalDate: string | string[], departTime: string | string[], arriveTime: string | string[], legs = 1) =>
    parseBookingServiceForm(
      form({
        ...draft,
        serviceType: 'flight',
        entryMode: 'typed',
        participantSeq: ['1'],
        segmentFrom: ['DEL', 'JDH'].slice(0, legs),
        segmentTo: ['JDH', 'BOM'].slice(0, legs),
        segmentDate: ['2026-12-10', '2026-12-12'].slice(0, legs),
        segmentArrivalDate: ([] as string[]).concat(arrivalDate),
        segmentDepartTime: ([] as string[]).concat(departTime),
        segmentArriveTime: ([] as string[]).concat(arriveTime),
      }),
    );
  const segs = (p: ReturnType<typeof flight>) => {
    if (!p.ok) throw new Error(p.fields.join());
    return (p.value.facts.facts as unknown as { segments: Array<Record<string, unknown>> }).segments;
  };

  it('refuses equal times on the departure date with a field error on the arrival time', () => {
    for (const p of [flight('', '19:10', '19:10'), flight('2026-12-10', '19:10', '19:10')]) {
      expect(p.ok).toBe(false);
      expect(p.ok ? [] : p.fields).toEqual([`${B.segmentArriveTime}[0]`]);
    }
    expect(ARRIVAL_TIME_PROBLEM).toMatch(/same as the departure time/);
  });

  it('stores the next day for an earlier arrival time with no arrival date, as the form does (the 2 live overnight legs stay saveable)', () => {
    expect(segs(flight('', '22:30', '01:15'))[0]).toMatchObject({ arrivalDate: '2026-12-11', departTime: '22:30', arriveTime: '01:15' });
  });

  it('fills a later leg re-posted as saved instead of refusing it; refuses only its equal times', () => {
    const two = segs(flight(['', ''], ['08:10', '23:40'], ['10:40', '00:50'], 2));
    expect(two[1]).toMatchObject({ arrivalDate: '2026-12-13', departTime: '23:40', arriveTime: '00:50' });
    const equal = flight(['', ''], ['08:10', '23:40'], ['10:40', '23:40'], 2);
    expect(equal.ok ? [] : equal.fields).toEqual([`${B.segmentArriveTime}[1]`]);
  });

  it('keeps a typed same-date earlier arrival time (westbound) on that date', () => {
    expect(segs(flight('2026-12-10', '20:00', '08:00'))[0]).toMatchObject({ arrivalDate: '2026-12-10', departTime: '20:00', arriveTime: '08:00' });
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
