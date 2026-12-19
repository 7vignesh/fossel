import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GitSnapshot } from "./git.js";

/**
 * Per-session hook state. Hooks are separate short-lived processes, so the
 * gates (first-prompt recall, one Stop nudge) need a small on-disk record.
 * Files live outside the memory DB so a hook never contends with an MCP write.
 */
export interface HookSessionState {
  version: 1;
  sessionId: string;
  cwd: string;
  startedAt: number;
  promptRecallDone: boolean;
  shownMemoryIds: number[];
  stopNudgeFired: boolean;
  /** Cursor captures the prompt in beforeSubmitPrompt and injects on the next
   * postToolUse, because beforeSubmitPrompt cannot add context. */
  pendingPrompt?: string;
  pendingPromptAt?: number;
  /** Taken only on a real SessionStart, for clients with a Stop reminder.
   * States without one (legacy, prompt-created, Cursor) never remind. */
  gitBaseline?: GitSnapshot;
  /** SHA-256 proposal dedupe keys already queued from Stop capture in this
   * session. Keeps same-session retries from re-queuing a decided proposal. */
  proposalCaptureKeys?: string[];
  /** SHA-256 keys of handoffs already captured from Stop in this session, so a
   * replayed Stop cannot recreate a handoff the user has since cleared. */
  handoffCaptureKeys?: string[];
  deploymentAnchor?: DeploymentRecallAnchor;
}

export interface DeploymentRecallAnchor {
  repo: string;
  memoryId: string;
  fingerprint: string;
  at: number;
}

/**
 * How long a captured Cursor prompt may wait for its postToolUse. The first tool
 * call of a turn normally follows within seconds, but it can be a long build or
 * test run; past this, the prompt belongs to work that has moved on.
 */
export const PENDING_PROMPT_TTL_SECONDS = 30 * 60;

/** The queued prompt, or undefined when it is missing, malformed, from the future or expired. */
export function freshPendingPrompt(
  state: HookSessionState,
  now: number,
): string | undefined {
  const { pendingPrompt, pendingPromptAt } = state;
  if (typeof pendingPrompt !== "string" || typeof pendingPromptAt !== "number") {
    return undefined;
  }
  const age = now - pendingPromptAt;
  return age >= 0 && age <= PENDING_PROMPT_TTL_SECONDS ? pendingPrompt : undefined;
}

/** Drop the queued prompt. Returns true when there was anything to drop. */
export function clearPendingPrompt(state: HookSessionState): boolean {
  const had = "pendingPrompt" in state || "pendingPromptAt" in state;
  delete state.pendingPrompt;
  delete state.pendingPromptAt;
  return had;
}

export function defaultHookStateDir(): string {
  const override = process.env.FOSSEL_HOOK_STATE_DIR?.trim();
  if (override) {
    return override;
  }
  return join(homedir(), ".fossel", "hook-state");
}

function statePath(sessionId: string, cwd: string, dir: string): string {
  const hash = createHash("sha256")
    .update(`${cwd}\u0000${sessionId}`)
    .digest("hex")
    .slice(0, 32);
  return join(dir, `${hash}.json`);
}

export function createHookState(
  sessionId: string,
  cwd: string,
  now: number,
): HookSessionState {
  return {
    version: 1,
    sessionId,
    cwd,
    startedAt: now,
    promptRecallDone: false,
    shownMemoryIds: [],
    stopNudgeFired: false,
  };
}

function isState(value: unknown): value is HookSessionState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const state = value as Partial<HookSessionState>;
  return (
    state.version === 1 &&
    typeof state.sessionId === "string" &&
    typeof state.cwd === "string" &&
    typeof state.startedAt === "number" &&
    typeof state.promptRecallDone === "boolean" &&
    Array.isArray(state.shownMemoryIds) &&
    state.shownMemoryIds.every((id) => typeof id === "number") &&
    typeof state.stopNudgeFired === "boolean"
  );
}

/** Load state for this session, or null when missing/corrupt/stale. */
export function loadHookState(
  sessionId: string,
  cwd: string,
  dir: string = defaultHookStateDir(),
): HookSessionState | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(statePath(sessionId, cwd, dir), "utf8"),
    );
    if (!isState(parsed) || parsed.sessionId !== sessionId || parsed.cwd !== cwd) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Persist state. Failure is non-fatal: hooks always fail open. */
export function saveHookState(
  state: HookSessionState,
  dir: string = defaultHookStateDir(),
): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      statePath(state.sessionId, state.cwd, dir),
      JSON.stringify(state),
      "utf8",
    );
    return true;
  } catch {
    return false;
  }
}
