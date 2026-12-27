import type Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { MAX_CONFIG_FILE_BYTES, readConfigFile } from "./config-inspection.js";
import { validCheckoutDirectory } from "./git-discovery.js";
import { loadHookState, updateHookState, MAX_SESSION_PROPOSAL_KEYS, type HookSessionState } from "./hook-state.js";
import { proposalContentKey, submitPendingProposal } from "./proposals.js";
import { getMemoryLifecycleRecord, type MemoryIdInput } from "./memory.js";
import { resolveRepo } from "./repo.js";
import {
  policyAllowsBookkeeping,
  policyAllowsProposals,
  resolveWritePolicy,
} from "./write-policy.js";

export { validCheckoutDirectory } from "./git-discovery.js";

export const PROPOSAL_CAPTURE_CONFIG_RELATIVE_PATH = ".fossel/config.json";
export const MAX_STOP_MESSAGE_LENGTH = 128 * 1024;
export const MAX_PROPOSAL_BLOCK_LENGTH = 16 * 1024;
export const MAX_SESSION_CAPTURE_KEYS = MAX_SESSION_PROPOSAL_KEYS;

export interface StopProposalCaptureRequest {
  candidate: Record<string, unknown>;
  sessionId: string;
  checkoutCwd: string;
  stateDir: string | undefined;
  sourceClient: "claude-code" | "codex" | "pi" | "cursor";
  captureKey: string;
}

export type StopProposalCaptureOutcome =
  | { status: "stored" | "existing" }
  | { status: "skipped" | "rejected" | "failed" };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function repositoryRoot(cwd: string): string {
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

export type RepositoryConfigOptIns = Partial<
  Record<
    "captureProposals" | "topicRecall" | "startupHandoff" | "captureHandoffs" | "decisionTraces",
    true
  >
>;

/** All existing supported repository-level agentic capabilities, enabled by `fossel init --agentic`. */
export const AGENTIC_REPOSITORY_OPT_INS: RepositoryConfigOptIns = {
  captureProposals: true,
  topicRecall: true,
  startupHandoff: true,
  captureHandoffs: true,
};

export type RepositoryConfigResult =
  | { status: "written"; path: string }
  | { status: "unchanged"; path: string }
  | { status: "skipped"; path: string; message: string };

function serializeRepositoryConfig(value: Record<string, unknown>): string | null {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  return Buffer.byteLength(text, "utf8") <= MAX_CONFIG_FILE_BYTES ? text : null;
}

function configTooLarge(path: string): RepositoryConfigResult {
  return {
    status: "skipped",
    path,
    message: `${path} would exceed the ${MAX_CONFIG_FILE_BYTES / 1024} KiB config limit after merge; left unchanged.`,
  };
}

function writeRepositoryConfig(path: string, text: string, mode: number): void {
  const temp = `${path}.fossel-${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, text, { encoding: "utf8", flag: "wx", mode });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * Write/merge repository-root opt-ins together. Preserves unrelated config
 * keys and refuses to overwrite malformed, non-regular or symlinked files.
 */
export function installRepositoryConfig(cwd: string, optIns: RepositoryConfigOptIns): RepositoryConfigResult {
  const root = repositoryRoot(cwd);
  const path = join(root, PROPOSAL_CAPTURE_CONFIG_RELATIVE_PATH);
  const configDir = dirname(path);
  try {
    const parent = lstatSync(configDir);
    if (parent.isSymbolicLink() || !parent.isDirectory()) {
      return { status: "skipped", path, message: `${configDir} is not a regular directory; left unchanged.` };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { status: "skipped", path, message: `${configDir} could not be inspected; left unchanged.` };
    }
  }
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { status: "skipped", path, message: `${path} could not be inspected; left unchanged.` };
    }
  }
  if (entry) {
    if (entry.isSymbolicLink()) {
      return { status: "skipped", path, message: `${path} is a symbolic link; left unchanged.` };
    }
    if (!entry.isFile()) {
      return { status: "skipped", path, message: `${path} is not a regular file; left unchanged.` };
    }
    const read = readConfigFile(path);
    if (read.status !== "read" || !read.text) {
      return { status: "skipped", path, message: `${path} could not be read; left unchanged.` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      return { status: "skipped", path, message: `${path} is not valid JSON; left unchanged.` };
    }
    if (!isPlainObject(parsed)) {
      return { status: "skipped", path, message: `${path} must contain a JSON object; left unchanged.` };
    }
    if (Object.keys(optIns).every((key) => parsed[key] === true)) {
      return { status: "unchanged", path };
    }
    const merged = serializeRepositoryConfig({ ...parsed, ...optIns });
    if (merged === null) return configTooLarge(path);
    try {
      writeRepositoryConfig(path, merged, (entry.mode & 0o777) || 0o600);
    } catch {
      return { status: "skipped", path, message: `${path} could not be written; left unchanged.` };
    }
    return { status: "written", path };
  }
  const created = serializeRepositoryConfig(optIns);
  if (created === null) return configTooLarge(path);
  try {
    writeRepositoryConfig(path, created, 0o600);
  } catch {
    return { status: "skipped", path, message: `${path} could not be written; left unchanged.` };
  }
  return { status: "written", path };
}

/**
 * Canonical correction-target identity for replay keys. Numeric row ids and
 * stable legacy ids that resolve to the same memory share one key; unresolved
 * references keep a raw form so invalid candidates still replay consistently.
 */
export function canonicalCorrectionTargetKey(
  db: Database.Database | undefined,
  rawTarget: MemoryIdInput | undefined,
): string | undefined {
  if (rawTarget === undefined) return undefined;
  if (db) {
    const record = getMemoryLifecycleRecord(db, rawTarget);
    if (record) return `stable:${record.id}`;
  }
  return `raw:${typeof rawTarget === "number" ? rawTarget : rawTarget.trim()}`;
}

/** Literal `true` for one key in <repo root>/.fossel/config.json; anything else is off. */
export function repositoryConfigFlag(checkoutCwd: string, key: string): boolean {
  try {
    if (!validCheckoutDirectory(checkoutCwd)) return false;
    let root: string;
    try {
      lstatSync(join(checkoutCwd, ".git"));
      root = checkoutCwd;
    } catch {
      root = repositoryRoot(checkoutCwd);
    }
    const config = readConfigFile(join(root, PROPOSAL_CAPTURE_CONFIG_RELATIVE_PATH));
    if (config.status !== "read" || !config.text) return false;
    const parsed: unknown = JSON.parse(config.text);
    return isPlainObject(parsed) && parsed[key] === true;
  } catch {
    return false;
  }
}

/** Repository-scoped, default-off opt-in from <repo root>/.fossel/config.json. */
export function proposalCaptureEnabled(checkoutCwd: string): boolean {
  return repositoryConfigFlag(checkoutCwd, "captureProposals");
}

/** Guidance appended to a capture-enabled Stop reminder. */
export function stopKiroProposalGuidance(mode: "direct" | "reviewed" = "direct"): string {
  return [
    "Kiro CLI automatic Stop-hook proposal capture is unavailable because Kiro's Stop event payload has no assistant final message; Fossel does not read transcripts or invent assistant text.",
    mode === "reviewed"
      ? 'Repository write policy is "reviewed": direct MCP memory writes are refused. If the MCP `propose_memory` tool is available, queue durable facts or corrections for review in `fossel inspect`; if it is unavailable, skip capture and let the user add them with the local `fossel` CLI.'
      : "If the MCP `propose_memory` tool is available, queue durable facts or corrections for review in `fossel inspect`; if the MCP `remember` tool is available, you may use it as usual for durable facts. When neither tool is available, skip capture and let the user add them with the local `fossel` CLI.",
    "Do not emit an uncaptured fenced marker block: Kiro CLI Stop hooks cannot capture it. Type, tags and corrections are optional; never include secrets. If this was one-off task work, progress, a plan or has nothing durable to save, skip it.",
  ].join("\n");
}

export function stopProposalGuidance(mode: "direct" | "reviewed" = "direct"): string {
  return [
    "Proposal capture is enabled for this repository. If this work established a durable repo fact (a convention, decision, correction, non-obvious root cause/fix or constraint likely to matter again), propose one for explicit user review in `fossel inspect`:",
    mode === "reviewed"
      ? 'Repository write policy is "reviewed": direct MCP memory writes are refused. Use the MCP `propose_memory` tool when it is available; when it is unavailable (for example a hooks-only session), include exactly one standalone block at column 0 in your final message (opening fence line: three backticks followed immediately by fossel-memory; closing line: three backticks):'
      : "If the MCP `remember` tool is available, use it as usual; when it is unavailable (for example a hooks-only session), include exactly one standalone block at column 0 in your final message (opening fence line: three backticks followed immediately by fossel-memory; closing line: three backticks):",
    "```fossel-memory",
    '{"note": "One self-contained fact with the reason and relevant file paths.", "type": "convention", "tags": ["topic"]}',
    "```",
    'If the fact corrects an existing live memory and you know its memory id, include "supersedes_id": <id> alongside "note" in the same block; Fossel queues an explicit correction for review showing the complete original and proposed replacement.',
    "Type and tags are optional; never include secrets. If this was one-off task work, progress, a plan or has nothing durable to save, skip it: say it was one-off if useful and emit no fossel-memory block.",
  ].join("\n");
}

/**
 * Extract at most one top-level, standalone fenced JSON object whose opening
 * line is exactly three backticks and `marker`, at column 0. Ordinary Markdown
 * fences indented 0-3 spaces hide nested examples, including other markers.
 * Quoted, indented, nested, multiple, malformed, unclosed or oversized
 * candidates are ignored.
 */
export function extractStopFence(
  message: unknown,
  marker: string,
): { body: string; value: Record<string, unknown> } | null {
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
      const close = new RegExp(`^ {0,3}${fence.char === "`" ? "`" : "~"}{${fence.ticks},}[ \\t]*$`);
      if (close.test(line)) {
        fence = null;
      }
      continue;
    }

    const opening = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening) {
      const indent = opening[1].length;
      const fenceRun = opening[2];
      const char = fenceRun[0] as "`" | "~";
      const ticks = fenceRun.length;
      const info = opening[3].trim();
      if (info === marker) {
        if (
          indent !== 0 ||
          char !== "`" ||
          ticks !== 3 ||
          line !== `\`\`\`${marker}` ||
          candidateBody !== null
        ) {
          return null;
        }
        fence = { char: "`", ticks: 3, proposal: true, body: [], size: 0 };
      } else {
        if (info.split(/\s+/).includes(marker)) return null;
        fence = { char, ticks, proposal: false, body: [], size: 0 };
      }
    }
  }

  if (fence?.proposal || candidateBody === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateBody);
  } catch {
    return null;
  }
  return isPlainObject(parsed) ? { body: candidateBody, value: parsed } : null;
}

/** The single standalone ```fossel-memory proposal candidate, if any. */
export function extractStopProposalCandidate(message: unknown): Record<string, unknown> | null {
  return extractStopFence(message, "fossel-memory")?.value ?? null;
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
  db?: Database.Database;
}): StopProposalCaptureRequest | null {
  const { client, payload, cwd, stateDir, db } = options;
  if (client !== "claude" && client !== "codex" && client !== "pi" && client !== "cursor") return null;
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
  if (!policyAllowsProposals(resolveWritePolicy(checkoutCwd))) return null;

  const state = loadHookState(sessionId, checkoutCwd, stateDir);
  if (!state) return null;
  const rawTarget = candidate.supersedes_id;
  const captureTarget =
    typeof rawTarget === "number" || typeof rawTarget === "string" ? rawTarget : undefined;
  const captureKey = proposalContentKey(
    candidate.note,
    canonicalCorrectionTargetKey(db, captureTarget),
  );
  if (captureKeys(state).includes(captureKey)) return null;

  return {
    candidate,
    sessionId,
    checkoutCwd,
    stateDir,
    sourceClient: client === "claude" ? "claude-code" : client === "pi" ? "pi" : client === "cursor" ? "cursor" : "codex",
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
    updateHookState(request.sessionId, request.checkoutCwd, request.stateDir, (current) => {
      const keys = captureKeys(current).filter((key) => key !== request.captureKey);
      const restored: HookSessionState = { ...current };
      if (keys.length > 0) restored.proposalCaptureKeys = keys;
      else delete restored.proposalCaptureKeys;
      return { state: restored, result: true };
    });
  } catch {
    // Best-effort rollback only; storage failure already fails open.
  }
}

export function commitStopProposalCapture(
  db: Database.Database,
  request: StopProposalCaptureRequest,
): StopProposalCaptureOutcome {
  const policy = resolveWritePolicy(request.checkoutCwd);
  if (!policyAllowsProposals(policy)) return { status: "skipped" };
  let claimed = false;
  try {
    const claim = updateHookState(request.sessionId, request.checkoutCwd, request.stateDir, (current) => {
      const keys = captureKeys(current);
      if (keys.includes(request.captureKey)) return { state: null, result: "skipped" as const };
      return {
        state: { ...current, proposalCaptureKeys: [...keys, request.captureKey].slice(-MAX_SESSION_CAPTURE_KEYS) },
        result: "claimed" as const,
      };
    });
    if (claim === null) return { status: "failed" };
    if (claim === "skipped") return { status: "skipped" };
    claimed = true;

    const repo = resolveRepo(request.checkoutCwd, db, {
      persistAliases: policyAllowsBookkeeping(policy),
    }).canonical;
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
