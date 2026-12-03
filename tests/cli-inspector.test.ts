import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runMigrations } from "../src/db/migrate.js";
import { normalizeText } from "../src/lib/dedupe.js";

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
    assert.match(badFlag.stderr, /explain takes no options/);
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
