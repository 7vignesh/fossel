/**
 * Export / import.
 *
 * `export_memories` produces a versioned JSON envelope containing everything
 * Fossel knows — memories (live and superseded, with their access counts),
 * repo aliases, and the typed edges between memories. Embeddings are deliberately NOT exported; they are re-derived
 * on import so the file stays small and model-agnostic.
 *
 * `import_memories` is additive and idempotent: existing source nanoids are
 * skipped, so re-importing the same file is a no-op and never clobbers an
 * existing row. There is no "replace" mode; to wipe, delete the database file.
 * This is the strongest possible proof of the local-first "your data" promise.
 */

import type Database from "better-sqlite3";
import { z } from "zod";
import { MEMORY_TYPES, type MemoryType } from "../db/client.js";
import { MAX_NOTE_LENGTH } from "./note-limits.js";
import { isLegacyRepoKey } from "./repo.js";
import { normalizeText } from "./dedupe.js";
import { indexMemoryEmbedding } from "./vector-index.js";
import { recordFileRefs } from "./file-refs.js";
import { recordEntities } from "./entities.js";
import { EDGE_TYPES, edgesForMemories, type EdgeType } from "./edges.js";

export const EXPORT_FORMAT = "fossel-export";
// v2 added access_count / last_accessed_at. Older (v1) envelopes import fine:
// the access fields are optional and default to created_at / 0.
// v3 added `edges`. v1/v2 envelopes have none and import fine.
// v4 (host-qualified repository keys) added `legacy_keys`: the exported
// repository keys this database treats as legacy. Every key in a v1-v3
// envelope was written before host-qualified keys, so all of them import as
// legacy (local `name~hash` keys excepted), the same rule as migration 021.
export const EXPORT_VERSION = 4;

export const exportedMemorySchema = z.object({
  id: z.string().min(1),
  repo: z.string().min(1),
  type: z.enum(MEMORY_TYPES),
  note: z.string().min(1),
  tags: z.array(z.string()),
  created_at: z.number().int(),
  updated_at: z.number().int(),
  pinned: z.number().int(),
  metadata_json: z.string(),
  valid_from: z.number().int(),
  valid_to: z.number().int().nullable(),
  // Optional for backward compatibility with v1 envelopes.
  access_count: z.number().int().optional(),
  last_accessed_at: z.number().int().optional(),
  // Absent before migration 016 / older exports.
  source_agent: z.string().nullable().optional(),
});

export const exportedAliasSchema = z.object({
  alias: z.string().min(1),
  canonical: z.string().min(1),
  created_at: z.number().int(),
});

export const exportedEdgeSchema = z.object({
  src_id: z.string().min(1),
  dst_id: z.string().min(1),
  type: z.enum(EDGE_TYPES),
  weight: z.number().nullable(),
  created_at: z.number().int(),
  valid_from: z.number().int(),
  valid_to: z.number().int().nullable(),
});

const exportEnvelopeSchema = z.object({
  format: z.literal(EXPORT_FORMAT),
  // Accept any supported version (<= current). The version-range check in
  // validateExportEnvelope rejects envelopes newer than this build.
  version: z.number().int(),
  exported_at: z.string(),
  memories: z.array(z.unknown()),
  aliases: z.array(exportedAliasSchema),
  // Absent before v3. Rows are validated one at a time on import, like
  // memories, so one bad edge does not reject the whole file.
  edges: z.array(z.unknown()).optional(),
  // Absent before v4.
  legacy_keys: z.array(z.string()).optional(),
});

export interface ExportedMemory {
  id: string;
  repo: string;
  type: MemoryType;
  note: string;
  tags: string[];
  created_at: number;
  updated_at: number;
  pinned: number;
  metadata_json: string;
  valid_from: number;
  valid_to: number | null;
  access_count: number;
  last_accessed_at: number;
  source_agent: string | null;
}

export interface ExportedAlias {
  alias: string;
  canonical: string;
  created_at: number;
}

export interface ExportedEdge {
  src_id: string;
  dst_id: string;
  type: EdgeType;
  weight: number | null;
  created_at: number;
  valid_from: number;
  valid_to: number | null;
}

export interface ExportEnvelope {
  format: typeof EXPORT_FORMAT;
  version: number;
  exported_at: string;
  memories: ExportedMemory[];
  aliases: ExportedAlias[];
  edges: ExportedEdge[];
  /** Exported repository keys that are legacy (see isLegacyRepoKey). */
  legacy_keys: string[];
}

type ImportEnvelope = Omit<ExportEnvelope, "memories" | "edges" | "legacy_keys"> & {
  memories: unknown[];
  edges?: unknown[];
  legacy_keys?: string[];
};

/** A memory row as it arrives from an import envelope (access fields optional
 * for v1 compatibility). */
type ImportedMemory = z.infer<typeof exportedMemorySchema>;

export function validateExportEnvelope(envelope: unknown): ImportEnvelope {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error("Invalid export envelope: expected an object.");
  }

  const raw = envelope as Record<string, unknown>;
  if (raw.format !== EXPORT_FORMAT) {
    throw new Error(
      `Unsupported format: "${String(raw.format)}". Expected "${EXPORT_FORMAT}".`,
    );
  }
  if (typeof raw.version === "number" && raw.version > EXPORT_VERSION) {
    throw new Error(
      `Unsupported version: ${raw.version}. This version of Fossel supports up to ${EXPORT_VERSION}.`,
    );
  }

  const parsed = exportEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue.path.length > 0 ? ` at "${issue.path.join(".")}": ` : ": ";
    throw new Error(`Invalid export envelope${path}${issue.message}`);
  }

  return parsed.data;
}

export function exportMemories(db: Database.Database, repo?: string): ExportEnvelope {
  const whereClause = repo ? "WHERE repo = ?" : "";
  const params = repo ? [repo] : [];

  const memories = db
    .prepare(
      `
        SELECT id, repo, type, note, tags, created_at, updated_at, pinned,
               metadata_json, valid_from, valid_to, access_count, last_accessed_at,
               source_agent
        FROM memories
        ${whereClause}
        ORDER BY created_at ASC
      `,
    )
    .all(...params) as Array<{
    id: string;
    repo: string;
    type: MemoryType;
    note: string;
    tags: string;
    created_at: number;
    updated_at: number;
    pinned: number;
    metadata_json: string;
    valid_from: number;
    valid_to: number | null;
    access_count: number;
    last_accessed_at: number;
    source_agent: string | null;
  }>;

  const aliases = db
    .prepare("SELECT alias, canonical, created_at FROM repo_aliases ORDER BY alias")
    .all() as ExportedAlias[];

  // Every edge touching an exported memory, live and ended, so supersession
  // history survives. A repo-scoped export can include an ended edge whose
  // other endpoint is gone; that is the history the edge exists to keep.
  const edges = edgesForMemories(
    db,
    memories.map((row) => row.id),
  );

  const legacyKeys = [...new Set(memories.map((row) => row.repo))].filter((key) => isLegacyRepoKey(db, key)).sort();

  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: new Date().toISOString(),
    memories: memories.map((row) => ({
      ...row,
      tags: JSON.parse(row.tags) as string[],
    })),
    aliases,
    edges,
    legacy_keys: legacyKeys,
  };
}

export interface ImportResult {
  memoriesImported: number;
  memoriesSkipped: number;
  memoriesFailed: number;
  /** Memories not imported because their note exceeds MAX_NOTE_LENGTH. */
  memoriesTooLong: number;
  /**
   * Legacy memories not imported because their key already holds current
   * memories here: storing them there would expose them as current, and
   * marking the key legacy would hide the current ones.
   */
  memoriesLegacyConflict: number;
  aliasesImported: number;
  aliasesSkipped: number;
  edgesImported: number;
  edgesSkipped: number;
  edgesFailed: number;
}

export function importMemories(
  db: Database.Database,
  envelope: unknown,
  cwd: string,
): ImportResult {
  const validEnvelope = validateExportEnvelope(envelope);

  const result: ImportResult = {
    memoriesImported: 0,
    memoriesSkipped: 0,
    memoriesFailed: 0,
    memoriesTooLong: 0,
    memoriesLegacyConflict: 0,
    aliasesImported: 0,
    aliasesSkipped: 0,
    edgesImported: 0,
    edgesSkipped: 0,
    edgesFailed: 0,
  };

  const selectMemoryById = db.prepare(
    "SELECT 1 FROM memories WHERE id = ?",
  );

  const insertMemory = db.prepare(
    `
      INSERT INTO memories
        (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized, valid_from, valid_to, access_count, last_accessed_at, source_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
  );

  const insertAlias = db.prepare(
    `
      INSERT OR IGNORE INTO repo_aliases (alias, canonical, created_at)
      VALUES (?, ?, ?)
    `,
  );

  // Keys an older release wrote, or that the exporting database treats as
  // legacy, stay legacy here. A key that already holds current rows in this
  // database keeps its current meaning: its legacy rows are refused (counted
  // in memoriesLegacyConflict), so an import neither hides existing memories
  // nor exposes ambiguous ones as current.
  const envelopeLegacy = new Set(
    validEnvelope.version < 4
      ? validEnvelope.memories
          .map((memory) => (memory && typeof memory === "object" ? (memory as { repo?: unknown }).repo : undefined))
          .filter((key): key is string => typeof key === "string" && key.length > 0 && !key.includes("~"))
      : (validEnvelope.legacy_keys ?? []).filter((key) => key.length > 0 && !key.includes("~")),
  );
  const keyHasRows = db.prepare("SELECT 1 FROM memories WHERE repo = ? UNION ALL SELECT 1 FROM memory_proposals WHERE repo = ? LIMIT 1");
  const recordLegacyKey = db.prepare("INSERT OR IGNORE INTO legacy_repo_keys (key, recorded_at) VALUES (?, ?)");
  const legacyKeyState = new Map<string, "legacy" | "conflict">();

  // Same additive rule as memories: an edge that already exists is skipped,
  // never overwritten. A live edge still has to pass the table's same-repo
  // trigger; one that fails is counted and the import carries on.
  const insertEdge = db.prepare(
    `
      INSERT INTO memory_edges (src_id, dst_id, type, weight, created_at, valid_from, valid_to)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `,
  );
  const insertEdgeSubTx = db.transaction((edge: z.infer<typeof exportedEdgeSchema>) => {
    const res = insertEdge.run(
      edge.src_id,
      edge.dst_id,
      edge.type,
      edge.weight,
      edge.created_at,
      edge.valid_from,
      edge.valid_to,
    );
    if (res.changes > 0) {
      result.edgesImported += 1;
    } else {
      result.edgesSkipped += 1;
    }
  });

  const insertMemorySubTx = db.transaction((memory: ImportedMemory) => {
    if (selectMemoryById.get(memory.id)) {
      result.memoriesSkipped += 1;
      return;
    }
    // Import is a write path like any other: an oversized note is not stored.
    if (memory.note.length > MAX_NOTE_LENGTH) {
      result.memoriesTooLong += 1;
      return;
    }
    if (envelopeLegacy.has(memory.repo)) {
      // Decided once per key, before this import adds any row to it.
      let state = legacyKeyState.get(memory.repo);
      if (!state) {
        if (isLegacyRepoKey(db, memory.repo)) {
          state = "legacy";
        } else if (keyHasRows.get(memory.repo, memory.repo)) {
          state = "conflict";
        } else {
          recordLegacyKey.run(memory.repo, Math.floor(Date.now() / 1000));
          state = "legacy";
        }
        legacyKeyState.set(memory.repo, state);
      }
      if (state === "conflict") {
        result.memoriesLegacyConflict += 1;
        return;
      }
    }

    insertMemory.run(
      memory.id,
      memory.repo,
      memory.type,
      memory.note,
      JSON.stringify(memory.tags),
      memory.created_at,
      memory.updated_at,
      memory.pinned,
      memory.metadata_json,
      normalizeText(memory.note),
      memory.valid_from,
      memory.valid_to,
      // v1 envelopes have no access fields; mirror the migration backfill
      // (count 0, last-accessed = created_at) rather than inventing data.
      memory.access_count ?? 0,
      memory.last_accessed_at ?? memory.created_at,
      memory.source_agent ?? null,
    );
    result.memoriesImported += 1;

    // Re-derive the embedding, file refs and entities for the imported memory.
    const inserted = db
      .prepare("SELECT rowid AS row_id FROM memories WHERE id = ?")
      .get(memory.id) as { row_id: number } | undefined;
    if (inserted) {
      indexMemoryEmbedding(db, inserted.row_id, memory.note);
      recordFileRefs(db, inserted.row_id, memory.note, cwd);
      recordEntities(db, inserted.row_id, memory.note);
    }
  });

  const tx = db.transaction(() => {
    // Aliases first so repo resolution works for any memory that needs it.
    for (const alias of validEnvelope.aliases) {
      const res = insertAlias.run(alias.alias, alias.canonical, alias.created_at);
      if (res.changes > 0) {
        result.aliasesImported += 1;
      } else {
        result.aliasesSkipped += 1;
      }
    }

    for (const rawMemory of validEnvelope.memories) {
      const parsedMemory = exportedMemorySchema.safeParse(rawMemory);
      if (!parsedMemory.success) {
        result.memoriesFailed += 1;
        continue;
      }

      try {
        insertMemorySubTx(parsedMemory.data);
      } catch {
        result.memoriesFailed += 1;
      }
    }

    // Edges last: a live edge's endpoints must already exist.
    for (const rawEdge of validEnvelope.edges ?? []) {
      const parsedEdge = exportedEdgeSchema.safeParse(rawEdge);
      if (!parsedEdge.success) {
        result.edgesFailed += 1;
        continue;
      }
      try {
        insertEdgeSubTx(parsedEdge.data);
      } catch {
        result.edgesFailed += 1;
      }
    }
  });
  tx();

  return result;
}
