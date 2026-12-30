import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getDb } from "../db/client.js";
import { formatHandoffForAgent, getHandoff, gitDiscoveryEnv, handoffScope, startupHandoffAgeLimit } from "../lib/handoff.js";
import { canonicalRepoName } from "../lib/repo.js";
import { getWorkspaceRoot } from "../lib/workspace.js";

export const GET_HANDOFF_DESCRIPTION =
  "Read the active handoff for this workspace's local repository: the goal, current state and next step of an unfinished task, with when it was last updated. Handoffs are saved with the fossel handoff CLI or the opt-in save_handoff tool, and replaced or cleared only with the CLI; this tool never writes. The server resolves the repository from its configured workspace; callers cannot choose another repository or path. Returns a clear no-handoff result when none is saved. Handoffs are working state, separate from durable memories, so get_context and search_memory never return them.";

export function registerGetHandoffTool(server: McpServer): void {
  server.registerTool(
    "get_handoff",
    {
      description: GET_HANDOFF_DESCRIPTION,
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const workspace = getWorkspaceRoot();
        const gitEnv = gitDiscoveryEnv();
        const located = handoffScope(workspace, gitEnv);
        if (!located.ok) {
          return { isError: true, content: [{ type: "text", text: located.message }] };
        }
        const handoff = getHandoff(getDb(), located.scope.key);
        // Only a missing handoff needs a derived label; it is computed without alias writes.
        const label = handoff ? handoff.repo : canonicalRepoName(workspace, { gitEnv }).displayName;
        const ageLimit = startupHandoffAgeLimit(workspace);
        const staleHours = ageLimit.status === "valid" ? ageLimit.hours : undefined;
        return { content: [{ type: "text", text: formatHandoffForAgent(handoff, label, Math.floor(Date.now() / 1000), { staleHours }) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown error while reading the handoff.";
        return { isError: true, content: [{ type: "text", text: `Failed to read the handoff: ${message}` }] };
      }
    },
  );
}
