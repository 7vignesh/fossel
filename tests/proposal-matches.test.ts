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

function stored(ctx: ReturnType<typeof createTestDb>, repo: string, note: string) {
  const result = submitPendingProposal(
    ctx.db,
    { note },
    { repo, sourceClient: "codex" },
  );
  assert.equal(result.status, "stored");
  if (result.status === "rejected") throw new Error(result.message);
  return result.proposal;
}

test("real CLI proposal detail previews duplicate and related live memories read-only", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);
    const duplicateLive = insertMemory(
      ctx.db,
      key,
      "Release smoke tests run before tagging DUPLICATE_MATCH_MARKER.",
    );
    const relatedLive = insertMemory(
      ctx.db,
      key,
      "We use Redis for caching across the API layer. \u001b",
    );
    const unrelatedLive = insertMemory(
      ctx.db,
      key,
      "The CI pipeline runs on GitHub Actions with a node 20 matrix.",
    );
    const otherRepoSameTopic = insertMemory(
      ctx.db,
      "other/repo",
      "We use Redis for caching across the API layer.",
    );
    const otherRepoExact = insertMemory(
      ctx.db,
      "other/repo",
      "Cross repository planning note CROSS_REPO_LIVE_MARKER.",
    );

    const duplicateProposal = stored(ctx, key, "Release smoke tests run before tagging DUPLICATE_MATCH_MARKER");
    const relatedProposal = stored(ctx, key, "Redis caching has high latency under load in the API layer.");
    const noMatchProposal = stored(ctx, key, "Quantum widget deployment checklist NO_MATCH_MARKER.");
    const crossRepoProposal = stored(ctx, key, "Cross repository planning note CROSS_REPO_LIVE_MARKER.");

    const before = {
      memories: ctx.db
        .prepare("SELECT rowid, access_count, last_accessed_at, updated_at, note FROM memories ORDER BY rowid")
        .all(),
      proposals: ctx.db
        .prepare("SELECT id, status, decided_at, memory_row_id, memory_id FROM memory_proposals ORDER BY rowid")
        .all(),
    };

    const inspect = (proposalId: string) =>
      spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
        cwd: project,
        input: `proposal ${proposalId}\nquit\n`,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: ctx.dir,
          USERPROFILE: ctx.dir,
          FOSSEL_DB_PATH: ctx.path,
          FOSSEL_NO_UPDATE_NOTICE: "1",
        },
      });

    const duplicateOut = inspect(duplicateProposal.id);
    assert.equal(duplicateOut.status, 0, duplicateOut.stderr);
    assert.match(duplicateOut.stdout, /Live matches:/);
    assert.match(
      duplicateOut.stdout,
      new RegExp(`Duplicate: #${duplicateLive} \\(similarity 1\\.00\\) "Release smoke tests run before tagging DUPLICATE_MATCH_MARKER\\."`),
    );
    assert.doesNotMatch(duplicateOut.stdout, /Related:/);
    assert.doesNotMatch(duplicateOut.stdout, new RegExp(`#${relatedLive}\\b`));

    const relatedOut = inspect(relatedProposal.id);
    assert.equal(relatedOut.status, 0, relatedOut.stderr);
    assert.doesNotMatch(relatedOut.stdout, /\u001b/, "snippet must be terminal-safe");
    assert.match(relatedOut.stdout, /Related: #\d+ \(similarity 0\.\d{2}\) "We use Redis for caching across the API layer\. \?"/);
    assert.doesNotMatch(relatedOut.stdout, /Duplicate:/);
    assert.doesNotMatch(relatedOut.stdout, /contradict/i);
    assert.match(relatedOut.stdout, new RegExp(`Related: #${relatedLive}\\b`));
    assert.doesNotMatch(relatedOut.stdout, new RegExp(`#${otherRepoSameTopic}\\b`));

    const noMatchOut = inspect(noMatchProposal.id);
    assert.equal(noMatchOut.status, 0, noMatchOut.stderr);
    assert.match(noMatchOut.stdout, /Live matches: none\./);
    assert.doesNotMatch(noMatchOut.stdout, /CI pipeline/);
    assert.doesNotMatch(noMatchOut.stdout, new RegExp(`#${unrelatedLive}\\b`));

    const crossRepoOut = inspect(crossRepoProposal.id);
    assert.equal(crossRepoOut.status, 0, crossRepoOut.stderr);
    assert.match(crossRepoOut.stdout, /Live matches: none\./);
    assert.doesNotMatch(crossRepoOut.stdout, new RegExp(`#${otherRepoExact}\\b`));
    assert.doesNotMatch(crossRepoOut.stdout, new RegExp(`#${otherRepoSameTopic}\\b`));

    const after = {
      memories: ctx.db
        .prepare("SELECT rowid, access_count, last_accessed_at, updated_at, note FROM memories ORDER BY rowid")
        .all(),
      proposals: ctx.db
        .prepare("SELECT id, status, decided_at, memory_row_id, memory_id FROM memory_proposals ORDER BY rowid")
        .all(),
    };
    assert.deepEqual(after, before, "proposal preview is read-only and does not record access");
  } finally {
    ctx.cleanup();
  }
});
