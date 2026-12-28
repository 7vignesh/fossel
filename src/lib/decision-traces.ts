import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { repositoryConfigFlag, repositoryRoot } from "./proposal-capture.js";

/**
 * Opt-in, bounded local structured diagnostics for memory decisions.
 *
 * Traces record stage, reason codes, counts, latency and safe local identifiers
 * only. Raw prompts, notes, transcripts, filesystem paths and credentials are
 * never accepted into the schema: events are rebuilt from whitelisted fields and
 * validated again on read. A trace write never throws and never blocks a hook,
 * tool or CLI command. Nothing leaves the local filesystem.
 */

export const DECISION_TRACES_CONFIG_KEY = "decisionTraces";
export const DECISION_TRACE_RETENTION_SECONDS = 7 * 24 * 60 * 60;
export const DECISION_TRACE_MAX_EVENTS = 500;
export const DECISION_TRACE_MAX_FILE_BYTES = 256 * 1024;
export const DECISION_TRACE_MAX_EVENT_BYTES = 4096;
export const DECISION_TRACE_MAX_IDS = 20;
export const DECISION_TRACE_DEFAULT_LIMIT = 50;
export const DECISION_TRACE_MAX_LIMIT = 500;

const MAX_READ_BYTES = DECISION_TRACE_MAX_FILE_BYTES * 2;
const LOCK_STALE_MS = 2000;
const LOCK_WAIT_MS = 5000;
const TRACE_ID_RE = /^[0-9a-f]{12}$/;
/** Fossel memory ids are nanoids; arbitrary strings are never stored in traces. */
const MEMORY_ID_RE = /^[A-Za-z0-9_-]{21}$/;
const CLIENTS = new Set(["claude", "codex", "cursor", "kiro", "pi", "unknown", "mcp"]);

export type DecisionTraceKind = "recall" | "capture" | "policy";

const STAGES_BY_KIND: Record<DecisionTraceKind, ReadonlySet<string>> = {
  recall: new Set([
    "startup_context",
    "first_prompt_recall",
    "later_prompt_recall",
    "cursor_prompt_recall",
    "cursor_prompt_queue",
    "get_context",
  ]),
  capture: new Set(["proposal_capture", "handoff_capture"]),
  policy: new Set(["write_policy"]),
};

const OUTCOMES_BY_KIND: Record<DecisionTraceKind, ReadonlySet<string>> = {
  recall: new Set([
    "emitted",
    "not_emitted",
    "skipped",
    "no_candidates",
    "tool_error",
    "queued",
    "failed",
  ]),
  capture: new Set(["stored", "existing", "skipped", "rejected", "failed", "saved"]),
  policy: new Set(["direct", "reviewed", "read_only", "invalid"]),
};

const REASONS_BY_KIND: Record<DecisionTraceKind, ReadonlySet<string>> = {
  recall: new Set([
    "non_substantive_prompt",
    "topic_recall_disabled",
    "rollback_anchor_unavailable",
    "state_save_failed",
    "bounded_empty",
    "no_candidates",
    "already_shown",
    "all_rejected",
    "tool_error",
    "rollback_anchor",
    "first_prompt",
    "later_prompt",
    "followup_pending",
    "insufficient_prompt_terms",
    "below_relevance_gate",
    "selection_limit",
  ]),
  capture: new Set([
    "write_policy_denied",
    "no_prepared_candidate",
    "queued_for_review",
    "already_queued",
    "duplicate_or_policy",
    "candidate_rejected",
    "storage_failure",
    "created",
    "handoff_exists",
    "skipped",
  ]),
  policy: new Set([
    "direct_writes_allowed",
    "direct_writes_refused",
    "all_writes_refused",
    "invalid_write_policy",
  ]),
};

const COUNT_KEYS = new Set([
  "pinned",
  "recent",
  "fts",
  "vector",
  "entity",
  "edge",
  "fused",
  "candidates",
  "retrieval_latency_ms",
  "query",
  "search_only",
  "tag_filter",
  "tags",
  "tag_match_and",
  "result_count",
  "limit",
  "eligible",
  "prompt_terms",
  "required_terms",
  "selected",
  "emitted",
  "filtered_shown",
  "truncated",
  "topic_recall",
  "fallback",
  "proposals_allowed",
  "handoff_allowed",
  "bookkeeping",
  "prompt_recall_done",
  "capture_reminders",
]);

const REJECTION_REASON_KEYS = new Set([
  "duplicate_row_id",
  "tag_filter",
  "duplicate_note",
  "selection_limit",
  "already_shown",
  "below_relevance_gate",
  "insufficient_prompt_terms",
]);

const EVENT_NAMES = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "sessionStart",
  "sessionEnd",
  "beforeSubmitPrompt",
  "afterAgentResponse",
  "afterAgentThought",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "subagentStart",
  "subagentStop",
  "preCompact",
  "stop",
  "session_start",
  "before_agent_start",
  "agent_before_settle",
  "agent_settled",
  "agent_start",
  "agent_end",
  "agentSpawn",
  "userPromptSubmit",
  "agentStop",
  "prompt_submit",
  "prompt_capture",
  "post_tool_use",
  "assistant_response",
  "other",
  "get_context",
]);
export type DecisionTraceDeliveryStatus =
  | "not_applicable"
  | "not_emitted"
  | "emitted_unverified";

export interface DecisionTraceDelivery {
  status: DecisionTraceDeliveryStatus;
  /** Client-side delivery is never observable from Fossel; always false. */
  clientDeliveryObserved: false;
}

export interface DecisionTraceEvent {
  version: 1;
  id: string;
  at: number;
  correlationId: string;
  repo: string;
  kind: DecisionTraceKind;
  stage: string;
  outcome: string;
  reason?: string;
  client?: string;
  event?: string;
  latencyMs?: number;
  counts?: Record<string, number>;
  selectedIds?: string[];
  emittedIds?: string[];
  rejectedIds?: string[];
  rejectionReasons?: Record<string, number>;
  delivery?: DecisionTraceDelivery;
}

export interface DecisionTraceEventInput {
  kind: DecisionTraceKind;
  stage: string;
  outcome: string;
  reason?: string;
  client?: string;
  event?: string;
  latencyMs?: number;
  counts?: Record<string, number>;
  selectedIds?: string[];
  emittedIds?: string[];
  rejectedIds?: string[];
  rejectionReasons?: Record<string, number>;
  delivery?: { status: DecisionTraceDeliveryStatus; clientDeliveryObserved?: false };
}

export interface ContextTraceStats {
  sourceCounts: Record<string, number>;
  candidateCount: number;
  selectedIds: string[];
  rejectedIds: string[];
  rejectionReasons: Record<string, number>;
  latencyMs: number;
  query: boolean;
  searchOnly: boolean;
  tagFilter: boolean;
}

export function createContextTraceStats(): ContextTraceStats {
  return {
    sourceCounts: {},
    candidateCount: 0,
    selectedIds: [],
    rejectedIds: [],
    rejectionReasons: {},
    latencyMs: 0,
    query: false,
    searchOnly: false,
    tagFilter: false,
  };
}

export interface RecallGateTrace {
  promptTermCount: number;
  requiredTerms?: number;
  candidateCount: number;
  eligibleCount: number;
  selectedIds: string[];
  rejectedIds: string[];
  rejectionReasons: Record<string, number>;
  reason: string;
}

export function createRecallGateTrace(): RecallGateTrace {
  return {
    promptTermCount: 0,
    candidateCount: 0,
    eligibleCount: 0,
    selectedIds: [],
    rejectedIds: [],
    rejectionReasons: {},
    reason: "",
  };
}

/** Repository-scoped, default-off opt-in: literal `"decisionTraces": true`. */
export function decisionTracesEnabled(checkoutCwd: string): boolean {
  return repositoryConfigFlag(checkoutCwd, DECISION_TRACES_CONFIG_KEY);
}

/** Safe local repository identifier: a short hash of the checkout root, never a path. */
export function traceRepoId(cwd: string): string {
  let root = cwd;
  try {
    root = repositoryRoot(cwd);
  } catch {
    root = cwd;
  }
  return createHash("sha256")
    .update(`fossel-decision-trace-repo:v1\u0000${root}`)
    .digest("hex")
    .slice(0, 12);
}

export function defaultTraceDir(): string {
  const override = process.env.FOSSEL_TRACE_DIR?.trim();
  if (override) return override;
  return join(homedir(), ".fossel", "traces");
}

export function traceFilePath(dir: string = defaultTraceDir()): string {
  return join(dir, "events.jsonl");
}

function traceId(): string {
  return randomBytes(6).toString("hex");
}

function safeCode(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  return typeof value === "string" && allowed.has(value) ? value : undefined;
}

function safeEvent(value: unknown): string | undefined {
  return typeof value === "string" && EVENT_NAMES.has(value) ? value : undefined;
}

function safeId(value: unknown): string | undefined {
  return typeof value === "string" && MEMORY_ID_RE.test(value) ? value : undefined;
}

function sanitizeIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const raw of value) {
    const id = safeId(raw);
    if (!id || out.includes(id)) continue;
    out.push(id);
    if (out.length >= DECISION_TRACE_MAX_IDS) break;
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeCounts(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): Record<string, number> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, number> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!allowedKeys.has(key)) continue;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) continue;
    out[key] = raw;
    count += 1;
    if (count >= 24) break;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function fitEvent(event: DecisionTraceEvent): DecisionTraceEvent | null {
  const size = (value: DecisionTraceEvent) => Buffer.byteLength(JSON.stringify(value), "utf8");
  if (size(event) <= DECISION_TRACE_MAX_EVENT_BYTES) return event;
  const trimmed: DecisionTraceEvent = { ...event };
  delete trimmed.rejectedIds;
  if (size(trimmed) <= DECISION_TRACE_MAX_EVENT_BYTES) return trimmed;
  delete trimmed.rejectionReasons;
  delete trimmed.selectedIds;
  delete trimmed.emittedIds;
  if (size(trimmed) <= DECISION_TRACE_MAX_EVENT_BYTES) return trimmed;
  delete trimmed.counts;
  delete trimmed.latencyMs;
  delete trimmed.reason;
  return size(trimmed) <= DECISION_TRACE_MAX_EVENT_BYTES ? trimmed : null;
}

function sanitizeEvent(raw: unknown): DecisionTraceEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  if (input.version !== 1) return null;
  if (
    typeof input.id !== "string" ||
    !TRACE_ID_RE.test(input.id) ||
    typeof input.correlationId !== "string" ||
    !TRACE_ID_RE.test(input.correlationId) ||
    typeof input.repo !== "string" ||
    !TRACE_ID_RE.test(input.repo) ||
    typeof input.at !== "number" ||
    !Number.isSafeInteger(input.at) ||
    input.at < 0
  ) {
    return null;
  }
  if (input.kind !== "recall" && input.kind !== "capture" && input.kind !== "policy") {
    return null;
  }
  const kind = input.kind;
  const stage = safeCode(input.stage, STAGES_BY_KIND[kind]);
  const outcome = safeCode(input.outcome, OUTCOMES_BY_KIND[kind]);
  if (!stage || !outcome) return null;

  const event: DecisionTraceEvent = {
    version: 1,
    id: input.id,
    at: input.at,
    correlationId: input.correlationId,
    repo: input.repo,
    kind,
    stage,
    outcome,
  };
  const reason = safeCode(input.reason, REASONS_BY_KIND[kind]);
  if (reason) event.reason = reason;
  if (typeof input.client === "string" && CLIENTS.has(input.client)) {
    event.client = input.client;
  }
  const eventName = safeEvent(input.event);
  if (eventName) event.event = eventName;
  if (typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs) && input.latencyMs >= 0) {
    event.latencyMs = Math.min(Math.round(input.latencyMs), 86_400_000);
  }
  const counts = sanitizeCounts(input.counts, COUNT_KEYS);
  if (counts) event.counts = counts;
  const selectedIds = sanitizeIds(input.selectedIds);
  if (selectedIds) event.selectedIds = selectedIds;
  const emittedIds = sanitizeIds(input.emittedIds);
  if (emittedIds) event.emittedIds = emittedIds;
  const rejectedIds = sanitizeIds(input.rejectedIds);
  if (rejectedIds) event.rejectedIds = rejectedIds;
  const rejectionReasons = sanitizeCounts(input.rejectionReasons, REJECTION_REASON_KEYS);
  if (rejectionReasons) event.rejectionReasons = rejectionReasons;
  const delivery = input.delivery;
  if (delivery && typeof delivery === "object" && !Array.isArray(delivery)) {
    const status = (delivery as Record<string, unknown>).status;
    if (status === "not_applicable" || status === "not_emitted" || status === "emitted_unverified") {
      event.delivery = { status, clientDeliveryObserved: false };
    }
  }
  return fitEvent(event);
}

type TargetState = "missing" | "regular" | "unsafe";

function inspectTarget(path: string): TargetState {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile()) return "unsafe";
    return "regular";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "unsafe";
  }
}

function ensureTraceDir(dir: string): boolean {
  try {
    const stat = lstatSync(dir);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function withTraceLock<T>(dir: string, fn: () => T): T | null {
  const lock = `${traceFilePath(dir)}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // On Windows, creating the lock while a just-removed one is still
      // delete-pending (another process holds a handle, e.g. a contender's
      // lstat) fails with EPERM/EACCES instead of EEXIST. That is contention,
      // not a permission error, so it waits within the same deadline (#321).
      // Elsewhere those codes are real permission errors and fail fast.
      const contended =
        code === "EEXIST" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"));
      if (!contended) return null;
      try {
        if (Date.now() - lstatSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
      } catch {
        // Released between open and lstat; retry.
      }
      if (Date.now() > deadline) return null;
      Atomics.wait(sleepCell, 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

function writeTraceFile(path: string, text: string): boolean {
  try {
    try {
      accessSync(path, constants.W_OK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const temp = `${path}.${process.pid}.${traceId()}.tmp`;
    try {
      writeFileSync(temp, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
      for (let attempt = 0; ; attempt += 1) {
        try {
          renameSync(temp, path);
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
            return false;
          }
          Atomics.wait(sleepCell, 0, 0, 20);
        }
      }
    } finally {
      rmSync(temp, { force: true });
    }
  } catch {
    return false;
  }
}

function readTraceLines(path: string): string[] {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) return [];
    const readBytes = Math.min(stat.size, MAX_READ_BYTES);
    const start = stat.size - readBytes;
    const buffer = Buffer.alloc(readBytes);
    const fd = openSync(path, "r");
    try {
      let filled = 0;
      while (filled < readBytes) {
        const read = readSync(fd, buffer, filled, readBytes - filled, start + filled);
        if (read <= 0) break;
        filled += read;
      }
      let text = buffer.subarray(0, filled).toString("utf8");
      if (start > 0) {
        const newline = text.indexOf("\n");
        text = newline >= 0 ? text.slice(newline + 1) : "";
      }
      return text.split("\n").filter((line) => line.trim().length > 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

function retainedEvents(path: string, now: number): DecisionTraceEvent[] {
  const cutoff = now - DECISION_TRACE_RETENTION_SECONDS;
  const events: DecisionTraceEvent[] = [];
  for (const line of readTraceLines(path)) {
    try {
      const event = sanitizeEvent(JSON.parse(line));
      if (event && event.at >= cutoff && event.at <= now + 300) {
        events.push(event);
      }
    } catch {
      // Corrupt or foreign lines are ignored and dropped on the next bounded rewrite.
    }
  }
  return events;
}

export interface RecordDecisionTraceOptions {
  dir?: string;
  repoId?: string;
  correlationId?: string;
  now?: number;
}

/** Append one bounded, sanitized trace event. Storage failures return false. */
export function recordDecisionTrace(
  input: DecisionTraceEventInput,
  options: RecordDecisionTraceOptions = {},
): boolean {
  try {
    const now = options.now ?? Math.floor(Date.now() / 1000);
    const repoId = options.repoId;
    const correlationId = options.correlationId ?? traceId();
    if (
      !repoId ||
      !TRACE_ID_RE.test(repoId) ||
      !TRACE_ID_RE.test(correlationId) ||
      !Number.isSafeInteger(now) ||
      now < 0
    ) {
      return false;
    }
    const event = sanitizeEvent({
      version: 1,
      id: traceId(),
      at: now,
      correlationId,
      repo: repoId,
      kind: input.kind,
      stage: input.stage,
      outcome: input.outcome,
      reason: input.reason,
      client: input.client,
      event: input.event,
      latencyMs: input.latencyMs,
      counts: input.counts,
      selectedIds: input.selectedIds,
      emittedIds: input.emittedIds,
      rejectedIds: input.rejectedIds,
      rejectionReasons: input.rejectionReasons,
      delivery: input.delivery
        ? { status: input.delivery.status, clientDeliveryObserved: false }
        : undefined,
    });
    if (!event) return false;
    const line = JSON.stringify(event);
    if (Buffer.byteLength(line, "utf8") + 1 > DECISION_TRACE_MAX_EVENT_BYTES) return false;

    const dir = options.dir ?? defaultTraceDir();
    if (!ensureTraceDir(dir)) return false;
    const path = traceFilePath(dir);
    if (inspectTarget(path) === "unsafe") return false;

    return (
      withTraceLock(dir, () => {
        if (inspectTarget(path) === "unsafe") return false;
        const events = retainedEvents(path, now);
        events.push(event);
        let kept = events.slice(-DECISION_TRACE_MAX_EVENTS);
        let lines = kept.map((entry) => JSON.stringify(entry));
        let bytes = lines.reduce((sum, entry) => sum + Buffer.byteLength(entry, "utf8") + 1, 0);
        while (lines.length > 1 && bytes > DECISION_TRACE_MAX_FILE_BYTES) {
          const removed = lines.shift()!;
          bytes -= Buffer.byteLength(removed, "utf8") + 1;
        }
        if (lines.length === 1 && bytes > DECISION_TRACE_MAX_FILE_BYTES) return false;
        const text = lines.length > 0 ? `${lines.join("\n")}\n` : "";
        return writeTraceFile(path, text);
      }) ?? false
    );
  } catch {
    return false;
  }
}

export interface ReadDecisionTracesOptions {
  dir?: string;
  repoId?: string;
  correlationId?: string;
  limit?: number;
  now?: number;
}

/** Read bounded in-window events without mutating the trace file. */
export function readDecisionTraces(options: ReadDecisionTracesOptions = {}): DecisionTraceEvent[] {
  try {
    const now = options.now ?? Math.floor(Date.now() / 1000);
    const dir = options.dir ?? defaultTraceDir();
    const path = traceFilePath(dir);
    if (inspectTarget(path) !== "regular") return [];
    let events = retainedEvents(path, now);
    if (options.repoId) events = events.filter((event) => event.repo === options.repoId);
    if (options.correlationId) {
      events = events.filter((event) => event.correlationId === options.correlationId);
    }
    const limit = Math.min(
      Math.max(Math.trunc(options.limit ?? DECISION_TRACE_DEFAULT_LIMIT), 1),
      DECISION_TRACE_MAX_LIMIT,
    );
    return events.slice(-limit);
  } catch {
    return [];
  }
}

export interface ClearDecisionTracesResult {
  ok: boolean;
  removed: number;
  remaining: number;
}

/** Clear all events or only one repository's events, compacting the file atomically. */
export function clearDecisionTraces(
  options: { dir?: string; repoId?: string; all?: boolean; now?: number } = {},
): ClearDecisionTracesResult {
  try {
    const now = options.now ?? Math.floor(Date.now() / 1000);
    const dir = options.dir ?? defaultTraceDir();
    const path = traceFilePath(dir);
    const initial = inspectTarget(path);
    if (initial === "missing") return { ok: true, removed: 0, remaining: 0 };
    if (initial === "unsafe") return { ok: false, removed: 0, remaining: 0 };
    if (!ensureTraceDir(dir)) return { ok: false, removed: 0, remaining: 0 };
    return (
      withTraceLock(dir, () => {
        const target = inspectTarget(path);
        if (target === "missing") return { ok: true, removed: 0, remaining: 0 };
        if (target === "unsafe") return { ok: false, removed: 0, remaining: 0 };
        const events = retainedEvents(path, now);
        let kept: DecisionTraceEvent[];
        if (options.all || !options.repoId) {
          kept = [];
        } else {
          kept = events.filter((event) => event.repo !== options.repoId);
        }
        const removed = events.length - kept.length;
        const text = kept.length > 0 ? `${kept.map((entry) => JSON.stringify(entry)).join("\n")}\n` : "";
        if (!writeTraceFile(path, text)) {
          return { ok: false, removed: 0, remaining: events.length };
        }
        return { ok: true, removed, remaining: kept.length };
      }) ?? { ok: false, removed: 0, remaining: 0 }
    );
  } catch {
    return { ok: false, removed: 0, remaining: 0 };
  }
}

function formatCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}:${value}`)
    .join(",");
}

export interface FormatDecisionTracesOptions {
  repoScoped?: boolean;
}

export function formatDecisionTraces(
  events: DecisionTraceEvent[],
  options: FormatDecisionTracesOptions = {},
): string[] {
  if (events.length === 0) {
    return [
      options.repoScoped
        ? "No decision traces recorded for this repository in the retention window."
        : "No decision traces recorded in the retention window.",
    ];
  }
  const lines = [
    `Decision traces (${events.length} event${events.length === 1 ? "" : "s"}; local only; retention ${Math.round(DECISION_TRACE_RETENTION_SECONDS / 86400)}d; client delivery is not observed)`,
  ];
  for (const event of events) {
    const parts = [
      new Date(event.at * 1000).toISOString(),
      event.kind,
      `id=${event.id}`,
      `corr=${event.correlationId}`,
      `repo=${event.repo}`,
      `stage=${event.stage}`,
      `outcome=${event.outcome}`,
    ];
    if (event.reason) parts.push(`reason=${event.reason}`);
    if (event.client) parts.push(`client=${event.client}`);
    if (event.event) parts.push(`event=${event.event}`);
    if (event.latencyMs !== undefined) parts.push(`latency=${event.latencyMs}ms`);
    if (event.counts) parts.push(`counts=${formatCounts(event.counts)}`);
    if (event.selectedIds?.length) parts.push(`selected=${event.selectedIds.join(",")}`);
    if (event.emittedIds?.length) parts.push(`emitted=${event.emittedIds.join(",")}`);
    if (event.rejectedIds?.length) parts.push(`rejected=${event.rejectedIds.join(",")}`);
    if (event.rejectionReasons) parts.push(`rejections=${formatCounts(event.rejectionReasons)}`);
    if (event.delivery) {
      parts.push(`delivery=${event.delivery.status}(client_delivery_observed=false)`);
    }
    lines.push(parts.join(" "));
  }
  return lines;
}

export interface DecisionTraceRecorder {
  readonly correlationId: string;
  readonly repoId: string;
  setCorrelationId(correlationId: string): void;
  record(input: DecisionTraceEventInput): boolean;
}

export interface CreateDecisionTraceRecorderOptions {
  cwd: string;
  dir?: string;
  now?: number | (() => number);
  correlationId?: string;
}

export function createDecisionTraceRecorder(
  options: CreateDecisionTraceRecorderOptions,
): DecisionTraceRecorder | undefined {
  try {
    if (!decisionTracesEnabled(options.cwd)) return undefined;
    const repoId = traceRepoId(options.cwd);
    let correlationId =
      options.correlationId && TRACE_ID_RE.test(options.correlationId)
        ? options.correlationId
        : traceId();
    const dir = options.dir ?? defaultTraceDir();
    const fixedNow = typeof options.now === "function" ? undefined : options.now;
    const nowFn =
      typeof options.now === "function"
        ? options.now
        : () => fixedNow ?? Math.floor(Date.now() / 1000);
    return {
      get correlationId() {
        return correlationId;
      },
      repoId,
      setCorrelationId(next: string) {
        if (TRACE_ID_RE.test(next)) correlationId = next;
      },
      record(input: DecisionTraceEventInput): boolean {
        try {
          return recordDecisionTrace(input, {
            dir,
            repoId,
            correlationId,
            now: nowFn(),
          });
        } catch {
          return false;
        }
      },
    };
  } catch {
    return undefined;
  }
}
