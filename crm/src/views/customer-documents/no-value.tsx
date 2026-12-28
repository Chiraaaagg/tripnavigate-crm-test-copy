/**
 * An empty value in a bill table or summary (issues batch 6, review minor 19): a dash on screen, words for screen
 * readers ("Not set", "Not released yet"), as the read-only price table does.
 */
export function NoValue({ words }: { words: string }) {
  return (
    <>
      <span aria-hidden="true">—</span>
      <span className="sr-only">{words}</span>
    </>
  );
}
