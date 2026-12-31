import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { repoKey } from "./helpers.js";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// @ts-expect-error plain .mjs example modules, no type declarations
import {
  assertPendingNotRecalled,
  extractProposalId,
  findFosselTool,
  fosselAdapterConfig,
  fosselServerConnection,
  installInstructions,
  reviewInstructions,
  runMemoryFlow,
  toolText,
} from "../examples/langchain-fossel-common.mjs";
// @ts-expect-error plain .mjs example module, no type declarations
import { makeProposeNode, makeRecallNode } from "../examples/langgraph-fossel-memory.mjs";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const SERVER = join(ROOT, "src", "index.ts");
const EXAMPLE_DIR = join(ROOT, "examples");

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("FOSSEL_") ||
      /^(GIT_|CLAUDE_)/i.test(key) ||
      ["CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT"].includes(key)
    ) {
      delete env[key];
    }
  }
  return env;
}

interface Workspace {
  dir: string;
  home: string;
  repo: string;
  dbPath: string;
  stateDir: string;
  cleanup: () => void;
}

function makeWorkspace(name: string): Workspace {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-langchain-")));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const repo = join(dir, name);
  mkdirSync(repo, { recursive: true });
  const git = spawnSync("git", ["init", "-q"], { cwd: repo, env: cleanEnv() });
  assert.equal(git.status, 0, String(git.stderr));
  return {
    dir,
    home,
    repo,
    dbPath: join(dir, "memory.db"),
    stateDir: join(dir, "state"),
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

function writeReviewedPolicy(repo: string): void {
  mkdirSync(join(repo, ".fossel"), { recursive: true });
  writeFileSync(
    join(repo, ".fossel", "config.json"),
    JSON.stringify({ writePolicy: "reviewed" }, null, 2),
    "utf8",
  );
}

function baseEnv(w: Workspace): NodeJS.ProcessEnv {
  return {
    ...cleanEnv(),
    HOME: w.home,
    USERPROFILE: w.home,
    CODEX_HOME: join(w.home, ".codex"),
    FOSSEL_DB_PATH: w.dbPath,
    FOSSEL_WORKSPACE: w.repo,
    FOSSEL_HOOK_STATE_DIR: w.stateDir,
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
}

function runInspect(w: Workspace, input: string) {
  return spawnSync(process.execPath, [tsxCli, CLI, "inspect"], {
    cwd: w.repo,
    input,
    encoding: "utf8",
    env: baseEnv(w),
  });
}

function countRows(dbPath: string, table: string, where = ""): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (
      db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get() as { n: number }
    ).n;
  } finally {
    db.close();
  }
}

function proposalRows(dbPath: string): Array<{
  id: string;
  repo: string;
  note: string;
  status: string;
  source_client: string;
}> {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare("SELECT id, repo, note, status, source_client FROM memory_proposals ORDER BY rowid")
      .all() as Array<{
      id: string;
      repo: string;
      note: string;
      status: string;
      source_client: string;
    }>;
  } finally {
    db.close();
  }
}

function memoryRepos(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (
      db.prepare("SELECT DISTINCT repo FROM memories ORDER BY repo").all() as Array<{
        repo: string;
      }>
    ).map((row) => row.repo);
  } finally {
    db.close();
  }
}

interface Invocation {
  tool: string;
  args: Record<string, unknown>;
}

/**
 * Minimal stand-in for `@langchain/mcp-adapters` MCPAdapter: it reads the same
 * adapter config the examples produce, launches the real local Fossel stdio
 * server instead of `npx`, and exposes discovered tools with the adapter's
 * default `fossel_` prefix.
 */
class MockMCPAdapter {
  config: { servers: Record<string, { command: string; args: string[]; cwd: string; env: Record<string, string> }> };
  invocations: Invocation[];
  client: Client | null;
  workspace: Workspace;

  constructor(config: MockMCPAdapter["config"], workspace: Workspace) {
    this.config = config;
    this.workspace = workspace;
    this.invocations = [];
    this.client = null;
  }

  async listTools() {
    const connection = this.config.servers.fossel;
    assert.equal(connection.command, "npx");
    assert.deepEqual(connection.args, ["-y", "fossel"]);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, SERVER],
      cwd: connection.cwd,
      stderr: "pipe",
      env: {
        ...baseEnv(this.workspace),
        ...connection.env,
      },
    });
    const client = new Client({ name: "langchain-example-mock", version: "1.0.0" });
    await client.connect(transport);
    this.client = client;
    const { tools } = await client.listTools();
    return tools.map((tool) => ({
      name: `fossel_${tool.name}`,
      invoke: async (args: Record<string, unknown> = {}) => {
        this.invocations.push({ tool: tool.name, args });
        const result = await client.callTool({ name: tool.name, arguments: args });
        if ((result as { isError?: boolean }).isError) {
          throw new Error(toolText(result));
        }
        return result;
      },
    }));
  }

  async close() {
    if (this.client) {
      const client = this.client;
      this.client = null;
      await client.close();
    }
  }
}

test("example connection, helper and install configuration stays local, explicit and framework-free", () => {
  const root = resolve("/tmp/example-repo");
  const connection = fosselServerConnection(root);
  assert.equal(connection.command, "npx");
  assert.deepEqual(connection.args, ["-y", "fossel"]);
  assert.equal(connection.cwd, root);
  assert.deepEqual(connection.env, {
    FOSSEL_WORKSPACE: root,
    FOSSEL_TOOLS: "core,propose_memory",
  });
  assert.equal(connection.stderr, "inherit");
  const serialized = JSON.stringify(fosselAdapterConfig(root));
  assert.doesNotMatch(serialized, /https?:\/\/|api[_-]?key|token|secret/i);

  const tools = [
    { name: "fossel_search_memory", invoke: async () => ({}) },
    { name: "search_memory", invoke: async () => ({}) },
    { name: "fossel_propose_memory", invoke: async () => ({}) },
  ];
  assert.equal(findFosselTool(tools, "search_memory").name, "fossel_search_memory");
  assert.equal(findFosselTool([{ name: "search_memory" }], "search_memory").name, "search_memory");
  assert.throws(
    () => findFosselTool(tools.slice(0, 1), "propose_memory"),
    /Fossel tool "fossel_propose_memory" was not discovered.*fossel_search_memory/,
  );

  assert.equal(toolText("plain"), "plain");
  assert.equal(toolText({ content: [{ type: "text", text: "a" }, { text: "b" }] }), "a\nb");
  assert.equal(toolText({ content: "direct" }), "direct");
  assert.equal(toolText({ contentBlocks: [{ text: "blocks" }] }), "blocks");
  assert.equal(toolText({ text: "field" }), "field");
  assert.equal(toolText(null), "");

  assert.equal(extractProposalId("Queued memory proposal abc123 for repo"), "abc123");
  assert.equal(extractProposalId("Duplicate pending memory proposal def456"), "def456");
  assert.equal(extractProposalId("Queued correction proposal ghi789 for repo"), "ghi789");
  assert.equal(extractProposalId("no proposal id here"), null);
  assert.doesNotThrow(() => assertPendingNotRecalled("nothing here", "pending note"));
  assert.throws(
    () => assertPendingNotRecalled("pending note appeared", "pending note"),
    /Pending proposal appeared in recall/,
  );

  assert.match(reviewInstructions(), /fossel inspect/);
  assert.match(reviewInstructions(), /approve <id>/);
  assert.match(reviewInstructions(), /Pending proposals stay out of recall, search and exports/);

  const install = installInstructions();
  assert.equal(
    install,
    "npm install --no-save @langchain/mcp-adapters@^2.0.0 @langchain/core@^1.2.6 @langchain/langgraph@^1.4.13 zod",
  );
  assert.match(installInstructions("langchain"), / zod langchain$/);
});

test("offline mock adapter runs recall, reviewed proposal, pending exclusion, approval and repo isolation", async () => {
  const w = makeWorkspace("langchain-repo-a");
  const otherRepo = join(w.dir, "langchain-repo-b");
  mkdirSync(otherRepo, { recursive: true });
  const git = spawnSync("git", ["init", "-q"], { cwd: otherRepo, env: cleanEnv() });
  assert.equal(git.status, 0, String(git.stderr));
  writeReviewedPolicy(w.repo);
  const other: Workspace = {
    ...w,
    repo: otherRepo,
  };
  const note =
    "LangChain example convention: run the smoke test before tagging. LANGCHAIN_MOCK_ALPHA.";
  const query = "smoke test before tagging";
  const adapter = new MockMCPAdapter(fosselAdapterConfig(w.repo), w);
  try {
    const tools = await adapter.listTools();
    const names = tools.map((tool) => tool.name);
    assert.ok(names.includes("fossel_search_memory"));
    assert.ok(names.includes("fossel_propose_memory"));
    assert.ok(names.includes("fossel_remember"));

    assert.doesNotMatch(
      toolText(await tools.find((t) => t.name === "fossel_get_context")!.invoke({ query, limit: 5 })),
      /LANGCHAIN_MOCK_ALPHA/,
    );
    await assert.rejects(
      () => tools.find((t) => t.name === "fossel_remember")!.invoke({ note: "Direct write must be refused." }),
      /writePolicy|write policy|reviewed|propose_memory/i,
    );

    const logs: string[] = [];
    const result = await runMemoryFlow({ tools, note, query, log: (line: string) => logs.push(line) });
    assert.doesNotMatch(result.before, /LANGCHAIN_MOCK_ALPHA/);
    assert.ok(result.proposalId, result.proposal);
    assert.match(result.proposal, new RegExp(`Queued memory proposal ${result.proposalId} for ${basename(w.repo)}`));
    assert.doesNotMatch(result.pendingRecall, /LANGCHAIN_MOCK_ALPHA/);
    assert.ok(logs.some((line) => line.includes("fossel inspect")));
    assert.ok(adapter.invocations.length >= 3);
    for (const invocation of adapter.invocations) {
      assert.equal("repo" in invocation.args, false, `${invocation.tool} passed a repo override`);
      assert.equal("sourceClient" in invocation.args, false, `${invocation.tool} passed sourceClient`);
    }
    assert.equal(countRows(w.dbPath, "memories"), 0);
    const pending = proposalRows(w.dbPath);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, "pending");
    assert.equal(pending[0].repo, repoKey(w.repo, cleanEnv()));
    assert.equal(pending[0].source_client, "langchain-example-mock");

    const shown = runInspect(w, `proposals\nproposal ${result.proposalId}\nquit\n`);
    assert.equal(shown.status, 0, shown.stderr);
    assert.match(shown.stdout, new RegExp(result.proposalId));
    assert.match(shown.stdout, /Status:\s+pending/);

    const approved = runInspect(w, `approve ${result.proposalId}\ny\nquit\n`);
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(approved.stdout, /Approved proposal; saved memory/);
    assert.equal(countRows(w.dbPath, "memories"), 1);
    assert.deepEqual(memoryRepos(w.dbPath), [repoKey(w.repo, cleanEnv())]);

    const recalled = await tools.find((t) => t.name === "fossel_get_context")!.invoke({ query, limit: 5 });
    assert.match(toolText(recalled), /LANGCHAIN_MOCK_ALPHA/);

    const otherAdapter = new MockMCPAdapter(fosselAdapterConfig(other.repo), other);
    try {
      const otherTools = await otherAdapter.listTools();
      const otherRecall = await otherTools.find((t) => t.name === "fossel_get_context")!.invoke({ query, limit: 5 });
      assert.doesNotMatch(toolText(otherRecall), /LANGCHAIN_MOCK_ALPHA/);
      const otherProposal = await otherTools
        .find((t) => t.name === "fossel_propose_memory")!
        .invoke({ note: "Other repo proposal should stay separate." });
      assert.match(toolText(otherProposal), /for langchain-repo-b/);
    } finally {
      await otherAdapter.close();
    }
    assert.deepEqual(memoryRepos(w.dbPath), [repoKey(w.repo, cleanEnv())]);
    assert.equal(countRows(w.dbPath, "memory_proposals"), 2);
    assert.equal(countRows(w.dbPath, "memory_proposals", `WHERE repo = '${repoKey(otherRepo, cleanEnv())}'`), 1);
  } finally {
    await adapter.close();
    w.cleanup();
  }
});

test("LangGraph nodes recall and propose through the same Fossel tools without a model", async () => {
  const w = makeWorkspace("langgraph-repo");
  writeReviewedPolicy(w.repo);
  const note = "LangGraph example convention: run the smoke test before tagging. LANGGRAPH_MOCK_NOTE.";
  const query = "smoke test before tagging";
  const adapter = new MockMCPAdapter(fosselAdapterConfig(w.repo), w);
  try {
    const tools = await adapter.listTools();
    const recall = makeRecallNode(tools);
    const propose = makeProposeNode(tools, note);

    const before = await recall({ query });
    assert.doesNotMatch(before.memoryContext, /LANGGRAPH_MOCK_NOTE/);
    const proposed = await propose({});
    assert.match(proposed.proposal, /Queued memory proposal/);
    const proposalId = extractProposalId(proposed.proposal);
    assert.ok(proposalId, proposed.proposal);

    const whilePending = await recall({ query });
    assert.doesNotMatch(whilePending.memoryContext, /LANGGRAPH_MOCK_NOTE/);
    const rows = proposalRows(w.dbPath);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, proposalId);
    assert.equal(rows[0].status, "pending");
    assert.equal(rows[0].repo, repoKey(w.repo, cleanEnv()));
    assert.equal(countRows(w.dbPath, "memories"), 0);
    for (const invocation of adapter.invocations) {
      assert.equal("repo" in invocation.args, false, `${invocation.tool} passed a repo override`);
      assert.equal("sourceClient" in invocation.args, false, `${invocation.tool} passed sourceClient`);
    }
  } finally {
    await adapter.close();
    w.cleanup();
  }
});

test("missing optional framework packages exit non-zero with install instructions before connecting", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-langchain-missing-"));
  try {
    for (const file of [
      "langchain-fossel-common.mjs",
      "langchain-fossel-memory.mjs",
      "langgraph-fossel-memory.mjs",
    ]) {
      copyFileSync(join(EXAMPLE_DIR, file), join(dir, file));
    }
    const installPattern =
      /npm install --no-save @langchain\/mcp-adapters@\^2\.0\.0 @langchain\/core@\^1\.2\.6 @langchain\/langgraph@\^1\.4\.13 zod/;
    const linkDir = join(dir, "linked");
    let linkCreated = false;
    try {
      symlinkSync(dir, linkDir, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch {
      // Some Windows environments disallow directory links; the direct path still runs.
    }
    for (const file of ["langchain-fossel-memory.mjs", "langgraph-fossel-memory.mjs"]) {
      for (const cwd of linkCreated ? [dir, linkDir] : [dir]) {
        const result = spawnSync(process.execPath, [join(cwd, file)], {
          cwd,
          encoding: "utf8",
          env: { ...cleanEnv(), HOME: dir, npm_config_cache: join(dir, "npm-cache") },
        });
        assert.notEqual(result.status, 0, `${file} should fail without optional packages`);
        assert.equal(result.stdout, "", `${file} should not print partial output`);
        assert.match(result.stderr, /Optional package "@langchain\/mcp-adapters" is not installed/);
        assert.match(result.stderr, installPattern);
        assert.doesNotMatch(result.stderr, /npx|fossel inspect/);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("integration docs cover versions, install, review flow, limits and README links", () => {
  const doc = readFileSync(join(EXAMPLE_DIR, "langchain-langgraph-memory.md"), "utf8");
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  for (const needle of [
    "Node.js 20.10",
    "@langchain/mcp-adapters@^2.0.0",
    "@langchain/core@^1.2.6",
    "@langchain/langgraph@^1.4.13",
    "npm install --no-save @langchain/mcp-adapters@^2.0.0",
    "FOSSEL_WORKSPACE",
    "FOSSEL_TOOLS=core,propose_memory",
    'writePolicy": "reviewed"',
    "propose_memory",
    "fossel inspect",
    "approve <id>",
    "npx tsx --test tests/langchain-integration-examples.test.ts",
    "No live LangChain/LangGraph model run was performed",
    "Python LangChain's `langchain[mcp]>=1.4.0` beta",
    "No API keys",
  ]) {
    assert.ok(doc.includes(needle), `missing doc statement: ${needle}`);
  }
  assert.match(doc, /## Limitations/);
  assert.match(doc, /## Offline\/mock smoke/);
  assert.doesNotMatch(doc, /ghp_|sk-[A-Za-z0-9]{16,}|BEGIN (RSA |OPENSSH )?PRIVATE KEY/);
  assert.match(doc, /\[Fossel repository write policy\]\(\.\.\/docs\/cli\.md#repository-write-policy\)/);
  assert.match(readFileSync(join(ROOT, "docs", "cli.md"), "utf8"), /^## Repository write policy$/m);
  assert.ok(
    readme.includes("examples/langchain-langgraph-memory.md"),
    "README must link the LangChain/LangGraph integration examples",
  );
  assert.match(
    readme,
    /LangChain[\s\S]{0,120}LangGraph[\s\S]{0,400}examples\/langchain-langgraph-memory\.md/,
  );
});
