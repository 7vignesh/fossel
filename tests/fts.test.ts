import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { fetchRepoContext } from "../src/lib/context.js";
import {
  buildMatchExpression,
  buildPrefixExpression,
  lightStem,
  searchFts,
  tokenizeQuery,
} from "../src/lib/fts.js";
import { createTestDb, insertMemory, type TestDb } from "./helpers.js";

const REPO = "acme/storefront";

let ctx: TestDb;

beforeEach(() => {
  ctx = createTestDb();
});

afterEach(() => {
  ctx.cleanup();
});

test("tokenizeQuery splits paths, filenames and identifiers", () => {
  assert.deepEqual(tokenizeQuery("/api/v2/orders"), ["api", "v2", "orders"]);
  assert.deepEqual(tokenizeQuery("env.schema.ts"), ["env", "schema", "ts"]);
  assert.deepEqual(tokenizeQuery("src/auth/rbac.ts"), ["src", "auth", "rbac", "ts"]);
});

test("tokenizeQuery drops single-character noise and punctuation", () => {
  assert.deepEqual(tokenizeQuery("a big (query)!"), ["big", "query"]);
  assert.deepEqual(tokenizeQuery("???"), []);
});

test("buildMatchExpression quotes every token so input cannot be FTS syntax", () => {
  assert.equal(buildMatchExpression(["auth", "jwt"], "AND"), '"auth" AND "jwt"');
  assert.equal(buildMatchExpression(["auth", "jwt"], "OR"), '"auth" OR "jwt"');
  assert.equal(buildMatchExpression([], "AND"), null);
});

test("searchFts prefers a narrow AND match when every term is present", () => {
  insertMemory(ctx.db, REPO, "Use pnpm workspaces for all package scripts.");
  insertMemory(ctx.db, REPO, "Lint with Biome before pushing.");

  const result = searchFts(ctx.db, "pnpm workspaces", { repo: REPO, limit: 5 });
  assert.equal(result.matched, "AND");
  assert.equal(result.rows.length, 1);
  assert.match(result.rows[0].note, /pnpm workspaces/);
});

test("searchFts falls back to OR when AND matches nothing", () => {
  insertMemory(
    ctx.db,
    REPO,
    "The session JWT is kept in an httpOnly cookie and never in localStorage.",
  );
  insertMemory(ctx.db, REPO, "Deploys go out through the release workflow on tag push.");

  // "how does authentication work here" shares only the word "authentication"
  // with nothing at all, so AND must fail; OR should still find the JWT note
  // via a partial term. Use a query where one term does match.
  const result = searchFts(ctx.db, "where is the session token kept", {
    repo: REPO,
    limit: 5,
  });

  assert.equal(result.matched, "OR", "AND cannot match every term, so OR must run");
  assert.ok(result.rows.length > 0, "OR fallback must return the partially matching row");
  assert.match(result.rows[0].note, /session JWT/);
});

test("searchFts returns nothing when no term matches at all", () => {
  insertMemory(ctx.db, REPO, "Deploys go out through the release workflow.");
  const result = searchFts(ctx.db, "quantum entanglement thermodynamics", {
    repo: REPO,
    limit: 5,
  });
  assert.equal(result.matched, null);
  assert.deepEqual(result.rows, []);
});

test("searchFts scopes to the requested repo", () => {
  insertMemory(ctx.db, REPO, "Rate limiting is enforced at the edge worker.");
  insertMemory(ctx.db, "other/repo", "Rate limiting is enforced at the edge worker.");

  const scoped = searchFts(ctx.db, "rate limiting", { repo: REPO, limit: 10 });
  assert.equal(scoped.rows.length, 1);
  assert.equal(scoped.rows[0].repo, REPO);

  const unscoped = searchFts(ctx.db, "rate limiting", { limit: 10 });
  assert.equal(unscoped.rows.length, 2, "omitting repo searches every repo");
});

test("get_context answers a natural-language question (regression)", () => {
  // Before the shared FTS layer, fetchRepoContext joined every term with AND,
  // so a question like this returned no search hits at all — only the recent
  // backfill. Guard the fix: the auth note must arrive as a *search* result.
  insertMemory(
    ctx.db,
    REPO,
    "The session JWT is kept in an httpOnly cookie named sf_session.",
  );
  for (let i = 0; i < 12; i += 1) {
    insertMemory(ctx.db, REPO, `Unrelated filler memory number ${i} about builds.`);
  }

  const rows = fetchRepoContext(ctx.db, REPO, 5, "where is the session jwt stored?");
  const searchHits = rows.filter((row) => row.source === "search");

  assert.ok(searchHits.length > 0, "the query must produce search hits, not just backfill");
  assert.ok(
    searchHits.some((row) => /session JWT/.test(row.note)),
    "the relevant memory must be retrieved as a search hit",
  );
});


test("searchFts matches on tag text not present in the note (issue #58)", () => {
  // The tag carries the only clue: the note body never says "kubernetes".
  // Before tags were indexed in FTS this query returned nothing.
  insertMemory(
    ctx.db,
    REPO,
    "Container images are pushed to the internal registry on tag push.",
    { tags: ["kubernetes", "ci"] },
  );
  insertMemory(ctx.db, REPO, "Lint with Biome before pushing.", { tags: ["linting"] });

  const result = searchFts(ctx.db, "kubernetes", { repo: REPO, limit: 5 });
  assert.ok(result.rows.length > 0, "a tag-only match must be retrievable");
  assert.match(result.rows[0].note, /Container images/);
});

test("indexing tags does not change note-body matching (regression)", () => {
  insertMemory(ctx.db, REPO, "Use pnpm workspaces for all package scripts.", {
    tags: ["deps"],
  });
  const result = searchFts(ctx.db, "pnpm workspaces", { repo: REPO, limit: 5 });
  assert.equal(result.matched, "AND");
  assert.match(result.rows[0].note, /pnpm workspaces/);
});

test("updating a memory keeps its tags searchable (trigger regression)", () => {
  const rowId = insertMemory(ctx.db, REPO, "Payments run through Stripe.", {
    tags: ["billing"],
  });
  // Rewrite the tags; the update trigger must refresh the FTS index.
  ctx.db
    .prepare("UPDATE memories SET tags = ? WHERE rowid = ?")
    .run(JSON.stringify(["payments"]), rowId);

  const stale = searchFts(ctx.db, "billing", { repo: REPO, limit: 5 });
  assert.equal(stale.rows.length, 0, "the old tag must no longer match");

  const fresh = searchFts(ctx.db, "payments", { repo: REPO, limit: 5 });
  assert.ok(fresh.rows.length > 0, "the new tag must match");
  assert.match(fresh.rows[0].note, /Stripe/);
});

test("lightStem strips common inflections conservatively", () => {
  assert.equal(lightStem("alerts"), "alert");
  assert.equal(lightStem("files"), "file");
  assert.equal(lightStem("deployment"), "deploy");
  assert.equal(lightStem("migrations"), "migration");
  assert.equal(lightStem("policies"), "polic");
});

test("lightStem refuses to produce a dangerously short stem", () => {
  // Stripping would leave fewer than 4 characters, so the token is left alone
  // rather than becoming a prefix that matches half the corpus.
  assert.equal(lightStem("cats"), "cats");
  assert.equal(lightStem("ties"), "ties");
  assert.equal(lightStem("is"), "is");
});

test("lightStem always returns a prefix of its input", () => {
  // This is the property that makes the stem safe to use with FTS5 prefix
  // matching: `stem*` must still match the original token. A stemmer that maps
  // "policies" -> "policy" would break it.
  const tokens = [
    "alerts",
    "files",
    "deployment",
    "deployments",
    "migrations",
    "policies",
    "postgres",
    "rollback",
    "jwt",
    "indexing",
    "reviewers",
    "enforced",
  ];
  for (const token of tokens) {
    const stem = lightStem(token);
    assert.ok(
      token.startsWith(stem),
      `lightStem("${token}") returned "${stem}", which is not a prefix`,
    );
    assert.ok(stem.length > 0);
  }
});

test("buildPrefixExpression emits quoted FTS5 prefix terms", () => {
  assert.equal(buildPrefixExpression(["alerts"]), '"alert"*');
  assert.equal(
    buildPrefixExpression(["alerts", "deployment"]),
    '"alert"* OR "deploy"*',
  );
});

test("buildPrefixExpression drops tokens too short to prefix safely", () => {
  assert.equal(buildPrefixExpression(["is", "of"]), null);
});

test("buildPrefixExpression deduplicates tokens sharing a stem", () => {
  // "deploys" and "deployment" both stem to "deploy"; one prefix term suffices.
  assert.equal(buildPrefixExpression(["deploys", "deployment"]), '"deploy"*');
});

test("searchFts matches across inflection via the stemmed-prefix tier", () => {
  // FTS5 has no stemming, so "alerts" cannot match "alert channel" with an
  // exact-token query. Tier 3 is what rescues it.
  insertMemory(
    ctx.db,
    REPO,
    "The on-call engineer owns the alert channel for the whole week.",
  );

  const result = searchFts(ctx.db, "who watches alerts", { repo: REPO, limit: 5 });
  assert.ok(result.usedPrefix, "the prefix tier must be what produced the match");
  assert.ok(
    result.rows.some((row) => /alert channel/.test(row.note)),
    "singular 'alert' must be reachable from the plural query term",
  );
});

test("the prefix tier appends rather than displacing exact-token hits", () => {
  // "deployment" matches m-nextjs exactly; "deploy*" additionally reaches
  // "Deploys". The exact hit must stay in front.
  insertMemory(
    ctx.db,
    REPO,
    "We chose Next.js; the deciding factor was the existing Vercel deployment.",
  );
  insertMemory(ctx.db, REPO, "Deploys go out through the release workflow on tag push.");

  const result = searchFts(ctx.db, "deployment", { repo: REPO, limit: 5 });
  assert.ok(result.rows.length >= 2, "both rows should be reachable");
  assert.match(
    result.rows[0].note,
    /Vercel deployment/,
    "the exact-token match must rank ahead of the prefix-only match",
  );
});

test("tokenizeQuery keeps letters of every script", () => {
  assert.deepEqual(tokenizeQuery("café"), ["café"]);
  assert.deepEqual(tokenizeQuery("Zürich, naïve"), ["zürich", "naïve"]);
  assert.deepEqual(tokenizeQuery("Токены cookie"), ["токены", "cookie"]);
  assert.deepEqual(tokenizeQuery("本番環境"), ["本番環境"]);
  // A decomposed accent (e + U+0301) is composed so it matches stored text.
  assert.deepEqual(tokenizeQuery("cafe\u0301"), ["café"]);
});

test("tokenizeQuery still removes characters that could be FTS syntax", () => {
  assert.deepEqual(tokenizeQuery('"foo" NEAR(bar) baz^ {x}'), ["foo", "near", "bar", "baz"]);
});

test("searchFts finds accented Latin and Cyrillic notes", () => {
  insertMemory(ctx.db, REPO, "Use café style naming in the résumé parser");
  insertMemory(ctx.db, REPO, "Parse the Zürich timezone offset");
  insertMemory(ctx.db, REPO, "Handle naïve datetimes");
  insertMemory(ctx.db, REPO, "Токены хранятся в httpOnly cookie");
  insertMemory(ctx.db, REPO, "Unrelated note about linting");

  const find = (q: string) =>
    searchFts(ctx.db, q, { repo: REPO, limit: 5 }).rows.map((row) => row.note);

  assert.deepEqual(find("café"), ["Use café style naming in the résumé parser"]);
  assert.deepEqual(find("Zürich"), ["Parse the Zürich timezone offset"]);
  assert.deepEqual(find("naïve"), ["Handle naïve datetimes"]);
  assert.deepEqual(find("Токены"), ["Токены хранятся в httpOnly cookie"]);
  // Diacritics fold, so the plain spelling still matches the accented note.
  assert.deepEqual(find("zurich"), ["Parse the Zürich timezone offset"]);
  assert.deepEqual(find("cafe\u0301"), ["Use café style naming in the résumé parser"]);
});

test("searchFts CJK: only a 4+ character prefix of a run matches", () => {
  // Decision for #122: unicode61 has no CJK segmentation, so a run is one token.
  // The prefix tier needs a stem of at least 4 characters (MIN_STEM_LENGTH).
  insertMemory(ctx.db, REPO, "本番環境ではJWTを使わない");

  const find = (q: string) => searchFts(ctx.db, q, { repo: REPO, limit: 5 }).rows.length;

  assert.equal(find("本番環境"), 1, "run-initial prefix matches via the prefix tier");
  assert.equal(find("本番環"), 0, "a 3-character prefix is below the stem minimum");
  assert.equal(find("jwt"), 0, "a term inside the run is not found");
});
