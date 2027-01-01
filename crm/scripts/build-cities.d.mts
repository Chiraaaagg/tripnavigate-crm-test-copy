// Type declarations for build-cities.mjs (the project typechecks with allowJs=false).

/** Airport rows as in src/lib/airports/airports.json: [code, city, name, country, top?]. */
export type BuildCitiesAirportRow = readonly [string, string, string, string] | readonly [string, string, string, string, number];

/** City rows as written to src/lib/places/cities.json: [name, country, alias, top (1 or 0)]. */
export declare function buildCities(airportRows: readonly BuildCitiesAirportRow[]): Array<[string, string, string, 0 | 1]>;
