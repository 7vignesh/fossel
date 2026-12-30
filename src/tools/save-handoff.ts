import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { gitDiscoveryEnv, handoffScope, saveHandoff, validateHandoffFields } from "../lib/handoff.js";
import { terminalSafe } from "../lib/inspector.js";
import { resolveRepo } from "../lib/repo.js";
import { formatAge } from "../lib/source-agent.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  resolveWritePolicy,
  writePolicyDenial,
  writePolicyToolNote,
} from "../lib/write-policy.js";

export const SAVE_HANDOFF_DESCRIPTION =
  "Save where the user left off on an unfinished task in this workspace's local repository: the goal, the current state and the next step, so a later session (get_handoff) or the user's terminal (fossel handoff show) can pick it up. Use it as an explicit save action when the user asks to save a handoff or where they left off; it is working state, not a durable memory, so use remember for durable facts. It only creates a handoff: if one already exists, fresh or stale, it is kept unchanged and the result explains how the user can replace or clear it with the fossel handoff CLI. This tool never replaces or clears a handoff. The server resolves the repository from its configured workspace; callers cannot choose another repository or path. Each field is up to 500 characters; text that looks like a credential or an agent instruction is rejected, and credential assignments are redacted before saving.";

const saveHandoffInputSchema = {
  goal: z.string().describe("What the unfinished task is trying to achieve."),
  state: z.string().describe("Where the work stands now: what is done and what is not."),
  next: z.string().describe("The next concrete step to take when the work resumes."),
};

function result(text: string, isError = false) {
  return { ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text }] };
}

export function registerSaveHandoffTool(server: McpServer): void {
  const policyNote = writePolicyToolNote(
    resolveWritePolicy(getWorkspaceRoot()),
    "handoff",
  );
  server.registerTool(
    "save_handoff",
    {
      description: policyNote
        ? `${SAVE_HANDOFF_DESCRIPTION} ${policyNote}`
        : SAVE_HANDOFF_DESCRIPTION,
      inputSchema: saveHandoffInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ goal, state, next }) => {
      const denial = writePolicyDenial(
        resolveWritePolicy(getWorkspaceRoot()),
        "handoff",
        "save_handoff",
      );
      if (denial) {
        return result(denial, true);
      }
      try {
        // Same order as the CLI: validate, then verify the identity, then open storage.
        const fields = validateHandoffFields({ goal, state, next }, { optionPrefix: "" });
        if (!fields.ok) return result(`Handoff not saved: ${fields.message}`, true);
        const workspace = getWorkspaceRoot();
        const gitEnv = gitDiscoveryEnv();
        const located = handoffScope(workspace, gitEnv);
        if (!located.ok) return result(located.message, true);

        const db = getDb();
        const label = terminalSafe(resolveRepo(workspace, db, { gitEnv }).displayName);
        const now = Math.floor(Date.now() / 1000);
        const saved = saveHandoff(db, located.scope.key, label, fields.fields, { replace: false, now });
        if (saved.status === "exists") {
          return result(
            `A handoff already exists for ${label} (updated ${formatAge(saved.existing.updatedAt, now)}). ` +
              "It was kept unchanged; save_handoff never replaces or clears a handoff. Read it with get_handoff. " +
              "To replace it, the user can run `fossel handoff save --goal \"<text>\" --state \"<text>\" --next \"<text>\" --replace` " +
              "in a terminal in this repository, or run `fossel handoff clear` and then save again.",
            true,
          );
        }
        return result(
          `Saved the handoff for ${label}.` +
            (fields.redacted ? " Credential-like values were redacted before saving." : "") +
            " Read it with get_handoff or `fossel handoff show`; replace or clear it with the `fossel handoff` CLI.",
        );
      } catch (error) {
        // Underlying errors can carry physical paths, so only a SQLite code is surfaced.
        const code = (error as { code?: unknown } | null)?.code;
        const detail = typeof code === "string" && /^SQLITE_[A-Z_]+$/.test(code) ? ` (${code})` : "";
        return result(`Failed to save the handoff${detail}.`, true);
      }
    },
  );
}
