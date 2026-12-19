/**
 * Which tools the server exposes by default.
 *
 * Agents choose tools from the list they are given, so the everyday surface is
 * deliberately small: recall, search, save, supersede, delete. The remaining
 * maintenance and power-user tools are still one env var away.
 */

export const CORE_TOOL_NAMES = [
  "get_context",
  "search_memory",
  "remember",
  "supersede_memory",
  "delete_memory",
] as const;

export const ALL_TOOL_NAMES = [
  ...CORE_TOOL_NAMES,
  "propose_memory",
  "get_handoff",
  "save_handoff",
  "resolve_repo",
  "dedupe_repo",
  "consolidate_memory",
  "store_context",
  "get_repo_context",
  "update_memory",
  "pin_memory",
  "unpin_memory",
  "summarize_repo_context",
  "list_repos",
  "export_memories",
  "import_memories",
] as const;

export type ToolName = (typeof ALL_TOOL_NAMES)[number];
export type ToolSurface = "core" | "all" | "selective";

export interface ToolSelection {
  surface: ToolSurface;
  toolNames: readonly ToolName[];
  warning?: string;
}

const CORE_SET = new Set<string>(CORE_TOOL_NAMES);
const ALL_SET = new Set<string>(ALL_TOOL_NAMES);

/**
 * Resolve FOSSEL_TOOLS. Default/empty and `core` expose the five core tools;
 * `all` exposes every tool; a comma-separated list containing `core` plus
 * known optional tools exposes just those. Unknown, misspelled or mixed-list
 * values fall back to core with a warning instead of expanding the surface.
 */
export function resolveToolSelection(raw: string | undefined): ToolSelection {
  const normalized = raw?.trim().toLowerCase() ?? "";
  if (!normalized) {
    return { surface: "core", toolNames: CORE_TOOL_NAMES };
  }
  if (normalized === "all") {
    return { surface: "all", toolNames: ALL_TOOL_NAMES };
  }
  const tokens = normalized.split(",").map((token) => token.trim());
  const unique = [...new Set(tokens)];
  const valid =
    tokens.every(Boolean) &&
    unique.includes("core") &&
    !unique.includes("all") &&
    unique.every((token) => token === "core" || ALL_SET.has(token));
  if (!valid) {
    return {
      surface: "core",
      toolNames: CORE_TOOL_NAMES,
      warning:
        'Fossel: unrecognized FOSSEL_TOOLS value; exposing only the five core tools. Use "all", or "core" plus optional tools such as "core,propose_memory" or "core,get_handoff,save_handoff".',
    };
  }
  if (unique.length === 1) {
    return { surface: "core", toolNames: CORE_TOOL_NAMES };
  }
  const selected = new Set(unique);
  return {
    surface: "selective",
    toolNames: ALL_TOOL_NAMES.filter((name) => CORE_SET.has(name) || selected.has(name)),
  };
}

/** Backward-compatible surface classification helper. */
export function resolveToolSurface(raw: string | undefined): ToolSurface {
  return resolveToolSelection(raw).surface;
}
