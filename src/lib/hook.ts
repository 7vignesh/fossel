import type Database from "better-sqlite3";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { codexContextOutput, codexHookEvent, isCodexHookArg, validCodexHookPayload } from "./codex-hook.js";
import { getDb } from "../db/client.js";
import { recordAccess } from "./access.js";
import { fetchRepoContext, formatBoundedContext, type BoundedContext, type ContextRow } from "./context.js";
import {
  createContextTraceStats,
  createDecisionTraceRecorder,
  createRecallGateTrace,
  type ContextTraceStats,
  type DecisionTraceEventInput,
  type DecisionTraceRecorder,
  type RecallGateTrace,
} from "./decision-traces.js";
import { findStaleFileRefs, findUnverifiedFileRefs } from "./file-refs.js";
import { gitChangeSince, gitSnapshot, isGitSnapshot } from "./git.js";
import {
  formatHandoffForStartup,
  getHandoff,
  handoffScope,
  startupHandoffAgeLimit,
  startupHandoffEnabled,
} from "./handoff.js";
import {
  commitStopHandoffCapture,
  handoffCaptureEnabled,
  prepareStopHandoffCapture,
  stopHandoffGuidance,
  stopKiroHandoffGuidance,
  type StopHandoffCaptureRequest,
} from "./handoff-capture.js";
import {
  advanceTaskOnPrompt,
  clearPendingPrompt,
  createHookState,
  defaultHookStateDir,
  freshPendingPrompt,
  loadHookState,
  markCapturedTask,
  MAX_CAPTURE_STOP_REMINDERS,
  readCapturedTaskSeq,
  readLastReminderTaskSeq,
  readReminderCount,
  readTaskSeq,
  readTaskStartedAt,
  recordSubstantiveTask,
  saveHookState,
  taskOriginOf,
  taskOriginMatches,
  updateHookState,
  type HookSessionState,
  type TaskOrigin,
} from "./hook-state.js";
import {
  commitStopProposalCapture,
  prepareStopProposalCapture,
  proposalCaptureEnabled,
  stopKiroProposalGuidance,
  stopProposalGuidance,
  type StopProposalCaptureRequest,
} from "./proposal-capture.js";
import { resolveRepo } from "./repo.js";
import { fetchSourceAgents } from "./source-agent.js";
import {
  createDeploymentAnchor,
  findAnchoredRollbackRows,
  selectFirstPromptRows,
  selectTopicRecallRows,
  TOPIC_RECALL_CANDIDATES,
  TOPIC_RECALL_TEXT_LIMIT,
  topicRecallEnabled,
} from "./topic-recall.js";
import { MEMORY_CONTEXT_CLOSE } from "./untrusted.js";
import { takeUpdateNotice, type UpdateNoticeOptions } from "./update-notice.js";
import { getWorkspaceRoot } from "./workspace.js";
import {
  policyAllowsBookkeeping,
  policyAllowsHandoffWrites,
  policyAllowsProposals,
  resolveWritePolicy,
  writePolicyState,
} from "./write-policy.js";

export type HookClient = "claude" | "kiro" | "cursor" | "codex" | "pi" | "unknown";
export type HookEventKind =
  | "session_start"
  | "prompt_submit"
  | "prompt_capture"
  | "post_tool_use"
  | "assistant_response"
  | "stop"
  | "other";

export interface HookInvocation {
  client: HookClient;
  eventName: string;
}

export interface RunHookOptions {
  /** CLI event argument, optionally prefixed with claude:/kiro:/cursor:/codex:/pi:. */
  eventArg: string;
  payload: Record<string, unknown>;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  db?: Database.Database;
  stateDir?: string;
  /** Decision-trace storage directory, injectable for tests. */
  traceDir?: string;
  /** Unix seconds, injectable for deterministic tests. */
  now?: number;
  /** Upgrade-notice state, injectable for tests. */
  updateNotice?: UpdateNoticeOptions;
}

const CURSOR_EVENT_NAMES = new Set([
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
]);

const HOOK_TEXT_LIMIT = 9000;

const SUPPORTED_HOOK_EVENTS = new Set([
  "sessionstart",
  "agentspawn",
  "prompt",
  "promptsubmit",
  "userpromptsubmit",
  "beforesubmitprompt",
  "posttooluse",
  "posttoolusefailure",
  "afteragentresponse",
  "stop",
  "agentstop",
  "beforeagentstart",
  "agentbeforesettle",
]);

function capHookText(text: string): string {
  if (text.length <= HOOK_TEXT_LIMIT) {
    return text;
  }
  // Keep the untrusted-data block closed when the cut lands inside it.
  const tail = text.includes(MEMORY_CONTEXT_CLOSE)
    ? `\n\n[Fossel context truncated]\n${MEMORY_CONTEXT_CLOSE}`
    : "\n\n[Fossel context truncated]";
  return `${text.slice(0, HOOK_TEXT_LIMIT - tail.length)}${tail}`;
}

const ACKNOWLEDGEMENTS = new Set([
  "yes",
  "no",
  "y",
  "n",
  "ok",
  "okay",
  "k",
  "thanks",
  "thank you",
  "thx",
  "continue",
  "go on",
  "go ahead",
  "proceed",
  "sure",
  "got it",
  "sounds good",
  "do it",
  "lgtm",
  "ship it",
  "next",
  "yep",
  "yeah",
  "nope",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(
  payload: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

/**
 * Parse stdin without ever throwing. Null means the input is not a hook payload
 * (invalid JSON, whitespace, or a non-object value). Zero bytes means the client
 * sent no payload at all, which keeps the empty-object fallback.
 */
export function parseHookPayload(raw: string): Record<string, unknown> | null {
  if (raw.length === 0) {
    return {};
  }
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

function payloadEventName(payload: Record<string, unknown>): string {
  return (
    stringField(payload, "hook_event_name") ??
    stringField(payload, "hookEventName") ??
    stringField(payload, "event") ??
    ""
  );
}

function splitEventArg(eventArg: string): {
  clientHint?: HookClient;
  eventName: string;
} {
  const colon = eventArg.indexOf(":");
  if (colon > 0) {
    const prefix = eventArg.slice(0, colon).toLowerCase();
    if (prefix === "claude" || prefix === "kiro" || prefix === "cursor" || prefix === "codex" || prefix === "pi") {
      return { clientHint: prefix, eventName: eventArg.slice(colon + 1) };
    }
  }
  return { eventName: eventArg };
}

function detectClient(
  eventName: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): HookClient {
  if (
    eventName === "session_start" ||
    eventName === "before_agent_start" ||
    eventName === "agent_before_settle"
  ) {
    return "pi";
  }
  if (CURSOR_EVENT_NAMES.has(eventName)) {
    return "cursor";
  }
  if (
    env.CURSOR_PROJECT_DIR !== undefined ||
    payload.composer_mode !== undefined ||
    payload.is_background_agent !== undefined ||
    payload.conversation_id !== undefined ||
    payload.tool_use_id !== undefined ||
    payload.tool_output !== undefined
  ) {
    return "cursor";
  }
  if (
    typeof payload.transcript_path === "string" ||
    typeof payload.permission_mode === "string" ||
    env.CLAUDE_PROJECT_DIR !== undefined
  ) {
    return "claude";
  }
  if (
    eventName === "agentSpawn" ||
    eventName === "userPromptSubmit" ||
    eventName === "agentStop"
  ) {
    return "kiro";
  }
  if (
    eventName === "SessionStart" ||
    eventName === "UserPromptSubmit" ||
    eventName === "Stop"
  ) {
    // Claude documents transcript_path on every hook. Kiro's PascalCase
    // payloads do not carry it, so this is a safe discriminator in practice.
    return payload.session_id !== undefined ? "kiro" : "claude";
  }
  return "unknown";
}

/** True when the CLI event argument names a supported hook event. */
export function isSupportedHookEvent(eventArg: string): boolean {
  if (isCodexHookArg(eventArg)) return codexHookEvent(eventArg) !== null;
  const { clientHint, eventName } = splitEventArg(eventArg);
  const normalized = eventName.replace(/[\s_-]/g, "").toLowerCase();
  if (clientHint === "pi") {
    return normalized === "sessionstart" || normalized === "beforeagentstart" || normalized === "agentbeforesettle";
  }
  return SUPPORTED_HOOK_EVENTS.has(normalized);
}

export function resolveHookInvocation(
  eventArg: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): HookInvocation {
  const { clientHint, eventName: argEventName } = splitEventArg(eventArg);
  const eventName = clientHint === "codex" ? argEventName : payloadEventName(payload) || argEventName;
  return {
    client: clientHint ?? detectClient(eventName, payload, env),
    eventName,
  };
}

export function resolveHookEventKind(
  client: HookClient,
  eventName: string,
): HookEventKind {
  const normalized = eventName.replace(/[\s_-]/g, "").toLowerCase();
  if (normalized === "sessionstart" || normalized === "agentspawn") {
    return "session_start";
  }
  if (normalized === "beforesubmitprompt") {
    return client === "cursor" ? "prompt_capture" : "prompt_submit";
  }
  if (
    normalized === "userpromptsubmit" ||
    normalized === "promptsubmit" ||
    normalized === "prompt" ||
    normalized === "beforeagentstart"
  ) {
    return "prompt_submit";
  }
  if (normalized === "posttooluse" || normalized === "posttoolusefailure") {
    return "post_tool_use";
  }
  if (normalized === "afteragentresponse") {
    return "assistant_response";
  }
  if (normalized === "stop" || normalized === "agentstop" || normalized === "agentbeforesettle") {
    return "stop";
  }
  return "other";
}

function payloadCwd(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const direct =
    stringField(payload, "cwd") ??
    stringField(payload, "workspace") ??
    stringField(payload, "workspace_root") ??
    stringField(payload, "workspaceRoot");
  if (direct) return direct;
  const projectDir = env.CURSOR_PROJECT_DIR?.trim() || env.CLAUDE_PROJECT_DIR?.trim();
  if (projectDir) return projectDir;
  const roots = payload.workspace_roots;
  if (Array.isArray(roots)) {
    return roots.find(
      (root): root is string => typeof root === "string" && root.trim().length > 0,
    );
  }
  return undefined;
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/**
 * Resolve Cursor's workspace identity from its three sources: the payload
 * `cwd`, `workspace_roots`, and `CURSOR_PROJECT_DIR`. A unique declared root
 * normalizes subdirectory working directories to that checkout. Multi-root
 * workspaces require an unambiguous cwd/env anchor inside exactly one root;
 * missing, inconsistent, malformed or ambiguous identities fail closed.
 */
function resolveCursorWorkspace(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const rootsDeclared = payload.workspace_roots !== undefined;
  let roots: string[] = [];
  if (rootsDeclared) {
    const rawRoots = payload.workspace_roots;
    if (
      !Array.isArray(rawRoots) ||
      rawRoots.length === 0 ||
      !rawRoots.every((root) => typeof root === "string" && root.trim().length > 0)
    ) {
      return undefined;
    }
    roots = [...new Set(rawRoots.map((root) => resolve((root as string).trim())))];
  }

  const direct = new Set<string>();
  for (const key of ["cwd", "workspace", "workspace_root", "workspaceRoot"]) {
    const value = payload[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.trim().length === 0) return undefined;
    direct.add(resolve(value.trim()));
  }
  if (direct.size > 1) return undefined;
  const envProjectDir = env.CURSOR_PROJECT_DIR?.trim();
  const envDir = envProjectDir ? resolve(envProjectDir) : undefined;
  const anchors = [...new Set([...direct, ...(envDir ? [envDir] : [])])];

  if (rootsDeclared) {
    if (anchors.length === 0) return roots.length === 1 ? roots[0] : undefined;
    const matched = new Set<string>();
    for (const anchor of anchors) {
      const containing = roots.filter((root) => isWithinDirectory(root, anchor));
      if (containing.length !== 1) return undefined;
      matched.add(containing[0]);
    }
    return matched.size === 1 ? [...matched][0] : undefined;
  }

  if (anchors.length === 0) return undefined;
  if (anchors.length === 1) return anchors[0];
  if (anchors.length === 2 && envDir && direct.size === 1) {
    const cwd = [...direct][0];
    if (isWithinDirectory(envDir, cwd)) return envDir;
  }
  return undefined;
}

function payloadSessionId(payload: Record<string, unknown>): string | undefined {
  return (
    stringField(payload, "session_id") ??
    stringField(payload, "sessionId") ??
    stringField(payload, "conversation_id") ??
    stringField(payload, "conversationId")
  );
}

function payloadPrompt(
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): string {
  const direct =
    stringField(payload, "prompt") ??
    stringField(payload, "user_prompt") ??
    stringField(payload, "userPrompt") ??
    stringField(payload, "text") ??
    stringField(payload, "query");
  if (direct) {
    return direct;
  }
  if (typeof payload.input === "string") {
    return payload.input;
  }
  const input = asRecord(payload.input);
  const nested =
    (input && (stringField(input, "prompt") ?? stringField(input, "text"))) ||
    undefined;
  if (nested) {
    return nested;
  }
  // Kiro's IDE hook docs expose the prompt through USER_PROMPT; the CLI stdin
  // field is not consistently documented, so accept either.
  return env.USER_PROMPT ?? "";
}

/** True when a Stop payload says a previous Stop hook already continued. */
export function isStopHookActive(payload: Record<string, unknown>): boolean {
  return (
    payload.stop_hook_active === true || payload.stopHookActive === true
  );
}

/**
 * Conservative gate: acknowledgements, slash commands, and punctuation-only
 * prompts do not trigger recall. The first real task prompt does.
 */
export function isSubstantivePrompt(prompt: string): boolean {
  const text = prompt.trim();
  if (text.length < 3 || !/[\p{L}\p{N}]/u.test(text)) {
    return false;
  }
  if (/^\/[^\s/]+(?:\s|$)/.test(text)) {
    return false;
  }
  const normalized = text.toLowerCase().replace(/[\s!.]+$/g, "");
  return !ACKNOWLEDGEMENTS.has(normalized);
}

function uniqueIds(ids: number[]): number[] {
  return [...new Set(ids)];
}

function formatRows(
  db: Database.Database,
  repo: string,
  cwd: string,
  rows: ContextRow[],
  query?: string,
  limit?: number,
): BoundedContext {
  const ids = rows.map((row) => row.row_id);
  const staleRefs = findStaleFileRefs(db, ids, cwd);
  const unverifiedRefs = findUnverifiedFileRefs(db, ids);
  const displayQuery =
    query && query.length > 200 ? `${query.slice(0, 197)}...` : query;
  const options = {
    repo,
    query: displayQuery,
    format: "markdown" as const,
    staleRefs,
    unverifiedRefs,
    sourceAgents: fetchSourceAgents(db, ids),
  };
  // Every hook path is bounded structurally, so only memories that are
  // actually delivered are reported (and access-counted by the caller). Hook
  // budgets already cut an oversized note at the budget, surrogate-safe and
  // marked "[Fossel context truncated]", so notes are not capped again here.
  return formatBoundedContext(rows, options, limit ?? HOOK_TEXT_LIMIT);
}

function contextOutput(client: HookClient, text: string, eventName: string): string {
  // Cursor's hook schema uses snake_case and requires JSON for context
  // injection. Claude Code and Kiro both accept plain stdout for
  // SessionStart/UserPromptSubmit, which keeps their output free of wrappers.
  const capped = capHookText(text);
  if (client === "codex") return codexContextOutput(eventName, capped);
  return client === "cursor"
    ? JSON.stringify({ additional_context: capped })
    : capped;
}

function emittedStableIds(rows: ContextRow[], deliveredIds: readonly number[]): string[] {
  const byRowId = new Map(rows.map((row) => [row.row_id, row.id]));
  const ids: string[] = [];
  for (const rowId of deliveredIds) {
    const id = byRowId.get(rowId);
    if (id) ids.push(id);
  }
  return ids;
}

function traceCounts(
  ctx?: ContextTraceStats,
  gate?: RecallGateTrace,
  extra: Record<string, number> = {},
): Record<string, number> {
  const counts: Record<string, number> = {};
  if (ctx) {
    Object.assign(counts, ctx.sourceCounts);
    counts.candidates = ctx.candidateCount;
    counts.retrieval_latency_ms = ctx.latencyMs;
    counts.query = ctx.query ? 1 : 0;
    counts.search_only = ctx.searchOnly ? 1 : 0;
    counts.tag_filter = ctx.tagFilter ? 1 : 0;
  }
  if (gate) {
    counts.eligible = gate.eligibleCount;
    counts.prompt_terms = gate.promptTermCount;
    if (gate.requiredTerms !== undefined) counts.required_terms = gate.requiredTerms;
  }
  for (const [key, value] of Object.entries(extra)) counts[key] = value;
  return counts;
}

function recallTraceEvent(
  stage: string,
  outcome: string,
  options: {
    client: string;
    eventName: string;
    latencyMs: number;
    reason?: string;
    ctx?: ContextTraceStats;
    gate?: RecallGateTrace;
    extraCounts?: Record<string, number>;
    selectedIds?: string[];
    emittedIds?: string[];
    deliveryStatus: "not_emitted" | "emitted_unverified" | "not_applicable";
  },
): DecisionTraceEventInput {
  const event: DecisionTraceEventInput = {
    kind: "recall",
    stage,
    outcome,
    client: options.client,
    event: options.eventName,
    latencyMs: options.latencyMs,
    counts: traceCounts(options.ctx, options.gate, options.extraCounts),
    delivery: { status: options.deliveryStatus, clientDeliveryObserved: false },
  };
  if (options.reason) event.reason = options.reason;
  const selectedIds = options.selectedIds ?? options.gate?.selectedIds;
  if (selectedIds && selectedIds.length > 0) event.selectedIds = selectedIds;
  if (options.emittedIds && options.emittedIds.length > 0) event.emittedIds = options.emittedIds;
  const rejectedIds = [
    ...new Set([
      ...(options.gate?.rejectedIds ?? []),
      ...(options.ctx?.rejectedIds ?? []),
    ]),
  ];
  if (rejectedIds.length > 0) event.rejectedIds = rejectedIds;
  const rejectionReasons: Record<string, number> = {};
  for (const source of [options.ctx?.rejectionReasons, options.gate?.rejectionReasons]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      rejectionReasons[key] = (rejectionReasons[key] ?? 0) + value;
    }
  }
  if (Object.keys(rejectionReasons).length > 0) {
    event.rejectionReasons = rejectionReasons;
  }
  return event;
}

function hasMemoryActivitySince(
  db: Database.Database,
  repo: string,
  since: number,
): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM memories
       WHERE repo = ? AND (created_at >= ? OR updated_at >= ? OR valid_to >= ?)`,
    )
    .get(repo, since, since, since) as { n: number };
  return row.n > 0;
}

/**
 * Atomically claim a Stop reminder. Legacy sessions remain one-shot per
 * session; capture-enabled Claude/Codex sessions allow one reminder per
 * substantive task, capped per session, and never duplicate under concurrent
 * or replayed Stops.
 */
export function claimStopReminder(
  sessionId: string,
  cwd: string,
  stateDir: string | undefined,
  origin: TaskOrigin,
  captureMode: boolean,
  cursorFollowup = false,
  cursorFollowupLoopCount?: number,
): boolean {
  const claimed = updateHookState(sessionId, cwd, stateDir, (current) => {
    if (!taskOriginMatches(current, origin)) return { state: null, result: false };
    if (captureMode) {
      if (readCapturedTaskSeq(current) === origin.taskSeq) return { state: null, result: false };
      if (readLastReminderTaskSeq(current) === origin.taskSeq) return { state: null, result: false };
      const count = readReminderCount(current);
      if (count >= MAX_CAPTURE_STOP_REMINDERS) return { state: null, result: false };
      const followup =
        cursorFollowup && cursorFollowupLoopCount !== undefined
          ? { cursorFollowupPending: true, cursorFollowupLoopCount }
          : cursorFollowup
            ? { cursorFollowupPending: true }
            : {};
      return {
        state: {
          ...current,
          stopNudgeFired: true,
          reminderCount: count + 1,
          lastReminderTaskSeq: origin.taskSeq,
          ...followup,
        },
        result: true,
      };
    }
    if (current.stopNudgeFired) return { state: null, result: false };
    return { state: { ...current, stopNudgeFired: true }, result: true };
  });
  return claimed === true;
}

/**
 * Claude Code, Codex, Pi and Kiro startup delivery for repositories opted into
 * startupHandoff. Returns the bounded, untrusted-framed handoff, or null when
 * disabled, missing, unresolvable or on error, so startup output stays exactly
 * as before.
 */
function startupHandoffContext(
  db: Database.Database,
  cwd: string,
  env: NodeJS.ProcessEnv,
  now: number,
): { text: string | null; warning: string | null } {
  try {
    if (!startupHandoffEnabled(cwd)) return { text: null, warning: null };
    const limit = startupHandoffAgeLimit(cwd);
    if (limit.status === "invalid") {
      return { text: null, warning: `Fossel configuration warning: ${limit.warning}` };
    }
    const located = handoffScope(cwd, env);
    if (!located.ok) return { text: null, warning: null };
    const handoff = getHandoff(db, located.scope.key);
    if (!handoff) return { text: null, warning: null };
    // Inclusive cutoff: a handoff exactly at the limit is still eligible.
    if (limit.status === "valid" && now - handoff.updatedAt > limit.seconds) {
      return { text: null, warning: null };
    }
    return { text: formatHandoffForStartup(handoff, now), warning: null };
  } catch {
    return { text: null, warning: null };
  }
}

/**
 * Validate Cursor's documented Stop fields. `loop_count` is conversation-scoped
 * (the number of automatic Stop-hook follow-ups already triggered in the
 * conversation), so a non-zero value does not mean the current task was
 * already reminded. Malformed or incomplete Stops stay silent.
 */
function parseCursorStopPayload(
  payload: Record<string, unknown>,
): { status: string; loopCount: number } | null {
  const status = payload.status;
  if (typeof status !== "string" || status.length === 0) return null;
  const loopCount = payload.loop_count;
  if (
    typeof loopCount !== "number" ||
    !Number.isSafeInteger(loopCount) ||
    loopCount < 0
  ) {
    return null;
  }
  return { status, loopCount };
}

/** Clear the automatic-follow-up marker after a valid Stop settles that turn. */
function clearCursorFollowupPending(
  sessionId: string,
  cwd: string,
  stateDir: string | undefined,
  origin: TaskOrigin | null,
  loopCount: number,
): void {
  if (!origin) return;
  try {
    updateHookState(sessionId, cwd, stateDir, (current) => {
      if (
        current.cursorFollowupPending !== true ||
        !taskOriginMatches(current, origin)
      ) {
        return { state: null, result: false };
      }
      const pendingLoop = current.cursorFollowupLoopCount;
      if (
        typeof pendingLoop === "number" &&
        Number.isSafeInteger(pendingLoop) &&
        pendingLoop >= 0 &&
        loopCount <= pendingLoop
      ) {
        // A replayed/same-loop Stop cannot settle the automatic follow-up.
        return { state: null, result: false };
      }
      const next: HookSessionState = { ...current };
      delete next.cursorFollowupPending;
      delete next.cursorFollowupLoopCount;
      return { state: next, result: true };
    });
  } catch {
    // Fail open; the marker is cleared on a later valid Stop or session reset.
  }
}

/**
 * Normalize Cursor's afterAgentResponse payload for the shared capture
 * pipeline. The event carries workspace_roots, conversation_id and text; no
 * transcript is read. A payload whose resolved checkout is outside its declared
 * workspace roots is rejected for repository isolation.
 */
function normalizeCursorCapturePayload(
  payload: Record<string, unknown>,
  cwd: string,
): Record<string, unknown> | null {
  const sessionId = payloadSessionId(payload);
  const text = stringField(payload, "text");
  if (!sessionId || !text) return null;
  const roots = payload.workspace_roots;
  if (roots !== undefined) {
    if (
      !Array.isArray(roots) ||
      roots.length === 0 ||
      !roots.every((root) => typeof root === "string" && root.trim().length > 0)
    ) {
      return null;
    }
    const normalizedCwd = resolve(cwd);
    const matches = roots.some((root) => resolve(root as string) === normalizedCwd);
    if (!matches) return null;
  }
  return { session_id: sessionId, cwd, last_assistant_message: text };
}

/**
 * Later-prompt topic recall for opted-in Claude Code, Codex, Pi, Kiro and
 * Cursor sessions. Runs only after the first-prompt recall, delivers a small
 * bounded set of fresh, clearly related memories, and saves state before
 * recording access. The strict deployment rollback anchor stays Codex-only:
 * Claude's documented UserPromptSubmit also fires on automatic turns and
 * carries no equivalent human-turn marker, and Cursor delivers the queued
 * prompt on the next postToolUse/postToolUseFailure rather than on submit.
 */
function topicRecallForPrompt(
  client: "claude" | "codex" | "pi" | "kiro" | "cursor",
  db: Database.Database,
  state: HookSessionState,
  cwd: string,
  prompt: string,
  eventName: string,
  stateDir: string | undefined,
  now: number,
  bookkeeping: boolean,
  trace?: DecisionTraceRecorder,
): string | null {
  const started = Date.now();
  const stage = client === "cursor" ? "cursor_prompt_recall" : "later_prompt_recall";
  if (!isSubstantivePrompt(prompt)) {
    trace?.record(recallTraceEvent(stage, "skipped", {
      client,
      eventName,
      latencyMs: Date.now() - started,
      reason: "non_substantive_prompt",
      deliveryStatus: "not_applicable",
    }));
    return null;
  }
  const anchorClient = client === "codex";
  const previousAnchor = state.deploymentAnchor;
  if (anchorClient) {
    delete state.deploymentAnchor;
    if (previousAnchor !== undefined && !saveHookState(state, stateDir)) return null;
  }
  if (!topicRecallEnabled(cwd)) {
    trace?.record(recallTraceEvent(stage, "skipped", {
      client,
      eventName,
      latencyMs: Date.now() - started,
      reason: "topic_recall_disabled",
      deliveryStatus: "not_applicable",
    }));
    return null;
  }
  const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
  const ctxTrace = trace ? createContextTraceStats() : undefined;
  const rows = fetchRepoContext(db, repo, TOPIC_RECALL_CANDIDATES, prompt, {
    cwd,
    searchOnly: true,
    recordAccess: false,
    backfillEmbeddings: bookkeeping,
    trace: ctxTrace,
  });
  const gateTrace = trace ? createRecallGateTrace() : undefined;
  let selected = selectTopicRecallRows(prompt, rows, state.shownMemoryIds, gateTrace);
  let fallback = false;
  if (anchorClient && selected.length === 0) {
    fallback = true;
    selected = findAnchoredRollbackRows(db, repo, prompt, previousAnchor, state.shownMemoryIds, now);
  }
  const delivered = formatRows(db, repo, cwd, selected, undefined, TOPIC_RECALL_TEXT_LIMIT);
  if (anchorClient && !fallback) {
    const anchor = createDeploymentAnchor(repo, selected, delivered.deliveredIds, delivered.truncated, now);
    if (anchor) state.deploymentAnchor = anchor;
  }
  const selectedIds = selected.map((row) => row.id);
  const emitted = emittedStableIds(selected, delivered.deliveredIds);
  const sent = Boolean(delivered.text) && delivered.deliveredIds.length > 0;
  const notEmittedReason = selected.length === 0
    ? fallback
      ? "rollback_anchor_unavailable"
      : gateTrace?.reason || "no_candidates"
    : "bounded_empty";
  const recordRecall = (outcome: string, reason: string | undefined, deliveryIds: string[]) => {
    trace?.record(recallTraceEvent(stage, outcome, {
      client,
      eventName,
      latencyMs: Date.now() - started,
      reason,
      ctx: ctxTrace,
      gate: gateTrace,
      selectedIds,
      emittedIds: deliveryIds,
      deliveryStatus: outcome === "emitted" ? "emitted_unverified" : "not_emitted",
      extraCounts: {
        selected: selected.length,
        emitted: deliveryIds.length,
        truncated: delivered.truncated ? 1 : 0,
        fallback: fallback ? 1 : 0,
      },
    }));
  };
  if (!sent) {
    recordRecall("not_emitted", notEmittedReason, []);
    return null;
  }
  state.shownMemoryIds = uniqueIds([...state.shownMemoryIds, ...delivered.deliveredIds]);
  if (!saveHookState(state, stateDir)) {
    recordRecall("not_emitted", "state_save_failed", []);
    return null;
  }
  if (bookkeeping) recordAccess(db, delivered.deliveredIds);
  recordRecall("emitted", fallback ? "rollback_anchor" : undefined, emitted);
  return contextOutput(client, delivered.text, eventName);
}

/**
 * Atomically consume Cursor's queued prompt under the session-state lock so
 * concurrent postToolUse/postToolUseFailure events cannot both inject the same
 * prompt. Expired or malformed pending data is cleared without using up the
 * session's first-prompt recall. The prompt itself is returned only in memory;
 * the written state never contains it.
 */
function claimCursorPendingPrompt(
  sessionId: string,
  cwd: string,
  stateDir: string | undefined,
  now: number,
): {
  kind: "first" | "later";
  prompt: string;
  state: HookSessionState;
  traceCorrelationId?: string;
} | null {
  let claimed: {
    kind: "first" | "later";
    prompt: string;
    state: HookSessionState;
    traceCorrelationId?: string;
  } | null = null;
  const written = updateHookState(sessionId, cwd, stateDir, (current) => {
    const prompt = freshPendingPrompt(current, now);
    if (!prompt || !isSubstantivePrompt(prompt)) {
      if (!clearPendingPrompt(current)) return { state: null, result: false };
      const cleared: HookSessionState = { ...current };
      return { state: cleared, result: true };
    }
    const traceCorrelationId =
      typeof current.pendingTraceCorrelationId === "string" &&
      /^[0-9a-f]{12}$/.test(current.pendingTraceCorrelationId)
        ? current.pendingTraceCorrelationId
        : undefined;
    const next: HookSessionState = { ...current, promptRecallDone: true };
    clearPendingPrompt(next);
    claimed = {
      kind: current.promptRecallDone ? "later" : "first",
      prompt,
      state: next,
      ...(traceCorrelationId ? { traceCorrelationId } : {}),
    };
    return { state: next, result: true };
  });
  return written === true ? claimed : null;
}

/**
 * Return exact protocol stdout, or no action (null for existing clients, {} for Codex).
 */
export function runHook(options: RunHookOptions): string | null {
  const codex = isCodexHookArg(options.eventArg);
  if (codex && !validCodexHookPayload(options.eventArg, options.payload)) return "{}";
  const isolated = codex
    ? { ...options, stateDir: join(options.stateDir ?? defaultHookStateDir(), "codex") }
    : options;
  return runHookEvent(isolated) ?? (codex ? "{}" : null);
}

/**
 * True when an active Stop payload has an opt-in, well-scoped proposal
 * candidate. Lets the CLI open the database only for capture; active Stops
 * without capture still return before database or Git access.
 */
export function hasCapturableStopProposal(
  eventArg: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const codex = isCodexHookArg(eventArg);
    if (codex && !validCodexHookPayload(eventArg, payload)) return false;
    const { client, eventName } = resolveHookInvocation(eventArg, payload, env);
    if (resolveHookEventKind(client, eventName) !== "stop") return false;
    if (client === "cursor") return false;
    const cwd = payloadCwd(payload, env);
    if (!cwd) return false;
    const stateDir = codex
      ? join(defaultHookStateDir(), "codex")
      : defaultHookStateDir();
    return prepareStopProposalCapture({ client, payload, cwd, stateDir }) !== null;
  } catch {
    return false;
  }
}

/**
 * True for a Cursor afterAgentResponse hook event. The CLI uses this to avoid
 * opening storage on assistant messages when no opt-in capture candidate exists.
 */
export function isCursorAssistantResponseHook(
  eventArg: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const { client, eventName } = resolveHookInvocation(eventArg, payload, env);
    return client === "cursor" && resolveHookEventKind(client, eventName) === "assistant_response";
  } catch {
    return false;
  }
}

/** True for a Cursor Stop hook event. */
export function isCursorStopHook(
  eventArg: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const { client, eventName } = resolveHookInvocation(eventArg, payload, env);
    return client === "cursor" && resolveHookEventKind(client, eventName) === "stop";
  } catch {
    return false;
  }
}

/**
 * True when a Cursor Stop needs storage for a capture-enabled reminder.
 * Default-off, malformed, incomplete or active Stops return false so the CLI
 * can settle follow-up markers without initializing the database.
 */
export function hasCursorStopCapture(
  eventArg: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (isCodexHookArg(eventArg)) return false;
    const { client, eventName } = resolveHookInvocation(eventArg, payload, env);
    if (client !== "cursor" || resolveHookEventKind(client, eventName) !== "stop") return false;
    const parsed = parseCursorStopPayload(payload);
    if (!parsed || parsed.status !== "completed" || isStopHookActive(payload)) return false;
    const cwd = resolveCursorWorkspace(payload, env);
    if (!cwd) return false;
    const policy = resolveWritePolicy(cwd);
    return (
      (policyAllowsProposals(policy) && proposalCaptureEnabled(cwd)) ||
      (policyAllowsHandoffWrites(policy) && handoffCaptureEnabled(cwd))
    );
  } catch {
    return false;
  }
}

/**
 * True when a Cursor afterAgentResponse payload has an opt-in, well-scoped
 * proposal or handoff candidate. Lets the CLI avoid opening the database on
 * every assistant message when capture is off or the response has no fence.
 */
export function hasCapturableAssistantResponse(
  eventArg: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    if (isCodexHookArg(eventArg)) return false;
    const { client, eventName } = resolveHookInvocation(eventArg, payload, env);
    if (client !== "cursor" || resolveHookEventKind(client, eventName) !== "assistant_response") {
      return false;
    }
    const cwd = resolveCursorWorkspace(payload, env);
    if (!cwd) return false;
    const normalized = normalizeCursorCapturePayload(payload, cwd);
    if (!normalized) return false;
    const stateDir = defaultHookStateDir();
    return (
      prepareStopProposalCapture({ client, payload: normalized, cwd, stateDir }) !== null ||
      prepareStopHandoffCapture({ client, payload: normalized, cwd, stateDir }) !== null
    );
  } catch {
    return false;
  }
}

/** Like hasCapturableStopProposal, for an opt-in, well-scoped handoff candidate. */
export function hasCapturableStopHandoff(
  eventArg: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const codex = isCodexHookArg(eventArg);
    if (codex && !validCodexHookPayload(eventArg, payload)) return false;
    const { client, eventName } = resolveHookInvocation(eventArg, payload, env);
    if (resolveHookEventKind(client, eventName) !== "stop") return false;
    if (client === "cursor") return false;
    const cwd = payloadCwd(payload, env);
    if (!cwd) return false;
    const stateDir = codex
      ? join(defaultHookStateDir(), "codex")
      : defaultHookStateDir();
    return prepareStopHandoffCapture({ client, payload, cwd, stateDir }) !== null;
  } catch {
    return false;
  }
}

function runHookEvent(options: RunHookOptions): string | null {
  try {
    const payload = options.payload;
    const codex = isCodexHookArg(options.eventArg);
    const env = options.env ?? process.env;
    const now = options.now ?? Math.floor(Date.now() / 1000);
    const { client, eventName } = resolveHookInvocation(
      options.eventArg,
      payload,
      env,
    );
    const kind = resolveHookEventKind(client, eventName);
    const cursor = client === "cursor";
    let cwd: string;
    if (codex) {
      cwd = payload.cwd as string;
    } else if (options.cwd !== undefined) {
      cwd = options.cwd;
    } else if (cursor) {
      const resolved = resolveCursorWorkspace(payload, env);
      if (!resolved) return null;
      cwd = resolved;
    } else {
      cwd = payloadCwd(payload, env) ?? getWorkspaceRoot();
    }
    const trace = createDecisionTraceRecorder({ cwd, dir: options.traceDir, now });
    const policy = resolveWritePolicy(cwd);
    const policyState = writePolicyState(policy);
    const proposalsAllowed = policyAllowsProposals(policy);
    const handoffAllowed = policyAllowsHandoffWrites(policy);
    const bookkeeping = policyAllowsBookkeeping(policy);
    if (trace && (policyState !== "direct" || kind === "stop")) {
      const outcome =
        policyState === "read-only" ? "read_only" : policyState;
      const reason =
        policyState === "direct"
          ? "direct_writes_allowed"
          : policyState === "reviewed"
            ? "direct_writes_refused"
            : policyState === "read-only"
              ? "all_writes_refused"
              : "invalid_write_policy";
      trace.record({
        kind: "policy",
        stage: "write_policy",
        outcome,
        reason,
        client,
        event: kind,
        counts: {
          proposals_allowed: proposalsAllowed ? 1 : 0,
          handoff_allowed: handoffAllowed ? 1 : 0,
          bookkeeping: bookkeeping ? 1 : 0,
        },
      });
    }
    const stopActive = kind === "stop" && isStopHookActive(payload);
    const sessionId = payloadSessionId(payload) ?? `cwd:${cwd}`;
    const capturing = client === "claude" || client === "codex" || client === "pi";
    const reminderClient = capturing || client === "kiro" || cursor;
    const proposalConfigured = proposalCaptureEnabled(cwd);
    const handoffConfigured = handoffCaptureEnabled(cwd);
    const repositoryProposalCapture = proposalsAllowed && proposalConfigured;
    const repositoryHandoffCapture = handoffAllowed && handoffConfigured;
    const captureRelevant = cursor
      ? kind === "stop" || kind === "prompt_capture"
      : reminderClient && (kind === "stop" || kind === "prompt_submit");
    const captureProposalsOn = captureRelevant && repositoryProposalCapture;
    const captureHandoffsOn = captureRelevant && repositoryHandoffCapture;
    const captureReminders = captureProposalsOn || captureHandoffsOn;
    // Bind capture bookkeeping and reminder evaluation to the task/generation
    // that produced this Stop or Cursor assistant response.
    const originState =
      kind === "stop" || kind === "assistant_response"
        ? loadHookState(sessionId, cwd, options.stateDir)
        : null;
    const origin = originState ? taskOriginOf(originState) : null;

    // Prepare capture before opening storage: no-candidate/off Stops keep
    // their original early-exit behavior, including active Stops.
    let captureRequest: StopProposalCaptureRequest | null = null;
    let handoffRequest: StopHandoffCaptureRequest | null = null;
    let cursorResponsePayload: Record<string, unknown> | null = null;
    let cursorStop: { status: string; loopCount: number } | null = null;
    if (kind === "stop" && !cursor) {
      captureRequest = proposalsAllowed
        ? prepareStopProposalCapture({
            client,
            payload,
            cwd,
            stateDir: options.stateDir,
          })
        : null;
      handoffRequest = handoffAllowed
        ? prepareStopHandoffCapture({ client, payload, cwd, stateDir: options.stateDir })
        : null;
      if (trace) {
        if (proposalConfigured && !proposalsAllowed) {
          trace.record({
            kind: "capture",
            stage: "proposal_capture",
            outcome: "skipped",
            reason: "write_policy_denied",
            client,
            event: kind,
          });
        } else if (proposalConfigured && !captureRequest) {
          trace.record({
            kind: "capture",
            stage: "proposal_capture",
            outcome: "skipped",
            reason: "no_prepared_candidate",
            client,
            event: kind,
          });
        }
        if (handoffConfigured && !handoffAllowed) {
          trace.record({
            kind: "capture",
            stage: "handoff_capture",
            outcome: "skipped",
            reason: "write_policy_denied",
            client,
            event: kind,
          });
        } else if (handoffConfigured && !handoffRequest) {
          trace.record({
            kind: "capture",
            stage: "handoff_capture",
            outcome: "skipped",
            reason: "no_prepared_candidate",
            client,
            event: kind,
          });
        }
      }
    }
    if (kind === "assistant_response") {
      if (!cursor) return null;
      cursorResponsePayload = normalizeCursorCapturePayload(payload, cwd);
      if (!cursorResponsePayload) return null;
      captureRequest = proposalsAllowed
        ? prepareStopProposalCapture({
            client,
            payload: cursorResponsePayload,
            cwd,
            stateDir: options.stateDir,
          })
        : null;
      handoffRequest = handoffAllowed
        ? prepareStopHandoffCapture({
            client,
            payload: cursorResponsePayload,
            cwd,
            stateDir: options.stateDir,
          })
        : null;
      if (!captureRequest && !handoffRequest) return null;
    }
    if (kind === "stop" && cursor) {
      // Default-off Cursor Stops stay silent and run no Git work. Capture-
      // enabled Cursor reminders require well-formed fields and a completed
      // Stop. A valid Stop settles any automatic follow-up we requested.
      const parsed = parseCursorStopPayload(payload);
      if (!parsed) return null;
      cursorStop = parsed;
      if (trace) {
        if (proposalConfigured && !proposalsAllowed) {
          trace.record({
            kind: "capture",
            stage: "proposal_capture",
            outcome: "skipped",
            reason: "write_policy_denied",
            client,
            event: kind,
          });
        }
        if (handoffConfigured && !handoffAllowed) {
          trace.record({
            kind: "capture",
            stage: "handoff_capture",
            outcome: "skipped",
            reason: "write_policy_denied",
            client,
            event: kind,
          });
        }
      }
      if (!captureReminders && originState?.cursorFollowupPending !== true) {
        return null;
      }
      if (originState?.cursorFollowupPending === true) {
        clearCursorFollowupPending(sessionId, cwd, options.stateDir, origin, parsed.loopCount);
      }
      if (!captureReminders || stopActive || parsed.status !== "completed") {
        return null;
      }
    }

    // Claude/Codex set stop_hook_active when a Stop hook already forced another
    // turn. Capture may observe that final message silently, but never emit
    // another continuation or nudge from an active Stop.
    if (stopActive && !captureRequest && !handoffRequest) {
      return null;
    }
    // A stop reminder only makes sense when at least one write path is allowed.
    if (kind === "stop" && !proposalsAllowed && !handoffAllowed) {
      return null;
    }

    const db = options.db ?? getDb();
    if (!db) {
      return null;
    }

    let capturedThisStop = false;
    if (captureRequest) {
      // Re-resolve with storage open so numeric and stable correction target
      // ids share one replay key; a canonical replay already recorded is skipped.
      captureRequest = prepareStopProposalCapture({
        client,
        payload: cursorResponsePayload ?? payload,
        cwd,
        stateDir: options.stateDir,
        db,
      });
      if (captureRequest) {
        const outcome = commitStopProposalCapture(db, captureRequest);
        if (trace) {
          trace.record({
            kind: "capture",
            stage: "proposal_capture",
            outcome: outcome.status,
            reason:
              outcome.status === "stored"
                ? "queued_for_review"
                : outcome.status === "existing"
                  ? "already_queued"
                  : outcome.status === "skipped"
                    ? "duplicate_or_policy"
                    : outcome.status === "rejected"
                      ? "candidate_rejected"
                      : "storage_failure",
            client,
            event: kind,
          });
        }
        if (outcome.status === "stored" || outcome.status === "existing") capturedThisStop = true;
      } else if (trace) {
        trace.record({
          kind: "capture",
          stage: "proposal_capture",
          outcome: "skipped",
          reason: "no_prepared_candidate",
          client,
          event: kind,
        });
      }
    }
    if (handoffRequest) {
      const outcome = commitStopHandoffCapture(db, handoffRequest, env);
      if (trace) {
        trace.record({
          kind: "capture",
          stage: "handoff_capture",
          outcome: outcome.status,
          reason:
            outcome.status === "saved"
              ? "created"
              : outcome.status === "existing"
                ? "handoff_exists"
                : outcome.status === "failed"
                  ? "storage_failure"
                  : "skipped",
          client,
          event: kind,
        });
      }
      if (outcome.status === "saved") capturedThisStop = true;
    }
    if (capturedThisStop && origin) {
      markCapturedTask(sessionId, cwd, options.stateDir, origin);
    }
    if (kind === "assistant_response") {
      return null;
    }
    if (stopActive) {
      return null;
    }

    if (kind === "stop") {
      if (client === "cursor") {
        if (!cursorStop) return null;
        if (capturedThisStop || !origin) return null;
        const state = loadHookState(sessionId, cwd, options.stateDir);
        if (!state || !taskOriginMatches(state, origin)) return null;
        const taskSeq = readTaskSeq(state);
        if (readCapturedTaskSeq(state) === taskSeq) return null;
        if (readLastReminderTaskSeq(state) === taskSeq) return null;
        if (readReminderCount(state) >= MAX_CAPTURE_STOP_REMINDERS) return null;
        if (!isGitSnapshot(state.gitBaseline)) return null;
        const change = gitChangeSince(cwd, state.gitBaseline, state.startedAt);
        if (change === "unknown") return null;
        if (change === "unchanged" && taskSeq === 0) return null;
        const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
        const since = taskSeq > 0 ? (readTaskStartedAt(state) ?? state.startedAt) : state.startedAt;
        if (hasMemoryActivitySince(db, repo, since)) return null;
        if (!claimStopReminder(sessionId, cwd, options.stateDir, origin, true, true, cursorStop.loopCount)) {
          return null;
        }
        const guidance = [
          captureProposalsOn
            ? stopProposalGuidance(policyState === "reviewed" ? "reviewed" : "direct")
            : policyState === "reviewed"
              ? 'Repository write policy is "reviewed": direct MCP writes are refused; queue durable facts with `propose_memory` (when available) for review in `fossel inspect`.'
              : "",
          captureHandoffsOn ? stopHandoffGuidance(db, cwd, env) : "",
        ].filter(Boolean).map((text) => `\n\n${text}`).join("");
        const reason = change === "unchanged"
          ? `Fossel observed a substantive task in ${repo} without observed repository changes or memory activity for that task. Consider whether the work established a reusable convention, discovery, decision or root cause; if it did not, no action is needed.${guidance}`
          : `Fossel detected repository changes in ${repo} since this session started. No memory activity was observed for this repository during that period. Consider whether the work established a reusable convention, decision or root cause; if it did not, no action is needed.${guidance}`;
        // Cursor submits this as an automatic follow-up turn. The pending
        // marker keeps its beforeSubmitPrompt from starting a new task, the
        // per-task claim keeps the resulting Stop silent, and the session cap
        // bounds retries.
        return JSON.stringify({ followup_message: capHookText(reason) });
      }
      if (client !== "claude" && client !== "kiro" && client !== "codex" && client !== "pi") {
        return null;
      }
      if (captureReminders && capturedThisStop) return null;
      if (!origin) return null;
      const state = loadHookState(sessionId, cwd, options.stateDir);
      if (!state || !taskOriginMatches(state, origin)) return null;

      if (!captureReminders) {
        // Default-off repositories keep the original one-shot Git-change
        // reminder; only the claim is now atomic under concurrent Stops.
        if (state.stopNudgeFired || !isGitSnapshot(state.gitBaseline)) {
          return null;
        }
        if (gitChangeSince(cwd, state.gitBaseline, state.startedAt) !== "changed") {
          return null;
        }
        // Repo-wide: a note saved by any agent in this repo counts.
        const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
        if (hasMemoryActivitySince(db, repo, state.startedAt)) {
          return null;
        }
        if (!claimStopReminder(sessionId, cwd, options.stateDir, origin, false)) {
          return null;
        }
        const reviewedNote =
          policyState === "reviewed"
            ? 'Repository write policy is "reviewed": direct MCP writes are refused; queue durable facts with `propose_memory` (when available) for review in `fossel inspect`.'
            : "";
        const guidance = [
          capturing && proposalCaptureEnabled(cwd) && proposalsAllowed
            ? stopProposalGuidance(policyState === "reviewed" ? "reviewed" : "direct")
            : reviewedNote,
          capturing && handoffAllowed ? stopHandoffGuidance(db, cwd, env) : "",
        ].filter(Boolean).map((text) => `\n\n${text}`).join("");
        return JSON.stringify({
          decision: "block",
          reason: `Fossel detected repository changes in ${repo} since this session started. No memory activity was observed for this repository during that period. Consider whether the work established a reusable convention, decision or root cause; if it did not, no action is needed.${guidance}`,
        });
      }

      // Capture-enabled tasks get one bounded reminder per substantive task,
      // capped per session. A task that already captured or saved memory stays
      // silent; a captured Stop suppresses its own reminder.
      const taskSeq = readTaskSeq(state);
      if (readCapturedTaskSeq(state) === taskSeq) return null;
      if (readLastReminderTaskSeq(state) === taskSeq) return null;
      if (readReminderCount(state) >= MAX_CAPTURE_STOP_REMINDERS) return null;
      if (!isGitSnapshot(state.gitBaseline)) return null;
      const change = gitChangeSince(cwd, state.gitBaseline, state.startedAt);
      if (change === "unknown") return null;
      if (change === "unchanged" && taskSeq === 0) return null;
      const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
      const since = taskSeq > 0 ? (readTaskStartedAt(state) ?? state.startedAt) : state.startedAt;
      if (hasMemoryActivitySince(db, repo, since)) return null;
      if (!claimStopReminder(sessionId, cwd, options.stateDir, origin, true)) {
        return null;
      }
      const guidance = [
        captureProposalsOn
          ? capturing
            ? stopProposalGuidance(policyState === "reviewed" ? "reviewed" : "direct")
            : stopKiroProposalGuidance(policyState === "reviewed" ? "reviewed" : "direct")
          : policyState === "reviewed"
            ? 'Repository write policy is "reviewed": direct MCP writes are refused; queue durable facts with `propose_memory` (when available) for review in `fossel inspect`.'
            : "",
        captureHandoffsOn
          ? capturing
            ? stopHandoffGuidance(db, cwd, env)
            : stopKiroHandoffGuidance(db, cwd, env)
          : "",
      ].filter(Boolean).map((text) => `\n\n${text}`).join("");
      const reason = change === "unchanged"
        ? `Fossel observed a substantive task in ${repo} without observed repository changes or memory activity for that task. Consider whether the work established a reusable convention, discovery, decision or root cause; if it did not, no action is needed.${guidance}`
        : `Fossel detected repository changes in ${repo} since this session started. No memory activity was observed for this repository during that period. Consider whether the work established a reusable convention, decision or root cause; if it did not, no action is needed.${guidance}`;
      return JSON.stringify({ decision: "block", reason });
    }

    let state = loadHookState(sessionId, cwd, options.stateDir);
    if (kind === "session_start" && client === "kiro" && state) {
      // Kiro CLI V3 headless may fire UserPromptSubmit before SessionStart for
      // the first prompt, and resume does not fire SessionStart. Preserve the
      // existing session state; only backfill the Git baseline and deliver an
      // opted-in startup handoff when the first prompt already ran.
      const promptFirst = state.promptRecallDone && !isGitSnapshot(state.gitBaseline);
      if (!isGitSnapshot(state.gitBaseline)) {
        const baseline = gitSnapshot(cwd);
        if (baseline) {
          state.gitBaseline = baseline;
          if (!saveHookState(state, options.stateDir)) return null;
        }
      }
      if (!promptFirst) return null;
      if (startupHandoffEnabled(cwd)) {
        const handoff = startupHandoffContext(db, cwd, env, now);
        const notice = takeUpdateNotice({ env: options.env, ...options.updateNotice });
        const text = [handoff.text, handoff.warning, notice].filter(Boolean).join("\n\n");
        return text ? contextOutput(client, text, eventName) : null;
      }
      const notice = takeUpdateNotice({ env: options.env, ...options.updateNotice });
      return notice ? contextOutput(client, notice, eventName) : null;
    }
    if (kind === "session_start" && cursor && state) {
      // Cursor does not document resume/compact sources. Repeated sessionStart
      // for an opted-in conversation keeps saved state and injects nothing
      // again; default-off repositories retain the original reset behavior.
      const cursorOptIn =
        topicRecallEnabled(cwd) ||
        startupHandoffEnabled(cwd) ||
        repositoryProposalCapture ||
        repositoryHandoffCapture;
      if (cursorOptIn) {
        if (
          (repositoryProposalCapture || repositoryHandoffCapture) &&
          !isGitSnapshot(state.gitBaseline)
        ) {
          const baseline = gitSnapshot(cwd);
          if (baseline) {
            state.gitBaseline = baseline;
            if (!saveHookState(state, options.stateDir)) return null;
          }
        }
        return null;
      }
    }
    // Claude keeps resume/compact state only where an opt-in relies on it
    // (later-prompt dedupe, one startup handoff); default-off projects keep
    // the original reset-and-reload behavior.
    const resumable = codex || client === "pi" || (client === "claude" && (topicRecallEnabled(cwd) || startupHandoffEnabled(cwd)));
    const continuing = resumable && (payload.source === "resume" || payload.source === "compact");
    if (kind === "session_start" && continuing && state) return null;
    if ((kind === "session_start" && !continuing) || !state) {
      state = createHookState(sessionId, cwd, now);
    }

    if (kind === "session_start") {
      const recallStarted = Date.now();
      const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
      const boundedStartup =
        (client === "claude" || client === "pi" || client === "kiro" || cursor) &&
        startupHandoffEnabled(cwd);
      const ctxTrace = trace ? createContextTraceStats() : undefined;
      const rows = fetchRepoContext(db, repo, 5, undefined, {
        recordAccess: false,
        backfillEmbeddings: bookkeeping,
        trace: ctxTrace,
      });
      const recordStartup = (
        delivered: BoundedContext | null,
        options: { reason?: string; forceNotEmitted?: boolean } = {},
      ) => {
        if (!trace) return;
        const sent =
          !options.forceNotEmitted &&
          Boolean(delivered?.text) &&
          (delivered?.deliveredIds.length ?? 0) > 0;
        trace.record(recallTraceEvent("startup_context", sent ? "emitted" : "not_emitted", {
          client,
          eventName,
          latencyMs: Date.now() - recallStarted,
          reason: sent
            ? undefined
            : options.reason ?? (rows.length === 0 ? "no_candidates" : "bounded_empty"),
          ctx: ctxTrace,
          selectedIds: rows.map((row) => row.id),
          emittedIds: sent && delivered ? emittedStableIds(rows, delivered.deliveredIds) : [],
          deliveryStatus: sent ? "emitted_unverified" : "not_emitted",
          extraCounts: {
            selected: rows.length,
            emitted: sent && delivered ? delivered.deliveredIds.length : 0,
            truncated: delivered?.truncated ? 1 : 0,
          },
        }));
      };
      state.shownMemoryIds = uniqueIds(rows.map((row) => row.row_id));
      if (
        client === "claude" ||
        client === "kiro" ||
        client === "pi" ||
        (cursor && (repositoryProposalCapture || repositoryHandoffCapture)) ||
        (codex && !continuing)
      ) {
        const baseline = gitSnapshot(cwd);
        if (baseline) {
          state.gitBaseline = baseline;
        }
      }
      if (codex) {
        const noticeOptions = { env: options.env, ...options.updateNotice };
        const preview = takeUpdateNotice({ ...noticeOptions, preview: true });
        const reserve = preview ? Math.min(preview.length + 2, HOOK_TEXT_LIMIT) : 0;
        const delivered = formatRows(db, repo, cwd, rows, undefined, HOOK_TEXT_LIMIT - reserve);
        state.shownMemoryIds = delivered.deliveredIds;
        if (!saveHookState(state, options.stateDir)) {
          recordStartup(delivered, { reason: "state_save_failed", forceNotEmitted: true });
          return null;
        }
        if (bookkeeping) recordAccess(db, delivered.deliveredIds);
        const notice = takeUpdateNotice(noticeOptions);
        const handoff = startupHandoffContext(db, cwd, env, now);
        const suffixRoom = HOOK_TEXT_LIMIT - delivered.text.length - (delivered.text ? 2 : 0);
        const suffix = notice ? notice.slice(0, Math.max(0, suffixRoom)) : "";
        const text = [delivered.text, handoff.text, handoff.warning, suffix].filter(Boolean).join("\n\n");
        recordStartup(delivered);
        return text ? codexContextOutput(eventName, text) : null;
      }
      if (boundedStartup) {
        // Bound the durable block before recording anything, so only memories
        // that are actually delivered are marked shown and access-counted. The
        // handoff keeps its own separate bound after it.
        const noticeOptions = { env: options.env, ...options.updateNotice };
        const preview = takeUpdateNotice({ ...noticeOptions, preview: true });
        const reserve = preview ? Math.min(preview.length + 2, HOOK_TEXT_LIMIT) : 0;
        const delivered = formatRows(db, repo, cwd, rows, undefined, HOOK_TEXT_LIMIT - reserve);
        state.shownMemoryIds = delivered.deliveredIds;
        if (!saveHookState(state, options.stateDir)) {
          recordStartup(delivered, { reason: "state_save_failed", forceNotEmitted: true });
          return null;
        }
        if (bookkeeping) recordAccess(db, delivered.deliveredIds);
        const notice = takeUpdateNotice(noticeOptions);
        const room = HOOK_TEXT_LIMIT - delivered.text.length - (delivered.text ? 2 : 0);
        const suffix = notice ? notice.slice(0, Math.max(0, room)) : "";
        const durable = [delivered.text, suffix].filter(Boolean).join("\n\n");
        const handoff = startupHandoffContext(db, cwd, env, now);
        const handoffText = [handoff.text, handoff.warning].filter(Boolean).join("\n\n");
        const text = [durable, handoffText].filter(Boolean).join("\n\n");
        recordStartup(delivered);
        if (!text) return null;
        return client === "cursor" ? JSON.stringify({ additional_context: text }) : text;
      }
      const noticeOptions = { env: options.env, ...options.updateNotice };
      if (rows.length === 0) {
        saveHookState(state, options.stateDir);
        const notice = takeUpdateNotice(noticeOptions);
        recordStartup(null);
        return notice ? contextOutput(client, notice, eventName) : null;
      }
      const preview = takeUpdateNotice({ ...noticeOptions, preview: true });
      const reserve = preview ? Math.min(preview.length + 2, HOOK_TEXT_LIMIT) : 0;
      const formatted = formatRows(db, repo, cwd, rows, undefined, HOOK_TEXT_LIMIT - reserve);
      state.shownMemoryIds = formatted.deliveredIds;
      saveHookState(state, options.stateDir);
      if (bookkeeping) recordAccess(db, formatted.deliveredIds);
      const notice = takeUpdateNotice(noticeOptions);
      recordStartup(formatted);
      return contextOutput(client, notice ? `${formatted.text}\n\n${notice}` : formatted.text, eventName);
    }

    if (kind === "prompt_capture") {
      // Cursor's beforeSubmitPrompt cannot inject context. Remember the first
      // substantive prompt for the next postToolUse/postToolUseFailure; with
      // topicRecall enabled, later substantive prompts are queued the same way
      // (bounded by PENDING_PROMPT_TTL_SECONDS) for later-prompt topic recall.
      if (client !== "cursor") {
        return null;
      }
      if (state.cursorFollowupPending === true) {
        // Cursor's beforeSubmitPrompt payload has no source marker, so the
        // automatic turn triggered by Fossel's stop followup_message is not a
        // new substantive user task. The next valid Stop clears the marker.
        trace?.record({
          kind: "recall",
          stage: "cursor_prompt_queue",
          outcome: "skipped",
          reason: "followup_pending",
          client,
          event: kind,
          counts: { prompt_recall_done: state.promptRecallDone ? 1 : 0 },
          delivery: { status: "not_applicable", clientDeliveryObserved: false },
        });
        return null;
      }
      const prompt = payloadPrompt(payload, env);
      const substantive = isSubstantivePrompt(prompt);
      const topicEnabled = topicRecallEnabled(cwd);
      const recordQueue = (outcome: string, reason: string) => {
        trace?.record({
          kind: "recall",
          stage: "cursor_prompt_queue",
          outcome,
          reason,
          client,
          event: kind,
          counts: {
            prompt_recall_done: state.promptRecallDone ? 1 : 0,
            topic_recall: topicEnabled ? 1 : 0,
            capture_reminders: captureReminders ? 1 : 0,
          },
          delivery: { status: "not_applicable", clientDeliveryObserved: false },
        });
      };
      const queuePrompt = (reason: string) => {
        state.pendingPrompt = prompt;
        state.pendingPromptAt = now;
        if (trace) state.pendingTraceCorrelationId = trace.correlationId;
        else delete state.pendingTraceCorrelationId;
        const saved = saveHookState(state, options.stateDir);
        recordQueue(saved ? "queued" : "failed", saved ? reason : "state_save_failed");
      };
      if (substantive && captureReminders) {
        const advanced = advanceTaskOnPrompt(sessionId, cwd, options.stateDir, now);
        if (advanced === null) recordSubstantiveTask(state, now);
        else {
          state.taskSeq = advanced;
          state.taskStartedAt = now;
        }
      }
      if (!state.promptRecallDone) {
        if (substantive) {
          queuePrompt("first_prompt");
        } else {
          if (!freshPendingPrompt(state, now) && clearPendingPrompt(state)) {
            saveHookState(state, options.stateDir);
          }
          recordQueue("skipped", "non_substantive_prompt");
        }
        return null;
      }
      if (topicEnabled) {
        if (substantive) {
          queuePrompt("later_prompt");
        } else {
          if (!freshPendingPrompt(state, now) && clearPendingPrompt(state)) {
            saveHookState(state, options.stateDir);
          }
          recordQueue("skipped", "non_substantive_prompt");
        }
        return null;
      }
      // topicRecall is off: preserve the original one-recall behavior and never
      // store a later prompt. Existing leftover prompt text is still dropped.
      const changed = clearPendingPrompt(state);
      if (substantive && captureReminders) {
        if (!saveHookState(state, options.stateDir)) {
          recordQueue("failed", "state_save_failed");
          return null;
        }
      } else if (changed) {
        saveHookState(state, options.stateDir);
      }
      recordQueue("skipped", "topic_recall_disabled");
      return null;
    }

    if (kind === "prompt_submit") {
      if (client === "cursor") {
        return null;
      }
      const recallStarted = Date.now();
      const prompt = codex ? payload.prompt as string : payloadPrompt(payload, env);
      if (state.promptRecallDone) {
        if (captureReminders && isSubstantivePrompt(prompt)) {
          const advanced = advanceTaskOnPrompt(sessionId, cwd, options.stateDir, now);
          if (advanced === null) {
            recordSubstantiveTask(state, now);
            if (!saveHookState(state, options.stateDir)) return null;
          } else {
            state.taskSeq = advanced;
            state.taskStartedAt = now;
          }
        }
        if (codex) {
          return topicRecallForPrompt("codex", db, state, cwd, prompt, eventName, options.stateDir, now, bookkeeping, trace);
        }
        if (client === "claude") {
          return topicRecallForPrompt("claude", db, state, cwd, prompt, eventName, options.stateDir, now, bookkeeping, trace);
        }
        if (client === "pi") {
          return topicRecallForPrompt("pi", db, state, cwd, prompt, eventName, options.stateDir, now, bookkeeping, trace);
        }
        if (client === "kiro") {
          return topicRecallForPrompt("kiro", db, state, cwd, prompt, eventName, options.stateDir, now, bookkeeping, trace);
        }
        return null;
      }
      if (!isSubstantivePrompt(prompt)) {
        trace?.record(recallTraceEvent("first_prompt_recall", "skipped", {
          client,
          eventName,
          latencyMs: Date.now() - recallStarted,
          reason: "non_substantive_prompt",
          deliveryStatus: "not_applicable",
        }));
        return null;
      }
      state.promptRecallDone = true;
      if (captureReminders) {
        const advanced = advanceTaskOnPrompt(sessionId, cwd, options.stateDir, now);
        if (advanced === null) recordSubstantiveTask(state, now);
        else {
          state.taskSeq = advanced;
          state.taskStartedAt = now;
        }
      }
      const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
      const ctxTrace = trace ? createContextTraceStats() : undefined;
      const rows = fetchRepoContext(db, repo, 8, prompt, {
        cwd,
        searchOnly: true,
        recordAccess: false,
        backfillEmbeddings: bookkeeping,
        trace: ctxTrace,
      });
      const fresh = rows.filter(
        (row) => !state.shownMemoryIds.includes(row.row_id),
      );
      const filteredShown = rows.length - fresh.length;
      const enabled = topicRecallEnabled(cwd);
      if (codex || ((client === "claude" || client === "pi" || client === "kiro") && enabled)) {
        // topicRecall projects also gate the first prompt, so common-word
        // matches are neither injected nor marked shown for later prompts.
        const gateTrace = trace ? createRecallGateTrace() : undefined;
        const candidates = enabled ? selectFirstPromptRows(prompt, fresh, gateTrace) : fresh;
        const delivered = formatRows(db, repo, cwd, candidates, undefined, HOOK_TEXT_LIMIT);
        if (codex && enabled) {
          const anchor = createDeploymentAnchor(repo, candidates, delivered.deliveredIds, delivered.truncated, now);
          if (anchor) state.deploymentAnchor = anchor;
        }
        state.shownMemoryIds = uniqueIds([...state.shownMemoryIds, ...delivered.deliveredIds]);
        const selectedIds = candidates.map((row) => row.id);
        if (!saveHookState(state, options.stateDir)) {
          trace?.record(recallTraceEvent("first_prompt_recall", "not_emitted", {
            client,
            eventName,
            latencyMs: Date.now() - recallStarted,
            reason: "state_save_failed",
            ctx: ctxTrace,
            gate: gateTrace,
            selectedIds,
            deliveryStatus: "not_emitted",
            extraCounts: {
              selected: candidates.length,
              emitted: 0,
              filtered_shown: filteredShown,
              truncated: delivered.truncated ? 1 : 0,
              topic_recall: enabled ? 1 : 0,
            },
          }));
          return null;
        }
        if (bookkeeping) recordAccess(db, delivered.deliveredIds);
        const sent = Boolean(delivered.text) && delivered.deliveredIds.length > 0;
        const notEmittedReason = candidates.length === 0
          ? rows.length === 0
            ? "no_candidates"
            : gateTrace && gateTrace.reason && gateTrace.reason !== "eligible"
              ? gateTrace.reason
              : filteredShown > 0 && fresh.length === 0
                ? "already_shown"
                : "no_candidates"
          : "bounded_empty";
        trace?.record(recallTraceEvent("first_prompt_recall", sent ? "emitted" : "not_emitted", {
          client,
          eventName,
          latencyMs: Date.now() - recallStarted,
          reason: sent ? undefined : notEmittedReason,
          ctx: ctxTrace,
          gate: gateTrace,
          selectedIds,
          emittedIds: sent ? emittedStableIds(candidates, delivered.deliveredIds) : [],
          deliveryStatus: sent ? "emitted_unverified" : "not_emitted",
          extraCounts: {
            selected: candidates.length,
            emitted: sent ? delivered.deliveredIds.length : 0,
            filtered_shown: filteredShown,
            truncated: delivered.truncated ? 1 : 0,
            topic_recall: enabled ? 1 : 0,
          },
        }));
        if (!delivered.text) return null;
        return client === "codex"
          ? codexContextOutput(eventName, delivered.text)
          : contextOutput(client, delivered.text, eventName);
      }
      if (fresh.length === 0) {
        saveHookState(state, options.stateDir);
        trace?.record(recallTraceEvent("first_prompt_recall", "not_emitted", {
          client,
          eventName,
          latencyMs: Date.now() - recallStarted,
          reason: rows.length === 0 ? "no_candidates" : "already_shown",
          ctx: ctxTrace,
          deliveryStatus: "not_emitted",
          extraCounts: {
            selected: 0,
            emitted: 0,
            filtered_shown: filteredShown,
            topic_recall: enabled ? 1 : 0,
          },
        }));
        return null;
      }
      const formatted = formatRows(db, repo, cwd, fresh, prompt);
      if (bookkeeping) recordAccess(db, formatted.deliveredIds);
      state.shownMemoryIds = uniqueIds([...state.shownMemoryIds, ...formatted.deliveredIds]);
      saveHookState(state, options.stateDir);
      const sent = Boolean(formatted.text) && formatted.deliveredIds.length > 0;
      trace?.record(recallTraceEvent("first_prompt_recall", sent ? "emitted" : "not_emitted", {
        client,
        eventName,
        latencyMs: Date.now() - recallStarted,
        reason: sent ? undefined : formatted.text ? "bounded_empty" : "no_candidates",
        ctx: ctxTrace,
        selectedIds: fresh.map((row) => row.id),
        emittedIds: sent ? emittedStableIds(fresh, formatted.deliveredIds) : [],
        deliveryStatus: sent ? "emitted_unverified" : "not_emitted",
        extraCounts: {
          selected: fresh.length,
          emitted: sent ? formatted.deliveredIds.length : 0,
          filtered_shown: filteredShown,
          truncated: formatted.truncated ? 1 : 0,
          topic_recall: enabled ? 1 : 0,
        },
      }));
      return contextOutput(client, formatted.text, eventName);
    }

    if (kind === "post_tool_use") {
      // Cursor injects the queued prompt recall here (postToolUse or
      // postToolUseFailure) because beforeSubmitPrompt cannot add context.
      // Other clients do not use this event for recall.
      if (!cursor) {
        return null;
      }
      const claim = claimCursorPendingPrompt(sessionId, cwd, options.stateDir, now);
      if (!claim) return null;
      if (trace && claim.traceCorrelationId) {
        trace.setCorrelationId(claim.traceCorrelationId);
      }
      if (claim.kind === "later") {
        return topicRecallForPrompt(
          "cursor",
          db,
          claim.state,
          cwd,
          claim.prompt,
          eventName,
          options.stateDir,
          now,
          bookkeeping,
          trace,
        );
      }
      const state = claim.state;
      const prompt = claim.prompt;
      const recallStarted = Date.now();
      const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
      const ctxTrace = trace ? createContextTraceStats() : undefined;
      const rows = fetchRepoContext(db, repo, 8, prompt, {
        cwd,
        searchOnly: true,
        recordAccess: false,
        backfillEmbeddings: bookkeeping,
        trace: ctxTrace,
      });
      const fresh = rows.filter(
        (row) => !state.shownMemoryIds.includes(row.row_id),
      );
      const filteredShown = rows.length - fresh.length;
      const enabled = topicRecallEnabled(cwd);
      if (enabled) {
        // topicRecall projects gate the first prompt too, so common-word
        // matches are neither injected nor marked shown for later prompts.
        const gateTrace = trace ? createRecallGateTrace() : undefined;
        const candidates = selectFirstPromptRows(prompt, fresh, gateTrace);
        const delivered = formatRows(db, repo, cwd, candidates, undefined, HOOK_TEXT_LIMIT);
        const selectedIds = candidates.map((row) => row.id);
        const notEmittedReason = candidates.length === 0
          ? rows.length === 0
            ? "no_candidates"
            : gateTrace && gateTrace.reason && gateTrace.reason !== "eligible"
              ? gateTrace.reason
              : filteredShown > 0 && fresh.length === 0
                ? "already_shown"
                : "no_candidates"
          : "bounded_empty";
        if (!delivered.text || delivered.deliveredIds.length === 0) {
          trace?.record(recallTraceEvent("first_prompt_recall", "not_emitted", {
            client,
            eventName,
            latencyMs: Date.now() - recallStarted,
            reason: notEmittedReason,
            ctx: ctxTrace,
            gate: gateTrace,
            selectedIds,
            deliveryStatus: "not_emitted",
            extraCounts: {
              selected: candidates.length,
              emitted: 0,
              filtered_shown: filteredShown,
              truncated: delivered.truncated ? 1 : 0,
              topic_recall: 1,
            },
          }));
          return null;
        }
        state.shownMemoryIds = uniqueIds([...state.shownMemoryIds, ...delivered.deliveredIds]);
        if (!saveHookState(state, options.stateDir)) {
          trace?.record(recallTraceEvent("first_prompt_recall", "not_emitted", {
            client,
            eventName,
            latencyMs: Date.now() - recallStarted,
            reason: "state_save_failed",
            ctx: ctxTrace,
            gate: gateTrace,
            selectedIds,
            deliveryStatus: "not_emitted",
            extraCounts: {
              selected: candidates.length,
              emitted: 0,
              filtered_shown: filteredShown,
              truncated: delivered.truncated ? 1 : 0,
              topic_recall: 1,
            },
          }));
          return null;
        }
        if (bookkeeping) recordAccess(db, delivered.deliveredIds);
        trace?.record(recallTraceEvent("first_prompt_recall", "emitted", {
          client,
          eventName,
          latencyMs: Date.now() - recallStarted,
          ctx: ctxTrace,
          gate: gateTrace,
          selectedIds,
          emittedIds: emittedStableIds(candidates, delivered.deliveredIds),
          deliveryStatus: "emitted_unverified",
          extraCounts: {
            selected: candidates.length,
            emitted: delivered.deliveredIds.length,
            filtered_shown: filteredShown,
            truncated: delivered.truncated ? 1 : 0,
            topic_recall: 1,
          },
        }));
        return contextOutput(client, delivered.text, eventName);
      }
      if (fresh.length === 0) {
        trace?.record(recallTraceEvent("first_prompt_recall", "not_emitted", {
          client,
          eventName,
          latencyMs: Date.now() - recallStarted,
          reason: rows.length === 0 ? "no_candidates" : "already_shown",
          ctx: ctxTrace,
          deliveryStatus: "not_emitted",
          extraCounts: {
            selected: 0,
            emitted: 0,
            filtered_shown: filteredShown,
            topic_recall: 0,
          },
        }));
        return null;
      }
      const formatted = formatRows(db, repo, cwd, fresh, prompt);
      const ids = formatted.deliveredIds;
      state.shownMemoryIds = uniqueIds([...state.shownMemoryIds, ...ids]);
      if (!saveHookState(state, options.stateDir)) {
        trace?.record(recallTraceEvent("first_prompt_recall", "not_emitted", {
          client,
          eventName,
          latencyMs: Date.now() - recallStarted,
          reason: "state_save_failed",
          ctx: ctxTrace,
          selectedIds: fresh.map((row) => row.id),
          deliveryStatus: "not_emitted",
          extraCounts: {
            selected: fresh.length,
            emitted: 0,
            filtered_shown: filteredShown,
            truncated: formatted.truncated ? 1 : 0,
            topic_recall: 0,
          },
        }));
        return null;
      }
      if (bookkeeping) recordAccess(db, ids);
      const sent = Boolean(formatted.text) && formatted.deliveredIds.length > 0;
      trace?.record(recallTraceEvent("first_prompt_recall", sent ? "emitted" : "not_emitted", {
        client,
        eventName,
        latencyMs: Date.now() - recallStarted,
        reason: sent ? undefined : formatted.text ? "bounded_empty" : "no_candidates",
        ctx: ctxTrace,
        selectedIds: fresh.map((row) => row.id),
        emittedIds: sent ? emittedStableIds(fresh, formatted.deliveredIds) : [],
        deliveryStatus: sent ? "emitted_unverified" : "not_emitted",
        extraCounts: {
          selected: fresh.length,
          emitted: sent ? formatted.deliveredIds.length : 0,
          filtered_shown: filteredShown,
          truncated: formatted.truncated ? 1 : 0,
          topic_recall: 0,
        },
      }));
      return contextOutput(client, formatted.text, eventName);
    }

    return null;
  } catch {
    return null;
  }
}
