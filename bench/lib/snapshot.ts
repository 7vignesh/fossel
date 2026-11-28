/**
 * Snapshot comparison for the benchmark `--check` modes.
 *
 * Committed result files are stored with LF line endings, but a Windows
 * checkout with `core.autocrlf=true` writes them to disk with CRLF. Comparing
 * the raw text then reports drift on a clean tree even though the content is
 * identical. Both sides are normalized before they are compared, so only a real
 * change in the numbers counts as drift.
 */

/** Line endings and surrounding whitespace removed. Nothing else is touched. */
export function canonicalSnapshot(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

/** True when two snapshot texts hold the same content. */
export function snapshotsMatch(previous: string, current: string): boolean {
  return canonicalSnapshot(previous) === canonicalSnapshot(current);
}
