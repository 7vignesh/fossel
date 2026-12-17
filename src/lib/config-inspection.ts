import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";

/** Maximum config file size accepted by the bounded config reader and writers. */
export const MAX_CONFIG_FILE_BYTES = 256 * 1024;

export type ConfigStatus = "missing" | "missing-entry" | "partial" | "malformed" | "unreadable" | "uncertain" | "disabled" | "complete";
/** Where a recognized event can run: the primary command on every platform, or only one platform via an override. */
export type HookAvailability = "all" | "windows" | "non-windows";
export interface ClientConfigInspection {
  client: string;
  label: string;
  scope: "project" | "user";
  path: string;
  status: ConfigStatus;
  reason?: string;
  identity?: string;
  events?: string[];
  missingEvents?: string[];
  possibleEvents?: string[];
  eventPlatforms?: Record<string, HookAvailability>;
}

export function mergeHookAvailability(a: HookAvailability | undefined, b: HookAvailability): HookAvailability {
  if (!a || a === b) return b;
  return "all";
}
export interface ConfigFileRead {
  status: "read" | "missing" | "unreadable" | "uncertain";
  text?: string;
  identity?: string;
  reason?: string;
}

/** Bounded regular-file reads only; never open a directory/FIFO or surface configuration contents in errors. */
export function readConfigFile(path: string): ConfigFileRead {
  let entry;
  try { entry = lstatSync(path); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { status: "missing" }
      : { status: "unreadable", reason: "file inspection failed" };
  }
  try {
    if (entry.isSymbolicLink()) entry = statSync(path);
    if (!entry.isFile()) return { status: "unreadable", reason: "not a regular file" };
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return { status: "unreadable", reason: "not a regular file" };
      const limit = MAX_CONFIG_FILE_BYTES;
      if (stat.size > limit) return { status: "uncertain", reason: "file exceeds inspection limit" };
      const bytes = Buffer.alloc(limit + 1);
      let n = 0;
      while (n < bytes.length) {
        const count = readSync(fd, bytes, n, bytes.length - n, null);
        if (!count) break;
        n += count;
      }
      if (n > limit || fstatSync(fd).size !== stat.size || n !== stat.size) return { status: "uncertain", reason: "file changed during inspection or exceeds limit" };
      const text = bytes.subarray(0, n).toString("utf8");
      if (text.includes("\uFFFD")) return { status: "uncertain", reason: "unsupported text encoding" };
      return { status: "read", text, identity: stat.ino ? `${stat.dev}:${stat.ino}` : realpathSync(path) };
    } finally { closeSync(fd); }
  } catch { return { status: "unreadable", reason: "file or symbolic-link target could not be read" }; }
}

export interface HookDuplicateWarning {
  label: string;
  events: string[];
  paths: string[];
  eventPlatforms: Record<string, HookAvailability>;
}

/** An event overlaps only where both sources can actually run Fossel on the same platform. */
function overlapPlatform(a: HookAvailability, b: HookAvailability): HookAvailability | undefined {
  if (a === "all") return b;
  if (b === "all") return a;
  return a === b ? a : undefined;
}

export function potentialHookDuplicates(configs: ClientConfigInspection[]): HookDuplicateWarning[] {
  const warnings: HookDuplicateWarning[] = [];
  const clients = new Set(configs.map(config => config.client));
  for (const client of clients) {
    const sources = configs.filter(config => config.client === client && config.identity && config.status !== "disabled");
    const duplicates = new Set<string>();
    const platforms: Record<string, HookAvailability> = {};
    const paths = new Set<string>();
    for (let i = 0; i < sources.length; i++) {
      for (const other of sources.slice(i + 1)) {
        const one = sources[i];
        if (one.identity === other.identity) continue;
        const otherEvents = new Set([...(other.events ?? []), ...(other.possibleEvents ?? [])]);
        for (const event of new Set([...(one.events ?? []), ...(one.possibleEvents ?? [])])) {
          if (!otherEvents.has(event)) continue;
          const shared = overlapPlatform(one.eventPlatforms?.[event] ?? "all", other.eventPlatforms?.[event] ?? "all");
          if (!shared) continue;
          duplicates.add(event);
          platforms[event] = mergeHookAvailability(platforms[event], shared);
          paths.add(one.path); paths.add(other.path);
        }
      }
    }
    if (duplicates.size) warnings.push({ label: sources[0].label, events: [...duplicates], paths: [...paths], eventPlatforms: platforms });
  }
  return warnings;
}

export function renderClientConfigs(mcp: ClientConfigInspection[], hooks: ClientConfigInspection[]): string[] {
  const lines: string[] = [];
  const render = (configs: ClientConfigInspection[], title: string, hook: boolean) => {
    lines.push(title);
    const present = configs.filter(config => config.status !== "missing");
    if (!present.length) {
      lines.push("  No project or user files found; absent optional clients are informational.");
    }
    for (const config of present) {
      const detail = hook
        ? `${config.status}${config.events ? ` ${config.events.length}/${config.events.length + (config.missingEvents?.length ?? 0)}` : ""}${config.missingEvents?.length ? `; missing ${config.missingEvents.join(", ")}` : ""}`
        : config.status === "complete" ? "fossel registered" : config.status === "missing-entry" ? "no fossel entry" : config.status;
      lines.push(`  [${config.scope}] ${config.label}: ${config.path} (${detail}${config.reason ? `; ${config.reason}` : ""})`);
      if (["missing-entry", "partial", "malformed", "unreadable", "uncertain"].includes(config.status)) {
        lines.push(`    Review this ${config.scope} file; ${hook ? "compare the expected events and rerun the appropriate init --hooks client filter if desired" : "configure a usable Fossel MCP entry in this scope if desired"}.`);
      }
    }
    // A client with an existing candidate (for example one Claude Desktop location)
    // is not also reported as missing for its alternate path.
    const presentScopes = new Set(present.map(config => `${config.client}:${config.scope}`));
    const absent = configs.filter(config => config.status === "missing" && !presentScopes.has(`${config.client}:${config.scope}`));
    if (present.length && absent.length) lines.push(`  Missing optional files: ${[...new Set(absent.map(config => `${config.label} [${config.scope}]`))].join(", ")}.`);
  };
  render(mcp, "Detected MCP config(s):", false);
  render(hooks, "Hook configuration(s):", true);
  for (const duplicate of potentialHookDuplicates(hooks)) {
    const events = duplicate.events.map(event => {
      const platform = duplicate.eventPlatforms[event];
      return platform === "windows" ? `${event} (Windows only)` : platform === "non-windows" ? `${event} (non-Windows only)` : event;
    }).join(", ");
    lines.push(`Potential duplicate ${duplicate.label} hook events: ${events} (${duplicate.paths.join("; ")}). Review overlapping sources; configuration is not trust or proof of execution.`);
  }
  lines.push("Client configuration inspection is read-only and informational; trust, actual execution and memory delivery are not verified. Standalone hook files only; inline TOML/plugin/system hooks are not inventoried.");
  return lines;
}
