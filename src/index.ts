#!/usr/bin/env node

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getDb, initDb } from "./db/client.js";
import { serverInstructionsFor } from "./lib/agent-guidance.js";
import { recordAccess } from "./lib/access.js";
import { fetchRepoContext, formatContext } from "./lib/context.js";
import { capResponseText, fitRowsToBudget, MCP_RESPONSE_TEXT_LIMIT, withDisplayNotes } from "./lib/note-limits.js";
import { resolveRepo } from "./lib/repo.js";
import { resolveToolSelection, type ToolName } from "./lib/tool-surface.js";
import { getVersion } from "./lib/version.js";
import { getWorkspaceRoot } from "./lib/workspace.js";
import {
  policyAllowsBookkeeping,
  resolveWritePolicy,
} from "./lib/write-policy.js";
import { registerConsolidateTool } from "./tools/consolidate.js";
import { registerDedupeRepoTool } from "./tools/dedupe-repo.js";
import { registerDeleteMemoryTool } from "./tools/delete.js";
import { registerGetContextTool } from "./tools/get-context.js";
import { registerGetHandoffTool } from "./tools/get-handoff.js";
import { registerGetRepoContextTool } from "./tools/get-repo.js";
import { registerListReposTool } from "./tools/list-repos.js";
import { registerPinMemoryTool, registerUnpinMemoryTool } from "./tools/pin.js";
import {
  registerExportMemoriesTool,
  registerImportMemoriesTool,
} from "./tools/portability.js";
import { registerProposeMemoryTool } from "./tools/propose.js";
import { registerRememberTool } from "./tools/remember.js";
import { registerResolveRepoTool } from "./tools/resolve-repo.js";
import { registerSaveHandoffTool } from "./tools/save-handoff.js";
import { registerSearchMemoryTool } from "./tools/search.js";
import { registerStoreContextTool } from "./tools/store.js";
import { registerSummarizeRepoContextTool } from "./tools/summarize.js";
import { registerSupersedeMemoryTool } from "./tools/supersede.js";
import { registerUpdateMemoryTool } from "./tools/update.js";

export function resolveDbPath(): string {
  return (
    process.env.FOSSEL_DB_PATH?.trim() || join(homedir(), ".fossel", "memory.db")
  );
}

type ToolRegistrar = (server: McpServer) => void;

// Default agent surface (five core tools) and optional tools selected by FOSSEL_TOOLS.
const TOOL_REGISTRARS: Record<ToolName, ToolRegistrar> = {
  get_context: registerGetContextTool,
  search_memory: registerSearchMemoryTool,
  remember: registerRememberTool,
  supersede_memory: registerSupersedeMemoryTool,
  delete_memory: registerDeleteMemoryTool,
  propose_memory: registerProposeMemoryTool,
  get_handoff: registerGetHandoffTool,
  save_handoff: registerSaveHandoffTool,
  resolve_repo: registerResolveRepoTool,
  dedupe_repo: registerDedupeRepoTool,
  consolidate_memory: registerConsolidateTool,
  store_context: registerStoreContextTool,
  get_repo_context: registerGetRepoContextTool,
  update_memory: registerUpdateMemoryTool,
  pin_memory: registerPinMemoryTool,
  unpin_memory: registerUnpinMemoryTool,
  summarize_repo_context: registerSummarizeRepoContextTool,
  list_repos: registerListReposTool,
  export_memories: registerExportMemoriesTool,
  import_memories: registerImportMemoriesTool,
};

/**
 * Register a static MCP resource that previews the workspace's top memories.
 * Clients that auto-list resources on connect (Cursor, Claude Desktop) will
 * surface this without a tool call, giving Fossel a "the agent just knows"
 * feel on session start. Clients that don't list resources can still call
 * `get_context` for the same data.
 */
function registerStartupContextResource(server: McpServer): void {
  server.registerResource(
    "fossel-startup-context",
    "fossel://context/current-repo",
    {
      title: "Fossel: current repo context",
      description:
        "Top pinned and recent memories for the current workspace. Read this at the start of a session to ground the conversation in prior context.",
      mimeType: "text/markdown",
    },
    async (uri) => {
      try {
        const db = getDb();
        const workspace = getWorkspaceRoot();
        const policy = resolveWritePolicy(workspace);
        const bookkeeping = policyAllowsBookkeeping(policy);
        const resolved = resolveRepo(workspace, db, { persistAliases: bookkeeping });
        const rows = fetchRepoContext(db, resolved.canonical, 5, undefined, {
          recordAccess: false,
          backfillEmbeddings: bookkeeping,
        });
        const fitted = fitRowsToBudget(
          withDisplayNotes(rows),
          (shown) => formatContext(shown, { repo: resolved.canonical, format: "markdown" }),
          MCP_RESPONSE_TEXT_LIMIT,
        );
        const text = capResponseText(rows.length === 0 ? formatContext(rows, { repo: resolved.canonical, format: "markdown" }) : fitted.text);
        if (bookkeeping) recordAccess(db, fitted.delivered.map((row) => row.row_id));

        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/markdown",
              text,
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "text/markdown",
              text: `# Fossel context unavailable\n\n${message}`,
            },
          ],
        };
      }
    },
  );
}

export async function startServer(): Promise<void> {
  const dbPath = resolveDbPath();
  initDb(dbPath);

  const server = new McpServer(
    {
      name: "fossel",
      version: getVersion(),
    },
    {
      instructions: serverInstructionsFor(resolveWritePolicy(getWorkspaceRoot())),
    },
  );

  // Keep the default surface small so agents can choose reliably. Set
  // FOSSEL_TOOLS=all for all 20 tools, or a selective list such as
  // FOSSEL_TOOLS=core,propose_memory or core,get_handoff,save_handoff; unrecognized values
  // stay on the five core tools.
  const selection = resolveToolSelection(process.env.FOSSEL_TOOLS);
  if (selection.warning) {
    console.error(selection.warning);
  }
  for (const toolName of selection.toolNames) {
    TOOL_REGISTRARS[toolName](server);
  }

  registerStartupContextResource(server);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const entryPath = process.argv[1];
const currentPath = fileURLToPath(import.meta.url);

if (entryPath && currentPath === resolve(entryPath)) {
  startServer().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Fossel server failed to start: ${message}`);
    process.exit(1);
  });
}
