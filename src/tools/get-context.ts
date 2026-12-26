import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { fetchRepoContext, formatContext } from "../lib/context.js";
import { findStaleFileRefs, findUnverifiedFileRefs } from "../lib/file-refs.js";
import { resolveRepoArg } from "../lib/repo.js";
import { fetchSourceAgents } from "../lib/source-agent.js";
import { takeUpdateNotice } from "../lib/update-notice.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  policyAllowsBookkeeping,
  resolveWritePolicy,
} from "../lib/write-policy.js";

const getContextInputSchema = {
  repo: z.string().trim().min(1).optional(),
  query: z.string().trim().min(1).optional(),
  limit: z.number().int().positive().max(50).default(8),
  format: z.enum(["text", "markdown"]).default("text"),
  tags: z.array(z.string().trim().min(1)).optional(),
  tagMatch: z.enum(["and", "or"]).default("or"),
};

export function registerGetContextTool(server: McpServer): void {
  server.registerTool(
    "get_context",
    {
      description:
        "Load durable repo context before answering or starting work. Call this at the start of a session, before non-trivial changes, and whenever the user asks about this repo's conventions, earlier decisions, known bugs, or prior work. Returns pinned memories first, then recent ones, then FTS matches when a query is provided. Optionally restrict to memories carrying given tags (tagMatch 'or' keeps any, 'and' requires all). Default limit is tuned for direct injection into an LLM system prompt. Use format='markdown' for a PR-ready brief.",
      inputSchema: getContextInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ repo, query, limit, format, tags, tagMatch }) => {
      try {
        const db = getDb();
        const workspace = getWorkspaceRoot();
        const policy = resolveWritePolicy(workspace);
        const bookkeeping = policyAllowsBookkeeping(policy);
        const resolved = resolveRepoArg(repo, workspace, db, {
          persistAliases: bookkeeping,
        });
        const rows = fetchRepoContext(db, resolved.canonical, limit, query, {
          tags,
          tagMatch,
          cwd: workspace,
          recordAccess: bookkeeping,
          backfillEmbeddings: bookkeeping,
        });
        // Flag any memory whose referenced files have changed since it was
        // written. Fails safe to no advisories outside a git repo.
        const staleRefs = findStaleFileRefs(
          db,
          rows.map((row) => row.row_id),
          workspace,
        );
        // Paths a note named that git could not resolve: named, never checked.
        // Reported apart from drift so the two are not read as the same thing.
        const unverifiedRefs = findUnverifiedFileRefs(
          db,
          rows.map((row) => row.row_id),
        );
        const text = formatContext(rows, {
          repo: resolved.canonical,
          query,
          format,
          staleRefs,
          unverifiedRefs,
          sourceAgents: fetchSourceAgents(
            db,
            rows.map((row) => row.row_id),
          ),
        });

        // Shown once per upgrade across every client and pane, never again.
        const notice = takeUpdateNotice();

        return {
          content: [
            {
              type: "text",
              text: notice ? `${text}\n\n${notice}` : text,
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown error while fetching context.";
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to fetch context: ${message}`,
            },
          ],
        };
      }
    },
  );
}
