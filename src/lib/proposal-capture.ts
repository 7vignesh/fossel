import type Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readConfigFile } from "./config-inspection.js";
import { loadHookState, saveHookState, type HookSessionState } from "./hook-state.js";
import { proposalContentKey, submitPendingProposal } from "./proposals.js";
import { resolveRepo } from "./repo.js";

export const PROPOSAL_CAPTURE_CONFIG_RELATIVE_PATH = ".fossel/config.json";
export const MAX_STOP_MESSAGE_LENGTH = 128 * 1024;
export const MAX_PROPOSAL_BLOCK_LENGTH = 16 * 1024;
export const MAX_SESSION_CAPTURE_KEYS = 64;

export interface StopProposalCaptureRequest {
  candidate: Record<string, unknown>;
  sessionId: string;
  checkoutCwd: string;
  stateDir: string | undefined;
  sourceClient: "claude-code" | "codex";
  captureKey: string;
}

export type StopProposalCaptureOutcome =
  | { status: "stored" | "existing" }
  | { status: "skipped" | "rejected" | "failed" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validCheckoutDirectory(path: string): boolean {
  if (!path || path.includes("\0") || !isAbsolute(path)) return false;
  try {
    if (!statSync(path).isDirectory()) return false;
    accessSync(path, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function repositoryRoot(cwd: string): string {
  try {
    const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const root = result.status === 0 ? result.stdout.trim() : "";
    if (root && isAbsolute(root)) return root;
  } catch {
    // Fall back to the validated checkout directory for non-Git workspaces.
  }
  return cwd;
}

/** Repository-scoped, default-off opt-in from <repo root>/.fossel/config.json. */
export function proposalCaptureEnabled(checkoutCwd: string): boolean {
  try {
    if (!validCheckoutDirectory(checkoutCwd)) return false;
    const root = repositoryRoot(checkoutCwd);
    const config = readConfigFile(join(root, PROPOSAL_CAPTURE_CONFIG_RELATIVE_PATH));
    if (config.status !== "read" || !config.text) return false;
    const parsed: unknown = JSON.parse(config.text);
    return isPlainObject(parsed) && parsed.captureProposals === true;
  } catch {
    return false;
  }
}

/**
 * Extract at most one top-level, standalone ```fossel-memory fenced JSON
 * object. Quoted, indented, nested, multiple, malformed, unclosed or oversized
 * candidates are ignored.
 */
export function extractStopProposalCandidate(message: unknown): Record<string, unknown> | null {
  if (typeof message !== "string" || message.length === 0 || message.length > MAX_STOP_MESSAGE_LENGTH) {
    return null;
  }
  const lines = message.split(/\r\n|\n|\r/);
  let fence:
    | { char: "`" | "~"; ticks: number; proposal: boolean; body: string[]; size: number }
    | null = null;
  let candidateBody: string | null = null;

  for (const line of lines) {
    if (fence) {
      if (fence.proposal) {
        if (line === "```") {
          candidateBody = fence.body.join("\n");
          fence = null;
          continue;
        }
        if (fence.size + line.length + 1 > MAX_PROPOSAL_BLOCK_LENGTH) return null;
        fence.size += line.length + 1;
        fence.body.push(line);
        continue;
      }
      const close = new RegExp(`^${fence.char === "`" ? "`" : "~"}{${fence.ticks},}[ \\t]*$`);
      if (close.test(line)) {
        fence = null;
      }
      continue;
    }

    const backtick = /^(`{3,})(.*)$/.exec(line);
    if (backtick) {
      const ticks = backtick[1].length;
      const info = backtick[2].trim();
      if (info === "fossel-memory") {
        if (line !== "```fossel-memory" || candidateBody !== null) return null;
        fence = { char: "`", ticks: 3, proposal: true, body: [], size: 0 };
      } else {
        if (/(?:^|\s)fossel-memory(?:\s|$)/.test(info)) return null;
        fence = { char: "`", ticks, proposal: false, body: [], size: 0 };
      }
      continue;
    }
    const tilde = /^(~{3,})(.*)$/.exec(line);
    if (tilde) {
      fence = { char: "~", ticks: tilde[1].length, proposal: false, body: [], size: 0 };
    }
  }

  if (fence?.proposal || candidateBody === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateBody);
  } catch {
    return null;
  }
  return isPlainObject(parsed) ? parsed : null;
}

function captureKeys(state: HookSessionState): string[] {
  return Array.isArray(state.proposalCaptureKeys)
    ? state.proposalCaptureKeys.filter(
        (key): key is string => typeof key === "string" && /^[0-9a-f]{64}$/.test(key),
      )
    : [];
}

/**
 * Validate all filesystem/session prerequisites for Stop proposal capture
 * without opening the database or writing state.
 */
export function prepareStopProposalCapture(options: {
  client: string;
  payload: Record<string, unknown>;
  cwd: string;
  stateDir?: string;
}): StopProposalCaptureRequest | null {
  const { client, payload, cwd, stateDir } = options;
  if (client !== "claude" && client !== "codex") return null;
  const sessionId = payload.session_id;
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.includes("\0")) {
    return null;
  }
  const checkoutCwd = payload.cwd;
  if (
    typeof checkoutCwd !== "string" ||
    checkoutCwd !== cwd ||
    !validCheckoutDirectory(checkoutCwd)
  ) {
    return null;
  }
  const candidate = extractStopProposalCandidate(payload.last_assistant_message);
  if (!candidate || typeof candidate.note !== "string" || !candidate.note.trim()) return null;
  if (!proposalCaptureEnabled(checkoutCwd)) return null;

  const state = loadHookState(sessionId, checkoutCwd, stateDir);
  if (!state) return null;
  const captureKey = proposalContentKey(candidate.note);
  if (captureKeys(state).includes(captureKey)) return null;

  return {
    candidate,
    sessionId,
    checkoutCwd,
    stateDir,
    sourceClient: client === "claude" ? "claude-code" : "codex",
    captureKey,
  };
}

/**
 * Claim the replay key in session state, then queue the candidate through the
 * pending proposal store. The state claim is rolled back if storage throws or
 * the candidate is rejected.
 */
function rollbackCaptureClaim(request: StopProposalCaptureRequest): void {
  try {
    const current = loadHookState(request.sessionId, request.checkoutCwd, request.stateDir);
    if (!current) return;
    const keys = captureKeys(current).filter((key) => key !== request.captureKey);
    const restored: HookSessionState = { ...current };
    if (keys.length > 0) restored.proposalCaptureKeys = keys;
    else delete restored.proposalCaptureKeys;
    saveHookState(restored, request.stateDir);
  } catch {
    // Best-effort rollback only; storage failure already fails open.
  }
}

export function commitStopProposalCapture(
  db: Database.Database,
  request: StopProposalCaptureRequest,
): StopProposalCaptureOutcome {
  let claimed = false;
  try {
    const current = loadHookState(request.sessionId, request.checkoutCwd, request.stateDir);
    if (!current) return { status: "failed" };
    const keys = captureKeys(current);
    if (keys.includes(request.captureKey)) return { status: "skipped" };
    const next: HookSessionState = {
      ...current,
      proposalCaptureKeys: [...keys, request.captureKey].slice(-MAX_SESSION_CAPTURE_KEYS),
    };
    if (!saveHookState(next, request.stateDir)) return { status: "failed" };
    claimed = true;

    const repo = resolveRepo(request.checkoutCwd, db).canonical;
    const result = submitPendingProposal(db, request.candidate, {
      repo,
      sourceClient: request.sourceClient,
    });
    if (result.status === "rejected") {
      rollbackCaptureClaim(request);
      claimed = false;
      return { status: "rejected" };
    }
    return { status: result.status };
  } catch {
    if (claimed) rollbackCaptureClaim(request);
    return { status: "failed" };
  }
}
