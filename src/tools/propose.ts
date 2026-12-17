import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb, MEMORY_TYPES } from "../db/client.js";
import {
  submitPendingProposal,
  type SubmitPendingProposalResult,
} from "../lib/proposals.js";
import { resolveRepo } from "../lib/repo.js";
import { detectSourceAgent } from "../lib/source-agent.js";
import { getWorkspaceRoot } from "../lib/workspace.js";

const proposeMemoryInputSchema = {
  note: z.string().trim().min(1, "note is required"),
  type: z.enum(MEMORY_TYPES).optional(),
  tags: z.array(z.string().trim().min(1)).optional(),
};

export const PROPOSE_MEMORY_DESCRIPTION =
  "Propose a durable repository memory for explicit user review in fossel inspect without saving it as a live memory. The server resolves the current workspace repository and source client; callers cannot override them. Queues through the same proposal validation, secret handling and pending deduplication as hook capture. Identical submissions deduplicate while the existing proposal is pending; after that proposal is approved or rejected, the same note can be proposed again as a new pending proposal. Pending proposals stay out of recall, search and exports until the user explicitly approves them in fossel inspect. Use remember when a live save is intended; do not propose one-off task progress, plans, guesses or secrets.";

function formatTags(tags: string[]): string {
  return tags.length > 0 ? tags.join(", ") : "none";
}

function formatProposalOutcome(
  result: SubmitPendingProposalResult,
  repo: string,
): { text: string; isError: boolean } {
  if (result.status === "stored") {
    return {
      isError: false,
      text:
        `Queued memory proposal ${result.proposal.id} for ${repo} ` +
        `(type ${result.proposal.type ?? "unspecified"}, tags: ${formatTags(result.proposal.tags)}). ` +
        "It is pending review; approve or reject it in fossel inspect. Nothing becomes live until approved.",
    };
  }
  if (result.status === "existing") {
    return {
      isError: false,
      text:
        `Duplicate pending memory proposal ${result.proposal.id} for ${repo}; ` +
        "no new proposal was queued while it is pending. Review, approve or reject it in fossel inspect; after a decision the note can be proposed again.",
    };
  }
  return {
    isError: true,
    text:
      `Rejected memory proposal: ${result.message} ` +
      "Nothing was queued; review pending proposals in fossel inspect.",
  };
}

export function registerProposeMemoryTool(server: McpServer): void {
  server.registerTool(
    "propose_memory",
    {
      description: PROPOSE_MEMORY_DESCRIPTION,
      inputSchema: proposeMemoryInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ note, type, tags }) => {
      try {
        const db = getDb();
        const resolved = resolveRepo(getWorkspaceRoot(), db);
        const sourceClient =
          detectSourceAgent(process.env, server.server?.getClientVersion()?.name) ?? "mcp";
        const candidate: Record<string, unknown> = { note };
        if (type !== undefined) candidate.type = type;
        if (tags !== undefined) candidate.tags = tags;
        const result = submitPendingProposal(db, candidate, {
          repo: resolved.canonical,
          sourceClient,
        });
        const outcome = formatProposalOutcome(result, resolved.canonical);
        return {
          ...(outcome.isError ? { isError: true } : {}),
          content: [{ type: "text", text: outcome.text }],
        };
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Unknown error while proposing memory.";
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to propose memory: ${message}`,
            },
          ],
        };
      }
    },
  );
}
