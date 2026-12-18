import assert from "node:assert/strict";
import { test } from "node:test";
import { checkCommandArgs } from "../src/cli.js";
import { fetchRepoContext } from "../src/lib/context.js";
import { explainQuery, formatExplainReport } from "../src/lib/explain.js";
import { searchFts } from "../src/lib/fts.js";
import { createTestDb, insertMemory } from "./helpers.js";

const REPO = "acme/app";

function seed() {
  const ctx = createTestDb();
  insertMemory(ctx.db, REPO, "Use pnpm workspaces for the monorepo");
  insertMemory(ctx.db, REPO, "Alerts go to the oncall channel in Slack");
  insertMemory(ctx.db, REPO, "Deploys go out every Friday after the freeze");
  insertMemory(ctx.db, REPO, "Rate limiting lives in src/auth/limiter.ts");
  insertMemory(ctx.db, "other/repo", "Use pnpm workspaces everywhere");
  return ctx;
}

test("searchFts records which tier produced each row", () => {
  const ctx = seed();
  try {
    const exact = searchFts(ctx.db, "pnpm workspaces", { repo: REPO, limit: 5 });
    assert.deepEqual([...exact.tiers.values()], ["AND"]);

    const broad = searchFts(ctx.db, "where do alert messages go", { repo: REPO, limit: 5 });
    assert.ok(broad.rows.length > 0);
    assert.ok([...broad.tiers.values()].every((tier) => tier === "OR"));

    const prefix = searchFts(ctx.db, "deployment", { repo: REPO, limit: 5 });
    assert.deepEqual([...prefix.tiers.values()], ["prefix"]);
    assert.equal(prefix.usedPrefix, true);

    assert.equal(searchFts(ctx.db, "quantum", { repo: REPO, limit: 5 }).tiers.size, 0);
  } finally {
    ctx.cleanup();
  }
});

test("a prefix tier fills leftover slots without relabelling exact rows", () => {
  const ctx = seed();
  try {
    // "alert" matches the Alerts row only through the stemmed prefix; "pnpm"
    // matches exactly. With OR semantics both appear, each under its own tier.
    const result = searchFts(ctx.db, "pnpm alerts", { repo: REPO, limit: 5 });
    const byNote = new Map(result.rows.map((row) => [row.note, result.tiers.get(row.row_id)]));
    assert.equal(byNote.get("Use pnpm workspaces for the monorepo"), "OR");
    assert.equal(byNote.get("Alerts go to the oncall channel in Slack"), "OR");
  } finally {
    ctx.cleanup();
  }
});

test("explainQuery labels exact, OR and stemmed-prefix matches", () => {
  const ctx = seed();
  try {
    const exact = explainQuery(ctx.db, REPO, "pnpm workspaces");
    assert.equal(exact.leadTier, "exact");
    assert.equal(exact.hits[0].tier, "exact");
    assert.deepEqual(exact.tierCounts, { exact: 1, OR: 0, "stemmed-prefix": 0 });

    const broad = explainQuery(ctx.db, REPO, "where do alert messages go");
    assert.equal(broad.leadTier, "OR");
    assert.ok(broad.hits.every((hit) => hit.tier === "OR"));

    const stem = explainQuery(ctx.db, REPO, "deployment schedule");
    assert.equal(stem.leadTier, "stemmed-prefix", "a prefix-only result is not reported as OR");
    assert.equal(stem.hits[0].tier, "stemmed-prefix");
    assert.equal(stem.hits[0].note, "Deploys go out every Friday after the freeze");
  } finally {
    ctx.cleanup();
  }
});

test("explainQuery reports raw BM25, RRF score, leg positions and latency", () => {
  const ctx = seed();
  try {
    const report = explainQuery(ctx.db, REPO, "pnpm workspaces");
    const [hit] = report.hits;
    assert.equal(typeof hit.bm25, "number");
    assert.ok(hit.bm25! < 0, "SQLite bm25() is negative for a match");
    assert.ok(hit.rrf > 0);
    assert.equal(hit.legs.fts, 1);
    assert.equal(hit.vectorScore, null);
    assert.equal(report.vectorEnabled, false);
    assert.ok(Number.isInteger(report.latencyMicros) && report.latencyMicros >= 0);
    assert.deepEqual(report.tokens, ["pnpm", "workspaces"]);
  } finally {
    ctx.cleanup();
  }
});

test("explainQuery stays inside the repo and keeps tombstoned rows out", () => {
  const ctx = seed();
  try {
    assert.equal(explainQuery(ctx.db, REPO, "pnpm").hits.length, 1);
    ctx.db.prepare("UPDATE memories SET valid_to = 5 WHERE note LIKE 'Use pnpm workspaces for%'").run();
    assert.equal(explainQuery(ctx.db, REPO, "pnpm").hits.length, 0);
  } finally {
    ctx.cleanup();
  }
});

test("explainQuery orders hits the way get_context does and does not record access", () => {
  const ctx = seed();
  try {
    const query = "where do alert messages go for deploys";
    const explained = explainQuery(ctx.db, REPO, query, 8).hits.map((hit) => hit.row_id);
    assert.ok(explained.length > 1);

    const before = ctx.db.prepare("SELECT SUM(access_count) AS n FROM memories").get() as { n: number };
    explainQuery(ctx.db, REPO, query);
    const after = ctx.db.prepare("SELECT SUM(access_count) AS n FROM memories").get() as { n: number };
    assert.equal(after.n, before.n, "explain must be read-only");

    const served = fetchRepoContext(ctx.db, REPO, 8, query)
      .filter((row) => row.source === "search")
      .map((row) => row.row_id);
    assert.deepEqual(explained.slice(0, served.length), served);
  } finally {
    ctx.cleanup();
  }
});

test("no-hit and no-token queries say why", () => {
  const ctx = seed();
  try {
    const miss = formatExplainReport(explainQuery(ctx.db, REPO, "quantum entanglement")).join("\n");
    assert.match(miss, /Lead tier: none/);
    assert.match(miss, /No memory matched in any tier/);

    const empty = explainQuery(ctx.db, REPO, "?");
    assert.deepEqual(empty.tokens, []);
    assert.match(formatExplainReport(empty).join("\n"), /No searchable tokens/);
  } finally {
    ctx.cleanup();
  }
});

test("the rendered table lists tier, bm25, rrf and the latency in microseconds", () => {
  const ctx = seed();
  try {
    const text = formatExplainReport(explainQuery(ctx.db, REPO, "pnpm workspaces")).join("\n");
    assert.match(text, /^Query: "pnpm workspaces"/);
    assert.match(text, /Latency: \d+ us/);
    assert.match(text, /#\s+id\s+tier\s+bm25\s+rrf\s+legs\s+note/);
    assert.match(text, /exact\s+-\d/);
    assert.match(text, /fts#1/);
  } finally {
    ctx.cleanup();
  }
});

test("explain takes a query of any number of words and requires at least one", () => {
  assert.deepEqual(checkCommandArgs("explain", ["how", "do", "we", "deploy"]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("explain", ["how do we deploy"]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("explain", ["--help"]), { ok: true, help: true });

  const missing = checkCommandArgs("explain", []);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.message, /explain needs a query/);

  const flag = checkCommandArgs("explain", ["--verbose", "x"]);
  assert.equal(flag.ok, false);
  if (!flag.ok) assert.match(flag.message, /explain accepts --topic-recall/);
  assert.deepEqual(checkCommandArgs("explain", ["--topic-recall", "deployment release checklist"]), { ok: true, help: false });
});

test("other commands still reject a stray positional argument", () => {
  assert.equal(checkCommandArgs("compact", ["now"]).ok, false);
});
