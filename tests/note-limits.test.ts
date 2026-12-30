import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeDb, initDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { exportMemories, importMemories } from "../src/lib/portability.js";
import { submitPendingProposal } from "../src/lib/proposals.js";
import { rememberNote } from "../src/lib/remember.js";
import {
  MAX_NOTE_LENGTH,
  MCP_RESPONSE_TEXT_LIMIT,
  capResponseText,
  displayNote,
  fitRowsToBudget,
} from "../src/lib/note-limits.js";
import { resolveRepo } from "../src/lib/repo.js";
import { registerGetContextTool } from "../src/tools/get-context.js";
import { registerGetRepoContextTool } from "../src/tools/get-repo.js";
import { registerRememberTool } from "../src/tools/remember.js";
import { registerSearchMemoryTool } from "../src/tools/search.js";
import { registerStoreContextTool } from "../src/tools/store.js";
import { registerSummarizeRepoContextTool } from "../src/tools/summarize.js";
import { registerUpdateMemoryTool } from "../src/tools/update.js";
import { insertMemory } from "./helpers.js";

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

function capture(register: (server: McpServer) => void): Handler {
  let handler: Handler | undefined;
  const fake = {
    server: { getClientVersion: () => undefined },
    registerTool: (_name: string, _config: unknown, h: Handler) => {
      handler = h;
    },
  };
  register(fake as unknown as McpServer);
  assert.ok(handler);
  return handler;
}

interface Env {
  workspace: string;
  repo: string;
  db: Database.Database;
  call: (register: (server: McpServer) => void, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;
  count: () => number;
  access: (rowId: number) => number;
  cleanup: () => void;
}

function env(): Env {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fossel-330-")));
  const workspace = join(dir, "app");
  mkdirSync(workspace);
  for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/app.git"]]) {
    spawnSync("git", args, { cwd: workspace });
  }
  const saved = process.env.FOSSEL_WORKSPACE;
  process.env.FOSSEL_WORKSPACE = workspace;
  const db = initDb(join(dir, "memory.db"));
  const repo = resolveRepo(workspace, db, { persistAliases: false }).canonical;
  return {
    workspace,
    repo,
    db,
    call: async (register, args) => {
      const r = await capture(register)(args);
      return { isError: r.isError === true, text: r.content.map((c) => c.text).join("\n") };
    },
    count: () => (db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n,
    access: (rowId) => (db.prepare("SELECT access_count AS n FROM memories WHERE rowid = ?").get(rowId) as { n: number }).n,
    cleanup: () => {
      closeDb();
      if (saved === undefined) delete process.env.FOSSEL_WORKSPACE;
      else process.env.FOSSEL_WORKSPACE = saved;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Distinct, realistic-looking words so no write path merges them as duplicates.
const filler = (n: number) => {
  const words = ["deploy", "cache", "schema", "router", "worker", "ledger", "queue", "parser"];
  let out = "";
  for (let i = 0; out.length < n; i += 1) out += `${words[i % words.length]}${i} `;
  return out.slice(0, n);
};

// ---- write paths ------------------------------------------------------------

test("every write path accepts a note at the limit and rejects one over it, naming the limit", async () => {
  const e = env();
  try {
    const at = `Limit note ${filler(MAX_NOTE_LENGTH - 11)}`;
    const over = `${at}x`;
    assert.equal(at.length, MAX_NOTE_LENGTH);
    const limitText = new RegExp(`max ${MAX_NOTE_LENGTH} characters`);

    const remembered = await e.call(registerRememberTool, { note: at, infer: false });
    assert.equal(remembered.isError, false, remembered.text);
    const rememberRejected = await e.call(registerRememberTool, { note: `${over}r` });
    assert.equal(rememberRejected.isError, true);
    assert.match(rememberRejected.text, limitText);

    const stored = await e.call(registerStoreContextTool, { type: "general", note: `S${at.slice(1)}` });
    assert.equal(stored.isError, false, stored.text);
    const storeRejected = await e.call(registerStoreContextTool, { type: "general", note: `${over}s` });
    assert.equal(storeRejected.isError, true);
    assert.match(storeRejected.text, limitText);

    const target = insertMemory(e.db, e.repo, "Short note to update.");
    const updated = await e.call(registerUpdateMemoryTool, { id: target, content: `U${at.slice(1)}` });
    assert.equal(updated.isError, false, updated.text);
    const updateRejected = await e.call(registerUpdateMemoryTool, { id: target, content: `${over}u` });
    assert.equal(updateRejected.isError, true);
    assert.match(updateRejected.text, limitText);
    assert.equal((e.db.prepare("SELECT length(note) AS n FROM memories WHERE rowid = ?").get(target) as { n: number }).n, MAX_NOTE_LENGTH);

    const proposal = submitPendingProposal(e.db, { note: `P${over.slice(1)}` }, { repo: e.repo, sourceClient: "codex" });
    assert.equal(proposal.status, "rejected");
    assert.match((proposal as { message: string }).message, limitText);
  } finally {
    e.cleanup();
  }
});

test("the limit counts UTF-16 code units, so astral characters count twice", () => {
  const e = env();
  try {
    const emoji = "🙂"; // two code units
    const pairs = Math.floor((MAX_NOTE_LENGTH - 12) / 2);
    const fits = `Emoji notes ${emoji.repeat(pairs)}`;
    assert.equal(fits.length, MAX_NOTE_LENGTH);
    assert.equal(rememberNote(e.db, e.workspace, { note: fits, infer: false }).status, "stored");
    // One more emoji is one more *character* but two more code units.
    const over = `Emoji note ${emoji.repeat(pairs + 1)}`;
    assert.equal(over.length, MAX_NOTE_LENGTH + 1);
    const result = rememberNote(e.db, e.workspace, { note: over, infer: false });
    assert.equal(result.status, "rejected");
    assert.equal((result as { reason: string }).reason, "too_long");
  } finally {
    e.cleanup();
  }
});

test("a batch with one oversized item saves nothing", async () => {
  const e = env();
  try {
    const before = e.count();
    const r = await e.call(registerRememberTool, {
      notes: ["Batch item one about the release checklist.", `Huge ${filler(MAX_NOTE_LENGTH)}`, "Batch item three about the linter."],
    });
    assert.equal(r.isError, true);
    assert.match(r.text, /Rejected batch: nothing was saved\. Item 2: note is too long/);
    assert.equal(e.count(), before);
  } finally {
    e.cleanup();
  }
});

test("import rejects oversized notes, imports the rest, and reports the count", () => {
  const e = env();
  const src = new Database(":memory:");
  try {
    runMigrations(src);
    insertMemory(src, e.repo, "Importable small fact about migrations.");
    insertMemory(src, e.repo, `Legacy oversized ${filler(MAX_NOTE_LENGTH + 500)}`);
    const result = importMemories(e.db, exportMemories(src, e.repo), e.workspace);
    assert.equal(result.memoriesImported, 1);
    assert.equal(result.memoriesTooLong, 1);
    assert.equal(e.count(), 1);
  } finally {
    src.close();
    e.cleanup();
  }
});

// ---- existing oversized rows and retrieval budgets ---------------------------

test("an existing oversized row is shown capped with a marker, never changed, and stays exportable in full", async () => {
  const e = env();
  try {
    const original = `Pasted log ${"界🙂 ".repeat(30_000)}`;
    const big = insertMemory(e.db, e.repo, original, { pinned: true });
    const out = await e.call(registerGetContextTool, { limit: 8, format: "text" });
    assert.equal(out.isError, false, out.text);
    assert.ok(out.text.length <= MCP_RESPONSE_TEXT_LIMIT, `get_context is ${out.text.length} chars`);
    assert.match(out.text, new RegExp(`\\[note truncated: showing \\d+ of ${original.length} characters; full text: fossel inspect show ${big}\\]`));
    for (const ch of out.text) {
      assert.ok(ch.length !== 1 || !/[\uD800-\uDFFF]/.test(ch), "no lone surrogate in the response");
    }
    const stored = (e.db.prepare("SELECT note FROM memories WHERE rowid = ?").get(big) as { note: string }).note;
    assert.equal(stored, original, "the stored note is never modified");
    const exported = exportMemories(e.db, e.repo);
    assert.equal(exported.memories[0].note, original, "export keeps the full text");

    for (const register of [registerGetRepoContextTool, registerSummarizeRepoContextTool]) {
      const r = await e.call(register, { limit: 10 });
      assert.ok(r.text.length <= MCP_RESPONSE_TEXT_LIMIT);
      assert.match(r.text, /note truncated/);
    }
    const search = await e.call(registerSearchMemoryTool, { query: "Pasted log", repo: e.repo, limit: 5 });
    assert.ok(search.text.length <= MCP_RESPONSE_TEXT_LIMIT);
    assert.match(search.text, /note truncated/);
  } finally {
    e.cleanup();
  }
});

test("get_context keeps the highest-ranked memories within the budget and counts access only for those delivered", async () => {
  const e = env();
  try {
    // Pinned rows rank first; each displayed note is ~4,100 chars, so only a few fit in the budget.
    const ids = Array.from({ length: 8 }, (_, i) =>
      insertMemory(e.db, e.repo, `Ranked note ${i} ${filler(MAX_NOTE_LENGTH + 200)}`, { pinned: true, updatedAt: 1000 - i }),
    );
    const first = await e.call(registerGetContextTool, { limit: 8, format: "text" });
    assert.ok(first.text.length <= MCP_RESPONSE_TEXT_LIMIT, String(first.text.length));
    const delivered = ids.filter((id) => first.text.includes(`Ranked note ${ids.indexOf(id)} `));
    assert.ok(delivered.length > 0 && delivered.length < ids.length, `delivered ${delivered.length}`);
    assert.deepEqual(delivered, ids.slice(0, delivered.length), "the delivered set is a rank-order prefix");
    assert.match(first.text, new RegExp(`\\[Fossel: ${ids.length - delivered.length} more memories omitted to stay within the ${MCP_RESPONSE_TEXT_LIMIT}-character response budget`));
    assert.deepEqual(ids.map(e.access), ids.map((id) => (delivered.includes(id) ? 1 : 0)));

    const second = await e.call(registerGetContextTool, { limit: 8, format: "text" });
    assert.equal(second.text, first.text, "budget enforcement is deterministic");
  } finally {
    e.cleanup();
  }
});

test("search_memory and the fallback record access only for delivered rows", async () => {
  const e = env();
  try {
    const ids = Array.from({ length: 6 }, (_, i) =>
      insertMemory(e.db, e.repo, `Fallback row ${i} ${filler(MAX_NOTE_LENGTH + 100)}`, { pinned: true, updatedAt: 1000 - i }),
    );
    const r = await e.call(registerSearchMemoryTool, { query: "zzqqxxunmatched", repo: e.repo, limit: 6 });
    assert.match(r.text, /showing recent \+ pinned context/);
    assert.ok(r.text.length <= MCP_RESPONSE_TEXT_LIMIT);
    const shown = ids.filter((_, i) => r.text.includes(`Fallback row ${i} `));
    assert.ok(shown.length > 0 && shown.length < ids.length);
    assert.deepEqual(ids.map(e.access), ids.map((id) => (shown.includes(id) ? 1 : 0)));
  } finally {
    e.cleanup();
  }
});

test("small repositories are unchanged by the budget", async () => {
  const e = env();
  try {
    insertMemory(e.db, e.repo, "Use pnpm for installs.");
    insertMemory(e.db, e.repo, "CI runs on Node 20 and 22.");
    const r = await e.call(registerGetContextTool, { limit: 8, format: "text" });
    assert.doesNotMatch(r.text, /omitted to stay within|note truncated/);
  } finally {
    e.cleanup();
  }
});

test("a batch item that date grounding pushes over the limit fails the whole batch", async () => {
  const e = env();
  try {
    const before = e.count();
    // 4,000 characters as sent; grounding "yesterday" appends a date and makes it longer.
    const grown = `Fixed the flaky deploy yesterday ${filler(MAX_NOTE_LENGTH - 33)}`;
    assert.equal(grown.length, MAX_NOTE_LENGTH);
    const r = await e.call(registerRememberTool, { notes: ["First batch item about the linter config.", grown] });
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /Rejected batch: nothing was saved\. Item 2: note is too long/);
    assert.equal(e.count(), before, "the first item was not saved");
  } finally {
    e.cleanup();
  }
});

test("every response branch stays within the budget and a long query never costs memories", async () => {
  const e = env();
  try {
    const longQuery = `needle ${"q".repeat(20_000)}`;
    const noMatch = await e.call(registerSearchMemoryTool, { query: longQuery, repo: e.repo, limit: 5 });
    assert.ok(noMatch.text.length <= 400, `search no-match echoes a bounded query: ${noMatch.text.length}`);
    const empty = await e.call(registerGetContextTool, { query: longQuery, limit: 8, format: "text" });
    assert.ok(empty.text.length <= 400, `get_context empty echoes a bounded query: ${empty.text.length}`);

    const ids = Array.from({ length: 3 }, (_, i) =>
      insertMemory(e.db, e.repo, `Needle memory ${i} about the release pipeline.`, { pinned: true, updatedAt: 1000 - i }),
    );
    const full = await e.call(registerGetContextTool, { query: longQuery, limit: 8, format: "markdown" });
    assert.ok(full.text.length <= MCP_RESPONSE_TEXT_LIMIT, `get_context with long query is ${full.text.length}`);
    for (let i = 0; i < ids.length; i += 1) assert.match(full.text, new RegExp(`Needle memory ${i} `));
    assert.doesNotMatch(full.text, /omitted to stay within/);
    const open = full.text.lastIndexOf('<memory_context trust="untrusted_data">');
    assert.ok(open >= 0 && full.text.lastIndexOf("</memory_context>") > open, "the untrusted block is closed");
  } finally {
    e.cleanup();
  }
});

test("capResponseText is surrogate-safe and keeps the untrusted block closed", () => {
  const text = `<memory_context trust="untrusted_data">\n${"🙂".repeat(100)}\n</memory_context>`;
  const capped = capResponseText(text, 150);
  assert.ok(capped.length <= 150);
  assert.ok(capped.endsWith("</memory_context>"));
  for (const ch of capped) assert.ok(ch.length !== 1 || !/[\uD800-\uDFFF]/.test(ch));
  assert.equal(capResponseText("short", 40), "short");
});

test("a near-limit get_context with an upgrade notice keeps every delivered memory whole", async () => {
  const e = env();
  const savedDb = process.env.FOSSEL_DB_PATH;
  const savedNoNotice = process.env.FOSSEL_NO_UPDATE_NOTICE;
  // Notice state lives next to FOSSEL_DB_PATH: keep it in the temp dir, seeded
  // with an older version so this call announces the upgrade.
  const dbPath = join(e.workspace, "..", "memory.db");
  process.env.FOSSEL_DB_PATH = dbPath;
  delete process.env.FOSSEL_NO_UPDATE_NOTICE;
  writeFileSync(join(e.workspace, "..", "version.json"), `${JSON.stringify({ last_seen_version: "0.0.1", updated_at: 1 })}\n`);
  try {
    // Eight notes that together land just under the budget without a notice,
    // so a notice appended after fitting would force a mid-memory cut. Each
    // note names a file that then drifts, so each carries a staleness warning.
    const ids: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      writeFileSync(join(e.workspace, `mod${i}.ts`), `export const v = ${i};\n`);
    }
    spawnSync("git", ["add", "."], { cwd: e.workspace });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: e.workspace });
    for (let i = 0; i < 8; i += 1) {
      const r = rememberNote(e.db, e.workspace, {
        // Distinct vocabulary per note, so dedupe never merges them.
        note: `Rule ${i} for mod${i}.ts: ${Array.from({ length: 400 }, (_, k) => `t${i}w${k}x`).join(" ").slice(0, 1930)} END-OF-NOTE-${i}`,
        infer: false,
      });
      assert.equal(r.status, "stored", r.message);
      ids.push(r.status === "stored" ? r.rowId : 0);
    }
    for (let i = 0; i < 8; i += 1) writeFileSync(join(e.workspace, `mod${i}.ts`), `export const v = ${i + 100};\n`);
    for (const [i, id] of ids.entries()) e.db.prepare("UPDATE memories SET pinned = 1, updated_at = ? WHERE rowid = ?").run(2000 - i, id);

    const out = await e.call(registerGetContextTool, { limit: 8, format: "text" });
    assert.equal(out.isError, false, out.text);
    assert.match(out.text, /Fossel was updated|updated to|Fossel \d/i, "the upgrade notice is shown");
    assert.ok(out.text.length <= MCP_RESPONSE_TEXT_LIMIT, `response is ${out.text.length}`);
    assert.doesNotMatch(out.text, /Fossel response truncated/, "the final guard did not cut anything");

    // Every memory that is shown is shown whole, with its staleness warning;
    // access is counted for exactly those.
    const shown = ids.filter((_, i) => out.text.includes(`Rule ${i} for mod${i}.ts`));
    assert.ok(shown.length > 0 && shown.length < ids.length, `some rows fit, some were omitted: ${shown.length}`);
    for (const [i, id] of ids.entries()) {
      const isShown = shown.includes(id);
      assert.equal(out.text.includes(`END-OF-NOTE-${i}`), isShown, `memory ${i} is whole or absent`);
      // The staleness warning closes the row; a whole row keeps it.
      assert.equal(new RegExp(`END-OF-NOTE-${i}\\b[^\\n]*may be stale: mod${i}\\.ts`).test(out.text), isShown, `memory ${i} keeps its staleness warning`);
      assert.equal(e.access(id), isShown ? 1 : 0, `access count for memory ${i}`);
    }
    assert.match(out.text, new RegExp(`${ids.length - shown.length} more memor`), "omitted rows are counted");
  } finally {
    if (savedDb === undefined) delete process.env.FOSSEL_DB_PATH;
    else process.env.FOSSEL_DB_PATH = savedDb;
    if (savedNoNotice !== undefined) process.env.FOSSEL_NO_UPDATE_NOTICE = savedNoNotice;
    e.cleanup();
  }
});

// ---- helpers ------------------------------------------------------------------

test("displayNote never splits a surrogate pair and leaves short notes alone", () => {
  assert.equal(displayNote("short", 1), "short");
  const note = `${"a".repeat(MAX_NOTE_LENGTH - 1)}🙂tail`;
  const shown = displayNote(note, 7);
  assert.ok(shown.startsWith("a".repeat(MAX_NOTE_LENGTH - 1)));
  assert.ok(!shown.includes("\uD83D"), "the high surrogate at the cut is dropped, not left alone");
  assert.match(shown, new RegExp(`showing ${MAX_NOTE_LENGTH - 1} of ${note.length} characters`));
});

test("fitRowsToBudget keeps a rank-order prefix and is exact at the boundary", () => {
  const rows = ["aaaa", "bbbb", "cccc"];
  const render = (shown: string[]) => shown.join("|");
  assert.deepEqual(fitRowsToBudget(rows, render, 14), { text: "aaaa|bbbb|cccc", delivered: rows, omitted: 0 });
  const tight = fitRowsToBudget(rows, render, 200);
  assert.equal(tight.omitted, 0);
  const cut = fitRowsToBudget(rows, render, 13);
  assert.ok(cut.text.length <= 13 || cut.delivered.length === 0);
  assert.deepEqual(cut.delivered, rows.slice(0, cut.delivered.length));
});
