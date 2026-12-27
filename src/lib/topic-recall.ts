import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import type { MemoryRecord } from "../db/client.js";
import { parseTags, type ContextRow } from "./context.js";
import type { RecallGateTrace } from "./decision-traces.js";
import type { DeploymentRecallAnchor } from "./hook-state.js";
import { lightStem, tokenizeQuery } from "./fts.js";
import { STOP_WORDS } from "./inference.js";
import { repositoryConfigFlag } from "./proposal-capture.js";

export const TOPIC_RECALL_CONFIG_KEY = "topicRecall";
export const TOPIC_RECALL_MAX_MEMORIES = 3;
export const TOPIC_RECALL_TEXT_LIMIT = 2500;
export const TOPIC_RECALL_MIN_SHARED_TERMS = 2;
/** A later-prompt candidate must share at least 1/N of the prompt's distinctive terms. */
export const TOPIC_RECALL_PROMPT_COVERAGE = 3;
export const TOPIC_RECALL_CANDIDATES = 12;
export const ROLLBACK_ANCHOR_TTL_SECONDS = 5 * 60;
const ROLLBACK_NOTE_LIMIT = 4000;
const DEPLOYMENT_TOPIC = /\b(?:deploy(?:ments?|s|ed|ing)?|rollouts?)\b/i;
const ROLLBACK_ACTION = /\b(?:rollback|roll(?:ed|ing)?\s+back|revert(?:s|ed|ing)?|undo)\b/i;
const ROLLBACK_FOLLOWUP = /^(?:and )?how (?:do|can|should) (?:we|i) (?:(?:undo|revert|roll back) (?:it|this|that)|roll (?:it|this|that) back)(?: if (?:it|this|that) (?:goes wrong|fails))?$/;

// Task verbs and filler that appear in most prompts and carry no topic.
const GENERIC_PROMPT_WORDS = new Set([
  "add", "adds", "change", "changes", "check", "explain", "fix", "fixes", "help",
  "implement", "please", "show", "update", "updates", "work", "file", "files",
  "code", "repo", "repository", "project", "thing", "things", "about", "some",
  "any", "all", "more", "let", "lets", "run", "runs",
]);

/** Repository-scoped, default-off opt-in: `"topicRecall": true` in .fossel/config.json. */
export function topicRecallEnabled(checkoutCwd: string): boolean {
  return repositoryConfigFlag(checkoutCwd, TOPIC_RECALL_CONFIG_KEY);
}

function topicStems(text: string): Set<string> {
  return new Set(
    tokenizeQuery(text)
      .filter(
        (token) =>
          token.length >= 3 &&
          !/^\d+$/.test(token) &&
          !STOP_WORDS.has(token) &&
          !GENERIC_PROMPT_WORDS.has(token),
      )
      .map(lightStem),
  );
}

function sameTerm(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

function sharedTerms(prompt: Set<string>, memory: Set<string>): number {
  let shared = 0;
  for (const term of prompt) {
    for (const candidate of memory) {
      if (sameTerm(term, candidate)) {
        shared += 1;
        break;
      }
    }
  }
  return shared;
}

function rowTerms(row: ContextRow): Set<string> {
  return topicStems(`${row.note} ${parseTags(row.tags).join(" ")}`);
}

/**
 * Keep only fresh candidates whose shared distinctive terms cover enough of
 * the prompt: at least two, and at least a third of the prompt's distinctive
 * terms. FTS's OR tier can match on incidental words, and a long prompt makes
 * two incidental overlaps likely; scaling the requirement with prompt length
 * keeps later-prompt recall quiet unless the topic clearly overlaps.
 */
export function selectTopicRecallRows(
  prompt: string,
  rows: ContextRow[],
  shownMemoryIds: readonly number[],
  trace?: RecallGateTrace,
): ContextRow[] {
  const promptTerms = topicStems(prompt);
  if (!trace) {
    if (promptTerms.size < TOPIC_RECALL_MIN_SHARED_TERMS) return [];
    const needed = topicRecallRequiredTerms(promptTerms.size);
    const shown = new Set(shownMemoryIds);
    return rows
      .filter((row) => !shown.has(row.row_id))
      .filter((row) => sharedTerms(promptTerms, rowTerms(row)) >= needed)
      .slice(0, TOPIC_RECALL_MAX_MEMORIES);
  }
  const rejectedIds: string[] = [];
  const rejectionReasons: Record<string, number> = {};
  const reject = (row: ContextRow, reason: string) => {
    rejectionReasons[reason] = (rejectionReasons[reason] ?? 0) + 1;
    rejectedIds.push(row.id);
  };
  trace.promptTermCount = promptTerms.size;
  trace.candidateCount = rows.length;
  if (promptTerms.size < TOPIC_RECALL_MIN_SHARED_TERMS) {
    delete trace.requiredTerms;
    trace.eligibleCount = 0;
    trace.selectedIds = [];
    trace.rejectedIds = rows.map((row) => row.id);
    trace.rejectionReasons = rows.length > 0 ? { insufficient_prompt_terms: rows.length } : {};
    trace.reason = "insufficient_prompt_terms";
    return [];
  }
  const needed = topicRecallRequiredTerms(promptTerms.size);
  const shown = new Set(shownMemoryIds);
  const eligible: ContextRow[] = [];
  for (const row of rows) {
    if (shown.has(row.row_id)) {
      reject(row, "already_shown");
      continue;
    }
    if (sharedTerms(promptTerms, rowTerms(row)) < needed) {
      reject(row, "below_relevance_gate");
      continue;
    }
    eligible.push(row);
  }
  const selected = eligible.slice(0, TOPIC_RECALL_MAX_MEMORIES);
  for (const row of eligible.slice(TOPIC_RECALL_MAX_MEMORIES)) {
    reject(row, "selection_limit");
  }
  trace.requiredTerms = needed;
  trace.eligibleCount = eligible.length;
  trace.selectedIds = selected.map((row) => row.id);
  trace.rejectedIds = rejectedIds;
  trace.rejectionReasons = rejectionReasons;
  trace.reason =
    selected.length > 0
      ? "eligible"
      : rows.length === 0
        ? "no_candidates"
        : (rejectionReasons.below_relevance_gate ?? 0) > 0
          ? "below_relevance_gate"
          : (rejectionReasons.already_shown ?? 0) > 0
            ? "already_shown"
            : (rejectionReasons.selection_limit ?? 0) > 0
              ? "selection_limit"
              : "no_candidates";
  return selected;
}

/** Shared distinctive terms a later-prompt candidate needs for a prompt of `promptTerms` terms. */
export function topicRecallRequiredTerms(promptTerms: number): number {
  return Math.max(TOPIC_RECALL_MIN_SHARED_TERMS, Math.ceil(promptTerms / TOPIC_RECALL_PROMPT_COVERAGE));
}

/**
 * First-prompt gate for topicRecall projects. Same term matching as the
 * later-prompt gate, but a prompt with fewer than two distinctive terms only
 * needs all of them, so short exact queries ("Redis?", "HTTP 401") still
 * recall. A prompt with no distinctive terms recalls nothing. No new cap: the
 * first prompt keeps its existing candidate count and context budget.
 */
export function selectFirstPromptRows(
  prompt: string,
  rows: ContextRow[],
  trace?: RecallGateTrace,
): ContextRow[] {
  const promptTerms = topicStems(prompt);
  if (!trace) {
    if (promptTerms.size === 0) return [];
    const needed = Math.min(TOPIC_RECALL_MIN_SHARED_TERMS, promptTerms.size);
    return rows.filter((row) => sharedTerms(promptTerms, rowTerms(row)) >= needed);
  }
  trace.promptTermCount = promptTerms.size;
  trace.candidateCount = rows.length;
  if (promptTerms.size === 0) {
    delete trace.requiredTerms;
    trace.eligibleCount = 0;
    trace.selectedIds = [];
    trace.rejectedIds = rows.map((row) => row.id);
    trace.rejectionReasons = rows.length > 0 ? { insufficient_prompt_terms: rows.length } : {};
    trace.reason = "insufficient_prompt_terms";
    return [];
  }
  const needed = Math.min(TOPIC_RECALL_MIN_SHARED_TERMS, promptTerms.size);
  const selected: ContextRow[] = [];
  const rejectedIds: string[] = [];
  const rejectionReasons: Record<string, number> = {};
  for (const row of rows) {
    if (sharedTerms(promptTerms, rowTerms(row)) >= needed) {
      selected.push(row);
    } else {
      rejectionReasons.below_relevance_gate = (rejectionReasons.below_relevance_gate ?? 0) + 1;
      rejectedIds.push(row.id);
    }
  }
  trace.requiredTerms = needed;
  trace.eligibleCount = selected.length;
  trace.selectedIds = selected.map((row) => row.id);
  trace.rejectedIds = rejectedIds;
  trace.rejectionReasons = rejectionReasons;
  trace.reason =
    selected.length > 0 ? "eligible" : rows.length === 0 ? "no_candidates" : "below_relevance_gate";
  return selected;
}

function noteFingerprint(note: string): string {
  return createHash("sha256").update(note).digest("hex");
}

export function createDeploymentAnchor(
  repo: string,
  rows: ContextRow[],
  deliveredIds: readonly number[],
  truncated: boolean,
  now: number,
): DeploymentRecallAnchor | undefined {
  if (truncated || deliveredIds.length !== 1) return undefined;
  const row = rows.find((candidate) => candidate.row_id === deliveredIds[0]);
  if (
    !row || row.repo !== repo || row.id.length > 256 || row.note.length > ROLLBACK_NOTE_LIMIT ||
    !DEPLOYMENT_TOPIC.test(row.note) || ROLLBACK_ACTION.test(row.note)
  ) return undefined;
  return { repo, memoryId: row.id, fingerprint: noteFingerprint(row.note), at: now };
}

function validDeploymentAnchor(anchor: unknown, repo: string, now: number): anchor is DeploymentRecallAnchor {
  if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) return false;
  const value = anchor as Partial<DeploymentRecallAnchor>;
  return value.repo === repo &&
    typeof value.memoryId === "string" && value.memoryId.length > 0 && value.memoryId.length <= 256 &&
    typeof value.fingerprint === "string" && /^[a-f0-9]{64}$/.test(value.fingerprint) &&
    typeof value.at === "number" && Number.isFinite(value.at) &&
    now >= value.at && now - value.at <= ROLLBACK_ANCHOR_TTL_SECONDS;
}

export function findAnchoredRollbackRows(
  db: Database.Database,
  repo: string,
  prompt: string,
  anchor: unknown,
  shownMemoryIds: readonly number[],
  now: number,
): ContextRow[] {
  const normalized = prompt.trim().toLowerCase().replace(/\s+/g, " ").replace(/[?!.]+$/, "");
  if (!ROLLBACK_FOLLOWUP.test(normalized) || !validDeploymentAnchor(anchor, repo, now)) return [];
  const memory = db.prepare(
    "SELECT substr(note, 1, ?) AS note FROM memories WHERE repo = ? AND id = ? AND valid_to IS NULL",
  ).get(ROLLBACK_NOTE_LIMIT + 1, repo, anchor.memoryId) as { note: string } | undefined;
  if (
    !memory || memory.note.length > ROLLBACK_NOTE_LIMIT ||
    noteFingerprint(memory.note) !== anchor.fingerprint || !DEPLOYMENT_TOPIC.test(memory.note)
  ) return [];

  const candidates = db.prepare(`
    SELECT rowid AS row_id, id, repo, type, substr(note, 1, ?) AS note, tags, created_at, updated_at, pinned
    FROM memories
    WHERE repo = ? AND valid_to IS NULL AND (
      lower(note) LIKE '%rollback%' OR lower(note) LIKE '%roll back%' OR
      lower(note) LIKE '%rolled back%' OR lower(note) LIKE '%rolling back%' OR
      lower(note) LIKE '%revert%' OR lower(note) LIKE '%undo%'
    )
    ORDER BY rowid ASC
    LIMIT ?
  `).all(ROLLBACK_NOTE_LIMIT + 1, repo, TOPIC_RECALL_CANDIDATES + 1) as MemoryRecord[];
  if (candidates.length > TOPIC_RECALL_CANDIDATES) return [];
  const anchorTerms = topicStems(memory.note);
  const plausible = candidates.filter((row) =>
    row.note.length <= ROLLBACK_NOTE_LIMIT && DEPLOYMENT_TOPIC.test(row.note) &&
    ROLLBACK_ACTION.test(row.note) &&
    sharedTerms(anchorTerms, topicStems(row.note)) >= TOPIC_RECALL_MIN_SHARED_TERMS,
  );
  if (plausible.length !== 1 || shownMemoryIds.includes(plausible[0].row_id)) return [];
  return [{ ...plausible[0], source: "search" }];
}
