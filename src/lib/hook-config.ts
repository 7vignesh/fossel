import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { codexHome } from "./mcp-config.js";
import { codexHookEvent } from "./codex-hook.js";
import { mergeHookAvailability, readConfigFile, type ClientConfigInspection, type HookAvailability } from "./config-inspection.js";
import {
  inspectPiExtension,
  installPiExtension,
  piExtensionPath,
  uninstallPiExtension,
} from "./pi-extension.js";

export type HookClient = "claude" | "cursor" | "kiro" | "codex" | "pi";

export interface HookInstallOptions {
  cwd: string;
  /** Home directory for --global installs. Defaults to os.homedir(). */
  homeDir?: string;
  global?: boolean;
  /** Client filter. Empty/undefined keeps the original three clients; Codex and Pi are opt-in. */
  clients?: HookClient[];
  /** Remove the generated Pi extension instead of installing (only `pi` is supported). */
  uninstall?: boolean;
  /** Override the command prefix (used by tests). */
  command?: string;
  env?: NodeJS.ProcessEnv;
}

export interface HookInstallResult {
  written: string[];
  removed: string[];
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
  ["postToolUseFailure", "cursor:postToolUseFailure"],
  ["afterAgentResponse", "cursor:afterAgentResponse"],
  ["stop", "cursor:stop"],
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

function fosselHookArgument(command: string, windows = process.platform === "win32"): string | undefined {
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
  return args.length === 2 && args[0] === "hook" ? args[1] : undefined;
}

function codexCommandEvent(command: string, windows = process.platform === "win32"): string | undefined {
  const argument = fosselHookArgument(command, windows);
  return argument ? codexHookEvent(argument) ?? undefined : undefined;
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

const HOOK_LABELS: Record<HookClient, string> = { claude: "Claude Code", cursor: "Cursor", kiro: "Kiro", codex: "Codex", pi: "Pi" };
const EXPECTED_HOOK_EVENTS: Record<HookClient, readonly string[]> = {
  claude: CLAUDE_EVENTS.map(([event]) => event),
  cursor: CURSOR_EVENTS.map(([event]) => event),
  kiro: KIRO_EVENTS.map(([, event]) => event),
  codex: CODEX_EVENTS,
  pi: ["session_start", "before_agent_start", "agent_before_settle"],
};

function inspectHookFile(path: string, client: HookClient): Pick<ClientConfigInspection, "status" | "identity" | "reason" | "events" | "missingEvents" | "possibleEvents" | "eventPlatforms"> {
  const file = readConfigFile(path);
  if (file.status !== "read") return { status: file.status, reason: file.reason, identity: file.identity };
  const expected = EXPECTED_HOOK_EVENTS[client];
  let root: unknown;
  try { root = JSON.parse(file.text!); }
  catch { return { status: "malformed", reason: "invalid JSON", identity: file.identity }; }
  if (!isObject(root)) return { status: "malformed", reason: "invalid hook configuration object", identity: file.identity };
  const counts = new Map<string, number>(); const possible = new Set<string>();
  const platforms: Record<string, HookAvailability> = {};
  let uncertain = false;
  const registeredEvent = (argument: string | undefined) => {
    if (!argument) return undefined;
    if (client === "codex") return codexHookEvent(argument) ?? undefined;
    const colon = argument.indexOf(":");
    if (colon > 0 && argument.slice(0, colon).toLowerCase() !== client) return undefined;
    const event = colon > 0 ? argument.slice(colon + 1) : argument;
    return expected.find(name => name.toLowerCase() === event.toLowerCase());
  };
  const collect = (event: string, handler: unknown, group: Record<string, unknown> = {}) => {
    if (!isObject(handler) || typeof handler.command !== "string") { uncertain = true; return; }
    const primary = registeredEvent(fosselHookArgument(handler.command));
    const windows = handler.commandWindows === undefined ? primary
      : typeof handler.commandWindows === "string" ? registeredEvent(fosselHookArgument(handler.commandWindows, true)) : undefined;
    if (!primary && !windows) {
      const text = handler.command.toLowerCase();
      if (text.includes(`${client}:`) && /\bfossel\b/.test(text) && /\bhook\b/.test(text)) uncertain = true;
      return;
    }
    if (primary !== event && windows !== event) { uncertain = true; return; }
    if ([handler, group].some(value =>
      (value.enabled !== undefined && typeof value.enabled !== "boolean") || (value.disabled !== undefined && typeof value.disabled !== "boolean")) ||
      (handler.async !== undefined && typeof handler.async !== "boolean") ||
      (handler.timeout !== undefined && (typeof handler.timeout !== "number" || !Number.isFinite(handler.timeout) || handler.timeout < 0))) {
      uncertain = true; return;
    }
    if (handler.enabled === false || handler.disabled === true || group.enabled === false || group.disabled === true) { uncertain = true; return; }
    // The primary command runs on every platform unless a Codex commandWindows override changes that.
    const platform: HookAvailability = client !== "codex" ? "all"
      : primary !== event ? "windows"
      : windows === event ? "all" : "non-windows";
    if (handler.async === true ||
        (group.matcher !== undefined && group.matcher !== "" && group.matcher !== "*" && (client !== "codex" || event === "SessionStart")) ||
        (client !== "codex" && windows !== primary) ||
        platform !== "all") {
      uncertain = true;
      possible.add(event);
      platforms[event] = mergeHookAvailability(platforms[event], platform);
      return;
    }
    counts.set(event, (counts.get(event) ?? 0) + 1);
    platforms[event] = mergeHookAvailability(platforms[event], platform);
  };
  let malformed = false;
  if (client === "kiro") {
    if (!Array.isArray(root.hooks)) malformed = root.hooks !== undefined;
    else for (const entry of root.hooks) {
      if (!isObject(entry) || typeof entry.trigger !== "string" || !isObject(entry.action)) { malformed = true; break; }
      if (expected.includes(entry.trigger) && entry.action.type === "command") collect(entry.trigger, { ...entry.action, enabled: entry.enabled });
    }
    if (root.hooks !== undefined && root.version !== "v1") uncertain = true;
  } else if (client === "cursor") {
    if (!isObject(root.hooks)) malformed = root.hooks !== undefined;
    else for (const event of expected) {
      const entries = root.hooks[event]; if (entries === undefined) continue;
      if (!Array.isArray(entries)) { malformed = true; break; }
      for (const entry of entries) collect(event, entry);
    }
    if (root.hooks !== undefined && root.version !== 1) uncertain = true;
  } else {
    if (!isObject(root.hooks)) malformed = root.hooks !== undefined;
    else {
      if (client === "codex" && codexConfigError(root.hooks)) malformed = true;
      for (const event of expected) {
        const groups = root.hooks[event]; if (groups === undefined) continue;
        if (!Array.isArray(groups)) { malformed = true; break; }
        for (const group of groups) {
          if (!isObject(group) || !Array.isArray(group.hooks) || (group.matcher !== undefined && typeof group.matcher !== "string")) { malformed = true; break; }
          for (const handler of group.hooks) {
            if (isObject(handler) && handler.type !== "command") continue;
            collect(event, handler, group);
          }
        }
      }
    }
  }
  if (malformed) return { status: "malformed", reason: "invalid hook groups or handler fields", identity: file.identity };
  const hooksDisabled = client === "claude" && root.disableAllHooks === true;
  const invalidDisable = client === "claude" && root.disableAllHooks !== undefined && typeof root.disableAllHooks !== "boolean";
  if ((root.enabled !== undefined && typeof root.enabled !== "boolean") || (root.disabled !== undefined && typeof root.disabled !== "boolean")) {
    counts.clear(); possible.clear(); for (const key of Object.keys(platforms)) delete platforms[key]; uncertain = true;
  }
  if (root.enabled === false || root.disabled === true) {
    counts.clear(); possible.clear(); for (const key of Object.keys(platforms)) delete platforms[key]; uncertain = true;
  }
  const events = expected.filter(event => counts.has(event));
  if ([...counts.values()].some(count => count > 1)) uncertain = true;
  const missingEvents = expected.filter(event => !counts.has(event));
  if (hooksDisabled) return { status: "disabled", events, missingEvents, possibleEvents: [...possible], eventPlatforms: platforms,
    identity: file.identity, reason: "this scope sets disableAllHooks=true; configured handlers are unavailable" };
  if (invalidDisable) uncertain = true;
  const status = uncertain ? "uncertain" : events.length === expected.length ? "complete" : events.length ? "partial" : "missing-entry";
  return { status, events, missingEvents, possibleEvents: [...possible], eventPlatforms: platforms, identity: file.identity,
    ...(invalidDisable ? { reason: "invalid disableAllHooks setting; hook availability not established" }
      : uncertain ? { reason: "restricted, disabled, ambiguous or incompatible registration; execution not established" } : {}) };
}

export function inspectHookConfigs(options: { cwd: string; homeDir?: string; env?: NodeJS.ProcessEnv }): ClientConfigInspection[] {
  const home = options.homeDir ?? homedir(); const env = options.env ?? process.env;
  return (["claude", "codex", "cursor", "kiro", "pi"] as const).flatMap(client => (["project", "user"] as const).map(scope => {
    const root = scope === "project" ? options.cwd : home;
    const path = client === "pi"
      ? piExtensionPath({ cwd: options.cwd, homeDir: home, env, global: scope === "user" })
      : client === "codex" ? join(scope === "user" ? codexHome(home, env) : join(root, ".codex"), "hooks.json")
      : client === "claude" ? join(root, ".claude", "settings.json")
      : client === "cursor" ? join(root, ".cursor", "hooks.json") : join(root, ".kiro", "hooks", "fossel.json");
    const inspected = client === "pi" ? inspectPiExtension(path) : inspectHookFile(path, client);
    return { client, label: HOOK_LABELS[client], scope, path, ...inspected };
  }));
}

/**
 * Install or merge Fossel's hook entries for the selected clients.
 *
 * Workspace installs target .claude/settings.json, .cursor/hooks.json and
 * .kiro/hooks/fossel.json. Global installs target the same paths under the
 * user's home directory. Existing unrelated hooks/settings are preserved;
 * malformed JSON is skipped with a warning. Cursor gets the documented
 * lifecycle events (startup, prompt, tool success/failure, assistant response
 * and stop); behavior stays opt-in or silent where documented. Opt-in Codex installs standalone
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
  const removed: string[] = [];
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
      } else if (client === "pi") {
        if (options.uninstall) {
          const result = uninstallPiExtension({
            cwd: options.cwd,
            homeDir: options.homeDir,
            global: options.global,
            env,
          });
          if (result.status === "removed") removed.push(result.path);
          else if (result.status === "skipped" && result.message) warnings.push(result.message);
        } else {
          const result = installPiExtension(resolved.command, {
            cwd: options.cwd,
            homeDir: options.homeDir,
            global: options.global,
            env,
          });
          if (result.status === "written") written.push(result.path);
          else if (result.status === "skipped" && result.message) warnings.push(result.message);
        }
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

  if (options.uninstall) {
    const unsupported = clients.filter((client) => client !== "pi");
    if (unsupported.length > 0) {
      warnings.push(`Uninstall currently supports the generated Pi extension only; left ${unsupported.join(", ")} configuration unchanged. Remove other client hook entries manually as documented.`);
    }
  }
  if (clients.includes("codex") && !options.command) {
    warnings.push("Codex hooks require a Fossel runtime supporting codex-prefixed events; generated configuration does not verify the runtime version. An older PATH or npx release may not support them; verify with the locally built CLI during development.");
  }
  return {
    written,
    removed,
    warnings,
    command: resolved.command,
    usedNpx: resolved.usedNpx,
  };
}