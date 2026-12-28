#!/usr/bin/env node
/**
 * Optional LangChain.js example: consume Fossel's MCP tools from an agent or
 * directly without a model.
 *
 * Fossel stays outside this framework's dependencies. Install the optional
 * packages yourself:
 *
 *   npm install --no-save @langchain/mcp-adapters@^2.0.0 @langchain/core@^1.2.6 @langchain/langgraph@^1.4.13 zod
 *
 * Run the default local flow from the repository whose memory you want:
 *
 *   node examples/langchain-fossel-memory.mjs
 *
 * Optional model-driven agent mode (requires the `langchain` package and a
 * provider/model you configure yourself; no credentials are stored here):
 *
 *   FOSSEL_EXAMPLE_MODEL="<provider:model>" node examples/langchain-fossel-memory.mjs --agent
 *
 * The repository should opt into explicit review in .fossel/config.json:
 *
 *   { "writePolicy": "reviewed" }
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fosselAdapterConfig,
  importOptional,
  installInstructions,
  runMemoryFlow,
} from "./langchain-fossel-common.mjs";

export async function connectFossel(MCPAdapterClass, repoRoot = process.cwd()) {
  const adapter = new MCPAdapterClass(fosselAdapterConfig(repoRoot));
  try {
    const tools = await adapter.listTools();
    return { adapter, tools };
  } catch (error) {
    await adapter.close().catch(() => {});
    throw error;
  }
}

export async function runAgentMode({
  tools,
  model,
  prompt,
  log = console.log,
}) {
  const { createAgent } = await importOptional(
    "langchain",
    installInstructions("langchain"),
  );
  const agent = createAgent({ model, tools });
  const result = await agent.invoke({
    messages: [{ role: "user", content: prompt }],
  });
  const last = result.messages.at(-1);
  const answer = last?.text ?? last?.content ?? "";
  log(typeof answer === "string" ? answer : JSON.stringify(answer));
  return result;
}

async function main() {
  const repoRoot = resolve(process.cwd());
  const args = new Set(process.argv.slice(2));
  const note =
    process.env.FOSSEL_EXAMPLE_NOTE ||
    "LangChain example convention: run the smoke test before tagging a release.";
  const query = process.env.FOSSEL_EXAMPLE_QUERY || "LangChain example smoke test";

  const { MCPAdapter } = await importOptional(
    "@langchain/mcp-adapters",
    installInstructions(),
  );
  const { adapter, tools } = await connectFossel(MCPAdapter, repoRoot);
  try {
    if (args.has("--agent") || process.env.FOSSEL_EXAMPLE_MODEL) {
      const model = process.env.FOSSEL_EXAMPLE_MODEL;
      if (!model) {
        throw new Error(
          "Set FOSSEL_EXAMPLE_MODEL to a LangChain provider:model identifier, or omit --agent for the offline tool flow.",
        );
      }
      const prompt =
        process.env.FOSSEL_EXAMPLE_PROMPT ||
        `Use the Fossel get_context tool for "${query}", then use propose_memory to propose this convention for review: ${note}. Report the tool results and tell the user to review in fossel inspect.`;
      await runAgentMode({ tools, model, prompt });
      return;
    }
    await runMemoryFlow({ tools, note, query });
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
