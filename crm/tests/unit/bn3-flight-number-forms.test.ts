import { describe, expect, it } from 'vitest';
import { BOOKING_FORM_FIELD as B, parseBookingServiceForm, serviceHintField } from '@/modules/fulfilment/booking-form-forms';

/*
 * Batch 4 (BN3, owner issue 07): the server rule of the flight number. Under
 * an airline in the list, a number that differs from the one the drawer loaded
 * (segmentFlightNoWas) must be "CODE - " and 1 to 4 digits; an unchanged
 * number is never re-checked; an airline not in the list keeps free text.
 * Synthetic ids only.
 */

const DEAL = 'd0000000-0000-4000-8000-000000000001';
const VERSION = '11111111-1111-4111-8111-111111111111';
const REQUEST = '77777777-7777-4777-8777-777777777777';

function form(fields: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) v.forEach((x) => fd.append(k, x));
    else fd.set(k, v);
  }
  return fd;
}

const flight = (legs: Array<{ airline: string; no: string; was?: string }>, extra: Record<string, string> = {}) =>
  form({
    dealId: DEAL, versionId: VERSION, rowVersion: '5', requestId: REQUEST, serviceType: 'flight', participantSeq: ['1'],
    segmentFrom: legs.map((_, i) => (i === 0 ? 'DEL' : 'JDH')),
    segmentTo: legs.map((_, i) => (i === 0 ? 'JDH' : 'DEL')),
    segmentDate: legs.map((_, i) => (i === 0 ? '2026-12-10' : '2026-12-13')),
    segmentAirline: legs.map((l) => l.airline),
    segmentFlightNo: legs.map((l) => l.no),
    ...(legs.some((l) => l.was !== undefined) ? { segmentFlightNoWas: legs.map((l) => l.was ?? '') } : {}),
    ...extra,
  });

const segments = (p: ReturnType<typeof parseBookingServiceForm>) => {
  if (!p.ok) throw new Error(p.fields.join());
  return (p.value.facts.facts as unknown as { segments: Array<Record<string, unknown>> }).segments;
};
const refused = (p: ReturnType<typeof parseBookingServiceForm>) => (p.ok ? [] : p.fields);

describe('flight number under a listed airline', () => {
  it('a changed number in another shape is refused on segmentFlightNo[0]', () => {
    expect(refused(parseBookingServiceForm(flight([{ airline: 'Air India', no: 'AI 470', was: '' }])))).toEqual([`${B.segmentFlightNo}[0]`]);
    expect(refused(parseBookingServiceForm(flight([{ airline: 'Air India', no: 'AI - 47000', was: '' }])))).toEqual([`${B.segmentFlightNo}[0]`]);
    expect(refused(parseBookingServiceForm(flight([{ airline: 'Air India', no: 'IX - 470', was: '' }])))).toEqual([`${B.segmentFlightNo}[0]`]);
  });
  it('"AI - 470" and "AI - 0470" pass and are stored as posted', () => {
    expect(segments(parseBookingServiceForm(flight([{ airline: 'Air India', no: 'AI - 470', was: '' }])))[0]).toMatchObject({ airline: 'Air India', flightNo: 'AI - 470' });
    expect(segments(parseBookingServiceForm(flight([{ airline: 'Air India', no: 'AI - 0470', was: 'AI 470' }])))[0]).toMatchObject({ flightNo: 'AI - 0470' });
  });
  it('an unchanged older number passes (compared after trim and upper case)', () => {
    expect(segments(parseBookingServiceForm(flight([{ airline: 'Air India', no: 'AI 470', was: 'ai 470 ' }])))[0]).toMatchObject({ flightNo: 'AI 470' });
    expect(segments(parseBookingServiceForm(flight([{ airline: 'Air India', no: 'IX 123', was: 'IX 123' }])))[0]).toMatchObject({ flightNo: 'IX 123' });
  });
  it('an airline not in the list accepts free text; an empty number passes', () => {
    expect(segments(parseBookingServiceForm(flight([{ airline: 'Synthetic Air', no: 'SX 9A', was: '' }])))[0]).toMatchObject({ flightNo: 'SX 9A' });
    expect(segments(parseBookingServiceForm(flight([{ airline: 'Air India', no: '', was: 'AI 470' }])))[0]).not.toHaveProperty('flightNo');
  });
  it('a second leg is judged against its own "was" value', () => {
    // Leg 2 unchanged in an older shape: fine. Leg 2 changed in another shape: refused on [1] only.
    expect(refused(parseBookingServiceForm(flight([{ airline: 'Air India', no: 'AI - 470', was: 'AI 470' }, { airline: 'IndiGo', no: '6E 211', was: '6E 211' }])))).toEqual([]);
    expect(refused(parseBookingServiceForm(flight([{ airline: 'Air India', no: 'AI - 470', was: 'AI 470' }, { airline: 'IndiGo', no: '6E 212', was: '6E 211' }]))))
      .toEqual([`${B.segmentFlightNo}[1]`]);
  });
  it('the database hint maps back to the same field', () => {
    expect(serviceHintField('segments[0].flightNo')).toBe(`${B.segmentFlightNo}[0]`);
    expect(B.segmentFlightNoWas).toBe('segmentFlightNoWas');
  });
});
