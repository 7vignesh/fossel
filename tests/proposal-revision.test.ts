import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fetchRepoContext } from "../src/lib/context.js";
import {
  MAX_PROPOSAL_NOTE_LENGTH,
  getProposal,
  proposalContentKey,
  rejectPendingProposal,
  revisePendingProposal,
  submitPendingProposal,
} from "../src/lib/proposals.js";
import { createTestDb, repoKey } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function cliEnv(ctx: ReturnType<typeof createTestDb>) {
  return {
    ...process.env,
    HOME: ctx.dir,
    USERPROFILE: ctx.dir,
    FOSSEL_DB_PATH: ctx.path,
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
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
    env: cliEnv(ctx),
  });
}

function countMemories(ctx: ReturnType<typeof createTestDb>): number {
  return (
    ctx.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }
  ).n;
}

const PROPOSAL_COLUMNS =
  "id, repo, note, type, tags, source_client, created_at, dedupe_key, status, decided_at, memory_row_id, memory_id";
const PROPOSAL_SNAPSHOT_SQL = `SELECT ${PROPOSAL_COLUMNS} FROM memory_proposals ORDER BY rowid`;

test("real CLI revises a pending proposal after confirmation and approval saves only the revised note", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);
    const original = stored(ctx, key, "Original pending wording OLD_REVISION_MARKER.", {
      type: "convention",
      tags: ["cli", "review"],
      sourceClient: "codex",
    });
    const before = ctx.db
      .prepare(`SELECT ${PROPOSAL_COLUMNS} FROM memory_proposals WHERE id = ?`)
      .get(original.id) as {
        id: string;
        repo: string;
        note: string;
        type: string;
        tags: string;
        source_client: string;
        created_at: number;
        dedupe_key: string;
      };
    const revisedNote = "Revised pending wording REVISED_REVISION_MARKER.";

    const result = inspect(
      ctx,
      project,
      `revise ${original.id} ${revisedNote}\ny\nproposal ${original.id}\nquit\n`,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Revise proposal ${escapeRegExp(original.id)} in ${escapeRegExp(key)}\\?`));
    assert.match(result.stdout, /Current note: "Original pending wording OLD_REVISION_MARKER\."/);
    assert.match(result.stdout, /New note:\s+"Revised pending wording REVISED_REVISION_MARKER\."/);
    assert.match(result.stdout, /Type y to revise, anything else to cancel:/);
    assert.match(
      result.stdout,
      new RegExp(
        `Revised proposal ${escapeRegExp(original.id)} in ${escapeRegExp(key)}; it remains pending\\. Approval is a separate action\\.`,
      ),
    );
    assert.match(result.stdout, /Status:\s+pending/);
    assert.match(result.stdout, /Revised pending wording REVISED_REVISION_MARKER\./);

    const after = ctx.db
      .prepare(`SELECT ${PROPOSAL_COLUMNS} FROM memory_proposals WHERE id = ?`)
      .get(original.id) as typeof before & {
        status: string;
        decided_at: number | null;
        memory_row_id: number | null;
        memory_id: string | null;
      };
    assert.equal(after.id, before.id);
    assert.equal(after.repo, before.repo);
    assert.equal(after.note, revisedNote);
    assert.equal(after.type, before.type);
    assert.equal(after.tags, before.tags);
    assert.equal(after.source_client, before.source_client);
    assert.equal(after.created_at, before.created_at);
    assert.equal(after.dedupe_key, proposalContentKey(revisedNote));
    assert.notEqual(after.dedupe_key, before.dedupe_key);
    assert.equal(after.status, "pending");
    assert.equal(after.decided_at, null);
    assert.equal(after.memory_row_id, null);
    assert.equal(after.memory_id, null);
    assert.equal(countMemories(ctx), 0);
    assert.deepEqual(
      fetchRepoContext(ctx.db, key, 10, undefined, { recordAccess: false }),
      [],
      "revision alone must not create a live memory",
    );

    const approved = inspect(ctx, project, `approve ${original.id}\ny\nquit\n`);
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(approved.stdout, /Approved proposal; saved memory/);
    const memories = ctx.db
      .prepare("SELECT repo, type, note, tags, source_agent FROM memories ORDER BY rowid")
      .all() as Array<{
      repo: string;
      type: string;
      note: string;
      tags: string;
      source_agent: string;
    }>;
    assert.equal(memories.length, 1);
    assert.equal(memories[0].repo, key);
    assert.equal(memories[0].type, "convention");
    assert.equal(memories[0].note, revisedNote);
    const memoryTags = JSON.parse(memories[0].tags) as string[];
    assert.ok(memoryTags.includes("cli") && memoryTags.includes("review"));
    assert.equal(memories[0].source_agent, "codex");
    assert.ok(
      !memories.some((row) => row.note.includes("OLD_REVISION_MARKER")),
      "the original wording must never become a live memory",
    );
    assert.deepEqual(
      fetchRepoContext(ctx.db, key, 10, "REVISED_REVISION_MARKER", {
        recordAccess: false,
      }).map((row) => row.note),
      [revisedNote],
    );
    assert.ok(
      fetchRepoContext(ctx.db, key, 10, "OLD_REVISION_MARKER", {
        recordAccess: false,
      }).every((row) => !row.note.includes("OLD_REVISION_MARKER")),
      "old wording is not recallable from live memories",
    );
  } finally {
    ctx.cleanup();
  }
});

test("real CLI proposal revision scrubs contextual credentials before storing text and dedupe key", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);
    const original = stored(ctx, key, "Credential note original CRED_ORIGINAL.");
    const credential = "SYNTHETIC-CREDENTIAL-1234567890-ABCDEF";
    const redactedNote = "Use Bearer [REDACTED] when calling the internal API.";
    const result = inspect(
      ctx,
      project,
      `revise ${original.id} Use Bearer ${credential} when calling the internal API.\ny\nproposal ${original.id}\nquit\n`,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, new RegExp(escapeRegExp(credential)));
    assert.match(
      result.stdout,
      /New note:\s+"Use Bearer \[REDACTED\] when calling the internal API\."/,
    );
    assert.match(result.stdout, /Revised proposal .* it remains pending\./);
    const after = getProposal(ctx.db, key, original.id);
    assert.equal(after?.note, redactedNote);
    assert.equal(after?.dedupeKey, proposalContentKey(redactedNote));
    assert.equal(after?.status, "pending");
    const raw = ctx.db
      .prepare("SELECT note, dedupe_key FROM memory_proposals WHERE id = ?")
      .get(original.id);
    assert.ok(!JSON.stringify(raw).includes(credential));
  } finally {
    ctx.cleanup();
  }
});

test("real CLI proposal revision refuses cancel, invalid or sensitive text, collisions and cross-repo targets", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    const key = repoKey(project);
    const target = stored(ctx, key, "Original cancellation note CANCEL_ORIGINAL.", {
      type: "decision",
      tags: ["alpha"],
      sourceClient: "claude",
    });
    const collision = stored(ctx, key, "Collision target COLLISION_TARGET.");
    const other = stored(ctx, "other/repo", "Other repo note CROSS_REPO_ORIGINAL.");
    const before = ctx.db.prepare(PROPOSAL_SNAPSHOT_SQL).all();

    const cancelled = inspect(
      ctx,
      project,
      `revise ${target.id} Cancelled replacement CANCEL_NEW.\nn\nproposal ${target.id}\nquit\n`,
    );
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.match(cancelled.stdout, /New note:\s+"Cancelled replacement CANCEL_NEW\."/);
    assert.match(cancelled.stdout, /Type y to revise, anything else to cancel:/);
    assert.match(cancelled.stdout, /Cancelled\. Nothing was revised\./);
    assert.match(cancelled.stdout, /Status:\s+pending/);
    const afterCancel = cancelled.stdout.slice(
      cancelled.stdout.indexOf("Cancelled. Nothing was revised."),
    );
    assert.match(afterCancel, /Original cancellation note CANCEL_ORIGINAL\./);
    assert.doesNotMatch(afterCancel, /Cancelled replacement CANCEL_NEW\./);

    const eof = inspect(ctx, project, `revise ${target.id} End of input replacement.\n`);
    assert.equal(eof.status, 0, eof.stderr);
    assert.match(eof.stdout, /Input ended before confirmation\. Nothing was revised\./);

    const missing = inspect(ctx, project, `revise ${target.id}\nquit\n`);
    assert.equal(missing.status, 0, missing.stderr);
    assert.match(missing.stdout, /Usage: revise <id> <new note>/);

    const oversized = inspect(
      ctx,
      project,
      `revise ${target.id} ${"x".repeat(MAX_PROPOSAL_NOTE_LENGTH + 1)}\nproposal ${target.id}\nquit\n`,
    );
    assert.equal(oversized.status, 0, oversized.stderr);
    assert.match(
      oversized.stdout,
      new RegExp(
        `Revision rejected: candidate\\.note is too long: 4001 characters \\(max 4000 characters\\)\\. Save one self-contained fact per note\\. Proposal ${escapeRegExp(target.id)} is unchanged\\.`,
      ),
    );
    assert.match(oversized.stdout, /Status:\s+pending/);
    assert.match(oversized.stdout, /Original cancellation note CANCEL_ORIGINAL\./);

    const token = "ghp_" + "SYNTHETICTOKEN".repeat(3);
    const sensitive = inspect(
      ctx,
      project,
      `revise ${target.id} Deployment token ${token} must stay out of notes.\nproposal ${target.id}\nquit\n`,
    );
    assert.equal(sensitive.status, 0, sensitive.stderr);
    assert.match(
      sensitive.stdout,
      new RegExp(
        `Revision rejected: note appears to contain a GitHub token; not stored\\. Proposal ${escapeRegExp(target.id)} is unchanged\\.`,
      ),
    );
    assert.doesNotMatch(sensitive.stdout, new RegExp(token));
    assert.match(sensitive.stdout, /Status:\s+pending/);
    assert.match(sensitive.stdout, /Original cancellation note CANCEL_ORIGINAL\./);

    const collide = inspect(
      ctx,
      project,
      `revise ${target.id} Collision target COLLISION_TARGET.\nproposal ${target.id}\nproposal ${collision.id}\nquit\n`,
    );
    assert.equal(collide.status, 0, collide.stderr);
    assert.match(
      collide.stdout,
      new RegExp(
        `Cannot revise proposal ${escapeRegExp(target.id)}: new note matches pending proposal ` +
          `${escapeRegExp(collision.id)} in ${escapeRegExp(key)}\\. Both proposals were left unchanged\\.`,
      ),
    );
    assert.match(collide.stdout, /Original cancellation note CANCEL_ORIGINAL\./);
    assert.match(collide.stdout, /Collision target COLLISION_TARGET\./);
    assert.doesNotMatch(collide.stdout, /Revised proposal/);

    const cross = inspect(
      ctx,
      project,
      `revise ${other.id} Cross repo replacement CROSS_REPO_NEW.\ny\nproposal ${other.id}\nquit\n`,
    );
    assert.equal(cross.status, 0, cross.stderr);
    assert.match(cross.stdout, /Proposal not found\./);
    assert.doesNotMatch(cross.stdout, /Revise proposal/);
    assert.doesNotMatch(cross.stdout, /CROSS_REPO_ORIGINAL\./);

    const allScope = inspect(
      ctx,
      project,
      `repo all\nrevise ${target.id} All repos replacement ALL_REPOS_NEW.\nquit\n`,
    );
    assert.equal(allScope.status, 0, allScope.stderr);
    assert.match(allScope.stdout, /Proposal review needs one repo\. Run `repo <key>` first/);
    assert.doesNotMatch(allScope.stdout, /Revise proposal/);

    assert.deepEqual(
      ctx.db.prepare(PROPOSAL_SNAPSHOT_SQL).all(),
      before,
      "rejected, cancelled, conflicting and out-of-scope revisions leave every proposal unchanged",
    );
    assert.equal(countMemories(ctx), 0);
  } finally {
    ctx.cleanup();
  }
});

interface InteractiveResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function inspectPausedWithMutation(
  ctx: ReturnType<typeof createTestDb>,
  project: string,
  firstLine: string,
  promptMarker: string,
  mutate: () => void,
): Promise<InteractiveResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
      cwd: project,
      env: cliEnv(ctx),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let mutated = false;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out waiting for confirmation preview\n${stdout}\n${stderr}`));
    }, 30_000);
    const fail = (error: unknown) => {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (!mutated && stdout.includes(promptMarker)) {
        mutated = true;
        try {
          mutate();
        } catch (error) {
          child.kill();
          fail(error);
          return;
        }
        child.stdin.write("y\nquit\n");
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", fail);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.write(`${firstLine}\n`);
  });
}

function inspectWithMutation(
  ctx: ReturnType<typeof createTestDb>,
  project: string,
  proposalId: string,
  newNote: string,
  mutate: () => void,
): Promise<InteractiveResult> {
  return inspectPausedWithMutation(
    ctx,
    project,
    `revise ${proposalId} ${newNote}`,
    "Type y to revise, anything else to cancel:",
    mutate,
  );
}

test(
  "real CLI stops revision when the proposal is decided, changed, or collides after preview",
  { timeout: 90_000 },
  async () => {
    const ctx = createTestDb();
    try {
      const project = join(ctx.dir, "proj");
      mkdirSync(project);
    const key = repoKey(project);

      const decided = stored(ctx, key, "Decided between preview note DECIDED_OLD.");
      const decidedResult = await inspectWithMutation(
        ctx,
        project,
        decided.id,
        "Decided replacement DECIDED_NEW.",
        () => {
          assert.equal(rejectPendingProposal(ctx.db, key, decided.id).status, "rejected");
        },
      );
      assert.equal(decidedResult.status, 0, decidedResult.stderr);
      assert.match(decidedResult.stdout, /New note:\s+"Decided replacement DECIDED_NEW\."/);
      assert.match(
        decidedResult.stdout,
        new RegExp(
          `Proposal ${escapeRegExp(decided.id)} is no longer pending \\(rejected\\)\\. ` +
            `Reload it with \`proposal ${escapeRegExp(decided.id)}\` and try again\\.`,
        ),
      );
      assert.doesNotMatch(decidedResult.stdout, /Revised proposal/);
      assert.equal(getProposal(ctx.db, key, decided.id)?.status, "rejected");
      assert.equal(
        getProposal(ctx.db, key, decided.id)?.note,
        "Decided between preview note DECIDED_OLD.",
      );
      assert.equal(countMemories(ctx), 0);

      const changed = stored(ctx, key, "Changed between preview note CHANGED_OLD.");
      const concurrentNote = "Concurrent revision note CONCURRENT_NEW.";
      const changedResult = await inspectWithMutation(
        ctx,
        project,
        changed.id,
        "Stale preview replacement STALE_NEW.",
        () => {
          const result = revisePendingProposal(
            ctx.db,
            key,
            changed.id,
            concurrentNote,
            changed.note,
          );
          assert.equal(result.status, "revised");
        },
      );
      assert.equal(changedResult.status, 0, changedResult.stderr);
      assert.match(
        changedResult.stdout,
        new RegExp(
          `Proposal ${escapeRegExp(changed.id)} changed after the preview\\. ` +
            `Reload it with \`proposal ${escapeRegExp(changed.id)}\` and try again\\.`,
        ),
      );
      assert.doesNotMatch(changedResult.stdout, /Revised proposal/);
      const changedRow = getProposal(ctx.db, key, changed.id);
      assert.equal(changedRow?.status, "pending");
      assert.equal(changedRow?.note, concurrentNote);
      assert.equal(changedRow?.dedupeKey, proposalContentKey(concurrentNote));

      const collisionA = stored(ctx, key, "Collision race original A RACE_OLD.");
      const collisionB = stored(ctx, key, "Collision race original B RACE_OTHER.");
      const raceNote = "Collision race new note RACE_NEW.";
      const raceResult = await inspectWithMutation(
        ctx,
        project,
        collisionA.id,
        raceNote,
        () => {
          const result = revisePendingProposal(
            ctx.db,
            key,
            collisionB.id,
            raceNote,
            collisionB.note,
          );
          assert.equal(result.status, "revised");
        },
      );
      assert.equal(raceResult.status, 0, raceResult.stderr);
      assert.match(raceResult.stdout, /New note:\s+"Collision race new note RACE_NEW\."/);
      assert.match(
        raceResult.stdout,
        new RegExp(
          `Cannot revise proposal ${escapeRegExp(collisionA.id)}: new note matches pending proposal ` +
            `${escapeRegExp(collisionB.id)} in ${escapeRegExp(key)}\\. Both proposals were left unchanged\\.`,
        ),
      );
      assert.doesNotMatch(raceResult.stdout, /Revised proposal/);
      const rowA = getProposal(ctx.db, key, collisionA.id);
      const rowB = getProposal(ctx.db, key, collisionB.id);
      assert.equal(rowA?.status, "pending");
      assert.equal(rowA?.note, "Collision race original A RACE_OLD.");
      assert.equal(rowB?.status, "pending");
      assert.equal(rowB?.note, raceNote);
      assert.equal(rowB?.dedupeKey, proposalContentKey(raceNote));
      assert.equal(countMemories(ctx), 0);
    } finally {
      ctx.cleanup();
    }
  },
);

test(
  "real CLI stale approve and reject confirmations stop after another session revises",
  { timeout: 120_000 },
  async () => {
    const ctx = createTestDb();
    try {
      const project = join(ctx.dir, "proj");
      mkdirSync(project);
    const key = repoKey(project);

      const approvalTarget = stored(
        ctx,
        key,
        "Original approval wording STALE_APPROVAL_OLD.",
      );
      const revisedApprovalNote = "Revised in session B STALE_APPROVAL_NEW.";
      const approvalResult = await inspectPausedWithMutation(
        ctx,
        project,
        `approve ${approvalTarget.id}`,
        "Type y to approve, anything else to cancel:",
        () => {
          const sessionB = inspect(
            ctx,
            project,
            `revise ${approvalTarget.id} ${revisedApprovalNote}\ny\nquit\n`,
          );
          assert.equal(sessionB.status, 0, sessionB.stderr);
          assert.match(sessionB.stdout, /Revised proposal/);
        },
      );
      assert.equal(approvalResult.status, 0, approvalResult.stderr);
      assert.match(
        approvalResult.stdout,
        /Approve proposal .* "Original approval wording STALE_APPROVAL_OLD\."/,
      );
      assert.match(
        approvalResult.stdout,
        new RegExp(
          `Proposal ${escapeRegExp(approvalTarget.id)} changed after the preview\\. ` +
            `Nothing was approved; reload it with \`proposal ${escapeRegExp(approvalTarget.id)}\` and reconfirm\\.`,
        ),
      );
      assert.doesNotMatch(approvalResult.stdout, /Approved proposal;/);
      assert.equal(countMemories(ctx), 0);
      assert.deepEqual(
        fetchRepoContext(ctx.db, key, 10, undefined, { recordAccess: false }),
        [],
      );
      const approvalAfter = getProposal(ctx.db, key, approvalTarget.id);
      assert.equal(approvalAfter?.status, "pending");
      assert.equal(approvalAfter?.note, revisedApprovalNote);
      assert.equal(approvalAfter?.dedupeKey, proposalContentKey(revisedApprovalNote));
      assert.equal(approvalAfter?.decidedAt, null);
      assert.equal(approvalAfter?.memoryRowId, null);
      assert.equal(approvalAfter?.memoryId, null);

      const rejectionTarget = stored(
        ctx,
        key,
        "Original rejection wording STALE_REJECT_OLD.",
      );
      const revisedRejectionNote = "Revised before reject STALE_REJECT_NEW.";
      const rejectionResult = await inspectPausedWithMutation(
        ctx,
        project,
        `reject ${rejectionTarget.id}`,
        "Type y to reject, anything else to cancel:",
        () => {
          const sessionB = inspect(
            ctx,
            project,
            `revise ${rejectionTarget.id} ${revisedRejectionNote}\ny\nquit\n`,
          );
          assert.equal(sessionB.status, 0, sessionB.stderr);
          assert.match(sessionB.stdout, /Revised proposal/);
        },
      );
      assert.equal(rejectionResult.status, 0, rejectionResult.stderr);
      assert.match(
        rejectionResult.stdout,
        new RegExp(
          `Proposal ${escapeRegExp(rejectionTarget.id)} changed after the preview\\. ` +
            `Nothing was rejected; reload it with \`proposal ${escapeRegExp(rejectionTarget.id)}\` and reconfirm\\.`,
        ),
      );
      assert.doesNotMatch(rejectionResult.stdout, /Rejected proposal;/);
      const rejectionAfter = getProposal(ctx.db, key, rejectionTarget.id);
      assert.equal(rejectionAfter?.status, "pending");
      assert.equal(rejectionAfter?.note, revisedRejectionNote);
      assert.equal(rejectionAfter?.dedupeKey, proposalContentKey(revisedRejectionNote));
      assert.equal(rejectionAfter?.decidedAt, null);
      assert.equal(rejectionAfter?.memoryRowId, null);
      assert.equal(rejectionAfter?.memoryId, null);
      assert.equal(countMemories(ctx), 0);
    } finally {
      ctx.cleanup();
    }
  },
);
