import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb, MEMORY_TYPES, type MemoryType } from "../db/client.js";
import { capResponseText, fitRowsToBudget, MCP_RESPONSE_TEXT_LIMIT, withDisplayNotes } from "../lib/note-limits.js";
import { resolveRepoArg } from "../lib/repo.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  policyAllowsBookkeeping,
  resolveWritePolicy,
} from "../lib/write-policy.js";

interface SummaryRow {
  row_id: number;
  type: MemoryType;
  note: string;
  pinned: number;
}

const summarizeRepoContextInputSchema = {
  repo: z.string().trim().min(1).optional(),
};

const sectionTitleByType: Record<MemoryType, string> = {
  convention: "Conventions",
  bug_fix: "Bug Fixes",
  reviewer_pattern: "Reviewer Patterns",
  decision: "Decisions",
  issue: "Issues",
  general: "General",
};

export function registerSummarizeRepoContextTool(server: McpServer): void {
  server.registerTool(
    "summarize_repo_context",
    {
      description:
        "Use when the user asks for a PR-ready or human-readable summary of everything Fossel knows about a repo. Generates a structured markdown summary grouped by memory type; use get_context instead when you need query-ranked context for your own next action.",
      inputSchema: summarizeRepoContextInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ repo }) => {
      try {
        const db = getDb();
        const workspace = getWorkspaceRoot();
        const resolved = resolveRepoArg(repo, workspace, db, {
          persistAliases: policyAllowsBookkeeping(resolveWritePolicy(workspace)),
        });
        const rows = db
          .prepare(
            `
              SELECT rowid AS row_id, type, note, pinned
              FROM memories
              WHERE repo = ? AND valid_to IS NULL
              ORDER BY pinned DESC, updated_at DESC
            `,
          )
          .all(resolved.canonical) as SummaryRow[];

        if (rows.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `Fossel Context Summary: ${resolved.canonical}\n\nNo memories found.`,
              },
            ],
          };
        }

        const render = (shown: SummaryRow[]): string => {
          const pinnedLines = shown
            .filter((row) => row.pinned === 1)
            .map((row) => `- (${row.row_id}) ${row.note}`);
          const sections: string[] = [`Fossel Context Summary: ${resolved.canonical}`];
          if (pinnedLines.length > 0) {
            sections.push(`📌 Pinned\n${pinnedLines.join("\n")}`);
          }
          for (const type of MEMORY_TYPES) {
            const entries = shown
              .filter((row) => row.type === type)
              .map((row) => `- (${row.row_id}) ${row.note}`);
            if (entries.length > 0) {
              sections.push(`${sectionTitleByType[type]}\n${entries.join("\n")}`);
            }
          }
          return sections.join("\n\n");
        };
        // Rows are already pinned-first, newest-first; the budget keeps that order.
        const fitted = fitRowsToBudget(withDisplayNotes(rows), render, MCP_RESPONSE_TEXT_LIMIT);

        return {
          content: [
            {
              type: "text",
              text: capResponseText(fitted.text),
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Unknown error while summarizing repository context.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to summarize repository context: ${message}`,
            },
          ],
        };
      }
    },
  );
}
