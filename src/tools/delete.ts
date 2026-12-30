import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { findMemoryByAnyId } from "../lib/memory.js";
import { resolveRepo } from "../lib/repo.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  resolveWritePolicy,
  writePolicyDenial,
  writePolicyToolNote,
} from "../lib/write-policy.js";

const deleteMemoryInputSchema = {
  // Accept either the numeric row_id or the legacy nanoid string. Tools used
  // to disagree about which form to take; this unifies them so callers can
  // paste whichever id they have in front of them.
  id: z.union([z.number().int().positive(), z.string().trim().min(1)]),
};

export function registerDeleteMemoryTool(server: McpServer): void {
  const description =
    "Permanently delete a memory by id, but only when it was stored by mistake or the user explicitly asks for deletion. For a fact that was true but is no longer true, use supersede_memory instead so the history survives. Accepts either the numeric row id or the legacy string id.";
  const policyNote = writePolicyToolNote(resolveWritePolicy(getWorkspaceRoot()), "direct");
  server.registerTool(
    "delete_memory",
    {
      description: policyNote ? `${description} ${policyNote}` : description,
      inputSchema: deleteMemoryInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const denial = writePolicyDenial(
        resolveWritePolicy(getWorkspaceRoot()),
        "direct",
        "delete_memory",
      );
      if (denial) {
        return {
          isError: true,
          content: [{ type: "text", text: denial }],
        };
      }
      try {
        const db = getDb();
        const memory = findMemoryByAnyId(
          db,
          id,
          resolveRepo(getWorkspaceRoot(), db, { persistAliases: false }).canonical,
        );

        if (!memory) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Memory ${id} not found in this repository.`,
              },
            ],
          };
        }

        const deleteTx = db.transaction((rowId: number) => {
          // The delete trigger on memories keeps the FTS table synchronized.
          db.prepare("DELETE FROM memories WHERE rowid = ?").run(rowId);
        });

        deleteTx(memory.row_id);

        return {
          content: [
            {
              type: "text",
              text: `Deleted memory ${memory.row_id} (legacy: ${memory.id}).`,
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown error while deleting memory.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to delete memory: ${message}`,
            },
          ],
        };
      }
    },
  );
}
