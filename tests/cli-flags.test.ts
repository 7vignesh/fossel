import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkCommandArgs } from "../src/cli.js";
import { runMigrations } from "../src/db/migrate.js";
import { normalizeText } from "../src/lib/dedupe.js";
import { canonicalRepoName } from "../src/lib/repo.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

// --- the argument check on its own -----------------------------------------

test("known options are accepted", () => {
  assert.deepEqual(checkCommandArgs("init", []), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("init", ["--no-dedupe"]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("init", ["--hooks"]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("init", ["--capture-proposals"]), { ok: true, help: false });
  assert.deepEqual(
    checkCommandArgs("init", ["--hooks", "--global", "--claude", "--cursor", "--kiro"]),
    { ok: true, help: false },
  );
  assert.deepEqual(checkCommandArgs("doctor", ["--fix"]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("stats", []), { ok: true, help: false });
});

test("--help and -h are accepted on every command", () => {
  for (const command of ["init", "doctor", "stats"]) {
    for (const flag of ["--help", "-h"]) {
      assert.deepEqual(checkCommandArgs(command, [flag]), { ok: true, help: true }, `${command} ${flag}`);
    }
  }
});

test("a misspelled option is rejected and the likely fix is suggested", () => {
  const typo = checkCommandArgs("init", ["--no-dedup"]);
  assert.equal(typo.ok, false);
  if (!typo.ok) {
    assert.match(typo.message, /Unknown option for init: --no-dedup/);
    assert.match(typo.message, /did you mean --no-dedupe\?/);
  }
  const fix = checkCommandArgs("doctor", ["--fxi"]);
  assert.equal(fix.ok, false);
  if (!fix.ok) assert.match(fix.message, /did you mean --fix\?/);
});

test("an option from another command is rejected, with no suggestion when nothing is close", () => {
  const result = checkCommandArgs("doctor", ["--no-dedupe"]);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.message, /Unknown option for doctor: --no-dedupe/);
    assert.doesNotMatch(result.message, /did you mean/);
    assert.match(result.message, /doctor accepts --fix/);
  }
});

test("stats takes no options at all", () => {
  const result = checkCommandArgs("stats", ["--fix"]);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.message, /stats takes no options/);
});

test("a stray positional argument is rejected too", () => {
  const result = checkCommandArgs("init", ["now"]);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.message, /Unexpected argument for init: now/);
});

test("one bad option among good ones rejects the whole command", () => {
  assert.equal(checkCommandArgs("init", ["--no-dedupe", "--oops"]).ok, false);
});

test("handoff option values are free text, while actions and options are still checked", () => {
  const save = ["save", "--goal", "fix --fix and -h", "--state", "now", "--next", "ship", "--replace"];
  assert.deepEqual(checkCommandArgs("handoff", save), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("handoff", ["show"]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("handoff", ["--help"]), { ok: true, help: true });
  const rejected: Array<[string[], RegExp]> = [
    [[], /needs an action/],
    [["save", "--goal", "g"], /needs --state, --next/],
    [["clear", "--replace"], /apply only to handoff save/],
    [["show", "now"], /Unexpected argument for handoff show/],
  ];
  for (const [args, message] of rejected) {
    const result = checkCommandArgs("handoff", args);
    assert.equal(result.ok, false, args.join(" "));
    if (!result.ok) assert.match(result.message, message);
  }
});

// --- through the real CLI ---------------------------------------------------

function run(env: Record<string, string>, cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "fossel-flags-"));
  const project = join(dir, "proj");
  mkdirSync(project);
  const dbPath = join(dir, "memory.db");
  // Outside Git, the repo key `init` resolves is `proj~<hash of the physical directory>`.
  const key = canonicalRepoName(project).canonical;
  const db = new Database(dbPath);
  runMigrations(db);
  const insert = db.prepare(
    "INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized) VALUES (?, ?, 'convention', ?, '[]', 1, ?, 0, '{}', ?)",
  );
  insert.run("a", key, "Run the linter before commit", 2, normalizeText("Run the linter before commit"));
  insert.run("b", key, "Run the linter before commit.", 1, normalizeText("Run the linter before commit."));
  db.close();
  const count = (): number => {
    const reopened = new Database(dbPath);
    try {
      return (reopened.prepare("SELECT COUNT(*) AS c FROM memories WHERE repo = ?").get(key) as { c: number }).c;
    } finally {
      reopened.close();
    }
  };
  return { dir, project, dbPath, count, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("init --no-dedup (typo) exits 1 and deletes nothing", () => {
  const s = setup();
  try {
    assert.equal(s.count(), 2);
    const result = run({ FOSSEL_DB_PATH: s.dbPath }, s.project, "init", "--no-dedup");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown option for init: --no-dedup/);
    assert.match(result.stderr, /Usage: fossel/);
    assert.equal(result.stdout, "", "nothing should have run");
    assert.equal(s.count(), 2, "the duplicate must still be there");
  } finally {
    s.cleanup();
  }
});

test("init --no-dedupe still works and leaves duplicates alone", () => {
  const s = setup();
  try {
    const result = run({ FOSSEL_DB_PATH: s.dbPath }, s.project, "init", "--no-dedupe");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(s.count(), 2);
  } finally {
    s.cleanup();
  }
});

test("init with no flag still removes the exact duplicate", () => {
  const s = setup();
  try {
    const result = run({ FOSSEL_DB_PATH: s.dbPath }, s.project, "init");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(s.count(), 1);
  } finally {
    s.cleanup();
  }
});

test("doctor --fxi (typo) exits 1 before touching the database", () => {
  const s = setup();
  try {
    const result = run({ FOSSEL_DB_PATH: s.dbPath }, s.project, "doctor", "--fxi");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did you mean --fix\?/);
    assert.equal(result.stdout, "");
  } finally {
    s.cleanup();
  }
});

test("stats rejects an option, and a bad option never creates a database", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-flags-nodb-"));
  try {
    const dbPath = join(dir, "never", "memory.db");
    const result = run({ FOSSEL_DB_PATH: dbPath }, dir, "stats", "--verbose");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /stats takes no options/);
    assert.equal(spawnSync("node", ["-e", `process.exit(require('fs').existsSync(${JSON.stringify(join(dir, "never"))}) ? 1 : 0)`]).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("init --help prints usage and does not run init", () => {
  const s = setup();
  try {
    const result = run({ FOSSEL_DB_PATH: s.dbPath }, s.project, "init", "--help");
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Usage: fossel/);
    assert.equal(s.count(), 2, "init must not have run");
  } finally {
    s.cleanup();
  }
});

test("names that exist on Object.prototype are unknown commands", () => {
  for (const name of ["constructor", "toString", "__proto__"]) {
    const result = run({}, ROOT, name);
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, new RegExp(`Unknown command: ${name}`));
  }
});
