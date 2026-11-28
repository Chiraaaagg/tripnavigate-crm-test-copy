'use client';

import { createContext, type ReactNode, useContext } from 'react';

/*
 * Phone search switch for the screens (phone-search-contract.md section 7.3).
 * The staff layout reads the `phone_search` switch once per request and wraps
 * the frame in this provider. The find box and both list search boxes read it
 * here, so no list page or list view needs a new prop.
 *
 * The flag only decides the hints and holding back an incomplete number. The
 * server never trusts it: every phone search is checked by the database. A
 * stale value is harmless (a stale "On" falls back to today's search; a stale
 * "Off" sends a full mobile as an ordinary query, which the server routes to
 * the phone path). It carries a yes/no only, never a number.
 */

const PhoneSearchFlagContext = createContext(false);

/** `children` is optional in the type so createElement(Provider, { enabled }, child) type-checks. */
export function PhoneSearchFlagProvider({ enabled, children }: { enabled: boolean; children?: ReactNode }) {
  return <PhoneSearchFlagContext.Provider value={enabled === true}>{children}</PhoneSearchFlagContext.Provider>;
}

/** True only inside a provider whose switch is On; false without a provider. */
export function usePhoneSearchEnabled(): boolean {
  return useContext(PhoneSearchFlagContext);
}
