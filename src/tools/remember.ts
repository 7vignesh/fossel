import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb, MEMORY_TYPES, type MemoryType } from "../db/client.js";
import { REMEMBER_DESCRIPTION } from "../lib/agent-guidance.js";
import { MAX_NOTE_LENGTH, noteTooLongMessage, storedNoteLength } from "../lib/note-limits.js";
import { resolveWriteRepo } from "../lib/repo-boundary.js";
import type { MemoryIdInput } from "../lib/memory.js";
import {
  rememberNote,
  type RememberResult,
  type RememberSaved,
} from "../lib/remember.js";
import { detectSourceAgent } from "../lib/source-agent.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  resolveWritePolicy,
  writePolicyDenial,
  writePolicyToolNote,
} from "../lib/write-policy.js";

const memoryIdSchema = z.union([
  z.number().int().positive(),
  z.string().trim().min(1),
]);

const rememberNoteItemSchema = z.object({
  note: z.string().trim().min(1, "note is required"),
  type: z.enum(MEMORY_TYPES).optional(),
  tags: z.array(z.string().trim().min(1)).optional(),
  infer: z.boolean().optional(),
  supersedes_id: memoryIdSchema.optional(),
});

const batchItemSchema = z.union([
  z.string().trim().min(1, "note is required"),
  rememberNoteItemSchema,
]);

const batchSchema = z.array(batchItemSchema).min(1).max(50);

const rememberInputSchema = {
  // Single-note form (backwards compatible) or an inline batch array.
  note: z.union([z.string().trim().min(1), batchSchema]).optional(),
  // Named batch form; each item may be a string or a note object.
  notes: batchSchema.optional(),
  repo: z.string().trim().min(1).optional(),
  type: z.enum(MEMORY_TYPES).optional(),
  tags: z.array(z.string().trim().min(1)).optional(),
  // When true (default), Fossel infers memory_type and tags from the note. Set
  // false when the calling agent has already extracted a clean atomic fact and
  // supplied type/tags itself, so Fossel stores the note verbatim without
  // re-inferring. Mirrors mem0's `infer` escape hatch.
  infer: z.boolean().optional(),
  // Single-note convenience (also valid for a one-item batch). In a
  // multi-note batch this belongs on each note item.
  supersedes_id: memoryIdSchema.optional(),
};

type BatchItem = z.infer<typeof batchItemSchema>;

interface NormalizedItem {
  note: string;
  type?: MemoryType;
  tags?: string[];
  infer?: boolean;
  supersedesId?: MemoryIdInput;
}

interface Defaults {
  type?: MemoryType;
  tags?: string[];
  infer?: boolean;
}

type NormalizedCall =
  | { mode: "single"; item: NormalizedItem }
  | { mode: "batch"; items: NormalizedItem[] };

function normalizeItem(raw: BatchItem, defaults: Defaults): NormalizedItem {
  if (typeof raw === "string") {
    return {
      note: raw,
      type: defaults.type,
      tags: defaults.tags,
      infer: defaults.infer,
    };
  }
  return {
    note: raw.note,
    type: raw.type ?? defaults.type,
    tags: raw.tags ?? defaults.tags,
    infer: raw.infer ?? defaults.infer,
    supersedesId: raw.supersedes_id,
  };
}

/**
 * Accept the legacy `{ note: "..." }` shape, an inline `note: [...]` batch, or
 * a named `notes: [...]` batch. Exactly one form must be present.
 */
function normalizeCall(args: {
  note?: string | BatchItem[];
  notes?: BatchItem[];
  type?: MemoryType;
  tags?: string[];
  infer?: boolean;
  supersedes_id?: MemoryIdInput;
}): NormalizedCall {
  const hasNote = args.note !== undefined;
  const hasNotes = args.notes !== undefined;
  if (hasNote === hasNotes) {
    throw new Error("Provide exactly one of note or notes.");
  }

  const defaults: Defaults = {
    type: args.type,
    tags: args.tags,
    infer: args.infer,
  };

  if (typeof args.note === "string") {
    return {
      mode: "single",
      item: {
        note: args.note,
        type: args.type,
        tags: args.tags,
        infer: args.infer,
        supersedesId: args.supersedes_id,
      },
    };
  }

  const rawItems = Array.isArray(args.note) ? args.note : args.notes;
  if (!rawItems || rawItems.length === 0) {
    throw new Error("notes must contain at least one note.");
  }

  if (args.supersedes_id !== undefined && rawItems.length > 1) {
    throw new Error(
      "In a multi-note batch, set supersedes_id on each note item instead of at the top level.",
    );
  }

  const items = rawItems.map((item) => normalizeItem(item, defaults));
  if (args.supersedes_id !== undefined && items.length === 1) {
    // A one-item batch is unambiguous, so the single-note convenience applies.
    items[0] = {
      ...items[0],
      supersedesId: items[0].supersedesId ?? args.supersedes_id,
    };
  }

  return {
    mode: "batch",
    items,
  };
}

function formatTags(tags: string[]): string {
  return tags.length > 0 ? tags.join(", ") : "none";
}

function formatSummary(result: RememberSaved, includeRepo: boolean): string {
  const repo = includeRepo ? ` for ${result.repo}` : "";
  if (result.status === "merged") {
    const similarity =
      result.similarity === undefined
        ? "similarity unknown"
        : `similarity ${result.similarity.toFixed(2)}`;
    return `Merged into memory ${result.rowId}${repo} (${similarity}, type ${result.type}, tags: ${formatTags(result.tags)})`;
  }
  return `Stored memory ${result.rowId}${repo} (type ${result.type}, tags: ${formatTags(result.tags)})`;
}

function formatRedacted(result: RememberSaved): string {
  return result.redactions > 0
    ? ` Redacted ${result.redactions} credential value(s) before saving.`
    : "";
}

function formatSuperseded(result: RememberSaved): string {
  if (!result.superseded) {
    return "";
  }
  if (result.superseded.status === "superseded") {
    return ` Superseded memory ${result.superseded.rowId}.`;
  }
  if (result.superseded.status === "already_superseded") {
    return ` Memory ${result.superseded.rowId} was already superseded.`;
  }
  return "";
}

/**
 * Compact conflict disclosure: ids, flags and the exact next call, without
 * repeating note snippets the agent can fetch by id when needed.
 */
function formatRelated(result: RememberSaved, compact: boolean): string {
  if (result.related.length === 0) {
    return "";
  }
  const items = result.related.map((candidate) => {
    const flag = candidate.possibleContradiction
      ? " may contradict/supersede"
      : "";
    return `#${candidate.memory.row_id}${flag} (${candidate.similarity.toFixed(2)})`;
  });
  const action =
    `call supersede_memory with id=<old> and superseded_by=${result.rowId}`;

  if (compact) {
    return ` Related: ${items.join("; ")}; ${action}.`;
  }
  return (
    `\nRelated existing memories: ${items.join("; ")}.\n` +
    `If one is outdated, ${action}; use delete_memory only for a mistaken entry.`
  );
}

function formatSingle(result: RememberResult): string {
  if (result.status === "rejected") {
    return `Rejected memory: ${result.message}`;
  }
  return (
    `${formatSummary(result, true)}.${formatSuperseded(result)}${formatRedacted(result)}` +
    formatRelated(result, false)
  );
}

type BatchItemResult = RememberResult | { status: "error"; message: string };

function formatBatch(results: BatchItemResult[]): string {
  return results
    .map((result, index) => {
      const prefix = `${index + 1}. `;
      if (result.status === "rejected") {
        return `${prefix}Rejected: ${result.message}`;
      }
      if (result.status === "error") {
        return `${prefix}Failed: ${result.message}`;
      }
      return (
        `${prefix}${formatSummary(result, false)}.` +
        `${formatSuperseded(result)}${formatRedacted(result)}${formatRelated(result, true)}`
      );
    })
    .join("\n");
}

export function registerRememberTool(server: McpServer): void {
  const policyNote = writePolicyToolNote(resolveWritePolicy(getWorkspaceRoot()), "direct");
  server.registerTool(
    "remember",
    {
      description: policyNote ? `${REMEMBER_DESCRIPTION} ${policyNote}` : REMEMBER_DESCRIPTION,
      inputSchema: rememberInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      const denial = writePolicyDenial(
        resolveWritePolicy(getWorkspaceRoot()),
        "direct",
        "remember",
      );
      if (denial) {
        return {
          isError: true,
          content: [{ type: "text", text: denial }],
        };
      }
      try {
        const call = normalizeCall(args);
        const db = getDb();
        const workspace = getWorkspaceRoot();
        // An explicit repo must name the workspace repository; checked once, before
        // any item is saved. Items then save to the workspace itself: passing the
        // key on would resolve it again and could follow an imported alias away.
        if (args.repo !== undefined) {
          resolveWriteRepo(db, workspace, args.repo, { persistAliases: false });
        }
        const sourceAgent = detectSourceAgent(
          process.env,
          server.server?.getClientVersion()?.name,
        );

        if (call.mode === "single") {
          const result = rememberNote(db, workspace, {
            ...call.item,
            sourceAgent,
          });
          return {
            ...(result.status === "rejected" ? { isError: true } : {}),
            content: [
              {
                type: "text",
                text: formatSingle(result),
              },
            ],
          };
        }

        // Size is checked for every item before any is saved, so an oversized
        // item never leaves the batch half written.
        // Measured as stored (after redaction and date grounding), so an item
        // that grounding pushes over the limit is caught before anything saves.
        const oversized = call.items
          .map((item, index) => ({ index, length: storedNoteLength(item.note) }))
          .filter((item) => item.length > MAX_NOTE_LENGTH);
        if (oversized.length > 0) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  `Rejected batch: nothing was saved. ` +
                  oversized.map((item) => `Item ${item.index + 1}: ${noteTooLongMessage(item.length)}`).join(" "),
              },
            ],
          };
        }

        const results: BatchItemResult[] = call.items.map((item) => {
          try {
            return rememberNote(db, workspace, {
              ...item,
              sourceAgent,
            });
          } catch (error) {
            return {
              status: "error",
              message:
                error instanceof Error ? error.message : "Unknown error",
            };
          }
        });
        const allFailed = results.every(
          (result) =>
            result.status === "rejected" || result.status === "error",
        );

        return {
          ...(allFailed ? { isError: true } : {}),
          content: [
            {
              type: "text",
              text: formatBatch(results),
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Unknown error while remembering note.";
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to remember note: ${message}`,
            },
          ],
        };
      }
    },
  );
}
