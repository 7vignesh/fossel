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
import { handoffScope } from "../src/lib/handoff.js";
import { adoptLegacy, legacyNoticeFor, previewAdopt } from "../src/lib/legacy.js";
import { findMemoryByAnyId, supersedeMemory } from "../src/lib/memory.js";
import { recordEdge } from "../src/lib/edges.js";
import { approvePendingProposal, getProposal, submitPendingProposal } from "../src/lib/proposals.js";
import { rememberNote } from "../src/lib/remember.js";
import {
  LegacyRepoKeyError,
  RepoIdentityError,
  canonicalRepoName,
  isLegacyRepoKey,
  physicalRepoScope,
  resolveRepo,
  resolveRepoArg,
} from "../src/lib/repo.js";
import { createInspectorState, runInspectorCommand } from "../src/lib/inspector.js";
import { registerDeleteMemoryTool } from "../src/tools/delete.js";
import { registerPinMemoryTool } from "../src/tools/pin.js";
import { registerSupersedeMemoryTool } from "../src/tools/supersede.js";
import { registerUpdateMemoryTool } from "../src/tools/update.js";
import { createTestDb, insertMemory } from "./helpers.js";

const GIT_OK = spawnSync("git", ["--version"]).status === 0;
const skip = !GIT_OK;

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

function makeRepo(parent: string, name: string, remote?: string): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  if (remote) git(dir, "remote", "add", "origin", remote);
  return dir;
}

function scratch(): { dir: string; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-ident-")));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const LOCAL_KEY = /^[a-z0-9-]+~[0-9a-f]{12}$/;

test("unrelated no-remote repositories with the same folder name get different keys", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const a = makeRepo(join(s.dir, "clientA"), "proj");
    const b = makeRepo(join(s.dir, "clientB"), "proj");
    const ra = resolveRepo(a, t.db);
    const rb = resolveRepo(b, t.db);
    assert.match(ra.canonical, /^proj~[0-9a-f]{12}$/);
    assert.notEqual(ra.canonical, rb.canonical);
    assert.equal(ra.label, "proj");
    assert.equal(ra.source, "local-git");

    rememberNote(t.db, a, { note: "ISO_ALPHA only lives in repo A" });
    const leaked = t.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(rb.canonical) as { n: number };
    assert.equal(leaked.n, 0);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("worktrees and subdirectories share one local key, and it is stable", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const main = makeRepo(s.dir, "shop-api");
    const worktree = join(s.dir, "shop-api-feature");
    git(main, "worktree", "add", "-q", worktree);
    const sub = join(main, "packages", "core");
    mkdirSync(sub, { recursive: true });
    const keys = [main, worktree, sub].map((cwd) => resolveRepo(cwd, t.db).canonical);
    assert.equal(new Set(keys).size, 1);
    assert.match(keys[0], /^shop-api~[0-9a-f]{12}$/);
    assert.equal(resolveRepo(main, t.db).canonical, keys[0]);
    // The same physical identity feeds handoffs.
    const scopes = [main, worktree, sub].map((cwd) => {
      const located = handoffScope(cwd);
      assert.ok(located.ok);
      return located.scope.key;
    });
    assert.equal(new Set(scopes).size, 1);
    const direct = physicalRepoScope(main);
    assert.ok(direct.ok && direct.scope.key === scopes[0]);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("a separate clone of a local repository is a different repository", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const main = makeRepo(s.dir, "app");
    const clonePath = join(s.dir, "elsewhere", "app");
    mkdirSync(join(s.dir, "elsewhere"));
    git(s.dir, "clone", "-q", main, clonePath);
    git(clonePath, "remote", "remove", "origin");
    assert.notEqual(resolveRepo(main, t.db).canonical, resolveRepo(clonePath, t.db).canonical);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("directories outside Git are keyed by their physical path", () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const a = join(s.dir, "x", "notes");
    const b = join(s.dir, "y", "notes");
    mkdirSync(a, { recursive: true });
    mkdirSync(b, { recursive: true });
    const ra = resolveRepo(a, t.db);
    assert.equal(ra.source, "directory");
    assert.match(ra.canonical, /^notes~[0-9a-f]{12}$/);
    assert.notEqual(ra.canonical, resolveRepo(b, t.db).canonical);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("remote keys are host-qualified and equal for every checkout and spelling of one remote", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const https = makeRepo(s.dir, "one", "https://github.com/acme/app.git");
    const ssh = makeRepo(s.dir, "two", "git@github.com:acme/app.git");
    const nested = makeRepo(s.dir, "three", "https://gitlab.com/group/sub/project");
    assert.equal(resolveRepo(https, t.db).canonical, "github.com/acme/app");
    assert.equal(resolveRepo(ssh, t.db).canonical, "github.com/acme/app");
    assert.equal(resolveRepo(nested, t.db).canonical, "gitlab.com/group/sub/project");
    assert.equal(resolveRepo(https, t.db).source, "git-remote");
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("a single-segment remote keeps its host and never resolves to the bare legacy key", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const repo = makeRepo(s.dir, "work", "https://git.internal.example/app.git");
    const resolved = canonicalRepoName(repo);
    assert.equal(resolved.canonical, "git.internal.example/app");
    assert.equal(resolved.source, "git-remote");
    assert.equal(isLegacyRepoKey(t.db, resolved.canonical), false);
    // Other hosts with the same single segment stay separate.
    const other = makeRepo(s.dir, "work2", "https://other.example/app.git");
    assert.notEqual(canonicalRepoName(other).canonical, resolved.canonical);
    // Legacy rows under the bare name are not visible from it.
    insertMemory(t.db, "app", "legacy note");
    assert.equal(
      (t.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(resolved.canonical) as { n: number }).n,
      0,
    );
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("a checkout that Git cannot verify has no key instead of a guessed one", { skip }, () => {
  const s = scratch();
  try {
    const repo = makeRepo(s.dir, "broken");
    const sub = join(repo, "src");
    mkdirSync(sub);
    const env = { ...process.env, PATH: "" };
    assert.throws(() => canonicalRepoName(sub, { gitEnv: env }), RepoIdentityError);
    const located = handoffScope(sub, env);
    assert.ok(!located.ok);
    assert.match(located.message, /Could not verify the repository identity/);
    assert.match(located.message, /Handoffs were not changed/);
  } finally {
    s.cleanup();
  }
});

test("explicit repo arguments: no name-tail aliasing, legacy keys refused, host-qualified keys kept", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const local = makeRepo(s.dir, "proj");
    const remote = makeRepo(s.dir, "app", "https://github.com/acme/app.git");
    insertMemory(t.db, "proj", "legacy row under the bare folder key");
    insertMemory(t.db, "github.com/other-org/app", "unrelated repo");

    // `app` from a workspace keyed github.com/acme/app must not create an alias or reach other-org/app.
    const own = resolveRepoArg("app", remote, t.db);
    assert.equal(own.canonical, "github.com/acme/app");
    const aliasRows = t.db.prepare("SELECT alias FROM repo_aliases").all() as Array<{ alias: string }>;
    assert.ok(!aliasRows.some((row) => row.alias === "app"), "no folder alias is recorded");
    assert.equal(resolveRepoArg("github.com/other-org/app", remote, t.db).canonical, "github.com/other-org/app");

    // The legacy key is refused for an agent, whichever workspace asks.
    const elsewhere = makeRepo(s.dir, "elsewhere");
    assert.throws(() => resolveRepoArg("proj", elsewhere, t.db), LegacyRepoKeyError);
    // A workspace whose own name is `proj` means itself, not the legacy rows.
    assert.equal(resolveRepoArg("proj", local, t.db).canonical, resolveRepo(local, t.db).canonical);
    // An explicit host-qualified key that exists keeps resolving.
    assert.equal(resolveRepoArg("github.com/acme/app", elsewhere, t.db).canonical, "github.com/acme/app");
    // Existing bare aliases are ignored, not honoured.
    t.db.prepare("INSERT INTO repo_aliases (alias, canonical, created_at) VALUES ('storefront', 'acme/shop', 1)").run();
    insertMemory(t.db, "storefront", "legacy storefront note");
    assert.throws(() => resolveRepoArg("storefront", elsewhere, t.db), LegacyRepoKeyError);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("the legacy notice is count-only and shows no note text", () => {
  const t = createTestDb();
  try {
    insertMemory(t.db, "proj", "SECRET_CLIENT_DETAIL must not be echoed");
    insertMemory(t.db, "proj", "second legacy row");
    const notice = legacyNoticeFor(t.db, { canonical: "proj~0123456789ab", legacyKey: "proj" });
    assert.ok(notice);
    assert.match(notice, /2 older memories/);
    assert.match(notice, /fossel inspect legacy/);
    assert.ok(!notice.includes("SECRET_CLIENT_DETAIL"));
    assert.equal(legacyNoticeFor(t.db, { canonical: "unrelated~0123456789ab", legacyKey: "unrelated" }), null);
  } finally {
    t.cleanup();
  }
});

// ---- id-scoped mutations -------------------------------------------------

async function connect(register: (server: McpServer) => void, workspace: string, db: string) {
  process.env.FOSSEL_WORKSPACE = workspace;
  process.env.FOSSEL_DB_PATH = db;
  initDb(db);
  const server = new McpServer({ name: "t", version: "1" });
  register(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    client,
    close: async () => {
      await client.close();
      closeDb();
    },
  };
}

test("id-based MCP mutations cannot reach another repository's memory", { skip }, async () => {
  const s = scratch();
  const dbPath = join(s.dir, "m.db");
  const setup = new Database(dbPath);
  runMigrations(setup);
  const foreign = insertMemory(setup, "acme/beta", "Beta deploys with terraform.");
  const foreignId = (setup.prepare("SELECT id FROM memories WHERE rowid = ?").get(foreign) as { id: string }).id;
  setup.close();
  const workspace = makeRepo(s.dir, "alpha", "https://github.com/acme/alpha.git");
  const h = await connect(
    (server) => {
      registerDeleteMemoryTool(server);
      registerUpdateMemoryTool(server);
      registerPinMemoryTool(server);
      registerSupersedeMemoryTool(server);
    },
    workspace,
    dbPath,
  );
  try {
    const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
    for (const [name, args] of [
      ["delete_memory", { id: foreign }],
      ["delete_memory", { id: foreignId }],
      ["update_memory", { id: foreign, content: "changed" }],
      ["pin_memory", { id: foreign }],
      ["unpin_memory", { id: foreign }],
      ["supersede_memory", { id: foreign }],
    ] as const) {
      const result = await h.client.callTool({ name, arguments: args });
      assert.equal((result as { isError?: boolean }).isError, true, name);
      assert.match(text(result), /not found/i, name);
    }
    const check = new Database(dbPath, { readonly: true });
    const row = check.prepare("SELECT note, pinned, valid_to FROM memories WHERE rowid = ?").get(foreign) as {
      note: string;
      pinned: number;
      valid_to: number | null;
    };
    check.close();
    assert.equal(row.note, "Beta deploys with terraform.");
    assert.equal(row.pinned, 0);
    assert.equal(row.valid_to, null);
  } finally {
    await h.close();
    s.cleanup();
  }
});

test("the workspace's own memory is still mutable by id", { skip }, async () => {
  const s = scratch();
  const dbPath = join(s.dir, "m.db");
  const workspace = makeRepo(s.dir, "alpha", "https://github.com/acme/alpha.git");
  const setup = new Database(dbPath);
  runMigrations(setup);
  const own = insertMemory(setup, "github.com/acme/alpha", "Alpha note to delete.");
  setup.close();
  const h = await connect(registerDeleteMemoryTool, workspace, dbPath);
  try {
    const result = await h.client.callTool({ name: "delete_memory", arguments: { id: own } });
    assert.notEqual((result as { isError?: boolean }).isError, true);
  } finally {
    await h.close();
    s.cleanup();
  }
});

test("supersedes_id and superseded_by are limited to the memory's repository", () => {
  const t = createTestDb();
  try {
    const a = insertMemory(t.db, "github.com/acme/alpha", "Alpha fact");
    const b = insertMemory(t.db, "github.com/acme/beta", "Beta fact");
    assert.equal(findMemoryByAnyId(t.db, b, "github.com/acme/alpha"), null);
    const foreignTarget = rememberNote(t.db, "/tmp", { repo: "github.com/acme/alpha", note: "Alpha replaces something", supersedesId: b });
    assert.equal(foreignTarget.status, "rejected");
    const crossReplacement = supersedeMemory(t.db, { id: a, supersededBy: b, repo: "github.com/acme/alpha" });
    assert.equal(crossReplacement.status, "replacement_not_found");
    const ok = supersedeMemory(t.db, { id: a, repo: "github.com/acme/alpha" });
    assert.equal(ok.status, "superseded");
  } finally {
    t.cleanup();
  }
});

// ---- legacy adoption -----------------------------------------------------

function seedLegacy(t: ReturnType<typeof createTestDb>) {
  const m1 = insertMemory(t.db, "proj", "Legacy one about retries");
  const m2 = insertMemory(t.db, "proj", "Legacy two about caching");
  const m3 = insertMemory(t.db, "proj", "Legacy three, superseded by four");
  const m4 = insertMemory(t.db, "proj", "Legacy four replaces three");
  const idOf = (row: number) => (t.db.prepare("SELECT id FROM memories WHERE rowid = ?").get(row) as { id: string }).id;
  assert.equal(supersedeMemory(t.db, { id: m3, supersededBy: m4, repo: "proj" }).status, "superseded");
  recordEdge(t.db, idOf(m1), idOf(m2), "relates_to");
  t.db.prepare("INSERT INTO memory_file_refs (memory_rowid, path, blob_sha, created_at) VALUES (?, 'src/a.ts', 'abc', 1)").run(m1);
  t.db.prepare("INSERT INTO memory_embeddings (memory_rowid, dim, version, vector, updated_at) VALUES (?, 1, 1, ?, 1)").run(m1, Buffer.alloc(4));
  t.db.prepare("INSERT INTO memory_entities (memory_rowid, entity, kind) VALUES (?, 'redis', 'package')").run(m1);
  insertMemory(t.db, "acme/existing", "Another repository");
  return { m1, m2, m3, m4, idOf };
}

const TARGET = "proj~aaaaaaaaaaaa";

test("adopting a whole legacy key moves rows and keeps every dependent record", () => {
  const t = createTestDb();
  try {
    const { m1, m2, m3, m4, idOf } = seedLegacy(t);
    const before = t.db.prepare("SELECT rowid AS r, id, note FROM memories WHERE repo = 'proj' ORDER BY rowid").all();

    const preview = previewAdopt(t.db, "proj", TARGET);
    assert.ok(typeof preview !== "string");
    assert.equal(preview.memories, 4);
    assert.equal(preview.superseded, 1);

    const result = adoptLegacy(t.db, "proj", TARGET);
    assert.equal(result.status, "adopted");

    const after = t.db.prepare("SELECT rowid AS r, id, note, repo, metadata_json FROM memories WHERE repo = ? ORDER BY rowid").all(TARGET) as Array<{ r: number; id: string; note: string; metadata_json: string }>;
    assert.deepEqual(after.map(({ r, id, note }) => ({ r, id, note })), before);
    assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = 'proj'").get() as { n: number }).n, 0);
    // Note text is untouched; history records the adoption.
    for (const row of after) {
      const log = (JSON.parse(row.metadata_json) as { changelog: Array<{ action: string; from?: string }> }).changelog;
      assert.deepEqual(log.at(-1)?.action, "adopted");
      assert.equal(log.at(-1)?.from, "proj");
    }
    // Supersession survives: old row is still tombstoned and names its replacement.
    const sup = t.db.prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?").get(m3) as { valid_to: number | null; metadata_json: string };
    assert.notEqual(sup.valid_to, null);
    assert.match(sup.metadata_json, new RegExp(idOf(m4)));
    // Relationships, file refs, embeddings, entities stay attached by id/rowid.
    const edge = t.db.prepare("SELECT valid_to FROM memory_edges WHERE src_id = ? OR dst_id = ?").get(idOf(m1), idOf(m1)) as { valid_to: number | null };
    assert.equal(edge.valid_to, null);
    for (const table of ["memory_file_refs", "memory_embeddings", "memory_entities"]) {
      assert.equal((t.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE memory_rowid = ?`).get(m1) as { n: number }).n, 1, table);
    }
    // FTS follows the new key; the old key no longer matches.
    const fts = (key: string) =>
      (t.db.prepare("SELECT COUNT(*) AS n FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid WHERE memories_fts MATCH 'retries' AND m.repo = ?").get(key) as { n: number }).n;
    assert.equal(fts(TARGET), 1);
    assert.equal(fts("proj"), 0);
    assert.equal(
      (t.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = 'acme/existing'").get() as { n: number }).n,
      1,
    );
    void m2;
  } finally {
    t.cleanup();
  }
});

test("selective adoption moves only the listed ids and tombstones split relationships", () => {
  const t = createTestDb();
  try {
    const { m1, m2, m3, m4, idOf } = seedLegacy(t);
    const preview = previewAdopt(t.db, "proj", TARGET, [m1]);
    assert.ok(typeof preview !== "string");
    assert.equal(preview.memories, 1);
    assert.equal(preview.splitEdges, 1);

    const dry = previewAdopt(t.db, "proj", TARGET, [m3]);
    assert.ok(typeof dry !== "string");
    assert.equal(dry.splitSupersessions, 1);

    const result = adoptLegacy(t.db, "proj", TARGET, [m1]);
    assert.equal(result.status, "adopted");
    assert.equal(result.status === "adopted" && result.edgesTombstoned, 1);
    const repoOf = (row: number) => (t.db.prepare("SELECT repo FROM memories WHERE rowid = ?").get(row) as { repo: string }).repo;
    assert.equal(repoOf(m1), TARGET);
    assert.equal(repoOf(m2), "proj");
    assert.equal(repoOf(m4), "proj");
    // The edge no longer joins two repositories as a live relationship.
    const live = t.db.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE valid_to IS NULL AND (src_id = ? OR dst_id = ?)").get(idOf(m1), idOf(m1)) as { n: number };
    assert.equal(live.n, 0);
  } finally {
    t.cleanup();
  }
});

test("adoption rolls back completely when any step fails", () => {
  const t = createTestDb();
  try {
    const { m1 } = seedLegacy(t);
    // A trigger that rejects the last row's move forces a failure after earlier rows moved.
    const last = (t.db.prepare("SELECT MAX(rowid) AS r FROM memories WHERE repo = 'proj'").get() as { r: number }).r;
    t.db.exec(`CREATE TRIGGER boom BEFORE UPDATE OF repo ON memories WHEN old.rowid = ${last} BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    const snapshot = JSON.stringify(t.db.prepare("SELECT rowid, repo, metadata_json FROM memories ORDER BY rowid").all());
    const result = adoptLegacy(t.db, "proj", TARGET);
    assert.equal(result.status, "error");
    assert.match(result.status === "error" ? result.message : "", /rolled back/);
    assert.equal(JSON.stringify(t.db.prepare("SELECT rowid, repo, metadata_json FROM memories ORDER BY rowid").all()), snapshot);
    assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(TARGET) as { n: number }).n, 0);
    void m1;
  } finally {
    t.cleanup();
  }
});

test("adoption can be reversed from the other side and is rejected for bad input", () => {
  const t = createTestDb();
  try {
    seedLegacy(t);
    assert.equal(adoptLegacy(t.db, "proj", TARGET).status, "adopted");
    assert.equal(adoptLegacy(t.db, TARGET, "proj").status, "adopted");
    assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = 'proj'").get() as { n: number }).n, 4);
    assert.equal(adoptLegacy(t.db, "missing", TARGET).status, "error");
    assert.equal(adoptLegacy(t.db, "proj", TARGET, [99999]).status, "error");
    assert.equal(adoptLegacy(t.db, TARGET, TARGET).status, "error");
  } finally {
    t.cleanup();
  }
});

test("inspector: legacy listing is read-only; adopt needs confirmation; cancel changes nothing", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const workspace = makeRepo(s.dir, "proj");
    const current = resolveRepo(workspace, t.db).canonical;
    insertMemory(t.db, "proj", "Legacy retry policy note");
    const state = createInspectorState(null);
    const run = (line: string) => runInspectorCommand(t.db, state, line, { workspace }).lines.join("\n");

    assert.match(run("legacy"), /proj \| legacy folder key \| 1/);
    assert.match(run("legacy show proj"), /Legacy retry policy note/);
    assert.match(run("legacy adopt proj --dry-run"), /Dry run: nothing was changed/);
    assert.equal(state.pendingAdopt, null);

    assert.match(run("legacy adopt proj"), /Type y to adopt/);
    assert.match(run("n"), /Nothing was adopted/);
    assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = 'proj'").get() as { n: number }).n, 1);

    run("legacy adopt proj");
    assert.match(run("y"), /Adopted 1 memory/);
    assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(current) as { n: number }).n, 1);
    assert.match(run("legacy adopt proj --ids x"), /--ids needs/);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("local key format and legacy classification", () => {
  const t = createTestDb();
  try {
    assert.equal(isLegacyRepoKey(t.db, "proj"), true);
    assert.equal(isLegacyRepoKey(t.db, "acme/app"), true, "a host-less remote path is legacy");
    assert.equal(isLegacyRepoKey(t.db, "github.com/acme/app"), false);
    assert.equal(isLegacyRepoKey(t.db, "git.internal:2222/acme/app"), false);
    assert.equal(isLegacyRepoKey(t.db, "proj~0123456789ab"), false);
    assert.match("proj~0123456789ab", LOCAL_KEY);
  } finally {
    t.cleanup();
  }
});

// ---- review follow-ups -------------------------------------------------------

test("a workspace folder name that differs from the remote repo name still means the workspace", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const repo = makeRepo(s.dir, "work-api", "https://github.com/acme/api.git");
    assert.equal(resolveRepoArg("work-api", repo, t.db).canonical, "github.com/acme/api");
    // Even when older rows sit under the folder name, the workspace is meant, not the legacy rows.
    insertMemory(t.db, "work-api", "legacy folder-key row");
    assert.equal(resolveRepoArg("work-api", repo, t.db).canonical, "github.com/acme/api");
    assert.equal(resolveRepoArg("api", repo, t.db).canonical, "github.com/acme/api");
    // The repository's earlier host-less key also means the workspace itself, never its legacy rows.
    insertMemory(t.db, "acme/api", "legacy host-less row");
    assert.equal(resolveRepoArg("acme/api", repo, t.db).canonical, "github.com/acme/api");
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("adoption reads its selection under the write lock and moves only rows of the source key", () => {
  const t = createTestDb();
  try {
    const legacy = insertMemory(t.db, "proj", "Legacy row about to be replaced");
    const preview = previewAdopt(t.db, "proj", TARGET, [legacy]);
    assert.ok(typeof preview !== "string");
    // Between preview and adoption another writer deletes the row and reuses its rowid for another repo.
    t.db.prepare("DELETE FROM memories WHERE rowid = ?").run(legacy);
    t.db
      .prepare("INSERT INTO memories (rowid, id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized) VALUES (?, 'foreign-reused', 'acme/other', 'general', 'Other repo row', '[]', 1, 1, 0, '{}', 'other repo row')")
      .run(legacy);
    const result = adoptLegacy(t.db, "proj", TARGET, [legacy]);
    assert.equal(result.status, "error");
    const row = t.db.prepare("SELECT repo FROM memories WHERE rowid = ?").get(legacy) as { repo: string };
    assert.equal(row.repo, "acme/other");
  } finally {
    t.cleanup();
  }
});

test("a pending correction adopted with its key can still be approved; a stale one stays stale", () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const target = insertMemory(t.db, "proj", "Deploy with the old script");
    const stale = insertMemory(t.db, "proj", "Cache TTL is 60 seconds");
    const submit = (note: string, id: number) => {
      const r = submitPendingProposal(t.db, { note, type: "convention", supersedes_id: id }, { repo: "proj", sourceClient: "codex" });
      assert.equal(r.status, "stored", JSON.stringify(r));
      return (r as { proposal: { id: string } }).proposal.id;
    };
    const valid = submit("Deploy with the new pipeline", target);
    const staleProposal = submit("Cache TTL is 120 seconds", stale);
    // The second target changes after its correction was proposed.
    t.db.prepare("UPDATE memories SET note = 'Cache TTL is 90 seconds' WHERE rowid = ?").run(stale);

    assert.equal(adoptLegacy(t.db, "proj", TARGET).status, "adopted");

    const approved = approvePendingProposal(t.db, TARGET, valid, s.dir);
    assert.equal(approved.status, "approved", JSON.stringify(approved));
    const old = t.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(target) as { valid_to: number | null };
    assert.notEqual(old.valid_to, null, "the adopted target is superseded by the approved correction");

    const rejected = approvePendingProposal(t.db, TARGET, staleProposal, s.dir);
    assert.equal(rejected.status, "stale");
    assert.equal(getProposal(t.db, TARGET, staleProposal)?.status, "pending");
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("legacy keys that contain spaces can be shown and adopted when quoted", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const workspace = makeRepo(s.dir, "My-Project");
    const current = resolveRepo(workspace, t.db).canonical;
    insertMemory(t.db, "My Project", "Spaced legacy note");
    const state = createInspectorState(null);
    const run = (line: string) => runInspectorCommand(t.db, state, line, { workspace }).lines.join("\n");
    assert.match(run('legacy show "My Project"'), /Spaced legacy note/);
    assert.match(run('legacy adopt "My Project" --dry-run'), /Dry run: nothing was changed/);
    assert.match(run('legacy adopt "My Project'), /Unclosed quote/);
    run('legacy adopt "My Project"');
    assert.match(run("y"), /Adopted 1 memory/);
    assert.equal((t.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(current) as { n: number }).n, 1);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("fossel inspect legacy keeps a spaced key as one argument", { skip }, () => {
  const s = scratch();
  try {
    const workspace = makeRepo(s.dir, "spaced");
    const dbPath = join(s.dir, "memory.db");
    const seed = new Database(dbPath);
    runMigrations(seed);
    insertMemory(seed, "My Project", "CLI spaced legacy note");
    seed.close();
    const cli = join(process.cwd(), "src", "cli.ts");
    const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    const r = spawnSync(process.execPath, [tsx, cli, "inspect", "legacy", "show", "My Project"], {
      cwd: workspace,
      env: { ...process.env, FOSSEL_DB_PATH: dbPath },
      input: "quit\n",
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CLI spaced legacy note/);
  } finally {
    s.cleanup();
  }
});

test("fossel inspect legacy round-trips backslashes and quotes in a key exactly", { skip }, () => {
  const s = scratch();
  try {
    const workspace = makeRepo(s.dir, "escapes");
    const dbPath = join(s.dir, "memory.db");
    const seed = new Database(dbPath);
    runMigrations(seed);
    const keys = ['C:\\old proj', 'say "hi" now', "a\\b"];
    keys.forEach((key, i) => insertMemory(seed, key, `ESCAPE_NOTE_${i}`));
    seed.close();
    const cli = join(process.cwd(), "src", "cli.ts");
    const tsx = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
    keys.forEach((key, i) => {
      const r = spawnSync(process.execPath, [tsx, cli, "inspect", "legacy", "show", key], {
        cwd: workspace,
        env: { ...process.env, FOSSEL_DB_PATH: dbPath },
        input: "quit\n",
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, new RegExp(`ESCAPE_NOTE_${i}`), key);
    });
  } finally {
    s.cleanup();
  }
});

test("the legacy notice counts only the matching key's live rows", () => {
  const t = createTestDb();
  try {
    insertMemory(t.db, "proj", "live legacy");
    const gone = insertMemory(t.db, "proj", "superseded legacy");
    t.db.prepare("UPDATE memories SET valid_to = 1 WHERE rowid = ?").run(gone);
    insertMemory(t.db, "other", "unrelated legacy");
    assert.match(legacyNoticeFor(t.db, { canonical: "proj~0123456789ab", legacyKey: "proj" }) ?? "", /1 older memory/);
    // A remote checkout in a folder named proj may be where those rows came from; the notice is count-only.
    assert.match(legacyNoticeFor(t.db, { canonical: "github.com/acme/app", legacyKey: "acme/app", folder: "proj" }) ?? "", /1 older memory/);
    assert.equal(legacyNoticeFor(t.db, { canonical: "unrelated~0123456789ab", legacyKey: "unrelated" }), null);
  } finally {
    t.cleanup();
  }
});
