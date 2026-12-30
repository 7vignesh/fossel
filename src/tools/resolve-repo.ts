import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { resolveRepo } from "../lib/repo.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  policyAllowsBookkeeping,
  resolveWritePolicy,
} from "../lib/write-policy.js";

const resolveRepoInputSchema = {
  cwd: z.string().trim().min(1).optional(),
};

export function registerResolveRepoTool(server: McpServer): void {
  server.registerTool(
    "resolve_repo",
    {
      description:
        "Use when you need to confirm which canonical repo key the current workspace resolves to, or when the user asks where memories are being stored. Returns the canonical key, aliases, working directory, detected git remote, and resolution source.",
      inputSchema: resolveRepoInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ cwd }) => {
      try {
        const db = getDb();
        const workspace = getWorkspaceRoot();
        const target = cwd?.trim() || workspace;
        const resolved = resolveRepo(target, db, {
          persistAliases: policyAllowsBookkeeping(resolveWritePolicy(workspace)),
        });

        const payload = {
          canonical: resolved.canonical,
          label: resolved.label,
          aliases: resolved.aliases,
          cwd: resolved.cwd,
          gitRemote: resolved.gitRemote,
          source: resolved.source,
        };

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(payload, null, 2),
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown error while resolving repo.";
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to resolve repo: ${message}`,
            },
          ],
        };
      }
    },
  );
}
