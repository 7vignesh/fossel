/**
 * Shared helpers for the optional LangChain and LangGraph Fossel examples.
 *
 * Fossel stays a memory layer: these examples connect to its local stdio MCP
 * server through the frameworks' supported MCP clients. Nothing here imports a
 * framework package, so Fossel keeps no LangChain/LangGraph dependency.
 */

import { resolve } from "node:path";

/**
 * Local stdio connection for the official MCPAdapter configuration:
 *
 *   new MCPAdapter({ servers: { fossel: fosselServerConnection(repoRoot) } })
 *
 * The workspace and optional proposal tool are explicit; callers in these
 * examples never pass a `repo` or `sourceClient` override.
 */
export function fosselServerConnection(repoRoot = process.cwd()) {
  const root = resolve(repoRoot);
  return {
    command: "npx",
    args: ["-y", "fossel"],
    cwd: root,
    env: {
      FOSSEL_WORKSPACE: root,
      FOSSEL_TOOLS: "core,propose_memory",
    },
    stderr: "inherit",
  };
}

export function fosselAdapterConfig(repoRoot = process.cwd()) {
  return { servers: { fossel: fosselServerConnection(repoRoot) } };
}

export function findFosselTool(tools, name) {
  const prefixed = `fossel_${name}`;
  const tool =
    tools.find((candidate) => candidate.name === prefixed) ??
    tools.find((candidate) => candidate.name === name);
  if (!tool) {
    const available =
      tools.map((candidate) => candidate.name).sort().join(", ") || "(none)";
    throw new Error(
      `Fossel tool "${prefixed}" was not discovered. Available tools: ${available}`,
    );
  }
  return tool;
}

export function toolText(result) {
  if (typeof result === "string") return result;
  if (result == null) return "";
  const content = result.content ?? result.contentBlocks;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return typeof result.text === "string" ? result.text : "";
}

export async function recallMemory(tools, query) {
  // get_context defaults to the server's workspace repository. search_memory
  // without a repo searches all repositories, so it is not used for scoped recall.
  const context = findFosselTool(tools, "get_context");
  return toolText(await context.invoke({ query, limit: 5 }));
}

export async function proposeMemory(
  tools,
  note,
  { type = "convention", tags = ["integration", "example"] } = {},
) {
  const propose = findFosselTool(tools, "propose_memory");
  return toolText(await propose.invoke({ note, type, tags }));
}

export function extractProposalId(text) {
  return (
    /(?:Queued (?:memory|correction) proposal|Duplicate pending (?:memory|correction) proposal)\s+([A-Za-z0-9_-]+)/i.exec(
      text,
    )?.[1] ?? null
  );
}

export function assertPendingNotRecalled(recallText, note) {
  if (recallText.includes(note)) {
    throw new Error(
      "Pending proposal appeared in recall before human review. Refusing to continue.",
    );
  }
}

export function reviewInstructions() {
  return "Review pending proposals locally with `npx -y fossel inspect` (or `fossel inspect`): list `proposals`, inspect one, then `approve <id>` or `reject <id>`. Pending proposals stay out of recall, search and exports until approved.";
}

export async function runMemoryFlow({ tools, note, query, log = console.log }) {
  const before = await recallMemory(tools, query);
  log(`Recall before proposal:\n${before}\n`);

  const proposal = await proposeMemory(tools, note);
  log(`Proposal response:\n${proposal}\n`);
  const proposalId = extractProposalId(proposal);
  if (!proposalId) {
    throw new Error(`Fossel did not return a proposal id:\n${proposal}`);
  }

  const pendingRecall = await recallMemory(tools, query);
  assertPendingNotRecalled(pendingRecall, note);
  log(`Recall while pending (proposal intentionally absent):\n${pendingRecall}\n`);
  log(reviewInstructions());
  return { before, proposal, proposalId, pendingRecall };
}

export function installInstructions(...extraPackages) {
  return [
    "npm",
    "install",
    "--no-save",
    "@langchain/mcp-adapters@^2.0.0",
    "@langchain/core@^1.2.6",
    "@langchain/langgraph@^1.4.13",
    "zod",
    ...extraPackages,
  ].join(" ");
}

export async function importOptional(specifier, installCommand) {
  try {
    return await import(specifier);
  } catch (error) {
    const code = error?.code;
    const message = String(error?.message ?? error);
    if (
      code === "ERR_MODULE_NOT_FOUND" ||
      /Cannot find package|Cannot find module/.test(message)
    ) {
      throw new Error(
        `Optional package "${specifier}" is not installed.\nInstall the example dependencies with:\n  ${installCommand}`,
      );
    }
    throw error;
  }
}
