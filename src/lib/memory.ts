import type Database from "better-sqlite3";
import type { MemoryRecord } from "../db/client.js";
import { recordEdge } from "./edges.js";

export type MemoryIdInput = number | string;

/**
 * Look up a memory by either numeric row_id or legacy string id. Tools accept
 * both forms so users can paste whichever id format they have on hand.
 *
 * Returns `null` when nothing matches so callers can render a consistent
 * "not found" message rather than dealing with `undefined`.
 */
export function findMemoryByAnyId(
  db: Database.Database,
  input: MemoryIdInput,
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
          WHERE rowid = ? AND valid_to IS NULL
        `,
      )
      .get(numeric) as MemoryRecord | undefined;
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
        WHERE id = ? AND valid_to IS NULL
      `,
    )
    .get(stringInput) as MemoryRecord | undefined;

  return stringRow ?? null;
}

interface MetadataChangelogEntry {
  at: number;
  action: string;
  superseded_by?: number;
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
}

export type SupersedeStatus =
  | "superseded"
  | "already_superseded"
  | "not_found"
  | "replacement_not_found";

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
  const { id, supersededBy, reason } = options;
  const memory = findMemoryByAnyId(db, id);

  if (!memory) {
    return {
      status: "not_found",
      rowId: null,
      message: `Memory ${id} not found.`,
    };
  }

  const current = db
    .prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?")
    .get(memory.row_id) as
    | { valid_to: number | null; metadata_json: string }
    | undefined;

  if (!current) {
    return {
      status: "not_found",
      rowId: null,
      message: `Memory ${id} not found.`,
    };
  }

  if (current.valid_to !== null) {
    return {
      status: "already_superseded",
      rowId: memory.row_id,
      message: `Memory ${memory.row_id} is already superseded.`,
    };
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const metadata = parseMetadata(current.metadata_json);
  const changelog = metadata.changelog ?? [];
  const entry: MetadataChangelogEntry = {
    at: now,
    action: "superseded",
  };
  let replacement: { id: string; repo: string } | null = null;

  if (supersededBy !== undefined) {
    const supersededMemory = findMemoryByAnyId(db, supersededBy);
    if (!supersededMemory) {
      return {
        status: "replacement_not_found",
        rowId: null,
        message: `Memory ${supersededBy} not found.`,
      };
    }
    entry.superseded_by = supersededMemory.row_id;
    replacement = {
      id: supersededMemory.id,
      repo: supersededMemory.repo,
    };
  }

  if (reason !== undefined) {
    entry.reason = reason;
  }

  changelog.push(entry);
  metadata.changelog = changelog;

  const supersedeTx = db.transaction((rowId: number) => {
    db.prepare(
      "UPDATE memories SET valid_to = ?, metadata_json = ? WHERE rowid = ?",
    ).run(now, JSON.stringify(metadata), rowId);
    // Record the replacement as a `supersedes` edge. Edges only connect
    // memories in the same repo, so a cross-repo superseded_by (allowed by the
    // tool) is kept in the changelog only.
    if (
      replacement &&
      replacement.id !== memory.id &&
      replacement.repo === memory.repo
    ) {
      recordEdge(db, replacement.id, memory.id, "supersedes", { now });
    }
  });

  // IMMEDIATE: see rememberNote. recordEdge reads before it writes.
  supersedeTx.immediate(memory.row_id);

  return {
    status: "superseded",
    rowId: memory.row_id,
    message: `Superseded memory ${memory.row_id}. It will no longer appear in live retrieval but the row is preserved.`,
  };
}
