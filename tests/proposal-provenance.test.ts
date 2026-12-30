import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import {
  approvePendingProposal,
  getProposal,
  revisePendingProposal,
  submitPendingProposal,
} from "../src/lib/proposals.js";
import { createTestDb, insertMemory, repoKey } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isoDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

function stored(
  ctx: ReturnType<typeof createTestDb>,
  repo: string,
  note: string,
  options: { type?: string; tags?: string[]; sourceClient?: string } = {},
) {
  const candidate = {
    note,
    ...(options.type ? { type: options.type } : {}),
    ...(options.tags ? { tags: options.tags } : {}),
  };
  const result = submitPendingProposal(ctx.db, candidate, {
    repo,
    sourceClient: options.sourceClient ?? "codex",
  });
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

test("real CLI show labels approved and revised proposal provenance and links to the decision", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);

    const ordinaryRow = insertMemory(ctx.db, key, "Ordinary remember note ORDINARY_PROVENANCE.");
    const ordinaryId = stableMemoryId(ctx, ordinaryRow);

    const approvedProposal = stored(
      ctx,
      key,
      "Approved provenance note APPROVED_PROVENANCE.",
      { type: "convention", tags: ["prov"], sourceClient: "codex" },
    );
    const approvedResult = approvePendingProposal(
      ctx.db,
      key,
      approvedProposal.id,
      project,
    );
    assert.equal(approvedResult.status, "approved");
    if (approvedResult.status !== "approved") throw new Error("approval failed");
    const approvedAfter = getProposal(ctx.db, key, approvedProposal.id);
    assert.ok(approvedAfter?.decidedAt !== null && approvedAfter?.decidedAt !== undefined);
    const approvedDate = isoDate(approvedAfter.decidedAt);

    const revisedProposal = stored(
      ctx,
      key,
      "Original provenance wording REVISED_OLD.",
      { type: "decision", tags: ["revised"], sourceClient: "Claude Code" },
    );
    assert.equal(revisedProposal.sourceClient, "claude-code");
    const revision = revisePendingProposal(
      ctx.db,
      key,
      revisedProposal.id,
      "Revised provenance note REVISED_PROVENANCE.",
      revisedProposal.note,
    );
    assert.equal(revision.status, "revised");
    const revisedResult = approvePendingProposal(
      ctx.db,
      key,
      revisedProposal.id,
      project,
    );
    assert.equal(revisedResult.status, "approved");
    if (revisedResult.status !== "approved") throw new Error("revised approval failed");
    const revisedAfter = getProposal(ctx.db, key, revisedProposal.id);
    assert.ok(revisedAfter?.decidedAt !== null && revisedAfter?.decidedAt !== undefined);
    const revisedDate = isoDate(revisedAfter.decidedAt);

    const duplicateProposal = stored(
      ctx,
      key,
      "Ordinary remember note ORDINARY_PROVENANCE.",
    );
    const duplicateResult = approvePendingProposal(
      ctx.db,
      key,
      duplicateProposal.id,
      project,
    );
    assert.equal(duplicateResult.status, "duplicate");
    if (duplicateResult.status !== "duplicate") throw new Error("duplicate decision failed");
    assert.equal(duplicateResult.memoryRowId, ordinaryRow);
    assert.equal(duplicateResult.memoryId, ordinaryId);

    const snapshot = () => ({
      memories: ctx.db
        .prepare(
          "SELECT rowid, id, repo, access_count, last_accessed_at, updated_at, note FROM memories ORDER BY rowid",
        )
        .all(),
      proposals: ctx.db
        .prepare(
          "SELECT id, repo, status, decided_at, memory_row_id, memory_id, note, source_client FROM memory_proposals ORDER BY rowid",
        )
        .all(),
    });
    const before = snapshot();

    const ordinaryOut = inspect(ctx, project, `show ${ordinaryRow}\nquit\n`);
    assert.equal(ordinaryOut.status, 0, ordinaryOut.stderr);
    assert.match(ordinaryOut.stdout, new RegExp(`Memory ${ordinaryRow}`));
    assert.match(ordinaryOut.stdout, /Ordinary remember note ORDINARY_PROVENANCE\./);
    assert.doesNotMatch(ordinaryOut.stdout, /Proposal:/);
    assert.doesNotMatch(ordinaryOut.stdout, /Proposer:/);
    assert.doesNotMatch(ordinaryOut.stdout, /Approved:/);
    assert.doesNotMatch(ordinaryOut.stdout, new RegExp(escapeRegExp(duplicateProposal.id)));

    const approvedOut = inspect(
      ctx,
      project,
      `show ${approvedResult.memoryRowId}\nproposal ${approvedProposal.id}\nquit\n`,
    );
    assert.equal(approvedOut.status, 0, approvedOut.stderr);
    assert.match(approvedOut.stdout, /Approved provenance note APPROVED_PROVENANCE\./);
    assert.match(
      approvedOut.stdout,
      new RegExp(`Proposal: ${escapeRegExp(approvedProposal.id)}`),
    );
    assert.match(approvedOut.stdout, /Proposer: codex/);
    assert.match(approvedOut.stdout, new RegExp(`Approved: ${approvedDate}`));
    assert.match(
      approvedOut.stdout,
      new RegExp(`Proposal ${escapeRegExp(approvedProposal.id)}\\s`),
    );
    assert.match(approvedOut.stdout, /Status:\s+approved/);
    assert.match(approvedOut.stdout, new RegExp(`Decided:\\s+${approvedDate}`));

    const revisedOut = inspect(
      ctx,
      project,
      `show ${revisedResult.memoryRowId}\nproposal ${revisedProposal.id}\nquit\n`,
    );
    assert.equal(revisedOut.status, 0, revisedOut.stderr);
    assert.match(revisedOut.stdout, /Revised provenance note REVISED_PROVENANCE\./);
    assert.doesNotMatch(revisedOut.stdout, /REVISED_OLD/);
    assert.match(
      revisedOut.stdout,
      new RegExp(`Proposal: ${escapeRegExp(revisedProposal.id)}`),
    );
    assert.match(revisedOut.stdout, /Proposer: claude-code/);
    assert.match(revisedOut.stdout, new RegExp(`Approved: ${revisedDate}`));
    assert.match(
      revisedOut.stdout,
      new RegExp(`Proposal ${escapeRegExp(revisedProposal.id)}\\s`),
    );
    assert.match(revisedOut.stdout, /Status:\s+approved/);
    assert.match(revisedOut.stdout, /Source:\s+claude-code/);
    assert.doesNotMatch(
      revisedOut.stdout,
      new RegExp(`Proposal: ${escapeRegExp(approvedProposal.id)}`),
    );

    const duplicateOut = inspect(ctx, project, `show ${ordinaryRow}\nquit\n`);
    assert.equal(duplicateOut.status, 0, duplicateOut.stderr);
    assert.doesNotMatch(duplicateOut.stdout, /Proposal:/);
    assert.doesNotMatch(duplicateOut.stdout, new RegExp(escapeRegExp(duplicateProposal.id)));

    assert.deepEqual(snapshot(), before, "show and proposal detail are read-only");
    assert.equal(
      (ctx.db.prepare("SELECT COALESCE(SUM(access_count), 0) AS n FROM memories").get() as { n: number }).n,
      0,
      "reading details does not increment access counts",
    );
  } finally {
    ctx.cleanup();
  }
});

test("real CLI show ignores reused row ids and cross-repo approved references and stays terminal-safe", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);

    const staleProposal = stored(
      ctx,
      key,
      "Approved memory before deletion STALE_DELETED.",
    );
    const staleResult = approvePendingProposal(ctx.db, key, staleProposal.id, project);
    assert.equal(staleResult.status, "approved");
    if (staleResult.status !== "approved") throw new Error("stale fixture approval failed");
    const oldRowId = staleResult.memoryRowId;
    const oldMemoryId = staleResult.memoryId;
    ctx.db.prepare("DELETE FROM memories WHERE rowid = ?").run(oldRowId);
    const reusedRowId = insertMemory(ctx.db, key, "Replacement memory after delete REUSED_LIVE.");
    assert.equal(reusedRowId, oldRowId, "SQLite reuses the deleted row id for this fixture");
    const reusedMemoryId = stableMemoryId(ctx, reusedRowId);
    assert.notEqual(reusedMemoryId, oldMemoryId);

    const staleOut = inspect(ctx, project, `show ${reusedRowId}\nquit\n`);
    assert.equal(staleOut.status, 0, staleOut.stderr);
    assert.match(staleOut.stdout, /Replacement memory after delete REUSED_LIVE\./);
    assert.doesNotMatch(staleOut.stdout, /Proposal:/);
    assert.doesNotMatch(staleOut.stdout, /Proposer:/);
    assert.doesNotMatch(staleOut.stdout, /Approved:/);
    assert.doesNotMatch(staleOut.stdout, new RegExp(escapeRegExp(staleProposal.id)));
    assert.doesNotMatch(staleOut.stdout, /STALE_DELETED/);

    const crossRow = insertMemory(ctx.db, key, "Cross repo target memory CROSS_REPO_TARGET.");
    const crossId = stableMemoryId(ctx, crossRow);
    ctx.db
      .prepare(
        `INSERT INTO memory_proposals
          (id, repo, note, type, tags, source_client, created_at, dedupe_key, status, decided_at, memory_row_id, memory_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`,
      )
      .run(
        "cross-repo-proposal",
        "other/repo",
        "Cross repo target memory CROSS_REPO_TARGET.",
        "general",
        "[]",
        "codex",
        100,
        "cross-repo-key",
        1_700_000_000,
        crossRow,
        crossId,
      );
    const crossOut = inspect(ctx, project, `repo all\nshow ${crossRow}\nquit\n`);
    assert.equal(crossOut.status, 0, crossOut.stderr);
    assert.match(crossOut.stdout, /Cross repo target memory CROSS_REPO_TARGET\./);
    assert.doesNotMatch(crossOut.stdout, /Proposal:/);
    assert.doesNotMatch(crossOut.stdout, /Proposer:/);
    assert.doesNotMatch(crossOut.stdout, /Approved:/);
    assert.doesNotMatch(crossOut.stdout, /cross-repo-proposal/);

    const safeRow = insertMemory(ctx.db, key, "Terminal safe provenance memory SAFE_PROVENANCE.");
    const safeMemoryId = stableMemoryId(ctx, safeRow);
    ctx.db
      .prepare(
        `INSERT INTO memory_proposals
          (id, repo, note, type, tags, source_client, created_at, dedupe_key, status, decided_at, memory_row_id, memory_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?)`,
      )
      .run(
        "prov\u001b[31m",
        key,
        "Terminal safe provenance memory SAFE_PROVENANCE.",
        "general",
        "[]",
        "bad\u001b[0m",
        100,
        "safe-key",
        1_700_000_000,
        safeRow,
        safeMemoryId,
      );
    const safeOut = inspect(ctx, project, `show ${safeRow}\nquit\n`);
    assert.equal(safeOut.status, 0, safeOut.stderr);
    assert.doesNotMatch(safeOut.stdout, /\u001b/);
    assert.match(safeOut.stdout, /Proposal: prov\?\[31m/);
    assert.match(safeOut.stdout, /Proposer: bad\?\[0m/);
    assert.match(safeOut.stdout, /Approved: 2023-11-14/);
  } finally {
    ctx.cleanup();
  }
});
