import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { test } from "node:test";
import { closeDb, initDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { formatContext, type ContextRow } from "../src/lib/context.js";
import { exportMemories, importMemories } from "../src/lib/portability.js";
import { rememberNote } from "../src/lib/remember.js";
import { resolveRepo } from "../src/lib/repo.js";
import {
  detectSourceAgent,
  fetchSourceAgents,
  formatAge,
  normalizeSourceAgent,
} from "../src/lib/source-agent.js";
import { registerRememberTool } from "../src/tools/remember.js";
import { createTestDb } from "./helpers.js";

const REPO = "github.com/acme/app";

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

function gitAvailable(): boolean {
  return spawnSync("git", ["--version"]).status === 0;
}

function makeRepoWithWorktree(remote?: string) {
  const dir = mkdtempSync(join(tmpdir(), "fossel-wt-"));
  const main = join(dir, "shop-api");
  mkdirSync(main);
  git(main, "init", "-q");
  git(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  if (remote) git(main, "remote", "add", "origin", remote);
  const worktree = join(dir, "shop-api-feature");
  git(main, "worktree", "add", "-q", worktree);
  const sub = join(main, "packages", "core");
  mkdirSync(sub, { recursive: true });
  return { dir, main, worktree, sub };
}

test("worktree, main checkout and subdirectory share the remote key", { skip: !gitAvailable() }, () => {
  const t = createTestDb();
  const r = makeRepoWithWorktree("git@github.com:acme/shop-api.git");
  try {
    for (const cwd of [r.main, r.worktree, r.sub]) {
      assert.equal(resolveRepo(cwd, t.db).canonical, "github.com/acme/shop-api", cwd);
    }
  } finally {
    t.cleanup();
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("without a remote, a worktree resolves to the main checkout's hashed key", { skip: !gitAvailable() }, () => {
  const t = createTestDb();
  const r = makeRepoWithWorktree();
  try {
    for (const cwd of [r.main, r.worktree, r.sub]) {
      const resolved = resolveRepo(cwd, t.db);
      assert.match(resolved.canonical, /^shop-api~[0-9a-f]{12}$/, cwd);
      assert.equal(resolved.source, "local-git");
    }
  } finally {
    t.cleanup();
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test("outside git the folder name labels a hashed key", () => {
  const t = createTestDb();
  const dir = mkdtempSync(join(tmpdir(), "fossel-nogit-"));
  try {
    const label = dir.split(/[\\/]/).at(-1);
    assert.match(resolveRepo(dir, t.db).canonical, new RegExp(`^${label}~[0-9a-f]{12}$`));
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeSourceAgent maps known client names", () => {
  assert.equal(normalizeSourceAgent("claude-code"), "claude-code");
  assert.equal(normalizeSourceAgent("Claude Code"), "claude-code");
  assert.equal(normalizeSourceAgent("codex-mcp-client"), "codex");
  assert.equal(normalizeSourceAgent("cursor-vscode"), "cursor");
  assert.equal(normalizeSourceAgent("pi"), "pi");
  assert.equal(normalizeSourceAgent("CLI"), "cli");
  assert.equal(normalizeSourceAgent("pipeline-bot"), "pipeline-bot");
  assert.equal(normalizeSourceAgent("  "), null);
  assert.equal(normalizeSourceAgent("!!!"), null);
  assert.equal(normalizeSourceAgent("x".repeat(80))?.length, 32);
});

test("detectSourceAgent: FOSSEL_AGENT, then client name, then harness env", () => {
  assert.equal(detectSourceAgent({ FOSSEL_AGENT: "codex" }, "claude-code"), "codex");
  assert.equal(detectSourceAgent({}, "claude-code"), "claude-code");
  assert.equal(detectSourceAgent({ CLAUDECODE: "1" }), "claude-code");
  assert.equal(detectSourceAgent({ PI_CODING_AGENT: "true" }), "pi");
  assert.equal(detectSourceAgent({}), null);
});

test("formatAge buckets", () => {
  assert.equal(formatAge(100, 120), "just now");
  assert.equal(formatAge(0, 8 * 60), "8m ago");
  assert.equal(formatAge(0, 3 * 3600), "3h ago");
  assert.equal(formatAge(0, 2 * 86400), "2d ago");
  assert.equal(formatAge(0, 90 * 86400), "3mo ago");
  assert.equal(formatAge(0, 400 * 86400), "1y ago");
  assert.equal(formatAge(200, 100), "just now");
});

test("rememberNote records source_agent; a merge keeps the original when unknown", () => {
  const t = createTestDb();
  try {
    const first = rememberNote(t.db, process.cwd(), {
      repo: REPO,
      note: "Run migrations with npm run db:migrate before tests",
      sourceAgent: "codex",
    });
    assert.ok(first.status === "stored");
    const merged = rememberNote(t.db, process.cwd(), {
      repo: REPO,
      note: "Run migrations with npm run db:migrate before tests.",
    });
    assert.equal(merged.status, "merged");
    assert.deepEqual([...fetchSourceAgents(t.db, [first.rowId])], [[first.rowId, "codex"]]);
  } finally {
    t.cleanup();
  }
});

test("remember tool uses the MCP client name as provenance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-prov-"));
  const saved = process.env.FOSSEL_AGENT;
  delete process.env.FOSSEL_AGENT;
  try {
    const db = initDb(join(dir, "memory.db"));
    let handler: ((args: Record<string, unknown>) => Promise<unknown>) | undefined;
    registerRememberTool({
      server: { getClientVersion: () => ({ name: "claude-code", version: "2.1" }) },
      registerTool: (_n: string, _c: unknown, h: typeof handler) => {
        handler = h;
      },
    } as unknown as McpServer);
    await handler!({ note: "Use pnpm, never npm, in this repo" });
    const row = db.prepare("SELECT source_agent FROM memories").get() as { source_agent: string };
    assert.equal(row.source_agent, "claude-code");
  } finally {
    if (saved !== undefined) process.env.FOSSEL_AGENT = saved;
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migration 016 adds source_agent to an existing database without touching rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-mig-"));
  try {
    const db = new Database(join(dir, "memory.db"));
    runMigrations(db);
    db.exec("ALTER TABLE memories DROP COLUMN source_agent");
    db.prepare("DELETE FROM migrations WHERE name = '016_add_memories_source_agent'").run();
    db.prepare(
      "INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at) VALUES ('old', 'a/b', 'general', 'legacy note', '[]', 1, 1)",
    ).run();
    runMigrations(db);
    runMigrations(db);
    const row = db.prepare("SELECT note, source_agent FROM memories WHERE id = 'old'").get();
    assert.deepEqual({ ...(row as object) }, { note: "legacy note", source_agent: null });
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("export/import round-trips source_agent and accepts envelopes without it", () => {
  const a = createTestDb();
  const b = createTestDb();
  try {
    rememberNote(a.db, process.cwd(), { repo: REPO, note: "Feature flags live in config/flags.ts", sourceAgent: "pi" });
    const envelope = exportMemories(a.db);
    assert.equal(envelope.memories[0].source_agent, "pi");
    importMemories(b.db, envelope);
    const legacy = structuredClone(envelope) as unknown as { memories: Array<Record<string, unknown>> };
    legacy.memories[0].id = "legacy-id";
    delete legacy.memories[0].source_agent;
    importMemories(b.db, legacy as never);
    const rows = b.db.prepare("SELECT id, source_agent FROM memories ORDER BY id").all();
    assert.deepEqual(
      rows.map((r) => ({ ...(r as object) })),
      [
        { id: envelope.memories[0].id, source_agent: "pi" },
        { id: "legacy-id", source_agent: null },
      ].sort((x, y) => (x.id < y.id ? -1 : 1)),
    );
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

function row(rowId: number, updatedAt: number): ContextRow {
  return {
    row_id: rowId, id: `m-${rowId}`, repo: REPO, type: "convention", note: `note ${rowId}`,
    tags: "[]", created_at: updatedAt, updated_at: updatedAt, pinned: 0, source: "recent",
  };
}

test("formatContext shows provenance tags and a receipt line", () => {
  const now = 10_000;
  const rows = [row(1, now - 8 * 60), row(2, now - 3 * 3600), row(3, now - 100)];
  const sourceAgents = new Map([[1, "claude-code"], [2, "codex"], [3, "claude-code"]]);
  const text = formatContext(rows, { repo: REPO, sourceAgents, now });
  assert.match(text, /^Loaded 3 memories \(2 claude-code, 1 codex\) · newest 1m ago$/m);
  assert.match(text, /note 1 \[claude-code · 8m ago\]/);
  assert.match(text, /note 2 \[codex · 3h ago\]/);
  const md = formatContext(rows, { repo: REPO, sourceAgents, now, format: "markdown" });
  assert.match(md, /- \(1\) note 1 \[claude-code · 8m ago\]/);
  assert.match(md, /^Loaded 3 memories/m);
});

test("formatContext omits tags for unknown provenance and is unchanged without the option", () => {
  const rows = [row(1, 0)];
  const withMap = formatContext(rows, { repo: REPO, sourceAgents: new Map(), now: 60 });
  assert.match(withMap, /^Loaded 1 memory · newest 1m ago$/m);
  assert.doesNotMatch(withMap, /\[.* · /);
  assert.doesNotMatch(formatContext(rows, { repo: REPO }), /Loaded/);
});
