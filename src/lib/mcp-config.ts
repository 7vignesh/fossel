import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Register Fossel's stdio MCP server with the coding harnesses installed on
 * this machine.
 *
 * Only an absent `fossel` entry is ever added. An existing entry, whatever it
 * contains, is the user's and is left alone, so re-running init is a no-op.
 * Malformed files are skipped with a warning rather than rewritten.
 */

export type McpClient = "claude" | "codex" | "pi" | "cursor";

export const MCP_CLIENTS: McpClient[] = ["claude", "codex", "pi", "cursor"];

const CLIENT_LABELS: Record<McpClient, string> = {
  claude: "Claude Code",
  codex: "Codex CLI",
  pi: "Pi",
  cursor: "Cursor",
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
): McpClient[] {
  const any = (...paths: string[]) => paths.some((path) => existsSync(path));
  const found: McpClient[] = [];
  if (any(join(home, ".claude.json"), join(home, ".claude"), join(cwd, ".claude"), join(cwd, ".mcp.json"))) {
    found.push("claude");
  }
  if (any(codexHome(home, env), join(cwd, ".codex"))) found.push("codex");
  if (any(join(home, ".pi", "agent"), join(cwd, ".pi"))) found.push("pi");
  if (any(join(home, ".cursor"), join(cwd, ".cursor"))) found.push("cursor");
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
      return global ? join(home, ".pi", "agent", "mcp.json") : join(cwd, ".pi", "mcp.json");
    case "cursor":
      return global ? join(home, ".cursor", "mcp.json") : join(cwd, ".cursor", "mcp.json");
  }
}

/**
 * The launch command for one client. Claude Code and Codex spawn without a
 * shell, so on Windows `npx` (really `npx.cmd`) needs a `cmd /c` wrapper.
 * Cursor and Pi resolve `.cmd` shims themselves.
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
  const clients = options.clients ?? detectMcpClients(options.cwd, home, env);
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
