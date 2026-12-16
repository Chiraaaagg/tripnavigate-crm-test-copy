import { PRETOUR_REFUSAL_TEXT, PRETOUR_TEXT, PROCUREMENT_ERROR_TEXT, type PretourKind, type PretourState } from './contracts';
import type { PretourErrorCode } from './pretour-commands';

/**
 * Pure parsing of the two pre-tour forms (issues batch 2, PU2, item 21;
 * contract sections 3.6 point 7 and 5.4). No server imports: the unit tests,
 * the card and the server actions share it. The actor, company, Deal and
 * kind are never read from the form: the database derives them from the
 * task. The database checks every rule again; this is the mirror, so the
 * card can show the refusal under the field before anything is sent.
 */

export const PRETOUR_FIELD = {
  taskId: 'taskId',
  rowVersion: 'rowVersion',
  requestId: 'requestId',
  confirmedWith: 'confirmedWith',
  note: 'note',
  driverName: 'driverName',
  driverMobile: 'driverMobile',
  vehicleNumber: 'vehicleNumber',
} as const;

/** Same limits as the database (20261217000200 checks, 20261217000210 point 7). */
export const PRETOUR_LIMITS = {
  nameMin: 2,
  nameMax: 120,
  noteMax: 300,
  mobile: /^[0-9+() -]{6,20}$/,
  vehicle: /^[A-Z0-9][A-Z0-9 -]{2,18}[A-Z0-9]$/,
} as const;

/** The form fields a refusal can point at. */
export type PretourFormField = 'confirmedWith' | 'driverName' | 'driverMobile' | 'vehicleNumber' | 'note';
export const PRETOUR_FORM_FIELDS: readonly PretourFormField[] = ['confirmedWith', 'driverName', 'driverMobile', 'vehicleNumber', 'note'];

export interface PretourReconfirmValue {
  taskId: string;
  expectedRowVersion: number;
  requestId: string;
  fields: { confirmedWith: string; note: string | null };
}

export interface PretourDriverValue {
  taskId: string;
  expectedRowVersion: number;
  requestId: string;
  fields: { driverName: string; driverMobile: string; vehicleNumber: string; note: string | null };
}

/** `field` null: the hidden parts (task, version, request id) are wrong, not something the person typed. */
export type PretourParsed<T> = { ok: true; value: T } | { ok: false; field: PretourFormField | null };

/** Saved-check data returned to the card. */
export interface PretourSavedData {
  outcome: 'created' | 'updated' | 'existing';
  checkId: string;
  rowVersion: number;
  state: PretourState | null;
}

/** What the two server actions return (fits DecisionResult of the shared client forms). */
export type PretourActionResult =
  | { ok: true; data: PretourSavedData; message: string }
  | {
      ok: false;
      code: PretourErrorCode | 'session' | 'unexpected';
      message: string;
      /** What the person typed, returned so the refused form shows it again. */
      values?: Record<string, string>;
      /** The field to mark and focus. */
      field?: PretourFormField;
    };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ONE_LINE_CONTROL = /[\u0000-\u001f\u007f]/;
/** Line breaks are allowed in a note; no other control character (a tab included). */
const NOTE_CONTROL = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f]/;

function raw(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

function uuid(formData: FormData, name: string): string | null {
  const value = raw(formData, name).trim();
  return UUID.test(value) ? value.toLowerCase() : null;
}

function rowVersion(formData: FormData): number | null {
  const value = raw(formData, PRETOUR_FIELD.rowVersion).trim();
  if (!/^(0|[1-9][0-9]{0,8})$/.test(value)) return null;
  return Number(value);
}

const chars = (s: string) => [...s].length;

/** A one-line name of 2 to 120 characters, trimmed; null when missing or not valid. */
export function pretourName(value: string): string | null {
  const v = value.trim();
  if (chars(v) < PRETOUR_LIMITS.nameMin || chars(v) > PRETOUR_LIMITS.nameMax || ONE_LINE_CONTROL.test(v)) return null;
  return v;
}

/** The driver's mobile as typed (digits, +, spaces, brackets, hyphens; 6 to 20 characters), trimmed; null when not valid. */
export function pretourMobile(value: string): string | null {
  const v = value.trim();
  return PRETOUR_LIMITS.mobile.test(v) ? v : null;
}

/** The vehicle number upper-cased with inner spaces collapsed ("rj19  ca 1234" gives "RJ19 CA 1234"); null when not valid. */
export function pretourVehicle(value: string): string | null {
  const v = value.trim().toUpperCase().replace(/ +/g, ' ');
  return PRETOUR_LIMITS.vehicle.test(v) ? v : null;
}

/** The optional note: empty gives null; undefined when too long or holding a control character other than a line break. */
export function pretourNote(value: string): string | null | undefined {
  const v = value.trim();
  if (v === '') return null;
  if (chars(v) > PRETOUR_LIMITS.noteMax || NOTE_CONTROL.test(v)) return undefined;
  return v;
}

function hidden(formData: FormData): { taskId: string; expectedRowVersion: number; requestId: string } | null {
  const taskId = uuid(formData, PRETOUR_FIELD.taskId);
  const requestId = uuid(formData, PRETOUR_FIELD.requestId);
  const version = rowVersion(formData);
  if (!taskId || !requestId || version === null) return null;
  return { taskId, expectedRowVersion: version, requestId };
}

/** Fields: taskId, rowVersion, requestId, confirmedWith, note. */
export function parsePretourReconfirmForm(formData: FormData): PretourParsed<PretourReconfirmValue> {
  const base = hidden(formData);
  if (!base) return { ok: false, field: null };
  const confirmedWith = pretourName(raw(formData, PRETOUR_FIELD.confirmedWith));
  if (!confirmedWith) return { ok: false, field: 'confirmedWith' };
  const note = pretourNote(raw(formData, PRETOUR_FIELD.note));
  if (note === undefined) return { ok: false, field: 'note' };
  return { ok: true, value: { ...base, fields: { confirmedWith, note } } };
}

/** Fields: taskId, rowVersion, requestId, driverName, driverMobile, vehicleNumber, note. */
export function parsePretourDriverForm(formData: FormData): PretourParsed<PretourDriverValue> {
  const base = hidden(formData);
  if (!base) return { ok: false, field: null };
  const driverName = pretourName(raw(formData, PRETOUR_FIELD.driverName));
  if (!driverName) return { ok: false, field: 'driverName' };
  const driverMobile = pretourMobile(raw(formData, PRETOUR_FIELD.driverMobile));
  if (!driverMobile) return { ok: false, field: 'driverMobile' };
  const vehicleNumber = pretourVehicle(raw(formData, PRETOUR_FIELD.vehicleNumber));
  if (!vehicleNumber) return { ok: false, field: 'vehicleNumber' };
  const note = pretourNote(raw(formData, PRETOUR_FIELD.note));
  if (note === undefined) return { ok: false, field: 'note' };
  return { ok: true, value: { ...base, fields: { driverName, driverMobile, vehicleNumber, note } } };
}

/** The values a refused form shows again (what the person typed; never sent anywhere else). */
export function pretourFormValues(formData: FormData, kind: PretourKind): Record<string, string> {
  const names: string[] =
    kind === 'hotel_reconfirm'
      ? [PRETOUR_FIELD.confirmedWith, PRETOUR_FIELD.note]
      : [PRETOUR_FIELD.driverName, PRETOUR_FIELD.driverMobile, PRETOUR_FIELD.vehicleNumber, PRETOUR_FIELD.note];
  return Object.fromEntries(names.map((n) => [n, raw(formData, n)]));
}

/** The field error under a form field (section 5.4). */
export function pretourFieldError(field: PretourFormField): string {
  return PRETOUR_TEXT.fieldErrors[field];
}

function isFormField(value: string | null): value is PretourFormField {
  return value !== null && (PRETOUR_FORM_FIELDS as readonly string[]).includes(value);
}

/**
 * The message (and field) for a refusal of either command (contract 5.6). `hint` is the database's hint: the
 * refused field for invalid_input, or why the check is not ready for not_ready.
 */
export function pretourRefusal(code: PretourErrorCode | 'session', hint: string | null): { message: string; field?: PretourFormField } {
  switch (code) {
    case 'not_ready':
      if (hint === 'not_confirmed' || hint === 'too_early' || hint === 'trip_cancelled' || hint === 'no_date') {
        return { message: PRETOUR_REFUSAL_TEXT[hint] };
      }
      return { message: PROCUREMENT_ERROR_TEXT.not_ready };
    case 'invalid_input':
      return isFormField(hint) ? { message: pretourFieldError(hint), field: hint } : { message: PROCUREMENT_ERROR_TEXT.invalid_input };
    case 'version_changed':
      return { message: PRETOUR_REFUSAL_TEXT.version_changed };
    case 'not_authorized':
      return { message: PRETOUR_REFUSAL_TEXT.not_authorized };
    case 'service_removed':
      return { message: PRETOUR_REFUSAL_TEXT.service_removed };
    case 'duplicate_request':
      return { message: PROCUREMENT_ERROR_TEXT.duplicate_request };
    case 'session':
      return { message: PROCUREMENT_ERROR_TEXT.session };
  }
}

/** The success line of a saved check. */
export function pretourSavedMessage(kind: PretourKind): string {
  return kind === 'hotel_reconfirm' ? PRETOUR_TEXT.hotel.success : PRETOUR_TEXT.driver.success;
}
