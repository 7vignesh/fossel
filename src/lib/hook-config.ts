import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { codexHome } from "./mcp-config.js";
import { codexHookEvent } from "./codex-hook.js";

export type HookClient = "claude" | "cursor" | "kiro" | "codex";

export interface HookInstallOptions {
  cwd: string;
  /** Home directory for --global installs. Defaults to os.homedir(). */
  homeDir?: string;
  global?: boolean;
  /** Client filter. Empty/undefined keeps the original three clients; Codex is opt-in. */
  clients?: HookClient[];
  /** Override the command prefix (used by tests). */
  command?: string;
  env?: NodeJS.ProcessEnv;
}

export interface HookInstallResult {
  written: string[];
  warnings: string[];
  /** The command prefix actually installed. */
  command: string;
  usedNpx: boolean;
}

type JsonObject = Record<string, unknown>;

const ALL_CLIENTS: HookClient[] = ["claude", "cursor", "kiro"];

const CLAUDE_EVENTS: Array<[event: string, arg: string]> = [
  ["SessionStart", "claude:SessionStart"],
  ["UserPromptSubmit", "claude:UserPromptSubmit"],
  ["Stop", "claude:Stop"],
];

const CURSOR_EVENTS: Array<[event: string, arg: string]> = [
  ["sessionStart", "cursor:sessionStart"],
  ["beforeSubmitPrompt", "cursor:beforeSubmitPrompt"],
  ["postToolUse", "cursor:postToolUse"],
];

const KIRO_EVENTS: Array<[name: string, trigger: string, arg: string]> = [
  ["fossel-session-start", "SessionStart", "kiro:SessionStart"],
  ["fossel-prompt-recall", "UserPromptSubmit", "kiro:UserPromptSubmit"],
  ["fossel-stop-nudge", "Stop", "kiro:Stop"],
];

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFosselHookCommand(command: string): boolean {
  return /\bfossel\s+hook\b/.test(command);
}

function readJson(
  path: string,
): { ok: true; value: JsonObject } | { ok: false; reason: string } {
  if (!existsSync(path)) {
    return { ok: true, value: {} };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isObject(parsed)) {
      return { ok: false, reason: "top-level JSON is not an object" };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }
}

function writeJson(path: string, value: JsonObject): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function isFosselOnPath(env: NodeJS.ProcessEnv): boolean {
  const command = process.platform === "win32" ? "where" : "which";
  try {
    const result = spawnSync(command, ["fossel"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 3000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** Resolve the command prefix, preferring a global install over npx. */
export function resolveHookCommand(
  env: NodeJS.ProcessEnv = process.env,
): { command: string; usedNpx: boolean } {
  if (isFosselOnPath(env)) {
    return { command: "fossel", usedNpx: false };
  }
  return { command: "npx -y fossel", usedNpx: true };
}

function claudeEntryHasFossel(entry: unknown): boolean {
  if (!isObject(entry) || !Array.isArray(entry.hooks)) {
    return false;
  }
  return entry.hooks.some(
    (hook) =>
      isObject(hook) &&
      typeof hook.command === "string" &&
      isFosselHookCommand(hook.command),
  );
}

function cursorEntryHasFossel(entry: unknown): boolean {
  return (
    isObject(entry) &&
    typeof entry.command === "string" &&
    isFosselHookCommand(entry.command)
  );
}

function kiroEntryIsFossel(entry: unknown): boolean {
  if (!isObject(entry)) {
    return false;
  }
  if (typeof entry.name === "string" && entry.name.startsWith("fossel-")) {
    return true;
  }
  const action = isObject(entry.action) ? entry.action : null;
  return (
    action !== null &&
    typeof action.command === "string" &&
    isFosselHookCommand(action.command)
  );
}

function mergeClaude(
  path: string,
  command: string,
  warnings: string[],
): boolean {
  const read = readJson(path);
  if (!read.ok) {
    warnings.push(`${path}: ${read.reason}; skipped`);
    return false;
  }
  const root = read.value;
  if (root.hooks !== undefined && !isObject(root.hooks)) {
    warnings.push(`${path}: "hooks" is not an object; skipped`);
    return false;
  }
  const hooks: JsonObject = isObject(root.hooks) ? root.hooks : {};
  let changed = false;

  for (const [event, arg] of CLAUDE_EVENTS) {
    const existing = hooks[event];
    if (existing !== undefined && !Array.isArray(existing)) {
      warnings.push(`${path}: hooks.${event} is not an array; skipped`);
      continue;
    }
    const entries = Array.isArray(existing) ? [...existing] : [];
    if (entries.some(claudeEntryHasFossel)) {
      continue;
    }
    entries.push({
      hooks: [{ type: "command", command: `${command} hook ${arg}` }],
    });
    hooks[event] = entries;
    changed = true;
  }

  if (!changed) {
    return false;
  }
  root.hooks = hooks;
  writeJson(path, root);
  return true;
}

function mergeCursor(
  path: string,
  command: string,
  warnings: string[],
): boolean {
  const read = readJson(path);
  if (!read.ok) {
    warnings.push(`${path}: ${read.reason}; skipped`);
    return false;
  }
  const root = read.value;
  if (root.hooks !== undefined && !isObject(root.hooks)) {
    warnings.push(`${path}: "hooks" is not an object; skipped`);
    return false;
  }
  const hooks: JsonObject = isObject(root.hooks) ? root.hooks : {};
  let changed = false;

  if (root.version !== 1) {
    root.version = 1;
    changed = true;
  }

  for (const [event, arg] of CURSOR_EVENTS) {
    const existing = hooks[event];
    if (existing !== undefined && !Array.isArray(existing)) {
      warnings.push(`${path}: hooks.${event} is not an array; skipped`);
      continue;
    }
    const entries = Array.isArray(existing) ? [...existing] : [];
    if (entries.some(cursorEntryHasFossel)) {
      continue;
    }
    entries.push({ command: `${command} hook ${arg}` });
    hooks[event] = entries;
    changed = true;
  }

  if (!changed) {
    return false;
  }
  root.hooks = hooks;
  writeJson(path, root);
  return true;
}

function mergeKiro(
  path: string,
  command: string,
  warnings: string[],
): boolean {
  const read = readJson(path);
  if (!read.ok) {
    warnings.push(`${path}: ${read.reason}; skipped`);
    return false;
  }
  const root = read.value;
  if (root.hooks !== undefined && !Array.isArray(root.hooks)) {
    warnings.push(`${path}: "hooks" is not an array; skipped`);
    return false;
  }

  const existing = Array.isArray(root.hooks) ? root.hooks : [];
  const firstFosselIndex = existing.findIndex((entry) => kiroEntryIsFossel(entry));
  const preserved = existing.filter((entry) => !kiroEntryIsFossel(entry));
  const ours = KIRO_EVENTS.map(([name, trigger, arg]) => ({
    name,
    trigger,
    action: { type: "command", command: `${command} hook ${arg}` },
    timeout: 60,
    enabled: true,
  }));
  // Keep unrelated entries in their original order and put our block where the
  // first Fossel entry already was (or append it on a fresh install).
  const insertAt =
    firstFosselIndex < 0
      ? preserved.length
      : Math.min(firstFosselIndex, preserved.length);
  const next = [
    ...preserved.slice(0, insertAt),
    ...ours,
    ...preserved.slice(insertAt),
  ];
  const changed =
    root.version !== "v1" ||
    JSON.stringify(existing) !== JSON.stringify(next);

  if (!changed) {
    return false;
  }
  root.version = "v1";
  root.hooks = next;
  writeJson(path, root);
  return true;
}

const CODEX_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop"] as const;

/** Only whole literal words: no expansions, escaping, compound commands or partial quoting. */
function literalCommandWords(command: string, windows: boolean): string[] | undefined {
  const word = /(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([\w.:@/-]+))(?:[ \t]+|$)/y;
  const text = command.trim();
  const words: string[] = [];
  while (word.lastIndex < text.length) {
    const match = word.exec(text);
    if (!match || (windows && match[2] !== undefined)) return undefined;
    const value = match[1] ?? match[2] ?? match[3];
    if (!/^[\w.:@/-]+$/.test(value)) return undefined;
    words.push(value);
  }
  return words;
}

function codexCommandEvent(command: string, windows = process.platform === "win32"): string | undefined {
  const words = literalCommandWords(command, windows);
  if (!words) return undefined;
  let args: string[];
  if (/^fossel(?:\.cmd|\.exe)?$/.test(words[0])) {
    args = words.slice(1);
  } else if (/^npx(?:\.cmd)?$/.test(words[0]) && ["-y", "--yes"].includes(words[1]) && /^fossel(?:@latest)?$/.test(words[2])) {
    args = words.slice(3);
  } else {
    return undefined;
  }
  return args.length === 2 && args[0] === "hook" ? codexHookEvent(args[1]) ?? undefined : undefined;
}

function mentionsCodexCommand(command: unknown): boolean {
  return typeof command === "string" && /\bfossel\b.*\bhook\b.*\bcodex:/is.test(command);
}

function codexHandlerError(handler: unknown): string | undefined {
  if (!isObject(handler)) return "handler must be an object";
  if (handler.type === "command") {
    if (typeof handler.command !== "string" || !handler.command.trim()) return "command must be a nonempty string";
  } else if (handler.type === "mcp_tool") {
    if (typeof handler.server !== "string") return "server must be a string";
    if (typeof handler.tool !== "string") return "tool must be a string";
    if (handler.input !== undefined && !isObject(handler.input)) return "input must be an object";
  } else {
    return "unsupported handler type";
  }
  for (const key of ["statusMessage", "commandWindows"]) {
    if (handler[key] !== undefined && typeof handler[key] !== "string") return `${key} must be a string`;
  }
  if (handler.async !== undefined && typeof handler.async !== "boolean") return "async must be a boolean";
  if (handler.onFailure !== undefined && handler.onFailure !== "continue" && handler.onFailure !== "block") {
    return "onFailure must be continue or block";
  }
  for (const key of ["timeout", "additionalContextLimit"]) {
    const value = handler[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return `${key} must be a nonnegative safe integer`;
    if (key === "additionalContextLimit" && handler.type === "mcp_tool" && (value < 1 || value > 10000)) {
      return "additionalContextLimit for mcp_tool must be between 1 and 10000";
    }
  }
  return undefined;
}

function codexConfigError(hooks: JsonObject): string | undefined {
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) return `${event}: matcher groups must be an array`;
    for (const group of groups) {
      if (!isObject(group)) return `${event}: matcher group must be an object`;
      if (group.matcher !== undefined && typeof group.matcher !== "string") return `${event}: matcher must be a string`;
      if (!Array.isArray(group.hooks) || group.hooks.length === 0) return `${event}: hooks must be a nonempty array`;
      for (const handler of group.hooks) {
        const error = codexHandlerError(handler);
        if (error) return `${event}: ${error}`;
      }
    }
  }
  return undefined;
}

/** Inspect the entry itself, including dangling links; inspection errors are never treated as absence. */
function codexFileEntry(path: string) {
  let entry;
  try {
    entry = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!entry.isFile()) throw new Error("not a regular file; symbolic links and other entry types are preserved");
  return entry;
}

/** Replace only after the full Codex merge is validated; other clients keep their existing writers. */
function writeCodexAtomic(path: string, value: JsonObject): void {
  const entry = codexFileEntry(path);
  if (entry) accessSync(path, constants.W_OK);
  const mode = entry ? entry.mode & 0o777 : 0o600;
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.fossel-${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode });
    chmodSync(temp, mode);
    codexFileEntry(path);
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function mergeCodex(path: string, command: string, warnings: string[]): boolean {
  const skip = (reason: string) => {
    warnings.push(`${path}: ${reason}; skipped Codex hooks. Review and resolve this file, then rerun init --hooks --codex.`);
    return false;
  };
  try {
    codexFileEntry(path);
    const read = readJson(path);
    if (!read.ok) return skip(read.reason);
    const root = read.value;
    if (root.hooks !== undefined && !isObject(root.hooks)) return skip('"hooks" is not an object');
    const hooks = isObject(root.hooks) ? root.hooks : {};
    const invalid = codexConfigError(hooks);
    if (invalid) return skip(invalid);
    const present = new Set<string>();
    for (const [event, groups] of Object.entries(hooks)) {
      for (const group of groups as JsonObject[]) {
        for (const handler of group.hooks as JsonObject[]) {
          if (handler.type !== "command") continue;
          const primary = codexCommandEvent(handler.command as string);
          const windows = typeof handler.commandWindows === "string" ? codexCommandEvent(handler.commandWindows, true) : primary;
          const mentionsCodex = [handler.command, handler.commandWindows].some(mentionsCodexCommand);
          if (!primary && !windows && !mentionsCodex) continue;
          if (!primary || windows !== primary || event !== primary || handler.async === true ||
              (primary === "SessionStart" && group.matcher !== undefined && group.matcher !== "" && group.matcher !== "*") || present.has(primary)) {
            return skip("ambiguous, restricted, asynchronous or duplicate Fossel Codex registration");
          }
          present.add(primary);
        }
      }
    }
    const missing = CODEX_EVENTS.filter((event) => !present.has(event));
    if (missing.length === 0) return false;
    for (const event of missing) {
      const groups = (hooks[event] ?? []) as JsonObject[];
      hooks[event] = [...groups, { hooks: [{ type: "command", command: `${command} hook codex:${event}` }] }];
    }
    root.hooks = hooks;
    writeCodexAtomic(path, root);
    return true;
  } catch (error) {
    return skip(error instanceof Error ? error.message : "configuration read/write failed");
  }
}

/**
 * Install or merge Fossel's hook entries for the selected clients.
 *
 * Workspace installs target .claude/settings.json, .cursor/hooks.json and
 * .kiro/hooks/fossel.json. Global installs target the same paths under the
 * user's home directory. Existing unrelated hooks/settings are preserved;
 * malformed JSON is skipped with a warning. Opt-in Codex installs standalone
 * .codex/hooks.json (CODEX_HOME/hooks.json for global), never inline TOML.
 */
export function installHookConfigs(
  options: HookInstallOptions,
): HookInstallResult {
  const env = options.env ?? process.env;
  const resolved = options.command
    ? { command: options.command, usedNpx: false }
    : resolveHookCommand(env);
  const root = options.global ? (options.homeDir ?? homedir()) : options.cwd;
  const clients = options.clients?.length
    ? [...new Set(options.clients)]
    : ALL_CLIENTS;

  const written: string[] = [];
  const warnings: string[] = [];

  for (const client of clients) {
    try {
      if (client === "claude") {
        const path = join(root, ".claude", "settings.json");
        if (mergeClaude(path, resolved.command, warnings)) {
          written.push(path);
        }
      } else if (client === "cursor") {
        const path = join(root, ".cursor", "hooks.json");
        if (mergeCursor(path, resolved.command, warnings)) {
          written.push(path);
        }
      } else if (client === "codex") {
        const path = options.global
          ? join(codexHome(root, env), "hooks.json")
          : join(root, ".codex", "hooks.json");
        if (mergeCodex(path, resolved.command, warnings)) written.push(path);
      } else {
        const path = join(root, ".kiro", "hooks", "fossel.json");
        if (mergeKiro(path, resolved.command, warnings)) {
          written.push(path);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`${client}: ${message}; skipped`);
    }
  }

  if (clients.includes("codex") && !options.command) {
    warnings.push("Codex hooks require a Fossel runtime supporting codex-prefixed events; generated configuration does not verify the runtime version. An older PATH or npx release may not support them; verify with the locally built CLI during development.");
  }
  return {
    written,
    warnings,
    command: resolved.command,
    usedNpx: resolved.usedNpx,
  };
}