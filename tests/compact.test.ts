import assert from "node:assert/strict";
import { test } from "node:test";
import { compactMemories, formatCompactReport } from "../src/lib/compact.js";
import { searchFts } from "../src/lib/fts.js";
import { createTestDb, insertMemory } from "./helpers.js";

function count(db: import("better-sqlite3").Database, where = "1 = 1"): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE ${where}`).get() as { n: number }).n;
}

test("compactMemories removes exact duplicates per repo and keeps the pinned one", () => {
  const ctx = createTestDb();
  try {
    insertMemory(ctx.db, "a/one", "Run the linter before commit", { updatedAt: 10 });
    const pinned = insertMemory(ctx.db, "a/one", "Run the linter before commit.", { updatedAt: 5, pinned: true });
    insertMemory(ctx.db, "a/one", "Run the linter before commit!", { updatedAt: 20 });
    insertMemory(ctx.db, "b/two", "Run the linter before commit", { updatedAt: 1 });
    insertMemory(ctx.db, "a/one", "Something else entirely", { updatedAt: 1 });

    const report = compactMemories(ctx.db);

    assert.equal(report.duplicatesRemoved, 2);
    assert.deepEqual(report.duplicatesByRepo, [{ repo: "a/one", removed: 2 }]);
    assert.equal(report.entriesBefore, 5);
    assert.equal(report.entriesAfter, 3);
    assert.equal(count(ctx.db, "repo = 'a/one'"), 2);
    assert.equal(count(ctx.db, "repo = 'b/two'"), 1, "other repos are not merged into");
    const survivor = ctx.db.prepare("SELECT rowid AS r, metadata_json FROM memories WHERE note_normalized = ? AND repo = 'a/one'").get(
      "run the linter before commit",
    ) as { r: number; metadata_json: string } | undefined;
    assert.equal(survivor?.r, pinned);
    assert.equal((JSON.parse(survivor!.metadata_json).changelog as unknown[]).length, 2);
  } finally {
    ctx.cleanup();
  }
});

test("compactMemories does not merge the same text under different types", () => {
  const ctx = createTestDb();
  try {
    insertMemory(ctx.db, "r", "Retry on 429", { type: "convention" });
    insertMemory(ctx.db, "r", "Retry on 429", { type: "bug_fix" });
    assert.equal(compactMemories(ctx.db).duplicatesRemoved, 0);
    assert.equal(count(ctx.db), 2);
  } finally {
    ctx.cleanup();
  }
});

test("compactMemories is idempotent", () => {
  const ctx = createTestDb();
  try {
    insertMemory(ctx.db, "r", "same note");
    insertMemory(ctx.db, "r", "same note");
    assert.equal(compactMemories(ctx.db).duplicatesRemoved, 1);
    const second = compactMemories(ctx.db);
    assert.equal(second.duplicatesRemoved, 0);
    assert.equal(second.entriesBefore, second.entriesAfter);
  } finally {
    ctx.cleanup();
  }
});

test("dry run reports the same numbers but changes nothing", () => {
  const ctx = createTestDb();
  try {
    insertMemory(ctx.db, "r", "same note");
    insertMemory(ctx.db, "r", "same note");
    insertMemory(ctx.db, "r", "old fact");
    ctx.db.prepare("UPDATE memories SET valid_to = 5 WHERE note = 'old fact'").run();

    const dry = compactMemories(ctx.db, { dryRun: true, purgeSuperseded: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.duplicatesRemoved, 1);
    assert.equal(dry.supersededPurged, 1);
    assert.equal(dry.entriesAfter, 1);
    assert.equal(dry.bytesReclaimed, 0);
    assert.equal(count(ctx.db), 3, "a dry run must not delete");

    const real = compactMemories(ctx.db, { purgeSuperseded: true });
    assert.equal(real.duplicatesRemoved, dry.duplicatesRemoved);
    assert.equal(real.supersededPurged, dry.supersededPurged);
    assert.equal(real.entriesAfter, dry.entriesAfter);
  } finally {
    ctx.cleanup();
  }
});

test("superseded memories survive unless purgeSuperseded is set", () => {
  const ctx = createTestDb();
  try {
    insertMemory(ctx.db, "r", "old fact");
    insertMemory(ctx.db, "r", "new fact");
    ctx.db.prepare("UPDATE memories SET valid_to = 5 WHERE note = 'old fact'").run();

    assert.equal(compactMemories(ctx.db).supersededPurged, 0);
    assert.equal(count(ctx.db, "valid_to IS NOT NULL"), 1);

    assert.equal(compactMemories(ctx.db, { purgeSuperseded: true }).supersededPurged, 1);
    assert.equal(count(ctx.db, "valid_to IS NOT NULL"), 0);
  } finally {
    ctx.cleanup();
  }
});

test("a duplicate is not counted against a superseded twin", () => {
  const ctx = createTestDb();
  try {
    insertMemory(ctx.db, "r", "same note");
    insertMemory(ctx.db, "r", "same note");
    ctx.db.prepare("UPDATE memories SET valid_to = 5 WHERE rowid = 1").run();
    assert.equal(compactMemories(ctx.db).duplicatesRemoved, 0, "only live rows are duplicates");
  } finally {
    ctx.cleanup();
  }
});

test("search keeps working after compaction and the FTS index matches the table", () => {
  const ctx = createTestDb();
  try {
    insertMemory(ctx.db, "r", "alert channel is #oncall");
    insertMemory(ctx.db, "r", "alert channel is #oncall");
    insertMemory(ctx.db, "r", "deploys go out on friday");
    compactMemories(ctx.db, { purgeSuperseded: true });

    const hits = searchFts(ctx.db, "alert channel", { repo: "r", limit: 5 }).rows;
    assert.equal(hits.length, 1);
    assert.equal(hits[0].note, "alert channel is #oncall");
    assert.doesNotThrow(() => ctx.db.prepare("INSERT INTO memories_fts(memories_fts) VALUES ('integrity-check')").run());
  } finally {
    ctx.cleanup();
  }
});

test("bytes are measured from the database file and never go negative", () => {
  const ctx = createTestDb();
  try {
    for (let i = 0; i < 200; i += 1) insertMemory(ctx.db, "r", "same note");
    const report = compactMemories(ctx.db);
    assert.equal(report.duplicatesRemoved, 199);
    assert.ok(report.bytesBefore > 0);
    assert.ok(report.bytesAfter > 0);
    assert.ok(report.bytesReclaimed >= 0);
    assert.equal(report.bytesReclaimed, Math.max(0, report.bytesBefore - report.bytesAfter));
  } finally {
    ctx.cleanup();
  }
});

test("formatCompactReport labels a dry run and a real run differently", () => {
  const ctx = createTestDb();
  try {
    insertMemory(ctx.db, "r", "same note");
    insertMemory(ctx.db, "r", "same note");
    const dry = formatCompactReport(compactMemories(ctx.db, { dryRun: true })).join("\n");
    assert.match(dry, /^Dry run: nothing was changed\./);
    assert.match(dry, /that would be removed: 1/);
    assert.match(dry, /unchanged on a dry run/);
    const real = formatCompactReport(compactMemories(ctx.db)).join("\n");
    assert.match(real, /^Compaction complete\./);
    assert.match(real, /Entries: 2 -> 1/);
    assert.match(real, /reclaimed/);
  } finally {
    ctx.cleanup();
  }
});
