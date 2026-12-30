import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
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
import { dirname, join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runMigrations } from "../src/db/migrate.js";
import { EMBEDDING_DIM, EMBEDDING_VERSION } from "../src/lib/embeddings.js";
import { resolveRepositoryRoot } from "../src/lib/git-discovery.js";
import { handoffScope } from "../src/lib/handoff.js";
import { canonicalRepoName } from "../src/lib/repo.js";
import {
  AGENT_RULE_BLOCK_BODY,
  SERVER_INSTRUCTIONS,
  serverInstructionsFor,
} from "../src/lib/agent-guidance.js";
import { writeInvocationHint } from "../src/lib/agent-rules.js";
import { stopProposalGuidance } from "../src/lib/proposal-capture.js";
import {
  describeWritePolicy,
  policyAllowsBookkeeping,
  policyAllowsDirectWrites,
  policyAllowsHandoffWrites,
  policyAllowsProposals,
  resolveWritePolicy,
  writePolicyDenial,
  writePolicyState,
} from "../src/lib/write-policy.js";
import { insertMemory } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const SERVER = join(ROOT, "src", "index.ts");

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

function makeWorkspace(name = "project"): Workspace {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-policy-")));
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

function writeConfig(repo: string, value: unknown): void {
  mkdirSync(join(repo, ".fossel"), { recursive: true });
  writeFileSync(
    join(repo, ".fossel", "config.json"),
    typeof value === "string" ? value : JSON.stringify(value, null, 2),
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

interface Mcp {
  client: Client;
  close: () => Promise<void>;
}

async function connect(
  w: Workspace,
  options: { tools?: string; env?: Record<string, string> } = {},
): Promise<Mcp> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, SERVER],
    cwd: w.repo,
    stderr: "pipe",
    env: {
      ...baseEnv(w),
      ...(options.tools ? { FOSSEL_TOOLS: options.tools } : {}),
      ...options.env,
    },
  });
  const client = new Client({ name: "write-policy-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

function toolText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.find((item) => item.type === "text")?.text ?? "";
}

async function call(
  mcp: Mcp,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ text: string; isError: boolean }> {
  const result = await mcp.client.callTool({ name, arguments: args });
  return { text: toolText(result), isError: Boolean((result as { isError?: boolean }).isError) };
}

function runCli(
  w: Workspace,
  args: string[],
  options: { input?: string; cwd?: string } = {},
) {
  return spawnSync(process.execPath, [tsxCli, CLI, ...args], {
    cwd: options.cwd ?? w.repo,
    input: options.input,
    encoding: "utf8",
    env: baseEnv(w),
  });
}

function runHook(
  w: Workspace,
  event: "SessionStart" | "UserPromptSubmit" | "Stop",
  sessionId: string,
  extra: Record<string, unknown> = {},
  options: { env?: Record<string, string> } = {},
) {
  const payload = {
    session_id: sessionId,
    cwd: w.repo,
    hook_event_name: event,
    model: "synthetic-model",
    permission_mode: "default",
    transcript_path: join(w.dir, "never-read-transcript.jsonl"),
    ...(event === "SessionStart"
      ? { source: "startup" }
      : event === "UserPromptSubmit"
        ? {}
        : { stop_hook_active: false, background_tasks: [], session_crons: [] }),
    ...extra,
  };
  return spawnSync(process.execPath, [tsxCli, CLI, "hook", `claude:${event}`], {
    cwd: w.repo,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...baseEnv(w), ...options.env },
  });
}

function withDb<T>(w: Workspace, fn: (db: Database.Database) => T): T {
  const db = new Database(w.dbPath, { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function count(w: Workspace, table: string): number {
  return withDb(w, (db) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function seedMemory(w: Workspace, repo: string, note: string): { rowId: number; stableId: string } {
  const db = new Database(w.dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    const rowId = insertMemory(db, repo, note, { type: "convention", tags: ["seed"] });
    const row = db.prepare("SELECT id FROM memories WHERE rowid = ?").get(rowId) as { id: string };
    return { rowId, stableId: row.id };
  } finally {
    db.close();
  }
}

function seedStaleEmbedding(w: Workspace, rowId: number): void {
  const db = new Database(w.dbPath);
  try {
    db.prepare(
      "INSERT INTO memory_embeddings (memory_rowid, dim, version, vector, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(
      rowId,
      EMBEDDING_DIM,
      EMBEDDING_VERSION - 1,
      Buffer.alloc(EMBEDDING_DIM * 4, 1),
      123,
    );
  } finally {
    db.close();
  }
}

function memorySnapshot(w: Workspace): string {
  return JSON.stringify(
    withDb(w, (db) => ({
      memories: db.prepare("SELECT rowid, * FROM memories ORDER BY rowid").all(),
      embeddings: db
        .prepare(
          "SELECT memory_rowid, dim, version, hex(vector) AS vector, updated_at FROM memory_embeddings ORDER BY memory_rowid",
        )
        .all(),
      aliases: db.prepare("SELECT alias, canonical, created_at FROM repo_aliases ORDER BY alias").all(),
      proposals: db.prepare("SELECT rowid, * FROM memory_proposals ORDER BY rowid").all(),
      handoffs: db.prepare("SELECT rowid, * FROM repo_handoffs ORDER BY rowid").all(),
    })),
  );
}

type LinkKind = "symlink" | "junction";

/**
 * Create a directory link of the requested kind. Windows native directory
 * symlinks may require Developer Mode/elevation; junction is always attempted
 * there, while native symlink returns false when unavailable.
 */
function createDirectoryLink(target: string, linkPath: string, kind: LinkKind): boolean {
  mkdirSync(dirname(linkPath), { recursive: true });
  try {
    symlinkSync(target, linkPath, kind === "junction" ? "junction" : "dir");
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (
      process.platform === "win32" &&
      kind === "symlink" &&
      ["EPERM", "EACCES", "ENOSYS"].includes(code)
    ) {
      return false;
    }
    throw error;
  }
}

function assertMutationRefused(
  result: { text: string; isError: boolean },
  label: string,
  expected: RegExp = /writePolicy|write policy/i,
): void {
  assert.equal(result.isError, true, `${label} must be refused: ${result.text}`);
  assert.match(result.text, expected, label);
}

function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => void,
): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("resolveWritePolicy defaults to direct, parses valid values and fails closed on bad config", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-policy-unit-")));
  try {
    const git = spawnSync("git", ["init", "-q"], { cwd: dir, env: cleanEnv() });
    assert.equal(git.status, 0, String(git.stderr));
    assert.deepEqual(
      { ...resolveWritePolicy(dir), path: undefined },
      { status: "ok", policy: "direct", configured: false, path: undefined },
    );
    writeConfig(dir, { unrelated: true });
    const absent = resolveWritePolicy(dir);
    assert.equal(absent.status, "ok");
    assert.equal(absent.status === "ok" && absent.policy, "direct");
    assert.equal(absent.status === "ok" && absent.configured, false);

    for (const policy of ["direct", "reviewed", "read-only"] as const) {
      writeConfig(dir, { writePolicy: policy });
      const resolved = resolveWritePolicy(dir);
      assert.equal(resolved.status, "ok");
      assert.equal(resolved.status === "ok" && resolved.policy, policy);
      assert.equal(resolved.status === "ok" && resolved.configured, true);
    }

    for (const bad of [
      { writePolicy: "ReadOnly" },
      { writePolicy: "safe" },
      { writePolicy: true },
      { writePolicy: null },
      { writePolicy: 1 },
      "[1,2]",
      "{not json",
      '"reviewed"',
    ]) {
      writeConfig(dir, bad);
      const resolved = resolveWritePolicy(dir);
      assert.equal(resolved.status, "invalid", JSON.stringify(bad));
      assert.equal(policyAllowsDirectWrites(resolved), false);
      assert.equal(policyAllowsProposals(resolved), false);
      assert.equal(policyAllowsHandoffWrites(resolved), false);
      assert.equal(policyAllowsBookkeeping(resolved), false);
      assert.equal(writePolicyState(resolved), "invalid");
      assert.match(describeWritePolicy(resolved), /Write policy: unavailable/);
      assert.match(writePolicyDenial(resolved, "direct", "remember") ?? "", /configuration is invalid/);
    }

    // A directory or oversized config cannot establish a policy: fail closed.
    rmSync(join(dir, ".fossel", "config.json"), { force: true });
    mkdirSync(join(dir, ".fossel", "config.json"), { recursive: true });
    assert.equal(resolveWritePolicy(dir).status, "invalid");
    rmSync(join(dir, ".fossel", "config.json"), { recursive: true, force: true });
    writeConfig(dir, { writePolicy: "read-only", padding: "x".repeat(300 * 1024) });
    assert.equal(resolveWritePolicy(dir).status, "invalid");

    // Repo-root config applies from a subdirectory.
    writeConfig(dir, { writePolicy: "reviewed" });
    const sub = join(dir, "nested");
    mkdirSync(sub, { recursive: true });
    const fromSub = resolveWritePolicy(sub);
    assert.equal(fromSub.status, "ok");
    assert.equal(fromSub.status === "ok" && fromSub.policy, "reviewed");

    // Policy capability helpers.
    writeConfig(dir, { writePolicy: "reviewed" });
    const reviewed = resolveWritePolicy(dir);
    assert.equal(policyAllowsDirectWrites(reviewed), false);
    assert.equal(policyAllowsProposals(reviewed), true);
    assert.equal(policyAllowsHandoffWrites(reviewed), false);
    assert.equal(policyAllowsBookkeeping(reviewed), false);
    assert.equal(writePolicyDenial(reviewed, "proposal", "propose_memory"), null);
    assert.match(writePolicyDenial(reviewed, "direct", "remember") ?? "", /propose_memory/);
    assert.match(writePolicyDenial(reviewed, "handoff", "save_handoff") ?? "", /fossel handoff/);
    writeConfig(dir, { writePolicy: "read-only" });
    const readOnly = resolveWritePolicy(dir);
    assert.equal(policyAllowsProposals(readOnly), false);
    assert.match(writePolicyDenial(readOnly, "proposal", "propose_memory") ?? "", /read-only/);
    writeConfig(dir, { writePolicy: "direct" });
    const direct = resolveWritePolicy(dir);
    assert.equal(policyAllowsBookkeeping(direct), true);
    assert.equal(writePolicyDenial(direct, "direct", "remember"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("agent guidance and AGENTS.md blocks reflect the active write policy", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-guidance-")));
  try {
    const direct = resolveWritePolicy(dir);
    assert.equal(serverInstructionsFor(direct), SERVER_INSTRUCTIONS);
    assert.match(serverInstructionsFor(direct), /Only save without asking/);

    writeConfig(dir, { writePolicy: "reviewed" });
    const reviewed = resolveWritePolicy(dir);
    const reviewedInstructions = serverInstructionsFor(reviewed);
    assert.match(reviewedInstructions, /write policy is "reviewed"/i);
    assert.match(reviewedInstructions, /propose_memory/);
    assert.doesNotMatch(reviewedInstructions, /After an autonomous save/);

    writeConfig(dir, { writePolicy: "read-only" });
    const readOnlyInstructions = serverInstructionsFor(resolveWritePolicy(dir));
    assert.match(readOnlyInstructions, /write policy is "read-only"/i);
    assert.match(readOnlyInstructions, /all MCP write tools and proposals are refused/i);
    assert.match(readOnlyInstructions, /`fossel` CLI/);

    writeConfig(dir, "{broken json");
    const invalidInstructions = serverInstructionsFor(resolveWritePolicy(dir));
    assert.match(invalidInstructions, /configuration is invalid/i);
    assert.match(invalidInstructions, /all MCP writes are refused/i);

    writeConfig(dir, { writePolicy: "reviewed" });
    writeFileSync(join(dir, "AGENTS.md"), "# Existing\n\nKeep me.\n", "utf8");
    assert.ok(writeInvocationHint(dir)?.includes("AGENTS.md"));
    const reviewedBlock = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.match(reviewedBlock, /Keep me\./);
    assert.match(reviewedBlock, /Write policy is "reviewed"/i);
    assert.match(reviewedBlock, /propose_memory/);
    assert.match(AGENT_RULE_BLOCK_BODY, /Save with `remember` only durable facts/);

    writeConfig(dir, { writePolicy: "read-only" });
    writeInvocationHint(dir);
    const readOnlyAgents = readFileSync(join(dir, "AGENTS.md"), "utf8");
    assert.match(readOnlyAgents, /read-only/i);
    assert.doesNotMatch(readOnlyAgents, /with `remember` only durable facts/);
    const block = readOnlyAgents.slice(
      readOnlyAgents.indexOf("<!-- fossel:start -->"),
      readOnlyAgents.indexOf("<!-- fossel:end -->") + 20,
    );
    assert.ok(block.split("\n").length < 15, "policy block must stay under 15 lines");

    assert.doesNotMatch(stopProposalGuidance(), /write policy is "reviewed"/i);
    assert.match(stopProposalGuidance("reviewed"), /write policy is "reviewed"/i);
    assert.match(stopProposalGuidance("reviewed"), /supersedes_id/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("direct write policy preserves all existing MCP write behavior", async () => {
  const w = makeWorkspace();
  writeConfig(w.repo, { writePolicy: "direct" });
  const mcp = await connect(w, { tools: "all" });
  try {
    assert.match(mcp.client.getInstructions() ?? "", /Only save without asking/);
    const saved = await call(mcp, "remember", { note: "Direct policy convention alphadirect." });
    assert.equal(saved.isError, false, saved.text);
    const row = withDb(w, (db) =>
      db.prepare("SELECT rowid AS row_id, id FROM memories WHERE note LIKE '%alphadirect%'").get() as
        | { row_id: number; id: string }
        | undefined,
    );
    assert.ok(row, saved.text);
    assert.equal((await call(mcp, "update_memory", { id: row.row_id, content: "Direct policy convention alphadirect updated." })).isError, false);
    assert.equal((await call(mcp, "pin_memory", { id: row.row_id })).isError, false);
    assert.equal((await call(mcp, "unpin_memory", { id: row.row_id })).isError, false);
    assert.equal((await call(mcp, "propose_memory", { note: "Direct proposal betapending." })).isError, false);
    assert.equal((await call(mcp, "save_handoff", { goal: "Direct goal", state: "State", next: "Next" })).isError, false);
    assert.equal(count(w, "memory_proposals"), 1);
    assert.equal(count(w, "repo_handoffs"), 1);
    const superseded = await call(mcp, "remember", {
      note: "Direct policy replacement gammadirect.",
      supersedes_id: row.row_id,
    });
    assert.equal(superseded.isError, false, superseded.text);
    assert.equal(count(w, "memories"), 2);

    // Direct mode keeps explicit owner/repo writes; ID-based writes stay in the workspace repository (#327).
    const other = await call(mcp, "remember", {
      repo: "acme/other-repo",
      note: "Direct cross-repo convention deltaother.",
    });
    assert.equal(other.isError, false, other.text);
    const otherRow = withDb(w, (db) =>
      db.prepare("SELECT rowid AS row_id FROM memories WHERE repo = 'acme/other-repo' AND note LIKE '%deltaother%'").get() as
        | { row_id: number }
        | undefined,
    );
    assert.ok(otherRow, other.text);
    const crossUpdate = await call(mcp, "update_memory", { id: otherRow.row_id, content: "Direct cross-repo convention deltaother updated." });
    assert.equal(crossUpdate.isError, true);
    assert.match(crossUpdate.text, /not found in this repository/);
    const exported = await call(mcp, "export_memories", {});
    assert.equal(exported.isError, false, exported.text);
    // Direct filesystem export remains unchanged.
    const written = await call(mcp, "export_memories", { path: "direct-export.json" });
    assert.equal(written.isError, false, written.text);
    assert.ok(existsSync(join(w.repo, "direct-export.json")));
  } finally {
    await mcp.close();
    w.cleanup();
  }
});

test("reviewed policy refuses every direct mutation, keeps proposals pending, and allows human approval", async () => {
  const w = makeWorkspace();
  const seeded = seedMemory(w, canonicalRepoName(w.repo, { gitEnv: cleanEnv() }).canonical, "Seed convention alphaunique.");
  const otherSeed = seedMemory(w, "acme/other-repo", "Other repo target omegaother.");
  writeConfig(w.repo, {
    writePolicy: "reviewed",
    captureProposals: true,
    captureHandoffs: true,
  });
  const mcp = await connect(w, { tools: "all" });
  try {
    assert.equal((await mcp.client.listTools()).tools.length, 20, "policy must not expand or hide tools");
    const instructions = mcp.client.getInstructions() ?? "";
    assert.match(instructions, /write policy is "reviewed"/i);
    assert.match(instructions, /propose_memory/);
    const rememberTool = (await mcp.client.listTools()).tools.find((tool) => tool.name === "remember");
    assert.match(rememberTool?.description ?? "", /writePolicy is "reviewed"/);

    const before = {
      memories: count(w, "memories"),
      proposals: count(w, "memory_proposals"),
      handoffs: count(w, "repo_handoffs"),
      aliases: count(w, "repo_aliases"),
    };

    for (const [label, promise] of [
      ["remember", call(mcp, "remember", { note: "Reviewed direct single refused." })],
      ["remember batch", call(mcp, "remember", { notes: ["Reviewed batch one refused.", "Reviewed batch two refused."] })],
      ["remember inline batch", call(mcp, "remember", { note: ["Reviewed inline one refused.", { note: "Reviewed inline two refused." }] })],
      ["remember supersedes", call(mcp, "remember", { note: "Reviewed supersede refused.", supersedes_id: seeded.stableId })],
      ["remember cross-repo", call(mcp, "remember", { repo: "acme/other-repo", note: "Reviewed cross repo refused." })],
      ["supersede_memory", call(mcp, "supersede_memory", { id: seeded.stableId, reason: "nope" })],
      ["delete_memory", call(mcp, "delete_memory", { id: seeded.stableId })],
      ["update_memory", call(mcp, "update_memory", { id: seeded.stableId, content: "Reviewed update refused." })],
      ["store_context", call(mcp, "store_context", { type: "convention", note: "Reviewed store refused." })],
      ["store_context cross-repo", call(mcp, "store_context", { repo: "acme/other-repo", type: "convention", note: "Reviewed cross store refused." })],
      ["pin_memory", call(mcp, "pin_memory", { id: seeded.stableId })],
      ["unpin_memory", call(mcp, "unpin_memory", { id: seeded.stableId })],
      ["update_memory cross-repo id", call(mcp, "update_memory", { id: otherSeed.stableId, content: "Reviewed cross-repo update refused." })],
      ["delete_memory cross-repo id", call(mcp, "delete_memory", { id: otherSeed.stableId })],
      ["supersede_memory cross-repo id", call(mcp, "supersede_memory", { id: otherSeed.stableId })],
      ["pin_memory cross-repo id", call(mcp, "pin_memory", { id: otherSeed.stableId })],
      ["unpin_memory cross-repo id", call(mcp, "unpin_memory", { id: otherSeed.stableId })],
      ["dedupe_repo apply", call(mcp, "dedupe_repo", { apply: true })],
      ["save_handoff", call(mcp, "save_handoff", { goal: "Reviewed goal", state: "state", next: "next" })],
    ] as const) {
      assertMutationRefused(await promise, label);
    }
    const otherAfter = withDb(w, (db) =>
      db.prepare("SELECT note, pinned, valid_to FROM memories WHERE id = ?").get(otherSeed.stableId) as {
        note: string;
        pinned: number;
        valid_to: number | null;
      },
    );
    assert.deepEqual(otherAfter, { note: "Other repo target omegaother.", pinned: 0, valid_to: null });

    const exported = await call(mcp, "export_memories", {});
    assert.equal(exported.isError, false, exported.text);
    assertMutationRefused(
      await call(mcp, "import_memories", { data: exported.text }),
      "import_memories",
    );

    // Dry-run analysis remains available and must not mutate anything.
    const dryRun = await call(mcp, "dedupe_repo", {});
    assert.equal(dryRun.isError, false, dryRun.text);

    // Read tools stay available and do not write aliases or access counts.
    for (const [name, args] of [
      ["get_context", { query: "alphaunique" }],
      ["search_memory", { query: "alphaunique" }],
      ["get_repo_context", {}],
      ["summarize_repo_context", {}],
      ["consolidate_memory", {}],
      ["resolve_repo", {}],
      ["list_repos", {}],
      ["get_handoff", {}],
      ["export_memories", { repo: "acme/other-repo" }],
    ] as const) {
      const result = await call(mcp, name, args);
      assert.equal(result.isError, false, `${name}: ${result.text}`);
    }
    const afterReads = withDb(w, (db) => {
      const memory = db
        .prepare("SELECT access_count, note, pinned FROM memories WHERE id = ?")
        .get(seeded.stableId) as { access_count: number; note: string; pinned: number };
      return {
        memory,
        memories: (db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n,
        proposals: (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n,
        handoffs: (db.prepare("SELECT COUNT(*) AS n FROM repo_handoffs").get() as { n: number }).n,
        aliases: (db.prepare("SELECT COUNT(*) AS n FROM repo_aliases").get() as { n: number }).n,
      };
    });
    assert.equal(afterReads.memory.access_count, 0, "read-only bookkeeping must not mutate access counts");
    assert.equal(afterReads.memory.note, "Seed convention alphaunique.");
    assert.equal(afterReads.memory.pinned, 0);
    assert.equal(afterReads.memories, before.memories);
    assert.equal(afterReads.proposals, before.proposals);
    assert.equal(afterReads.handoffs, before.handoffs);
    assert.equal(afterReads.aliases, before.aliases, "reads must not persist aliases");

    // Proposals are the allowed path and remain pending until human approval.
    const proposed = await call(mcp, "propose_memory", {
      note: "Reviewed pending convention betaqueued.",
      type: "convention",
      tags: ["review"],
    });
    assert.equal(proposed.isError, false, proposed.text);
    const proposalId = /Queued memory proposal ([A-Za-z0-9_-]+) for project/.exec(proposed.text)?.[1];
    assert.ok(proposalId, proposed.text);
    assert.equal(count(w, "memories"), before.memories);
    assert.equal(
      withDb(w, (db) => (db.prepare("SELECT status FROM memory_proposals WHERE id = ?").get(proposalId) as { status: string }).status),
      "pending",
    );
    const hidden = await call(mcp, "search_memory", { query: "betaqueued" });
    assert.doesNotMatch(hidden.text, /Reviewed pending convention betaqueued/);

    const correction = await call(mcp, "propose_memory", {
      note: "Reviewed correction gammaupdated.",
      supersedes_id: seeded.stableId,
    });
    assert.equal(correction.isError, false, correction.text);
    const correctionId = /Queued correction proposal ([A-Za-z0-9_-]+) for project/.exec(correction.text)?.[1];
    assert.ok(correctionId, correction.text);
    assert.equal(count(w, "memories"), before.memories, "pending correction is not live");

    // Human review stays available through the local inspect CLI.
    const approved = runCli(w, ["inspect"], { input: `approve ${proposalId}\ny\nquit\n` });
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(approved.stdout, /Approved proposal; saved memory/);
    assert.equal(count(w, "memories"), before.memories + 1);
    const approvedCorrection = runCli(w, ["inspect"], { input: `approve ${correctionId}\ny\nquit\n` });
    assert.equal(approvedCorrection.status, 0, approvedCorrection.stderr);
    assert.match(approvedCorrection.stdout, /Approved correction proposal/);
    const lifecycle = withDb(w, (db) => ({
      old: db.prepare("SELECT valid_to FROM memories WHERE id = ?").get(seeded.stableId) as { valid_to: number | null },
      replacement: db.prepare("SELECT note FROM memories WHERE note = ?").get("Reviewed correction gammaupdated.") as { note: string } | undefined,
    }));
    assert.notEqual(lifecycle.old.valid_to, null);
    assert.ok(lifecycle.replacement);

    // FOSSEL_TOOLS selection cannot escalate or bypass the policy.
    for (const tools of ["core", "core,propose_memory"]) {
      const scoped = await connect(w, { tools });
      try {
        const names = (await scoped.client.listTools()).tools.map((tool) => tool.name);
        assertMutationRefused(await call(scoped, "remember", { note: "Scoped tools refused." }), `scoped ${tools} remember`);
        if (tools === "core") {
          assert.equal(names.includes("propose_memory"), false);
        } else {
          assert.equal(names.includes("propose_memory"), true);
          const scopedProposal = await call(scoped, "propose_memory", { note: "Scoped pending deltaqueued." });
          assert.equal(scopedProposal.isError, false, scopedProposal.text);
        }
      } finally {
        await scoped.close();
      }
    }

    // Hooks: proposal capture queues pending; handoff capture is blocked.
    const start = runHook(w, "SessionStart", "reviewed-session");
    assert.equal(start.status, 0, String(start.stderr));
    const stop = runHook(w, "Stop", "reviewed-session", {
      last_assistant_message: [
        "Durable and unfinished work.",
        "```fossel-memory",
        '{"note":"Reviewed hook proposal epsilonqueued."}',
        "```",
        "```fossel-handoff",
        '{"goal":"Reviewed hook handoff","state":"In progress","next":"Continue"}',
        "```",
      ].join("\n"),
    });
    assert.equal(stop.status, 0, String(stop.stderr));
    assert.equal(String(stop.stdout), "");
    assert.equal(
      withDb(w, (db) =>
        (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE note = 'Reviewed hook proposal epsilonqueued.' AND status = 'pending'").get() as { n: number }).n,
      ),
      1,
    );
    assert.equal(count(w, "repo_handoffs"), before.handoffs, "reviewed policy must block hook handoff capture");
  } finally {
    await mcp.close();
    w.cleanup();
  }
});

test("read-only policy refuses every MCP write including proposals, while CLI overrides and reads remain available", async () => {
  const w = makeWorkspace();
  const seeded = seedMemory(w, canonicalRepoName(w.repo, { gitEnv: cleanEnv() }).canonical, "Read-only seed zetaunique.");
  const otherSeed = seedMemory(w, "acme/other-repo", "Read-only other target thetaother.");
  // Queue one pending proposal while direct, then switch to read-only.
  writeConfig(w.repo, { writePolicy: "direct" });
  const direct = await connect(w, { tools: "core,propose_memory" });
  let pendingId: string | undefined;
  try {
    const queued = await call(direct, "propose_memory", { note: "Pre-policy pending etaproposal." });
    assert.equal(queued.isError, false, queued.text);
    pendingId = /Queued memory proposal ([A-Za-z0-9_-]+) for project/.exec(queued.text)?.[1];
    assert.ok(pendingId, queued.text);
  } finally {
    await direct.close();
  }
  writeConfig(w.repo, {
    writePolicy: "read-only",
    captureProposals: true,
    captureHandoffs: true,
  });
  const mcp = await connect(w, { tools: "all" });
  try {
    assert.match(mcp.client.getInstructions() ?? "", /write policy is "read-only"/i);
    const before = {
      memories: count(w, "memories"),
      proposals: count(w, "memory_proposals"),
      handoffs: count(w, "repo_handoffs"),
      aliases: count(w, "repo_aliases"),
    };
    for (const [label, promise] of [
      ["remember", call(mcp, "remember", { note: "Read-only direct refused." })],
      ["remember batch", call(mcp, "remember", { notes: ["Read-only batch one.", "Read-only batch two."] })],
      ["remember cross-repo", call(mcp, "remember", { repo: "acme/other-repo", note: "Read-only cross refused." })],
      ["supersede_memory", call(mcp, "supersede_memory", { id: seeded.stableId })],
      ["delete_memory", call(mcp, "delete_memory", { id: seeded.stableId })],
      ["update_memory", call(mcp, "update_memory", { id: seeded.stableId, content: "Read-only update refused." })],
      ["store_context", call(mcp, "store_context", { type: "convention", note: "Read-only store refused." })],
      ["pin_memory", call(mcp, "pin_memory", { id: seeded.stableId })],
      ["unpin_memory", call(mcp, "unpin_memory", { id: seeded.stableId })],
      ["update_memory cross-repo id", call(mcp, "update_memory", { id: otherSeed.stableId, content: "Read-only cross-repo update refused." })],
      ["delete_memory cross-repo id", call(mcp, "delete_memory", { id: otherSeed.stableId })],
      ["supersede_memory cross-repo id", call(mcp, "supersede_memory", { id: otherSeed.stableId })],
      ["pin_memory cross-repo id", call(mcp, "pin_memory", { id: otherSeed.stableId })],
      ["unpin_memory cross-repo id", call(mcp, "unpin_memory", { id: otherSeed.stableId })],
      ["dedupe_repo apply", call(mcp, "dedupe_repo", { apply: true })],
      ["propose_memory", call(mcp, "propose_memory", { note: "Read-only proposal refused." })],
      ["propose_memory correction", call(mcp, "propose_memory", { note: "Read-only correction refused.", supersedes_id: seeded.stableId })],
      ["import_memories", call(mcp, "import_memories", { data: "{}" })],
      ["save_handoff", call(mcp, "save_handoff", { goal: "Read-only goal", state: "state", next: "next" })],
    ] as const) {
      assertMutationRefused(await promise, label, /read-only|writePolicy|write policy/i);
    }
    const otherAfter = withDb(w, (db) =>
      db.prepare("SELECT note, pinned, valid_to FROM memories WHERE id = ?").get(otherSeed.stableId) as {
        note: string;
        pinned: number;
        valid_to: number | null;
      },
    );
    assert.deepEqual(otherAfter, { note: "Read-only other target thetaother.", pinned: 0, valid_to: null });
    assert.equal((await call(mcp, "dedupe_repo", {})).isError, false);

    const reads = await Promise.all([
      call(mcp, "get_context", { query: "zetaunique" }),
      call(mcp, "search_memory", { query: "zetaunique" }),
      call(mcp, "resolve_repo", {}),
      call(mcp, "get_handoff", {}),
      call(mcp, "export_memories", {}),
    ]);
    for (const result of reads) assert.equal(result.isError, false, result.text);
    const afterReads = withDb(w, (db) => ({
      memories: (db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n,
      proposals: (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n,
      handoffs: (db.prepare("SELECT COUNT(*) AS n FROM repo_handoffs").get() as { n: number }).n,
      aliases: (db.prepare("SELECT COUNT(*) AS n FROM repo_aliases").get() as { n: number }).n,
      access: (db.prepare("SELECT access_count FROM memories WHERE id = ?").get(seeded.stableId) as { access_count: number }).access_count,
    }));
    assert.deepEqual(afterReads, { ...before, access: 0 });

    // Human review and handoff CLI overrides remain available.
    const approved = runCli(w, ["inspect"], { input: `approve ${pendingId}\ny\nquit\n` });
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(approved.stdout, /Approved proposal; saved memory/);
    assert.equal(count(w, "memories"), before.memories + 1);
    const handoffSave = runCli(w, ["handoff", "save", "--goal", "Human override goal", "--state", "Saved", "--next", "Continue"]);
    assert.equal(handoffSave.status, 0, String(handoffSave.stderr));
    assert.match(String(handoffSave.stdout), /Saved the handoff/);
    const getHandoff = await call(mcp, "get_handoff", {});
    assert.match(getHandoff.text, /Human override goal/);

    // Hooks cannot write proposals or handoffs under read-only policy.
    const start = runHook(w, "SessionStart", "readonly-session");
    assert.equal(start.status, 0, String(start.stderr));
    const stop = runHook(w, "Stop", "readonly-session", {
      last_assistant_message: [
        "Read-only hooks should not write.",
        "```fossel-memory",
        '{"note":"Read-only hook proposal thetaqueued."}',
        "```",
        "```fossel-handoff",
        '{"goal":"Read-only hook handoff","state":"In progress","next":"Continue"}',
        "```",
      ].join("\n"),
    });
    assert.equal(stop.status, 0, String(stop.stderr));
    assert.equal(String(stop.stdout), "");
    assert.equal(count(w, "repo_handoffs"), 1, "only the human CLI handoff exists");
    assert.equal(
      withDb(w, (db) =>
        (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE note = 'Read-only hook proposal thetaqueued.'").get() as { n: number }).n,
      ),
      0,
    );
  } finally {
    await mcp.close();
    w.cleanup();
  }
});

test("malformed or invalid writePolicy fails closed for MCP tools and hooks while reads still work", async () => {
  for (const config of [
    "{not valid json",
    { writePolicy: "bogus", captureProposals: true, captureHandoffs: true },
    { writePolicy: true },
  ]) {
    const w = makeWorkspace();
    seedMemory(w, canonicalRepoName(w.repo, { gitEnv: cleanEnv() }).canonical, "Invalid config seed iotaunique.");
    writeConfig(w.repo, config);
    const mcp = await connect(w, { tools: "all" });
    try {
      assert.match(mcp.client.getInstructions() ?? "", /configuration is invalid/i);
      for (const [label, promise] of [
        ["remember", call(mcp, "remember", { note: "Invalid config remember refused." })],
        ["remember batch", call(mcp, "remember", { notes: ["Invalid batch one.", "Invalid batch two."] })],
        ["propose_memory", call(mcp, "propose_memory", { note: "Invalid config proposal refused." })],
        ["save_handoff", call(mcp, "save_handoff", { goal: "Invalid goal", state: "state", next: "next" })],
        ["import_memories", call(mcp, "import_memories", { data: "{}" })],
        ["dedupe_repo apply", call(mcp, "dedupe_repo", { apply: true })],
      ] as const) {
        assertMutationRefused(await promise, label, /configuration is invalid/);
      }
      const before = {
        memories: count(w, "memories"),
        proposals: count(w, "memory_proposals"),
        handoffs: count(w, "repo_handoffs"),
        aliases: count(w, "repo_aliases"),
      };
      const read = await call(mcp, "get_context", { query: "iotaunique" });
      assert.equal(read.isError, false, read.text);
      assert.match(read.text, /Invalid config seed/);
      assert.deepEqual(
        {
          memories: count(w, "memories"),
          proposals: count(w, "memory_proposals"),
          handoffs: count(w, "repo_handoffs"),
          aliases: count(w, "repo_aliases"),
        },
        before,
      );

      const start = runHook(w, "SessionStart", "invalid-session");
      assert.equal(start.status, 0, String(start.stderr));
      const stop = runHook(w, "Stop", "invalid-session", {
        last_assistant_message: [
          "```fossel-memory",
          '{"note":"Invalid config hook proposal should not queue."}',
          "```",
          "```fossel-handoff",
          '{"goal":"Invalid config hook handoff","state":"x","next":"y"}',
          "```",
        ].join("\n"),
      });
      assert.equal(stop.status, 0, String(stop.stderr));
      assert.equal(count(w, "memory_proposals"), 0);
      assert.equal(count(w, "repo_handoffs"), 0);

      const doctor = runCli(w, ["doctor"]);
      assert.equal(doctor.status, 0, String(doctor.stderr));
      assert.match(String(doctor.stdout), /Write policy: unavailable \(repository writePolicy is invalid/);
      const init = runCli(w, ["init", "--no-dedupe", "--no-mcp"]);
      assert.equal(init.status, 0, String(init.stderr));
      assert.match(String(init.stdout), /Warning: repository write policy configuration is invalid/);
    } finally {
      await mcp.close();
      w.cleanup();
    }
  }
});

test("doctor reports direct, reviewed and read-only policy and init preserves writePolicy", async () => {
  const w = makeWorkspace();
  try {
    const direct = runCli(w, ["doctor"]);
    assert.equal(direct.status, 0, String(direct.stderr));
    assert.match(String(direct.stdout), /Write policy: direct \(default; MCP writes allowed; set writePolicy/);

    writeConfig(w.repo, { writePolicy: "direct" });
    const configured = runCli(w, ["doctor"]);
    assert.match(String(configured.stdout), /Write policy: direct \(repository configuration; MCP writes allowed;/);

    writeConfig(w.repo, { writePolicy: "reviewed", captureProposals: true, captureHandoffs: true });
    const reviewed = runCli(w, ["doctor"]);
    assert.equal(reviewed.status, 0, String(reviewed.stderr));
    assert.match(String(reviewed.stdout), /Write policy: reviewed \(repository configuration only; direct MCP writes are refused/);
    assert.match(String(reviewed.stdout), /Handoff capture: blocked by write policy \(writePolicy is "reviewed"/);

    writeConfig(w.repo, { writePolicy: "read-only", captureProposals: true, captureHandoffs: true, startupHandoffMaxAgeHours: 48 });
    const readOnly = runCli(w, ["doctor"]);
    assert.equal(readOnly.status, 0, String(readOnly.stderr));
    assert.match(String(readOnly.stdout), /Write policy: read-only \(repository configuration only; all MCP writes and proposals are refused/);
    assert.match(String(readOnly.stdout), /Proposal capture: enabled .*Blocked by write policy \(read-only\)/);
    assert.match(String(readOnly.stdout), /Handoff capture: blocked by write policy \(writePolicy is "read-only"/);
    assert.match(String(readOnly.stdout), /Startup handoff freshness: 48 hours/);

    const agentic = runCli(w, ["init", "--agentic", "--no-dedupe", "--no-mcp"]);
    assert.equal(agentic.status, 0, String(agentic.stderr));
    const raw = JSON.parse(
      readFileSync(join(w.repo, ".fossel", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(raw.writePolicy, "read-only");
    assert.equal(raw.startupHandoffMaxAgeHours, 48);
    assert.equal(raw.captureProposals, true);
    assert.equal(raw.captureHandoffs, true);
    assert.match(String(agentic.stdout), /Repository write policy is "read-only"/);
  } finally {
    w.cleanup();
  }
});

test("write policy discovery ignores inherited Git env, fails closed when Git cannot verify a checkout, and falls back only outside Git", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-policy-discovery-")));
  try {
    const gitInit = (repo: string) => {
      mkdirSync(repo, { recursive: true });
      const git = spawnSync("git", ["init", "-q"], { cwd: repo, env: cleanEnv() });
      assert.equal(git.status, 0, String(git.stderr));
    };
    const restricted = join(dir, "restricted");
    gitInit(restricted);
    writeConfig(restricted, { writePolicy: "read-only" });
    const nested = join(restricted, "a", "b");
    mkdirSync(nested, { recursive: true });
    const other = join(dir, "other");
    gitInit(other);
    writeConfig(other, { writePolicy: "direct" });
    const nonGit = join(dir, "nongit");
    mkdirSync(nonGit, { recursive: true });
    writeConfig(nonGit, { writePolicy: "reviewed" });
    const nonGitDefault = join(dir, "nongit-empty");
    mkdirSync(nonGitDefault, { recursive: true });

    // Inherited repository-selection variables must not redirect config discovery.
    withEnv(
      { GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other, GIT_COMMON_DIR: join(other, ".git") },
      () => {
        const fromNested = resolveWritePolicy(nested);
        assert.equal(fromNested.status, "ok");
        assert.equal(fromNested.status === "ok" && fromNested.policy, "read-only");
        const fromNonGit = resolveWritePolicy(nonGit);
        assert.equal(fromNonGit.status, "ok");
        assert.equal(fromNonGit.status === "ok" && fromNonGit.policy, "reviewed");
      },
    );

    // Missing Git inside a checkout is unverifiable: fail closed instead of reading cwd.
    const emptyBin = join(dir, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    withEnv({ PATH: emptyBin, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined }, () => {
      const missingGit = resolveWritePolicy(nested);
      assert.equal(missingGit.status, "invalid");
      assert.match(
        missingGit.status === "invalid" ? missingGit.reason : "",
        /verify|Git|root/i,
      );

      // Genuinely non-Git directories still use the normal directory fallback.
      const fromNonGit = resolveWritePolicy(nonGit);
      assert.equal(fromNonGit.status, "ok");
      assert.equal(fromNonGit.status === "ok" && fromNonGit.policy, "reviewed");
      const fromDefault = resolveWritePolicy(nonGitDefault);
      assert.equal(fromDefault.status, "ok");
      assert.equal(fromDefault.status === "ok" && fromDefault.policy, "direct");
    });

    // Genuinely non-Git directories still use the normal directory fallback,
    // including when reached through a directory link; physical identity wins.
    const nonGitLinkTarget = join(dir, "nongit-link-target");
    mkdirSync(nonGitLinkTarget, { recursive: true });
    writeConfig(nonGitLinkTarget, { writePolicy: "reviewed" });
    const nonGitLink = join(dir, "nongit-link");
    symlinkSync(nonGitLinkTarget, nonGitLink, process.platform === "win32" ? "junction" : "dir");
    const linkedRoot = resolveRepositoryRoot(nonGitLink);
    assert.deepEqual(linkedRoot, {
      ok: true,
      root: realpathSync.native(nonGitLinkTarget),
      source: "directory",
    });
    const linkedPolicy = resolveWritePolicy(nonGitLink);
    assert.equal(linkedPolicy.status, "ok");
    assert.equal(linkedPolicy.status === "ok" && linkedPolicy.policy, "reviewed");

    // Missing or non-directory roots cannot establish a policy.
    assert.equal(resolveWritePolicy(join(dir, "does-not-exist")).status, "invalid");
    const file = join(dir, "not-a-dir.txt");
    writeFileSync(file, "x", "utf8");
    assert.equal(resolveWritePolicy(file).status, "invalid");
    const brokenLink = join(dir, "broken-link");
    try {
      symlinkSync(join(dir, "missing-target"), brokenLink, process.platform === "win32" ? "junction" : "dir");
      assert.equal(resolveWritePolicy(brokenLink).status, "invalid");
    } catch (error) {
      if (process.platform !== "win32") throw error;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("repository root discovery handles Git failures, timeouts, invalid output and stripped env deterministically", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-root-discovery-")));
  try {
    const root = join(dir, "repo");
    mkdirSync(root, { recursive: true });
    const git = spawnSync("git", ["init", "-q"], { cwd: root, env: cleanEnv() });
    assert.equal(git.status, 0, String(git.stderr));
    const nested = join(root, "a", "b");
    mkdirSync(nested, { recursive: true });
    const noGitRoot = join(dir, "plain");
    mkdirSync(noGitRoot, { recursive: true });
    const otherRoot = join(dir, "other-repo");
    mkdirSync(otherRoot, { recursive: true });
    const otherGit = spawnSync("git", ["init", "-q"], { cwd: otherRoot, env: cleanEnv() });
    assert.equal(otherGit.status, 0, String(otherGit.stderr));
    const probe = (result: {
      error?: unknown;
      status?: number | null;
      stdout?: string | null;
    }) => {
      let seenArgs: string[] = [];
      let seenOptions: Record<string, unknown> = {};
      const located = resolveRepositoryRoot(nested, {
        timeoutMs: 1234,
        env: { ...cleanEnv(), GIT_DIR: join(dir, "elsewhere"), GIT_WORK_TREE: dir },
        runGit: (args, options) => {
          seenArgs = args;
          seenOptions = options as unknown as Record<string, unknown>;
          return result;
        },
      });
      assert.deepEqual(seenArgs, ["rev-parse", "--show-toplevel"]);
      assert.equal(seenOptions.timeout, 1234);
      assert.equal((seenOptions.env as NodeJS.ProcessEnv).GIT_DIR, undefined);
      assert.equal((seenOptions.env as NodeJS.ProcessEnv).GIT_WORK_TREE, undefined);
      return located;
    };

    const timedOut = probe({
      error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      status: null,
      stdout: "",
    });
    assert.equal(timedOut.ok, false);
    assert.match(!timedOut.ok ? timedOut.reason : "", /timed out/i);

    const missing = probe({
      error: Object.assign(new Error("missing"), { code: "ENOENT" }),
      status: null,
      stdout: "",
    });
    assert.equal(missing.ok, false);
    assert.match(!missing.ok ? missing.reason : "", /Git was not found/i);

    const failed = probe({ status: 1, stdout: "" });
    assert.equal(failed.ok, false);
    assert.match(!failed.ok ? failed.reason : "", /did not report a repository root/i);

    const relative = probe({ status: 0, stdout: "relative/root" });
    assert.equal(relative.ok, false);
    assert.match(!relative.ok ? relative.reason : "", /invalid root/i);

    const unusable = probe({ status: 0, stdout: noGitRoot });
    assert.equal(unusable.ok, false);
    assert.match(!unusable.ok ? unusable.reason : "", /unusable root/i);

    const unrelated = probe({ status: 0, stdout: otherRoot });
    assert.equal(unrelated.ok, false);
    assert.match(!unrelated.ok ? unrelated.reason : "", /does not contain the physical workspace/i);

    const valid = probe({ status: 0, stdout: root });
    assert.deepEqual(valid, { ok: true, root, source: "git" });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("linked worktrees resolve policy from their own root and preserve shared handoff scope", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-policy-worktree-")));
  try {
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync(
        "git",
        [
          "-c", "user.name=Fossel Test",
          "-c", "user.email=test@fossel.invalid",
          "-c", "commit.gpgsign=false",
          ...args,
        ],
        { cwd, encoding: "utf8", env: cleanEnv() },
      );
      assert.equal(result.status, 0, result.stderr);
      return result;
    };
    const main = join(dir, "app");
    mkdirSync(main, { recursive: true });
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const worktree = join(dir, "app-feature");
    git(main, "worktree", "add", "-q", "-b", "feature", worktree);
    writeConfig(main, { writePolicy: "direct" });
    writeConfig(worktree, { writePolicy: "reviewed" });
    const nested = join(worktree, "pkg", "src");
    mkdirSync(nested, { recursive: true });

    const resolved = resolveWritePolicy(nested);
    assert.equal(resolved.status, "ok");
    assert.equal(resolved.status === "ok" && resolved.policy, "reviewed");
    assert.deepEqual(resolveRepositoryRoot(nested), {
      ok: true,
      root: realpathSync.native(worktree),
      source: "git",
    });

    // Linked worktrees keep the existing shared physical handoff scope.
    const mainScope = handoffScope(main, cleanEnv());
    const worktreeScope = handoffScope(worktree, cleanEnv());
    const nestedScope = handoffScope(nested, cleanEnv());
    assert.equal(mainScope.ok, true);
    assert.equal(worktreeScope.ok, true);
    assert.equal(nestedScope.ok, true);
    assert.equal(mainScope.ok && worktreeScope.ok && mainScope.scope.key === worktreeScope.scope.key, true);
    assert.equal(worktreeScope.ok && nestedScope.ok && worktreeScope.scope.key === nestedScope.scope.key, true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("export_memories keeps JSON responses but refuses filesystem path writes under restricted policies", async () => {
  for (const [label, config] of [
    ["reviewed", { writePolicy: "reviewed" }],
    ["read-only", { writePolicy: "read-only" }],
    ["invalid", { writePolicy: "bogus" }],
  ] as const) {
    const w = makeWorkspace();
    seedMemory(w, canonicalRepoName(w.repo, { gitEnv: cleanEnv() }).canonical, `Export policy seed ${label} lambdaunique.`);
    writeConfig(w.repo, config);
    const mcp = await connect(w, { tools: "all" });
    try {
      const exportTool = (await mcp.client.listTools()).tools.find((tool) => tool.name === "export_memories");
      assert.match(exportTool?.description ?? "", /filesystem path writes are refused/i);
      const before = memorySnapshot(w);
      const refused = await call(mcp, "export_memories", { path: "blocked-export.json" });
      assert.equal(refused.isError, true, `${label}: ${refused.text}`);
      assert.match(refused.text, /write policy|writePolicy|configuration is invalid|path/i, label);
      assert.equal(existsSync(join(w.repo, "blocked-export.json")), false, `${label}: no file written`);

      const inline = await call(mcp, "export_memories", {});
      assert.equal(inline.isError, false, `${label}: ${inline.text}`);
      const parsed = JSON.parse(inline.text) as { format: string; memories: Array<{ note: string }> };
      assert.equal(parsed.format, "fossel-export");
      assert.ok(parsed.memories.some((memory) => memory.note.includes("lambdaunique")));
      assert.equal(memorySnapshot(w), before, `${label}: export performs no database writes`);
    } finally {
      await mcp.close();
      w.cleanup();
    }
  }
});

test("restricted policies do not persist embeddings during retrieval or hooks; direct policy still backfills", { timeout: 180_000 }, async () => {
  for (const [label, config] of [
    ["reviewed", { writePolicy: "reviewed" }],
    ["read-only", { writePolicy: "read-only" }],
    ["invalid", { writePolicy: "bogus" }],
  ] as const) {
    const w = makeWorkspace();
    writeConfig(w.repo, config);
    seedMemory(w, canonicalRepoName(w.repo, { gitEnv: cleanEnv() }).canonical, "Missing vector memory omegamissing.");
    const stale = seedMemory(w, canonicalRepoName(w.repo, { gitEnv: cleanEnv() }).canonical, "Stale vector memory omegastale.");
    seedStaleEmbedding(w, stale.rowId);
    const before = memorySnapshot(w);
    const mcp = await connect(w, { tools: "all", env: { FOSSEL_EMBEDDINGS: "1" } });
    try {
      assert.match(before, /"version":\s*1/, "stale fixture must start with an outdated vector");

      const context = await call(mcp, "get_context", { query: "vector memory missing stale" });
      assert.equal(context.isError, false, `${label} get_context: ${context.text}`);
      const search = await call(mcp, "search_memory", { query: "zzunmatchedsemanticquery" });
      assert.equal(search.isError, false, `${label} search_memory: ${search.text}`);

      const start = runHook(w, "SessionStart", `${label}-embed-session`, {}, { env: { FOSSEL_EMBEDDINGS: "1" } });
      assert.equal(start.status, 0, String(start.stderr));
      const prompt = runHook(
        w,
        "UserPromptSubmit",
        `${label}-embed-session`,
        { prompt: "How do we handle semantic missing vector storage?" },
        { env: { FOSSEL_EMBEDDINGS: "1" } },
      );
      assert.equal(prompt.status, 0, String(prompt.stderr));

      assert.equal(memorySnapshot(w), before, `${label}: retrieval and hooks must not write embeddings, aliases, or access records`);
      assert.equal(count(w, "memory_embeddings"), 1, `${label}: stale row is left untouched, missing row stays missing`);
    } finally {
      await mcp.close();
      w.cleanup();
    }
  }

  const direct = makeWorkspace();
  writeConfig(direct.repo, { writePolicy: "direct" });
  seedMemory(direct, canonicalRepoName(direct.repo, { gitEnv: cleanEnv() }).canonical, "Direct backfill memory omegadirect.");
  assert.equal(count(direct, "memory_embeddings"), 0);
  const mcp = await connect(direct, { tools: "all", env: { FOSSEL_EMBEDDINGS: "1" } });
  try {
    const context = await call(mcp, "get_context", { query: "direct backfill memory" });
    assert.equal(context.isError, false, context.text);
    assert.equal(count(direct, "memory_embeddings"), 1, "direct mode preserves on-demand embedding backfill");
  } finally {
    await mcp.close();
    direct.cleanup();
  }
});

test("restricted policies follow symlinked and junctioned nested workspaces and refuse blocked operations without writes", { timeout: 300_000 }, async () => {
  for (const policy of ["reviewed", "read-only"] as const) {
    const kinds: LinkKind[] = process.platform === "win32" ? ["junction", "symlink"] : ["symlink"];
    let tested = 0;
    for (const kind of kinds) {
      const w = makeWorkspace(`policy-${policy}-${kind}`);
      try {
        writeConfig(w.repo, {
          writePolicy: policy,
          captureProposals: true,
          captureHandoffs: true,
        });
        const nested = join(w.repo, "a", "b");
        mkdirSync(nested, { recursive: true });
        const linkPath = join(w.dir, "links", `workspace-${kind}`);
        if (!createDirectoryLink(nested, linkPath, kind)) continue;
        tested += 1;
        const linked: Workspace = { ...w, repo: linkPath };
        const canonical = canonicalRepoName(linkPath, { gitEnv: cleanEnv() }).canonical;
        const seeded = seedMemory(w, canonical, `Symlink seed ${policy} ${kind} symlinkmarker.`);
        seedStaleEmbedding(w, seeded.rowId);
        const before = memorySnapshot(w);
        const mcp = await connect(linked, { tools: "all", env: { FOSSEL_EMBEDDINGS: "1" } });
        try {
          assert.equal((await mcp.client.listTools()).tools.length, 20);
          const refused = [
            ["remember", call(mcp, "remember", { note: `Symlink bypass ${policy} ${kind} must not save.` })],
            ["remember batch", call(mcp, "remember", { notes: [`Symlink batch one ${policy} ${kind}.`, `Symlink batch two ${policy} ${kind}.`] })],
            ["update_memory", call(mcp, "update_memory", { id: seeded.stableId, content: "Symlink update must not save." })],
            ["delete_memory", call(mcp, "delete_memory", { id: seeded.stableId })],
            ["supersede_memory", call(mcp, "supersede_memory", { id: seeded.stableId })],
            ["pin_memory", call(mcp, "pin_memory", { id: seeded.stableId })],
            ["save_handoff", call(mcp, "save_handoff", { goal: "Symlink handoff", state: "s", next: "n" })],
            ["export path", call(mcp, "export_memories", { path: "symlink-export.json" })],
            ...(policy === "read-only"
              ? [["propose_memory", call(mcp, "propose_memory", { note: "Symlink proposal must not queue." })] as const]
              : []),
          ] as const;
          for (const [label, promise] of refused) {
            assertMutationRefused(await promise, `${policy} ${kind} ${label}`);
          }
          assert.equal(existsSync(join(w.repo, "symlink-export.json")), false);
          assert.equal(
            memorySnapshot(w),
            before,
            `${policy} ${kind}: blocked calls must leave memory/embedding/proposal/alias records unchanged`,
          );

          const context = await call(mcp, "get_context", { query: `Symlink seed ${policy} symlinkmarker` });
          assert.equal(context.isError, false, context.text);
          const search = await call(mcp, "search_memory", { query: "zzsymlinkunmatched" });
          assert.equal(search.isError, false, search.text);
          assert.equal(
            memorySnapshot(w),
            before,
            `${policy} ${kind}: retrieval must not write embeddings, access counts or aliases`,
          );

          if (policy === "reviewed") {
            const proposed = await call(mcp, "propose_memory", { note: `Symlink reviewed proposal ${kind} pending.` });
            assert.equal(proposed.isError, false, proposed.text);
            assert.equal(
              withDb(w, (db) => (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE status = 'pending'").get() as { n: number }).n),
              1,
            );
            assert.equal(count(w, "memories"), 1);
            assert.equal(
              withDb(w, (db) =>
                (db.prepare("SELECT COUNT(*) AS n FROM memory_embeddings WHERE version = ?").get(EMBEDDING_VERSION) as { n: number }).n,
              ),
              0,
            );
            assert.equal(count(w, "repo_aliases"), 0);
          } else {
            const session = `symlink-${policy}-${kind}`;
            const start = runHook(linked, "SessionStart", session, {}, { env: { FOSSEL_EMBEDDINGS: "1" } });
            assert.equal(start.status, 0, String(start.stderr));
            const stop = runHook(linked, "Stop", session, {
              last_assistant_message: [
                "Symlink hooks must honor the repository policy.",
                "```fossel-memory",
                '{"note":"Symlink read-only hook proposal must not queue."}',
                "```",
                "```fossel-handoff",
                '{"goal":"Symlink read-only hook handoff","state":"s","next":"n"}',
                "```",
              ].join("\n"),
            }, { env: { FOSSEL_EMBEDDINGS: "1" } });
            assert.equal(stop.status, 0, String(stop.stderr));
            assert.equal(memorySnapshot(w), before, `${policy} ${kind}: read-only hook must not write records`);
          }
        } finally {
          await mcp.close();
        }
      } finally {
        w.cleanup();
      }
    }
    assert.ok(tested > 0, `${policy}: at least one directory link kind must be testable`);
  }

  // Direct-mode compatibility through a directory link.
  const direct = makeWorkspace("policy-direct-link-repo");
  try {
    writeConfig(direct.repo, { writePolicy: "direct" });
    const nested = join(direct.repo, "a", "b");
    mkdirSync(nested, { recursive: true });
    const linkPath = join(direct.dir, "links", "workspace");
    assert.equal(
      createDirectoryLink(nested, linkPath, process.platform === "win32" ? "junction" : "symlink"),
      true,
    );
    const linked: Workspace = { ...direct, repo: linkPath };
    const mcp = await connect(linked, { tools: "all" });
    try {
      const saved = await call(mcp, "remember", { note: "Direct symlink convention omegadirectlink." });
      assert.equal(saved.isError, false, saved.text);
      assert.equal(count(direct, "memories"), 1);
    } finally {
      await mcp.close();
    }
  } finally {
    direct.cleanup();
  }
});
