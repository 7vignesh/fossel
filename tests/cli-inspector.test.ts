import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runMigrations } from "../src/db/migrate.js";
import { normalizeText } from "../src/lib/dedupe.js";
import { MAX_TOPIC_EXPLAIN_SNAPSHOT_BYTES, previewTopicRecall } from "../src/lib/explain.js";
import { submitPendingProposal } from "../src/lib/proposals.js";
import { exportMemories } from "../src/lib/portability.js";
import { canonicalRepoName } from "../src/lib/repo.js";
import { insertMemory } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function run(dbPath: string, cwd: string, args: string[], input?: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), ...args], {
    cwd,
    env: { ...process.env, FOSSEL_DB_PATH: dbPath, ...env },
    encoding: "utf8",
    input,
  });
}

interface Seed {
  note: string;
  repo?: string;
  pinned?: boolean;
  supersede?: boolean;
  updatedAt?: number;
  metadataJson?: string;
}

const DEFAULT_SEED: Seed[] = [
  { note: "Use pnpm workspaces for the monorepo" },
  { note: "Alerts go to the oncall channel in Slack" },
  { note: "Deploys go out every Friday after the freeze" },
  { note: "Use pnpm workspaces for the monorepo." },
  { note: "Other repo note", repo: "other/repo" },
];

/** A scratch database and a project folder whose repo key resolves to `proj`. */
function setup(seed: Seed[] = DEFAULT_SEED) {
  const dir = mkdtempSync(join(tmpdir(), "fossel-cli-it-"));
  const project = join(dir, "proj");
  mkdirSync(project);
  // Outside Git the key is `proj~<hash of the physical directory>`.
  const key = canonicalRepoName(project).canonical;
  const dbPath = join(dir, "memory.db");
  const db = new Database(dbPath);
  runMigrations(db);
  const insert = db.prepare(
    "INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized, valid_to) VALUES (?, ?, 'convention', ?, '[]', 1, ?, ?, ?, ?, ?)",
  );
  seed.forEach((row, index) => {
    insert.run(
      `id${index}`,
      row.repo ?? key,
      row.note,
      row.updatedAt ?? 100 + index,
      row.pinned ? 1 : 0,
      row.metadataJson ?? "{}",
      normalizeText(row.note),
      row.supersede ? 5 : null,
    );
  });
  db.close();

  const query = <T>(sql: string): T => {
    const reopened = new Database(dbPath);
    try {
      return reopened.prepare(sql).get() as T;
    } finally {
      reopened.close();
    }
  };
  return {
    dir,
    project,
    key,
    dbPath,
    count: (where = "1 = 1") => query<{ n: number }>(`SELECT COUNT(*) AS n FROM memories WHERE ${where}`).n,
    ftsOk: () => {
      const reopened = new Database(dbPath);
      try {
        reopened.prepare("INSERT INTO memories_fts(memories_fts) VALUES ('integrity-check')").run();
        return true;
      } catch {
        return false;
      } finally {
        reopened.close();
      }
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

// --- compact ----------------------------------------------------------------

test("compact --dry-run reports the duplicate and changes nothing", () => {
  const s = setup();
  try {
    const before = statSync(s.dbPath).size;
    const result = run(s.dbPath, s.project, ["compact", "--dry-run"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Dry run: nothing was changed\./);
    assert.match(result.stdout, /that would be removed: 1/);
    assert.match(result.stdout, /proj~[0-9a-f]{12}: 1/);
    assert.match(result.stdout, /Entries: 5 -> 4/);
    assert.equal(s.count(), 5);
    assert.equal(statSync(s.dbPath).size, before, "the database file must not change");
  } finally {
    s.cleanup();
  }
});

test("compact removes duplicates in every repo and a second run does nothing", () => {
  const s = setup([
    { note: "same note" },
    { note: "same note" },
    { note: "other same", repo: "other/repo" },
    { note: "other same", repo: "other/repo" },
    { note: "unique" },
  ]);
  try {
    const first = run(s.dbPath, s.project, ["compact"]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /^Compaction complete\./);
    assert.match(first.stdout, /removed: 2/);
    assert.match(first.stdout, /Entries: 5 -> 3/);
    assert.match(first.stdout, /reclaimed/);
    assert.equal(s.count(), 3);
    assert.ok(s.ftsOk());

    const second = run(s.dbPath, s.project, ["compact"]);
    assert.match(second.stdout, /removed: 0/);
    assert.match(second.stdout, /Entries: 3 -> 3/);
  } finally {
    s.cleanup();
  }
});

test("compact keeps superseded memories unless --purge-superseded is passed", () => {
  const s = setup([{ note: "old fact", supersede: true }, { note: "new fact" }]);
  try {
    assert.match(run(s.dbPath, s.project, ["compact"]).stdout, /purged: 0/);
    assert.equal(s.count("valid_to IS NOT NULL"), 1);

    const purge = run(s.dbPath, s.project, ["compact", "--purge-superseded"]);
    assert.match(purge.stdout, /purged: 1/);
    assert.equal(s.count("valid_to IS NOT NULL"), 0);
    assert.equal(s.count(), 1);
  } finally {
    s.cleanup();
  }
});

test("compact rejects a typo before touching the database", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["compact", "--dryrun"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown option for compact: --dryrun \(did you mean --dry-run\?\)/);
    assert.equal(result.stdout, "");
    assert.equal(s.count(), 5, "nothing may be deleted");
  } finally {
    s.cleanup();
  }
});

test("compact on a database that does not exist yet is a clean no-op", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-cli-it-empty-"));
  try {
    const dbPath = join(dir, "new", "memory.db");
    const result = run(dbPath, dir, ["compact"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Entries: 0 -> 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- explain ----------------------------------------------------------------

test("explain reports the exact tier, scores and latency", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["explain", "pnpm workspaces"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Query: "pnpm workspaces"/);
    assert.match(result.stdout, /Repo: proj~[0-9a-f]{12}/);
    assert.match(result.stdout, /Lead tier: exact/);
    assert.match(result.stdout, /Latency: \d+ us/);
    assert.match(result.stdout, /exact\s+-\d+\.\d+\s+0\.0\d+\s+fts#1/);
  } finally {
    s.cleanup();
  }
});

test("explain reports the OR tier for a prose question", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["explain", "where", "do", "alert", "messages", "go"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Query: "where do alert messages go"/, "unquoted words are joined into one query");
    assert.match(result.stdout, /Lead tier: OR/);
  } finally {
    s.cleanup();
  }
});

test("explain reports the stemmed-prefix tier when only inflection differs", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["explain", "deployment"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Lead tier: stemmed-prefix/);
    assert.match(result.stdout, /stemmed-prefix\s+-\d/);
    assert.match(result.stdout, /Deploys go out every Friday/);
  } finally {
    s.cleanup();
  }
});

test("explain says so when nothing matches, and stays inside the repo", () => {
  const s = setup();
  try {
    const miss = run(s.dbPath, s.project, ["explain", "quantum entanglement"]);
    assert.equal(miss.status, 0, miss.stderr);
    assert.match(miss.stdout, /Lead tier: none/);
    assert.match(miss.stdout, /No memory matched in any tier/);

    const elsewhere = run(s.dbPath, s.project, ["explain", "other repo note"]);
    assert.doesNotMatch(elsewhere.stdout, /Other repo note/, "memories of another repo must not appear");
  } finally {
    s.cleanup();
  }
});

test("explain does not change what stats counts as accessed", () => {
  const s = setup();
  try {
    run(s.dbPath, s.project, ["explain", "pnpm workspaces"]);
    assert.equal(s.count("access_count > 0"), 0);
  } finally {
    s.cleanup();
  }
});

test("explain without a query exits 1, and a bad option never creates a database", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-cli-it-nodb-"));
  try {
    const dbPath = join(dir, "never", "memory.db");
    const noQuery = run(dbPath, dir, ["explain"]);
    assert.equal(noQuery.status, 1);
    assert.match(noQuery.stderr, /explain needs a query/);

    const badFlag = run(dbPath, dir, ["explain", "--verbose", "x"]);
    assert.equal(badFlag.status, 1);
    assert.match(badFlag.stderr, /explain accepts --topic-recall/);
    assert.equal(existsSync(join(dir, "never")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- inspect, scripted (stdin is not a TTY) -------------------------------------

test("inspect with scripted input lists, shows and searches without escape codes", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "list\nshow 2\nsearch pnpm workspaces\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Fossel inspector - proj~[0-9a-f]{12} \(4 live\)/);
    assert.match(result.stdout, /Alerts go to the oncall channel in Slack/);
    assert.match(result.stdout, /Memory 2 {2}\(legacy id: id1\)/);
    assert.match(result.stdout, /Lead tier: exact/);
    assert.doesNotMatch(result.stdout, /\u001b\[/, "no ANSI codes when stdout is not a TTY");
    assert.doesNotMatch(result.stdout, /fossel> /, "no prompt when stdin is not a TTY");
    assert.equal(s.count(), 5, "read-only commands must not change anything");
  } finally {
    s.cleanup();
  }
});

test("inspect keeps colour off even when NO_COLOR is unset, because the output is piped", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "repos\nquit\n", { NO_COLOR: "" });
    assert.doesNotMatch(result.stdout, /\u001b\[/);
    assert.match(result.stdout, /proj~[0-9a-f]{12} \(current\)/);
  } finally {
    s.cleanup();
  }
});

test("inspect deletes only after an explicit y", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "delete 2\ny\nlist\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Delete memory 2 from proj~[0-9a-f]{12}\?/);
    assert.match(result.stdout, /Deleted memory 2\./);
    assert.equal(s.count(), 4);
    assert.equal(s.count("rowid = 2"), 0);
    assert.ok(s.ftsOk());
    const afterList = result.stdout.slice(result.stdout.indexOf("Deleted memory 2."));
    assert.doesNotMatch(afterList, /Alerts go to the oncall/);
  } finally {
    s.cleanup();
  }
});

test("inspect cancels a delete on any other answer", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "delete 2\nn\ndelete 3\n\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.stdout.match(/Cancelled\. Nothing was deleted\./g) ?? []).length, 2);
    assert.equal(s.count(), 5);
  } finally {
    s.cleanup();
  }
});

test("inspect treats end of input during a confirmation as a cancel", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "delete 2\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Input ended before confirmation\. Nothing was deleted\./);
    assert.equal(s.count(), 5);
  } finally {
    s.cleanup();
  }
});

test("inspect refuses to delete a memory from another repo until the scope changes", () => {
  const s = setup();
  try {
    const refused = run(s.dbPath, s.project, ["inspect"], "delete 5\ny\nquit\n");
    assert.match(refused.stdout, /Memory 5 belongs to other\/repo, not proj~[0-9a-f]{12}/);
    assert.equal(s.count(), 5, "the stray y must not delete anything");

    const switched = run(s.dbPath, s.project, ["inspect"], "repo all\ndelete 5\ny\nquit\n");
    assert.match(switched.stdout, /Deleted memory 5\./);
    assert.equal(s.count(), 4);
  } finally {
    s.cleanup();
  }
});

test("inspect with empty input exits 0 and changes nothing", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Fossel inspector/);
    assert.equal(s.count(), 5);
  } finally {
    s.cleanup();
  }
});

test("inspect starts on all repos when the current repo has no memories", () => {
  const s = setup([{ note: "Other repo note", repo: "other/repo" }]);
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "list\nquit\n");
    assert.match(result.stdout, /^Fossel inspector - all repos \(1 live\)/);
    assert.match(result.stdout, /other\/repo/);
  } finally {
    s.cleanup();
  }
});

test("inspect rejects arguments before opening the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-cli-it-nodb-"));
  try {
    const dbPath = join(dir, "never", "memory.db");
    const result = run(dbPath, dir, ["inspect", "--all"], "");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /inspect takes no options/);
    assert.equal(existsSync(join(dir, "never")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--help lists the new commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-cli-it-help-"));
  try {
    const result = run(join(dir, "m.db"), dir, ["--help"]);
    assert.equal(result.status, 0);
    for (const word of ["compact", "explain", "inspect"]) {
      assert.match(result.stdout, new RegExp(word));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function topicConfig(s: ReturnType<typeof setup>, enabled: boolean) {
  mkdirSync(join(s.project, ".fossel"), { recursive: true });
  writeFileSync(join(s.project, ".fossel", "config.json"), JSON.stringify({ topicRecall: enabled }));
}

function topicEnv(s: ReturnType<typeof setup>, extra: Record<string, string> = {}) {
  return {
    HOME: join(s.dir, "home"), USERPROFILE: join(s.dir, "home"), CODEX_HOME: join(s.dir, "codex"),
    FOSSEL_HOOK_STATE_DIR: join(s.dir, "hook-state"), FOSSEL_NO_UPDATE_NOTICE: "0",
    FOSSEL_EMBEDDINGS: "", FOSSEL_EMBEDDER_CMD: "", ...extra,
  };
}

function topicPreview(s: ReturnType<typeof setup>, prompt: string, extra: Record<string, string> = {}) {
  return run(s.dbPath, s.project, ["explain", "--topic-recall", prompt], undefined, topicEnv(s, extra));
}

function sourceRecords(db: Database.Database) {
  return {
    memories: db.prepare("SELECT rowid, * FROM memories ORDER BY rowid").all(),
    aliases: db.prepare("SELECT * FROM repo_aliases ORDER BY alias").all(),
    embeddings: db.prepare("SELECT * FROM memory_embeddings ORDER BY memory_rowid").all(),
    proposals: db.prepare("SELECT * FROM memory_proposals ORDER BY id").all(),
  };
}

function storedFiles(path: string) {
  const digest = (file: string) => existsSync(file)
    ? { bytes: statSync(file).size, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") }
    : null;
  return { db: digest(path), wal: digest(`${path}-wal`) };
}

// SQLite readers update -shm read marks and may create an empty -wal; neither holds memory data.
function assertStoredDataUnchanged(path: string, before: ReturnType<typeof storedFiles>) {
  const after = storedFiles(path);
  assert.deepEqual(after.db, before.db, "main DB bytes changed");
  if (before.wal) assert.deepEqual(after.wal, before.wal, "WAL bytes changed");
  else assert.ok(after.wal === null || after.wal.bytes === 0, "a WAL created by the reader must hold no frames");
}

const TOPIC_PRIVATE_PROMPT = "Production deployment release checklist TOPIC_PRIVATE_PROMPT";

test("topic-recall explain reports default-off and disabled configuration without echoing prompts", () => {
  const s = setup([{ note: "Production deployment release checklist uses a canary hold." }]);
  try {
    const before = storedFiles(s.dbPath);
    for (const config of [undefined, false]) {
      if (config !== undefined) topicConfig(s, config);
      const result = topicPreview(s, TOPIC_PRIVATE_PROMPT);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Topic-recall preview for Claude Code, Codex, Pi, Kiro and Cursor \(fresh session state\)/);
      assert.match(result.stdout, /topicRecall: disabled/);
      assert.match(result.stdout, /fossel init --topic-recall/);
      assert.doesNotMatch(result.stdout + result.stderr, /TOPIC_PRIVATE_PROMPT|Query:/);
      assert.deepEqual(storedFiles(s.dbPath), before);
      assert.equal(existsSync(`${s.dbPath}-shm`), false, "the disabled preview never reads the source");
    }
    assert.equal(existsSync(join(s.dir, "version.json")), false);
    assert.equal(existsSync(join(s.dir, "hook-state")), false);
  } finally { s.cleanup(); }
});

test("topic-recall explain distinguishes no candidates and ignored acknowledgements", () => {
  const s = setup([{ note: "Use pnpm workspaces for the monorepo", pinned: true }]);
  try {
    topicConfig(s, true);
    const result = topicPreview(s, "Quantum iguana rockets TOPIC_PRIVATE_PROMPT");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /topicRecall: enabled/);
    assert.match(result.stdout, /Result: no retrieval candidates/);
    assert.match(result.stdout, /Candidates: 0 \(limit 12\)/);
    assert.doesNotMatch(result.stdout, /pnpm workspaces|TOPIC_PRIVATE_PROMPT/);
    const ignored = topicPreview(s, "ok");
    assert.equal(ignored.status, 0, ignored.stderr);
    assert.match(ignored.stdout, /prompt is not substantive/);
    assert.equal(s.count("access_count > 0"), 0);
  } finally { s.cleanup(); }
});

test("topic-recall explain distinguishes candidates below the later-prompt relevance gate", () => {
  const s = setup([{ note: "New contributors follow the onboarding checklist in docs/onboarding.md." }]);
  try {
    topicConfig(s, true);
    const result = topicPreview(s, "What rollout process do production deployments follow for the release checklist?");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Result: candidates below the later-prompt relevance gate/);
    assert.match(result.stdout, /Candidates: 1 \(limit 12\)/);
    assert.match(result.stdout, /Eligible matches: 0 \(limit 3\)/);
    assert.doesNotMatch(result.stdout, /onboarding\.md|What rollout process/);
    assert.equal(s.count("access_count > 0"), 0);
  } finally { s.cleanup(); }
});

test("topic-recall explain shows bounded terminal-safe eligible matches in the current repo only", () => {
  const s = setup([
    ...Array.from({ length: 5 }, (_, index) => ({ note: `Production deployment release checklist uses canary step ${index}. ${"synthetic detail ".repeat(100)}` })),
    { note: "Production deployment release checklist OTHER_REPO_HIDDEN.", repo: "other/repo" },
    { note: "Production deployment release checklist SUPERSEDED_HIDDEN.", supersede: true },
    { note: "Production deployment release checklist CONTROL_SAFE \u001b[31m synthetic detail." },
  ]);
  try {
    topicConfig(s, true);
    const db = new Database(s.dbPath);
    try {
      assert.equal(submitPendingProposal(db, { note: "Production deployment release checklist PENDING_HIDDEN." }, { repo: s.key, sourceClient: "codex" }).status, "stored");
    } finally { db.close(); }
    const result = topicPreview(s, TOPIC_PRIVATE_PROMPT);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Result: eligible matches/);
    assert.match(result.stdout, /Repo: proj~[0-9a-f]{12}/);
    assert.match(result.stdout, /Eligible matches: 3 \(limit 3\)/);
    assert.equal(result.stdout.split(/\r?\n/).filter((line) => /^  #\d+ /.test(line)).length, 3);
    assert.ok(result.stdout.length <= 2500);
    assert.doesNotMatch(result.stdout + result.stderr, /OTHER_REPO_HIDDEN|SUPERSEDED_HIDDEN|PENDING_HIDDEN|TOPIC_PRIVATE_PROMPT|\u001b/);
    assert.match(result.stdout, /no previously shown memories, existing session dedupe or rollback anchor/);
    assert.match(result.stdout, /does not prove hook delivery/);
    const controls = topicPreview(s, "Production deployment release checklist CONTROL_SAFE");
    assert.equal(controls.status, 0, controls.stderr);
    assert.match(controls.stdout, /CONTROL_SAFE \?\[31m/);
    assert.doesNotMatch(controls.stdout, /\u001b/);
    assert.equal(s.count("access_count > 0"), 0);
  } finally { s.cleanup(); }
});

test("topic-recall explain sees committed WAL rows while DB and WAL bytes, aliases, vectors and session files stay unchanged", () => {
  const s = setup([{ note: "Unrelated lint convention." }]);
  const db = new Database(s.dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("wal_autocheckpoint = 0");
    topicConfig(s, true);
    const note = "Production deployment release checklist includes WAL_VISIBLE.";
    const row = insertMemory(db, s.key, note);
    assert.ok(!readFileSync(s.dbPath).includes(Buffer.from("WAL_VISIBLE")));
    assert.ok(readFileSync(`${s.dbPath}-wal`).includes(Buffer.from("WAL_VISIBLE")));
    const hooks = join(s.project, ".codex", "hooks.json");
    mkdirSync(join(s.project, ".codex"));
    writeFileSync(hooks, "inert hook configuration sentinel");
    const stateDir = join(s.dir, "hook-state", "codex");
    mkdirSync(stateDir, { recursive: true });
    const state = join(stateDir, "sentinel.json");
    writeFileSync(state, JSON.stringify({ shownMemoryIds: [row], deploymentAnchor: "sentinel" }));
    const version = join(s.dir, "version.json");
    writeFileSync(version, '{"last_seen_version":"2.3.0","updated_at":1}');
    const config = join(s.project, ".fossel", "config.json");
    const sentinels = Object.fromEntries([state, version, config, hooks].map((path) => [path, readFileSync(path, "utf8")]));
    const records = sourceRecords(db);
    const files = storedFiles(s.dbPath);
    const result = topicPreview(s, "Production deployment release checklist WAL_VISIBLE TOPIC_PRIVATE_PROMPT", { FOSSEL_EMBEDDINGS: "1" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Result: eligible matches/);
    assert.match(result.stdout, /WAL_VISIBLE/);
    assert.doesNotMatch(result.stdout + result.stderr, /TOPIC_PRIVATE_PROMPT|Fossel was updated/);
    assert.deepEqual(sourceRecords(db), records);
    assertStoredDataUnchanged(s.dbPath, files);
    assert.deepEqual(readdirSync(stateDir), ["sentinel.json"]);
    for (const [path, text] of Object.entries(sentinels)) assert.equal(readFileSync(path, "utf8"), text);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM repo_aliases").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM memory_embeddings").get() as { n: number }).n, 0, "lazy backfill must stay private");
  } finally { db.close(); s.cleanup(); }
});

test("topic-recall explain rejects an over-limit logical WAL database before serialization or live retrieval", (t) => {
  const s = setup([{ note: "Production deployment release checklist source note." }]);
  const db = new Database(s.dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("wal_autocheckpoint = 0");
    topicConfig(s, true);
    db.exec("CREATE TABLE snapshot_ballast (padding BLOB)");
    db.prepare("INSERT INTO snapshot_ballast VALUES (zeroblob(?))").run(MAX_TOPIC_EXPLAIN_SNAPSHOT_BYTES + 4096);
    assert.ok(statSync(s.dbPath).size < MAX_TOPIC_EXPLAIN_SNAPSHOT_BYTES);
    const logical = (db.pragma("page_count", { simple: true }) as number) * (db.pragma("page_size", { simple: true }) as number);
    assert.ok(logical > MAX_TOPIC_EXPLAIN_SNAPSHOT_BYTES);
    const records = sourceRecords(db);
    const files = storedFiles(s.dbPath);
    const serialize = t.mock.method(db, "serialize", () => { throw new Error("serialization must not be attempted"); });
    const preview = previewTopicRecall(db, s.project, TOPIC_PRIVATE_PROMPT);
    assert.equal(preview.status, "snapshot-too-large");
    assert.equal(preview.sourceLogicalBytes, logical);
    assert.equal(serialize.mock.callCount(), 0);
    const embedder = join(s.dir, "must-not-run.cjs");
    const sentinel = join(s.dir, "EMBEDDER_MUST_NOT_RUN");
    writeFileSync(embedder, `require('fs').writeFileSync(${JSON.stringify(sentinel)}, 'unexpected');`);
    const result = topicPreview(s, TOPIC_PRIVATE_PROMPT, { FOSSEL_EMBEDDINGS: "1", FOSSEL_EMBEDDER_CMD: `"${process.execPath}" "${embedder}"` });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Result: snapshot too large; not evaluated/);
    assert.match(result.stdout, /Snapshot limit: 32 MiB logical database size \(includes WAL\)/);
    assert.match(result.stdout, /no serialization or live-DB fallback/);
    assert.doesNotMatch(result.stdout + result.stderr, /TOPIC_PRIVATE_PROMPT|Candidates:|Eligible matches:/);
    assert.equal(existsSync(sentinel), false);
    assert.deepEqual(sourceRecords(db), records);
    assertStoredDataUnchanged(s.dbPath, files);
    assert.equal(existsSync(join(s.dir, "version.json")), false);
    assert.equal(existsSync(join(s.dir, "hook-state")), false);
  } finally { db.close(); s.cleanup(); }
});

test("topic-recall explain with no other connection open reads WAL-only rows and leaves DB and WAL bytes unchanged", () => {
  const s = setup([{ note: "Production deployment release checklist CLOSED_VISIBLE." }]);
  try {
    topicConfig(s, true);
    const convert = new Database(s.dbPath);
    convert.pragma("journal_mode = WAL");
    convert.close();
    assert.equal(existsSync(`${s.dbPath}-wal`), false);
    const closed = storedFiles(s.dbPath);
    const first = topicPreview(s, TOPIC_PRIVATE_PROMPT);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /CLOSED_VISIBLE/);
    assertStoredDataUnchanged(s.dbPath, closed);

    const note = "Production deployment release checklist WAL_ONLY_VISIBLE.";
    const writer = [
      `const db = new (require(${JSON.stringify(createRequire(import.meta.url).resolve("better-sqlite3"))}))(${JSON.stringify(s.dbPath)});`,
      `db.pragma("wal_autocheckpoint = 0");`,
      `db.prepare("INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized) VALUES ('walonly', '${s.key}', 'convention', ?, '[]', 1, 200, 0, '{}', ?)").run(${JSON.stringify(note)}, ${JSON.stringify(normalizeText(note))});`,
      // An unclean exit skips the close-time checkpoint, so the committed row stays only in the WAL.
      `process.kill(process.pid, "SIGKILL");`,
    ].join("\n");
    spawnSync(process.execPath, ["-e", writer]);
    assert.ok(!readFileSync(s.dbPath).includes(Buffer.from("WAL_ONLY_VISIBLE")));
    assert.ok(readFileSync(`${s.dbPath}-wal`).includes(Buffer.from("WAL_ONLY_VISIBLE")));
    const read = () => {
      const reader = new Database(s.dbPath, { readonly: true });
      try { return sourceRecords(reader); } finally { reader.close(); }
    };
    const records = read();
    const crashed = storedFiles(s.dbPath);
    const second = topicPreview(s, "Production deployment release checklist WAL_ONLY_VISIBLE TOPIC_PRIVATE_PROMPT", { FOSSEL_EMBEDDINGS: "1" });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /Result: eligible matches/);
    assert.match(second.stdout, /WAL_ONLY_VISIBLE/);
    assert.doesNotMatch(first.stdout + first.stderr + second.stdout + second.stderr, /TOPIC_PRIVATE_PROMPT|Fossel was updated/);
    assertStoredDataUnchanged(s.dbPath, crashed);
    assert.deepEqual(read(), records);
    assert.equal(records.embeddings.length, 0, "lazy backfill must stay private");
    assert.equal(existsSync(join(s.dir, "hook-state")), false);
    assert.equal(existsSync(join(s.dir, "version.json")), false);
  } finally { s.cleanup(); }
});

test("topic-recall explain creates no source DB or notice state and redacts invalid prompt arguments", () => {
  const s = setup([]);
  try {
    topicConfig(s, true);
    const dbPath = join(s.dir, "missing", "memory.db");
    const result = run(dbPath, s.project, ["explain", "--topic-recall", TOPIC_PRIVATE_PROMPT], undefined, topicEnv(s));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Result: no retrieval candidates/);
    assert.equal(existsSync(join(s.dir, "missing")), false);
    assert.equal(existsSync(join(s.dir, "hook-state")), false);
    const invalid = run(dbPath, s.project, ["explain", "--topic-recall", "--TOPIC_PRIVATE_PROMPT"], undefined, topicEnv(s));
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Invalid topic-recall explain arguments/);
    assert.doesNotMatch(invalid.stdout + invalid.stderr, /TOPIC_PRIVATE_PROMPT/);
    const missing = run(dbPath, s.project, ["explain", "--topic-recall"], undefined, topicEnv(s));
    assert.equal(missing.status, 1);
    assert.equal(existsSync(join(s.dir, "missing")), false);
  } finally { s.cleanup(); }
});

test("ordinary explain results are unchanged after a topic-recall preview", () => {
  const s = setup([{ note: "Production deployment release checklist uses a canary hold." }]);
  try {
    topicConfig(s, true);
    const env = topicEnv(s, { FOSSEL_NO_UPDATE_NOTICE: "1" });
    const before = run(s.dbPath, s.project, ["explain", "Production deployment release checklist"], undefined, env);
    assert.equal(before.status, 0, before.stderr);
    assert.match(before.stdout, /Lead tier: exact/);
    const preview = topicPreview(s, TOPIC_PRIVATE_PROMPT);
    assert.equal(preview.status, 0, preview.stderr);
    const after = run(s.dbPath, s.project, ["explain", "Production deployment release checklist"], undefined, env);
    assert.equal(after.status, 0, after.stderr);
    const stable = (text: string) => text.replace(/Latency: \d+ us/, "Latency: <time>");
    assert.equal(stable(after.stdout), stable(before.stdout));
    assert.equal(s.count("access_count > 0"), 0);
  } finally { s.cleanup(); }
});

// --- inspector consolidate and supersede -----------------------------------

const NOW = Math.floor(Date.now() / 1000);
const STALE_NOTE = "Old unused deploy convention nobody looks at";
const REDUNDANT_A = "JWT token lives in localStorage and 401 redirects to /login page";
const REDUNDANT_B = "JWT token lives in localStorage and 401 redirects to the /login page";
const CONTRADICTED_A = "JWT no longer lives in localStorage; we moved to httpOnly cookies";
const CONTRADICTED_B = "JWT lives in localStorage and 401 redirects to /login";
const OTHER_NOTE = "Other repo stale note OTHER_REPO_ONLY";

function consolidationSeed(): Seed[] {
  return [
    { note: STALE_NOTE, updatedAt: NOW - 120 * 86400 },
    { note: REDUNDANT_A, updatedAt: NOW - 100 },
    { note: REDUNDANT_B, updatedAt: NOW - 99 },
    { note: CONTRADICTED_A, updatedAt: NOW - 98 },
    { note: CONTRADICTED_B, updatedAt: NOW - 97 },
    { note: OTHER_NOTE, repo: "other/repo", updatedAt: NOW - 120 * 86400 },
  ];
}

function snapshotRows(dbPath: string, table: string): unknown[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  } finally {
    db.close();
  }
}

function memoryRow(dbPath: string, rowId: number): Record<string, unknown> {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare("SELECT rowid AS row_id, * FROM memories WHERE rowid = ?").get(rowId) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

test("inspect consolidate reports stale, redundant and possibly contradicted findings for the selected repo only", () => {
  const s = setup(consolidationSeed());
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "consolidate\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Consolidation report: proj~[0-9a-f]{12}/);
    assert.match(result.stdout, /Analyzed 5 live memories\. Read-only; nothing was changed\./);
    assert.match(result.stdout, /\[stale\] #1\s+Old unused deploy convention/);
    assert.match(result.stdout, /Why: Never retrieved since creation \(120 days old\)/);
    assert.match(result.stdout, /Found \d+ findings \(up to 20\): 1 stale, \d+ redundant, \d+ possibly contradicted\./);
    assert.match(result.stdout, /\[redundant, heuristic\] #\d+ \(related: #\d+\)\s+JWT token lives in localStorage/);
    assert.match(result.stdout, /Why: \d+% similar to memory #\d+: "JWT token lives/);
    assert.match(result.stdout, /\[possibly contradicted, heuristic\] #\d+ \(related: #\d+\)\s+JWT lives in localStorage/);
    assert.match(result.stdout, /Why: May be contradicted by memory #\d+: "JWT no longer lives in localStorage/);
    assert.match(result.stdout, /heuristic text-similarity guesses, not confirmed contradictions/);
    assert.match(result.stdout, /`supersede <old-id> <new-id>`/);
    assert.doesNotMatch(result.stdout, /OTHER_REPO_ONLY/, "findings stay in the selected repo");

    // Switching scope to the other repository reports only its finding; all-repo scope is refused.
    const scoped = run(s.dbPath, s.project, ["inspect"], "repo other/repo\nconsolidate\nquit\n");
    assert.match(scoped.stdout, /Consolidation report: other\/repo/);
    assert.match(scoped.stdout, /OTHER_REPO_ONLY/);
    assert.doesNotMatch(scoped.stdout, /JWT token lives|Old unused deploy/);

    const everywhere = run(s.dbPath, s.project, ["inspect"], "repo all\nconsolidate\nquit\n");
    assert.match(everywhere.stdout, /Consolidate needs one repo\. Run `repo <key>` first \(see `repos`\)\./);

    // Bound: the optional limit caps findings shown.
    const limited = run(s.dbPath, s.project, ["inspect"], "consolidate 2\nquit\n");
    assert.match(limited.stdout, /Found 2 findings \(up to 2\):/);
    assert.equal((limited.stdout.match(/^\[(?:stale|redundant|possibly contradicted)/gm) ?? []).length, 2);
  } finally {
    s.cleanup();
  }
});

test("inspect consolidate is read-only, clear on clean repos, and validates the limit", () => {
  const s = setup(consolidationSeed());
  try {
    const beforeMemories = snapshotRows(s.dbPath, "memories");
    const beforeEdges = snapshotRows(s.dbPath, "memory_edges");
    const result = run(s.dbPath, s.project, ["inspect"], "consolidate\nshow 2\nstale\nconsolidate\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(snapshotRows(s.dbPath, "memories"), beforeMemories, "reports leave memories and access counts unchanged");
    assert.deepEqual(snapshotRows(s.dbPath, "memory_edges"), beforeEdges);

    const bad = run(s.dbPath, s.project, ["inspect"], "consolidate abc\nconsolidate 0\nquit\n");
    assert.match(bad.stdout, /Expected a positive whole number, got "abc"\./);
    assert.match(bad.stdout, /Expected a positive whole number, got "0"\./);

    const clean = setup([{ note: "Pinned convention people rely on", pinned: true, updatedAt: NOW - 120 * 86400 }]);
    try {
      const cleanResult = run(clean.dbPath, clean.project, ["inspect"], "consolidate\nquit\n");
      assert.match(cleanResult.stdout, /Analyzed 1 live memory\. Read-only; nothing was changed\./);
      assert.match(cleanResult.stdout, /No stale, redundant or possibly contradicted findings\./);
    } finally {
      clean.cleanup();
    }
  } finally {
    s.cleanup();
  }
});

test("inspect supersede confirms, tombstones with history, and keeps the memory out of live recall", () => {
  const s = setup([
    { note: "Deploys go out every Friday morning" },
    { note: "Use yarn workspaces for the monorepo" },
    { note: "Use pnpm workspaces for the monorepo" },
  ]);
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "supersede 2 3\ny\nrepos\nlist\nsearch yarn\nsearch yarn workspaces\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Supersede memory 2 with memory 3 in proj~[0-9a-f]{12}\?/);
    assert.match(result.stdout, /Old \(becomes historical\): #2 \[convention\] \(live, updated 1970-01-01\)\n  Use yarn workspaces for the monorepo/);
    assert.match(result.stdout, /Replacement \(stays live\): #3 \[convention\] \(live, updated 1970-01-01\)\n  Use pnpm workspaces for the monorepo/);
    assert.match(result.stdout, /Effect: the old memory stops appearing in recall, search and context output/);
    assert.match(result.stdout, /Type y to supersede, anything else to cancel:/);
    assert.match(result.stdout, /Superseded memory 2 with memory 3\. Recall, search and context no longer return the old memory; its row and history are preserved\./);
    assert.match(result.stdout, /proj~[0-9a-f]{12} \(current\)\s+2\s+1\s+0/, "repos counts the superseded memory");
    assert.doesNotMatch(result.stdout, /^\s*2\s+convention/m, "list omits the superseded memory");
    assert.match(result.stdout, /No memory matched in any tier/, "live recall no longer returns the superseded memory");
    const searchPart = result.stdout.slice(result.stdout.indexOf('Query: "yarn workspaces"'));
    assert.match(searchPart, /Use pnpm workspaces for the monorepo/, "the replacement still matches");
    assert.doesNotMatch(searchPart, /Use yarn workspaces for the monorepo/, "only the replacement is returned");

    const oldRow = memoryRow(s.dbPath, 2);
    assert.ok(oldRow.valid_to, "the row is preserved and tombstoned");
    const metadata = JSON.parse(String(oldRow.metadata_json)) as { changelog: Array<{ action: string; superseded_by?: number }> };
    assert.equal(metadata.changelog.at(-1)?.action, "superseded");
    assert.equal(metadata.changelog.at(-1)?.superseded_by, 3);
    const db = new Database(s.dbPath, { readonly: true });
    try {
      const edge = db.prepare("SELECT src_id, dst_id, type FROM memory_edges WHERE type = 'supersedes'").all();
      assert.deepEqual(edge, [{ src_id: "id2", dst_id: "id1", type: "supersedes" }], "replacement -> old edge is recorded");
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 3, "nothing is deleted");
    } finally {
      db.close();
    }
    assert.equal((memoryRow(s.dbPath, 3) as { valid_to: unknown }).valid_to, null, "the replacement stays live");

    // Repeating the action does not write again or duplicate the changelog entry.
    const before = snapshotRows(s.dbPath, "memories");
    const repeat = run(s.dbPath, s.project, ["inspect"], "supersede 2 3\ny\nquit\n");
    assert.match(repeat.stdout, /Memory 2 is already superseded; nothing was changed\./);
    assert.deepEqual(snapshotRows(s.dbPath, "memories"), before);
    assert.equal(JSON.parse(String(memoryRow(s.dbPath, 2).metadata_json)).changelog.length, metadata.changelog.length);
  } finally {
    s.cleanup();
  }
});

test("inspect supersede cancels safely on anything but y/yes and accepts yes", () => {
  for (const [answer, expectSuccess] of [["n", false], ["", false], ["YEP", false], ["yes", true]] as const) {
    const s = setup([{ note: "Old note" }, { note: "New note" }]);
    try {
      const input = answer === "" ? "supersede 1 2\n\nquit\n" : `supersede 1 2\n${answer}\nquit\n`;
      const result = run(s.dbPath, s.project, ["inspect"], input);
      assert.equal(result.status, 0, result.stderr);
      if (expectSuccess) {
        assert.match(result.stdout, /Superseded memory 1 with memory 2\./);
        assert.ok(memoryRow(s.dbPath, 1).valid_to, "yes confirms");
      } else {
        assert.match(result.stdout, /Cancelled\. Nothing was superseded\./);
        assert.equal(memoryRow(s.dbPath, 1).valid_to, null, `answer ${JSON.stringify(answer)} cancels`);
      }
    } finally {
      s.cleanup();
    }
  }
  const eof = setup([{ note: "Old note" }, { note: "New note" }]);
  try {
    const before = snapshotRows(eof.dbPath, "memories");
    const result = run(eof.dbPath, eof.project, ["inspect"], "supersede 1 2\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Input ended before confirmation\. Nothing was superseded\./);
    assert.deepEqual(snapshotRows(eof.dbPath, "memories"), before, "EOF cancels without writing");
  } finally {
    eof.cleanup();
  }
});

test("inspect supersede refuses bad usage, missing ids, self, cross-repo and invalid lifecycle states", () => {
  const s = setup([
    { note: "Live old candidate" },
    { note: "Live replacement candidate" },
    { note: "Already retired old candidate", supersede: true },
    { note: "Already retired replacement", supersede: true },
    { note: "Other repo candidate", repo: "other/repo" },
    { note: "Cycle candidate", metadataJson: JSON.stringify({ changelog: [{ at: 1, action: "superseded", superseded_by: 1 }] }) },
  ]);
  try {
    const before = snapshotRows(s.dbPath, "memories");
    const cases: Array<[string, RegExp]> = [
      ["supersede", /Usage: supersede <old-id> <new-id>/],
      ["supersede 1", /Usage: supersede <old-id> <new-id>/],
      ["supersede 1 2 3", /Usage: supersede <old-id> <new-id>/],
      ["supersede 1 999", /Memory 999 not found\. Nothing was changed\./],
      ["supersede 999 1", /Memory 999 not found\. Nothing was changed\./],
      ["supersede 1 1", /Memory 1 cannot supersede itself\. Nothing was changed\./],
      ["supersede 3 1", /Memory 3 is already superseded; nothing was changed\./],
      ["supersede 1 4", /Memory 4 is already superseded and cannot replace memory 1\. Nothing was changed\./],
      ["supersede 1 5", /Memory 5 belongs to other\/repo, not proj~[0-9a-f]{12}\. Run `repo other\/repo` or `repo all` first\. Nothing was changed\./],
      ["supersede 1 6", /Superseding memory 1 with memory 6 would create a supersession cycle\. Nothing was changed\./],
    ];
    for (const [line, expected] of cases) {
      const result = run(s.dbPath, s.project, ["inspect"], `${line}\nquit\n`);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, expected, line);
      assert.doesNotMatch(result.stdout, /Type y to supersede/, `${line} must not prompt`);
      assert.deepEqual(snapshotRows(s.dbPath, "memories"), before, `${line} must change nothing`);
    }
    for (const line of ["supersede 1 3", "supersede 5 1"]) {
      const all = run(s.dbPath, s.project, ["inspect"], `repo all\n${line}\nquit\n`);
      assert.match(all.stdout, /Supersede needs one repo\. Run `repo <key>` first \(see `repos`\)\./, line);
      assert.deepEqual(snapshotRows(s.dbPath, "memories"), before);
    }
  } finally {
    s.cleanup();
  }
});

test("inspect supersede refuses when either memory changes between preview and confirmation", async () => {
  for (const change of ["old", "replacement"] as const) {
    const s = setup([{ note: "Old memory note" }, { note: "New memory note" }]);
    try {
      const child = spawn(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
        cwd: s.project,
        env: { ...process.env, FOSSEL_DB_PATH: s.dbPath },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const previewed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`preview timed out: ${stdout}\n${stderr}`)), 30_000);
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.includes("Type y to supersede")) { clearTimeout(timer); resolve(); }
        });
      });
      child.stdin.write("supersede 1 2\n");
      await previewed;
      const db = new Database(s.dbPath);
      try {
        const rowId = change === "old" ? 1 : 2;
        db.prepare("UPDATE memories SET note = note || ' EDITED', updated_at = updated_at + 5 WHERE rowid = ?").run(rowId);
      } finally {
        db.close();
      }
      const closed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error("inspect did not exit after confirmation")); }, 30_000);
        child.on("close", () => { clearTimeout(timer); resolve(); });
      });
      child.stdin.write("y\nquit\n");
      await closed;
      assert.equal(stderr, "");
      assert.match(stdout, /changed after the preview\. Nothing was superseded\. Run `supersede 1 2` again to review and reconfirm\./, change);
      const oldRow = memoryRow(s.dbPath, 1);
      assert.equal(oldRow.valid_to, null, `${change} change leaves the old memory live`);
      assert.equal(String(memoryRow(s.dbPath, 2).note).includes("EDITED"), change === "replacement");
    } finally {
      s.cleanup();
    }
  }
});

test("inspect consolidate and supersede sanitize terminal-unsafe text", () => {
  const escape = "\u001b[31m";
  const bell = "\u0007";
  const s = setup([
    { note: `Old ${escape}red${bell} note`, updatedAt: NOW - 120 * 86400 },
    { note: `New ${escape}green${bell} note`, updatedAt: NOW - 10 },
  ]);
  try {
    const consolidate = run(s.dbPath, s.project, ["inspect"], "consolidate\nquit\n");
    const preview = run(s.dbPath, s.project, ["inspect"], "supersede 1 2\nn\nquit\n");
    for (const [name, result] of [["consolidate", consolidate], ["supersede preview", preview]] as const) {
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/, `${name} output is terminal-safe`);
      assert.match(result.stdout, /Old \?\[31mred\? note/, `${name} renders control characters as ?`);
    }
  } finally {
    s.cleanup();
  }
});

test("inspect supersede preview shows complete old and replacement notes, terminal-safe", () => {
  const longOld = `OLD_START ${"a".repeat(180)}\nsecond old line ${"b".repeat(180)}\nOLD_END_MARKER ${"\u001b[31m"}red${"\u0007"}`;
  const longNew = `NEW_START ${"c".repeat(260)}\nsecond new line\nNEW_END_MARKER ${"\u001b[32m"}green${"\u0007"}`;
  const s = setup([
    { note: longOld, updatedAt: NOW - 40 },
    { note: longNew, updatedAt: NOW - 30 },
  ]);
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "supersede 1 2\nn\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    const preview = result.stdout.slice(0, result.stdout.indexOf("Type y to supersede"));
    assert.ok(preview.includes(`  OLD_START ${"a".repeat(180)}`), "the complete first old line is shown");
    assert.ok(preview.includes(`  second old line ${"b".repeat(180)}`), "all old lines are shown, not a 100-character snippet");
    assert.ok(preview.includes("  OLD_END_MARKER ?[31mred?"), "the end of the old note is shown, terminal-safe");
    assert.ok(preview.includes(`  NEW_START ${"c".repeat(260)}`), "the complete replacement note is shown");
    assert.ok(preview.includes("  second new line"));
    assert.ok(preview.includes("  NEW_END_MARKER ?[32mgreen?"), "the end of the replacement note is shown, terminal-safe");
    assert.doesNotMatch(result.stdout, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/, "no raw control characters reach the terminal");
    assert.match(result.stdout, /Cancelled\. Nothing was superseded\./);
  } finally {
    s.cleanup();
  }
});

test("inspect supersede rechecks repository scope and missing replacement inside the write transaction", async () => {
  for (const change of ["old-repo", "replacement-repo", "replacement-deleted"] as const) {
    const s = setup([{ note: "Old memory note" }, { note: "New memory note" }]);
    try {
      const child = spawn(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
        cwd: s.project,
        env: { ...process.env, FOSSEL_DB_PATH: s.dbPath },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const previewed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`preview timed out: ${stdout}\n${stderr}`)), 30_000);
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.includes("Type y to supersede")) { clearTimeout(timer); resolve(); }
        });
      });
      child.stdin.write("supersede 1 2\n");
      await previewed;
      const db = new Database(s.dbPath);
      try {
        if (change === "old-repo") db.prepare("UPDATE memories SET repo = 'other/repo' WHERE rowid = 1").run();
        if (change === "replacement-repo") db.prepare("UPDATE memories SET repo = 'other/repo' WHERE rowid = 2").run();
        if (change === "replacement-deleted") db.prepare("DELETE FROM memories WHERE rowid = 2").run();
      } finally {
        db.close();
      }
      const closed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error("inspect did not exit after confirmation")); }, 30_000);
        child.on("close", () => { clearTimeout(timer); resolve(); });
      });
      child.stdin.write("y\nquit\n");
      await closed;
      assert.equal(stderr, "");
      if (change === "replacement-deleted") {
        assert.match(stdout, /Memory 2 not found\. Nothing was superseded\./);
      } else {
        assert.match(stdout, /Memory 1 or its replacement is outside the previewed repository\. Nothing was superseded; review both records again\./);
      }
      assert.match(stdout, /Memory 1.*outside the previewed repository|Memory 2 not found/);
      assert.equal(memoryRow(s.dbPath, 1).valid_to, null, `${change}: the old memory stays live`);
    } finally {
      s.cleanup();
    }
  }
});

// --- inspector history and retire ------------------------------------------

test("inspect history shows live lifecycle, complete terminal-safe note and recorded changelog without writing", () => {
  const longNote = `HISTORY_START ${"h".repeat(150)}\nsecond history line\nHISTORY_END ${"x".repeat(120)} ${"\u001b[31m"}red${"\u0007"}`;
  const s = setup([{
    note: longNote,
    updatedAt: NOW - 30,
    metadataJson: JSON.stringify({
      changelog: [
        { at: NOW - 50, action: "created" },
        { at: NOW - 40, action: "merged", similarity: 0.9123, previous_note: "PREVIOUS_NOTE marker" },
      ],
    }),
  }]);
  try {
    const db = new Database(s.dbPath);
    db.prepare("UPDATE memories SET access_count = 3, last_accessed_at = ? WHERE rowid = 1").run(NOW - 20);
    db.close();
    const before = snapshotRows(s.dbPath, "memories");
    const result = run(s.dbPath, s.project, ["inspect"], "history 1\nhistory 1\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Memory 1 {2}\(legacy id: id0\)/);
    assert.match(result.stdout, /Repo:     proj~[0-9a-f]{12}/);
    assert.match(result.stdout, /Type:     convention/);
    assert.match(result.stdout, /Status:   live \(active recall\)/);
    assert.doesNotMatch(result.stdout, /Status:   superseded/);
    assert.match(result.stdout, /Pinned:   no/);
    assert.match(result.stdout, /Created:  \d{4}-\d{2}-\d{2}/);
    assert.match(result.stdout, /Updated:  \d{4}-\d{2}-\d{2}/);
    assert.ok(result.stdout.includes(`  HISTORY_START ${"h".repeat(150)}`), "the complete first note line is shown");
    assert.ok(result.stdout.includes("  second history line"), "all note lines are shown");
    assert.ok(result.stdout.includes(`  HISTORY_END ${"x".repeat(120)} ?[31mred?`), "the end of the note is shown, terminal-safe");
    assert.doesNotMatch(result.stdout, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/, "no raw control characters reach the terminal");
    assert.match(result.stdout, /  - \d{4}-\d{2}-\d{2} created\n/);
    assert.match(result.stdout, /  - \d{4}-\d{2}-\d{2} merged \(similarity 0\.912, previous note: "PREVIOUS_NOTE marker"\)/);
    assert.doesNotMatch(result.stdout, /Replacement:|Superseded:/);
    const after = snapshotRows(s.dbPath, "memories");
    assert.deepEqual(after, before, "history is read-only and leaves access counts unchanged");
    assert.equal((after[0] as { access_count: number }).access_count, 3);

    const bad = run(s.dbPath, s.project, ["inspect"], "history\nhistory 1 2\nhistory 999\nquit\n");
    assert.equal((bad.stdout.match(/Usage: history <id>/g) ?? []).length, 2);
    assert.match(bad.stdout, /Memory 999 not found\./);
  } finally {
    s.cleanup();
  }
});

test("inspect history shows superseded status, replacement references, missing replacements and export history", () => {
  const s = setup([
    { note: "Old fact OLDONLYTOKEN" },
    { note: "Second fact NEW_HISTORY_MARKER" },
    { note: "Third fact THIRD_HISTORY_MARKER" },
    { note: "Other repo memory OTHER_HISTORY_MARKER", repo: "other/repo" },
  ]);
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "supersede 1 2\ny\nhistory 1\nsearch OLDONLYTOKEN\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Superseded memory 1 with memory 2\./);
    assert.match(result.stdout, /Status:   superseded \(historical; excluded from live recall and search\)/);
    assert.match(result.stdout, /Superseded: \d{4}-\d{2}-\d{2}/);
    assert.match(result.stdout, /Replacement: #2 - live \(updated \d{4}-\d{2}-\d{2}\)/);
    assert.match(result.stdout, /  Old fact OLDONLYTOKEN/);
    assert.match(result.stdout, /  - \d{4}-\d{2}-\d{2} superseded by #2/);
    assert.match(result.stdout, /No memory matched in any tier/, "superseded memory is excluded from live recall");

    const db = new Database(s.dbPath);
    try {
      const exported = exportMemories(db).memories.find((memory) => memory.id === "id0");
      assert.ok(exported, "historical memory stays in exports");
      assert.ok(exported.valid_to, "export keeps the superseded lifecycle");
      assert.match(exported.note, /OLDONLYTOKEN/);
      assert.match(exported.metadata_json, /"action":"superseded"/);
    } finally {
      db.close();
    }

    // A replacement that was itself superseded is reported as historical.
    const chained = run(s.dbPath, s.project, ["inspect"], "supersede 2 3\ny\nhistory 1\nhistory 2\nquit\n");
    assert.match(chained.stdout, /Replacement: #2 - superseded \d{4}-\d{2}-\d{2} \(historical\)/);
    assert.match(chained.stdout, /Replacement: #3 - live \(updated \d{4}-\d{2}-\d{2}\)/);

    // A deleted replacement is distinguished from a live or superseded one.
    const deleteDb = new Database(s.dbPath);
    deleteDb.prepare("DELETE FROM memories WHERE rowid = 3").run();
    deleteDb.close();
    const missing = run(s.dbPath, s.project, ["inspect"], "history 2\nhistory 1\nquit\n");
    assert.match(missing.stdout, /Replacement: missing \(stable id id2 no longer exists; it may have been deleted\)/);
    assert.match(missing.stdout, /superseded with missing replacement \(stable id id2\)/);
    assert.match(missing.stdout, /Replacement: #2 - superseded \d{4}-\d{2}-\d{2} \(historical\) \(stable id id1\)/);

    // Repository isolation: another repo's memory is refused until the scope changes.
    const isolated = run(s.dbPath, s.project, ["inspect"], "history 4\nquit\n");
    assert.match(isolated.stdout, /Memory 4 belongs to other\/repo, not proj~[0-9a-f]{12}\. Run `repo other\/repo` or `repo all` first\./);
    assert.doesNotMatch(isolated.stdout, /OTHER_HISTORY_MARKER/);
    const all = run(s.dbPath, s.project, ["inspect"], "repo all\nhistory 4\nquit\n");
    assert.match(all.stdout, /Repo:     other\/repo/);
    assert.match(all.stdout, /OTHER_HISTORY_MARKER/);
  } finally {
    s.cleanup();
  }
});

test("inspect history renders terminal-unsafe changelogs safely and handles malformed metadata", () => {
  const escape = "\u001b[31m";
  const bell = "\u0007";
  const s = setup([
    {
      note: `History note ${escape}red${bell}\nsecond`,
      metadataJson: JSON.stringify({
        changelog: [
          { at: NOW - 10, action: "merged", previous_note: `prev ${escape}bad${bell}` },
          { at: NOW - 5, action: "custom", reason: `why ${escape}x${bell}` },
          { at: NOW - 4, action: "superseded", superseded_by: "unreadable" },
        ],
      }),
    },
    { note: "Malformed metadata note", metadataJson: "not json" },
    { note: "Bad changelog shape", metadataJson: JSON.stringify({ changelog: "not a list" }) },
  ]);
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "history 1\nhistory 2\nhistory 3\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
    assert.ok(result.stdout.includes("  History note ?[31mred?"));
    assert.ok(result.stdout.includes("  second"));
    assert.ok(result.stdout.includes('previous note: "prev ?[31mbad?"'));
    assert.ok(result.stdout.includes("custom (reason: why ?[31mx?)"));
    assert.match(result.stdout, /\(recorded metadata is not valid JSON; changelog unavailable\)/);
    assert.match(result.stdout, /\(recorded changelog is not a list; unavailable\)/);
  } finally {
    s.cleanup();
  }
});

test("inspect retire confirms, preserves history and exports, excludes recall, and refuses repeats", () => {
  const s = setup([{ note: "Retire only note RETIRE_ONLY_TOKEN" }, { note: "Keep note" }]);
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "retire 1\ny\nrepos\nlist\nhistory 1\nsearch RETIRE_ONLY_TOKEN\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Retire memory 1 in proj~[0-9a-f]{12}\?/);
    assert.match(result.stdout, /Memory \(becomes historical\): #1 \[convention\] \(live, updated \d{4}-\d{2}-\d{2}\)\n  Retire only note RETIRE_ONLY_TOKEN/);
    assert.match(result.stdout, /Effect: the memory stops appearing in recall, search and context output; its row, changelog and history are preserved as historical\. Nothing is deleted\./);
    assert.match(result.stdout, /Type y to retire, anything else to cancel:/);
    assert.doesNotMatch(result.stdout, /This memory is pinned/);
    assert.match(result.stdout, /Retired memory 1\. Active recall, search and context no longer return it; its row and history are preserved as historical\./);
    assert.match(result.stdout, /proj~[0-9a-f]{12} \(current\)\s+1\s+1\s+0/);
    assert.match(result.stdout, /Status:   superseded \(historical; excluded from live recall and search\)/);
    assert.match(result.stdout, /Replacement: none \(retired without a replacement\)/);
    assert.match(result.stdout, /  - \d{4}-\d{2}-\d{2} superseded without a replacement/);
    assert.match(result.stdout, /No memory matched in any tier/);

    const oldRow = memoryRow(s.dbPath, 1);
    assert.ok(oldRow.valid_to, "the retired row is preserved and tombstoned");
    const entries = JSON.parse(String(oldRow.metadata_json)).changelog as Array<Record<string, unknown>>;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].action, "superseded");
    assert.equal("superseded_by" in entries[0], false, "retirement names no replacement");
    const db = new Database(s.dbPath);
    try {
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE type = 'supersedes'").get() as { n: number }).n, 0);
      const exported = exportMemories(db).memories.find((memory) => memory.id === "id0");
      assert.ok(exported, "historical memory stays in exports");
      assert.ok(exported.valid_to);
      assert.match(exported.note, /RETIRE_ONLY_TOKEN/);
      assert.match(exported.metadata_json, /"action":"superseded"/);
    } finally {
      db.close();
    }

    const before = snapshotRows(s.dbPath, "memories");
    const repeat = run(s.dbPath, s.project, ["inspect"], "retire 1\ny\nquit\n");
    assert.match(repeat.stdout, /Memory 1 is already superseded \(retired\); nothing was changed\./);
    assert.doesNotMatch(repeat.stdout, /Type y to retire/);
    assert.deepEqual(snapshotRows(s.dbPath, "memories"), before, "repeat writes nothing");
  } finally {
    s.cleanup();
  }
});

test("inspect retire cancels safely, accepts yes, and validates ids and scope", () => {
  for (const [answer, success] of [["n", false], ["", false], ["YEP", false], ["yes", true]] as const) {
    const s = setup([{ note: "Old retire note" }]);
    try {
      const input = answer === "" ? "retire 1\n\nquit\n" : `retire 1\n${answer}\nquit\n`;
      const result = run(s.dbPath, s.project, ["inspect"], input);
      assert.equal(result.status, 0, result.stderr);
      if (success) {
        assert.match(result.stdout, /Retired memory 1\./);
        assert.ok(memoryRow(s.dbPath, 1).valid_to);
      } else {
        assert.match(result.stdout, /Cancelled\. Nothing was retired\./);
        assert.equal(memoryRow(s.dbPath, 1).valid_to, null, `answer ${JSON.stringify(answer)} cancels`);
        assert.equal(memoryRow(s.dbPath, 1).metadata_json, "{}");
      }
    } finally {
      s.cleanup();
    }
  }
  const eof = setup([{ note: "Old retire note" }]);
  try {
    const before = snapshotRows(eof.dbPath, "memories");
    const result = run(eof.dbPath, eof.project, ["inspect"], "retire 1\n");
    assert.match(result.stdout, /Input ended before confirmation\. Nothing was retired\./);
    assert.deepEqual(snapshotRows(eof.dbPath, "memories"), before);
  } finally {
    eof.cleanup();
  }
  const s2 = setup([{ note: "Proj note" }, { note: "Other repo note", repo: "other/repo" }]);
  try {
    const before = snapshotRows(s2.dbPath, "memories");
    const usage = run(s2.dbPath, s2.project, ["inspect"], "retire\nretire 1 2\nretire 999\nretire 2\nrepo all\nretire 1\nquit\n");
    assert.equal((usage.stdout.match(/Usage: retire <id>/g) ?? []).length, 2);
    assert.match(usage.stdout, /Memory 999 not found\. Nothing was changed\./);
    assert.match(usage.stdout, /Memory 2 belongs to other\/repo, not proj~[0-9a-f]{12}\. Run `repo other\/repo` or `repo all` first\. Nothing was changed\./);
    assert.match(usage.stdout, /Retire needs one repo\. Run `repo <key>` first \(see `repos`\)\./);
    assert.deepEqual(snapshotRows(s2.dbPath, "memories"), before, "refusals write nothing");
  } finally {
    s2.cleanup();
  }
});

test("inspect retire protects pinned memories with an explicit acknowledgement", () => {
  const s = setup([{ note: "Pinned memory PINNED_ONLY", pinned: true }, { note: "Unpinned memory" }]);
  try {
    const preview = run(s.dbPath, s.project, ["inspect"], "retire 1\nquit\n");
    assert.match(preview.stdout, /This memory is pinned\. Pinned memories are protected: retiring one removes it from active recall\./);
    assert.match(preview.stdout, /Type `retire pinned 1` exactly to retire this pinned memory, anything else to cancel:/);
    assert.doesNotMatch(preview.stdout, /Type y to retire/);
    assert.match(preview.stdout, /Cancelled\. Nothing was retired\./);
    assert.equal(memoryRow(s.dbPath, 1).valid_to, null);

    for (const wrong of ["y", "yes", "retire pinned 2", "RETIRE PINNED 1"]) {
      const refused = run(s.dbPath, s.project, ["inspect"], `retire 1\n${wrong}\nquit\n`);
      assert.match(refused.stdout, /Cancelled\. Nothing was retired\./, wrong);
      assert.equal(memoryRow(s.dbPath, 1).valid_to, null, `${wrong} must not retire a pinned memory`);
      assert.equal(memoryRow(s.dbPath, 1).metadata_json, "{}");
    }

    const confirmed = run(s.dbPath, s.project, ["inspect"], "retire 1\nretire pinned 1\nquit\n");
    assert.match(confirmed.stdout, /Retired memory 1\./);
    assert.ok(memoryRow(s.dbPath, 1).valid_to);

    const plain = run(s.dbPath, s.project, ["inspect"], "retire 2\nyes\nquit\n");
    assert.match(plain.stdout, /Retired memory 2\./);
    assert.doesNotMatch(plain.stdout, /This memory is pinned/);
    assert.ok(memoryRow(s.dbPath, 2).valid_to);
  } finally {
    s.cleanup();
  }
});

test("inspect retire refuses when the memory changes between preview and confirmation", async () => {
  for (const change of ["note", "pinned", "repo"] as const) {
    const s = setup([{ note: "Retire preview note" }]);
    try {
      const child = spawn(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
        cwd: s.project,
        env: { ...process.env, FOSSEL_DB_PATH: s.dbPath },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const previewed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error(`preview timed out: ${stdout}\n${stderr}`)); }, 30_000);
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
          if (stdout.includes("Type y to retire")) { clearTimeout(timer); resolve(); }
        });
      });
      child.stdin.write("retire 1\n");
      await previewed;
      const db = new Database(s.dbPath);
      try {
        if (change === "note") db.prepare("UPDATE memories SET note = note || ' EDITED', updated_at = updated_at + 5 WHERE rowid = 1").run();
        if (change === "pinned") db.prepare("UPDATE memories SET pinned = 1 WHERE rowid = 1").run();
        if (change === "repo") db.prepare("UPDATE memories SET repo = 'other/repo' WHERE rowid = 1").run();
      } finally {
        db.close();
      }
      const closed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error("inspect did not exit after confirmation")); }, 30_000);
        child.on("close", () => { clearTimeout(timer); resolve(); });
      });
      child.stdin.write("y\nquit\n");
      await closed;
      assert.equal(stderr, "");
      if (change === "repo") {
        assert.match(stdout, /Memory 1 is no longer in the previewed repository\. Nothing was retired\./);
      } else {
        assert.match(stdout, /Memory 1 changed after the preview\. Nothing was retired\. Run `retire 1` again to review and reconfirm\./);
      }
      assert.equal(memoryRow(s.dbPath, 1).valid_to, null, `${change} change leaves the memory live`);
      if (change === "note") assert.match(String(memoryRow(s.dbPath, 1).note), /EDITED/);
      if (change === "pinned") assert.equal(memoryRow(s.dbPath, 1).pinned, 1);
    } finally {
      s.cleanup();
    }
  }
});

test("inspect history labels unverifiable legacy replacement IDs and distinguishes unrecorded or malformed metadata", () => {
  const s = setup([
    {
      note: "Legacy old note LEGACY_OLD",
      supersede: true,
      metadataJson: JSON.stringify({ changelog: [{ at: NOW - 20, action: "superseded", superseded_by: 2 }] }),
    },
    { note: "Unrelated reused row REUSED_ROW_MARKER" },
    { note: "Unrecorded old note", supersede: true },
    {
      note: "Malformed numeric old note",
      supersede: true,
      metadataJson: JSON.stringify({ changelog: [{ at: NOW - 10, action: "superseded", superseded_by: "not-a-number" }] }),
    },
    {
      note: "Malformed stable old note",
      supersede: true,
      metadataJson: JSON.stringify({ changelog: [{ at: NOW - 10, action: "superseded", superseded_by: 2, superseded_by_id: 42 }] }),
    },
    { note: "Bad metadata old note", supersede: true, metadataJson: "not json" },
  ]);
  try {
    const legacy = run(s.dbPath, s.project, ["inspect"], "history 1\nquit\n");
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.match(legacy.stdout, /Replacement: legacy reference #2 \(unverifiable: no stable replacement reference is recorded; the row id may have been reused\)/);
    assert.match(legacy.stdout, /superseded with legacy reference #2 \(unverifiable\)/);
    assert.doesNotMatch(legacy.stdout, /REUSED_ROW_MARKER/, "an unverifiable numeric ID is not treated as the replacement");
    assert.doesNotMatch(legacy.stdout, /Replacement: #2 - live/, "row-ID reuse is never presented as verified");

    const result = run(s.dbPath, s.project, ["inspect"], "history 3\nhistory 4\nhistory 5\nhistory 6\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Replacement: unrecorded \(no supersession entry in recorded history\)/);
    assert.match(result.stdout, /Replacement: unverifiable \(malformed numeric replacement reference\)/);
    assert.match(result.stdout, /Replacement: unverifiable \(malformed stable replacement reference\)/);
    assert.match(result.stdout, /Replacement: unrecorded \(recorded history is unavailable; no replacement can be verified\)/);
    assert.match(result.stdout, /\(recorded metadata is not valid JSON; changelog unavailable\)/);
    assert.doesNotMatch(result.stdout, /Replacement: none/);
  } finally {
    s.cleanup();
  }
});

test("inspect history records stable replacement references and reuses existing edge provenance for legacy entries", () => {
  const s = setup([{ note: "Edge old note" }, { note: "Edge new note" }]);
  try {
    const superseded = run(s.dbPath, s.project, ["inspect"], "supersede 1 2\ny\nhistory 1\nquit\n");
    assert.equal(superseded.status, 0, superseded.stderr);
    const metadata = JSON.parse(String(memoryRow(s.dbPath, 1).metadata_json)) as {
      changelog: Array<{ superseded_by?: number; superseded_by_id?: string }>;
    };
    assert.equal(metadata.changelog.at(-1)?.superseded_by, 2);
    assert.equal(metadata.changelog.at(-1)?.superseded_by_id, "id1", "new supersessions keep the stable replacement id");
    assert.match(superseded.stdout, /Replacement: #2 - live \(updated \d{4}-\d{2}-\d{2}\) \(stable id id1\)/);
    assert.match(superseded.stdout, /superseded by #2 \(stable id id1\)/);

    // Simulate an older numeric-only changelog entry; the recorded edge still provides stable provenance.
    const db = new Database(s.dbPath);
    try {
      const row = db.prepare("SELECT metadata_json FROM memories WHERE rowid = 1").get() as { metadata_json: string };
      const parsed = JSON.parse(row.metadata_json) as { changelog: Array<Record<string, unknown>> };
      delete parsed.changelog.at(-1)!.superseded_by_id;
      db.prepare("UPDATE memories SET metadata_json = ? WHERE rowid = 1").run(JSON.stringify(parsed));
    } finally {
      db.close();
    }
    const viaEdge = run(s.dbPath, s.project, ["inspect"], "history 1\nquit\n");
    assert.match(viaEdge.stdout, /Replacement: #2 - live \(updated \d{4}-\d{2}-\d{2}\) \(stable id id1, from recorded edge provenance\)/);
    assert.match(viaEdge.stdout, /superseded by #2 \(stable id id1\)/);
  } finally {
    s.cleanup();
  }
});
