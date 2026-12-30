import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { nanoid } from "nanoid";
import { z } from "zod";
import { getDb, MEMORY_TYPES } from "../db/client.js";
import { normalizeText } from "../lib/dedupe.js";
import { unsafeNoteMessage } from "../lib/injection.js";
import { recordFileRefs } from "../lib/file-refs.js";
import { recordEntities } from "../lib/entities.js";
import { MAX_NOTE_LENGTH, noteTooLongMessage } from "../lib/note-limits.js";
import { resolveWriteRepo } from "../lib/repo-boundary.js";
import { scrubSecrets } from "../lib/secrets.js";
import { detectSourceAgent } from "../lib/source-agent.js";
import { groundTemporalReferences } from "../lib/temporal.js";
import { indexMemoryEmbedding } from "../lib/vector-index.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  resolveWritePolicy,
  writePolicyDenial,
  writePolicyToolNote,
} from "../lib/write-policy.js";

const storeContextInputSchema = {
  repo: z.string().trim().min(1).optional(),
  type: z.enum(MEMORY_TYPES),
  note: z.string().trim().min(1, "note is required"),
  tags: z.array(z.string().trim().min(1)).optional(),
};

export function registerStoreContextTool(server: McpServer): void {
  const description =
    "Store a memory in explicit form only when you already have a clean atomic fact and need to control its type and tags exactly, without inference or duplicate merging. For everyday autonomous saves, prefer remember. Saves to the workspace repository; an explicit repo argument must name that same repository, and any other repository is refused.";
  const policyNote = writePolicyToolNote(resolveWritePolicy(getWorkspaceRoot()), "direct");
  server.registerTool(
    "store_context",
    {
      description: policyNote ? `${description} ${policyNote}` : description,
      inputSchema: storeContextInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ repo, type, note: rawNote, tags }) => {
      const denial = writePolicyDenial(
        resolveWritePolicy(getWorkspaceRoot()),
        "direct",
        "store_context",
      );
      if (denial) {
        return {
          isError: true,
          content: [{ type: "text", text: denial }],
        };
      }
      try {
        const rejection =
          rawNote.length > MAX_NOTE_LENGTH ? noteTooLongMessage(rawNote.length) : unsafeNoteMessage(rawNote);
        if (rejection) {
          return {
            isError: true,
            content: [{ type: "text", text: `Rejected memory: ${rejection}` }],
          };
        }
        const db = getDb();
        const resolved = resolveWriteRepo(db, getWorkspaceRoot(), repo);
        // Ground relative dates so the memory stays meaningful over time.
        const note = groundTemporalReferences(scrubSecrets(rawNote).text);
        if (note.length > MAX_NOTE_LENGTH) {
          return {
            isError: true,
            content: [{ type: "text", text: `Rejected memory: ${noteTooLongMessage(note.length)}` }],
          };
        }
        const now = Math.floor(Date.now() / 1000);
        const id = nanoid();
        const normalizedTags = Array.from(
          new Set((tags ?? []).map((tag) => tag.trim()).filter(Boolean)),
        );

        db.prepare(
          `
            INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized, source_agent)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}', ?, ?)
          `,
        ).run(
          id,
          resolved.canonical,
          type,
          note,
          JSON.stringify(normalizedTags),
          now,
          now,
          normalizeText(note),
          detectSourceAgent(process.env, server.server?.getClientVersion()?.name),
        );

        const stored = db
          .prepare(
            `
              SELECT rowid AS row_id, id
              FROM memories
              WHERE id = ?
            `,
          )
          .get(id) as { row_id: number; id: string } | undefined;

        if (stored) {
          indexMemoryEmbedding(db, stored.row_id, note);
          recordFileRefs(db, stored.row_id, note, getWorkspaceRoot());
          recordEntities(db, stored.row_id, note);
        }

        return {
          content: [
            {
              type: "text",
              text: `Stored memory ${id} (numeric id: ${stored?.row_id ?? "unknown"}) for ${resolved.canonical} (${type}).`,
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown error while storing memory.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to store memory: ${message}`,
            },
          ],
        };
      }
    },
  );
}
