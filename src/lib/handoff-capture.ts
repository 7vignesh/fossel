/**
 * Opt-in automatic handoff capture from Claude Code, Codex and Pi Stop hooks
 * and Cursor's afterAgentResponse hook.
 *
 * An agent leaves working state for an unfinished task as one standalone
 * ```fossel-handoff block in its final message. The hook binds it to the
 * session's own checkout, applies the CLI's handoff validation, and creates the
 * handoff only when the physical scope has none. It never replaces or clears a
 * handoff, never reads transcripts, and stores only hashes in session state.
 */

import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  MAX_HANDOFF_FIELD_LENGTH,
  getHandoff,
  gitDiscoveryEnv,
  handoffScope,
  saveHandoff,
  validateHandoffFields,
  type HandoffFields,
} from "./handoff.js";
import { loadHookState, MAX_SESSION_HANDOFF_KEYS, updateHookState, type HookSessionState } from "./hook-state.js";
import { terminalSafe } from "./inspector.js";
import { extractStopFence, repositoryConfigFlag, validCheckoutDirectory } from "./proposal-capture.js";
import { resolveRepo } from "./repo.js";
import {
  policyAllowsBookkeeping,
  policyAllowsHandoffWrites,
  resolveWritePolicy,
} from "./write-policy.js";

export const CAPTURE_HANDOFFS_CONFIG_KEY = "captureHandoffs";
export const HANDOFF_FENCE_MARKER = "fossel-handoff";
export { MAX_SESSION_HANDOFF_KEYS };

const FIELDS = ["goal", "state", "next"] as const;

// The example shown in the Stop guidance; an agent that echoes it saves nothing.
const EXAMPLE_FIELDS: HandoffFields = {
  goal: "The task being attempted",
  state: "What is done and what remains unresolved",
  next: "The next concrete action",
};

export interface StopHandoffCaptureRequest {
  fields: HandoffFields;
  sessionId: string;
  checkoutCwd: string;
  stateDir: string | undefined;
  captureKey: string;
}

export type StopHandoffCaptureOutcome = { status: "saved" | "existing" | "skipped" | "failed" };

/** Repository-scoped, default-off opt-in: literal `"captureHandoffs": true` in .fossel/config.json. */
export function handoffCaptureEnabled(checkoutCwd: string): boolean {
  return repositoryConfigFlag(checkoutCwd, CAPTURE_HANDOFFS_CONFIG_KEY);
}

/**
 * Top-level keys of an object that `JSON.parse` has already accepted, in
 * source order and including duplicates, which `JSON.parse` silently collapses.
 */
function topLevelKeys(json: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let expectKey = false;
  for (let i = 0; i < json.length; i += 1) {
    const char = json[i];
    if (char === '"') {
      let end = i + 1;
      while (end < json.length && json[end] !== '"') end += json[end] === "\\" ? 2 : 1;
      if (depth === 1 && expectKey) {
        keys.push(JSON.parse(json.slice(i, end + 1)) as string);
        expectKey = false;
      }
      i = end;
    } else if (char === "{" || char === "[") {
      depth += 1;
      if (char === "{" && depth === 1) expectKey = true;
    } else if (char === "}" || char === "]") {
      depth -= 1;
    } else if (char === "," && depth === 1) {
      expectKey = true;
    }
  }
  return keys;
}

/**
 * The single standalone ```fossel-handoff candidate in a final assistant
 * message: a flat JSON object with exactly `goal`, `state` and `next`, each a
 * string, and no duplicate or extra keys. Anything else yields null.
 */
export function extractStopHandoffCandidate(message: unknown): HandoffFields | null {
  const fence = extractStopFence(message, HANDOFF_FENCE_MARKER);
  if (!fence) return null;
  const parsed = fence.value;
  if (Object.keys(parsed).length !== FIELDS.length || !FIELDS.every((name) => typeof parsed[name] === "string")) return null;
  if (topLevelKeys(fence.body).length !== FIELDS.length) return null;
  const fields = { goal: parsed.goal, state: parsed.state, next: parsed.next } as HandoffFields;
  if (FIELDS.some((name) => {
    const value = fields[name].trim();
    return value === "" || value === EXAMPLE_FIELDS[name] || value.length > MAX_HANDOFF_FIELD_LENGTH;
  })) return null;
  return fields;
}

function handoffKeys(state: HookSessionState): string[] {
  return Array.isArray(state.handoffCaptureKeys)
    ? state.handoffCaptureKeys.filter((key): key is string => typeof key === "string" && /^[0-9a-f]{64}$/.test(key))
    : [];
}

function handoffCaptureKey(fields: HandoffFields): string {
  return createHash("sha256")
    .update(`fossel-handoff-capture:v1\u0000${fields.goal}\u0000${fields.state}\u0000${fields.next}`)
    .digest("hex");
}

/**
 * Validate the Stop payload, opt-in, candidate and session state without
 * opening the database or writing anything. Null means there is nothing to
 * capture: an unsupported client, a missing or mismatched session or checkout,
 * capture off, no valid candidate, or a candidate this session already captured.
 */
export function prepareStopHandoffCapture(options: {
  client: string;
  payload: Record<string, unknown>;
  cwd: string;
  stateDir?: string;
}): StopHandoffCaptureRequest | null {
  const { client, payload, cwd, stateDir } = options;
  if (client !== "claude" && client !== "codex" && client !== "pi" && client !== "cursor") return null;
  const sessionId = payload.session_id;
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.includes("\0")) return null;
  const checkoutCwd = payload.cwd;
  if (typeof checkoutCwd !== "string" || checkoutCwd !== cwd || !validCheckoutDirectory(checkoutCwd)) return null;
  if (!policyAllowsHandoffWrites(resolveWritePolicy(checkoutCwd))) return null;
  const candidate = extractStopHandoffCandidate(payload.last_assistant_message);
  if (!candidate) return null;
  if (!handoffCaptureEnabled(checkoutCwd)) return null;
  const validated = validateHandoffFields(candidate, { optionPrefix: "" });
  if (!validated.ok) return null;

  const state = loadHookState(sessionId, checkoutCwd, stateDir);
  if (!state) return null;
  const captureKey = handoffCaptureKey(validated.fields);
  if (handoffKeys(state).includes(captureKey)) return null;
  return { fields: validated.fields, sessionId, checkoutCwd, stateDir, captureKey };
}

function releaseClaim(request: StopHandoffCaptureRequest): void {
  // Exact write: the claim is removed so a later Stop can retry after a storage failure.
  updateHookState(request.sessionId, request.checkoutCwd, request.stateDir, (current) => {
    const keys = handoffKeys(current).filter((key) => key !== request.captureKey);
    const restored: HookSessionState = { ...current };
    if (keys.length > 0) restored.handoffCaptureKeys = keys;
    else delete restored.handoffCaptureKeys;
    return { state: restored, result: true };
  });
}

/**
 * Resolve the physical scope, claim the replay key under the session-state
 * lock, then create the handoff only if the scope has none. The claim is kept
 * when a handoff already exists, so a replay cannot create one after the user
 * clears it, and released only when storage fails.
 */
export function commitStopHandoffCapture(
  db: Database.Database,
  request: StopHandoffCaptureRequest,
  env: NodeJS.ProcessEnv = process.env,
): StopHandoffCaptureOutcome {
  const policy = resolveWritePolicy(request.checkoutCwd);
  if (!policyAllowsHandoffWrites(policy)) return { status: "skipped" };
  let claimed = false;
  try {
    const gitEnv = gitDiscoveryEnv(env);
    const located = handoffScope(request.checkoutCwd, gitEnv);
    if (!located.ok) return { status: "failed" };
    const claim = updateHookState(request.sessionId, request.checkoutCwd, request.stateDir, (current) => {
      const keys = handoffKeys(current);
      if (keys.includes(request.captureKey)) return { state: null, result: "skipped" as const };
      return {
        state: { ...current, handoffCaptureKeys: [...keys, request.captureKey].slice(-MAX_SESSION_HANDOFF_KEYS) },
        result: "claimed" as const,
      };
    });
    if (claim === null) return { status: "failed" };
    if (claim === "skipped") return { status: "skipped" };
    claimed = true;

    const label = terminalSafe(resolveRepo(request.checkoutCwd, db, {
      gitEnv,
      persistAliases: policyAllowsBookkeeping(policy),
    }).displayName);
    const result = saveHandoff(db, located.scope.key, label, request.fields, { replace: false });
    return { status: result.status === "exists" ? "existing" : "saved" };
  } catch {
    if (claimed) releaseClaim(request);
    return { status: "failed" };
  }
}

/**
 * Kiro CLI cannot automatically capture handoffs from Stop: the documented
 * Stop payload carries no assistant message, and Fossel never reads transcripts.
 * Guide the agent to the explicit MCP/CLI fallback without fence markers.
 */
export function stopKiroHandoffGuidance(
  db: Database.Database,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    if (!handoffCaptureEnabled(cwd)) return "";
    const located = handoffScope(cwd, gitDiscoveryEnv(env));
    if (!located.ok) return "";
    if (getHandoff(db, located.scope.key)) {
      return "Handoff capture is enabled for this repository, but it already has a saved handoff. Fossel never replaces or clears a handoff automatically; if the MCP `save_handoff` tool is available it will refuse to replace it. Tell the user they can update it with `fossel handoff save --replace` or remove it with `fossel handoff clear`.";
    }
    return [
      "Handoff capture is enabled for this repository, but Kiro CLI Stop hooks cannot automatically capture fenced handoff blocks because the Stop event payload has no assistant final message; Fossel does not read transcripts.",
      "- If the task is unfinished and meaningful work remains and the MCP `save_handoff` tool is available (direct write policy), use it to save the handoff. It is create-only and never replaces or clears an existing handoff.",
      "- Otherwise tell the user they can save it with `fossel handoff save --goal \"<text>\" --state \"<text>\" --next \"<text>\"`.",
      "- Do not emit an uncaptured fenced handoff block. Each field is at most 500 characters; never include secrets. If the task is complete or trivial one-shot work, skip handoff.",
    ].join("\n");
  } catch {
    return "";
  }
}

/**
 * Handoff guidance for the one-shot Stop reminder in an opted-in repository.
 * Empty when capture is off or the scope cannot be verified; a short note when
 * a handoff already exists, since capture would not replace it.
 */
export function stopHandoffGuidance(
  db: Database.Database,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    if (!handoffCaptureEnabled(cwd)) return "";
    const located = handoffScope(cwd, gitDiscoveryEnv(env));
    if (!located.ok) return "";
    if (getHandoff(db, located.scope.key)) {
      return "Handoff capture is enabled for this repository, but it already has a saved handoff. Fossel never replaces or clears a handoff automatically, so emit no fossel-handoff block. If the saved handoff is outdated, tell the user they can update it with `fossel handoff save --replace` or remove it with `fossel handoff clear`.";
    }
    return [
      "Handoff capture is enabled for this repository. Keep durable knowledge and working state apart:",
      "- A durable convention, decision or discovered fact belongs in memory (remember, or a fossel-memory proposal when proposal capture is enabled), never in a handoff.",
      "- If the task is unfinished and meaningful work remains, include exactly one standalone block at column 0 in your final message (opening fence line: three backticks followed immediately by fossel-handoff; closing line: three backticks) with exactly these three fields:",
      "```fossel-handoff",
      JSON.stringify(EXAMPLE_FIELDS),
      "```",
      "- If the task is complete, or was trivial one-off work, emit no fossel-handoff block.",
      "Each field is at most 500 characters; never include secrets. Fossel saves it only when this repository has no handoff, never replaces or clears one, and never runs the next step.",
    ].join("\n");
  } catch {
    return "";
  }
}
