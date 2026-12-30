import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { submitPendingProposal } from "../src/lib/proposals.js";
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

function assertCommands(stdout: string, proposalId: string): void {
  const id = escapeRegExp(proposalId);
  assert.match(stdout, new RegExp(`^  approve ${id}$`, "m"));
  assert.match(stdout, new RegExp(`^  reject ${id}$`, "m"));
  assert.match(stdout, new RegExp(`^  revise ${id} <new note>$`, "m"));
}

test("real CLI proposal-next opens the oldest pending proposal and advances after decisions", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);
    const duplicateLive = insertMemory(
      ctx.db,
      key,
      "Next duplicate live note NEXT_DUPLICATE_MARKER.",
    );
    const oldest = stored(ctx, key, "Next duplicate live note NEXT_DUPLICATE_MARKER.");
    const middle = stored(ctx, key, "Next proposal middle NEXT_MIDDLE_MARKER.");
    const newest = stored(ctx, key, "Next proposal newest NEXT_NEWEST_MARKER.");
    const setCreatedAt = ctx.db.prepare(
      "UPDATE memory_proposals SET created_at = ? WHERE id = ?",
    );
    setCreatedAt.run(100, oldest.id);
    setCreatedAt.run(200, middle.id);
    setCreatedAt.run(200, newest.id);

    const snapshot = () => ({
      memories: ctx.db
        .prepare(
          "SELECT rowid, repo, access_count, last_accessed_at, updated_at, note FROM memories ORDER BY rowid",
        )
        .all(),
      proposals: ctx.db
        .prepare(
          "SELECT id, repo, status, created_at, decided_at, memory_row_id, memory_id, note FROM memory_proposals ORDER BY rowid",
        )
        .all(),
    });
    const before = snapshot();

    const first = inspect(ctx, project, "proposal-next\nquit\n");
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, new RegExp(`Proposal ${escapeRegExp(oldest.id)}`));
    assert.match(first.stdout, /Status:\s+pending/);
    assert.match(first.stdout, /NEXT_DUPLICATE_MARKER/);
    assert.match(first.stdout, /Live matches:/);
    assert.match(first.stdout, new RegExp(`Duplicate: #${duplicateLive}\\b`));
    assertCommands(first.stdout, oldest.id);
    assert.doesNotMatch(first.stdout, new RegExp(escapeRegExp(middle.id)));
    assert.doesNotMatch(first.stdout, new RegExp(escapeRegExp(newest.id)));

    assert.deepEqual(snapshot(), before, "opening proposal-next is read-only");
    assert.equal(
      (ctx.db.prepare("SELECT COALESCE(SUM(access_count), 0) AS n FROM memories").get() as { n: number }).n,
      0,
      "opening proposal-next does not increment access counts",
    );

    const noImplicitDecision = inspect(ctx, project, "proposal-next\ny\nquit\n");
    assert.equal(noImplicitDecision.status, 0, noImplicitDecision.stderr);
    assert.match(noImplicitDecision.stdout, /Unknown command: y\./);
    assert.equal(
      (ctx.db.prepare("SELECT status FROM memory_proposals WHERE id = ?").get(oldest.id) as { status: string }).status,
      "pending",
    );
    assert.deepEqual(snapshot(), before, "confirmation text without an explicit decision command changes nothing");

    const afterReject = inspect(
      ctx,
      project,
      `proposal-next\nreject ${oldest.id}\ny\nproposal-next\nquit\n`,
    );
    assert.equal(afterReject.status, 0, afterReject.stderr);
    assert.match(afterReject.stdout, /Rejected proposal; no memory was created\./);
    assert.match(afterReject.stdout, new RegExp(`Proposal ${escapeRegExp(middle.id)}`));
    assert.match(afterReject.stdout, /NEXT_MIDDLE_MARKER/);
    assertCommands(afterReject.stdout, middle.id);

    const afterApprove = inspect(
      ctx,
      project,
      `proposal-next\napprove ${middle.id}\ny\nproposal-next\nquit\n`,
    );
    assert.equal(afterApprove.status, 0, afterApprove.stderr);
    assert.match(afterApprove.stdout, /Approved proposal; saved memory/);
    assert.match(afterApprove.stdout, new RegExp(`Proposal ${escapeRegExp(newest.id)}`));
    assert.match(afterApprove.stdout, /NEXT_NEWEST_MARKER/);
    assertCommands(afterApprove.stdout, newest.id);

    const drained = inspect(
      ctx,
      project,
      `proposal-next\napprove ${newest.id}\ny\nproposal-next\nquit\n`,
    );
    assert.equal(drained.status, 0, drained.stderr);
    assert.match(drained.stdout, /Approved proposal; saved memory/);
    assert.match(drained.stdout, /No pending proposals in proj~[0-9a-f]{12}\./);
    const drainedTail = drained.stdout.slice(
      drained.stdout.search(/No pending proposals in proj~[0-9a-f]{12}\./),
    );
    assert.doesNotMatch(drainedTail, /^Commands:$/m);
  } finally {
    ctx.cleanup();
  }
});

test("real CLI proposal-next respects repo scope and reports empty and all-repo states read-only", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);
    insertMemory(ctx.db, key, "Project next scope anchor PROJ_ANCHOR.");
    insertMemory(ctx.db, "empty/repo", "Empty next scope anchor EMPTY_ANCHOR.");

    const otherOldest = stored(ctx, "other/repo", "Other repo pending OTHER_NEXT_OLDEST.");
    const projectFirst = stored(ctx, key, "Project pending oldest PROJECT_NEXT_OLDEST.");
    const projectSecond = stored(ctx, key, "Project pending second PROJECT_NEXT_SECOND.");
    const setCreatedAt = ctx.db.prepare(
      "UPDATE memory_proposals SET created_at = ? WHERE id = ?",
    );
    setCreatedAt.run(10, otherOldest.id);
    setCreatedAt.run(20, projectFirst.id);
    setCreatedAt.run(30, projectSecond.id);

    const snapshot = () => ({
      memories: ctx.db
        .prepare(
          "SELECT rowid, repo, access_count, last_accessed_at, updated_at, note FROM memories ORDER BY rowid",
        )
        .all(),
      proposals: ctx.db
        .prepare(
          "SELECT id, repo, status, created_at, decided_at, memory_row_id, memory_id, note FROM memory_proposals ORDER BY rowid",
        )
        .all(),
    });
    const before = snapshot();

    const projectOut = inspect(ctx, project, "proposal-next\nquit\n");
    assert.equal(projectOut.status, 0, projectOut.stderr);
    assert.match(projectOut.stdout, new RegExp(`Proposal ${escapeRegExp(projectFirst.id)}`));
    assert.match(projectOut.stdout, /PROJECT_NEXT_OLDEST/);
    assertCommands(projectOut.stdout, projectFirst.id);
    assert.doesNotMatch(projectOut.stdout, new RegExp(escapeRegExp(otherOldest.id)));
    assert.doesNotMatch(projectOut.stdout, new RegExp(escapeRegExp(projectSecond.id)));

    const allScopeOut = inspect(ctx, project, "repo all\nproposal-next\nquit\n");
    assert.equal(allScopeOut.status, 0, allScopeOut.stderr);
    assert.match(allScopeOut.stdout, /Proposal review needs one repo\. Run `repo <key>` first/);
    assert.doesNotMatch(allScopeOut.stdout, new RegExp(escapeRegExp(projectFirst.id)));
    assert.doesNotMatch(allScopeOut.stdout, new RegExp(escapeRegExp(otherOldest.id)));

    const emptyOut = inspect(ctx, project, "repo empty/repo\nproposal-next\nquit\n");
    assert.equal(emptyOut.status, 0, emptyOut.stderr);
    assert.match(emptyOut.stdout, /No pending proposals in empty\/repo\./);
    assert.doesNotMatch(emptyOut.stdout, /^Commands:$/m);

    const otherOut = inspect(ctx, project, "repo other/repo\nproposal-next\nquit\n");
    assert.equal(otherOut.status, 0, otherOut.stderr);
    assert.match(otherOut.stdout, new RegExp(`Proposal ${escapeRegExp(otherOldest.id)}`));
    assert.match(otherOut.stdout, /OTHER_NEXT_OLDEST/);
    assertCommands(otherOut.stdout, otherOldest.id);
    assert.doesNotMatch(otherOut.stdout, new RegExp(escapeRegExp(projectFirst.id)));

    assert.deepEqual(snapshot(), before, "scoped/empty proposal-next views are read-only");
    assert.equal(
      (ctx.db.prepare("SELECT COALESCE(SUM(access_count), 0) AS n FROM memories").get() as { n: number }).n,
      0,
    );
  } finally {
    ctx.cleanup();
  }
});
