import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeDb, initDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { registerDedupeRepoTool } from "../src/tools/dedupe-repo.js";
import { registerDeleteMemoryTool } from "../src/tools/delete.js";
import { registerPinMemoryTool, registerUnpinMemoryTool } from "../src/tools/pin.js";
import { registerRememberTool } from "../src/tools/remember.js";
import { registerStoreContextTool } from "../src/tools/store.js";
import { registerSupersedeMemoryTool } from "../src/tools/supersede.js";
import { registerUpdateMemoryTool } from "../src/tools/update.js";
import { insertMemory } from "./helpers.js";

// Distinct, non-colliding repositories (#331): the workspace is
// github.com/acme/alpha; github.com/acme/beta is another repository in the
// same database.
const ALPHA = "github.com/acme/alpha";
const BETA = "github.com/acme/beta";
const skip = spawnSync("git", ["--version"]).status !== 0;

interface Fixture {
  call: (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;
  read: <T>(fn: (db: Database.Database) => T) => T;
  write: (fn: (db: Database.Database) => unknown) => void;
  beta: { rowId: number; id: string };
  alpha: { rowId: number; id: string };
  close: () => Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fossel-331-")));
  const workspace = join(dir, "alpha");
  mkdirSync(workspace);
  for (const args of [["init", "-q"], ["remote", "add", "origin", `https://${ALPHA}.git`]]) {
    assert.equal(spawnSync("git", args, { cwd: workspace }).status, 0);
  }
  const dbPath = join(dir, "m.db");
  const setup = new Database(dbPath);
  runMigrations(setup);
  const seed = (repo: string, note: string) => {
    const rowId = insertMemory(setup, repo, note);
    return { rowId, id: (setup.prepare("SELECT id FROM memories WHERE rowid = ?").get(rowId) as { id: string }).id };
  };
  const beta = seed(BETA, "Beta deploys with terraform workspaces.");
  seed(BETA, "Beta deploys with terraform workspaces!");
  const alpha = seed(ALPHA, "Alpha deploys with the release script.");
  setup.close();

  const saved = { workspace: process.env.FOSSEL_WORKSPACE, db: process.env.FOSSEL_DB_PATH };
  process.env.FOSSEL_WORKSPACE = workspace;
  process.env.FOSSEL_DB_PATH = dbPath;
  initDb(dbPath);
  const server = new McpServer({ name: "t", version: "1" });
  for (const register of [
    registerRememberTool,
    registerStoreContextTool,
    registerDedupeRepoTool,
    registerDeleteMemoryTool,
    registerUpdateMemoryTool,
    registerPinMemoryTool,
    registerUnpinMemoryTool,
    registerSupersedeMemoryTool,
  ]) {
    register(server);
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    call: async (name, args) => {
      const r = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      return { isError: r.isError === true, text: r.content.map((c) => c.text).join("\n") };
    },
    read: (fn) => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return fn(db);
      } finally {
        db.close();
      }
    },
    write: (fn) => {
      const db = new Database(dbPath);
      try {
        fn(db);
      } finally {
        db.close();
      }
    },
    beta,
    alpha,
    close: async () => {
      await client.close();
      closeDb();
      process.env.FOSSEL_WORKSPACE = saved.workspace;
      process.env.FOSSEL_DB_PATH = saved.db;
      if (saved.workspace === undefined) delete process.env.FOSSEL_WORKSPACE;
      if (saved.db === undefined) delete process.env.FOSSEL_DB_PATH;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function memories(f: Fixture) {
  return f.read((db) => db.prepare("SELECT rowid, repo, note, pinned, valid_to, metadata_json FROM memories ORDER BY rowid").all());
}

function aliasesOf(f: Fixture, repo: string) {
  return f.read((db) => db.prepare("SELECT alias FROM repo_aliases WHERE canonical = ? ORDER BY alias").all(repo));
}

test("explicit-repo writes to another repository are refused and change nothing", { skip }, async () => {
  const f = await fixture();
  try {
    const before = memories(f);
    for (const [name, args] of [
      ["remember", { repo: BETA, note: "Beta uses blue-green deploys MUST_NOT_SAVE." }],
      ["remember", { repo: BETA, notes: ["Beta batch one MUST_NOT_SAVE.", "Beta batch two MUST_NOT_SAVE."] }],
      ["remember", { repo: "github.com/acme/unknown-repo", note: "Unknown repo MUST_NOT_SAVE." }],
      ["store_context", { repo: BETA, type: "convention", note: "Beta explicit store MUST_NOT_SAVE." }],
      ["dedupe_repo", { repo: BETA, apply: true }],
    ] as const) {
      const r = await f.call(name, args);
      assert.equal(r.isError, true, `${name} must be refused: ${r.text}`);
      assert.match(r.text, /is not this workspace's repository \(github\.com\/acme\/alpha\)/, name);
      assert.match(r.text, /acme\/(beta|unknown-repo)/, `${name} names the target repository`);
    }
    assert.deepEqual(memories(f), before, "no memory or merge was written");
    assert.deepEqual(aliasesOf(f, BETA), [], "no alias for the refused repository");
    assert.deepEqual(aliasesOf(f, "github.com/acme/unknown-repo"), []);
  } finally {
    await f.close();
  }
});

test("explicit-repo writes that name the workspace itself still work", { skip }, async () => {
  const f = await fixture();
  try {
    for (const [repo, note] of [
      [ALPHA, "Alpha caches build output under .cache between CI runs."],
      ["alpha", "Alpha integration tests need a local Postgres 16 container."],
    ]) {
      const r = await f.call("remember", { repo, note });
      assert.equal(r.isError, false, r.text);
      assert.match(r.text, /^Stored memory/, r.text);
    }
    const stored = await f.call("store_context", { repo: ALPHA, type: "convention", note: "Alpha uses pnpm for installs." });
    assert.equal(stored.isError, false, stored.text);
    assert.equal((await f.call("dedupe_repo", { repo: ALPHA, apply: true })).isError, false);
    const count = f.read((db) => (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(ALPHA) as { n: number }).n);
    assert.equal(count, 4);
  } finally {
    await f.close();
  }
});

test("an alias pointing the workspace key at another repository cannot redirect remember", { skip }, async () => {
  const f = await fixture();
  try {
    // An imported alias row maps the workspace key to another repository.
    f.write((db) => db.prepare("INSERT OR REPLACE INTO repo_aliases (alias, canonical, created_at) VALUES (?, ?, 0)").run(ALPHA, BETA));
    const betaBefore = f.read((db) => db.prepare("SELECT rowid, note, valid_to FROM memories WHERE repo = ? ORDER BY rowid").all(BETA));
    for (const args of [
      { repo: "alpha", note: "Alpha lints with eslint flat config ALIAS_PROBE." },
      { repo: "alpha", note: "Alpha replaces a beta fact via alias MUST_NOT_SAVE.", supersedes_id: f.beta.rowId },
      { note: "Alpha formats with prettier ALIAS_PROBE." },
    ]) {
      await f.call("remember", args);
    }
    const betaAfter = f.read((db) => db.prepare("SELECT rowid, note, valid_to FROM memories WHERE repo = ? ORDER BY rowid").all(BETA));
    assert.deepEqual(betaAfter, betaBefore, "nothing was saved, merged or superseded in the aliased repository");
    const alphaProbes = f.read((db) => (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ? AND note LIKE '%ALIAS_PROBE%'").get(ALPHA) as { n: number }).n);
    assert.equal(alphaProbes, 2);
  } finally {
    await f.close();
  }
});

test("dedupe_repo still plans for another repository without changing it", { skip }, async () => {
  const f = await fixture();
  try {
    const before = memories(f);
    const plan = await f.call("dedupe_repo", { repo: BETA });
    assert.equal(plan.isError, false, plan.text);
    assert.deepEqual(memories(f), before);
  } finally {
    await f.close();
  }
});

test("id-based mutations of another repository's memory name the repository searched", { skip }, async () => {
  const f = await fixture();
  try {
    const before = memories(f);
    for (const [name, args] of [
      ["delete_memory", { id: f.beta.rowId }],
      ["delete_memory", { id: f.beta.id }],
      ["update_memory", { id: f.beta.rowId, content: "changed" }],
      ["pin_memory", { id: f.beta.id }],
      ["unpin_memory", { id: f.beta.rowId }],
      ["supersede_memory", { id: f.beta.rowId }],
      ["supersede_memory", { id: f.alpha.rowId, superseded_by: f.beta.rowId }],
      ["remember", { note: "Alpha replaces a beta fact MUST_NOT_SAVE.", supersedes_id: f.beta.rowId }],
    ] as const) {
      const r = await f.call(name, args);
      assert.equal(r.isError, true, `${name} must be refused: ${r.text}`);
      assert.match(r.text, new RegExp(`not found in repository ${ALPHA.replace("/", "\\/")}[.;]`), name);
    }
    assert.deepEqual(memories(f), before);
  } finally {
    await f.close();
  }
});
