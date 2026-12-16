import { describe, expect, it } from 'vitest';
import { PRETOUR_REFUSAL_TEXT, PRETOUR_TEXT, PROCUREMENT_ERROR_TEXT } from '@/modules/procurement/contracts';
import { DealPretourRowSchema, mapPretourError, PretourDetailSchema, PretourSummarySchema } from '@/modules/procurement/pretour-commands';
import {
  PRETOUR_FIELD,
  parsePretourDriverForm,
  parsePretourReconfirmForm,
  pretourFormValues,
  pretourMobile,
  pretourName,
  pretourNote,
  pretourRefusal,
  pretourSavedMessage,
  pretourVehicle,
} from '@/modules/procurement/pretour-forms';

/**
 * Issues batch 2 (PU2), item 21: the pure parsing of the two pre-tour forms
 * (same limits as the database, 20261217000200 and 0210 point 7), the
 * refusal mapping of contract section 5.6 and the read schemas. The database
 * checks every rule again (tests/db/pu2-pretour.test.ts). Synthetic values.
 */

const TASK = '11111111-1111-4111-8111-111111111111';
const REQUEST = '22222222-2222-4222-8222-222222222222';

function form(over: Record<string, string | undefined> = {}): FormData {
  const values: Record<string, string | undefined> = {
    [PRETOUR_FIELD.taskId]: TASK,
    [PRETOUR_FIELD.rowVersion]: '0',
    [PRETOUR_FIELD.requestId]: REQUEST,
    ...over,
  };
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) if (v !== undefined) fd.set(k, v);
  return fd;
}

describe('parsePretourReconfirmForm', () => {
  it('who confirmed (trimmed) and an optional note', () => {
    expect(parsePretourReconfirmForm(form({ confirmedWith: '  Synthetic Desk Clerk ', note: 'Early check-in agreed.' }))).toEqual({
      ok: true,
      value: { taskId: TASK, expectedRowVersion: 0, requestId: REQUEST, fields: { confirmedWith: 'Synthetic Desk Clerk', note: 'Early check-in agreed.' } },
    });
    expect(parsePretourReconfirmForm(form({ confirmedWith: 'Sy', note: '   ' }))).toMatchObject({ ok: true, value: { fields: { confirmedWith: 'Sy', note: null } } });
  });

  it('who confirmed is 2 to 120 characters on one line; the note at most 300 with line breaks allowed', () => {
    for (const confirmedWith of [undefined, '', ' ', 'A', 'x'.repeat(121), 'Two\nlines', 'Tab\there']) {
      expect(parsePretourReconfirmForm(form({ confirmedWith })), String(confirmedWith)).toEqual({ ok: false, field: 'confirmedWith' });
    }
    expect(parsePretourReconfirmForm(form({ confirmedWith: 'x'.repeat(120) })).ok).toBe(true);
    expect(parsePretourReconfirmForm(form({ confirmedWith: 'Synthetic', note: 'Line one\nLine two' })).ok).toBe(true);
    expect(parsePretourReconfirmForm(form({ confirmedWith: 'Synthetic', note: 'x'.repeat(300) })).ok).toBe(true);
    expect(parsePretourReconfirmForm(form({ confirmedWith: 'Synthetic', note: 'x'.repeat(301) }))).toEqual({ ok: false, field: 'note' });
    expect(parsePretourReconfirmForm(form({ confirmedWith: 'Synthetic', note: 'tab\tinside' }))).toEqual({ ok: false, field: 'note' });
  });

  it('a wrong task, row version or request id is not a typed field (field null)', () => {
    for (const over of [{ taskId: 'nope' }, { requestId: '' }, { rowVersion: '-1' }, { rowVersion: '1.5' }, { rowVersion: '' }, { rowVersion: '01' }]) {
      expect(parsePretourReconfirmForm(form({ confirmedWith: 'Synthetic', ...over })), JSON.stringify(over)).toEqual({ ok: false, field: null });
    }
    expect(parsePretourReconfirmForm(form({ confirmedWith: 'Synthetic', rowVersion: '3' }))).toMatchObject({ ok: true, value: { expectedRowVersion: 3 } });
  });
});

describe('parsePretourDriverForm', () => {
  const driver = { driverName: 'Synthetic Driver', driverMobile: '+91 98765 00011', vehicleNumber: 'rj19  ca 1234' };

  it('name, mobile as typed (trimmed), vehicle number upper-cased with inner spaces collapsed', () => {
    expect(parsePretourDriverForm(form(driver))).toEqual({
      ok: true,
      value: { taskId: TASK, expectedRowVersion: 0, requestId: REQUEST,
        fields: { driverName: 'Synthetic Driver', driverMobile: '+91 98765 00011', vehicleNumber: 'RJ19 CA 1234', note: null } },
    });
  });

  it('the first wrong field is named, in form order', () => {
    expect(parsePretourDriverForm(form({ ...driver, driverName: 'X' }))).toEqual({ ok: false, field: 'driverName' });
    expect(parsePretourDriverForm(form({ ...driver, driverName: 'X', driverMobile: '' }))).toEqual({ ok: false, field: 'driverName' });
    expect(parsePretourDriverForm(form({ ...driver, driverMobile: '12345' }))).toEqual({ ok: false, field: 'driverMobile' });
    expect(parsePretourDriverForm(form({ ...driver, vehicleNumber: '-RJ19' }))).toEqual({ ok: false, field: 'vehicleNumber' });
    expect(parsePretourDriverForm(form({ ...driver, note: 'x'.repeat(301) }))).toEqual({ ok: false, field: 'note' });
  });

  it('mobile: digits, +, spaces, brackets and hyphens, 6 to 20 characters', () => {
    for (const ok of ['987650', '+91 98765-00011', '(0291) 255 0000', '1'.repeat(20)]) expect(pretourMobile(ok), ok).toBe(ok);
    for (const bad of ['', '98765', '1'.repeat(21), '98765 0001x', '98765.00011', '+91/98765']) expect(pretourMobile(bad), bad).toBeNull();
    expect(pretourMobile('  9876500011 ')).toBe('9876500011');
  });

  it('vehicle number: 4 to 20 characters, letters and digits at both ends', () => {
    expect(pretourVehicle('rj19 ca 1234')).toBe('RJ19 CA 1234');
    expect(pretourVehicle(' DL 1C   AB-1234 ')).toBe('DL 1C AB-1234');
    expect(pretourVehicle('ab12')).toBe('AB12');
    expect(pretourVehicle('RJ19 CA 1234 ')).toBe('RJ19 CA 1234');
    for (const bad of ['', 'AB1', '-RJ19', 'RJ19-', 'RJ19_CA', 'R'.repeat(21), 'RJ19/CA']) expect(pretourVehicle(bad), bad).toBeNull();
  });

  it('name and note helpers', () => {
    expect(pretourName(' Synthetic ')).toBe('Synthetic');
    expect(pretourName('A')).toBeNull();
    expect(pretourName('x'.repeat(121))).toBeNull();
    expect(pretourNote('')).toBeNull();
    expect(pretourNote(' a\r\nb ')).toBe('a\r\nb');
    expect(pretourNote('bell\u0007')).toBeUndefined();
  });

  it('a refused form gets back what was typed, per kind', () => {
    const fd = form({ ...driver, note: 'kept', confirmedWith: 'not a driver field' });
    expect(pretourFormValues(fd, 'driver_details')).toEqual({ ...driver, note: 'kept' });
    expect(pretourFormValues(form({ confirmedWith: 'Synthetic' }), 'hotel_reconfirm')).toEqual({ confirmedWith: 'Synthetic', note: '' });
  });
});

describe('refusals (contract section 5.6)', () => {
  it('maps tokens by SQLSTATE; conflicts accept PT409 and 40001; a missing function is told apart', () => {
    expect(mapPretourError({ code: '55000', message: 'not_ready' })).toBe('not_ready');
    expect(mapPretourError({ code: '55000', message: 'service_removed' })).toBe('service_removed');
    expect(mapPretourError({ code: '22023', message: 'invalid_input' })).toBe('invalid_input');
    expect(mapPretourError({ code: 'PT409', message: 'version_changed' })).toBe('version_changed');
    expect(mapPretourError({ code: '40001', message: 'duplicate_request' })).toBe('duplicate_request');
    expect(mapPretourError({ code: '42501', message: 'permission denied' })).toBe('not_authorized');
    expect(mapPretourError({ code: 'PGRST301', message: 'JWT expired' })).toBe('session');
    expect(mapPretourError({ code: 'PGRST202', message: 'Could not find the function' })).toBe('missing');
    expect(mapPretourError({ code: 'XX000', message: 'boom' })).toBeNull();
    // A token with the wrong state is not trusted.
    expect(mapPretourError({ code: 'P0001', message: 'not_ready' })).toBeNull();
  });

  it('the message and field for each refusal', () => {
    expect(pretourRefusal('not_ready', 'not_confirmed')).toEqual({ message: 'This is for bookings the supplier has confirmed. Confirm the booking first.' });
    expect(pretourRefusal('not_ready', 'too_early')).toEqual({ message: 'You can tick this from 3 days before check-in.' });
    expect(pretourRefusal('not_ready', 'trip_cancelled')).toEqual({ message: 'This trip is cancelled. Nothing was saved.' });
    expect(pretourRefusal('not_ready', 'no_date')).toEqual({ message: 'This service has no date, so there is no check before travel.' });
    expect(pretourRefusal('not_ready', null)).toEqual({ message: PROCUREMENT_ERROR_TEXT.not_ready });
    expect(pretourRefusal('version_changed', null)).toEqual({ message: 'Someone else saved this just now. Reload the page to see it. Nothing was saved.' });
    expect(pretourRefusal('not_authorized', null)).toEqual({ message: 'Only the person holding this task can save this.' });
    expect(pretourRefusal('service_removed', null)).toEqual({ message: PRETOUR_REFUSAL_TEXT.service_removed });
    expect(pretourRefusal('duplicate_request', null)).toEqual({ message: PROCUREMENT_ERROR_TEXT.duplicate_request });
    expect(pretourRefusal('session', null)).toEqual({ message: PROCUREMENT_ERROR_TEXT.session });
    expect(pretourRefusal('invalid_input', 'driverMobile')).toEqual({ message: 'Enter the driver’s mobile number, 6 to 20 digits.', field: 'driverMobile' });
    expect(pretourRefusal('invalid_input', 'confirmedWith')).toEqual({ message: 'Enter the name of the person at the hotel who confirmed.', field: 'confirmedWith' });
    expect(pretourRefusal('invalid_input', 'vehicleNumber')).toEqual({ message: PRETOUR_TEXT.fieldErrors.vehicleNumber, field: 'vehicleNumber' });
    expect(pretourRefusal('invalid_input', 'note')).toEqual({ message: 'Keep the note under 300 characters.', field: 'note' });
    expect(pretourRefusal('invalid_input', 'requestId')).toEqual({ message: PROCUREMENT_ERROR_TEXT.invalid_input });
    expect(pretourSavedMessage('hotel_reconfirm')).toBe('Saved. The hotel is reconfirmed.');
    expect(pretourSavedMessage('driver_details')).toBe('Driver details saved.');
  });

  it('no refusal or success message has an em dash', () => {
    const all = [
      ...['not_confirmed', 'too_early', 'trip_cancelled', 'no_date'].map((h) => pretourRefusal('not_ready', h).message),
      ...Object.values(PRETOUR_TEXT.fieldErrors),
      pretourSavedMessage('hotel_reconfirm'),
      pretourSavedMessage('driver_details'),
    ];
    for (const m of all) expect(m).not.toContain('—');
  });
});

describe('read schemas', () => {
  const summary = { kind: 'driver_details', startOn: '2026-12-20', dueOn: '2026-12-17', state: 'due', doneAt: null, doneByName: null, rowVersion: 0, canDo: true };
  const detail = { ...summary, confirmedWith: null, note: null, driverName: 'Synthetic Driver', driverMobile: '9876500011', vehicleNumber: 'RJ19 CA 1234',
    savedForOtherDate: false };

  it('the list summary never keeps a driver field, even if one were sent', () => {
    const parsed = PretourSummarySchema.parse(detail);
    expect(Object.keys(parsed).sort()).toEqual(['canDo', 'doneAt', 'doneByName', 'dueOn', 'kind', 'rowVersion', 'startOn', 'state']);
  });

  it('the detail and the Deal row keep the driver fields; the Deal row has no canDo', () => {
    expect(PretourDetailSchema.parse(detail)).toEqual(detail);
    const row = DealPretourRowSchema.parse({ ...detail, taskId: TASK, serviceItemId: REQUEST });
    expect(row).not.toHaveProperty('canDo');
    expect(row).toMatchObject({ driverName: 'Synthetic Driver', taskId: TASK });
  });

  it('refuses an unknown kind or state, and a done time that is not a time', () => {
    expect(PretourSummarySchema.safeParse({ ...summary, kind: 'activity' }).success).toBe(false);
    expect(PretourSummarySchema.safeParse({ ...summary, state: 'late' }).success).toBe(false);
    expect(PretourSummarySchema.safeParse({ ...summary, doneAt: 'yesterday' }).success).toBe(false);
    expect(PretourSummarySchema.safeParse({ ...summary, state: 'done', doneAt: '2026-12-17T10:00:00.123456+00:00', doneByName: 'Synthetic Purchase' }).success).toBe(true);
  });
});
