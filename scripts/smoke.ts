import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

interface ToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}

function extractFirstText(result: ToolResult): string {
  const textContent = result.content?.find((item) => item.type === "text");
  if (!textContent?.text) {
    throw new Error("Tool result did not include text content.");
  }

  return textContent.text;
}

function assertToolSuccess(result: ToolResult, toolName: string): void {
  if (result.isError) {
    throw new Error(`${toolName} returned an MCP error: ${extractFirstText(result)}`);
  }
}

function extractMemoryId(message: string): string {
  const match = /Stored memory ([A-Za-z0-9_-]+)/.exec(message);
  if (!match?.[1]) {
    throw new Error(`Could not parse memory id from message: ${message}`);
  }

  return match[1];
}

async function main(): Promise<void> {
  const repo = "github.com/acme/storefront";
  const client = new Client({
    name: "fossel-smoke-client",
    version: "0.1.0",
  });

  // Id-based tools only reach the workspace repository, so the server runs in a
  // scratch checkout whose remote resolves to the `repo` key used below.
  const workspace = mkdtempSync(join(tmpdir(), "fossel-smoke-ws-"));
  for (const args of [["init", "-q"], ["remote", "add", "origin", `https://${repo}.git`]]) {
    const git = spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
    if (git.status !== 0) throw new Error(`git ${args[0]} failed: ${git.stderr}`);
  }

  const transport = new StdioClientTransport({
    command: "node",
    args: [join(process.cwd(), "dist", "index.js")],
    cwd: workspace,
    env: {
      ...process.env,
      FOSSEL_DB_PATH: join(tmpdir(), `fossel-smoke-${Date.now()}.db`),
      // Smoke exercises the maintenance tools too, so opt into the full set.
      FOSSEL_TOOLS: "all",
    },
    stderr: "inherit",
  });

  await client.connect(transport);

  try {
    // The server reports the version from package.json. This runs against the
    // bundled dist/, so it also proves the lookup works from the built layout.
    const expectedVersion = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
    const reported = client.getServerVersion()?.version;
    if (reported !== expectedVersion) {
      throw new Error(`serverInfo.version is ${reported}, expected ${expectedVersion} from package.json`);
    }
    console.log(`serverInfo.version: ${reported}`);

    const storeResult = (await client.callTool({
      name: "store_context",
      arguments: {
        repo,
        type: "bug_fix",
        note: "Fixed websocket reconnect race by awaiting auth handshake.",
        tags: ["websocket", "race-condition"],
      },
    })) as ToolResult;
    assertToolSuccess(storeResult, "store_context");

    const storedText = extractFirstText(storeResult);
    console.log("store_context:", storedText);

    // remember should auto-infer type/tags and store a fresh row.
    const rememberResult = (await client.callTool({
      name: "remember",
      arguments: {
        repo,
        note: "JWT lives in localStorage and 401 redirects the user to /login.",
      },
    })) as ToolResult;
    assertToolSuccess(rememberResult, "remember");
    console.log("remember:", extractFirstText(rememberResult));

    // Storing the same note again (only punctuation differs) should merge via
    // the normalized fast path instead of creating a second row.
    const rememberAgain = (await client.callTool({
      name: "remember",
      arguments: {
        repo,
        note: "JWT lives in localStorage and 401 redirects the user to /login!!!",
      },
    })) as ToolResult;
    assertToolSuccess(rememberAgain, "remember (dedupe)");
    const dedupedText = extractFirstText(rememberAgain);
    if (!/Merged into memory/.test(dedupedText)) {
      throw new Error(`Expected merge but got: ${dedupedText}`);
    }
    console.log("remember (dedupe):", dedupedText);

    // A related-but-not-duplicate note that supersedes the prior one should
    // store a fresh row AND surface a conflict-review notice naming the
    // related memory, so the agent can reconcile it.
    const conflictResult = (await client.callTool({
      name: "remember",
      arguments: {
        repo,
        note: "JWT no longer lives in localStorage; we moved it to httpOnly cookies and 401 redirects to /login.",
      },
    })) as ToolResult;
    assertToolSuccess(conflictResult, "remember (conflict)");
    const conflictText = extractFirstText(conflictResult);
    if (!/Related existing memories/.test(conflictText)) {
      throw new Error(`Expected a conflict-review notice but got: ${conflictText}`);
    }
    console.log("remember (conflict):", conflictText);

    // Temporal grounding: a relative date in the note should be resolved to an
    // absolute date and stored as part of the note text.
    const temporalResult = (await client.callTool({
      name: "remember",
      arguments: {
        repo,
        note: "Migrated the cron scheduler to a queue last week.",
      },
    })) as ToolResult;
    assertToolSuccess(temporalResult, "remember (temporal)");
    console.log("remember (temporal):", extractFirstText(temporalResult));
    const groundedSearch = (await client.callTool({
      name: "search_memory",
      arguments: { query: "cron scheduler queue", repo, limit: 3 },
    })) as ToolResult;
    assertToolSuccess(groundedSearch, "search_memory (temporal)");
    const groundedText = extractFirstText(groundedSearch);
    if (!/last week = \d{4}-\d{2}-\d{2}/.test(groundedText)) {
      throw new Error(`Expected a grounded absolute date but got: ${groundedText}`);
    }
    console.log("search_memory (temporal): grounded date present");

    // infer=false stores the note verbatim without heuristic type/tag
    // inference (the agent supplied a pre-extracted fact).
    const verbatim = (await client.callTool({
      name: "remember",
      arguments: {
        repo,
        note: "Build artifacts are uploaded to the releases bucket.",
        type: "convention",
        tags: ["build", "release"],
        infer: false,
      },
    })) as ToolResult;
    assertToolSuccess(verbatim, "remember (infer=false)");
    const verbatimText = extractFirstText(verbatim);
    if (!/type convention/.test(verbatimText)) {
      throw new Error(`Expected supplied type to be used but got: ${verbatimText}`);
    }
    console.log("remember (infer=false):", verbatimText);

    // search_memory with a long, punctuation-heavy query should still surface
    // results (tokenization splits /api/auth into ["api","auth"]).
    const searchPathy = (await client.callTool({
      name: "search_memory",
      arguments: { query: "/api/auth jwt token", repo, limit: 5 },
    })) as ToolResult;
    assertToolSuccess(searchPathy, "search_memory (path query)");
    console.log("search_memory (path query):", extractFirstText(searchPathy));

    // pin_memory accepts numeric row_id.
    const pinResult = (await client.callTool({
      name: "pin_memory",
      arguments: { id: 2 },
    })) as ToolResult;
    assertToolSuccess(pinResult, "pin_memory (numeric)");
    console.log("pin_memory (numeric):", extractFirstText(pinResult));

    const getContextResult = (await client.callTool({
      name: "get_context",
      arguments: { repo, query: "auth", limit: 5, format: "markdown" },
    })) as ToolResult;
    assertToolSuccess(getContextResult, "get_context");
    console.log("get_context:", extractFirstText(getContextResult));

    const resolveResult = (await client.callTool({
      name: "resolve_repo",
      arguments: {},
    })) as ToolResult;
    assertToolSuccess(resolveResult, "resolve_repo");
    console.log("resolve_repo:", extractFirstText(resolveResult));

    const dedupeResult = (await client.callTool({
      name: "dedupe_repo",
      arguments: { repo, apply: false },
    })) as ToolResult;
    assertToolSuccess(dedupeResult, "dedupe_repo");
    console.log("dedupe_repo:", extractFirstText(dedupeResult));

    const getRepoResult = (await client.callTool({
      name: "get_repo_context",
      arguments: { repo, limit: 10 },
    })) as ToolResult;
    assertToolSuccess(getRepoResult, "get_repo_context");
    console.log("get_repo_context:", extractFirstText(getRepoResult));

    const searchResult = (await client.callTool({
      name: "search_memory",
      arguments: { query: "websocket reconnect auth handshake", repo, limit: 5 },
    })) as ToolResult;
    assertToolSuccess(searchResult, "search_memory");
    console.log("search_memory:", extractFirstText(searchResult));

    const deleteResult = (await client.callTool({
      name: "delete_memory",
      arguments: { id: 1 },
    })) as ToolResult;
    assertToolSuccess(deleteResult, "delete_memory (numeric)");
    console.log("delete_memory (numeric):", extractFirstText(deleteResult));

    console.log("Smoke test passed.");
  } finally {
    await transport.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Smoke test failed: ${message}`);
  process.exit(1);
});
