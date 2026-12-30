import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { supersedeMemory } from "../lib/memory.js";
import { notFoundInRepo, workspaceRepoKey } from "../lib/repo-boundary.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  resolveWritePolicy,
  writePolicyDenial,
  writePolicyToolNote,
} from "../lib/write-policy.js";

const supersedeMemoryInputSchema = {
  // Accept either the numeric row_id or the legacy nanoid string, matching the
  // other id-taking tools so callers can paste whichever form they have.
  id: z.union([z.number().int().positive(), z.string().trim().min(1)]),
  // The memory that replaces the superseded one, if there is one. Same dual
  // id form as `id`.
  superseded_by: z
    .union([z.number().int().positive(), z.string().trim().min(1)])
    .optional(),
  reason: z.string().trim().min(1).optional(),
};

export function registerSupersedeMemoryTool(server: McpServer): void {
  const description =
    "Use when a memory was true but is no longer true, including when remember reports that a new note contradicts or replaces an older one. Tombstones the old memory so it stops surfacing in live retrieval while preserving the row and its history (Zep invalidate-never-delete pattern). Pass superseded_by with the replacement memory's id when there is one. Accepts either the numeric row_id or the legacy nanoid string.";
  const policyNote = writePolicyToolNote(resolveWritePolicy(getWorkspaceRoot()), "direct");
  server.registerTool(
    "supersede_memory",
    {
      description: policyNote ? `${description} ${policyNote}` : description,
      inputSchema: supersedeMemoryInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id, superseded_by, reason }) => {
      const denial = writePolicyDenial(
        resolveWritePolicy(getWorkspaceRoot()),
        "direct",
        "supersede_memory",
      );
      if (denial) {
        return {
          isError: true,
          content: [{ type: "text", text: denial }],
        };
      }
      try {
        const db = getDb();
        const repo = workspaceRepoKey(db, getWorkspaceRoot());
        const result = supersedeMemory(db, {
          repo,
          id,
          supersededBy: superseded_by,
          reason,
        });
        const isError =
          result.status === "not_found" ||
          result.status === "replacement_not_found";

        return {
          ...(isError ? { isError: true } : {}),
          content: [
            {
              type: "text",
              text:
                result.status === "not_found"
                  ? notFoundInRepo(id, repo)
                  : result.status === "replacement_not_found" && superseded_by !== undefined
                    ? notFoundInRepo(superseded_by, repo)
                    : result.message,
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Unknown error while superseding memory.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to supersede memory: ${message}`,
            },
          ],
        };
      }
    },
  );
}
