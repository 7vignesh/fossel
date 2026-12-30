import type Database from "better-sqlite3";
import { nanoid } from "nanoid";
import type { MemoryType } from "../db/client.js";
import {
  findDuplicate,
  findRelatedCandidates,
  normalizeText,
  type RelatedCandidate,
} from "./dedupe.js";
import { recordEntities } from "./entities.js";
import { recordRelatedEdges } from "./edges.js";
import { recordFileRefs } from "./file-refs.js";
import { findInjectionPattern, injectionMessage } from "./injection.js";
import { inferMemoryFromNote } from "./inference.js";
import {
  findMemoryByAnyId,
  supersedeMemory,
  type MemoryIdInput,
  type SupersedeResult,
} from "./memory.js";
import { MAX_NOTE_LENGTH, noteTooLongMessage } from "./note-limits.js";
import { resolveRepoArg } from "./repo.js";
import { findSecretPattern, scrubSecrets } from "./secrets.js";
import { groundTemporalReferences } from "./temporal.js";
import { indexMemoryEmbedding } from "./vector-index.js";

export interface RememberNoteInput {
  note: string;
  repo?: string;
  type?: MemoryType;
  tags?: string[];
  infer?: boolean;
  /** Tombstone this memory after the new note is stored or merged. */
  supersedesId?: MemoryIdInput;
  /** Harness that wrote the note (see lib/source-agent.ts). */
  sourceAgent?: string | null;
  /**
   * Set false when the workspace path is not verified to be this repository,
   * so checkout-dependent file-reference enrichment is skipped. Defaults true.
   */
  trackFileRefs?: boolean;
  /**
   * `repo` is a key already stored by Fossel (proposal approval), so it is used
   * exactly, including legacy keys, and never reinterpreted.
   */
  trustedRepo?: boolean;
}

export interface RememberSaved {
  status: "stored" | "merged";
  rowId: number;
  repo: string;
  type: MemoryType;
  tags: string[];
  note: string;
  similarity?: number;
  related: RelatedCandidate[];
  superseded?: SupersedeResult;
  /** Number of credential values replaced with [REDACTED] before saving. */
  redactions: number;
}

export interface RememberRejected {
  status: "rejected";
  reason: "secret" | "injection" | "supersede_not_found" | "too_long";
  /** Safe to show: never contains the rejected note or matched secret. */
  message: string;
}

export type RememberResult = RememberSaved | RememberRejected;

interface MetadataChangelogEntry {
  at: number;
  action: "merged" | "created";
  similarity?: number;
  previous_note?: string;
}

interface StoredMetadata {
  changelog?: MetadataChangelogEntry[];
  [key: string]: unknown;
}

function mergeTagLists(...lists: Array<string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const value = raw.trim().toLowerCase();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function parseStoredTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function parseStoredMetadata(raw: string | undefined): StoredMetadata {
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as StoredMetadata;
    }
  } catch {
    /* fall through */
  }
  return {};
}

function readMetadata(db: Database.Database, rowId: number): StoredMetadata {
  const row = db
    .prepare("SELECT metadata_json FROM memories WHERE rowid = ?")
    .get(rowId) as { metadata_json: string } | undefined;
  return parseStoredMetadata(row?.metadata_json);
}

function requireSuperseded(result: SupersedeResult): SupersedeResult {
  if (
    result.status === "not_found" ||
    result.status === "replacement_not_found"
  ) {
    // Roll back the surrounding remember transaction: the caller asked for a
    // specific tombstone, so saving the note without it would be surprising.
    throw new Error(result.message);
  }
  return result;
}

/**
 * Store or merge one durable note. This is the shared implementation behind
 * the `remember` tool's single and batch forms.
 *
 * The whole operation is one transaction so `supersedes_id` cannot leave a new
 * note behind if the requested tombstone fails. Expected rejections (secrets,
 * missing supersede target) are returned; database errors throw and roll back.
 */
export function rememberNote(
  db: Database.Database,
  workspace: string,
  input: RememberNoteInput,
): RememberResult {
  // Check before any write, including alias/metadata writes, and never return
  // the matched text.
  const inputLength = input.note.trim().length;
  if (inputLength > MAX_NOTE_LENGTH) {
    return { status: "rejected", reason: "too_long", message: noteTooLongMessage(inputLength) };
  }
  const secret = findSecretPattern(input.note);
  if (secret) {
    return {
      status: "rejected",
      reason: "secret",
      message: `note appears to contain ${secret.label}; not saved.`,
    };
  }

  const injection = findInjectionPattern(input.note);
  if (injection) {
    return {
      status: "rejected",
      reason: "injection",
      message: injectionMessage(injection),
    };
  }

  // Context-only credentials (bearer tokens, NAME=value, URL passwords) are
  // redacted rather than rejected so the surrounding lesson is still saved.
  const scrubbed = scrubSecrets(input.note);
  const redactions = scrubbed.redactions;

  const run = db.transaction((): RememberResult => {
    // Ground relative dates so the memory stays meaningful over time.
    const note = groundTemporalReferences(scrubbed.text);
    // Grounding can lengthen a note; the stored text must also fit.
    if (note.length > MAX_NOTE_LENGTH) {
      return { status: "rejected", reason: "too_long", message: noteTooLongMessage(note.length) };
    }
    const resolved = resolveRepoArg(input.repo, workspace, db, { trusted: input.trustedRepo });
    // Skip heuristic inference when the agent opted out (infer=false),
    // falling back to "general" type and the supplied tags only.
    const shouldInfer = input.infer !== false;
    const inferred = shouldInfer
      ? inferMemoryFromNote(note)
      : { type: "general" as MemoryType, tags: [] as string[] };

    const finalType: MemoryType = input.type ?? inferred.type;
    const finalTags = mergeTagLists(input.tags, inferred.tags).slice(0, 5);
    const now = Math.floor(Date.now() / 1000);

    let supersedeTarget: ReturnType<typeof findMemoryByAnyId> = null;
    if (input.supersedesId !== undefined) {
      supersedeTarget = findMemoryByAnyId(db, input.supersedesId, resolved.canonical);
      if (!supersedeTarget) {
        return {
          status: "rejected",
          reason: "supersede_not_found",
          message: `memory ${input.supersedesId} was not found in repository ${resolved.canonical}; note not saved.`,
        };
      }
    }

    const duplicate = findDuplicate(db, resolved.canonical, note);
    // Self-merge guard: when the near-duplicate is the very memory the caller
    // asked to replace, merging would rewrite the tombstone candidate and then
    // supersede the only copy. Insert a fresh row instead.
    const duplicateIsSupersedeTarget =
      duplicate !== null &&
      supersedeTarget !== null &&
      duplicate.memory.row_id === supersedeTarget.row_id;

    if (duplicate && !duplicateIsSupersedeTarget) {
      const existing = duplicate.memory;
      const existingTags = parseStoredTags(existing.tags);
      const mergedTags = mergeTagLists(existingTags, finalTags);
      // Read metadata from the row itself: findDuplicate intentionally returns
      // only the columns needed for matching, not metadata_json.
      const metadata = readMetadata(db, existing.row_id);
      const changelog = metadata.changelog ?? [];
      changelog.push({
        at: now,
        action: "merged",
        similarity: Number(duplicate.similarity.toFixed(3)),
        previous_note: existing.note,
      });
      metadata.changelog = changelog;

      // Prefer the longer note (more information). Keep the existing type
      // unless the caller passed an explicit override.
      const longerNote = note.length > existing.note.length ? note : existing.note;
      const nextType: MemoryType = input.type ?? existing.type;

      db.prepare(
        `
          UPDATE memories
          SET note = ?, note_normalized = ?, tags = ?, type = ?, metadata_json = ?, updated_at = ?,
              source_agent = COALESCE(?, source_agent)
          WHERE rowid = ?
        `,
      ).run(
        longerNote,
        normalizeText(longerNote),
        JSON.stringify(mergedTags),
        nextType,
        JSON.stringify(metadata),
        now,
        input.sourceAgent ?? null,
        existing.row_id,
      );

      // Re-index: the merged note text changed, so its vector must too.
      indexMemoryEmbedding(db, existing.row_id, longerNote);
      // Re-record git file refs against the merged note.
      if (input.trackFileRefs !== false) {
        recordFileRefs(db, existing.row_id, longerNote, workspace);
      }
      // Re-record extracted entities for the merged note.
      recordEntities(db, existing.row_id, longerNote);

      const superseded = supersedeTarget
        ? requireSuperseded(
            supersedeMemory(db, {
              id: supersedeTarget.row_id,
              supersededBy: existing.row_id,
              now,
              repo: resolved.canonical,
            }),
          )
        : undefined;

      return {
        status: "merged",
        rowId: existing.row_id,
        repo: resolved.canonical,
        type: nextType,
        tags: mergedTags,
        note: longerNote,
        similarity: duplicate.similarity,
        related: [],
        superseded,
        redactions,
      };
    }

    const id = nanoid();
    const metadata: StoredMetadata = {
      changelog: [
        {
          at: now,
          action: "created",
        },
      ],
      inferred: {
        type: inferred.type,
        tags: inferred.tags,
        type_overridden: input.type !== undefined,
      },
    };

    db.prepare(
      `
        INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized, source_agent)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      `,
    ).run(
      id,
      resolved.canonical,
      finalType,
      note,
      JSON.stringify(finalTags),
      now,
      now,
      JSON.stringify(metadata),
      normalizeText(note),
      input.sourceAgent ?? null,
    );

    const inserted = db
      .prepare("SELECT rowid AS row_id FROM memories WHERE id = ?")
      .get(id) as { row_id: number } | undefined;

    if (!inserted) {
      throw new Error("Failed to load the inserted memory.");
    }

    indexMemoryEmbedding(db, inserted.row_id, note);
    if (input.trackFileRefs !== false) {
      recordFileRefs(db, inserted.row_id, note, workspace);
    }
    recordEntities(db, inserted.row_id, note);

    // Conflict-review hint: surface related-but-not-duplicate memories so the
    // client's model can decide whether the new note supersedes or contradicts
    // them. Exclude the memory already being tombstoned by supersedes_id.
    const related = findRelatedCandidates(db, resolved.canonical, note).filter(
      (candidate) => candidate.memory.row_id !== supersedeTarget?.row_id,
    );
    // Persist the same result as edges, so the relationship outlives this
    // one-off notice. Idempotent: a repeated proposal is a no-op.
    recordRelatedEdges(db, id, related);

    const superseded = supersedeTarget
      ? requireSuperseded(
          supersedeMemory(db, {
            id: supersedeTarget.row_id,
            supersededBy: inserted.row_id,
            now,
            repo: resolved.canonical,
          }),
        )
      : undefined;

    return {
      status: "stored",
      rowId: inserted.row_id,
      repo: resolved.canonical,
      type: finalType,
      tags: finalTags,
      note,
      related,
      superseded,
      redactions,
    };
  });

  // IMMEDIATE takes the write lock up front. A deferred transaction that reads
  // and then writes fails with SQLITE_BUSY without waiting when another
  // process committed in between, which is the normal multi-terminal case.
  return run.immediate();
}
