'use client';

import { useCallback, useLayoutEffect, useRef } from 'react';
import { cn } from '@/components/ui/cn';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { SearchCombobox, type ComboResult } from '@/components/ui/search-combobox';
import { findAirline, flightNoFor, searchAirlines, splitFlightNo, type Airline } from '@/lib/airlines/airlines';

/*
 * Airline and flight number of the Book now flight drawer (batch 4, BN3,
 * owner issue 07, contract 4.3). The airline is a search over the list kept
 * in code (src/lib/airlines); typing stays allowed for an airline that is not
 * in it. Once the airline is recognised the flight number shows the airline's
 * code as a fixed prefix and takes 1 to 4 digits, saved as "AI - 470". A
 * number saved earlier in another shape under that airline ("IX 123", "470A")
 * stays as typed in the plain box until staff change it; clearing the box
 * switches to the prefix layout. An airline that is not in the list keeps the
 * plain box as before.
 *
 * 21st.dev: "input prefix" searched with synthetic content for the fixed code
 * prefix (see record.md); built from the existing Input and Field parts.
 */

export const AIRLINE_TEXT = {
  placeholder: 'Type the airline or its code',
  noMatch: 'Not in the list. Keep typing the airline name.',
  codeHint: (code: string) => `Code ${code} comes from the airline. Type 1 to 4 digits.`,
  kept: 'Saved earlier in another format. It stays as it is unless you change it.',
} as const;

export function AirlineField({ id, value, onChange, disabled }: { id: string; value: string; onChange: (text: string) => void; disabled?: boolean }) {
  const search = useCallback(async (q: string): Promise<ComboResult<Airline>> => ({ ok: true, items: searchAirlines(q), more: false }), []);
  return (
    <Field htmlFor={id} label="Airline" optional>
      {/* Leaving the box replaces text the list recognises (a code or another spelling) with the list name. */}
      <div
        onBlur={() => {
          const a = findAirline(value);
          if (a && a.name !== value) onChange(a.name);
        }}
      >
        <SearchCombobox<Airline>
          id={id}
          name="segmentAirline"
          value={value}
          onValueChange={onChange}
          search={search}
          keyOf={(a) => a.code}
          textOf={(a) => `${a.name}, ${a.code}`}
          renderOption={(a) => (
            <span>
              <span className="font-medium text-ink">{a.name}</span> <span className="text-sm text-quiet">{a.code}</span>
            </span>
          )}
          onPick={(a) => onChange(a.name)}
          minQuery={1}
          placeholder={AIRLINE_TEXT.placeholder}
          noMatchText={AIRLINE_TEXT.noMatch}
          maxLength={60}
          disabled={disabled}
        />
      </div>
    </Field>
  );
}

/** How the number box shows: the locked code with digits, or the plain text box. */
export function flightNoLayout(airline: string, value: string): { kind: 'prefix'; code: string; digits: string } | { kind: 'plain' } {
  const a = findAirline(airline);
  if (!a) return { kind: 'plain' };
  if (value.trim() === '') return { kind: 'prefix', code: a.code, digits: '' };
  const digits = splitFlightNo(a.code, value);
  return digits === null ? { kind: 'plain' } : { kind: 'prefix', code: a.code, digits };
}

/** The number to post: "CODE - digits" when the airline is recognised and the number fits; else as typed. */
export function flightNoToPost(airline: string, value: string): string {
  const l = flightNoLayout(airline, value);
  return l.kind === 'prefix' ? (l.digits === '' ? '' : flightNoFor(l.code, l.digits)) : value.trim();
}

export function FlightNumberField({
  id,
  airline,
  value,
  storedValue,
  onChange,
  error,
  disabled,
}: {
  id: string;
  airline: string;
  value: string;
  /** The number as the drawer loaded it ('' for a new flight). */
  storedValue: string;
  onChange: (text: string) => void;
  error?: string | null;
  disabled?: boolean;
}) {
  const l = flightNoLayout(airline, value);
  // Batch 4 review: typing that switches the layout (clearing a plain number shows the code prefix)
  // mounts the other box; focus goes back to it, caret at the end, so typing carries on. A switch
  // caused elsewhere (the airline box) never takes focus.
  const typedSwitch = useRef(false);
  const shown = useRef(l.kind);
  useLayoutEffect(() => {
    if (shown.current === l.kind) return;
    shown.current = l.kind;
    if (!typedSwitch.current) return;
    typedSwitch.current = false;
    const el = document.getElementById(id);
    if (el instanceof HTMLInputElement && document.activeElement !== el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [l.kind, id]);
  const typed = (next: string) => {
    typedSwitch.current = flightNoLayout(airline, next).kind !== l.kind;
    onChange(next);
  };
  if (l.kind === 'prefix') {
    const hintId = `${id}-hint`;
    return (
      <Field htmlFor={id} label="Flight number" optional hint={AIRLINE_TEXT.codeHint(l.code)} error={error ?? undefined}>
        <div className="flex items-stretch">
          <span aria-hidden="true" className={cn('inline-flex shrink-0 items-center rounded-l-control border border-r-0 border-control bg-wash px-3 font-medium whitespace-pre text-ink', disabled && 'text-quiet')}>
            {`${l.code} - `}
          </span>
          <Input
            id={id}
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            value={l.digits}
            onChange={(e) => {
              const digits = e.target.value.replace(/\D/g, '').slice(0, 4);
              typed(digits === '' ? '' : flightNoFor(l.code, digits));
            }}
            aria-label={`Flight number, digits after ${l.code}`}
            aria-describedby={[hintId, error ? `${id}-error` : null].filter(Boolean).join(' ')}
            invalid={Boolean(error)}
            disabled={disabled}
            className="rounded-l-none"
          />
        </div>
      </Field>
    );
  }
  const kept = findAirline(airline) !== null && value.trim() !== '' && value.trim().toUpperCase() === storedValue.trim().toUpperCase();
  return (
    <Field htmlFor={id} label="Flight number" optional hint={kept ? AIRLINE_TEXT.kept : undefined} error={error ?? undefined}>
      <Input
        id={id}
        name="segmentFlightNo"
        autoComplete="off"
        maxLength={12}
        value={value}
        onChange={(e) => typed(e.target.value)}
        aria-describedby={[kept ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined}
        invalid={Boolean(error)}
        disabled={disabled}
      />
    </Field>
  );
}
