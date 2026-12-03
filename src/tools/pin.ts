import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { findMemoryByAnyId } from "../lib/memory.js";

interface MemoryPinRow {
  row_id: number;
  note: string;
  pinned: number;
}

const pinInputSchema = {
  // Accept numeric row_id or legacy string id for parity with the other tools.
  id: z.union([z.number().int().positive(), z.string().trim().min(1)]),
};

function setPinnedState(rowId: number, pinned: 0 | 1): MemoryPinRow | null {
  const db = getDb();
  const now = Math.floor(Date.now() / 1000);
  const updateResult = db
    .prepare(
      `
        UPDATE memories
        SET pinned = ?, updated_at = ?
        WHERE rowid = ?
      `,
    )
    .run(pinned, now, rowId);

  if (updateResult.changes === 0) {
    return null;
  }

  return db
    .prepare(
      `
        SELECT rowid AS row_id, note, pinned
        FROM memories
        WHERE rowid = ? AND valid_to IS NULL
      `,
    )
    .get(rowId) as MemoryPinRow;
}

export function registerPinMemoryTool(server: McpServer): void {
  server.registerTool(
    "pin_memory",
    {
      description:
        "Use when the user wants a memory to always appear at the top of get_context, such as a critical repo convention. Pin a memory by numeric row id or legacy string id.",
      inputSchema: pinInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const db = getDb();
        const target = findMemoryByAnyId(db, id);
        if (!target) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Memory ${id} not found.`,
              },
            ],
          };
        }

        const memory = setPinnedState(target.row_id, 1);
        if (!memory) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Memory ${id} not found.`,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `Pinned memory ${memory.row_id}: ${memory.note}`,
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown error while pinning memory.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to pin memory: ${message}`,
            },
          ],
        };
      }
    },
  );
}

export function registerUnpinMemoryTool(server: McpServer): void {
  server.registerTool(
    "unpin_memory",
    {
      description:
        "Use when a memory should no longer be forced to the top of get_context. Unpin it by numeric row id or legacy string id; the memory itself is kept.",
      inputSchema: pinInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        const db = getDb();
        const target = findMemoryByAnyId(db, id);
        if (!target) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Memory ${id} not found.`,
              },
            ],
          };
        }

        const memory = setPinnedState(target.row_id, 0);
        if (!memory) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Memory ${id} not found.`,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `Unpinned memory ${memory.row_id}.`,
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown error while unpinning memory.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to unpin memory: ${message}`,
            },
          ],
        };
      }
    },
  );
}
