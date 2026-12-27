import type Database from "better-sqlite3";
import { join } from "node:path";
import { codexContextOutput, codexHookEvent, isCodexHookArg, validCodexHookPayload } from "./codex-hook.js";
import { getDb } from "../db/client.js";
import { recordAccess } from "./access.js";
import { fetchRepoContext, formatBoundedContext, formatContext, type BoundedContext, type ContextRow } from "./context.js";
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
  if (normalized === "posttooluse") {
    return "post_tool_use";
  }
  if (normalized === "stop" || normalized === "agentstop" || normalized === "agentbeforesettle") {
    return "stop";
  }
  return "other";
}

function payloadCwd(payload: Record<string, unknown>): string | undefined {
  return (
    stringField(payload, "cwd") ??
    stringField(payload, "workspace") ??
    stringField(payload, "workspace_root") ??
    stringField(payload, "workspaceRoot")
  );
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
  return limit === undefined
    ? { text: formatContext(rows, options), deliveredIds: ids, truncated: false }
    : formatBoundedContext(rows, options, limit);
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
): boolean {
  const claimed = updateHookState(sessionId, cwd, stateDir, (current) => {
    if (!taskOriginMatches(current, origin)) return { state: null, result: false };
    if (captureMode) {
      if (readCapturedTaskSeq(current) === origin.taskSeq) return { state: null, result: false };
      if (readLastReminderTaskSeq(current) === origin.taskSeq) return { state: null, result: false };
      const count = readReminderCount(current);
      if (count >= MAX_CAPTURE_STOP_REMINDERS) return { state: null, result: false };
      return {
        state: {
          ...current,
          stopNudgeFired: true,
          reminderCount: count + 1,
          lastReminderTaskSeq: origin.taskSeq,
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
 * Later-prompt topic recall for opted-in Claude Code, Codex, Pi and Kiro
 * sessions. Runs only after the first-prompt recall, delivers a small bounded
 * set of fresh, clearly related memories, and saves state before recording
 * access. The strict deployment rollback anchor stays Codex-only.
 */
function topicRecallForPrompt(
  client: "claude" | "codex" | "pi" | "kiro",
  db: Database.Database,
  state: HookSessionState,
  cwd: string,
  prompt: string,
  eventName: string,
  stateDir: string | undefined,
  now: number,
  bookkeeping: boolean,
): string | null {
  if (!isSubstantivePrompt(prompt)) return null;
  const anchorClient = client === "codex";
  const previousAnchor = state.deploymentAnchor;
  if (anchorClient) {
    delete state.deploymentAnchor;
    if (previousAnchor !== undefined && !saveHookState(state, stateDir)) return null;
  }
  if (!topicRecallEnabled(cwd)) return null;
  const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
  const rows = fetchRepoContext(db, repo, TOPIC_RECALL_CANDIDATES, prompt, {
    cwd,
    searchOnly: true,
    recordAccess: false,
    backfillEmbeddings: bookkeeping,
  });
  let selected = selectTopicRecallRows(prompt, rows, state.shownMemoryIds);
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
  if (!delivered.text || delivered.deliveredIds.length === 0) return null;
  state.shownMemoryIds = uniqueIds([...state.shownMemoryIds, ...delivered.deliveredIds]);
  if (!saveHookState(state, stateDir)) return null;
  if (bookkeeping) recordAccess(db, delivered.deliveredIds);
  return contextOutput(client, delivered.text, eventName);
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
    const cwd = payloadCwd(payload);
    if (!cwd) return false;
    const stateDir = codex
      ? join(defaultHookStateDir(), "codex")
      : defaultHookStateDir();
    return prepareStopProposalCapture({ client, payload, cwd, stateDir }) !== null;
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
    const cwd = payloadCwd(payload);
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
    const cwd = codex ? payload.cwd as string : options.cwd ?? payloadCwd(payload) ?? getWorkspaceRoot();
    const policy = resolveWritePolicy(cwd);
    const policyState = writePolicyState(policy);
    const proposalsAllowed = policyAllowsProposals(policy);
    const handoffAllowed = policyAllowsHandoffWrites(policy);
    const bookkeeping = policyAllowsBookkeeping(policy);
    const { client, eventName } = resolveHookInvocation(
      options.eventArg,
      payload,
      env,
    );
    const kind = resolveHookEventKind(client, eventName);
    const stopActive = kind === "stop" && client !== "cursor" && isStopHookActive(payload);
    const sessionId = payloadSessionId(payload) ?? `cwd:${cwd}`;
    const capturing = client === "claude" || client === "codex" || client === "pi";
    const reminderClient = capturing || client === "kiro";
    const captureRelevant = reminderClient && (kind === "stop" || kind === "prompt_submit");
    const captureProposalsOn = captureRelevant && proposalsAllowed && proposalCaptureEnabled(cwd);
    const captureHandoffsOn = captureRelevant && handoffAllowed && handoffCaptureEnabled(cwd);
    const captureReminders = captureProposalsOn || captureHandoffsOn;
    // Bind capture bookkeeping and reminder evaluation to the task/generation
    // that produced this Stop.
    const originState = kind === "stop" ? loadHookState(sessionId, cwd, options.stateDir) : null;
    const origin = originState ? taskOriginOf(originState) : null;

    // Prepare capture before opening storage: no-candidate/off Stops keep
    // their original early-exit behavior, including active Stops.
    let captureRequest: StopProposalCaptureRequest | null = null;
    let handoffRequest: StopHandoffCaptureRequest | null = null;
    if (kind === "stop") {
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
        payload,
        cwd,
        stateDir: options.stateDir,
        db,
      });
      if (captureRequest) {
        const outcome = commitStopProposalCapture(db, captureRequest);
        if (outcome.status === "stored" || outcome.status === "existing") capturedThisStop = true;
      }
    }
    if (handoffRequest) {
      const outcome = commitStopHandoffCapture(db, handoffRequest, env);
      if (outcome.status === "saved") capturedThisStop = true;
    }
    if (capturedThisStop && origin) {
      markCapturedTask(sessionId, cwd, options.stateDir, origin);
    }
    if (stopActive) {
      return null;
    }

    if (kind === "stop") {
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
      const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
      const boundedStartup = (client === "claude" || client === "pi" || client === "kiro") && startupHandoffEnabled(cwd);
      const rows = fetchRepoContext(db, repo, 5, undefined, {
        recordAccess: bookkeeping && !codex && !boundedStartup,
        backfillEmbeddings: bookkeeping,
      });
      state.shownMemoryIds = uniqueIds(rows.map((row) => row.row_id));
      if (client === "claude" || client === "kiro" || client === "pi" || (codex && !continuing)) {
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
        if (!saveHookState(state, options.stateDir)) return null;
        if (bookkeeping) recordAccess(db, delivered.deliveredIds);
        const notice = takeUpdateNotice(noticeOptions);
        const handoff = startupHandoffContext(db, cwd, env, now);
        const suffixRoom = HOOK_TEXT_LIMIT - delivered.text.length - (delivered.text ? 2 : 0);
        const suffix = notice ? notice.slice(0, Math.max(0, suffixRoom)) : "";
        const text = [delivered.text, handoff.text, handoff.warning, suffix].filter(Boolean).join("\n\n");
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
        if (!saveHookState(state, options.stateDir)) return null;
        if (bookkeeping) recordAccess(db, delivered.deliveredIds);
        const notice = takeUpdateNotice(noticeOptions);
        const room = HOOK_TEXT_LIMIT - delivered.text.length - (delivered.text ? 2 : 0);
        const suffix = notice ? notice.slice(0, Math.max(0, room)) : "";
        const durable = [delivered.text, suffix].filter(Boolean).join("\n\n");
        const handoff = startupHandoffContext(db, cwd, env, now);
        const handoffText = [handoff.text, handoff.warning].filter(Boolean).join("\n\n");
        const text = [durable, handoffText].filter(Boolean).join("\n\n");
        return text || null;
      }
      saveHookState(state, options.stateDir);
      const notice = takeUpdateNotice({ env: options.env, ...options.updateNotice });
      if (rows.length === 0) {
        return notice ? contextOutput(client, notice, eventName) : null;
      }
      const text = formatRows(db, repo, cwd, rows).text;
      return contextOutput(client, notice ? `${text}\n\n${notice}` : text, eventName);
    }

    if (kind === "prompt_capture") {
      // Cursor's beforeSubmitPrompt cannot inject context. Remember the first
      // substantive prompt and inject on the next postToolUse instead.
      if (client !== "cursor") {
        return null;
      }
      // One recall per session: once it has run, no later prompt is stored and
      // any leftover from an older state is dropped.
      const prompt = state.promptRecallDone ? "" : payloadPrompt(payload, env);
      if (isSubstantivePrompt(prompt)) {
        state.pendingPrompt = prompt;
        state.pendingPromptAt = now;
        saveHookState(state, options.stateDir);
      } else if (
        (state.promptRecallDone || !freshPendingPrompt(state, now)) &&
        clearPendingPrompt(state)
      ) {
        saveHookState(state, options.stateDir);
      }
      return null;
    }

    if (kind === "prompt_submit") {
      if (client === "cursor") {
        return null;
      }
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
          return topicRecallForPrompt("codex", db, state, cwd, prompt, eventName, options.stateDir, now, bookkeeping);
        }
        if (client === "claude") {
          return topicRecallForPrompt("claude", db, state, cwd, prompt, eventName, options.stateDir, now, bookkeeping);
        }
        if (client === "pi") {
          return topicRecallForPrompt("pi", db, state, cwd, prompt, eventName, options.stateDir, now, bookkeeping);
        }
        if (client === "kiro") {
          return topicRecallForPrompt("kiro", db, state, cwd, prompt, eventName, options.stateDir, now, bookkeeping);
        }
        return null;
      }
      if (!isSubstantivePrompt(prompt)) {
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
      const rows = fetchRepoContext(db, repo, 8, prompt, {
        cwd,
        searchOnly: true,
        recordAccess: false,
        backfillEmbeddings: bookkeeping,
      });
      const fresh = rows.filter(
        (row) => !state.shownMemoryIds.includes(row.row_id),
      );
      const enabled = topicRecallEnabled(cwd);
      if (codex || ((client === "claude" || client === "pi" || client === "kiro") && enabled)) {
        // topicRecall projects also gate the first prompt, so common-word
        // matches are neither injected nor marked shown for later prompts.
        const candidates = enabled ? selectFirstPromptRows(prompt, fresh) : fresh;
        const delivered = formatRows(db, repo, cwd, candidates, undefined, HOOK_TEXT_LIMIT);
        if (codex && enabled) {
          const anchor = createDeploymentAnchor(repo, candidates, delivered.deliveredIds, delivered.truncated, now);
          if (anchor) state.deploymentAnchor = anchor;
        }
        state.shownMemoryIds = uniqueIds([...state.shownMemoryIds, ...delivered.deliveredIds]);
        if (!saveHookState(state, options.stateDir)) return null;
        if (bookkeeping) recordAccess(db, delivered.deliveredIds);
        if (!delivered.text) return null;
        return client === "codex"
          ? codexContextOutput(eventName, delivered.text)
          : contextOutput(client, delivered.text, eventName);
      }
      if (fresh.length === 0) {
        saveHookState(state, options.stateDir);
        return null;
      }
      if (bookkeeping) {
        recordAccess(
          db,
          fresh.map((row) => row.row_id),
        );
      }
      state.shownMemoryIds = uniqueIds([
        ...state.shownMemoryIds,
        ...fresh.map((row) => row.row_id),
      ]);
      saveHookState(state, options.stateDir);
      return contextOutput(
        client,
        formatRows(db, repo, cwd, fresh, prompt).text,
        eventName,
      );
    }

    if (kind === "post_tool_use") {
      // Cursor injects the first-prompt recall here because beforeSubmitPrompt
      // cannot add context. Other clients do not use this event for recall.
      if (client !== "cursor") {
        return null;
      }
      const prompt = state.promptRecallDone
        ? undefined
        : freshPendingPrompt(state, now);
      if (!prompt || !isSubstantivePrompt(prompt)) {
        if (clearPendingPrompt(state)) {
          saveHookState(state, options.stateDir);
        }
        return null;
      }
      state.promptRecallDone = true;
      clearPendingPrompt(state);
      const repo = resolveRepo(cwd, db, { persistAliases: bookkeeping }).canonical;
      const rows = fetchRepoContext(db, repo, 8, prompt, {
        cwd,
        searchOnly: true,
        recordAccess: false,
        backfillEmbeddings: bookkeeping,
      });
      const fresh = rows.filter(
        (row) => !state.shownMemoryIds.includes(row.row_id),
      );
      if (fresh.length === 0) {
        saveHookState(state, options.stateDir);
        return null;
      }
      if (bookkeeping) {
        recordAccess(
          db,
          fresh.map((row) => row.row_id),
        );
      }
      state.shownMemoryIds = uniqueIds([
        ...state.shownMemoryIds,
        ...fresh.map((row) => row.row_id),
      ]);
      saveHookState(state, options.stateDir);
      return JSON.stringify({
        additional_context: capHookText(
          formatRows(db, repo, cwd, fresh, prompt).text,
        ),
      });
    }

    return null;
  } catch {
    return null;
  }
}
