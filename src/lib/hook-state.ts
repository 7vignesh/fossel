import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  /** Monotonic count of substantive user prompts; no prompt text is stored. */
  taskSeq?: number;
  /** Unix seconds of the latest substantive prompt, for task-scoped activity. */
  taskStartedAt?: number;
  /** Task sequence that already delivered a Stop reminder. */
  lastReminderTaskSeq?: number;
  /** Bounded number of Stop reminders emitted in a capture-enabled session. */
  reminderCount?: number;
  /** Task sequence that already produced a successful capture. */
  capturedTaskSeq?: number;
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

/** Most recent handoff replay keys kept per session; see handoff-capture.ts. */
export const MAX_SESSION_HANDOFF_KEYS = 32;
/** Most recent proposal replay keys kept per session; see proposal-capture.ts. */
export const MAX_SESSION_PROPOSAL_KEYS = 64;
/** Total Stop reminders a capture-enabled session may receive across tasks. */
export const MAX_CAPTURE_STOP_REMINDERS = 3;
const MAX_TASK_SEQUENCE = 10_000;

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function readTaskSeq(state: HookSessionState): number {
  return Math.min(nonNegativeInt(state.taskSeq) ?? 0, MAX_TASK_SEQUENCE);
}

export function readTaskStartedAt(state: HookSessionState): number | undefined {
  return nonNegativeInt(state.taskStartedAt);
}

export function readLastReminderTaskSeq(state: HookSessionState): number | undefined {
  return nonNegativeInt(state.lastReminderTaskSeq);
}

export function readReminderCount(state: HookSessionState): number {
  return nonNegativeInt(state.reminderCount) ?? 0;
}

export function readCapturedTaskSeq(state: HookSessionState): number | undefined {
  return nonNegativeInt(state.capturedTaskSeq);
}

/** Advance the content-free task counter on a substantive user prompt. */
export function recordSubstantiveTask(state: HookSessionState, now: number): number {
  const next = Math.min(readTaskSeq(state) + 1, MAX_TASK_SEQUENCE);
  state.taskSeq = next;
  state.taskStartedAt = now;
  return next;
}

// A writer holds the lock only for one small read and rename, so a lock older
// than this belongs to a crashed process and may be broken.
const LOCK_STALE_MS = 2000;
const LOCK_WAIT_MS = 3000;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));

function parseState(path: string, sessionId: string, cwd: string): HookSessionState | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isState(parsed) || parsed.sessionId !== sessionId || parsed.cwd !== cwd) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Load state for this session, or null when missing/corrupt/stale. */
export function loadHookState(
  sessionId: string,
  cwd: string,
  dir: string = defaultHookStateDir(),
): HookSessionState | null {
  return parseState(statePath(sessionId, cwd, dir), sessionId, cwd);
}

function validKeys(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((key): key is string => typeof key === "string" && /^[0-9a-f]{64}$/.test(key))
    : [];
}

/** Run `fn` while holding the per-session lock file; null when it cannot be taken. */
function withStateLock<T>(path: string, fn: () => T): T | null {
  const lock = `${path}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
      } catch {
        // Released between the open and the stat; retry.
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

// Write to a unique temp file and rename it over the state, so a reader never
// sees a torn file. Windows can briefly refuse the rename while another
// process has the old file open, so it is retried a few times.
function writeAtomically(path: string, text: string): void {
  // A read-only state file stays read-only: the rename must not bypass it.
  try {
    accessSync(path, constants.W_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { encoding: "utf8", flag: "wx" });
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(temp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
        Atomics.wait(sleepCell, 0, 0, 20);
      }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * Persist state. Failure is non-fatal: hooks always fail open. Handoff replay
 * keys already on disk are kept, so a writer holding an older copy of the
 * state (another hook process, or a session reset) cannot drop a key that a
 * concurrent Stop recorded.
 */
export function saveHookState(
  state: HookSessionState,
  dir: string = defaultHookStateDir(),
): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    const path = statePath(state.sessionId, state.cwd, dir);
    return withStateLock(path, () => {
      const onDiskState = parseState(path, state.sessionId, state.cwd);
      const onDiskHandoff = validKeys(onDiskState?.handoffCaptureKeys);
      const onDiskProposal = validKeys(onDiskState?.proposalCaptureKeys);
      const mergedHandoff = [...new Set([...onDiskHandoff, ...validKeys(state.handoffCaptureKeys)])].slice(-MAX_SESSION_HANDOFF_KEYS);
      const mergedProposal = [...new Set([...onDiskProposal, ...validKeys(state.proposalCaptureKeys)])].slice(-MAX_SESSION_PROPOSAL_KEYS);
      const next: HookSessionState = { ...state };
      if (mergedHandoff.length > 0) next.handoffCaptureKeys = mergedHandoff;
      else delete next.handoffCaptureKeys;
      if (mergedProposal.length > 0) next.proposalCaptureKeys = mergedProposal;
      else delete next.proposalCaptureKeys;
      writeAtomically(path, JSON.stringify(next));
      return true;
    }) ?? false;
  } catch {
    return false;
  }
}

/**
 * Locked read-modify-write of one session's state. `update` receives the
 * current state and returns the exact state to write, or null to write
 * nothing; the result is null when there is no valid state or the lock or
 * write fails.
 */
export function updateHookState<T>(
  sessionId: string,
  cwd: string,
  dir: string | undefined,
  update: (current: HookSessionState) => { state: HookSessionState | null; result: T },
): T | null {
  try {
    const stateDir = dir ?? defaultHookStateDir();
    mkdirSync(stateDir, { recursive: true });
    const path = statePath(sessionId, cwd, stateDir);
    const outcome = withStateLock(path, () => {
      const current = parseState(path, sessionId, cwd);
      if (!current) return null;
      const { state, result } = update(current);
      if (state) writeAtomically(path, JSON.stringify(state));
      return { result };
    });
    return outcome ? outcome.result : null;
  } catch {
    return null;
  }
}
