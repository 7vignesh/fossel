import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { supersedeMemory } from "../src/lib/memory.js";
import {
  approvePendingProposal,
  rejectPendingProposal,
  submitPendingProposal,
} from "../src/lib/proposals.js";
import { createTestDb, insertMemory, repoKey } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stored(
  ctx: ReturnType<typeof createTestDb>,
  repo: string,
  note: string,
  sourceClient = "codex",
) {
  const result = submitPendingProposal(
    ctx.db,
    { note },
    { repo, sourceClient },
  );
  assert.equal(result.status, "stored");
  if (result.status !== "stored") {
    throw new Error(result.status === "rejected" ? result.message : "not stored");
  }
  return result.proposal;
}

function inspect(
  ctx: ReturnType<typeof createTestDb>,
  project: string,
  input: string,
) {
  return spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
    cwd: project,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: ctx.dir,
      USERPROFILE: ctx.dir,
      FOSSEL_DB_PATH: ctx.path,
      FOSSEL_NO_UPDATE_NOTICE: "1",
    },
  });
}

function stableMemoryId(ctx: ReturnType<typeof createTestDb>, rowId: number): string {
  return (
    ctx.db.prepare("SELECT id FROM memories WHERE rowid = ?").get(rowId) as { id: string }
  ).id;
}

test("real CLI proposal detail labels live, superseded and missing memory references read-only", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);

    const liveProposal = stored(
      ctx,
      key,
      "Approved live reference LIVE_STATUS_MARKER.",
    );
    const liveResult = approvePendingProposal(ctx.db, key, liveProposal.id, project);
    assert.equal(liveResult.status, "approved");
    if (liveResult.status !== "approved") throw new Error("live approval failed");

    const duplicateTarget = insertMemory(
      ctx.db,
      key,
      "Duplicate status target DUP_STATUS_MARKER.",
    );
    const duplicateTargetId = stableMemoryId(ctx, duplicateTarget);
    const duplicateProposal = stored(
      ctx,
      key,
      "Duplicate status target DUP_STATUS_MARKER.",
      "cursor",
    );
    const duplicateResult = approvePendingProposal(
      ctx.db,
      key,
      duplicateProposal.id,
      project,
    );
    assert.equal(duplicateResult.status, "duplicate");
    if (duplicateResult.status !== "duplicate") throw new Error("duplicate decision failed");
    assert.equal(duplicateResult.memoryRowId, duplicateTarget);
    assert.equal(duplicateResult.memoryId, duplicateTargetId);

    const supersededProposal = stored(
      ctx,
      key,
      "Approved superseded reference SUPERSEDED_STATUS_MARKER.",
    );
    const supersededResult = approvePendingProposal(
      ctx.db,
      key,
      supersededProposal.id,
      project,
    );
    assert.equal(supersededResult.status, "approved");
    if (supersededResult.status !== "approved") throw new Error("superseded approval failed");
    const superseded = supersedeMemory(ctx.db, {
      id: supersededResult.memoryId,
      now: 1_700_000_000,
    });
    assert.equal(superseded.status, "superseded");

    const missingProposal = stored(
      ctx,
      key,
      "Approved missing reference MISSING_STATUS_MARKER.",
    );
    const missingResult = approvePendingProposal(
      ctx.db,
      key,
      missingProposal.id,
      project,
    );
    assert.equal(missingResult.status, "approved");
    if (missingResult.status !== "approved") throw new Error("missing approval failed");
    ctx.db.prepare("DELETE FROM memories WHERE rowid = ?").run(missingResult.memoryRowId);

    const pendingProposal = stored(
      ctx,
      key,
      "Pending unchanged proposal PENDING_STATUS_UNCHANGED.",
    );
    const rejectedProposal = stored(
      ctx,
      key,
      "Rejected unchanged proposal REJECTED_STATUS_UNCHANGED.",
    );
    assert.equal(rejectPendingProposal(ctx.db, key, rejectedProposal.id).status, "rejected");

    const snapshot = () => ({
      memories: ctx.db
        .prepare(
          "SELECT rowid, id, repo, access_count, last_accessed_at, updated_at, valid_to, note FROM memories ORDER BY rowid",
        )
        .all(),
      proposals: ctx.db
        .prepare(
          "SELECT id, repo, status, decided_at, memory_row_id, memory_id, note, source_client FROM memory_proposals ORDER BY rowid",
        )
        .all(),
    });
    const before = snapshot();

    const liveOut = inspect(
      ctx,
      project,
      `proposal ${liveProposal.id}\nshow ${liveResult.memoryRowId}\nquit\n`,
    );
    assert.equal(liveOut.status, 0, liveOut.stderr);
    assert.match(
      liveOut.stdout,
      new RegExp(
        `Memory:\\s+${liveResult.memoryRowId} \\(legacy: ${escapeRegExp(liveResult.memoryId)}\\) - live; ` +
          `open with \`show ${liveResult.memoryRowId}\``,
      ),
    );
    assert.match(liveOut.stdout, /Approved live reference LIVE_STATUS_MARKER\./);

    const duplicateOut = inspect(ctx, project, `proposal ${duplicateProposal.id}\nquit\n`);
    assert.equal(duplicateOut.status, 0, duplicateOut.stderr);
    assert.match(
      duplicateOut.stdout,
      new RegExp(
        `Memory:\\s+${duplicateTarget} \\(legacy: ${escapeRegExp(duplicateTargetId)}\\) - live; ` +
          `open with \`show ${duplicateTarget}\``,
      ),
    );

    const supersededOut = inspect(
      ctx,
      project,
      `proposal ${supersededProposal.id}\nquit\n`,
    );
    assert.equal(supersededOut.status, 0, supersededOut.stderr);
    assert.match(
      supersededOut.stdout,
      new RegExp(
        `Memory:\\s+${supersededResult.memoryRowId} \\(legacy: ${escapeRegExp(supersededResult.memoryId)}\\) - superseded`,
      ),
    );
    assert.doesNotMatch(supersededOut.stdout, /open with `show/);
    assert.doesNotMatch(supersededOut.stdout, new RegExp(`show ${supersededResult.memoryRowId}`));

    const missingOut = inspect(
      ctx,
      project,
      `proposal ${missingProposal.id}\nquit\n`,
    );
    assert.equal(missingOut.status, 0, missingOut.stderr);
    assert.match(
      missingOut.stdout,
      new RegExp(
        `Memory:\\s+${missingResult.memoryRowId} \\(legacy: ${escapeRegExp(missingResult.memoryId)}\\) - missing`,
      ),
    );
    assert.doesNotMatch(missingOut.stdout, /open with `show/);
    assert.doesNotMatch(missingOut.stdout, new RegExp(`show ${missingResult.memoryRowId}`));

    const pendingOut = inspect(ctx, project, `proposal ${pendingProposal.id}\nquit\n`);
    assert.equal(pendingOut.status, 0, pendingOut.stderr);
    assert.match(pendingOut.stdout, /Memory:\s+-\s*$/m);
    assert.doesNotMatch(pendingOut.stdout, /- (live|superseded|missing)/);
    assert.doesNotMatch(pendingOut.stdout, /open with `show/);

    const rejectedOut = inspect(ctx, project, `proposal ${rejectedProposal.id}\nquit\n`);
    assert.equal(rejectedOut.status, 0, rejectedOut.stderr);
    assert.match(rejectedOut.stdout, /Memory:\s+-\s*$/m);
    assert.doesNotMatch(rejectedOut.stdout, /- (live|superseded|missing)/);
    assert.doesNotMatch(rejectedOut.stdout, /open with `show/);

    assert.deepEqual(snapshot(), before, "reading proposal detail is read-only");
    assert.equal(
      (ctx.db.prepare("SELECT COALESCE(SUM(access_count), 0) AS n FROM memories").get() as { n: number }).n,
      0,
      "reading proposal detail does not increment access counts",
    );
  } finally {
    ctx.cleanup();
  }
});

test("real CLI proposal detail hides reused row ids and cross-repo memory references", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);

    const reusedProposal = stored(
      ctx,
      key,
      "Approved before row reuse STALE_REUSE_OLD.",
    );
    const reusedResult = approvePendingProposal(
      ctx.db,
      key,
      reusedProposal.id,
      project,
    );
    assert.equal(reusedResult.status, "approved");
    if (reusedResult.status !== "approved") throw new Error("reuse approval failed");
    const oldRowId = reusedResult.memoryRowId;
    const oldMemoryId = reusedResult.memoryId;
    ctx.db.prepare("DELETE FROM memories WHERE rowid = ?").run(oldRowId);
    const replacementRowId = insertMemory(
      ctx.db,
      key,
      "Replacement live memory STALE_REUSE_NEW.",
    );
    assert.equal(replacementRowId, oldRowId, "SQLite reuses the deleted row id for this fixture");
    assert.notEqual(stableMemoryId(ctx, replacementRowId), oldMemoryId);

    const reusedOut = inspect(ctx, project, `proposal ${reusedProposal.id}\nquit\n`);
    assert.equal(reusedOut.status, 0, reusedOut.stderr);
    assert.match(
      reusedOut.stdout,
      new RegExp(
        `Memory:\\s+${oldRowId} \\(legacy: ${escapeRegExp(oldMemoryId)}\\) - missing`,
      ),
    );
    assert.doesNotMatch(reusedOut.stdout, /open with `show/);
    assert.doesNotMatch(reusedOut.stdout, /STALE_REUSE_NEW/);

    const otherRow = insertMemory(
      ctx.db,
      "other/repo",
      "Cross repo live memory CROSS_MEMORY_NOTE.",
    );
    const otherId = stableMemoryId(ctx, otherRow);
    ctx.db
      .prepare(
        `INSERT INTO memory_proposals
          (id, repo, note, type, tags, source_client, created_at, dedupe_key, status, decided_at, memory_row_id, memory_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`,
      )
      .run(
        "cross-status-proposal",
        key,
        "Cross repo proposal history CROSS_PROPOSAL_NOTE.",
        "general",
        "[]",
        "codex",
        100,
        "cross-status-key",
        1_700_000_000,
        otherRow,
        otherId,
      );
    const crossOut = inspect(ctx, project, `proposal cross-status-proposal\nquit\n`);
    assert.equal(crossOut.status, 0, crossOut.stderr);
    assert.match(
      crossOut.stdout,
      new RegExp(
        `Memory:\\s+${otherRow} \\(legacy: ${escapeRegExp(otherId)}\\) - missing`,
      ),
    );
    assert.doesNotMatch(crossOut.stdout, /open with `show/);
    assert.doesNotMatch(crossOut.stdout, /CROSS_MEMORY_NOTE/);
  } finally {
    ctx.cleanup();
  }
});
