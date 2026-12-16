'use client';

import Link from 'next/link';
import { useCallback, useState } from 'react';
import { type ComboResult, SearchCombobox } from '@/components/ui/search-combobox';
import { PU2_TEXT, type SupplierChoice } from '@/modules/procurement/contracts';
import type { CatalogueHotelOption, CatalogueHotelSearch } from '../suppliers/types';

/*
 * "Supplier or hotel" (Issues batch 2, PU2, item 16, contract 5.1 and 5.3).
 * One type-ahead over every active supplier of the company that is not
 * flight-only (no service type or city filter, owner Q5) and, on a hotel
 * task, the hotel list. Suppliers who sell the booked hotel come first. The
 * list opens on focus (minQuery 0). It renders no form field of its own
 * except the combobox text (unnamed): the caller writes the hidden
 * supplierId or supplierHotelId. Typing after a pick clears the pick.
 * Built on the shared SearchCombobox (keyboard: arrows and Enter, Escape
 * closes); group headings are a non-selectable first line inside the first
 * option of each group. 21st.dev "combobox" was looked at for the grouped
 * list; nothing copied.
 */

export type SupplierPickValue = { supplierId: string } | { hotelId: string } | null;

export type PickerGroup = 'first' | 'suppliers' | 'hotels';

export type PickerItem =
  | { type: 'supplier'; group: 'first' | 'suppliers'; heading: string | null; supplier: SupplierChoice }
  | { type: 'hotel'; group: 'hotels'; heading: string | null; hotel: CatalogueHotelOption };

export const PICKER_SUPPLIER_CAP = 30;
export const PICKER_HOTEL_CAP = 10;
/** Hotels are searched from this many letters on (the hotel search's own minimum). */
export const PICKER_HOTEL_MIN = 2;

const GROUP_HEADING: Record<PickerGroup, string> = {
  first: PU2_TEXT.groupFirst,
  suppliers: PU2_TEXT.groupSuppliers,
  hotels: PU2_TEXT.groupHotels,
};

function contains(haystack: string | null | undefined, needle: string): boolean {
  return !!haystack && haystack.toLocaleLowerCase('en').includes(needle);
}

/**
 * Suppliers whose name or city contains the text (ignoring case): the
 * "Sell this hotel" group first, then by name; at most 30. Empty text lists
 * them all (up to the cap).
 */
export function matchSuppliers(
  query: string,
  suppliers: readonly SupplierChoice[],
  firstIds: readonly string[],
): { items: Array<{ supplier: SupplierChoice; first: boolean }>; more: boolean } {
  const q = query.trim().toLocaleLowerCase('en');
  const first = new Set(firstIds);
  const byName = (a: SupplierChoice, b: SupplierChoice) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.supplierId.localeCompare(b.supplierId);
  const hits = suppliers.filter((s) => q === '' || contains(s.name, q) || contains(s.city, q));
  const ordered = [...hits.filter((s) => first.has(s.supplierId)).sort(byName), ...hits.filter((s) => !first.has(s.supplierId)).sort(byName)];
  return { items: ordered.slice(0, PICKER_SUPPLIER_CAP).map((s) => ({ supplier: s, first: first.has(s.supplierId) })), more: ordered.length > PICKER_SUPPLIER_CAP };
}

/** Headings go on the first item of each group, unless the list holds only plain suppliers. */
function withHeadings(items: PickerItem[]): PickerItem[] {
  const groups = new Set(items.map((i) => i.group));
  const show = groups.size > 1 || !groups.has('suppliers');
  let last: PickerGroup | null = null;
  return items.map((item) => {
    const heading = show && item.group !== last ? GROUP_HEADING[item.group] : null;
    last = item.group;
    return { ...item, heading };
  });
}

/**
 * The picker's search: matching suppliers (first group first), then, when a
 * hotel search is given and the text has 2 or more letters, up to 10 hotels
 * from the hotel list. A failed hotel search still lists the suppliers.
 */
export async function pickerSearch(
  query: string,
  opts: { suppliers: readonly SupplierChoice[]; firstIds: readonly string[]; searchHotels?: CatalogueHotelSearch | null },
): Promise<ComboResult<PickerItem>> {
  const sup = matchSuppliers(query, opts.suppliers, opts.firstIds);
  const items: PickerItem[] = sup.items.map(({ supplier, first }) => ({ type: 'supplier', group: first ? 'first' : 'suppliers', heading: null, supplier }));
  let more = sup.more;
  const q = query.trim();
  if (opts.searchHotels && q.length >= PICKER_HOTEL_MIN) {
    let hotels: Awaited<ReturnType<CatalogueHotelSearch>>;
    try {
      hotels = await opts.searchHotels(q);
    } catch {
      hotels = { ok: false, message: 'Search did not work. Try again, or type the details.' };
    }
    if (hotels.ok) {
      for (const hotel of hotels.items.slice(0, PICKER_HOTEL_CAP)) items.push({ type: 'hotel', group: 'hotels', heading: null, hotel });
      more = more || hotels.more || hotels.items.length > PICKER_HOTEL_CAP;
    } else if (items.length === 0) {
      return hotels;
    }
  }
  return { ok: true, items: withHeadings(items), more };
}

/** Line 2 of an option: "Supplier · Jodhpur", "Hotel · Jodhpur · Old City · 4 star". */
export function pickerOptionDetail(item: PickerItem): string {
  return item.type === 'supplier' ? PU2_TEXT.optionSupplier(item.supplier.city) : PU2_TEXT.optionHotel(item.hotel.city, item.hotel.area, item.hotel.category);
}

/** What a screen reader hears for an option: name, detail, and its group. */
export function pickerOptionText(item: PickerItem): string {
  const name = item.type === 'supplier' ? item.supplier.name : item.hotel.name;
  return `${name}, ${pickerOptionDetail(item)}. ${GROUP_HEADING[item.group]}.`;
}

export function pickerKey(item: PickerItem): string {
  return item.type === 'supplier' ? `s:${item.supplier.supplierId}` : `h:${item.hotel.hotelId}`;
}

/** The pick after the person types in the box: any typing clears a pick. */
export function pickAfterTyping(_value: SupplierPickValue): SupplierPickValue {
  return null;
}

/** The text the box shows for a pick made outside the box (a preselected supplier); null keeps the typed text. */
export function textForPick(value: SupplierPickValue, suppliers: readonly SupplierChoice[]): string | null {
  if (!value || !('supplierId' in value)) return null;
  return suppliers.find((s) => s.supplierId === value.supplierId)?.name ?? null;
}

export interface SupplierPickerProps {
  id: string;
  suppliers: SupplierChoice[];
  /** Suppliers who sell the booked hotel, shown first under "Sell this hotel". */
  firstIds: string[];
  /** Hotel tasks: the hotel list search (adds "Hotels from the hotel list"). */
  searchHotels?: CatalogueHotelSearch | null;
  value: SupplierPickValue;
  /** The picked hotel comes with the change, so the caller can fill "Hotel offered" and name it. */
  onChange: (value: SupplierPickValue, hotel?: CatalogueHotelOption) => void;
  invalid?: boolean;
  'aria-describedby'?: string;
}

export function SupplierPicker({ id, suppliers, firstIds, searchHotels, value, onChange, invalid, 'aria-describedby': describedBy }: SupplierPickerProps) {
  const [text, setText] = useState(() => textForPick(value, suppliers) ?? '');
  const [seen, setSeen] = useState(value);
  // A pick made outside the box (preselection, a reset after saving) shows its name.
  if (value !== seen) {
    setSeen(value);
    const next = textForPick(value, suppliers);
    if (next !== null && next !== text) setText(next);
  }
  const search = useCallback((q: string) => pickerSearch(q, { suppliers, firstIds, searchHotels }), [suppliers, firstIds, searchHotels]);
  return (
    <SearchCombobox<PickerItem>
      id={id}
      value={text}
      placeholder={PU2_TEXT.pickerPlaceholder}
      minQuery={0}
      onValueChange={(x) => {
        setText(x);
        if (value) onChange(pickAfterTyping(value));
      }}
      search={search}
      keyOf={pickerKey}
      textOf={pickerOptionText}
      renderOption={(item) => (
        <>
          {item.heading ? (
            <span aria-hidden="true" className="text-xs font-semibold tracking-wide text-quiet uppercase">
              {item.heading}
            </span>
          ) : null}
          <span className="font-semibold text-ink">{item.type === 'supplier' ? item.supplier.name : item.hotel.name}</span>
          <span className="text-sm text-quiet">{pickerOptionDetail(item)}</span>
        </>
      )}
      onPick={(item) => {
        if (item.type === 'supplier') {
          setText(item.supplier.name);
          onChange({ supplierId: item.supplier.supplierId });
        } else {
          setText(item.hotel.name);
          onChange({ hotelId: item.hotel.hotelId }, item.hotel);
        }
      }}
      noMatchText={PU2_TEXT.noMatch}
      footer={
        <Link href={PU2_TEXT.addSupplierHref} className="block rounded-chip px-2.5 py-2 text-sm font-medium text-brand-strong underline-offset-4 hover:underline">
          {PU2_TEXT.addSupplierLink}
        </Link>
      }
      invalid={invalid}
      maxLength={200}
      aria-describedby={describedBy}
    />
  );
}
