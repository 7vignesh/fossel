import type Database from "better-sqlite3";

/**
 * Which harness wrote a memory. Stored on `memories.source_agent` so a memory
 * shared across terminals shows where it came from.
 *
 * Resolution order: `FOSSEL_AGENT` (explicit override), the MCP client's
 * `clientInfo.name`, then environment variables the harness sets for its
 * child processes. Unknown clients keep a sanitized form of their own name
 * rather than being dropped.
 */

const CLIENT_NAME_RULES: Array<[RegExp, string]> = [
  [/claude[-_ ]?code/i, "claude-code"],
  [/codex/i, "codex"],
  [/cursor/i, "cursor"],
  [/^pi(?:$|[-_ ])/i, "pi"],
  [/^kiro(?:$|[-_ ])/i, "kiro"],
];

/** Lowercase slug, at most 32 chars; null when nothing usable is left. */
export function normalizeSourceAgent(raw: string | undefined | null): string | null {
  const value = raw?.trim();
  if (!value) {
    return null;
  }
  for (const [pattern, name] of CLIENT_NAME_RULES) {
    if (pattern.test(value)) {
      return name;
    }
  }
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug || null;
}

/** Reads FOSSEL_AGENT (process.env.FOSSEL_AGENT by default). */
export function detectSourceAgent(
  env: NodeJS.ProcessEnv = process.env,
  clientName?: string,
): string | null {
  const explicit = normalizeSourceAgent(env.FOSSEL_AGENT);
  if (explicit) {
    return explicit;
  }
  const fromClient = normalizeSourceAgent(clientName);
  if (fromClient) {
    return fromClient;
  }
  if (env.CLAUDECODE === "1") {
    return "claude-code";
  }
  if (env.PI_CODING_AGENT === "true") {
    return "pi";
  }
  return null;
}

/** source_agent for each row id that has one. */
export function fetchSourceAgents(
  db: Database.Database,
  rowIds: number[],
): Map<number, string> {
  const out = new Map<number, string>();
  if (rowIds.length === 0) {
    return out;
  }
  const placeholders = rowIds.map(() => "?").join(", ");
  const rows = db
    .prepare(
      `SELECT rowid AS row_id, source_agent FROM memories
       WHERE rowid IN (${placeholders}) AND source_agent IS NOT NULL`,
    )
    .all(...rowIds) as Array<{ row_id: number; source_agent: string }>;
  for (const row of rows) {
    out.set(row.row_id, row.source_agent);
  }
  return out;
}

/** "just now", "8m ago", "3h ago", "2d ago", "4mo ago", "1y ago". */
export function formatAge(thenSeconds: number, nowSeconds: number): string {
  const seconds = Math.max(0, nowSeconds - thenSeconds);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}
