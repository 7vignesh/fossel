import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readConfigFile, type ClientConfigInspection, type ConfigStatus } from "./config-inspection.js";
import { piAgentDir } from "./pi-extension.js";

/**
 * Register Fossel's stdio MCP server with the coding harnesses installed on
 * this machine.
 *
 * Only an absent `fossel` entry is ever added. An existing entry, whatever it
 * contains, is the user's and is left alone, so re-running init is a no-op.
 * Malformed files are skipped with a warning rather than rewritten.
 */

export type McpClient = "claude" | "codex" | "pi" | "cursor" | "kiro";

export const MCP_CLIENTS: McpClient[] = ["claude", "codex", "pi", "cursor", "kiro"];

const CLIENT_LABELS: Record<McpClient, string> = {
  claude: "Claude Code",
  codex: "Codex CLI",
  pi: "Pi",
  cursor: "Cursor",
  kiro: "Kiro",
};

export interface McpInstallOptions {
  cwd: string;
  homeDir?: string;
  /** User-level configs instead of project-level ones. */
  global?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Skip detection and write these clients (tests). */
  clients?: McpClient[];
  /** Clients the user named explicitly (for example `init --kiro`), added to detection. */
  explicitClients?: McpClient[];
}

export interface McpInstallResult {
  /** "Claude Code (/path/.mcp.json)" for each newly registered client. */
  registered: string[];
  /** Same format, for clients that already had a fossel entry. */
  present: string[];
  warnings: string[];
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function codexHome(home: string, env: NodeJS.ProcessEnv): string {
  return env.CODEX_HOME?.trim() || join(home, ".codex");
}

/** Harnesses with a user-level or project-level footprint. */
export function detectMcpClients(
  cwd: string,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { global?: boolean } = {},
): McpClient[] {
  const any = (...paths: string[]) => paths.some((path) => existsSync(path));
  const found: McpClient[] = [];
  if (any(join(home, ".claude.json"), join(home, ".claude"), join(cwd, ".claude"), join(cwd, ".mcp.json"))) {
    found.push("claude");
  }
  if (any(codexHome(home, env), join(cwd, ".codex"))) found.push("codex");
  if (any(piAgentDir(home, env), join(cwd, ".pi"))) found.push("pi");
  if (any(join(home, ".cursor"), join(cwd, ".cursor"))) found.push("cursor");
  // A project-level Kiro config needs a project `.kiro` directory: a user-level
  // ~/.kiro alone must not create `.kiro/settings/mcp.json` in every repository
  // where plain `init` runs. With --global the user-level footprint counts.
  const kiroFootprint = options.global ? [join(home, ".kiro"), join(cwd, ".kiro")] : [join(cwd, ".kiro")];
  if (any(...kiroFootprint)) found.push("kiro");
  return found;
}

export function mcpConfigPath(
  client: McpClient,
  options: { cwd: string; home: string; global?: boolean; env?: NodeJS.ProcessEnv },
): string {
  const { cwd, home, global } = options;
  switch (client) {
    case "claude":
      return global ? join(home, ".claude.json") : join(cwd, ".mcp.json");
    case "codex":
      return global
        ? join(codexHome(home, options.env ?? process.env), "config.toml")
        : join(cwd, ".codex", "config.toml");
    case "pi":
      return global ? join(piAgentDir(home, options.env ?? process.env), "mcp.json") : join(cwd, ".pi", "mcp.json");
    case "cursor":
      return global ? join(home, ".cursor", "mcp.json") : join(cwd, ".cursor", "mcp.json");
    case "kiro":
      return global ? join(home, ".kiro", "settings", "mcp.json") : join(cwd, ".kiro", "settings", "mcp.json");
  }
}

/**
 * The launch command for one client. Claude Code and Codex spawn without a
 * shell, so on Windows `npx` (really `npx.cmd`) needs a `cmd /c` wrapper.
 * Cursor, Pi and Kiro resolve `.cmd` shims themselves.
 */
export function serverCommand(
  client: McpClient,
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  const base = ["-y", "fossel"];
  if (platform === "win32" && (client === "claude" || client === "codex")) {
    return { command: "cmd", args: ["/c", "npx", ...base] };
  }
  return { command: "npx", args: base };
}

function jsonEntry(client: McpClient, platform: NodeJS.Platform): JsonObject {
  const { command, args } = serverCommand(client, platform);
  if (client === "claude") return { type: "stdio", command, args };
  if (client === "cursor") {
    // Cursor can start servers from the home directory; pin the workspace.
    return { command, args, env: { FOSSEL_WORKSPACE: "${workspaceFolder}" } };
  }
  return { command, args };
}

/** Write via a temp file and rename, so a crash never leaves half a config. */
function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.fossel-${process.pid}.tmp`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, path);
}

type MergeOutcome = "added" | "present" | "skipped";

function mergeJson(
  path: string,
  entry: JsonObject,
  warnings: string[],
): MergeOutcome {
  let root: JsonObject = {};
  if (existsSync(path)) {
    const text = readFileSync(path, "utf8");
    if (text.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        warnings.push(`${path}: invalid JSON; skipped`);
        return "skipped";
      }
      if (!isObject(parsed)) {
        warnings.push(`${path}: top-level JSON is not an object; skipped`);
        return "skipped";
      }
      root = parsed;
    }
  }
  if (root.mcpServers !== undefined && !isObject(root.mcpServers)) {
    warnings.push(`${path}: "mcpServers" is not an object; skipped`);
    return "skipped";
  }
  const servers: JsonObject = isObject(root.mcpServers) ? root.mcpServers : {};
  if (Object.hasOwn(servers, "fossel")) {
    return "present";
  }
  servers.fossel = entry;
  root.mcpServers = servers;
  writeAtomic(path, `${JSON.stringify(root, null, 2)}\n`);
  return "added";
}

const TOML_KEY = String.raw`(?:fossel|"fossel"|'fossel')`;

/**
 * True when the TOML text already defines `mcp_servers.fossel` in any of the
 * forms that would make appending a `[mcp_servers.fossel]` table a duplicate:
 * a table header (or sub-table), a key inside `[mcp_servers]`, or a dotted key.
 */
export function tomlHasFosselServer(text: string): boolean {
  const header = new RegExp(String.raw`^\s*\[\s*mcp_servers\s*\.\s*${TOML_KEY}\s*[\].]`);
  const dotted = new RegExp(String.raw`^\s*mcp_servers\s*\.\s*${TOML_KEY}\s*[=.]`);
  const inTable = new RegExp(String.raw`^\s*${TOML_KEY}\s*[=.]`);
  let table = "";
  for (const line of text.split(/\r?\n/)) {
    if (header.test(line)) return true;
    const tableMatch = /^\s*\[([^\]]*)\]/.exec(line);
    if (tableMatch) {
      table = tableMatch[1].replace(/\s+/g, "");
      continue;
    }
    if (table === "" && dotted.test(line)) return true;
    if (table === "mcp_servers" && inTable.test(line)) return true;
  }
  return false;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function renderCodexTable(platform: NodeJS.Platform = process.platform): string {
  const { command, args } = serverCommand("codex", platform);
  return [
    "[mcp_servers.fossel]",
    `command = ${tomlString(command)}`,
    `args = [${args.map(tomlString).join(", ")}]`,
  ].join("\n");
}

function mergeToml(path: string, platform: NodeJS.Platform): MergeOutcome {
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (tomlHasFosselServer(text)) {
    return "present";
  }
  const separator = !text ? "" : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  writeAtomic(path, `${text}${separator}${renderCodexTable(platform)}\n`);
  return "added";
}

interface Registration { status: ConfigStatus; reason?: string }

function mcpRegistration(value: unknown): Registration {
  if (!isObject(value)) return { status: "malformed", reason: "Fossel entry must be an object" };
  if ((value.command !== undefined && typeof value.command !== "string") ||
      (value.url !== undefined && typeof value.url !== "string") ||
      (value.args !== undefined && (!Array.isArray(value.args) || !value.args.every(arg => typeof arg === "string"))) ||
      (value.enabled !== undefined && typeof value.enabled !== "boolean") ||
      (value.disabled !== undefined && typeof value.disabled !== "boolean") ||
      (value.type !== undefined && typeof value.type !== "string") ||
      (value.env !== undefined && (!isObject(value.env) || !Object.values(value.env).every(v => typeof v === "string")))) {
    return { status: "malformed", reason: "invalid Fossel connection fields" };
  }
  if (value.type !== undefined && !["stdio", "http", "sse", "streamable-http"].includes(value.type as string)) return { status: "uncertain", reason: "unsupported MCP transport" };
  if (typeof value.url === "string" && value.url.trim()) {
    try { if (!["http:", "https:"].includes(new URL(value.url).protocol)) return { status: "malformed", reason: "invalid MCP URL" }; }
    catch { return { status: "malformed", reason: "invalid MCP URL" }; }
  }
  if (value.enabled === false || value.disabled === true) return { status: "partial", reason: "Fossel entry is disabled" };
  if ((typeof value.command === "string" && value.command.trim()) || (typeof value.url === "string" && value.url.trim())) {
    return { status: "complete" };
  }
  return { status: "partial", reason: "Fossel entry lacks a nonempty command or URL" };
}

/** Logical statements only: discard comments and multiline-string examples without treating them as sections. */
function tomlStatements(text: string): string[] | undefined {
  const lines: string[] = [];
  let current = "", quote = "", triple = false, depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (triple) {
        if (text.slice(i, i + 3) === quote.repeat(3)) { quote = ""; triple = false; i += 2; }
      } else {
        if (c === "\n" || c === "\r") return undefined;
        current += c;
        if (c === "\\" && quote === '"') { current += text[++i] ?? ""; }
        else if (c === quote) quote = "";
      }
    } else if (c === '"' || c === "'") {
      quote = c;
      triple = text.slice(i, i + 3) === c.repeat(3);
      if (triple) { current += '"__unsupported_multiline__"'; i += 2; }
      else current += c;
    } else if (c === "#") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (c === "\n" && depth === 0) {
      if (current.trim()) lines.push(current.trim()); current = "";
    } else {
      if (c === "[" || c === "{") depth++;
      if (c === "]" || c === "}") depth--;
      if (depth < 0) return undefined;
      current += c;
    }
  }
  if (quote || depth !== 0) return undefined;
  if (current.trim()) lines.push(current.trim());
  return lines;
}

function tomlKeys(text: string): string[] | undefined {
  if (!text || text.endsWith(".")) return undefined;
  const key = /(?:([\w-]+)|"([^"\\]*)"|'([^']*)')(?:\s*\.\s*|$)/y;
  const out: string[] = [];
  while (key.lastIndex < text.length) {
    const match = key.exec(text);
    if (!match) return undefined;
    out.push(match[1] ?? match[2] ?? match[3]);
  }
  return out;
}

function tomlParts(text: string): string[] {
  const parts: string[] = []; let part = "", quote = "", depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      part += c;
      if (c === "\\" && quote === '"') part += text[++i] ?? "";
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") { quote = c; part += c; }
    else if (c === "," && depth === 0) { parts.push(part.trim()); part = ""; }
    else { if (c === "[" || c === "{") depth++; if (c === "]" || c === "}") depth--; part += c; }
  }
  if (part.trim()) parts.push(part.trim());
  return parts;
}

function tomlConnectionValue(text: string): unknown {
  const value = text.trim();
  if (value.includes("__unsupported_multiline__")) return undefined;
  if (value.startsWith('"') && value.endsWith('"')) { try { return JSON.parse(value); } catch { return undefined; } }
  if (value.startsWith("'") && value.endsWith("'")) {
    const inner = value.slice(1, -1);
    // A literal string cannot contain its own delimiter, so adjacent literals are malformed, not one value.
    return inner.includes("'") ? undefined : inner;
  }
  if (value === "true" || value === "false") return value === "true";
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (value.startsWith("[") && value.endsWith("]")) return tomlParts(value.slice(1, -1)).map(part =>
    part.startsWith("[") || part.startsWith("{") ? undefined : tomlConnectionValue(part));
  return undefined;
}

/** Simple inline env maps only: the Codex schema requires string values. */
function tomlEnvFields(inline: string, env: JsonObject): "ok" | "malformed" | "uncertain" {
  const value = inline.trim();
  if (!value.startsWith("{") || !value.endsWith("}")) return "malformed";
  for (const part of tomlParts(value.slice(1, -1))) {
    const field = /^([\w-]+)\s*=\s*([\s\S]*)$/.exec(part);
    if (!field || Object.hasOwn(env, field[1])) return "uncertain";
    const fieldValue = tomlConnectionValue(field[2]);
    if (typeof fieldValue === "string") env[field[1]] = fieldValue;
    else if (fieldValue === undefined || typeof fieldValue === "object") return "uncertain";
    else return "malformed";
  }
  return "ok";
}

function inspectCodexToml(text: string): Registration {
  const lines = tomlStatements(text);
  if (!lines) return { status: "malformed", reason: "invalid TOML statement or unclosed string" };
  const values: JsonObject = {}; const env: JsonObject = {};
  let section: string[] = [], found = false, uncertain = false, arrayTable = false, envDefined = false;
  const tables = new Set<string>();
  const invalidEnv = (): Registration => ({ status: "malformed", reason: "invalid Fossel environment fields" });
  for (const line of lines) {
    if (line.startsWith("[")) {
      if (!line.endsWith("]")) return { status: "malformed", reason: "invalid TOML table" };
      if (line.startsWith("[[")) {
        const keys = tomlKeys(line.slice(2, -2).trim());
        if (keys?.[0] === "mcp_servers") return { status: "uncertain", reason: "MCP array-table syntax is unsupported" };
        // Dotted assignments belong to this array element, not the document root.
        arrayTable = true; section = []; continue;
      }
      const keys = tomlKeys(line.slice(1, -1).trim());
      if (!keys) return { status: "uncertain", reason: "unsupported TOML table syntax" };
      const table = JSON.stringify(keys);
      if (tables.has(table)) return { status: "malformed", reason: "duplicate TOML table" };
      tables.add(table);
      arrayTable = false;
      section = keys;
      if (keys[0] === "mcp_servers" && keys[1] === "fossel") {
        found = true;
        if (keys.length === 3 && keys[2] === "env") envDefined = true;
        else if (keys.length > 3 && keys[2] === "env") uncertain = true;
      }
      continue;
    }
    const assignment = /^(.+?)\s*=\s*([\s\S]*)$/.exec(line);
    if (!assignment) return { status: "malformed", reason: "invalid TOML assignment" };
    const keys = tomlKeys(assignment[1].trim());
    if (!keys) return { status: "uncertain", reason: "unsupported TOML key syntax" };
    const path = [...section, ...keys];
    if (arrayTable && path[0] === "mcp_servers") continue;
    if (path[0] !== "mcp_servers") continue;
    if (path.length === 1) { uncertain = true; continue; }
    if (path[1] !== "fossel") continue;
    found = true;
    if (path.length === 2) {
      const inline = assignment[2].trim();
      if (!inline.startsWith("{") || !inline.endsWith("}")) { uncertain = true; continue; }
      for (const part of tomlParts(inline.slice(1, -1))) {
        const field = /^([\w-]+)\s*=\s*([\s\S]*)$/.exec(part);
        if (!field) { uncertain = true; continue; }
        if (["command", "url", "args", "enabled", "disabled"].includes(field[1])) {
          const value = tomlConnectionValue(field[2]);
          if (value === undefined || Object.hasOwn(values, field[1])) uncertain = true;
          else values[field[1]] = value;
        } else if (field[1] === "env") {
          if (envDefined) { uncertain = true; continue; }
          const parsed = tomlEnvFields(field[2], env);
          if (parsed === "malformed") return invalidEnv();
          if (parsed === "uncertain") uncertain = true;
          else envDefined = true;
        }
      }
    } else if (path.length === 3 && path[2] === "env") {
      if (envDefined) { uncertain = true; continue; }
      const parsed = tomlEnvFields(assignment[2], env);
      if (parsed === "malformed") return invalidEnv();
      if (parsed === "uncertain") uncertain = true;
      else envDefined = true;
    } else if (path.length === 3 && ["command", "url", "args", "enabled", "disabled"].includes(path[2])) {
      const value = tomlConnectionValue(assignment[2]);
      if (value === undefined || Object.hasOwn(values, path[2])) uncertain = true;
      else values[path[2]] = value;
    } else if (path.length === 4 && path[2] === "env") {
      if (Object.hasOwn(env, path[3])) { uncertain = true; continue; }
      const value = tomlConnectionValue(assignment[2]);
      if (typeof value === "string") { env[path[3]] = value; envDefined = true; }
      else if (value === undefined || typeof value === "object") uncertain = true;
      else return invalidEnv();
    } else if (path.length > 4 && path[2] === "env") {
      uncertain = true;
    }
  }
  if (envDefined) values.env = env;
  if (uncertain) return { status: "uncertain", reason: "unsupported or conflicting TOML connection syntax" };
  return found ? mcpRegistration(values) : { status: "missing-entry" };
}

function inspectMcpFile(path: string, toml: boolean): Pick<ClientConfigInspection, "status" | "reason" | "identity"> {
  const file = readConfigFile(path);
  if (file.status !== "read") return { status: file.status, reason: file.reason, identity: file.identity };
  let registration: Registration;
  if (toml) registration = inspectCodexToml(file.text!);
  else {
    try {
      const root: unknown = JSON.parse(file.text!);
      if (!isObject(root) || (root.mcpServers !== undefined && !isObject(root.mcpServers))) registration = { status: "malformed", reason: "invalid MCP configuration object" };
      else registration = isObject(root.mcpServers) && Object.hasOwn(root.mcpServers, "fossel")
        ? mcpRegistration(root.mcpServers.fossel) : { status: "missing-entry" };
    } catch { registration = { status: "malformed", reason: "invalid JSON" }; }
  }
  return { ...registration, identity: file.identity };
}

export function inspectMcpConfigs(options: { cwd: string; homeDir?: string; env?: NodeJS.ProcessEnv }): ClientConfigInspection[] {
  const home = options.homeDir ?? homedir(); const env = options.env ?? process.env;
  const candidates = MCP_CLIENTS.flatMap(client => (["project", "user"] as const).map(scope => ({
    client, label: CLIENT_LABELS[client], scope,
    path: mcpConfigPath(client, { cwd: options.cwd, home, global: scope === "user", env }),
  })));
  const desktop = [join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json"), join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")];
  return [...candidates, ...desktop.map(path => ({ client: "claude-desktop", label: "Claude Desktop", scope: "user" as const, path }))]
    .map(config => ({ ...config, ...inspectMcpFile(config.path, config.client === "codex") }));
}

export interface McpConfigStatus {
  /** "Claude Code", "Cursor", ..., or "Claude Desktop". */
  label: string;
  path: string;
  /** True when the file already has a `fossel` server entry. */
  registered: boolean;
}

/**
 * User-level MCP config files that exist, for `fossel doctor`. Read-only.
 * Covers every harness `init --global` writes, plus Claude Desktop, which
 * `init` only prints a snippet for.
 */
export function inspectUserMcpConfigs(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): McpConfigStatus[] {
  const candidates: Array<{ label: string; path: string; toml: boolean }> = [
    ...MCP_CLIENTS.map((client) => ({
      label: CLIENT_LABELS[client],
      path: mcpConfigPath(client, { cwd: home, home, global: true, env }),
      toml: client === "codex",
    })),
    ...[
      join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json"),
      join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
    ].map((path) => ({ label: "Claude Desktop", path, toml: false })),
  ];

  const found: McpConfigStatus[] = [];
  for (const { label, path, toml } of candidates) {
    if (!existsSync(path)) continue;
    let registered = false;
    try {
      const text = readFileSync(path, "utf8");
      if (toml) {
        registered = tomlHasFosselServer(text);
      } else {
        const parsed: unknown = JSON.parse(text);
        registered =
          isObject(parsed) && isObject(parsed.mcpServers) && Object.hasOwn(parsed.mcpServers, "fossel");
      }
    } catch {
      /* unreadable or malformed: report it as not registered */
    }
    found.push({ label, path, registered });
  }
  return found;
}

export function installMcpConfigs(options: McpInstallOptions): McpInstallResult {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const platform = options.platform ?? process.platform;
  const detected = options.clients ?? detectMcpClients(options.cwd, home, env, { global: options.global });
  const clients = MCP_CLIENTS.filter(
    (client) => detected.includes(client) || (options.explicitClients ?? []).includes(client),
  );
  const result: McpInstallResult = { registered: [], present: [], warnings: [] };

  for (const client of clients) {
    const path = mcpConfigPath(client, { cwd: options.cwd, home, global: options.global, env });
    const label = `${CLIENT_LABELS[client]} (${path})`;
    try {
      const outcome =
        client === "codex"
          ? mergeToml(path, platform)
          : mergeJson(path, jsonEntry(client, platform), result.warnings);
      if (outcome === "added") result.registered.push(label);
      if (outcome === "present") result.present.push(label);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.warnings.push(`${path}: ${message}; skipped`);
    }
  }
  return result;
}
