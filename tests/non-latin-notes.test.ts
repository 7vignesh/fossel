import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, test } from "node:test";
import { runInit } from "../src/cli.js";
import { closeDb, getDb, initDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { fetchRepoContext } from "../src/lib/context.js";
import { findDuplicate, normalizeText, similarity } from "../src/lib/dedupe.js";
import { applyMerges, fetchMergeCandidates, planMerges } from "../src/lib/merge.js";
import { registerRememberTool } from "../src/tools/remember.js";
import { insertMemory } from "./helpers.js";

const REPO = "acme/app";

// Two different Japanese sentences, and one that shares only the ASCII word JWT.
const JA_A = "本番環境ではデータベースを直接更新しない";
const JA_B = "コードレビューは必ず二人以上で行う";
const JA_JWT_1 = "本番環境ではJWTを使わない";
const JA_JWT_2 = "バックアップの暗号化にはJWTを使う設計にした";

// --- the normalizer --------------------------------------------------------

test("normalizeText keeps letters and digits of every script", () => {
  assert.equal(normalizeText("Café résumé"), "café résumé");
  assert.equal(normalizeText("Zürich, naïve!"), "zürich naïve");
  assert.equal(normalizeText("Токены хранятся в cookie"), "токены хранятся в cookie");
  assert.equal(normalizeText(JA_JWT_1), "本番環境ではjwtを使わない");
  assert.notEqual(normalizeText(JA_A), "", "a note with no ASCII letters must not normalize to empty");
});

test("normalizeText is unchanged for ASCII input", () => {
  // The documented guarantee behind migration 015 skipping ASCII rows.
  const old = (text: string): string =>
    text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  const samples = [
    "Use   `JWT` in localStorage!!",
    "a_b-c.d/e",
    "src/auth.ts: line 12 (see #412)",
    "tabs\tand\nnewlines",
    "",
    "   ",
    "!!!",
  ];
  for (const sample of samples) {
    assert.equal(normalizeText(sample), old(sample), JSON.stringify(sample));
  }
});

test("normalizeText treats precomposed and decomposed accents as equal", () => {
  assert.equal(normalizeText("caf\u00e9"), normalizeText("cafe\u0301"));
});

test("similarity does not call two different non-ASCII notes identical", () => {
  assert.ok(similarity(JA_A, JA_B) < 0.5, `got ${similarity(JA_A, JA_B)}`);
  assert.ok(similarity(JA_JWT_1, JA_JWT_2) < 0.5, `got ${similarity(JA_JWT_1, JA_JWT_2)}`);
  assert.equal(similarity(JA_A, JA_A), 1, "identical notes still match");
});

test("symbol-only notes are equal only when their text is equal", () => {
  assert.equal(similarity("!!!", "!!!"), 1);
  assert.equal(similarity("!!!", "???"), 0);
});

// --- each failure from #119 ------------------------------------------------

let dir: string;
let prevWorkspace: string | undefined;
let prevDbPath: string | undefined;
let prevCwd: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-nonlatin-"));
  prevCwd = process.cwd();
  prevWorkspace = process.env.FOSSEL_WORKSPACE;
  prevDbPath = process.env.FOSSEL_DB_PATH;
  process.env.FOSSEL_WORKSPACE = dir;
  process.env.FOSSEL_DB_PATH = join(dir, "memory.db");
  initDb(join(dir, "memory.db"));
});

afterEach(() => {
  process.chdir(prevCwd);
  closeDb();
  if (prevWorkspace === undefined) delete process.env.FOSSEL_WORKSPACE;
  else process.env.FOSSEL_WORKSPACE = prevWorkspace;
  if (prevDbPath === undefined) delete process.env.FOSSEL_DB_PATH;
  else process.env.FOSSEL_DB_PATH = prevDbPath;
  rmSync(dir, { recursive: true, force: true });
});

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

function remember(): Handler {
  let handler: Handler | undefined;
  registerRememberTool({
    registerTool: (_name: string, _config: unknown, h: Handler) => {
      handler = h;
    },
  } as unknown as McpServer);
  assert.ok(handler);
  return handler;
}

test("dedupe_repo does not merge two different notes with no ASCII letters", () => {
  const db = getDb();
  insertMemory(db, REPO, JA_A, { type: "convention", updatedAt: 200 });
  insertMemory(db, REPO, JA_B, { type: "convention", updatedAt: 100 });
  const rows = fetchMergeCandidates(db, REPO);
  assert.deepEqual(planMerges(rows, 0.85), []);
});

test("dedupe_repo still merges identical non-ASCII notes", () => {
  const db = getDb();
  const keep = insertMemory(db, REPO, JA_A, { type: "convention", updatedAt: 200 });
  const drop = insertMemory(db, REPO, JA_A, { type: "convention", updatedAt: 100 });
  const rows = fetchMergeCandidates(db, REPO);
  const plan = planMerges(rows, 0.85);
  assert.deepEqual(plan.map((p) => [p.keep, p.drop]), [[keep, drop]]);
  assert.equal(applyMerges(db, rows, plan), 1);
});

test("remember stores a second note that only shares an ASCII word with the first", async () => {
  const handler = remember();
  const first = await handler({ note: JA_JWT_1 });
  const second = await handler({ note: JA_JWT_2 });
  assert.ok(!first.isError && !second.isError);
  assert.match(first.content[0].text, /^Stored memory/);
  assert.match(second.content[0].text, /^Stored memory/, second.content[0].text);
  const count = getDb().prepare("SELECT COUNT(*) AS c FROM memories").get() as { c: number };
  assert.equal(count.c, 2);
});

test("remember still merges the same non-ASCII note saved twice", async () => {
  const handler = remember();
  await handler({ note: JA_JWT_1 });
  const again = await handler({ note: JA_JWT_1 });
  assert.match(again.content[0].text, /^Merged into memory/);
});

test("findDuplicate finds an identical non-ASCII note and ignores a different one", () => {
  const db = getDb();
  insertMemory(db, REPO, JA_A, { type: "convention" });
  assert.ok(findDuplicate(db, REPO, JA_A));
  assert.equal(findDuplicate(db, REPO, JA_B), null);
});

test("get_context returns every distinct note, including ones that share an ASCII word", () => {
  const db = getDb();
  insertMemory(db, REPO, JA_JWT_1, { updatedAt: 300 });
  insertMemory(db, REPO, JA_JWT_2, { updatedAt: 200 });
  insertMemory(db, REPO, "Use JWT for session cookies", { updatedAt: 100 });
  const rows = fetchRepoContext(db, REPO, 10);
  assert.equal(rows.length, 3);
});

test("fossel init does not delete a distinct non-ASCII note", () => {
  process.chdir(dir);
  const db = getDb();
  // Rows as an older version wrote them: the stored value is the ASCII residue.
  const insert = db.prepare(
    "INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized) VALUES (?, ?, 'convention', ?, '[]', 1, ?, 0, '{}', 'jwt')",
  );
  const repo = dir.split(/[\\/]/).at(-1) as string;
  insert.run("old-1", repo, JA_JWT_1, 2);
  insert.run("old-2", repo, JA_JWT_2, 1);
  // Opening the database again runs pending migrations; 015 is already applied
  // here, so repair the stored values the way an upgrade would.
  db.prepare("DELETE FROM migrations WHERE name = '015_renormalize_non_latin_notes'").run();
  runMigrations(db);

  const log = console.log;
  console.log = () => {};
  try {
    runInit({ autoDedupe: true });
  } finally {
    console.log = log;
  }
  // runInit closes the shared connection when it finishes, so reopen to look.
  const notes = (initDb(join(dir, "memory.db")).prepare("SELECT note FROM memories WHERE id LIKE 'old-%' ORDER BY id").all() as Array<{ note: string }>).map((r) => r.note);
  assert.deepEqual(notes, [JA_JWT_1, JA_JWT_2]);
});

test("fossel init records what it removed when it merges true duplicates", () => {
  process.chdir(dir);
  const db = getDb();
  const repo = dir.split(/[\\/]/).at(-1) as string;
  insertMemory(db, repo, "Run the linter before commit", { type: "convention", updatedAt: 200 });
  insertMemory(db, repo, "Run the linter before commit.", { type: "convention", updatedAt: 100 });

  const log = console.log;
  console.log = () => {};
  try {
    runInit({ autoDedupe: true });
  } finally {
    console.log = log;
  }
  const rows = initDb(join(dir, "memory.db")).prepare("SELECT note, metadata_json FROM memories WHERE note LIKE 'Run the linter%'").all() as Array<{
    note: string;
    metadata_json: string;
  }>;
  assert.equal(rows.length, 1);
  const changelog = (JSON.parse(rows[0].metadata_json) as { changelog?: Array<{ action: string; previous_note?: string }> }).changelog ?? [];
  const entry = changelog.find((e) => e.action === "deduped");
  assert.ok(entry, "the surviving memory should carry a 'deduped' history entry");
  assert.equal(entry?.previous_note, "Run the linter before commit.");
});

// --- migration 015 ---------------------------------------------------------

function oldNormalize(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

test("migration 015 recomputes stored values written under the old rule and leaves ASCII rows alone", () => {
  const db = new Database(":memory:");
  try {
    runMigrations(db);
    const insert = db.prepare(
      "INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized) VALUES (?, 'r', 'general', ?, '[]', 1, 1, 0, '{}', ?)",
    );
    insert.run("ja", JA_A, oldNormalize(JA_A));
    insert.run("mixed", JA_JWT_1, oldNormalize(JA_JWT_1));
    insert.run("accent", "Zürich offset", oldNormalize("Zürich offset"));
    insert.run("ascii", "Use pnpm, not npm.", oldNormalize("Use pnpm, not npm."));
    // A row an earlier migration or an import left blank.
    insert.run("blank", "Токены", "");

    db.prepare("DELETE FROM migrations WHERE name = '015_renormalize_non_latin_notes'").run();
    runMigrations(db);

    const value = (id: string): string =>
      (db.prepare("SELECT note_normalized AS v FROM memories WHERE id = ?").get(id) as { v: string }).v;
    assert.equal(value("ja"), normalizeText(JA_A));
    assert.equal(value("mixed"), normalizeText(JA_JWT_1));
    assert.equal(value("accent"), "zürich offset");
    assert.equal(value("ascii"), "use pnpm not npm");
    assert.equal(value("blank"), "токены");
    // Applying it again changes nothing.
    db.prepare("DELETE FROM migrations WHERE name = '015_renormalize_non_latin_notes'").run();
    runMigrations(db);
    assert.equal(value("ja"), normalizeText(JA_A));
  } finally {
    db.close();
  }
});
