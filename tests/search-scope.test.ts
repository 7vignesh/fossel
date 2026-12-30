import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeDb, getDb, initDb } from "../src/db/client.js";
import { resolveRepo } from "../src/lib/repo.js";
import { registerSearchMemoryTool } from "../src/tools/search.js";
import { insertMemory } from "./helpers.js";

type Args = { query: string; repo?: string; allRepos?: boolean; limit?: number; tags?: string[]; tagMatch?: "and" | "or" };
type Response = { isError?: boolean; content: Array<{ type: string; text: string }> };
type Handler = (args: Args) => Promise<Response>;

let dir: string;
let prevWorkspace: string | undefined;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "fossel-search-scope-")));
  initDb(join(dir, "memory.db"));
  prevWorkspace = process.env.FOSSEL_WORKSPACE;
  process.env.FOSSEL_WORKSPACE = dir;
});

afterEach(() => {
  closeDb();
  if (prevWorkspace === undefined) delete process.env.FOSSEL_WORKSPACE;
  else process.env.FOSSEL_WORKSPACE = prevWorkspace;
  rmSync(dir, { recursive: true, force: true });
});

// Calls the handler directly, so the schema defaults are applied here.
function handler(): Handler {
  let h: Handler | undefined;
  registerSearchMemoryTool({ registerTool: (_n: string, _c: unknown, fn: Handler) => (h = fn) } as unknown as McpServer);
  assert.ok(h);
  const fn = h;
  return (args) => fn({ allRepos: false, limit: 5, tagMatch: "or", ...args });
}

const accessOf = (id: number) =>
  (getDb().prepare("SELECT access_count AS n FROM memories WHERE rowid = ?").get(id) as { n: number }).n;

function seed() {
  const db = getDb();
  const own = resolveRepo(dir, db, { persistAliases: false }).canonical;
  insertMemory(db, own, "Own repo: the queue retries webhooks with backoff.");
  insertMemory(db, "github.com/acme/other", "Other repo: the queue retries webhooks five times.");
  // Host-less legacy key: ambiguous between hosts, never searchable by agents.
  insertMemory(db, "acme/app", "Legacy: the queue retries webhooks from an older release.");
  // A host-shaped key recorded as legacy (an older release's key, or an older
  // export): only the legacy_repo_keys mark tells it apart from a current key.
  insertMemory(db, "github.com/acme/old", "Legacy marked: the queue retries webhooks under an older key.");
  db.prepare("INSERT INTO legacy_repo_keys (key, recorded_at) VALUES (?, ?)").run("github.com/acme/old", 0);
  return own;
}

test("search_memory without repo searches only the workspace repository", async () => {
  const own = seed();
  const res = await handler()({ query: "queue retries webhooks" });
  assert.equal(res.isError, undefined, res.content[0]?.text);
  const text = res.content[0]!.text;
  assert.match(text, new RegExp(`in ${own.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(text, /Own repo/);
  assert.doesNotMatch(text, /Other repo/);
  assert.doesNotMatch(text, /Legacy:/);
});

test("a workspace query with no match falls back to its own pinned + recent memories only", async () => {
  seed();
  const db = getDb();
  const ownRow = (db.prepare("SELECT rowid AS id FROM memories WHERE note LIKE 'Own repo%'").get() as { id: number }).id;
  const otherRow = (db.prepare("SELECT rowid AS id FROM memories WHERE note LIKE 'Other repo%'").get() as { id: number }).id;
  const text = (await handler()({ query: "zzzunmatched" })).content[0]!.text;
  assert.match(text, /showing recent \+ pinned context/);
  assert.match(text, /Own repo/);
  assert.doesNotMatch(text, /Other repo|Legacy:/);
  // Access is recorded only for the delivered workspace row.
  assert.equal(accessOf(ownRow), 1);
  assert.equal(accessOf(otherRow), 0);
});

test("allRepos: true searches every current repository but never legacy keys", async () => {
  seed();
  const db = getDb();
  const text = (await handler()({ query: "queue retries webhooks", allRepos: true })).content[0]!.text;
  assert.match(text, /across all repositories/);
  assert.match(text, /Own repo/);
  assert.match(text, /\[github\.com\/acme\/other\] .*\n.*Other repo/);
  assert.doesNotMatch(text, /Legacy:|Legacy marked:/);
  // Legacy rows never use up the limit: with limit 2, both current rows still come back.
  const two = (await handler()({ query: "queue retries webhooks", allRepos: true, limit: 2 })).content[0]!.text;
  assert.match(two, /Own repo/);
  assert.match(two, /Other repo/);
  assert.doesNotMatch(two, /Legacy:|Legacy marked:/);
  // A cross-repository keyword search records no access, as before.
  for (const row of db.prepare("SELECT rowid AS id FROM memories").all() as { id: number }[]) {
    assert.equal(accessOf(row.id), 0);
  }
});

test("allRepos with no match reports it plainly and never falls back", async () => {
  seed();
  const text = (await handler()({ query: "zzzunmatched", allRepos: true })).content[0]!.text;
  assert.equal(text, 'No memories matched "zzzunmatched" in any repository.');
});

test("an explicit repo still searches that repository; a legacy key is refused", async () => {
  seed();
  const other = (await handler()({ query: "queue retries webhooks", repo: "github.com/acme/other" })).content[0]!.text;
  assert.match(other, /Other repo/);
  assert.doesNotMatch(other, /Own repo|Legacy:/);
  const legacy = await handler()({ query: "queue retries webhooks", repo: "acme/app" });
  assert.equal(legacy.isError, true);
  assert.doesNotMatch(legacy.content[0]!.text, /Legacy:/);
});

test("repo and allRepos together are refused", async () => {
  seed();
  const res = await handler()({ query: "queue", repo: "github.com/acme/other", allRepos: true });
  assert.equal(res.isError, true);
  assert.match(res.content[0]!.text, /either `repo` or `allRepos: true`/);
});
