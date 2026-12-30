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
    const key = repoKey(project);
    const duplicateLive = insertMemory(ctx.db, key, "Existing live duplicate history note.", {
      updatedAt: 50,
    });
    const duplicateLiveId = (
      ctx.db.prepare("SELECT id FROM memories WHERE rowid = ?").get(duplicateLive) as { id: string }
    ).id;
    insertMemory(ctx.db, "other/repo", "Other repo scope anchor.", { updatedAt: 60 });

    const approvedProposal = stored(
      ctx,
      key,
      "Approved history note APPROVED_HISTORY_MARKER.",
    );
    const rejectedProposal = stored(
      ctx,
      key,
      "Rejected history note REJECTED_HISTORY_MARKER.",
    );
    const duplicateProposal = stored(
      ctx,
      key,
      "Existing live duplicate history note.",
    );
    const pendingProposal = stored(
      ctx,
      key,
      "Pending history note PENDING_HISTORY_MARKER.",
    );
    const otherProposal = stored(
      ctx,
      "other/repo",
      "Other repo history note OTHER_HISTORY_MARKER.",
    );

    const approvedResult = approvePendingProposal(ctx.db, key, approvedProposal.id, project);
    assert.equal(approvedResult.status, "approved");
    if (approvedResult.status !== "approved") throw new Error("approval failed");
    assert.equal(rejectPendingProposal(ctx.db, key, rejectedProposal.id).status, "rejected");
    const duplicateResult = approvePendingProposal(ctx.db, key, duplicateProposal.id, project);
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
    const key = repoKey(project);
    insertMemory(ctx.db, key, "Live memory establishes repository scope.", { updatedAt: 10 });
    stored(ctx, key, "Still pending proposal EMPTY_HISTORY_PENDING_MARKER.");
    const result = inspect(ctx, project, "proposal-history\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /No proposal history in proj~[0-9a-f]{12}\./);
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
    const key = repoKey(project);
    insertMemory(ctx.db, key, "Scope anchor for controls.", { updatedAt: 10 });
    ctx.db
      .prepare(
        `INSERT INTO memory_proposals
          (id, repo, note, type, tags, source_client, created_at, dedupe_key, status, decided_at, memory_row_id, memory_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`,
      )
      .run(
        "history-controls",
        key,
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

test("real CLI proposal-history filters each status and validates filtered input", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);
    insertMemory(ctx.db, key, "Filter duplicate target FILTER_DUPLICATE_TARGET.");
    insertMemory(ctx.db, "other/repo", "Other repo anchor for filtered no-match.", {
      updatedAt: 20,
    });

    const approvedProposal = stored(ctx, key, "Filter approved decision FILTER_APPROVED.");
    const rejectedProposal = stored(ctx, key, "Filter rejected decision FILTER_REJECTED.");
    const duplicateProposal = stored(
      ctx,
      key,
      "Filter duplicate target FILTER_DUPLICATE_TARGET.",
    );
    const pendingProposal = stored(ctx, key, "Filter pending decision FILTER_PENDING.");

    assert.equal(
      approvePendingProposal(ctx.db, key, approvedProposal.id, project).status,
      "approved",
    );
    assert.equal(rejectPendingProposal(ctx.db, key, rejectedProposal.id).status, "rejected");
    assert.equal(
      approvePendingProposal(ctx.db, key, duplicateProposal.id, project).status,
      "duplicate",
    );
    const setDecidedAt = ctx.db.prepare("UPDATE memory_proposals SET decided_at = ? WHERE id = ?");
    setDecidedAt.run(1_700_000_300, approvedProposal.id);
    setDecidedAt.run(1_700_000_200, rejectedProposal.id);
    setDecidedAt.run(1_700_000_100, duplicateProposal.id);

    const snapshot = () => ({
      memories: ctx.db
        .prepare("SELECT rowid, repo, access_count, last_accessed_at, updated_at, note FROM memories ORDER BY rowid")
        .all(),
      proposals: ctx.db
        .prepare(
          "SELECT id, repo, status, decided_at, memory_row_id, memory_id, note FROM memory_proposals ORDER BY rowid",
        )
        .all(),
    });
    const before = snapshot();

    const unfiltered = inspect(ctx, project, "proposal-history\nquit\n");
    assert.equal(unfiltered.status, 0, unfiltered.stderr);
    assert.match(unfiltered.stdout, /status\s+decided\s+id\s+memory\s+note/);
    assert.match(unfiltered.stdout, new RegExp(escapeRegExp(approvedProposal.id)));
    assert.match(unfiltered.stdout, new RegExp(escapeRegExp(rejectedProposal.id)));
    assert.match(unfiltered.stdout, new RegExp(escapeRegExp(duplicateProposal.id)));
    assert.doesNotMatch(unfiltered.stdout, new RegExp(escapeRegExp(pendingProposal.id)));
    assert.ok(
      unfiltered.stdout.indexOf(approvedProposal.id) <
        unfiltered.stdout.indexOf(rejectedProposal.id),
    );
    assert.ok(
      unfiltered.stdout.indexOf(rejectedProposal.id) <
        unfiltered.stdout.indexOf(duplicateProposal.id),
    );

    const unfilteredLimited = inspect(ctx, project, "proposal-history 2\nquit\n");
    assert.equal(unfilteredLimited.status, 0, unfilteredLimited.stderr);
    assert.match(unfilteredLimited.stdout, new RegExp(escapeRegExp(approvedProposal.id)));
    assert.match(unfilteredLimited.stdout, new RegExp(escapeRegExp(rejectedProposal.id)));
    assert.doesNotMatch(unfilteredLimited.stdout, new RegExp(escapeRegExp(duplicateProposal.id)));

    const approvedOut = inspect(ctx, project, "proposal-history --status approved\nquit\n");
    assert.equal(approvedOut.status, 0, approvedOut.stderr);
    assert.match(approvedOut.stdout, /status\s+decided\s+id\s+memory\s+note/);
    assert.match(approvedOut.stdout, new RegExp(escapeRegExp(approvedProposal.id)));
    assert.match(approvedOut.stdout, /FILTER_APPROVED/);
    assert.doesNotMatch(approvedOut.stdout, new RegExp(escapeRegExp(rejectedProposal.id)));
    assert.doesNotMatch(approvedOut.stdout, new RegExp(escapeRegExp(duplicateProposal.id)));
    assert.doesNotMatch(approvedOut.stdout, /FILTER_REJECTED|FILTER_DUPLICATE_TARGET|FILTER_PENDING/);

    const rejectedOut = inspect(ctx, project, "proposal-history --status rejected\nquit\n");
    assert.equal(rejectedOut.status, 0, rejectedOut.stderr);
    assert.match(rejectedOut.stdout, /status\s+decided\s+id\s+memory\s+note/);
    assert.match(rejectedOut.stdout, new RegExp(escapeRegExp(rejectedProposal.id)));
    assert.match(rejectedOut.stdout, /FILTER_REJECTED/);
    assert.doesNotMatch(rejectedOut.stdout, new RegExp(escapeRegExp(approvedProposal.id)));
    assert.doesNotMatch(rejectedOut.stdout, new RegExp(escapeRegExp(duplicateProposal.id)));

    const duplicateOut = inspect(ctx, project, "proposal-history --status duplicate\nquit\n");
    assert.equal(duplicateOut.status, 0, duplicateOut.stderr);
    assert.match(duplicateOut.stdout, /status\s+decided\s+id\s+memory\s+note/);
    assert.match(duplicateOut.stdout, new RegExp(escapeRegExp(duplicateProposal.id)));
    assert.match(duplicateOut.stdout, /FILTER_DUPLICATE_TARGET/);
    assert.doesNotMatch(duplicateOut.stdout, new RegExp(escapeRegExp(approvedProposal.id)));
    assert.doesNotMatch(duplicateOut.stdout, new RegExp(escapeRegExp(rejectedProposal.id)));

    const invalidStatus = inspect(ctx, project, "proposal-history --status maybe\nquit\n");
    assert.equal(invalidStatus.status, 0, invalidStatus.stderr);
    assert.match(
      invalidStatus.stdout,
      /Expected --status approved, rejected or duplicate, got "maybe"\./,
    );
    assert.doesNotMatch(invalidStatus.stdout, /status\s+decided/);

    const missingStatus = inspect(ctx, project, "proposal-history --status\nquit\n");
    assert.equal(missingStatus.status, 0, missingStatus.stderr);
    assert.match(missingStatus.stdout, /Missing value for --status/);

    const invalidLimit = inspect(
      ctx,
      project,
      "proposal-history --status approved 0\nquit\n",
    );
    assert.equal(invalidLimit.status, 0, invalidLimit.stderr);
    assert.match(invalidLimit.stdout, /Expected a positive whole number/);

    const extraArg = inspect(
      ctx,
      project,
      "proposal-history --status approved 5 extra\nquit\n",
    );
    assert.equal(extraArg.status, 0, extraArg.stderr);
    assert.match(
      extraArg.stdout,
      /Usage: proposal-history \[n\] or proposal-history --status approved\|rejected\|duplicate \[n\]\./,
    );

    const unknownOption = inspect(ctx, project, "proposal-history --bogus\nquit\n");
    assert.equal(unknownOption.status, 0, unknownOption.stderr);
    assert.match(
      unknownOption.stdout,
      /Usage: proposal-history \[n\] or proposal-history --status approved\|rejected\|duplicate \[n\]\./,
    );

    const allScope = inspect(
      ctx,
      project,
      "repo all\nproposal-history --status approved\nquit\n",
    );
    assert.equal(allScope.status, 0, allScope.stderr);
    assert.match(allScope.stdout, /Proposal history needs one repo\. Run `repo <key>` first/);
    assert.doesNotMatch(allScope.stdout, /FILTER_APPROVED/);

    const noMatch = inspect(
      ctx,
      project,
      "repo other/repo\nproposal-history --status duplicate\nquit\n",
    );
    assert.equal(noMatch.status, 0, noMatch.stderr);
    assert.match(noMatch.stdout, /No duplicate proposals in other\/repo\./);
    assert.doesNotMatch(noMatch.stdout, /status\s+decided/);

    assert.deepEqual(snapshot(), before, "filtered and unfiltered history reads are read-only");
    assert.equal(
      (ctx.db.prepare("SELECT COALESCE(SUM(access_count), 0) AS n FROM memories").get() as { n: number }).n,
      0,
      "reading proposal history does not increment access counts",
    );
  } finally {
    ctx.cleanup();
  }
});

test("real CLI proposal-history status filter applies before limiting newer decisions", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);
    insertMemory(ctx.db, key, "History filter pagination anchor.");

    const olderApproved = stored(
      ctx,
      key,
      "Older approved beyond first page FILTER_OLDER_APPROVED.",
    );
    const approvedResult = approvePendingProposal(
      ctx.db,
      key,
      olderApproved.id,
      project,
    );
    assert.equal(approvedResult.status, "approved");
    ctx.db
      .prepare("UPDATE memory_proposals SET decided_at = ? WHERE id = ?")
      .run(1_700_000_000, olderApproved.id);

    const insertRejected = ctx.db.prepare(
      `INSERT INTO memory_proposals
        (id, repo, note, type, tags, source_client, created_at, dedupe_key, status, decided_at)
       VALUES (?, ?, ?, NULL, '[]', ?, ?, ?, 'rejected', ?)`,
    );
    for (let i = 0; i < 21; i += 1) {
      insertRejected.run(
        `filter-newer-rejected-${i}`,
        key,
        `Newer rejected decision ${i} FILTER_NEWER_REJECTED_${i}.`,
        "codex",
        100 + i,
        `filter-newer-key-${i}`,
        1_700_000_001 + i,
      );
    }

    const snapshot = () => ({
      memories: ctx.db
        .prepare("SELECT rowid, repo, access_count, last_accessed_at, updated_at, note FROM memories ORDER BY rowid")
        .all(),
      proposals: ctx.db
        .prepare("SELECT id, repo, status, decided_at, memory_row_id, memory_id, note FROM memory_proposals ORDER BY rowid")
        .all(),
    });
    const before = snapshot();
    const historyRows = (text: string) =>
      text.split(/\r?\n/).filter((line) => /^(approved|rejected|duplicate)\s/.test(line));

    const unfiltered = inspect(ctx, project, "proposal-history\nquit\n");
    assert.equal(unfiltered.status, 0, unfiltered.stderr);
    assert.equal(historyRows(unfiltered.stdout).length, 20, "default unfiltered page stays at 20");
    assert.doesNotMatch(unfiltered.stdout, new RegExp(escapeRegExp(olderApproved.id)));
    assert.match(unfiltered.stdout, /FILTER_NEWER_REJECTED_20/);
    assert.doesNotMatch(unfiltered.stdout, /FILTER_NEWER_REJECTED_0\b/);

    const filtered = inspect(ctx, project, "proposal-history --status approved\nquit\n");
    assert.equal(filtered.status, 0, filtered.stderr);
    assert.equal(historyRows(filtered.stdout).length, 1);
    assert.match(filtered.stdout, new RegExp(escapeRegExp(olderApproved.id)));
    assert.match(filtered.stdout, /FILTER_OLDER_APPROVED/);
    assert.doesNotMatch(filtered.stdout, /FILTER_NEWER_REJECTED/);

    const filteredLimited = inspect(
      ctx,
      project,
      "proposal-history --status approved 1\nquit\n",
    );
    assert.equal(filteredLimited.status, 0, filteredLimited.stderr);
    assert.equal(historyRows(filteredLimited.stdout).length, 1);
    assert.match(filteredLimited.stdout, new RegExp(escapeRegExp(olderApproved.id)));

    const filteredRejected = inspect(
      ctx,
      project,
      "proposal-history --status rejected 5\nquit\n",
    );
    assert.equal(filteredRejected.status, 0, filteredRejected.stderr);
    assert.equal(historyRows(filteredRejected.stdout).length, 5);
    assert.match(filteredRejected.stdout, /FILTER_NEWER_REJECTED_20/);
    assert.match(filteredRejected.stdout, /FILTER_NEWER_REJECTED_16/);
    assert.doesNotMatch(filteredRejected.stdout, /FILTER_NEWER_REJECTED_15\b/);
    assert.doesNotMatch(filteredRejected.stdout, new RegExp(escapeRegExp(olderApproved.id)));

    assert.deepEqual(snapshot(), before);
    assert.equal(
      (ctx.db.prepare("SELECT COALESCE(SUM(access_count), 0) AS n FROM memories").get() as { n: number }).n,
      0,
    );
  } finally {
    ctx.cleanup();
  }
});
