import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { fetchRepoContext } from "../src/lib/context.js";
import { findMemoryByAnyId } from "../src/lib/memory.js";
import { createTestDb, insertMemory, type TestDb } from "./helpers.js";

const REPO = "acme/app";

let ctx: TestDb;

beforeEach(() => {
  ctx = createTestDb();
});

afterEach(() => {
  ctx.cleanup();
});

function supersede(rowId: number, supersededBy?: number): void {
  if (supersededBy !== undefined) {
    const target = findMemoryByAnyId(ctx.db, supersededBy);
    if (!target) {
      throw new Error(`Memory ${supersededBy} not found.`);
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const row = ctx.db
    .prepare("SELECT metadata_json FROM memories WHERE rowid = ?")
    .get(rowId) as { metadata_json: string } | undefined;
  const metadata = row ? JSON.parse(row.metadata_json) : {};
  metadata.changelog = metadata.changelog ?? [];
  metadata.changelog.push({
    at: now,
    action: "superseded",
    ...(supersededBy !== undefined && { superseded_by: supersededBy }),
  });
  ctx.db
    .prepare("UPDATE memories SET valid_to = ?, metadata_json = ? WHERE rowid = ?")
    .run(now, JSON.stringify(metadata), rowId);
}

test("a superseded memory does not appear in fetchRepoContext", () => {
  const live = insertMemory(ctx.db, REPO, "Use httpOnly cookies for the session JWT.");
  const old = insertMemory(ctx.db, REPO, "JWT is stored in localStorage.");
  supersede(old, live);

  const rows = fetchRepoContext(ctx.db, REPO, 10);
  const ids = rows.map((row) => row.row_id);
  assert.ok(ids.includes(live), "the live memory must surface");
  assert.ok(!ids.includes(old), "the superseded memory must be hidden");
});

test("a superseded memory does not appear in query results", () => {
  insertMemory(ctx.db, REPO, "JWT is stored in localStorage.");
  const newer = insertMemory(ctx.db, REPO, "JWT is now in an httpOnly cookie named sf_session.");
  const older = ctx.db
    .prepare("SELECT rowid AS row_id FROM memories WHERE note LIKE '%localStorage%'")
    .get() as { row_id: number };
  supersede(older.row_id, newer);

  const rows = fetchRepoContext(ctx.db, REPO, 10, "jwt localStorage");
  assert.ok(
    !rows.some((row) => row.row_id === older.row_id),
    "a keyword query must not surface a superseded memory even if it matches",
  );
});

test("findMemoryByAnyId does not find a superseded memory", () => {
  const id = insertMemory(ctx.db, REPO, "old fact");
  supersede(id);
  assert.equal(
    findMemoryByAnyId(ctx.db, id),
    null,
    "superseded memories are hidden from findMemoryByAnyId",
  );
});

test("the row itself survives supersession (never deleted)", () => {
  const id = insertMemory(ctx.db, REPO, "historical fact");
  supersede(id);

  // Direct read without the valid_to filter proves the row is still there.
  const row = ctx.db
    .prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?")
    .get(id) as { valid_to: number | null; metadata_json: string };
  assert.ok(row, "the row must still exist in the database");
  assert.ok(typeof row.valid_to === "number" && row.valid_to > 0, "valid_to must be set");
  const meta = JSON.parse(row.metadata_json) as {
    changelog?: Array<{ action: string }>;
  };
  assert.ok(
    meta.changelog?.some((entry) => entry.action === "superseded"),
    "the supersession must be recorded in the changelog",
  );
});

test("superseding is idempotent — a second call does not error", () => {
  const id = insertMemory(ctx.db, REPO, "old");
  supersede(id);
  const row = ctx.db
    .prepare("SELECT valid_to FROM memories WHERE rowid = ?")
    .get(id) as { valid_to: number };
  const before = row.valid_to;
  supersede(id);
  const after = (
    ctx.db
      .prepare("SELECT valid_to FROM memories WHERE rowid = ?")
      .get(id) as { valid_to: number }
  ).valid_to;
  assert.ok(after >= before);
});

test("superseding with nonexistent superseded_by throws an error", () => {
  const id = insertMemory(ctx.db, REPO, "fact to supersede");
  const nonExistentId = 999999;

  assert.throws(
    () => supersede(id, nonExistentId),
    (err: Error) => {
      assert.match(err.message, /Memory 999999 not found\./);
      return true;
    },
  );
});

test("superseding with valid superseded_by records the link in changelog", () => {
  const oldId = insertMemory(ctx.db, REPO, "outdated note");
  const newId = insertMemory(ctx.db, REPO, "updated note");

  supersede(oldId, newId);

  const row = ctx.db
    .prepare("SELECT metadata_json FROM memories WHERE rowid = ?")
    .get(oldId) as { metadata_json: string };
  const meta = JSON.parse(row.metadata_json) as {
    changelog?: Array<{ action: string; superseded_by?: number }>;
  };

  const entry = meta.changelog?.find((e) => e.action === "superseded");
  assert.ok(entry, "superseded action exists in changelog");
  assert.equal(entry?.superseded_by, newId, "superseded_by matches the target row_id");
});

// ---------- lifecycle records and preview-bound supersession ----------------

import {
  getMemoryLifecycleRecord,
  getMemoryLifecycleRecordByStableId,
  memoryLifecycleFingerprint,
  supersedeMemory,
  wouldCreateSupersedeCycle,
} from "../src/lib/memory.js";

test("getMemoryLifecycleRecord finds live and superseded rows by id and exposes lifecycle columns", () => {
  const oldId = insertMemory(ctx.db, REPO, "Old fact");
  const newId = insertMemory(ctx.db, REPO, "New fact");
  assert.equal(supersedeMemory(ctx.db, { id: oldId, supersededBy: newId }).status, "superseded");
  const record = getMemoryLifecycleRecord(ctx.db, oldId);
  assert.ok(record);
  assert.equal(record.row_id, oldId);
  assert.ok(record.valid_to !== null && record.valid_to > 0);
  assert.equal(getMemoryLifecycleRecord(ctx.db, record.id)?.row_id, oldId, "found by legacy string id too");
  assert.equal(getMemoryLifecycleRecord(ctx.db, newId)?.valid_to, null);
  assert.equal(getMemoryLifecycleRecord(ctx.db, 99999), null);
});

test("supersedeMemory with expected fingerprints refuses after either record changes and writes nothing", () => {
  const seed = () => {
    const oldId = insertMemory(ctx.db, REPO, "Old fact");
    const newId = insertMemory(ctx.db, REPO, "New fact");
    const oldRecord = getMemoryLifecycleRecord(ctx.db, oldId)!;
    const newRecord = getMemoryLifecycleRecord(ctx.db, newId)!;
    return {
      oldId,
      newId,
      oldRecord,
      newRecord,
      expected: {
        oldFingerprint: memoryLifecycleFingerprint(oldRecord),
        replacementFingerprint: memoryLifecycleFingerprint(newRecord),
        repo: REPO,
      },
    };
  };

  // Matching preview succeeds and records the replacement link.
  const ok = seed();
  const superseded = supersedeMemory(ctx.db, { id: ok.oldId, supersededBy: ok.newId, expected: ok.expected });
  assert.equal(superseded.status, "superseded");
  assert.equal(JSON.parse((ctx.db.prepare("SELECT metadata_json FROM memories WHERE rowid = ?").get(ok.oldId) as { metadata_json: string }).metadata_json).changelog[0].superseded_by, ok.newId);

  for (const target of ["old", "replacement"] as const) {
    const c = seed();
    const rowId = target === "old" ? c.oldId : c.newId;
    ctx.db.prepare("UPDATE memories SET note = ?, updated_at = updated_at + 1 WHERE rowid = ?").run("Edited after preview", rowId);
    const stale = supersedeMemory(ctx.db, { id: c.oldId, supersededBy: c.newId, expected: c.expected });
    assert.equal(stale.status, "stale", target);
    assert.match(stale.message, /changed after the preview/);
    const oldRow = ctx.db.prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?").get(c.oldId) as { valid_to: number | null; metadata_json: string };
    assert.equal(oldRow.valid_to, null, `${target} change leaves the old memory live`);
    assert.equal(oldRow.metadata_json, "{}", `${target} change writes no changelog`);
    const edges = ctx.db.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE type = 'supersedes' AND dst_id = ?").get(`id${c.oldId}`) as { n: number };
    assert.equal(edges.n, 0, "no edge is recorded on a stale refusal");
  }

  // The tool path (no expected fingerprints) keeps its previous behavior.
  const plain = seed();
  assert.equal(supersedeMemory(ctx.db, { id: plain.oldId, supersededBy: plain.newId }).status, "superseded");
});

test("wouldCreateSupersedeCycle detects direct and chained back-references", () => {
  const a = insertMemory(ctx.db, REPO, "A");
  const b = insertMemory(ctx.db, REPO, "B");
  const c = insertMemory(ctx.db, REPO, "C");
  assert.equal(wouldCreateSupersedeCycle(ctx.db, a, a), true, "self is a cycle");
  assert.equal(wouldCreateSupersedeCycle(ctx.db, a, b), false, "two live rows are not a cycle");
  assert.equal(supersedeMemory(ctx.db, { id: a, supersededBy: b }).status, "superseded");
  assert.equal(wouldCreateSupersedeCycle(ctx.db, b, a), true, "A was replaced by B, so B -> A closes it");
  assert.equal(wouldCreateSupersedeCycle(ctx.db, c, a), false, "the chain from A ends at live B and never reaches C");
  // A live row with a hand-edited back-reference is still caught.
  ctx.db.prepare("UPDATE memories SET metadata_json = ? WHERE rowid = ?").run(JSON.stringify({ changelog: [{ at: 1, action: "superseded", superseded_by: b }] }), c);
  assert.equal(wouldCreateSupersedeCycle(ctx.db, b, c), true, "C -> B closes the cycle");
  assert.equal(wouldCreateSupersedeCycle(ctx.db, c, b), false, "B does not lead back to C");
});

test("preview-bound supersession rechecks repository scope, eligibility and cycles inside the write transaction", () => {
  const oldId = insertMemory(ctx.db, REPO, "preview old");
  const newId = insertMemory(ctx.db, REPO, "preview new");
  const record = (rowId: number) => getMemoryLifecycleRecord(ctx.db, rowId)!;
  const expectedFor = () => ({
    oldFingerprint: memoryLifecycleFingerprint(record(oldId)),
    replacementFingerprint: memoryLifecycleFingerprint(record(newId)),
    repo: REPO,
  });
  const unchanged = () => {
    const oldRow = ctx.db.prepare("SELECT valid_to, metadata_json, repo FROM memories WHERE rowid = ?").get(oldId);
    assert.equal((oldRow as { valid_to: number | null }).valid_to, null, "nothing is written on refusal");
    assert.equal((oldRow as { metadata_json: string }).metadata_json, "{}");
    assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE type = 'supersedes'").get() as { n: number }).n, 0);
  };

  // Expected repository mismatch (previewed repo does not match the records).
  let result = supersedeMemory(ctx.db, { id: oldId, supersededBy: newId, expected: { ...expectedFor(), repo: "other/repo" } });
  assert.equal(result.status, "invalid_scope");
  unchanged();

  // The replacement moved out of the previewed repository after preview.
  const staleExpected = expectedFor();
  ctx.db.prepare("UPDATE memories SET repo = 'other/repo' WHERE rowid = ?").run(newId);
  result = supersedeMemory(ctx.db, { id: oldId, supersededBy: newId, expected: staleExpected });
  assert.equal(result.status, "invalid_scope");
  unchanged();
  ctx.db.prepare("UPDATE memories SET repo = ? WHERE rowid = ?").run(REPO, newId);

  // The old memory was superseded between preview and confirmation.
  const eligibleExpected = expectedFor();
  assert.equal(supersedeMemory(ctx.db, { id: oldId, supersededBy: newId }).status, "superseded");
  const afterFirst = ctx.db.prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?").get(oldId);
  result = supersedeMemory(ctx.db, { id: oldId, supersededBy: newId, expected: eligibleExpected });
  assert.equal(result.status, "not_found", "a superseded id keeps the existing not_found outcome");
  assert.match(result.message, new RegExp(`Memory ${oldId} not found\\.`));
  assert.deepEqual(ctx.db.prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?").get(oldId), afterFirst, "nothing is written");

  // A replacement whose chain reaches the old memory is refused inside the transaction.
  const a = insertMemory(ctx.db, REPO, "cycle old");
  const b = insertMemory(ctx.db, REPO, "cycle replacement");
  ctx.db.prepare("UPDATE memories SET metadata_json = ? WHERE rowid = ?").run(
    JSON.stringify({ changelog: [{ at: 1, action: "superseded", superseded_by: a }] }),
    b,
  );
  result = supersedeMemory(ctx.db, {
    id: a,
    supersededBy: b,
    expected: {
      oldFingerprint: memoryLifecycleFingerprint(record(a)),
      replacementFingerprint: memoryLifecycleFingerprint(record(b)),
      repo: REPO,
    },
  });
  assert.equal(result.status, "cycle");
  assert.equal((ctx.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(a) as { valid_to: number | null }).valid_to, null);
  assert.equal((ctx.db.prepare("SELECT metadata_json FROM memories WHERE rowid = ?").get(a) as { metadata_json: string }).metadata_json, "{}");
});

test("cycle traversal fails closed on missing, ambiguous, cyclic and over-limit chains", () => {
  const oldId = insertMemory(ctx.db, REPO, "old root");
  const withMetadata = (note: string, metadata: string) => {
    const id = insertMemory(ctx.db, REPO, note);
    ctx.db.prepare("UPDATE memories SET metadata_json = ? WHERE rowid = ?").run(metadata, id);
    return id;
  };
  assert.equal(
    wouldCreateSupersedeCycle(ctx.db, oldId, withMetadata("missing", JSON.stringify({ changelog: [{ action: "superseded", superseded_by: 987654 }] }))),
    true,
    "a missing chain record fails closed",
  );
  for (const [name, metadata] of [
    ["malformed JSON", "{not-json"],
    ["non-array changelog", JSON.stringify({ changelog: "nope" })],
    ["non-object entry", JSON.stringify({ changelog: ["bad"] })],
    ["non-numeric link", JSON.stringify({ changelog: [{ action: "superseded", superseded_by: "x" }] })],
  ] as const) {
    assert.equal(wouldCreateSupersedeCycle(ctx.db, oldId, withMetadata(name, metadata)), true, name);
  }
  const loopA = insertMemory(ctx.db, REPO, "loop a");
  const loopB = insertMemory(ctx.db, REPO, "loop b");
  ctx.db.prepare("UPDATE memories SET metadata_json = ? WHERE rowid = ?").run(JSON.stringify({ changelog: [{ action: "superseded", superseded_by: loopB }] }), loopA);
  ctx.db.prepare("UPDATE memories SET metadata_json = ? WHERE rowid = ?").run(JSON.stringify({ changelog: [{ action: "superseded", superseded_by: loopA }] }), loopB);
  assert.equal(wouldCreateSupersedeCycle(ctx.db, oldId, loopA), true, "a loop among other records fails closed");

  const chain: number[] = [];
  for (let i = 0; i < 66; i += 1) chain.push(insertMemory(ctx.db, REPO, `chain ${i}`));
  for (let i = 0; i < 65; i += 1) {
    ctx.db.prepare("UPDATE memories SET metadata_json = ? WHERE rowid = ?").run(
      JSON.stringify({ changelog: [{ action: "superseded", superseded_by: chain[i + 1] }] }),
      chain[i],
    );
  }
  assert.equal(wouldCreateSupersedeCycle(ctx.db, oldId, chain[0]), true, "an over-limit chain fails closed");

  const live = insertMemory(ctx.db, REPO, "live end");
  assert.equal(wouldCreateSupersedeCycle(ctx.db, oldId, live), false, "an acyclic live replacement is allowed");
  const retired = withMetadata("retired end", JSON.stringify({ changelog: [{ action: "superseded" }] }));
  assert.equal(wouldCreateSupersedeCycle(ctx.db, oldId, retired), false, "a retirement without replacement ends the chain");
});

test("non-preview supersession outcomes stay compatible for repeated actions and missing replacements", () => {
  const oldId = insertMemory(ctx.db, REPO, "compat old");
  const newId = insertMemory(ctx.db, REPO, "compat new");

  const missingReplacement = supersedeMemory(ctx.db, { id: oldId, supersededBy: 999999 });
  assert.equal(missingReplacement.status, "replacement_not_found");
  assert.match(missingReplacement.message, /Memory 999999 not found\./);
  const missingOld = supersedeMemory(ctx.db, { id: 888888 });
  assert.equal(missingOld.status, "not_found");
  assert.match(missingOld.message, /Memory 888888 not found\./);
  assert.equal((ctx.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(oldId) as { valid_to: number | null }).valid_to, null);

  const first = supersedeMemory(ctx.db, { id: oldId, supersededBy: newId });
  assert.equal(first.status, "superseded");
  assert.equal(first.rowId, oldId);
  const rowBefore = ctx.db.prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?").get(oldId) as { valid_to: number; metadata_json: string };

  const repeat = supersedeMemory(ctx.db, { id: oldId, supersededBy: newId });
  assert.equal(repeat.status, "not_found", "a superseded id is reported not found, as before");
  assert.match(repeat.message, new RegExp(`Memory ${oldId} not found\\.`));
  const rowsAfter = ctx.db.prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?").get(oldId) as { valid_to: number; metadata_json: string };
  assert.deepEqual(rowsAfter, rowBefore, "repeating writes nothing");
  assert.equal(JSON.parse(rowsAfter.metadata_json).changelog.length, 1, "no duplicate changelog entry");
  assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE type = 'supersedes'").get() as { n: number }).n, 1, "no duplicate edge");
});

test("preview-bound retirement binds only the previewed record and refuses mismatched or changed bindings", () => {
  const oldId = insertMemory(ctx.db, REPO, "retire-bound old");
  const otherId = insertMemory(ctx.db, REPO, "retire-bound other");
  const record = (rowId: number) => getMemoryLifecycleRecord(ctx.db, rowId)!;
  const expected = () => ({ oldFingerprint: memoryLifecycleFingerprint(record(oldId)), repo: REPO });
  const live = () => (ctx.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(oldId) as { valid_to: number | null }).valid_to === null;

  // A caller promising a replacement fingerprint but retiring without one is refused.
  let result = supersedeMemory(ctx.db, {
    id: oldId,
    expected: { ...expected(), replacementFingerprint: memoryLifecycleFingerprint(record(otherId)) },
  });
  assert.equal(result.status, "stale");
  assert.ok(live());

  // A caller retiring with a replacement but no replacement fingerprint is refused.
  result = supersedeMemory(ctx.db, { id: oldId, supersededBy: otherId, expected: expected() });
  assert.equal(result.status, "stale");
  assert.ok(live());

  // Repository mismatch and later edits are refused with no write.
  result = supersedeMemory(ctx.db, { id: oldId, expected: { ...expected(), repo: "other/repo" } });
  assert.equal(result.status, "invalid_scope");
  assert.ok(live());
  const staleExpected = expected();
  ctx.db.prepare("UPDATE memories SET note = ? WHERE rowid = ?").run("edited after preview", oldId);
  result = supersedeMemory(ctx.db, { id: oldId, expected: staleExpected });
  assert.equal(result.status, "stale");
  assert.ok(live());

  // Matching binding retires without a replacement and records no edge.
  result = supersedeMemory(ctx.db, { id: oldId, expected: expected() });
  assert.equal(result.status, "superseded");
  const row = ctx.db.prepare("SELECT valid_to, metadata_json FROM memories WHERE rowid = ?").get(oldId) as { valid_to: number; metadata_json: string };
  assert.ok(row.valid_to > 0);
  const entry = JSON.parse(row.metadata_json).changelog.at(-1) as Record<string, unknown>;
  assert.equal(entry.action, "superseded");
  assert.equal("superseded_by" in entry, false);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE type = 'supersedes'").get() as { n: number }).n, 0);
});

test("supersedeMemory records the stable replacement id alongside the historical row id", () => {
  const oldId = insertMemory(ctx.db, REPO, "stable-ref old");
  const newId = insertMemory(ctx.db, REPO, "stable-ref new");
  const replacement = getMemoryLifecycleRecord(ctx.db, newId)!;
  const result = supersedeMemory(ctx.db, { id: oldId, supersededBy: newId });
  assert.equal(result.status, "superseded");
  const entry = JSON.parse(
    (ctx.db.prepare("SELECT metadata_json FROM memories WHERE rowid = ?").get(oldId) as { metadata_json: string }).metadata_json,
  ).changelog.at(-1) as Record<string, unknown>;
  assert.equal(entry.superseded_by, newId);
  assert.equal(entry.superseded_by_id, replacement.id);
  assert.equal(getMemoryLifecycleRecordByStableId(ctx.db, replacement.id)?.row_id, newId);
  assert.equal(getMemoryLifecycleRecordByStableId(ctx.db, "missing-stable-id"), null);
});
