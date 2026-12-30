import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import type { MemoryRecord } from "../db/client.js";
import { recordEdge } from "./edges.js";

export type MemoryIdInput = number | string;

/**
 * Look up a memory by either numeric row_id or legacy string id. Tools accept
 * both forms so users can paste whichever id format they have on hand.
 *
 * Pass `repo` to limit the lookup to one repository key: an id that belongs to
 * another repository is then "not found". Every MCP mutation passes it.
 *
 * Returns `null` when nothing matches so callers can render a consistent
 * "not found" message rather than dealing with `undefined`.
 */
export function findMemoryByAnyId(
  db: Database.Database,
  input: MemoryIdInput,
  repo?: string,
): MemoryRecord | null {
  const numeric = typeof input === "number" ? input : Number(input);
  const isNumericId =
    Number.isInteger(numeric) && numeric > 0 && String(numeric) === String(input).trim();

  if (isNumericId) {
    const row = db
      .prepare(
        `
          SELECT rowid AS row_id, id, repo, type, note, tags, created_at, updated_at, pinned
          FROM memories
          WHERE rowid = ? AND valid_to IS NULL AND (? IS NULL OR repo = ?)
        `,
      )
      .get(numeric, repo ?? null, repo ?? null) as MemoryRecord | undefined;
    if (row) {
      return row;
    }
  }

  // Fall back to legacy string id (nanoid). Some tools historically used the
  // string id even when the user passed a numeric form, so we try both.
  const stringInput = String(input).trim();
  if (stringInput.length === 0) {
    return null;
  }

  const stringRow = db
    .prepare(
      `
        SELECT rowid AS row_id, id, repo, type, note, tags, created_at, updated_at, pinned
        FROM memories
        WHERE id = ? AND valid_to IS NULL AND (? IS NULL OR repo = ?)
      `,
    )
    .get(stringInput, repo ?? null, repo ?? null) as MemoryRecord | undefined;

  return stringRow ?? null;
}

interface MetadataChangelogEntry {
  at: number;
  action: string;
  superseded_by?: number;
  /** Stable legacy id of the replacement, kept alongside the historical row id. */
  superseded_by_id?: string;
  reason?: string;
}

interface StoredMetadata {
  changelog?: MetadataChangelogEntry[];
  [key: string]: unknown;
}

function parseMetadata(raw: string | undefined): StoredMetadata {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as StoredMetadata;
    }
  } catch {
    /* fall through to empty metadata */
  }
  return {};
}

export interface SupersedeOptions {
  id: MemoryIdInput;
  supersededBy?: MemoryIdInput;
  reason?: string;
  /** Unix seconds; injectable so a caller can keep one timestamp per batch. */
  now?: number;
  /**
   * Preview binding for interactive callers. Inside the write transaction the
   * repository, lifecycle eligibility, both fingerprints and cycle prevention
   * are rechecked; anything else writes nothing and returns stale,
   * invalid_scope or cycle. Callers without this binding keep the MCP contract.
   */
  expected?: { oldFingerprint: string; replacementFingerprint?: string; repo: string };
  /**
   * Restrict both the memory and its replacement to this repository key. A
   * record in another repository is reported as not found.
   */
  repo?: string;
}

export type SupersedeStatus =
  | "superseded"
  | "already_superseded"
  | "not_found"
  | "replacement_not_found"
  | "stale"
  | "invalid_scope"
  | "cycle";

/** Upper bound on the supersession chain walked for cycle prevention. */
export const MAX_SUPERSEDE_CHAIN = 64;

/** A memory row including lifecycle columns, found whether or not it is still live. */
export interface MemoryLifecycleRecord {
  row_id: number;
  id: string;
  repo: string;
  type: string;
  note: string;
  tags: string;
  created_at: number;
  updated_at: number;
  pinned: number;
  valid_to: number | null;
  metadata_json: string;
}

const LIFECYCLE_COLUMNS =
  "rowid AS row_id, id, repo, type, note, tags, created_at, updated_at, pinned, valid_to, metadata_json";

/**
 * Look up a memory by numeric row_id or legacy string id, including superseded
 * rows, so callers can report lifecycle state rather than "not found".
 */
export function getMemoryLifecycleRecordByStableId(
  db: Database.Database,
  stableId: string,
): MemoryLifecycleRecord | null {
  const row = db
    .prepare(`SELECT ${LIFECYCLE_COLUMNS} FROM memories WHERE id = ? ORDER BY rowid LIMIT 1`)
    .get(stableId) as MemoryLifecycleRecord | undefined;
  return row ?? null;
}

export function getMemoryLifecycleRecord(
  db: Database.Database,
  input: MemoryIdInput,
): MemoryLifecycleRecord | null {
  const stringInput = String(input).trim();
  const numeric = typeof input === "number" ? input : Number(input);
  const isNumericId =
    Number.isInteger(numeric) && numeric > 0 && String(numeric) === String(input).trim();
  if (isNumericId) {
    const row = db
      .prepare(`SELECT ${LIFECYCLE_COLUMNS} FROM memories WHERE rowid = ?`)
      .get(numeric) as MemoryLifecycleRecord | undefined;
    if (row) return row;
    if (stringInput === "") return null;
  }
  if (stringInput.length === 0) return null;
  const row = db
    .prepare(`SELECT ${LIFECYCLE_COLUMNS} FROM memories WHERE id = ? ORDER BY rowid LIMIT 1`)
    .get(stringInput) as MemoryLifecycleRecord | undefined;
  return row ?? null;
}

/** Stable digest of everything shown or changed by supersession, for preview binding. */
export function memoryLifecycleFingerprint(record: MemoryLifecycleRecord): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        record.row_id,
        record.id,
        record.repo,
        record.type,
        record.note,
        record.tags,
        record.created_at,
        record.updated_at,
        record.pinned,
        record.valid_to,
        record.metadata_json,
      ]),
    )
    .digest("hex");
}

/**
 * The row id a superseded memory was replaced by, taken from its latest
 * `superseded` changelog entry. Malformed or ambiguous metadata is reported
 * rather than guessed at, so cycle checks fail closed.
 */
function supersededByRowId(
  record: MemoryLifecycleRecord,
): { ok: true; next: number | null } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = record.metadata_json.trim() === "" ? {} : JSON.parse(record.metadata_json);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false };
  const changelog = (parsed as Record<string, unknown>).changelog;
  if (changelog === undefined) return { ok: true, next: null };
  if (!Array.isArray(changelog)) return { ok: false };
  for (let i = changelog.length - 1; i >= 0; i -= 1) {
    const entry = changelog[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false };
    const record = entry as Record<string, unknown>;
    if (record.action !== "superseded") continue;
    const next = record.superseded_by;
    if (next === undefined) return { ok: true, next: null };
    if (typeof next !== "number" || !Number.isInteger(next) || next <= 0) return { ok: false };
    return { ok: true, next };
  }
  return { ok: true, next: null };
}

/**
 * True when replacing `oldRowId` with `newRowId` would close, or might close,
 * a supersession chain: following replacement links from `newRowId` reaches
 * `oldRowId`, loops, points at a missing record or exceeds the chain limit.
 * Every uncertain case answers true so callers refuse rather than guess.
 */
export function wouldCreateSupersedeCycle(
  db: Database.Database,
  oldRowId: number,
  newRowId: number,
): boolean {
  if (oldRowId === newRowId) return true;
  const select = db.prepare(`SELECT ${LIFECYCLE_COLUMNS} FROM memories WHERE rowid = ?`);
  const seen = new Set<number>([newRowId]);
  let cursor = newRowId;
  for (;;) {
    const record = select.get(cursor) as MemoryLifecycleRecord | undefined;
    if (!record) return true;
    const link = supersededByRowId(record);
    if (!link.ok) return true;
    if (link.next === null) return false;
    if (link.next === oldRowId) return true;
    if (seen.has(link.next)) return true;
    if (seen.size >= MAX_SUPERSEDE_CHAIN) return true;
    seen.add(link.next);
    cursor = link.next;
  }
}

export interface SupersedeResult {
  status: SupersedeStatus;
  rowId: number | null;
  message: string;
}

/**
 * Tombstone a memory while preserving its row and history. This is the single
 * implementation behind both the `supersede_memory` tool and `remember`'s
 * `supersedes_id` path, so the two cannot drift.
 *
 * The caller owns error handling: database failures throw, while expected
 * misses are returned as a status so a batch can reject one item and continue.
 */
export function supersedeMemory(
  db: Database.Database,
  options: SupersedeOptions,
): SupersedeResult {
  const { id, supersededBy, reason, expected } = options;
  const memory = findMemoryByAnyId(db, id, options.repo);

  if (!memory) {
    return {
      status: "not_found",
      rowId: null,
      message: `Memory ${id} not found.`,
    };
  }

  let replacementRowId: number | null = null;
  if (supersededBy !== undefined) {
    const supersededMemory = findMemoryByAnyId(db, supersededBy, options.repo);
    if (!supersededMemory) {
      return {
        status: "replacement_not_found",
        rowId: null,
        message: `Memory ${supersededBy} not found.`,
      };
    }
    replacementRowId = supersededMemory.row_id;
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const select = db.prepare(`SELECT ${LIFECYCLE_COLUMNS} FROM memories WHERE rowid = ?`);

  // IMMEDIATE: see rememberNote. Every read and check is repeated inside the
  // transaction, so a preview-bound supersession cannot act on changed records.
  const supersedeTx = db.transaction((): SupersedeResult => {
    const current = select.get(memory.row_id) as MemoryLifecycleRecord | undefined;
    if (!current) {
      return {
        status: "not_found",
        rowId: null,
        message: `Memory ${id} not found.`,
      };
    }
    if (expected && current.repo !== expected.repo) return invalidScopeSupersede(current.row_id);
    if (current.valid_to !== null) {
      return {
        status: "already_superseded",
        rowId: current.row_id,
        message: `Memory ${current.row_id} is already superseded.`,
      };
    }

    let replacement: MemoryLifecycleRecord | null = null;
    if (replacementRowId !== null) {
      replacement = select.get(replacementRowId) as MemoryLifecycleRecord | undefined ?? null;
      if (!replacement) {
        return {
          status: "replacement_not_found",
          rowId: null,
          message: `Memory ${supersededBy} not found.`,
        };
      }
      if (
        expected &&
        (replacement.repo !== expected.repo || replacement.repo !== current.repo)
      ) {
        return invalidScopeSupersede(current.row_id);
      }
      if (replacement.valid_to !== null) {
        return {
          status: "replacement_not_found",
          rowId: null,
          message: `Memory ${supersededBy} not found.`,
        };
      }
    }

    if (expected) {
      if (memoryLifecycleFingerprint(current) !== expected.oldFingerprint) {
        return staleSupersede(current.row_id);
      }
      if (replacementRowId === null) {
        // Retirement without a replacement binds only the old record.
        if (expected.replacementFingerprint !== undefined) return staleSupersede(current.row_id);
      } else {
        if (!replacement || expected.replacementFingerprint === undefined) {
          return staleSupersede(current.row_id);
        }
        if (memoryLifecycleFingerprint(replacement) !== expected.replacementFingerprint) {
          return staleSupersede(current.row_id);
        }
        if (replacement.row_id === current.row_id) return cycleSupersede(current.row_id);
        if (wouldCreateSupersedeCycle(db, current.row_id, replacement.row_id)) {
          return cycleSupersede(current.row_id);
        }
      }
    }

    const metadata = parseMetadata(current.metadata_json);
    const changelog = metadata.changelog ?? [];
    const entry: MetadataChangelogEntry = {
      at: now,
      action: "superseded",
    };
    if (replacement) {
      entry.superseded_by = replacement.row_id;
      entry.superseded_by_id = replacement.id;
    }
    if (reason !== undefined) {
      entry.reason = reason;
    }

    changelog.push(entry);
    metadata.changelog = changelog;

    db.prepare(
      "UPDATE memories SET valid_to = ?, metadata_json = ? WHERE rowid = ?",
    ).run(now, JSON.stringify(metadata), current.row_id);
    // Edges only connect memories in the same repo, so a cross-repo
    // superseded_by (allowed by the tool) is kept in the changelog only.
    if (replacement && replacement.id !== current.id && replacement.repo === current.repo) {
      recordEdge(db, replacement.id, current.id, "supersedes", { now });
    }
    return {
      status: "superseded",
      rowId: current.row_id,
      message: `Superseded memory ${current.row_id}. It will no longer appear in live retrieval but the row is preserved.`,
    };
  });

  return supersedeTx.immediate();
}

function staleSupersede(rowId: number): SupersedeResult {
  return {
    status: "stale",
    rowId,
    message: `Memory ${rowId} or its replacement changed after the preview. Nothing was superseded; review both records again.`,
  };
}

function invalidScopeSupersede(rowId: number): SupersedeResult {
  return {
    status: "invalid_scope",
    rowId,
    message: `Memory ${rowId} or its replacement is outside the previewed repository. Nothing was superseded; review both records again.`,
  };
}

function cycleSupersede(rowId: number): SupersedeResult {
  return {
    status: "cycle",
    rowId,
    message: `Memory ${rowId} cannot be superseded because the replacement chain is cyclic, ambiguous or too long. Nothing was superseded.`,
  };
}
