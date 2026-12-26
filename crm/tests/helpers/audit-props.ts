import * as fc from 'fast-check';

/**
 * Runner of the audit property tests (branch claude/bug-audit-tests). Every
 * property has a fixed seed and a fixed number of runs, both printed, so a
 * failure can be replayed exactly; fast-check shrinks a failing case to a
 * small one and prints its path. AUDIT_SEED adds a second seed for a wider
 * search without changing the files. Synthetic values only.
 */
export async function holds<Ts>(name: string, seed: number, runs: number, property: fc.Property<Ts>): Promise<void> {
  const extra = Number(process.env.AUDIT_SEED ?? '');
  const seeds = Number.isSafeInteger(extra) && extra > 0 ? [seed, extra] : [seed];
  for (const s of seeds) {
    const started = performance.now();
    await fc.assert(property, { seed: s, numRuns: runs, verbose: 1 });
    console.info(`[audit] ${name} | seed ${s} | runs ${runs} | ${Math.round(performance.now() - started)} ms`);
  }
}

/** Small repeatable generator for the database sequences (mulberry32). */
export function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  return {
    int,
    chance: (p: number) => next() < p,
    pick: <T>(list: readonly T[]): T => {
      if (list.length === 0) throw new Error('prng.pick: empty list');
      return list[int(0, list.length - 1)]!;
    },
  };
}
export type Prng = ReturnType<typeof prng>;

/** Any text, with the characters that break parsers over-represented. */
export const wildText = (maxLength = 60): fc.Arbitrary<string> =>
  fc.oneof(
    fc.string({ maxLength }),
    fc.string({ maxLength, unit: 'grapheme' }),
    fc.string({ maxLength, unit: 'binary' }),
    fc.array(fc.constantFrom('"', ',', '\n', '\r', '\r\n', '\t', "'", '=', '+', '-', '@', ' ', ';', '&', '<', '>', '/', '0', '1', '9', '.', 'a', '\u0000', '\u00a0', '\ufeff', '₹', '😀'), { maxLength }).map((x) => x.join('')),
  );

const DAY = 86_400_000;
/** A real calendar date YYYY-MM-DD between two dates. */
export const isoDay = (from = '2020-01-01', to = '2035-12-31'): fc.Arbitrary<string> => {
  const a = Date.parse(`${from}T00:00:00Z`) / DAY;
  const b = Date.parse(`${to}T00:00:00Z`) / DAY;
  return fc.integer({ min: a, max: b }).map((d) => new Date(d * DAY).toISOString().slice(0, 10));
};

/** The same list in another order (Fisher-Yates driven by the generated keys). */
export function reorder<T>(list: readonly T[], keys: readonly number[]): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.abs(keys[i % Math.max(1, keys.length)] ?? 0) % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
export const orderKeys = fc.array(fc.nat(1000), { minLength: 1, maxLength: 12 });
