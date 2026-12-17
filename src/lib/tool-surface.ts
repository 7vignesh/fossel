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

export type ToolSurface = "core" | "all";

/** `FOSSEL_TOOLS=all` opts into the full surface; anything else is core. */
export function resolveToolSurface(raw: string | undefined): ToolSurface {
  return raw?.trim().toLowerCase() === "all" ? "all" : "core";
}
