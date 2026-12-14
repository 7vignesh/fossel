import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { nanoid } from "nanoid";
import { MEMORY_TYPES, type MemoryType } from "../db/client.js";
import { normalizeText } from "./dedupe.js";
import { findInjectionPattern, injectionMessage } from "./injection.js";
import { findSecretPattern, scrubSecrets } from "./secrets.js";
import { normalizeSourceAgent } from "./source-agent.js";

export const MAX_PROPOSAL_NOTE_LENGTH = 4000;
export const MAX_PROPOSAL_TAGS = 5;
export const MAX_PROPOSAL_TAG_LENGTH = 64;
const MAX_REPOSITORY_LENGTH = 256;
const MAX_SOURCE_CLIENT_LENGTH = 64;

export interface PendingProposal {
  id: string;
  repo: string;
  note: string;
  type: MemoryType | null;
  tags: string[];
  sourceClient: string;
  createdAt: number;
  dedupeKey: string;
}

export type PendingProposalRejectionReason = "invalid" | "secret" | "injection";

export type SubmitPendingProposalResult =
  | { status: "stored"; proposal: PendingProposal }
  | { status: "existing"; proposal: PendingProposal }
  | { status: "rejected"; reason: PendingProposalRejectionReason; message: string };

interface StoredRow {
  id: string;
  repo: string;
  note: string;
  type: string | null;
  tags: string;
  source_client: string;
  created_at: number;
  dedupe_key: string;
}

const CANDIDATE_KEYS = new Set(["note", "type", "tags"]);
const SCOPE_KEYS = new Set(["repo", "sourceClient"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// Notes may be multiline and contain tabs; other control characters are rejected.
const DISALLOWED_NOTE_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function rejected(
  reason: PendingProposalRejectionReason,
  message: string,
): SubmitPendingProposalResult {
  return { status: "rejected", reason, message };
}

function normalizeRepository(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_REPOSITORY_LENGTH ||
    CONTROL_CHARS.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function normalizeSourceClient(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SOURCE_CLIENT_LENGTH ||
    CONTROL_CHARS.test(trimmed)
  ) {
    return null;
  }
  return normalizeSourceAgent(trimmed);
}

function validateScope(
  scope: unknown,
): { ok: true; repo: string; sourceClient: string } | { ok: false; message: string } {
  if (!isPlainObject(scope)) return { ok: false, message: "scope metadata must be an object." };
  for (const key of Object.keys(scope)) {
    if (!SCOPE_KEYS.has(key)) {
      return { ok: false, message: "scope metadata contains an unsupported field." };
    }
  }
  if (scope.repo === undefined || scope.repo === null || scope.repo === "") {
    return { ok: false, message: "repository scope is required." };
  }
  const repo = normalizeRepository(scope.repo);
  if (!repo) return { ok: false, message: "repository scope is invalid." };
  if (
    scope.sourceClient === undefined ||
    scope.sourceClient === null ||
    scope.sourceClient === ""
  ) {
    return { ok: false, message: "source client is required." };
  }
  const sourceClient = normalizeSourceClient(scope.sourceClient);
  if (!sourceClient) return { ok: false, message: "source client is invalid." };
  return { ok: true, repo, sourceClient };
}

type ValidatedCandidate =
  | { ok: true; note: string; type: MemoryType | null; tags: string[]; dedupeKey: string }
  | { ok: false; result: SubmitPendingProposalResult };

function validateCandidate(candidate: unknown): ValidatedCandidate {
  if (!isPlainObject(candidate)) {
    return { ok: false, result: rejected("invalid", "candidate must be an object.") };
  }
  for (const key of Object.keys(candidate)) {
    if (!CANDIDATE_KEYS.has(key)) {
      return {
        ok: false,
        result: rejected("invalid", "candidate contains an unsupported field."),
      };
    }
  }
  if (typeof candidate.note !== "string") {
    return { ok: false, result: rejected("invalid", "candidate.note is required.") };
  }
  const trimmedNote = candidate.note.trim();
  if (!trimmedNote) {
    return { ok: false, result: rejected("invalid", "candidate.note is required.") };
  }
  if (trimmedNote.length > MAX_PROPOSAL_NOTE_LENGTH) {
    return { ok: false, result: rejected("invalid", "candidate.note is too long.") };
  }
  // Normalize line endings for storage and the exact-content deduplication key.
  const unixNote = trimmedNote.replace(/\r\n?/g, "\n");
  if (DISALLOWED_NOTE_CONTROL_CHARS.test(unixNote)) {
    return {
      ok: false,
      result: rejected("invalid", "candidate.note contains disallowed control characters."),
    };
  }
  const secret = findSecretPattern(unixNote);
  if (secret) {
    return {
      ok: false,
      result: rejected("secret", `note appears to contain ${secret.label}; not stored.`),
    };
  }
  const injection = findInjectionPattern(unixNote);
  if (injection) {
    return {
      ok: false,
      result: rejected("injection", injectionMessage(injection)),
    };
  }
  // Only the scrubbed text is stored and used for the deduplication key.
  const note = scrubSecrets(unixNote).text;
  if (note.length > MAX_PROPOSAL_NOTE_LENGTH) {
    return { ok: false, result: rejected("invalid", "candidate.note is too long.") };
  }
  if (!normalizeText(note)) {
    return {
      ok: false,
      result: rejected("invalid", "candidate.note has no searchable content."),
    };
  }

  let type: MemoryType | null = null;
  if (candidate.type !== undefined) {
    if (
      typeof candidate.type !== "string" ||
      !MEMORY_TYPES.includes(candidate.type as MemoryType)
    ) {
      return { ok: false, result: rejected("invalid", "candidate.type is invalid.") };
    }
    type = candidate.type as MemoryType;
  }

  const tags: string[] = [];
  if (candidate.tags !== undefined) {
    if (!Array.isArray(candidate.tags)) {
      return { ok: false, result: rejected("invalid", "candidate.tags is invalid.") };
    }
    if (candidate.tags.length > MAX_PROPOSAL_TAGS) {
      return { ok: false, result: rejected("invalid", "candidate.tags has too many entries.") };
    }
    const seen = new Set<string>();
    for (const rawTag of candidate.tags) {
      if (typeof rawTag !== "string") {
        return { ok: false, result: rejected("invalid", "candidate.tags is invalid.") };
      }
      const trimmedTag = rawTag.trim();
      if (
        !trimmedTag ||
        trimmedTag.length > MAX_PROPOSAL_TAG_LENGTH ||
        CONTROL_CHARS.test(trimmedTag)
      ) {
        return { ok: false, result: rejected("invalid", "candidate.tags is invalid.") };
      }
      const tagSecret = findSecretPattern(trimmedTag);
      if (tagSecret) {
        return {
          ok: false,
          result: rejected("secret", `note appears to contain ${tagSecret.label}; not stored.`),
        };
      }
      const tagInjection = findInjectionPattern(trimmedTag);
      if (tagInjection) {
        return {
          ok: false,
          result: rejected("injection", injectionMessage(tagInjection)),
        };
      }
      const cleaned = scrubSecrets(trimmedTag).text.trim().toLowerCase();
      if (!cleaned || cleaned.length > MAX_PROPOSAL_TAG_LENGTH) {
        return { ok: false, result: rejected("invalid", "candidate.tags is invalid.") };
      }
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        tags.push(cleaned);
      }
    }
  }

  // The key covers the exact sanitized note (outer-trimmed, LF line endings,
  // credentials redacted): punctuation, case and internal whitespace matter.
  const dedupeKey = createHash("sha256").update(note).digest("hex");
  return { ok: true, note, type, tags, dedupeKey };
}

function parseTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function toPendingProposal(row: StoredRow): PendingProposal {
  return {
    id: row.id,
    repo: row.repo,
    note: row.note,
    type: row.type as MemoryType | null,
    tags: parseTags(row.tags),
    sourceClient: row.source_client,
    createdAt: row.created_at,
    dedupeKey: row.dedupe_key,
  };
}

/**
 * Store a validated pending memory proposal. Repository and source metadata
 * are supplied separately and cannot be overridden by candidate content.
 * Identical sanitized content in the same repository returns the existing row.
 */
export function submitPendingProposal(
  db: Database.Database,
  candidate: unknown,
  scope: unknown,
): SubmitPendingProposalResult {
  const validatedScope = validateScope(scope);
  if (!validatedScope.ok) return rejected("invalid", validatedScope.message);

  const validatedCandidate = validateCandidate(candidate);
  if (!validatedCandidate.ok) return validatedCandidate.result;

  const { repo, sourceClient } = validatedScope;
  const { note, type, tags, dedupeKey } = validatedCandidate;
  const id = nanoid();
  const createdAt = Math.floor(Date.now() / 1000);

  const submit = db.transaction((): SubmitPendingProposalResult => {
    const inserted = db
      .prepare(
        `
          INSERT INTO memory_proposals (id, repo, note, type, tags, source_client, created_at, dedupe_key)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(repo, dedupe_key) DO NOTHING
        `,
      )
      .run(id, repo, note, type, JSON.stringify(tags), sourceClient, createdAt, dedupeKey);

    const row = db
      .prepare(
        `
          SELECT id, repo, note, type, tags, source_client, created_at, dedupe_key
          FROM memory_proposals
          WHERE repo = ? AND dedupe_key = ?
        `,
      )
      .get(repo, dedupeKey) as StoredRow | undefined;
    if (!row) {
      throw new Error("Failed to persist pending memory proposal.");
    }
    return inserted.changes === 1
      ? { status: "stored", proposal: toPendingProposal(row) }
      : { status: "existing", proposal: toPendingProposal(row) };
  });

  return submit.immediate();
}

/** Return pending proposals for one canonical repository, oldest first. */
export function listPendingProposals(
  db: Database.Database,
  repository: unknown,
): PendingProposal[] {
  const repo = normalizeRepository(repository);
  if (!repo) throw new Error("Invalid repository scope.");
  const rows = db
    .prepare(
      `
        SELECT id, repo, note, type, tags, source_client, created_at, dedupe_key
        FROM memory_proposals
        WHERE repo = ?
        ORDER BY created_at ASC, rowid ASC
      `,
    )
    .all(repo) as StoredRow[];
  return rows.map(toPendingProposal);
}
