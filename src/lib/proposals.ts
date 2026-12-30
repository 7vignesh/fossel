import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { nanoid } from "nanoid";
import { MEMORY_TYPES, type MemoryType } from "../db/client.js";
import { findDuplicate, normalizeText } from "./dedupe.js";
import { findInjectionPattern, injectionMessage } from "./injection.js";
import { MAX_NOTE_LENGTH, noteTooLongMessage } from "./note-limits.js";
import { rememberNote } from "./remember.js";
import {
  getMemoryLifecycleRecordByStableId,
  getMemoryLifecycleRecord,
  memoryLifecycleFingerprint,
  type MemoryIdInput,
  type MemoryLifecycleRecord,
} from "./memory.js";
import { upsertAlias } from "./repo.js";
import { findSecretPattern, scrubSecrets } from "./secrets.js";
import { normalizeSourceAgent } from "./source-agent.js";
import { groundTemporalReferences } from "./temporal.js";

/** Proposals share the durable note limit (src/lib/note-limits.ts). */
export const MAX_PROPOSAL_NOTE_LENGTH = MAX_NOTE_LENGTH;
export const MAX_PROPOSAL_TAGS = 5;
export const MAX_PROPOSAL_TAG_LENGTH = 64;
const MAX_REPOSITORY_LENGTH = 256;
const MAX_SOURCE_CLIENT_LENGTH = 64;

export type ProposalStatus = "pending" | "approved" | "rejected" | "duplicate";
export type ProposalHistoryStatus = Exclude<ProposalStatus, "pending">;

export interface ProposalCorrectionTarget {
  /** Stable legacy memory id; numeric row ids are never used for identity. */
  memoryId: string;
  /** Historical row id at proposal time, shown for readability only. */
  rowId: number;
  repo: string;
  fingerprint: string;
  note: string;
  type: MemoryType;
  tags: string[];
}

export type ProposalStaleReason =
  | "correction_invalid"
  | "correction_target_missing"
  | "correction_target_repository"
  | "correction_target_retired"
  | "correction_target_changed"
  | "correction_target_pinned";

export interface PendingProposal {
  id: string;
  repo: string;
  note: string;
  type: MemoryType | null;
  tags: string[];
  sourceClient: string;
  createdAt: number;
  dedupeKey: string;
  status: ProposalStatus;
  decidedAt: number | null;
  memoryRowId: number | null;
  memoryId: string | null;
  /** Set for correction proposals that replace an existing live memory. */
  correction: ProposalCorrectionTarget | null;
  /** True when stored correction metadata is present but unreadable. */
  correctionInvalid?: boolean;
}

export type PendingProposalRejectionReason = "invalid" | "secret" | "injection";

export type SubmitPendingProposalResult =
  | { status: "stored"; proposal: PendingProposal }
  | { status: "existing"; proposal: PendingProposal }
  | { status: "rejected"; reason: PendingProposalRejectionReason; message: string };

export type ProposalDecisionResult =
  | {
      status: "approved";
      proposal: PendingProposal;
      memoryRowId: number;
      memoryId: string;
      repeated: boolean;
    }
  | {
      status: "duplicate";
      proposal: PendingProposal;
      memoryRowId: number;
      memoryId: string;
      repeated: boolean;
    }
  | { status: "rejected"; proposal: PendingProposal; repeated: boolean }
  | { status: "stale"; proposal: PendingProposal; staleReason?: ProposalStaleReason }
  | { status: "not_found"; message: string }
  | { status: "failed"; message: string };

export type ProposalNoteValidation =
  | { ok: true; note: string; dedupeKey: string }
  | { ok: false; reason: PendingProposalRejectionReason; message: string };

export type ProposalRevisionResult =
  | { status: "revised"; proposal: PendingProposal }
  | { status: "rejected"; reason: PendingProposalRejectionReason; message: string }
  | { status: "conflict"; conflictId: string }
  | {
      status: "stale";
      reason: "changed" | "decided" | "not_found";
      currentStatus?: ProposalStatus;
    }
  | { status: "failed"; message: string };

interface StoredRow {
  id: string;
  repo: string;
  note: string;
  type: string | null;
  tags: string;
  source_client: string;
  created_at: number;
  dedupe_key: string;
  status: string;
  decided_at: number | null;
  memory_row_id: number | null;
  memory_id: string | null;
  correction_target_json: string | null;
}

const PROPOSAL_COLUMNS =
  "id, repo, note, type, tags, source_client, created_at, dedupe_key, status, decided_at, memory_row_id, memory_id, correction_target_json";

const CANDIDATE_KEYS = new Set(["note", "type", "tags", "supersedes_id"]);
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
  | {
      ok: true;
      note: string;
      type: MemoryType | null;
      tags: string[];
      dedupeKey: string;
      supersedesId?: MemoryIdInput;
    }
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
    return { ok: false, result: rejected("invalid", noteTooLongMessage(trimmedNote.length, "candidate.note")) };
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
    return { ok: false, result: rejected("invalid", noteTooLongMessage(note.length, "candidate.note")) };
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

  let supersedesId: MemoryIdInput | undefined;
  if (candidate.supersedes_id !== undefined) {
    const rawId = candidate.supersedes_id;
    if (typeof rawId === "number") {
      if (!Number.isInteger(rawId) || rawId <= 0) {
        return { ok: false, result: rejected("invalid", "candidate.supersedes_id is invalid.") };
      }
      supersedesId = rawId;
    } else if (typeof rawId === "string") {
      const trimmedId = rawId.trim();
      if (
        !trimmedId ||
        trimmedId.length > MAX_REPOSITORY_LENGTH ||
        CONTROL_CHARS.test(trimmedId)
      ) {
        return { ok: false, result: rejected("invalid", "candidate.supersedes_id is invalid.") };
      }
      supersedesId = trimmedId;
    } else {
      return { ok: false, result: rejected("invalid", "candidate.supersedes_id is invalid.") };
    }
  }

  // The key covers the exact sanitized note (outer-trimmed, LF line endings,
  // credentials redacted): punctuation, case and internal whitespace matter.
  const dedupeKey = createHash("sha256").update(note).digest("hex");
  return { ok: true, note, type, tags, dedupeKey, supersedesId };
}

export function proposalDedupeKey(note: string, correctionTargetId?: string): string {
  const keyInput =
    correctionTargetId !== undefined
      ? `correction:v1\u0000${correctionTargetId}\u0000${note}`
      : note;
  return createHash("sha256").update(keyInput).digest("hex");
}

function parseCorrectionTargetJson(
  raw: string | null | undefined,
): { target: ProposalCorrectionTarget | null; invalid: boolean } {
  if (raw === null || raw === undefined) return { target: null, invalid: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { target: null, invalid: true };
  }
  if (!isPlainObject(parsed)) return { target: null, invalid: true };
  const memoryId = typeof parsed.memoryId === "string" ? parsed.memoryId.trim() : "";
  const rowId = parsed.rowId;
  const repo = typeof parsed.repo === "string" ? parsed.repo.trim() : "";
  const fingerprint = typeof parsed.fingerprint === "string" ? parsed.fingerprint.trim() : "";
  const note = parsed.note;
  const type = parsed.type;
  const tags = parsed.tags;
  if (
    !memoryId ||
    memoryId.length > MAX_REPOSITORY_LENGTH ||
    CONTROL_CHARS.test(memoryId) ||
    typeof rowId !== "number" ||
    !Number.isInteger(rowId) ||
    rowId <= 0 ||
    !repo ||
    repo.length > MAX_REPOSITORY_LENGTH ||
    CONTROL_CHARS.test(repo) ||
    fingerprint.length === 0 ||
    typeof note !== "string" ||
    typeof type !== "string" ||
    !MEMORY_TYPES.includes(type as MemoryType) ||
    !Array.isArray(tags) ||
    !tags.every((tag) => typeof tag === "string")
  ) {
    return { target: null, invalid: true };
  }
  return {
    target: {
      memoryId,
      rowId,
      repo,
      fingerprint,
      note,
      type: type as MemoryType,
      tags: tags as string[],
    },
    invalid: false,
  };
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
  const correction = parseCorrectionTargetJson(row.correction_target_json);
  return {
    id: row.id,
    repo: row.repo,
    note: row.note,
    type: row.type as MemoryType | null,
    tags: parseTags(row.tags),
    sourceClient: row.source_client,
    createdAt: row.created_at,
    dedupeKey: row.dedupe_key,
    status: row.status as ProposalStatus,
    decidedAt: row.decided_at,
    memoryRowId: row.memory_row_id,
    memoryId: row.memory_id,
    correction: correction.target,
    ...(correction.invalid ? { correctionInvalid: true } : {}),
  };
}

function selectProposalRow(
  db: Database.Database,
  repo: string,
  id: string,
): StoredRow | undefined {
  return db
    .prepare(
      `SELECT ${PROPOSAL_COLUMNS} FROM memory_proposals WHERE id = ? AND repo = ?`,
    )
    .get(id, repo) as StoredRow | undefined;
}

function notFound(): ProposalDecisionResult {
  return { status: "not_found", message: "Proposal not found." };
}

function priorOutcome(row: StoredRow): ProposalDecisionResult {
  const proposal = toPendingProposal(row);
  if (row.status === "approved" || row.status === "duplicate") {
    if (row.memory_row_id === null || row.memory_id === null) {
      throw new Error("Stored proposal decision is incomplete.");
    }
    return {
      status: row.status,
      proposal,
      memoryRowId: row.memory_row_id,
      memoryId: row.memory_id,
      repeated: true,
    };
  }
  if (row.status === "rejected") {
    return { status: "rejected", proposal, repeated: true };
  }
  throw new Error("Unknown proposal status.");
}

function validProposalId(id: unknown): string | null {
  if (typeof id !== "string" || !id.trim()) return null;
  return id.trim();
}

/** Dedupe key matching submitPendingProposal after trimming, LF normalization and secret scrubbing. */
export function proposalContentKey(rawNote: string, correctionTarget?: MemoryIdInput): string {
  const unixNote = rawNote.trim().replace(/\r\n?/g, "\n");
  const note = scrubSecrets(unixNote).text;
  const target = correctionTarget === undefined ? "" : String(correctionTarget).trim();
  return createHash("sha256")
    .update(target ? `correction-replay:v1\u0000${target}\u0000${note}` : note)
    .digest("hex");
}

/** Validate and sanitize replacement note text with the pending-proposal rules. */
export function validateProposalNote(rawNote: unknown): ProposalNoteValidation {
  const validated = validateCandidate({ note: rawNote });
  if (!validated.ok) {
    const result = validated.result;
    if (result.status !== "rejected") throw new Error("Unexpected proposal validation result.");
    return { ok: false, reason: result.reason, message: result.message };
  }
  return { ok: true, note: validated.note, dedupeKey: validated.dedupeKey };
}

function pendingProposalConflictId(
  db: Database.Database,
  repo: string,
  dedupeKey: string,
  excludeId: string,
): string | null {
  const conflict = db
    .prepare(
      `
        SELECT id
        FROM memory_proposals
        WHERE repo = ? AND dedupe_key = ? AND status = 'pending' AND id <> ?
        LIMIT 1
      `,
    )
    .get(repo, dedupeKey, excludeId) as { id: string } | undefined;
  return conflict?.id ?? null;
}

/** Return a different pending proposal in the same repository with the same content key. */
export function findPendingProposalConflict(
  db: Database.Database,
  repository: unknown,
  dedupeKey: string,
  excludeId: string,
): string | null {
  const repo = normalizeRepository(repository);
  if (!repo) throw new Error("Invalid repository scope.");
  return pendingProposalConflictId(db, repo, dedupeKey, excludeId);
}

function resolveCorrectionTarget(
  db: Database.Database,
  repo: string,
  rawId: MemoryIdInput,
): { ok: true; record: MemoryLifecycleRecord } | { ok: false; message: string } {
  const record = getMemoryLifecycleRecord(db, rawId);
  if (!record) {
    return { ok: false, message: "correction target memory was not found; not proposed." };
  }
  if (record.repo !== repo) {
    return { ok: false, message: "correction target memory belongs to another repository; not proposed." };
  }
  if (record.valid_to !== null) {
    return { ok: false, message: "correction target memory is no longer live; not proposed." };
  }
  return { ok: true, record };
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
  const { note, type, tags, supersedesId } = validatedCandidate;
  const id = nanoid();
  const createdAt = Math.floor(Date.now() / 1000);

  const submit = db.transaction((): SubmitPendingProposalResult => {
    let dedupeKey = validatedCandidate.dedupeKey;
    let correctionJson: string | null = null;
    if (supersedesId !== undefined) {
      const resolved = resolveCorrectionTarget(db, repo, supersedesId);
      if (!resolved.ok) return rejected("invalid", resolved.message);
      const target = resolved.record;
      const snapshot: ProposalCorrectionTarget = {
        memoryId: target.id,
        rowId: target.row_id,
        repo: target.repo,
        fingerprint: memoryLifecycleFingerprint(target),
        note: target.note,
        type: target.type as MemoryType,
        tags: parseTags(target.tags),
      };
      correctionJson = JSON.stringify(snapshot);
      dedupeKey = proposalDedupeKey(note, target.id);
    }
    const inserted = db
      .prepare(
        `
          INSERT INTO memory_proposals
            (id, repo, note, type, tags, source_client, created_at, dedupe_key, status, correction_target_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
          ON CONFLICT(repo, dedupe_key) WHERE status = 'pending' DO NOTHING
        `,
      )
      .run(id, repo, note, type, JSON.stringify(tags), sourceClient, createdAt, dedupeKey, correctionJson);

    const row = db
      .prepare(
        `
          SELECT ${PROPOSAL_COLUMNS}
          FROM memory_proposals
          WHERE repo = ? AND dedupe_key = ? AND status = 'pending'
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
        SELECT ${PROPOSAL_COLUMNS}
        FROM memory_proposals
        WHERE repo = ? AND status = 'pending'
        ORDER BY created_at ASC, rowid ASC
      `,
    )
    .all(repo) as StoredRow[];
  return rows.map(toPendingProposal);
}

/** Return recently decided proposals for one repository, newest first. */
export function listProposalHistory(
  db: Database.Database,
  repository: unknown,
  limit = 20,
  status?: ProposalHistoryStatus,
): PendingProposal[] {
  const repo = normalizeRepository(repository);
  if (!repo) throw new Error("Invalid repository scope.");
  if (!Number.isInteger(limit) || limit < 1) throw new Error("Invalid history limit.");
  if (
    status !== undefined &&
    !["approved", "rejected", "duplicate"].includes(status)
  ) {
    throw new Error("Invalid proposal status.");
  }
  const rows = (
    status !== undefined
      ? db
          .prepare(
            `
              SELECT ${PROPOSAL_COLUMNS}
              FROM memory_proposals
              WHERE repo = ? AND status = ? AND decided_at IS NOT NULL
              ORDER BY decided_at DESC, rowid DESC
              LIMIT ?
            `,
          )
          .all(repo, status, limit)
      : db
          .prepare(
            `
              SELECT ${PROPOSAL_COLUMNS}
              FROM memory_proposals
              WHERE repo = ? AND status <> 'pending' AND decided_at IS NOT NULL
              ORDER BY decided_at DESC, rowid DESC
              LIMIT ?
            `,
          )
          .all(repo, limit)
  ) as StoredRow[];
  return rows.map(toPendingProposal);
}

/**
 * Return the approved proposal that created one live memory, matching both
 * repository and stable memory id. Numeric row ids are not used because
 * SQLite may reuse them after deletion.
 */
export function findApprovedProposalForMemory(
  db: Database.Database,
  repository: unknown,
  memoryId: unknown,
): PendingProposal | null {
  const repo = normalizeRepository(repository);
  const stableId = typeof memoryId === "string" ? memoryId.trim() : "";
  if (!repo || !stableId) return null;
  const row = db
    .prepare(
      `
        SELECT ${PROPOSAL_COLUMNS}
        FROM memory_proposals
        WHERE repo = ? AND memory_id = ? AND status = 'approved'
        ORDER BY decided_at DESC, rowid DESC
        LIMIT 1
      `,
    )
    .get(repo, stableId) as StoredRow | undefined;
  return row ? toPendingProposal(row) : null;
}

export type ProposalMemoryReferenceStatus = "live" | "superseded" | "missing";

export interface ProposalMemoryReference {
  status: ProposalMemoryReferenceStatus;
  rowId: number | null;
}

/**
 * Resolve a proposal's historical memory reference by repository and stable
 * memory id using the existing live/superseded lifecycle. Numeric row ids are
 * never used, so a reused row id cannot point at another memory.
 */
export function getProposalMemoryReferenceStatus(
  db: Database.Database,
  repository: unknown,
  memoryId: unknown,
): ProposalMemoryReference {
  const repo = normalizeRepository(repository);
  const stableId = typeof memoryId === "string" ? memoryId.trim() : "";
  if (!repo || !stableId) return { status: "missing", rowId: null };
  const row = db
    .prepare(
      `
        SELECT rowid AS row_id, valid_to
        FROM memories
        WHERE repo = ? AND id = ?
        LIMIT 1
      `,
    )
    .get(repo, stableId) as { row_id: number; valid_to: number | null } | undefined;
  if (!row) return { status: "missing", rowId: null };
  return {
    status: row.valid_to === null ? "live" : "superseded",
    rowId: row.row_id,
  };
}

/**
 * Revise one pending proposal's note in place. Preserves the id, repo, type,
 * tags, source client and creation time. Only pending rows whose note still
 * matches the previewed text can be revised. The proposal remains pending.
 */
export function revisePendingProposal(
  db: Database.Database,
  repository: unknown,
  id: unknown,
  rawNote: unknown,
  expectedNote: unknown,
): ProposalRevisionResult {
  const repo = normalizeRepository(repository);
  const proposalId = validProposalId(id);
  if (!repo || !proposalId) return { status: "stale", reason: "not_found" };
  if (typeof expectedNote !== "string") return { status: "stale", reason: "changed" };
  const validated = validateProposalNote(rawNote);
  if (!validated.ok) {
    return { status: "rejected", reason: validated.reason, message: validated.message };
  }

  try {
    const run = db.transaction((): ProposalRevisionResult => {
      const row = selectProposalRow(db, repo, proposalId);
      if (!row) return { status: "stale", reason: "not_found" };
      if (row.status !== "pending") {
        return {
          status: "stale",
          reason: "decided",
          currentStatus: row.status as ProposalStatus,
        };
      }
      if (row.note !== expectedNote) return { status: "stale", reason: "changed" };
      const correction = parseCorrectionTargetJson(row.correction_target_json);
      if (correction.invalid) return { status: "stale", reason: "changed" };
      const dedupeKey = proposalDedupeKey(validated.note, correction.target?.memoryId);

      const conflictId = pendingProposalConflictId(
        db,
        repo,
        dedupeKey,
        proposalId,
      );
      if (conflictId) return { status: "conflict", conflictId };

      const changed = db
        .prepare(
          `
            UPDATE memory_proposals
            SET note = ?, dedupe_key = ?
            WHERE id = ? AND repo = ? AND status = 'pending' AND note = ?
          `,
        )
        .run(validated.note, dedupeKey, proposalId, repo, expectedNote);
      if (changed.changes !== 1) {
        const latest = selectProposalRow(db, repo, proposalId);
        if (!latest) return { status: "stale", reason: "not_found" };
        if (latest.status !== "pending") {
          return {
            status: "stale",
            reason: "decided",
            currentStatus: latest.status as ProposalStatus,
          };
        }
        return { status: "stale", reason: "changed" };
      }

      const updated = selectProposalRow(db, repo, proposalId);
      if (!updated) throw new Error("Updated proposal not found.");
      return { status: "revised", proposal: toPendingProposal(updated) };
    });
    return run.immediate();
  } catch {
    return { status: "failed", message: "Revision failed; proposal remains pending." };
  }
}

/** Return one proposal in the repository scope, regardless of decision state. */
export function getProposal(
  db: Database.Database,
  repository: unknown,
  id: unknown,
): PendingProposal | null {
  const repo = normalizeRepository(repository);
  const proposalId = validProposalId(id);
  if (!repo || !proposalId) return null;
  const row = selectProposalRow(db, repo, proposalId);
  return row ? toPendingProposal(row) : null;
}

/**
 * Approve one pending proposal atomically. A proposal that matches an existing
 * live memory is marked duplicate with a reference to that memory and the live
 * row is left untouched; nothing is merged, updated or superseded. Repeated or
 * concurrent decisions return the recorded terminal outcome without writing.
 */
export function approvePendingProposal(
  db: Database.Database,
  repository: unknown,
  id: unknown,
  workspace: unknown,
  expectedNote?: string,
  options: { acknowledgePinnedTarget?: boolean } = {},
): ProposalDecisionResult {
  const repo = normalizeRepository(repository);
  const proposalId = validProposalId(id);
  if (!repo || !proposalId) return notFound();
  const workspacePath =
    typeof workspace === "string" && workspace.trim() ? workspace.trim() : null;
  if (!workspacePath) {
    return { status: "failed", message: "Approval failed; proposal remains pending." };
  }

  try {
    const run = db.transaction((): ProposalDecisionResult => {
      const row = selectProposalRow(db, repo, proposalId);
      if (!row) return notFound();
      if (row.status !== "pending") return priorOutcome(row);
      if (expectedNote !== undefined && row.note !== expectedNote) {
        return { status: "stale", proposal: toPendingProposal(row) };
      }

      const proposal = toPendingProposal(row);
      if (proposal.correctionInvalid) {
        return { status: "stale", proposal, staleReason: "correction_invalid" };
      }
      let correctionTarget: MemoryLifecycleRecord | null = null;
      if (proposal.correction) {
        const target = getMemoryLifecycleRecordByStableId(db, proposal.correction.memoryId);
        if (!target) {
          return { status: "stale", proposal, staleReason: "correction_target_missing" };
        }
        if (
          target.repo !== proposal.repo ||
          target.repo !== proposal.correction.repo ||
          target.id !== proposal.correction.memoryId
        ) {
          return { status: "stale", proposal, staleReason: "correction_target_repository" };
        }
        if (target.valid_to !== null) {
          return { status: "stale", proposal, staleReason: "correction_target_retired" };
        }
        if (memoryLifecycleFingerprint(target) !== proposal.correction.fingerprint) {
          return { status: "stale", proposal, staleReason: "correction_target_changed" };
        }
        if (target.pinned !== 0 && !options.acknowledgePinnedTarget) {
          return { status: "stale", proposal, staleReason: "correction_target_pinned" };
        }
        correctionTarget = target;
      }
      const prepared = groundTemporalReferences(scrubSecrets(proposal.note).text);
      const duplicate = findDuplicate(
        db,
        proposal.repo,
        prepared,
        correctionTarget ? { excludeRowId: correctionTarget.row_id } : {},
      );
      const now = Math.floor(Date.now() / 1000);

      if (duplicate) {
        const changed = db
          .prepare(
            `
              UPDATE memory_proposals
              SET status = 'duplicate', decided_at = ?, memory_row_id = ?, memory_id = ?
              WHERE id = ? AND repo = ? AND status = 'pending'
            `,
          )
          .run(now, duplicate.memory.row_id, duplicate.memory.id, proposalId, repo);
        if (changed.changes !== 1) {
          throw new Error("Proposal decision changed concurrently.");
        }
        const updated = selectProposalRow(db, repo, proposalId);
        if (!updated) throw new Error("Updated proposal not found.");
        return {
          status: "duplicate",
          proposal: toPendingProposal(updated),
          memoryRowId: duplicate.memory.row_id,
          memoryId: duplicate.memory.id,
          repeated: false,
        };
      }

      const storedAlias = db
        .prepare("SELECT canonical FROM repo_aliases WHERE alias = ?")
        .get(proposal.repo) as { canonical: string } | undefined;
      if (storedAlias && storedAlias.canonical !== proposal.repo) {
        throw new Error("Stored repository mapping changed.");
      }
      if (!storedAlias) upsertAlias(db, proposal.repo, proposal.repo);
      const saved = rememberNote(db, workspacePath, {
        note: proposal.note,
        repo: proposal.repo,
        trustedRepo: true,
        type: proposal.type ?? undefined,
        tags: proposal.tags,
        sourceAgent: proposal.sourceClient,
        // Proposals do not store capture-checkout provenance. A matching
        // canonical repo key is insufficient (remote-less folder names can
        // collide, and remote normalization drops the host), so approval must
        // not inherit file refs from the review checkout.
        trackFileRefs: false,
        ...(correctionTarget ? { supersedesId: correctionTarget.row_id } : {}),
      });
      if (saved.status === "rejected") {
        throw new Error("Approval save rejected.");
      }
      if (saved.status !== "stored" || saved.repo !== proposal.repo) {
        // A merge or repository remap would violate the approval contract.
        throw new Error("Approval did not create one new memory in the stored repository.");
      }
      if (correctionTarget) {
        if (
          saved.superseded?.status !== "superseded" ||
          saved.superseded.rowId !== correctionTarget.row_id ||
          saved.rowId === correctionTarget.row_id
        ) {
          throw new Error("Approval did not supersede the correction target with a new replacement.");
        }
        const supersededTarget = getMemoryLifecycleRecordByStableId(
          db,
          correctionTarget.id,
        );
        if (!supersededTarget || supersededTarget.valid_to === null) {
          throw new Error("Approval did not retire the correction target.");
        }
        // A pinned target's replacement inherits the pin.
        if (correctionTarget.pinned !== 0) {
          db.prepare("UPDATE memories SET pinned = 1 WHERE rowid = ?").run(saved.rowId);
        }
      }
      const memory = db
        .prepare("SELECT rowid AS row_id, id FROM memories WHERE rowid = ?")
        .get(saved.rowId) as { row_id: number; id: string } | undefined;
      if (!memory) throw new Error("Approved memory not found.");

      const changed = db
        .prepare(
          `
            UPDATE memory_proposals
            SET status = 'approved', decided_at = ?, memory_row_id = ?, memory_id = ?
            WHERE id = ? AND repo = ? AND status = 'pending'
          `,
        )
        .run(now, memory.row_id, memory.id, proposalId, repo);
      if (changed.changes !== 1) {
        throw new Error("Proposal decision changed concurrently.");
      }
      const updated = selectProposalRow(db, repo, proposalId);
      if (!updated) throw new Error("Updated proposal not found.");
      return {
        status: "approved",
        proposal: toPendingProposal(updated),
        memoryRowId: memory.row_id,
        memoryId: memory.id,
        repeated: false,
      };
    });
    return run.immediate();
  } catch {
    return { status: "failed", message: "Approval failed; proposal remains pending." };
  }
}

/**
 * Reject one pending proposal atomically. Rejection never creates a memory;
 * repeated or concurrent attempts return the recorded terminal outcome.
 */
export function rejectPendingProposal(
  db: Database.Database,
  repository: unknown,
  id: unknown,
  expectedNote?: string,
): ProposalDecisionResult {
  const repo = normalizeRepository(repository);
  const proposalId = validProposalId(id);
  if (!repo || !proposalId) return notFound();

  try {
    const run = db.transaction((): ProposalDecisionResult => {
      const row = selectProposalRow(db, repo, proposalId);
      if (!row) return notFound();
      if (row.status !== "pending") return priorOutcome(row);
      if (expectedNote !== undefined && row.note !== expectedNote) {
        return { status: "stale", proposal: toPendingProposal(row) };
      }

      const now = Math.floor(Date.now() / 1000);
      const changed = db
        .prepare(
          `
            UPDATE memory_proposals
            SET status = 'rejected', decided_at = ?
            WHERE id = ? AND repo = ? AND status = 'pending'
          `,
        )
        .run(now, proposalId, repo);
      if (changed.changes !== 1) {
        throw new Error("Proposal decision changed concurrently.");
      }
      const updated = selectProposalRow(db, repo, proposalId);
      if (!updated) throw new Error("Updated proposal not found.");
      return {
        status: "rejected",
        proposal: toPendingProposal(updated),
        repeated: false,
      };
    });
    return run.immediate();
  } catch {
    return { status: "failed", message: "Rejection failed; proposal remains pending." };
  }
}
