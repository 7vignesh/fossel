import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runMigrations } from "../src/db/migrate.js";
import { handoffScope } from "../src/lib/handoff.js";
import { createInspectorState, runInspectorCommand } from "../src/lib/inspector.js";
import { adoptLegacy, legacyNoticeFor, listLegacyKeys } from "../src/lib/legacy.js";
import { recordEdge } from "../src/lib/edges.js";
import { supersedeMemory } from "../src/lib/memory.js";
import { exportMemories, importMemories } from "../src/lib/portability.js";
import { approvePendingProposal, submitPendingProposal } from "../src/lib/proposals.js";
import { rememberNote } from "../src/lib/remember.js";
import {
  LegacyRepoKeyError,
  RepoIdentityError,
  canonicalRepoName,
  isLegacyRepoKey,
  normalizeGitRemote,
  resolveRepo,
  resolveRepoArg,
} from "../src/lib/repo.js";
import { createTestDb, insertMemory } from "./helpers.js";

const skip = spawnSync("git", ["--version"]).status !== 0;

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

function scratch(): { dir: string; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-host-")));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function checkout(parent: string, name: string, remote?: string): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  if (remote) git(dir, "remote", "add", "origin", remote);
  return dir;
}

const count = (db: Database.Database, repo: string) =>
  (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(repo) as { n: number }).n;

test("equivalent spellings of one remote share a key; hosts, ports and path case stay distinct", () => {
  const same = [
    "https://github.com/acme/app.git",
    "https://github.com/acme/app",
    "https://github.com/acme/app/",
    "https://user:token@GitHub.com/acme/app.git",
    "https://github.com:443/acme/app.git",
    "http://github.com/acme/app.git",
    "git@github.com:acme/app.git",
    "git@GITHUB.COM:acme/app",
    "ssh://git@github.com/acme/app.git",
    "ssh://git@github.com:22/acme/app.git",
    "git+ssh://git@github.com/acme/app.git",
    "git://github.com/acme/app.git",
  ];
  for (const url of same) assert.equal(normalizeGitRemote(url), "github.com/acme/app", url);

  // Different hosts, non-default ports and path case never collapse.
  assert.equal(normalizeGitRemote("https://gitlab.com/acme/app.git"), "gitlab.com/acme/app");
  assert.equal(normalizeGitRemote("ssh://git@git.internal.example:2222/acme/app.git"), "git.internal.example:2222/acme/app");
  assert.equal(normalizeGitRemote("https://git.internal.example:8443/acme/app"), "git.internal.example:8443/acme/app");
  assert.equal(normalizeGitRemote("https://github.com/Acme/App.git"), "github.com/Acme/App");
  assert.notEqual(normalizeGitRemote("https://github.com/Acme/App.git"), normalizeGitRemote("https://github.com/acme/app.git"));
  assert.equal(normalizeGitRemote("https://[::1]:3000/acme/app.git"), "[::1]:3000/acme/app");

  // Self-hosted nested groups and single-segment paths keep their host.
  assert.equal(normalizeGitRemote("git@git.corp.example:platform/infra/api.git"), "git.corp.example/platform/infra/api");
  assert.equal(normalizeGitRemote("https://git.example.com/app.git"), "git.example.com/app");
  // Percent-encoded paths decode; `~` stays reserved for local keys.
  assert.equal(normalizeGitRemote("https://git.example.com/acme/My%20App.git"), "git.example.com/acme/My App");
  assert.equal(normalizeGitRemote("https://git.example.com/~alice/app.git"), "git.example.com/%7Ealice/app");
  assert.equal(normalizeGitRemote("https://git.example.com/acme/100%25.git"), "git.example.com/acme/100%25");
});

test("literal %7E and ~ in a remote path stay different keys", () => {
  const tilde = normalizeGitRemote("git@git.example.com:acme/a~b.git");
  const literal = normalizeGitRemote("git@git.example.com:acme/a%7Eb.git");
  assert.equal(tilde, "git.example.com/acme/a%7Eb");
  assert.equal(literal, "git.example.com/acme/a%257Eb");
  assert.notEqual(tilde, literal);
  // A URL's own percent-encoding is decoded first, so it still names the `~` path.
  assert.equal(normalizeGitRemote("https://git.example.com/acme/a%7Eb.git"), tilde);
});

test("a host-qualified key that an older release used for another repository is not used until claimed", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    // 3.5.0 keyed `https://gitlab.com/github.com/acme/app` as `github.com/acme/app`.
    insertMemory(t.db, "github.com/acme/app", "GITLAB_NOTE from the nested GitLab group");
    t.db.prepare("INSERT INTO legacy_repo_keys (key, recorded_at) VALUES ('github.com/acme/app', 1)").run();
    const hub = checkout(s.dir, "hub", "https://github.com/acme/app.git");
    const lab = checkout(s.dir, "lab", "https://gitlab.com/github.com/acme/app.git");
    assert.equal(resolveRepo(lab, t.db).canonical, "gitlab.com/github.com/acme/app");

    // The GitHub checkout cannot read or write the colliding key.
    assert.throws(() => resolveRepo(hub, t.db), RepoIdentityError);
    assert.throws(() => resolveRepoArg(undefined, hub, t.db), RepoIdentityError);

    // Its owner moves the rows from the GitLab checkout; the mark clears and the key is free.
    const state = createInspectorState(null);
    const run = (workspace: string, line: string) => runInspectorCommand(t.db, state, line, { workspace }).lines.join("\n");
    run(lab, "legacy adopt github.com/acme/app");
    assert.match(run(lab, "y"), /Adopted 1 memory/);
    assert.equal(count(t.db, "gitlab.com/github.com/acme/app"), 1);
    assert.equal(resolveRepo(hub, t.db).canonical, "github.com/acme/app");
    assert.equal(count(t.db, "github.com/acme/app"), 0, "the GitHub repository sees none of the GitLab rows");
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("deleting the last older row frees the key for new memories", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const old = insertMemory(t.db, "github.com/acme/app", "Older row under this exact key");
    t.db.prepare("INSERT INTO legacy_repo_keys (key, recorded_at) VALUES ('github.com/acme/app', 1)").run();
    const hub = checkout(s.dir, "hub", "https://github.com/acme/app.git");
    assert.throws(() => resolveRepo(hub, t.db), RepoIdentityError);

    // The user deletes the older row by hand instead of adopting it.
    t.db.prepare("DELETE FROM memories WHERE rowid = ?").run(old);
    assert.equal(resolveRepo(hub, t.db).canonical, "github.com/acme/app");
    assert.equal(isLegacyRepoKey(t.db, "github.com/acme/app"), false, "the stale mark is cleared");

    // The repository's own new memory does not lock the key again.
    assert.equal(rememberNote(t.db, hub, { repo: "github.com/acme/app", note: "New memory after cleanup." }).status, "stored");
    assert.equal(resolveRepo(hub, t.db).canonical, "github.com/acme/app");
    assert.equal(count(t.db, "github.com/acme/app"), 1);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("an import that commits after the mark is read keeps its rows protected", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    t.db.prepare("INSERT INTO legacy_repo_keys (key, recorded_at) VALUES ('github.com/acme/app', 1)").run();
    const hub = checkout(s.dir, "hub", "https://github.com/acme/app.git");
    // Another process (a second connection) commits a legacy row after this
    // resolution has seen the mark and an empty key, just before the mark is
    // cleared: the window a check-then-delete loses.
    const other = new Database(join(t.dir, "memory.db"));
    let imported = false;
    const prepare = t.db.prepare.bind(t.db);
    (t.db as unknown as { prepare: (sql: string) => Database.Statement }).prepare = (sql: string) => {
      if (!imported && sql.startsWith("DELETE FROM legacy_repo_keys")) {
        imported = true;
        insertMemory(other, "github.com/acme/app", "Imported by another process");
      }
      return prepare(sql);
    };
    try {
      assert.throws(() => resolveRepo(hub, t.db), RepoIdentityError);
    } finally {
      (t.db as unknown as { prepare: unknown }).prepare = prepare;
      other.close();
    }
    assert.equal(imported, true);
    assert.equal(isLegacyRepoKey(t.db, "github.com/acme/app"), true, "the imported rows keep their mark");
    assert.throws(() => resolveRepo(hub, t.db), RepoIdentityError);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("a repository can explicitly claim older rows stored under its own key", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    insertMemory(t.db, "github.com/acme/app", "Older row under this exact key");
    t.db.prepare("INSERT INTO legacy_repo_keys (key, recorded_at) VALUES ('github.com/acme/app', 1)").run();
    const hub = checkout(s.dir, "hub", "https://github.com/acme/app.git");
    const state = createInspectorState(null);
    const run = (line: string) => runInspectorCommand(t.db, state, line, { workspace: hub }).lines.join("\n");
    assert.match(run("legacy adopt github.com/acme/app --ids 1"), /claim it whole/);
    assert.match(run("legacy adopt github.com/acme/app"), /Type y to adopt/);
    assert.match(run("y"), /Adopted 1 memory/);
    assert.equal(resolveRepo(hub, t.db).canonical, "github.com/acme/app");
    assert.equal(isLegacyRepoKey(t.db, "github.com/acme/app"), false);
    assert.equal(count(t.db, "github.com/acme/app"), 1);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("local and malformed remotes are not remote identities", () => {
  for (const url of [
    "",
    "   ",
    "/srv/git/app.git",
    "../app.git",
    "./app",
    "C:\\repos\\app.git",
    "C:/repos/app.git",
    "file:///srv/git/app.git",
    "https://github.com",
    "https://github.com/",
    "https://github.com/acme/../app.git",
    "https://github.com/acme//app.git",
    "https://github.com/acme/app?x=1",
    "https://bad_host!/acme/app",
    "ftp://example.com/acme/app.git",
    "github.com:",
    "not a remote",
  ]) {
    assert.equal(normalizeGitRemote(url), null, JSON.stringify(url));
  }
});

test("the same owner/repo on different hosts gets separate memories", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const hub = checkout(s.dir, "hub", "git@github.com:acme/app.git");
    const lab = checkout(s.dir, "lab", "https://gitlab.com/acme/app.git");
    const corp = checkout(s.dir, "corp", "ssh://git@git.internal.example:2222/acme/app.git");
    const keys = [hub, lab, corp].map((dir) => resolveRepo(dir, t.db).canonical);
    assert.deepEqual(keys, ["github.com/acme/app", "gitlab.com/acme/app", "git.internal.example:2222/acme/app"]);

    const saved = rememberNote(t.db, hub, { repo: keys[0], note: "GitHub app deploys with Actions." });
    assert.equal(saved.status, "stored");
    assert.equal(count(t.db, keys[0]), 1);
    assert.equal(count(t.db, keys[1]), 0);
    assert.equal(count(t.db, keys[2]), 0);
    // Another host's key is not reachable by naming the shared path.
    assert.equal(resolveRepoArg("acme/app", lab, t.db).canonical, "gitlab.com/acme/app");
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("a linked worktree and a subdirectory share the host-qualified key; handoff scope is unchanged", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const main = checkout(s.dir, "app", "https://github.com/acme/app.git");
    const worktree = join(s.dir, "app-feature");
    git(main, "worktree", "add", "-q", worktree);
    const sub = join(main, "packages", "core");
    mkdirSync(sub, { recursive: true });
    for (const cwd of [main, worktree, sub]) {
      assert.equal(resolveRepo(cwd, t.db).canonical, "github.com/acme/app", cwd);
    }
    // Handoffs stay keyed by the physical checkout, shown under the repository path.
    const scopes = [main, worktree, sub].map((cwd) => handoffScope(cwd));
    for (const scope of scopes) assert.ok(scope.ok);
    assert.equal(new Set(scopes.map((scope) => (scope.ok ? scope.scope.key : ""))).size, 1);
    assert.equal(canonicalRepoName(main).displayName, "acme/app");
    // A remote that is a local path falls back to the physical identity.
    const mirror = checkout(s.dir, "mirror", join(s.dir, "bare.git"));
    assert.match(resolveRepo(mirror, t.db).canonical, /^mirror~[0-9a-f]{12}$/);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("migration 021 marks every pre-existing key legacy, host-shaped ones included, and moves nothing", () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-021-")));
  const path = join(dir, "m.db");
  try {
    // A 3.5.0-era database: every migration except 021, with rows under old keys.
    const db = new Database(path);
    runMigrations(db);
    db.prepare("DELETE FROM migrations WHERE name = '021_add_legacy_repo_keys'").run();
    db.exec("DROP TABLE legacy_repo_keys");
    insertMemory(db, "acme/app", "Host-less remote key from 3.5.0");
    insertMemory(db, "my.group/app", "Older key that only looks host-qualified");
    insertMemory(db, "proj", "Bare folder key");
    insertMemory(db, "proj~0123456789ab", "Local key keeps its meaning");
    const before = db.prepare("SELECT rowid, repo, note FROM memories ORDER BY rowid").all();

    runMigrations(db);
    assert.deepEqual(db.prepare("SELECT rowid, repo, note FROM memories ORDER BY rowid").all(), before, "no row is re-keyed or edited");
    assert.equal(isLegacyRepoKey(db, "acme/app"), true);
    assert.equal(isLegacyRepoKey(db, "my.group/app"), true, "an older host-shaped key is not attributed to a host");
    assert.equal(isLegacyRepoKey(db, "proj"), true);
    assert.equal(isLegacyRepoKey(db, "proj~0123456789ab"), false);
    assert.equal(isLegacyRepoKey(db, "github.com/acme/app"), false, "new host-qualified keys are not legacy");
    assert.deepEqual(listLegacyKeys(db).map((row) => row.repo).sort(), ["acme/app", "my.group/app", "proj"]);
    // Re-running is a no-op.
    runMigrations(db);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM legacy_repo_keys").get() as { n: number }).n, 3);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ambiguous legacy keys are refused for agents and never mapped to a host", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const hub = checkout(s.dir, "app", "https://github.com/acme/app.git");
    const other = checkout(s.dir, "other", "https://github.com/acme/other.git");
    insertMemory(t.db, "acme/app", "Old memory of some acme/app, host unknown");
    t.db.prepare("INSERT INTO legacy_repo_keys (key, recorded_at) VALUES ('my.group/app', 1)").run();
    insertMemory(t.db, "my.group/app", "Older host-shaped key");

    // From another repository, naming the legacy key is refused.
    assert.throws(() => resolveRepoArg("acme/app", other, t.db), LegacyRepoKeyError);
    assert.throws(() => resolveRepoArg("my.group/app", other, t.db), LegacyRepoKeyError);
    // From the matching checkout, the name means the workspace, never the legacy rows.
    assert.equal(resolveRepoArg("acme/app", hub, t.db).canonical, "github.com/acme/app");
    assert.equal(count(t.db, "github.com/acme/app"), 0, "nothing was moved to the host-qualified key");
    // An alias pointing at a legacy key is never followed.
    t.db.prepare("INSERT INTO repo_aliases (alias, canonical, created_at) VALUES ('github.com/acme/legacy', 'acme/app', 1)").run();
    assert.equal(resolveRepoArg("github.com/acme/legacy", other, t.db).canonical, "github.com/acme/legacy");
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("the notice is count-only and names the earlier key without picking a host", () => {
  const t = createTestDb();
  try {
    insertMemory(t.db, "acme/app", "PRIVATE_DETAIL from some host");
    insertMemory(t.db, "acme/app", "Second old note");
    const notice = legacyNoticeFor(t.db, { canonical: "github.com/acme/app", legacyKey: "acme/app", folder: "app" });
    assert.ok(notice);
    assert.match(notice, /2 older memories/);
    assert.match(notice, /"acme\/app"/);
    assert.match(notice, /which Git host or checkout/);
    assert.match(notice, /fossel inspect legacy/);
    assert.ok(!notice.includes("PRIVATE_DETAIL"));
    // The same notice shows for the same path on another host: the key cannot say which host it was.
    assert.ok(legacyNoticeFor(t.db, { canonical: "gitlab.com/acme/app", legacyKey: "acme/app" }));
    assert.equal(legacyNoticeFor(t.db, { canonical: "github.com/acme/other", legacyKey: "acme/other" }), null);
  } finally {
    t.cleanup();
  }
});

test("adopting a host-less key keeps relationships, history and pending corrections, and changes nothing else", () => {
  const t = createTestDb();
  const TO = "github.com/acme/app";
  try {
    const a = insertMemory(t.db, "acme/app", "Releases are cut from main");
    const b = insertMemory(t.db, "acme/app", "Old cache TTL is 60 seconds");
    const c = insertMemory(t.db, "acme/app", "New cache TTL is 120 seconds");
    const idOf = (row: number) => (t.db.prepare("SELECT id FROM memories WHERE rowid = ?").get(row) as { id: string }).id;
    assert.equal(supersedeMemory(t.db, { id: b, supersededBy: c, repo: "acme/app" }).status, "superseded");
    recordEdge(t.db, idOf(a), idOf(c), "relates_to");
    const correction = submitPendingProposal(
      t.db,
      { note: "Releases are cut from release branches", type: "convention", supersedes_id: a },
      { repo: "acme/app", sourceClient: "codex" },
    );
    assert.equal(correction.status, "stored");
    insertMemory(t.db, "gitlab.com/acme/app", "Other host, must not move");

    const result = adoptLegacy(t.db, "acme/app", TO);
    assert.equal(result.status, "adopted");
    assert.equal(count(t.db, "acme/app"), 0);
    assert.equal(count(t.db, TO), 3);
    assert.equal(count(t.db, "gitlab.com/acme/app"), 1);
    assert.equal(isLegacyRepoKey(t.db, TO), false, "the destination stays a current key");
    // relates_to is symmetric and stored in canonical order.
    const edge = t.db
      .prepare("SELECT valid_to FROM memory_edges WHERE type = 'relates_to' AND ((src_id = ? AND dst_id = ?) OR (src_id = ? AND dst_id = ?))")
      .get(idOf(a), idOf(c), idOf(c), idOf(a)) as { valid_to: number | null };
    assert.equal(edge.valid_to, null, "the relationship survives");
    const old = t.db.prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?").get(b) as { valid_to: number | null; metadata_json: string };
    assert.notEqual(old.valid_to, null, "supersession survives");
    assert.match(old.metadata_json, /"action":"adopted","from":"acme\/app"/);
    const approved = approvePendingProposal(t.db, TO, (correction as { proposal: { id: string } }).proposal.id, process.cwd());
    assert.equal(approved.status, "approved", JSON.stringify(approved));
  } finally {
    t.cleanup();
  }
});

test("inspect legacy labels a host-less key and adopts it into the current host-qualified key", { skip }, () => {
  const s = scratch();
  const t = createTestDb();
  try {
    const workspace = checkout(s.dir, "app", "https://github.com/acme/app.git");
    insertMemory(t.db, "acme/app", "Host-less retry policy note");
    const state = createInspectorState(null);
    const run = (line: string) => runInspectorCommand(t.db, state, line, { workspace }).lines.join("\n");
    assert.match(run("legacy"), /acme\/app \| legacy remote key \(no host\) \| 1/);
    assert.match(run("legacy"), /Current repository: github\.com\/acme\/app/);
    assert.match(run("legacy adopt acme/app --dry-run"), /into "github\.com\/acme\/app"/);
    run("legacy adopt acme/app");
    assert.match(run("y"), /Adopted 1 memory/);
    assert.equal(count(t.db, "github.com/acme/app"), 1);
  } finally {
    t.cleanup();
    s.cleanup();
  }
});

test("importing an older export keeps its keys legacy; a v4 round trip keeps current keys current", () => {
  const src = createTestDb();
  const dst = createTestDb();
  try {
    insertMemory(src.db, "acme/app", "Host-less from an older export");
    insertMemory(src.db, "github.com/acme/app", "Current host-qualified memory");
    insertMemory(src.db, "proj~0123456789ab", "Local key");
    const v4 = exportMemories(src.db);
    assert.deepEqual(v4.legacy_keys, ["acme/app"]);

    // An older (v3) envelope: every non-local key was written before host-qualified keys.
    const v3 = JSON.parse(JSON.stringify({ ...v4, version: 3, legacy_keys: undefined }));
    importMemories(dst.db, v3, dst.dir);
    assert.equal(isLegacyRepoKey(dst.db, "github.com/acme/app"), true, "a v3 key that looks host-qualified stays legacy");
    assert.equal(isLegacyRepoKey(dst.db, "proj~0123456789ab"), false);

    const fresh = createTestDb();
    try {
      importMemories(fresh.db, JSON.parse(JSON.stringify(v4)), fresh.dir);
      assert.equal(isLegacyRepoKey(fresh.db, "github.com/acme/app"), false);
      assert.equal(isLegacyRepoKey(fresh.db, "acme/app"), true);
    } finally {
      fresh.cleanup();
    }
    // A key that already holds current rows keeps its meaning, and the older
    // rows for it are refused: they never surface as current memories.
    const existing = createTestDb();
    try {
      insertMemory(existing.db, "github.com/acme/app", "Already here");
      const result = importMemories(existing.db, JSON.parse(JSON.stringify(v3)), existing.dir);
      assert.equal(isLegacyRepoKey(existing.db, "github.com/acme/app"), false);
      assert.deepEqual(
        (existing.db.prepare("SELECT note FROM memories WHERE repo = 'github.com/acme/app'").all() as { note: string }[]).map((r) => r.note),
        ["Already here"],
        "no older row is stored under the current key",
      );
      assert.equal(result.memoriesLegacyConflict, 1);
      // The other older keys import as legacy, as in an empty database.
      assert.equal(isLegacyRepoKey(existing.db, "acme/app"), true);
      assert.equal(count(existing.db, "acme/app"), 1);
      // Re-importing is idempotent and still refuses the conflicting rows.
      assert.equal(importMemories(existing.db, JSON.parse(JSON.stringify(v3)), existing.dir).memoriesLegacyConflict, 1);
      assert.equal(count(existing.db, "github.com/acme/app"), 1);
    } finally {
      existing.cleanup();
    }
  } finally {
    src.cleanup();
    dst.cleanup();
  }
});
