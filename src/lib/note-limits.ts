/**
 * Size limits for durable memory notes and for agent-facing retrieval.
 *
 * MAX_NOTE_LENGTH is the largest note any write path accepts. It is the
 * proposal cap that already applied to hook capture, `propose_memory` and
 * revisions, now shared by every write path. Lengths are JavaScript string
 * lengths (UTF-16 code units), like every other Fossel text limit: a character
 * outside the Basic Multilingual Plane (most emoji) counts as two.
 *
 * Rows stored before the limit existed are never changed. Agent-facing output
 * shows at most MAX_NOTE_LENGTH units of such a note, ends it with a marker,
 * and points at `fossel inspect show`, which, like `export_memories`, keeps
 * the full text.
 */

import { scrubSecrets } from "./secrets.js";
import { groundTemporalReferences } from "./temporal.js";
import { MEMORY_CONTEXT_CLOSE, MEMORY_CONTEXT_OPEN } from "./untrusted.js";

/** Largest accepted note, in UTF-16 code units. */
export const MAX_NOTE_LENGTH = 4000;

/**
 * Character budget for one agent-facing MCP retrieval response
 * (`get_context`, `search_memory`, `get_repo_context`,
 * `summarize_repo_context`, the startup resource). Rows are kept whole, in
 * rank order, until the next one would not fit; the rest are counted in an
 * omission line. Hooks keep their own, smaller budgets.
 */
export const MCP_RESPONSE_TEXT_LIMIT = 16_000;

/**
 * Length of a note as it would be stored: after secret redaction and date
 * grounding, the same transforms rememberNote and store_context apply. Lets a
 * batch check every item's final size before saving any of them.
 */
export function storedNoteLength(note: string, now?: Date): number {
  return groundTemporalReferences(scrubSecrets(note.trim()).text, now).length;
}

/**
 * Bound a whole response, including headers and notices, to `limit`
 * characters. Row budgets already leave room for their own framing; this is
 * the final guard for text the row budget does not see (empty-result messages
 * that echo a long query, upgrade notices). The cut is surrogate-safe and
 * marked, and keeps an untrusted-data block closed.
 */
export function capResponseText(text: string, limit = MCP_RESPONSE_TEXT_LIMIT): string {
  if (text.length <= limit) return text;
  // Close the untrusted block only when the cut lands inside it.
  const opensInside = (head: string) => head.lastIndexOf(MEMORY_CONTEXT_OPEN) > head.lastIndexOf(MEMORY_CONTEXT_CLOSE);
  const marker = "\n\n[Fossel response truncated]";
  const closing = `${marker}\n${MEMORY_CONTEXT_CLOSE}`;
  let tail = marker;
  let head = text.slice(0, Math.max(0, limit - tail.length));
  if (opensInside(head)) {
    tail = closing;
    head = text.slice(0, Math.max(0, limit - tail.length));
  }
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head}${tail}`.slice(0, limit);
}

/**
 * A query as echoed in a response header: at most 200 characters, the rule
 * hooks already used. A long query then never costs delivered memories.
 */
export function displayQuery(query: string): string;
export function displayQuery(query: string | undefined): string | undefined;
export function displayQuery(query: string | undefined): string | undefined {
  if (query === undefined || query.length <= 200) return query;
  let head = query.slice(0, 197);
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  return `${head}...`;
}

/**
 * The batch-wide size rule for `remember`: every item is measured as stored
 * (storedNoteLength) before any is saved, so one oversized item rejects the
 * whole batch. Returns the rejection text, or null when every item fits.
 */
export function batchSizeRejection(notes: string[], now?: Date): string | null {
  const oversized = notes
    .map((note, index) => ({ index, length: storedNoteLength(note, now) }))
    .filter((item) => item.length > MAX_NOTE_LENGTH);
  if (oversized.length === 0) return null;
  return (
    "Rejected batch: nothing was saved. " +
    oversized.map((item) => `Item ${item.index + 1}: ${noteTooLongMessage(item.length)}`).join(" ")
  );
}

/** Error text for a note over the limit; never echoes the note. */
export function noteTooLongMessage(length: number, subject = "note"): string {
  return `${subject} is too long: ${length} characters (max ${MAX_NOTE_LENGTH} characters). Save one self-contained fact per note.`;
}

/**
 * The note as agents see it: unchanged up to MAX_NOTE_LENGTH, otherwise cut
 * there (never inside a UTF-16 surrogate pair) and followed by a marker that
 * names the full length and how to read the rest.
 */
export function displayNote(note: string, rowId: number): string {
  if (note.length <= MAX_NOTE_LENGTH) return note;
  let shown = note.slice(0, MAX_NOTE_LENGTH);
  if (/[\uD800-\uDBFF]$/.test(shown)) shown = shown.slice(0, -1);
  return `${shown} … [note truncated: showing ${shown.length} of ${note.length} characters; full text: fossel inspect show ${rowId}]`;
}

export interface FittedRows<T> {
  text: string;
  delivered: T[];
  omitted: number;
}

/**
 * Keep the longest rank-ordered prefix of `rows` whose rendering, plus an
 * omission line when rows are dropped, fits in `limit` characters. Rows are
 * never cut; with nothing fitting, `delivered` is empty and `text` is only the
 * omission line. Deterministic: same rows and limit give the same result.
 */
export function fitRowsToBudget<T>(
  rows: T[],
  render: (rows: T[]) => string,
  limit: number,
): FittedRows<T> {
  const build = (count: number): FittedRows<T> => {
    const omitted = rows.length - count;
    const body = count > 0 ? render(rows.slice(0, count)) : "";
    const line = omitted > 0 ? omissionLine(omitted, limit) : "";
    return { text: body && line ? `${body}\n\n${line}` : body || line, delivered: rows.slice(0, count), omitted };
  };
  const all = build(rows.length);
  if (all.text.length <= limit) return all;
  // Rendered length grows with the row count, so the largest prefix that fits
  // is found by binary search: O(log n) renders, not one per row.
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (build(mid).text.length <= limit) lo = mid;
    else hi = mid - 1;
  }
  return build(lo);
}

/** Rows as agents see them: each note passed through displayNote. */
export function withDisplayNotes<T extends { note: string; row_id: number }>(rows: T[]): T[] {
  return rows.map((row) => (row.note.length <= MAX_NOTE_LENGTH ? row : { ...row, note: displayNote(row.note, row.row_id) }));
}

function omissionLine(omitted: number, limit: number): string {
  return `[Fossel: ${omitted} more memor${omitted === 1 ? "y" : "ies"} omitted to stay within the ${limit}-character response budget; narrow the query or lower the limit.]`;
}
