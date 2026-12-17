import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import {
  approvePendingProposal,
  rejectPendingProposal,
  submitPendingProposal,
} from "../src/lib/proposals.js";
import { createTestDb, insertMemory } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stored(
  ctx: ReturnType<typeof createTestDb>,
  repo: string,
  note: string,
) {
  const result = submitPendingProposal(
    ctx.db,
    { note },
    { repo, sourceClient: "codex" },
  );
  assert.equal(result.status, "stored");
  if (result.status !== "stored") throw new Error(result.status === "rejected" ? result.message : "not stored");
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

test("real CLI proposal history lists each decision state newest-first and keeps stale references read-only", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const duplicateLive = insertMemory(ctx.db, "proj", "Existing live duplicate history note.", {
      updatedAt: 50,
    });
    const duplicateLiveId = (
      ctx.db.prepare("SELECT id FROM memories WHERE rowid = ?").get(duplicateLive) as { id: string }
    ).id;
    insertMemory(ctx.db, "other/repo", "Other repo scope anchor.", { updatedAt: 60 });

    const approvedProposal = stored(
      ctx,
      "proj",
      "Approved history note APPROVED_HISTORY_MARKER.",
    );
    const rejectedProposal = stored(
      ctx,
      "proj",
      "Rejected history note REJECTED_HISTORY_MARKER.",
    );
    const duplicateProposal = stored(
      ctx,
      "proj",
      "Existing live duplicate history note.",
    );
    const pendingProposal = stored(
      ctx,
      "proj",
      "Pending history note PENDING_HISTORY_MARKER.",
    );
    const otherProposal = stored(
      ctx,
      "other/repo",
      "Other repo history note OTHER_HISTORY_MARKER.",
    );

    const approvedResult = approvePendingProposal(ctx.db, "proj", approvedProposal.id, project);
    assert.equal(approvedResult.status, "approved");
    if (approvedResult.status !== "approved") throw new Error("approval failed");
    assert.equal(rejectPendingProposal(ctx.db, "proj", rejectedProposal.id).status, "rejected");
    const duplicateResult = approvePendingProposal(ctx.db, "proj", duplicateProposal.id, project);
    assert.equal(duplicateResult.status, "duplicate");
    if (duplicateResult.status !== "duplicate") throw new Error("duplicate decision failed");
    assert.equal(duplicateResult.memoryRowId, duplicateLive);
    assert.equal(duplicateResult.memoryId, duplicateLiveId);
    assert.equal(rejectPendingProposal(ctx.db, "other/repo", otherProposal.id).status, "rejected");

    const setDecidedAt = ctx.db.prepare("UPDATE memory_proposals SET decided_at = ? WHERE id = ?");
    setDecidedAt.run(1_700_000_000 + 172_800, approvedProposal.id);
    setDecidedAt.run(1_700_000_000 + 43_200, rejectedProposal.id);
    setDecidedAt.run(1_700_000_000 + 43_200, duplicateProposal.id);
    setDecidedAt.run(1_700_000_000 + 259_200, otherProposal.id);

    ctx.db.prepare("DELETE FROM memories WHERE rowid = ?").run(approvedResult.memoryRowId);
    assert.equal(
      ctx.db.prepare("SELECT 1 FROM memories WHERE rowid = ?").get(approvedResult.memoryRowId),
      undefined,
      "the approved memory is stale before reading history",
    );

    const snapshot = () => ({
      memories: ctx.db
        .prepare(
          "SELECT rowid, repo, access_count, last_accessed_at, updated_at, note, valid_to FROM memories ORDER BY rowid",
        )
        .all(),
      proposals: ctx.db
        .prepare(
          "SELECT id, repo, status, decided_at, memory_row_id, memory_id, note FROM memory_proposals ORDER BY rowid",
        )
        .all(),
    });
    const before = snapshot();

    const history = inspect(ctx, project, "proposal-history\nquit\n");
    assert.equal(history.status, 0, history.stderr);
    assert.match(history.stdout, /status\s+decided\s+id\s+memory\s+note/);
    const lines = history.stdout.split(/\r?\n/);
    const approvedLine = lines.find((line) => line.includes(approvedProposal.id));
    const rejectedLine = lines.find((line) => line.includes(rejectedProposal.id));
    const duplicateLine = lines.find((line) => line.includes(duplicateProposal.id));
    assert.ok(approvedLine && rejectedLine && duplicateLine, history.stdout);
    assert.match(
      approvedLine,
      new RegExp(
        `^approved\\s+2023-11-16\\s+${escapeRegExp(approvedProposal.id)}\\s+` +
          `${approvedResult.memoryRowId} \\(legacy: ${escapeRegExp(approvedResult.memoryId)}\\)\\s+` +
          "Approved history note APPROVED_HISTORY_MARKER\\.$",
      ),
    );
    assert.match(
      duplicateLine,
      new RegExp(
        `^duplicate\\s+2023-11-15\\s+${escapeRegExp(duplicateProposal.id)}\\s+` +
          `${duplicateLive} \\(legacy: ${escapeRegExp(duplicateLiveId)}\\)\\s+` +
          "Existing live duplicate history note\\.$",
      ),
    );
    assert.match(
      rejectedLine,
      new RegExp(
        `^rejected\\s+2023-11-15\\s+${escapeRegExp(rejectedProposal.id)}\\s+-\\s+` +
          "Rejected history note REJECTED_HISTORY_MARKER\\.$",
      ),
    );
    assert.ok(
      history.stdout.indexOf(approvedProposal.id) < history.stdout.indexOf(duplicateProposal.id),
      "newest decision comes first",
    );
    assert.ok(
      history.stdout.indexOf(duplicateProposal.id) < history.stdout.indexOf(rejectedProposal.id),
      "deterministic tie-break keeps the later record first",
    );
    assert.doesNotMatch(history.stdout, /PENDING_HISTORY_MARKER/);
    assert.doesNotMatch(history.stdout, new RegExp(escapeRegExp(pendingProposal.id)));
    assert.doesNotMatch(history.stdout, /OTHER_HISTORY_MARKER/);
    assert.doesNotMatch(history.stdout, new RegExp(escapeRegExp(otherProposal.id)));
    assert.match(history.stdout, /Memory IDs are historical references/);
    assert.match(history.stdout, /deleted or superseded/);
    assert.match(history.stdout, /Use `proposal <id>` for full details\./);

    const limited = inspect(ctx, project, "proposal-history 2\nquit\n");
    assert.equal(limited.status, 0, limited.stderr);
    assert.match(limited.stdout, new RegExp(escapeRegExp(approvedProposal.id)));
    assert.match(limited.stdout, new RegExp(escapeRegExp(duplicateProposal.id)));
    assert.doesNotMatch(limited.stdout, new RegExp(escapeRegExp(rejectedProposal.id)));

    const invalid = inspect(ctx, project, "proposal-history 0\nquit\n");
    assert.equal(invalid.status, 0, invalid.stderr);
    assert.match(invalid.stdout, /Expected a positive whole number/);

    const allScope = inspect(ctx, project, "repo all\nproposal-history\nquit\n");
    assert.equal(allScope.status, 0, allScope.stderr);
    assert.match(allScope.stdout, /Proposal history needs one repo\. Run `repo <key>` first/);
    assert.doesNotMatch(allScope.stdout, /APPROVED_HISTORY_MARKER/);

    const otherScope = inspect(ctx, project, "repo other/repo\nproposal-history\nquit\n");
    assert.equal(otherScope.status, 0, otherScope.stderr);
    assert.match(otherScope.stdout, new RegExp(escapeRegExp(otherProposal.id)));
    assert.match(otherScope.stdout, /OTHER_HISTORY_MARKER/);
    assert.doesNotMatch(otherScope.stdout, /APPROVED_HISTORY_MARKER/);
    assert.doesNotMatch(otherScope.stdout, new RegExp(escapeRegExp(approvedProposal.id)));

    const after = snapshot();
    assert.deepEqual(after, before, "reading history changes neither memories nor proposals");
    assert.equal(
      (ctx.db.prepare("SELECT COALESCE(SUM(access_count), 0) AS n FROM memories").get() as { n: number }).n,
      0,
      "reading history does not increment access counts",
    );
  } finally {
    ctx.cleanup();
  }
});

test("real CLI proposal history reports empty history for a repository with only pending or live rows", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    insertMemory(ctx.db, "proj", "Live memory establishes repository scope.", { updatedAt: 10 });
    stored(ctx, "proj", "Still pending proposal EMPTY_HISTORY_PENDING_MARKER.");
    const result = inspect(ctx, project, "proposal-history\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /No proposal history in proj\./);
    assert.doesNotMatch(result.stdout, /status\s+decided/);
    assert.doesNotMatch(result.stdout, /EMPTY_HISTORY_PENDING_MARKER/);
    const help = inspect(ctx, project, "help\nquit\n");
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /proposal-history \[n\]/);
  } finally {
    ctx.cleanup();
  }
});

test("real CLI proposal history neutralizes terminal controls in previews and recorded memory links", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    insertMemory(ctx.db, "proj", "Scope anchor for controls.", { updatedAt: 10 });
    ctx.db
      .prepare(
        `INSERT INTO memory_proposals
          (id, repo, note, type, tags, source_client, created_at, dedupe_key, status, decided_at, memory_row_id, memory_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`,
      )
      .run(
        "history-controls",
        "proj",
        "History \u001b[31mRED\tTab\r\nSecond line",
        "convention",
        "[]",
        "codex",
        100,
        "history-controls-key",
        1_700_000_000,
        42,
        "legacy\u001b[0m",
      );
    const result = inspect(ctx, project, "proposal-history\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /\u001b/);
    assert.match(result.stdout, /History \?\[31mRED Tab Second line/);
    assert.match(result.stdout, /42 \(legacy: legacy\?\[0m\)/);
    assert.doesNotMatch(result.stdout, /\nSecond line/);
  } finally {
    ctx.cleanup();
  }
});
