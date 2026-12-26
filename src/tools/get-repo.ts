import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb, type MemoryRecord, MEMORY_TYPES, type MemoryType } from "../db/client.js";
import { resolveRepoArg } from "../lib/repo.js";
import { wrapUntrusted } from "../lib/untrusted.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  policyAllowsBookkeeping,
  resolveWritePolicy,
} from "../lib/write-policy.js";

const getRepoContextInputSchema = {
  repo: z.string().trim().min(1).optional(),
  limit: z.number().int().positive().max(100).default(10),
};

function parseTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

function formatTypeHeading(type: MemoryType): string {
  return type
    .split("_")
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ");
}

export function registerGetRepoContextTool(server: McpServer): void {
  server.registerTool(
    "get_repo_context",
    {
      description:
        "Use when you need a complete, type-grouped view of a repo's memories rather than a query-ranked context block. The repo argument is resolved to a canonical key automatically; omit it to use the current workspace.",
      inputSchema: getRepoContextInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ repo, limit }) => {
      try {
        const db = getDb();
        const workspace = getWorkspaceRoot();
        const resolved = resolveRepoArg(repo, workspace, db, {
          persistAliases: policyAllowsBookkeeping(resolveWritePolicy(workspace)),
        });
        const rows = db
          .prepare(
            `
              SELECT rowid AS row_id, id, repo, type, note, tags, created_at, updated_at, pinned
              FROM memories
              WHERE repo = ? AND valid_to IS NULL
              ORDER BY pinned DESC, updated_at DESC
              LIMIT ?
            `,
          )
          .all(resolved.canonical, limit) as MemoryRecord[];

        if (rows.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No memories found for ${resolved.canonical}.`,
              },
            ],
          };
        }

        const grouped = new Map<MemoryType, string[]>();
        for (const memory of rows) {
          const tags = parseTags(memory.tags);
          const tagSuffix = tags.length > 0 ? ` [tags: ${tags.join(", ")}]` : "";
          const pinPrefix = memory.pinned ? "📌 Pinned " : "";
          const item = `- (${memory.row_id} | legacy: ${memory.id}) ${pinPrefix}${memory.note}${tagSuffix}`;
          const existing = grouped.get(memory.type) ?? [];
          existing.push(item);
          grouped.set(memory.type, existing);
        }

        const sections: string[] = [];
        for (const type of MEMORY_TYPES) {
          const entries = grouped.get(type);
          if (!entries || entries.length === 0) {
            continue;
          }

          sections.push(`${formatTypeHeading(type)}\n${entries.join("\n")}`);
        }

        return {
          content: [
            {
              type: "text",
              text: wrapUntrusted(`Repository context for ${resolved.canonical}\nTotal memories: ${rows.length}\n\n${sections.join("\n\n")}`),
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Unknown error while retrieving repository context.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to fetch repository context: ${message}`,
            },
          ],
        };
      }
    },
  );
}
