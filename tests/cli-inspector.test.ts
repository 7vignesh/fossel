import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runMigrations } from "../src/db/migrate.js";
import { normalizeText } from "../src/lib/dedupe.js";
import { MAX_TOPIC_EXPLAIN_SNAPSHOT_BYTES, previewTopicRecall } from "../src/lib/explain.js";
import { submitPendingProposal } from "../src/lib/proposals.js";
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
  const dbPath = join(dir, "memory.db");
  const db = new Database(dbPath);
  runMigrations(db);
  const insert = db.prepare(
    "INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized, valid_to) VALUES (?, ?, 'convention', ?, '[]', 1, ?, ?, '{}', ?, ?)",
  );
  seed.forEach((row, index) => {
    insert.run(
      `id${index}`,
      row.repo ?? "proj",
      row.note,
      100 + index,
      row.pinned ? 1 : 0,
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
    assert.match(result.stdout, /proj: 1/);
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
    assert.match(result.stdout, /Repo: proj/);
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
    assert.match(result.stdout, /^Fossel inspector - proj \(4 live\)/);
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
    assert.match(result.stdout, /proj \(current\)/);
  } finally {
    s.cleanup();
  }
});

test("inspect deletes only after an explicit y", () => {
  const s = setup();
  try {
    const result = run(s.dbPath, s.project, ["inspect"], "delete 2\ny\nlist\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Delete memory 2 from proj\?/);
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
    assert.match(refused.stdout, /Memory 5 belongs to other\/repo, not proj/);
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
      assert.match(result.stdout, /Topic-recall preview for Claude Code and Codex \(fresh session state\)/);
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
      assert.equal(submitPendingProposal(db, { note: "Production deployment release checklist PENDING_HIDDEN." }, { repo: "proj", sourceClient: "codex" }).status, "stored");
    } finally { db.close(); }
    const result = topicPreview(s, TOPIC_PRIVATE_PROMPT);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Result: eligible matches/);
    assert.match(result.stdout, /Repo: proj/);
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
    const row = insertMemory(db, "proj", note);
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
      `db.prepare("INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized) VALUES ('walonly', 'proj', 'convention', ?, '[]', 1, 200, 0, '{}', ?)").run(${JSON.stringify(note)}, ${JSON.stringify(normalizeText(note))});`,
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
