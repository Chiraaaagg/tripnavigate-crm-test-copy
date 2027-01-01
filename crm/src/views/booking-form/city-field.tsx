'use client';

import { Field, fieldDescribedBy } from '@/components/ui/field';
import { SearchCombobox, type ComboResult } from '@/components/ui/search-combobox';
import { cityLabel, countryName, loadCities, searchCities, type City } from '@/lib/places/search';

/*
 * City box of the booking form (batch 4, BN3, items 01 and 11): a search over
 * the city list kept in code (src/lib/places), with typing still allowed. The
 * typed or picked text is the value, and the stored value is the plain name,
 * so a city that is not in the list, or a stored spelling, shows and posts
 * exactly as typed. Used by the hotel drawer, Bill To and the shared customer
 * fields (Add customer, Accounts customer check). No hint line, so the field
 * keeps the height of the text box it replaces. Reuses SearchCombobox
 * (keyboard: arrows, Enter, Escape; results announced in its status line).
 */

export const CITY_FIELD_TEXT = {
  label: 'City',
  placeholder: 'Type 2 letters to search',
  noMatch: 'Not in the list. Keep typing the city name.',
} as const;

/** Module-level so the combobox's search effect sees one stable function. */
async function searchCityOptions(query: string): Promise<ComboResult<City>> {
  return { ok: true, items: searchCities(await loadCities(), query), more: false };
}

const cityKey = (c: City) => `${c.name}|${c.country}`;

function CityOption({ c }: { c: City }) {
  return (
    <>
      <span className="font-semibold text-ink">{c.name}</span>
      {c.country !== 'IN' ? <span className="text-sm text-quiet">{countryName(c.country)}</span> : null}
    </>
  );
}

export interface CityFieldProps {
  id: string;
  name: string;
  label?: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  maxLength?: number;
  disabled?: boolean;
  className?: string;
}

export function CityField({ id, name, label = CITY_FIELD_TEXT.label, value, onChange, error, maxLength = 120, disabled, className }: CityFieldProps) {
  return (
    <Field htmlFor={id} label={label} error={error ?? undefined} className={className}>
      <SearchCombobox<City>
        id={id}
        name={name}
        value={value}
        onValueChange={onChange}
        search={searchCityOptions}
        keyOf={cityKey}
        textOf={cityLabel}
        renderOption={(c) => <CityOption c={c} />}
        onPick={(c) => onChange(c.name)}
        placeholder={CITY_FIELD_TEXT.placeholder}
        noMatchText={CITY_FIELD_TEXT.noMatch}
        maxLength={maxLength}
        invalid={Boolean(error)}
        aria-describedby={fieldDescribedBy(id, { error })}
        disabled={disabled}
      />
    </Field>
  );
}
