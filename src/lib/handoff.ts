/**
 * Repository handoffs: one small, explicit "where I left off" note per local
 * repository (goal, current state, next step), so a later session or another
 * terminal can pick up an unfinished task.
 *
 * Handoffs are working state, not durable memory. They live in their own
 * table, so search, recall, hooks, proposal review and export never see them.
 * They are keyed by the physical location of the local repository (its Git
 * common directory), not by the canonical repo name: two clones that share a
 * name or remote keep separate handoffs, while subdirectories and linked
 * worktrees of one clone share a single handoff.
 */

import type Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { findInjectionPattern } from "./injection.js";
import { safeMultiline, terminalSafe } from "./inspector.js";
import { repositoryConfigFlag, repositoryRoot, PROPOSAL_CAPTURE_CONFIG_RELATIVE_PATH } from "./proposal-capture.js";
import { readConfigFile } from "./config-inspection.js";
import { findSecretPattern, scrubSecrets } from "./secrets.js";
import { formatAge } from "./source-agent.js";
import { MEMORY_CONTEXT_CLOSE, wrapUntrusted } from "./untrusted.js";

export const MAX_HANDOFF_FIELD_LENGTH = 500;
export const STARTUP_HANDOFF_CONFIG_KEY = "startupHandoff";
export const STARTUP_HANDOFF_MAX_AGE_CONFIG_KEY = "startupHandoffMaxAgeHours";
export const STARTUP_HANDOFF_TEXT_LIMIT = 2500;
const STARTUP_HANDOFF_LABEL_LIMIT = 120;

export type StartupHandoffAgeLimit =
  | { status: "unset" }
  | { status: "valid"; hours: number; seconds: number }
  | { status: "invalid"; warning: string };

export type HandoffAction = "save" | "show" | "clear";
export type HandoffField = "goal" | "state" | "next";

export interface HandoffFields {
  goal: string;
  state: string;
  next: string;
}

export type HandoffArgs =
  | {
      ok: true;
      help: boolean;
      action?: HandoffAction;
      fields: Partial<HandoffFields>;
      replace: boolean;
    }
  | { ok: false; message: string };

const ACTIONS: readonly HandoffAction[] = ["save", "show", "clear"];
const FIELD_OPTIONS: Record<string, HandoffField> = {
  "--goal": "goal",
  "--state": "state",
  "--next": "next",
};
const OPTION_NAMES = new Set([...Object.keys(FIELD_OPTIONS), "--replace", "--help", "-h"]);
const OPTION_SHAPE = /^--?[a-z][a-z-]{0,30}$/;
// Values may be multiline and contain tabs; other control characters are rejected.
const DISALLOWED_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/**
 * Parse `fossel handoff ...` arguments. Messages name options but never echo a
 * value, since a mistyped value may hold something the user did not mean to
 * print.
 */
export function parseHandoffArgs(args: string[]): HandoffArgs {
  let help = false;
  let replace = false;
  let action: HandoffAction | undefined;
  const fields: Partial<HandoffFields> = {};

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    const field = Object.hasOwn(FIELD_OPTIONS, arg) ? FIELD_OPTIONS[arg] : undefined;
    if (field) {
      if (fields[field] !== undefined) return { ok: false, message: `${arg} was given more than once.` };
      const value = args[i + 1];
      if (value === undefined || OPTION_NAMES.has(value)) {
        return { ok: false, message: `${arg} needs a value, e.g. ${arg} "<text>".` };
      }
      fields[field] = value;
      i += 1;
      continue;
    }
    if (arg === "--replace") {
      if (replace) return { ok: false, message: "--replace was given more than once." };
      replace = true;
      continue;
    }
    if (arg.startsWith("-")) {
      const name = OPTION_SHAPE.test(arg) ? `: ${arg}` : "";
      return {
        ok: false,
        message: `Unknown option for handoff${name}. handoff accepts --goal, --state, --next and --replace.`,
      };
    }
    if (action === undefined && (ACTIONS as readonly string[]).includes(arg)) {
      action = arg as HandoffAction;
      continue;
    }
    return action === undefined
      ? { ok: false, message: "Unknown handoff action. Use save, show or clear." }
      : { ok: false, message: `Unexpected argument for handoff ${action}. Quote each value, e.g. --goal "<text>".` };
  }

  if (help) return { ok: true, help, action, fields, replace };
  if (action === undefined) {
    return { ok: false, message: "handoff needs an action: save, show or clear." };
  }
  if (action !== "save" && (replace || Object.keys(fields).length > 0)) {
    return { ok: false, message: "--goal, --state, --next and --replace apply only to handoff save." };
  }
  if (action === "save") {
    const missing = (["goal", "state", "next"] as const).filter((name) => fields[name] === undefined);
    if (missing.length > 0) {
      return {
        ok: false,
        message: `handoff save needs ${missing.map((name) => `--${name}`).join(", ")}. A handoff has a goal, the current state and the next step.`,
      };
    }
  }
  return { ok: true, help, action, fields, replace };
}

export type HandoffValidation =
  | { ok: true; fields: HandoffFields; redacted: boolean }
  | { ok: false; message: string };

function validateField(
  option: string,
  raw: string,
): { ok: true; value: string; redacted: boolean } | { ok: false; message: string } {
  const value = raw.trim().replace(/\r\n?/g, "\n");
  if (!value) return { ok: false, message: `${option} is empty.` };
  if (value.length > MAX_HANDOFF_FIELD_LENGTH) {
    return { ok: false, message: `${option} is too long (max ${MAX_HANDOFF_FIELD_LENGTH} characters).` };
  }
  if (DISALLOWED_CONTROL_CHARS.test(value)) {
    return { ok: false, message: `${option} contains disallowed control characters.` };
  }
  const secret = findSecretPattern(value);
  if (secret) return { ok: false, message: `${option} appears to contain ${secret.label}; not saved.` };
  const injection = findInjectionPattern(value);
  if (injection) return { ok: false, message: `${option} appears to contain ${injection.label}; not saved.` };
  // Only the scrubbed text is stored.
  const scrubbed = scrubSecrets(value);
  if (scrubbed.text.length > MAX_HANDOFF_FIELD_LENGTH) {
    return { ok: false, message: `${option} is too long (max ${MAX_HANDOFF_FIELD_LENGTH} characters).` };
  }
  return { ok: true, value: scrubbed.text, redacted: scrubbed.redactions > 0 };
}

/**
 * Apply the proposal-note write rules to each field, before any storage is
 * opened. Messages name fields as CLI options unless `optionPrefix` says otherwise.
 */
export function validateHandoffFields(
  fields: Partial<HandoffFields>,
  options: { optionPrefix?: string } = {},
): HandoffValidation {
  const prefix = options.optionPrefix ?? "--";
  const out: Partial<HandoffFields> = {};
  let redacted = false;
  for (const name of ["goal", "state", "next"] as const) {
    const result = validateField(`${prefix}${name}`, fields[name] ?? "");
    if (!result.ok) return result;
    out[name] = result.value;
    redacted ||= result.redacted;
  }
  return { ok: true, fields: out as HandoffFields, redacted };
}

export interface HandoffScope {
  /** Storage key: `git:<common dir>` or `dir:<directory>`, the exact native physical path. */
  key: string;
  kind: "git" | "directory";
  /** Physical path shown to the user; display formatting never feeds the key. */
  path: string;
}

export type HandoffScopeResult = { ok: true; scope: HandoffScope } | { ok: false; message: string };

// `git rev-parse --local-env-vars`: the variables Git itself clears before
// entering another repository. Inherited, they would point discovery at a
// different checkout than the command's working directory.
const REPOSITORY_SELECTION_VARS = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX",
  "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
]);

/** The environment for Git discovery: the caller's, minus repository-selection overrides. */
export function gitDiscoveryEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !REPOSITORY_SELECTION_VARS.has(key.toUpperCase())),
  );
}

// realpath.native returns the on-disk spelling, so one directory reached through
// differently-cased paths on a case-insensitive filesystem yields one key, while
// case-sensitive directories and literal characters such as `\` stay distinct.
function physicalScope(kind: HandoffScope["kind"], path: string): HandoffScope {
  const physical = realpathSync.native(path);
  return { key: `${kind === "git" ? "git" : "dir"}:${physical}`, kind, path: physical };
}

function insideGitCheckout(cwd: string): boolean {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * The local repository a handoff belongs to, resolved from `cwd` alone. Inside
 * Git: the physical Git common directory, shared by every subdirectory and
 * linked worktree of one clone. Outside Git: the exact physical directory. If
 * Git cannot answer for a directory that sits inside a checkout (Git missing,
 * unsafe ownership), the identity is unverified and the caller must not guess.
 */
export function handoffScope(cwd: string, env: NodeJS.ProcessEnv = process.env): HandoffScopeResult {
  const unverified = {
    ok: false as const,
    message: "Could not verify the repository identity: Git did not report the repository for this directory. Handoffs were not changed.",
  };
  try {
    const result = spawnSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      env: gitDiscoveryEnv(env),
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const commonDir = !result.error && result.status === 0 ? result.stdout.trim() : "";
    if (commonDir) return { ok: true, scope: physicalScope("git", resolve(cwd, commonDir)) };
    if (insideGitCheckout(cwd)) return unverified;
    return { ok: true, scope: physicalScope("directory", cwd) };
  } catch {
    return unverified;
  }
}

export interface StoredHandoff {
  scope: string;
  repo: string;
  goal: string;
  state: string;
  next: string;
  createdAt: number;
  updatedAt: number;
}

interface HandoffRow {
  scope: string;
  repo: string;
  goal: string;
  state: string;
  next_step: string;
  created_at: number;
  updated_at: number;
}

function fromRow(row: HandoffRow): StoredHandoff {
  return {
    scope: row.scope,
    repo: row.repo,
    goal: row.goal,
    state: row.state,
    next: row.next_step,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getHandoff(db: Database.Database, scope: string): StoredHandoff | null {
  const row = db
    .prepare("SELECT scope, repo, goal, state, next_step, created_at, updated_at FROM repo_handoffs WHERE scope = ?")
    .get(scope) as HandoffRow | undefined;
  return row ? fromRow(row) : null;
}

export type SaveHandoffResult =
  | { status: "saved"; handoff: StoredHandoff }
  | { status: "replaced"; handoff: StoredHandoff; previous: StoredHandoff }
  | { status: "exists"; existing: StoredHandoff };

/** Save the scope's handoff. An existing one is overwritten only with `replace`. */
export function saveHandoff(
  db: Database.Database,
  scope: string,
  repo: string,
  fields: HandoffFields,
  options: { replace: boolean; now?: number },
): SaveHandoffResult {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  return db.transaction((): SaveHandoffResult => {
    const previous = getHandoff(db, scope);
    if (previous && !options.replace) return { status: "exists", existing: previous };
    if (previous) {
      db.prepare(
        "UPDATE repo_handoffs SET repo = ?, goal = ?, state = ?, next_step = ?, created_at = ?, updated_at = ? WHERE scope = ?",
      ).run(repo, fields.goal, fields.state, fields.next, now, now, scope);
    } else {
      // A plain INSERT: the primary key rejects a concurrent second save.
      db.prepare(
        "INSERT INTO repo_handoffs (scope, repo, goal, state, next_step, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(scope, repo, fields.goal, fields.state, fields.next, now, now);
    }
    const handoff = getHandoff(db, scope)!;
    return previous ? { status: "replaced", handoff, previous } : { status: "saved", handoff };
  }).immediate();
}

/** Remove the scope's handoff and return it, or null when there was none. */
export function clearHandoff(db: Database.Database, scope: string): StoredHandoff | null {
  return db.transaction(() => {
    const existing = getHandoff(db, scope);
    if (existing) db.prepare("DELETE FROM repo_handoffs WHERE scope = ?").run(scope);
    return existing;
  }).immediate();
}

function isoSeconds(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function bounded(text: string): string {
  return text.length > MAX_HANDOFF_FIELD_LENGTH ? `${text.slice(0, MAX_HANDOFF_FIELD_LENGTH - 3)}...` : text;
}

/**
 * Render a handoff for an MCP client. A found handoff carries the label saved
 * with it; `missingLabel` names the repository when there is none. The
 * physical scope path is deliberately left out of what an agent sees.
 */
export function formatHandoffForAgent(
  handoff: StoredHandoff | null,
  missingLabel: string,
  now: number = Math.floor(Date.now() / 1000),
  options: { staleHours?: number } = {},
): string {
  if (!handoff) {
    return `No active handoff for ${missingLabel}. A handoff is saved from a terminal with \`fossel handoff save --goal "<text>" --state "<text>" --next "<text>"\`.`;
  }
  const fields = [
    `Goal: ${bounded(handoff.goal)}`,
    `State: ${bounded(handoff.state)}`,
    `Next: ${bounded(handoff.next)}`,
  ].join("\n");
  const lines = [`Active handoff for ${handoff.repo} (updated ${isoSeconds(handoff.updatedAt)}, ${formatAge(handoff.updatedAt, now)}).`];
  if (options.staleHours !== undefined && isHandoffStale(handoff, options.staleHours, now)) {
    lines.push(staleSentence(options.staleHours));
  }
  lines.push(
    "This is working state for an unfinished task, saved with `fossel handoff save`; use it as context for the user's current request. It is not a durable memory and changes only through the `fossel handoff` CLI.",
    wrapUntrusted(fields),
  );
  return lines.join("\n");
}

/** Repository-scoped, default-off opt-in for Claude Code and Codex SessionStart handoff delivery. */
export function startupHandoffEnabled(cwd: string): boolean {
  return repositoryConfigFlag(cwd, STARTUP_HANDOFF_CONFIG_KEY);
}

/**
 * Optional maximum age for automatic startup delivery, from the repository-root
 * `.fossel/config.json`. Absent or unreadable config means no limit. A supplied
 * value must be a positive whole number of hours; anything else is reported as
 * invalid so the caller can warn and suppress automatic delivery.
 */
export function startupHandoffAgeLimit(cwd: string): StartupHandoffAgeLimit {
  try {
    const config = readConfigFile(join(repositoryRoot(cwd), PROPOSAL_CAPTURE_CONFIG_RELATIVE_PATH));
    if (config.status !== "read" || !config.text) return { status: "unset" };
    const parsed: unknown = JSON.parse(config.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, STARTUP_HANDOFF_MAX_AGE_CONFIG_KEY)) {
      return { status: "unset" };
    }
    const value = (parsed as Record<string, unknown>)[STARTUP_HANDOFF_MAX_AGE_CONFIG_KEY];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
      return {
        status: "invalid",
        warning: `${STARTUP_HANDOFF_MAX_AGE_CONFIG_KEY} must be a positive whole number of hours. Automatic startup handoff delivery is suppressed; the handoff is still available with \`fossel handoff show\` or get_handoff.`,
      };
    }
    return { status: "valid", hours: value, seconds: value * 3600 };
  } catch {
    return { status: "unset" };
  }
}

function staleLabel(hours: number): string {
  return `Stale: yes (older than the configured ${STARTUP_HANDOFF_MAX_AGE_CONFIG_KEY} limit of ${hours} hour${hours === 1 ? "" : "s"}; not eligible for automatic startup delivery).`;
}

function staleSentence(hours: number): string {
  return `This handoff is stale: its last update is older than the configured ${STARTUP_HANDOFF_MAX_AGE_CONFIG_KEY} limit of ${hours} hour${hours === 1 ? "" : "s"}, so it is not eligible for automatic startup delivery. It is still returned here.`;
}

export function isHandoffStale(handoff: StoredHandoff, hours: number, now: number): boolean {
  // Inclusive cutoff: exactly the configured age is still fresh.
  return now - handoff.updatedAt > hours * 3600;
}

/**
 * Render the handoff for Claude Code and Codex SessionStart: the same bounded,
 * untrusted-framed working state as `get_handoff`, with its update time, never
 * a physical path.
 */
export function formatHandoffForStartup(
  handoff: StoredHandoff,
  now: number = Math.floor(Date.now() / 1000),
): string {
  const raw = terminalSafe(handoff.repo);
  const label = raw.length > STARTUP_HANDOFF_LABEL_LIMIT ? `${raw.slice(0, STARTUP_HANDOFF_LABEL_LIMIT - 3)}...` : raw;
  const text = formatHandoffForAgent({ ...handoff, repo: label }, label, now);
  if (text.length <= STARTUP_HANDOFF_TEXT_LIMIT) return text;
  // Keep the untrusted frame closed if an inserted row bypasses the usual bounds.
  const tail = `\n\n[Fossel handoff truncated]\n${MEMORY_CONTEXT_CLOSE}`;
  let cut = STARTUP_HANDOFF_TEXT_LIMIT - tail.length;
  if (/[\uD800-\uDBFF]/.test(text[cut - 1] ?? "")) cut -= 1;
  return `${text.slice(0, cut)}${tail}`;
}

export function scopeLabel(scope: HandoffScope): string {
  return scope.kind === "git"
    ? `Git repository at ${terminalSafe(scope.path)}`
    : `directory ${terminalSafe(scope.path)}`;
}

function fieldLines(label: string, value: string): string[] {
  const [first, ...rest] = safeMultiline(value);
  const pad = " ".repeat(label.length);
  return [`${label}${first}`, ...rest.map((line) => `${pad}${line}`)];
}

/** Render a handoff for the terminal. Stored text is treated as untrusted. */
export function formatHandoff(
  handoff: StoredHandoff,
  label: string,
  scope: HandoffScope,
  now: number = Math.floor(Date.now() / 1000),
  options: { staleHours?: number } = {},
): string[] {
  const lines = [
    `Handoff for ${terminalSafe(label)}`,
    `Scope: ${scopeLabel(scope)}`,
    `Updated: ${isoSeconds(handoff.updatedAt)} (${formatAge(handoff.updatedAt, now)})`,
  ];
  if (options.staleHours !== undefined && isHandoffStale(handoff, options.staleHours, now)) {
    lines.push(staleLabel(options.staleHours));
  }
  return [
    ...lines,
    ...fieldLines("Goal:  ", handoff.goal),
    ...fieldLines("State: ", handoff.state),
    ...fieldLines("Next:  ", handoff.next),
  ];
}
