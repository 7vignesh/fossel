#!/usr/bin/env node
/**
 * Optional LangGraph.js example: wire Fossel's MCP tools into a small local
 * StateGraph (repo-scoped recall, then a reviewed proposal).
 *
 * Fossel stays outside this framework's dependencies. Install the optional
 * packages yourself:
 *
 *   npm install --no-save @langchain/mcp-adapters@^2.0.0 @langchain/core@^1.2.6 @langchain/langgraph@^1.4.13 zod
 *
 * Run from the repository whose memory you want:
 *
 *   node examples/langgraph-fossel-memory.mjs
 *
 * The repository should opt into explicit review in .fossel/config.json:
 *
 *   { "writePolicy": "reviewed" }
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertPendingNotRecalled,
  fosselAdapterConfig,
  importOptional,
  installInstructions,
  proposeMemory,
  recallMemory,
  reviewInstructions,
} from "./langchain-fossel-common.mjs";

export function makeRecallNode(tools) {
  return async (state) => ({
    memoryContext: await recallMemory(tools, state.query),
  });
}

export function makeProposeNode(tools, note) {
  return async () => ({
    proposal: await proposeMemory(tools, note),
  });
}

export async function createMemoryGraph({ tools, note }) {
  const [{ StateGraph, StateSchema, START, END }, z] = await Promise.all([
    importOptional("@langchain/langgraph", installInstructions()),
    importOptional("zod", installInstructions()),
  ]);

  const MemoryState = new StateSchema({
    query: z.string(),
    memoryContext: z.string(),
    proposal: z.string(),
  });

  return new StateGraph(MemoryState)
    .addNode("recall", makeRecallNode(tools))
    .addNode("propose", makeProposeNode(tools, note))
    .addEdge(START, "recall")
    .addEdge("recall", "propose")
    .addEdge("propose", END)
    .compile();
}

async function main() {
  const repoRoot = resolve(process.cwd());
  const note =
    process.env.FOSSEL_EXAMPLE_NOTE ||
    "LangGraph example convention: run the smoke test before tagging a release.";
  const query = process.env.FOSSEL_EXAMPLE_QUERY || "LangGraph example smoke test";

  const { MCPAdapter } = await importOptional(
    "@langchain/mcp-adapters",
    installInstructions(),
  );
  const adapter = new MCPAdapter(fosselAdapterConfig(repoRoot));
  try {
    const tools = await adapter.listTools();
    const graph = await createMemoryGraph({ tools, note });
    const result = await graph.invoke({ query });

    console.log(`Recall before proposal:\n${result.memoryContext}\n`);
    console.log(`Proposal response:\n${result.proposal}\n`);

    const pendingRecall = await recallMemory(tools, query);
    assertPendingNotRecalled(pendingRecall, note);
    console.log(
      `Recall while pending (proposal intentionally absent):\n${pendingRecall}\n`,
    );
    console.log(reviewInstructions());
  } finally {
    await adapter.close();
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(process.argv[1]) === realpathSync(self);
  } catch {
    return resolve(process.argv[1]) === self;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(error?.message ?? String(error));
    process.exit(1);
  });
}
