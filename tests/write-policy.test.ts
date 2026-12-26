import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runMigrations } from "../src/db/migrate.js";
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
  event: "SessionStart" | "Stop",
  sessionId: string,
  extra: Record<string, unknown> = {},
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
      : { stop_hook_active: false, background_tasks: [], session_crons: [] }),
    ...extra,
  };
  return spawnSync(process.execPath, [tsxCli, CLI, "hook", `claude:${event}`], {
    cwd: w.repo,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: baseEnv(w),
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

function assertMutationRefused(
  result: { text: string; isError: boolean },
  label: string,
  expected: RegExp = /writePolicy|write policy/i,
): void {
  assert.equal(result.isError, true, `${label} must be refused: ${result.text}`);
  assert.match(result.text, expected, label);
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
  } finally {
    await mcp.close();
    w.cleanup();
  }
});

test("reviewed policy refuses every direct mutation, keeps proposals pending, and allows human approval", async () => {
  const w = makeWorkspace();
  const seeded = seedMemory(w, "project", "Seed convention alphaunique.");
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
      ["remember cross-repo", call(mcp, "remember", { repo: "other-repo", note: "Reviewed cross repo refused." })],
      ["supersede_memory", call(mcp, "supersede_memory", { id: seeded.stableId, reason: "nope" })],
      ["delete_memory", call(mcp, "delete_memory", { id: seeded.stableId })],
      ["update_memory", call(mcp, "update_memory", { id: seeded.stableId, content: "Reviewed update refused." })],
      ["store_context", call(mcp, "store_context", { type: "convention", note: "Reviewed store refused." })],
      ["store_context cross-repo", call(mcp, "store_context", { repo: "other-repo", type: "convention", note: "Reviewed cross store refused." })],
      ["pin_memory", call(mcp, "pin_memory", { id: seeded.stableId })],
      ["unpin_memory", call(mcp, "unpin_memory", { id: seeded.stableId })],
      ["dedupe_repo apply", call(mcp, "dedupe_repo", { apply: true })],
      ["save_handoff", call(mcp, "save_handoff", { goal: "Reviewed goal", state: "state", next: "next" })],
    ] as const) {
      assertMutationRefused(await promise, label);
    }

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
      ["export_memories", { repo: "other-repo" }],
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
    const hidden = await call(mcp, "search_memory", { query: "betaqueued", repo: "project" });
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
  const seeded = seedMemory(w, "project", "Read-only seed zetaunique.");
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
      ["remember cross-repo", call(mcp, "remember", { repo: "other-repo", note: "Read-only cross refused." })],
      ["supersede_memory", call(mcp, "supersede_memory", { id: seeded.stableId })],
      ["delete_memory", call(mcp, "delete_memory", { id: seeded.stableId })],
      ["update_memory", call(mcp, "update_memory", { id: seeded.stableId, content: "Read-only update refused." })],
      ["store_context", call(mcp, "store_context", { type: "convention", note: "Read-only store refused." })],
      ["pin_memory", call(mcp, "pin_memory", { id: seeded.stableId })],
      ["unpin_memory", call(mcp, "unpin_memory", { id: seeded.stableId })],
      ["dedupe_repo apply", call(mcp, "dedupe_repo", { apply: true })],
      ["propose_memory", call(mcp, "propose_memory", { note: "Read-only proposal refused." })],
      ["propose_memory correction", call(mcp, "propose_memory", { note: "Read-only correction refused.", supersedes_id: seeded.stableId })],
      ["import_memories", call(mcp, "import_memories", { data: "{}" })],
      ["save_handoff", call(mcp, "save_handoff", { goal: "Read-only goal", state: "state", next: "next" })],
    ] as const) {
      assertMutationRefused(await promise, label, /read-only|writePolicy|write policy/i);
    }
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
    seedMemory(w, "project", "Invalid config seed iotaunique.");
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
