import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { closeDb, initDb } from "../src/db/client.js";
import { runMigrations } from "../src/db/migrate.js";
import { fetchRepoContext } from "../src/lib/context.js";
import { exportMemories } from "../src/lib/portability.js";
import { rememberNote } from "../src/lib/remember.js";
import {
  approvePendingProposal,
  getProposal,
  listPendingProposals,
  rejectPendingProposal,
  submitPendingProposal,
} from "../src/lib/proposals.js";
import { canonicalRepoName } from "../src/lib/repo.js";
import { createTestDb } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const REPO = "acme/app";

function submit(
  db: Database.Database,
  note: string,
  repo = REPO,
  sourceClient = "codex",
  extra: { type?: string; tags?: string[] } = {},
) {
  return submitPendingProposal(
    db,
    { note, ...extra },
    { repo, sourceClient },
  );
}

function expectStored(result: ReturnType<typeof submitPendingProposal>) {
  assert.equal(result.status, "stored");
  if (result.status === "rejected") throw new Error(result.message);
  return result.proposal;
}

test("migration 018 upgrades an M2.1 database and preserves pending rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-proposal-upgrade-"));
  const path = join(dir, "memory.db");
  try {
    const old = new Database(path);
    try {
      runMigrations(old);
      old.exec(`
        DROP INDEX IF EXISTS idx_memory_proposals_repo_dedupe;
        DROP TABLE memory_proposals;
        CREATE TABLE memory_proposals (
          id TEXT PRIMARY KEY,
          repo TEXT NOT NULL,
          note TEXT NOT NULL,
          type TEXT CHECK (type IS NULL OR type IN ('convention', 'bug_fix', 'reviewer_pattern', 'decision', 'issue', 'general')),
          tags TEXT NOT NULL DEFAULT '[]',
          source_client TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          dedupe_key TEXT NOT NULL
        );
        CREATE UNIQUE INDEX idx_memory_proposals_repo_dedupe
          ON memory_proposals (repo, dedupe_key);
        CREATE INDEX idx_memory_proposals_repo_created
          ON memory_proposals (repo, created_at);
      `);
      old
        .prepare(
          "DELETE FROM migrations WHERE name IN ('018_add_memory_proposal_decisions', '020_add_memory_proposal_corrections')",
        )
        .run();
      old
        .prepare(
          `INSERT INTO memory_proposals (id, repo, note, type, tags, source_client, created_at, dedupe_key)
           VALUES (?, ?, ?, 'convention', ?, ?, ?, ?)`,
        )
        .run(
          "legacy-pending",
          REPO,
          "Legacy M2.1 pending proposal",
          JSON.stringify(["legacy"]),
          "codex",
          10,
          "legacy-key",
        );
    } finally {
      old.close();
    }

    const upgraded = new Database(path);
    try {
      runMigrations(upgraded);
      runMigrations(upgraded);
      const columns = (
        upgraded.prepare("PRAGMA table_info(memory_proposals)").all() as Array<{ name: string }>
      ).map((column) => column.name);
      for (const name of ["status", "decided_at", "memory_row_id", "memory_id"]) {
        assert.ok(columns.includes(name), `missing column ${name}`);
      }
      const pending = listPendingProposals(upgraded, REPO);
      assert.equal(pending.length, 1);
      assert.equal(pending[0].id, "legacy-pending");
      assert.equal(pending[0].status, "pending");
      assert.equal(pending[0].decidedAt, null);
      assert.equal(pending[0].memoryRowId, null);
      assert.equal(pending[0].memoryId, null);
      assert.equal(pending[0].correction, null);
      const index = upgraded
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_memory_proposals_repo_dedupe'",
        )
        .get() as { sql: string };
      assert.match(index.sql, /WHERE status\s*=\s*'pending'/i);

      const rejected = rejectPendingProposal(upgraded, REPO, "legacy-pending");
      assert.equal(rejected.status, "rejected");
      const after = getProposal(upgraded, REPO, "legacy-pending");
      assert.equal(after?.status, "rejected");
      assert.equal(
        (upgraded.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n,
        0,
      );
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("approval creates one live memory visible to recall while pending and rejected stay hidden", () => {
  const ctx = createTestDb();
  try {
    const approved = expectStored(
      submit(ctx.db, "Approved fact APPROVEDVISIBLEMARKER", REPO, "codex", {
        type: "convention",
        tags: ["Tooling", "build"],
      }),
    );
    const pending = expectStored(
      submit(ctx.db, "Pending fact PENDINGONLYMARKER"),
    );
    const rejected = expectStored(
      submit(ctx.db, "Rejected fact REJECTEDONLYMARKER"),
    );

    // A workspace folder ending in "app" would otherwise resolve "acme/app" to
    // "app" in resolveRepoArg; approval must keep the proposal's stored repo.
    const workspace = join(ctx.dir, "app");
    mkdirSync(workspace);
    const approvedResult = approvePendingProposal(ctx.db, REPO, approved.id, workspace);
    assert.equal(approvedResult.status, "approved");
    if (approvedResult.status !== "approved") return;
    assert.equal(approvedResult.repeated, false);
    assert.equal(approvedResult.proposal.status, "approved");
    assert.ok(approvedResult.memoryRowId > 0);
    assert.equal(approvedResult.proposal.memoryRowId, approvedResult.memoryRowId);
    assert.equal(approvedResult.proposal.memoryId, approvedResult.memoryId);
    assert.ok(approvedResult.proposal.decidedAt !== null);

    const rejectResult = rejectPendingProposal(ctx.db, REPO, rejected.id);
    assert.equal(rejectResult.status, "rejected");
    if (rejectResult.status !== "rejected") return;
    assert.equal(rejectResult.repeated, false);
    assert.equal(rejectResult.proposal.status, "rejected");
    assert.equal(rejectResult.proposal.memoryRowId, null);
    assert.equal(rejectResult.proposal.memoryId, null);

    assert.deepEqual(listPendingProposals(ctx.db, REPO).map((p) => p.id), [pending.id]);
    assert.equal(getProposal(ctx.db, REPO, pending.id)?.status, "pending");
    assert.equal(getProposal(ctx.db, REPO, rejected.id)?.status, "rejected");

    const context = fetchRepoContext(ctx.db, REPO, 10, undefined, { recordAccess: false });
    assert.equal(context.length, 1);
    assert.equal(context[0].note, "Approved fact APPROVEDVISIBLEMARKER");
    assert.deepEqual(
      fetchRepoContext(ctx.db, REPO, 10, "APPROVEDVISIBLEMARKER", {
        searchOnly: true,
        recordAccess: false,
      }).map((row) => row.note),
      ["Approved fact APPROVEDVISIBLEMARKER"],
    );
    assert.deepEqual(
      fetchRepoContext(ctx.db, REPO, 10, "PENDINGONLYMARKER", {
        searchOnly: true,
        recordAccess: false,
      }),
      [],
    );
    assert.deepEqual(
      fetchRepoContext(ctx.db, REPO, 10, "REJECTEDONLYMARKER", {
        searchOnly: true,
        recordAccess: false,
      }),
      [],
    );
    const memory = ctx.db
      .prepare("SELECT note, repo, type, tags, source_agent FROM memories WHERE rowid = ?")
      .get(approvedResult.memoryRowId) as {
      note: string;
      repo: string;
      type: string;
      tags: string;
      source_agent: string | null;
    };
    assert.equal(memory.note, "Approved fact APPROVEDVISIBLEMARKER");
    assert.equal(memory.repo, REPO);
    assert.equal(memory.type, "convention");
    assert.match(memory.tags, /tooling/);
    assert.equal(memory.source_agent, "codex");
    const envelope = exportMemories(ctx.db);
    assert.equal(envelope.memories.length, 1);
    assert.ok(JSON.stringify(envelope).includes("APPROVEDVISIBLEMARKER"));
    assert.ok(!JSON.stringify(envelope).includes("PENDINGONLYMARKER"));
    assert.ok(!JSON.stringify(envelope).includes("REJECTEDONLYMARKER"));
  } finally {
    ctx.cleanup();
  }
});

test("approval marks an existing-live duplicate without changing the live memory", () => {
  const ctx = createTestDb();
  try {
    const liveNote = "Use pnpm workspaces for all monorepo packages.";
    const live = rememberNote(ctx.db, ctx.dir, {
      repo: REPO,
      note: liveNote,
      tags: ["existing"],
      sourceAgent: "manual",
    });
    assert.equal(live.status, "stored");
    if (live.status !== "stored") return;
    const liveId = (
      ctx.db.prepare("SELECT id FROM memories WHERE rowid = ?").get(live.rowId) as { id: string }
    ).id;
    ctx.db
      .prepare(
        "UPDATE memories SET updated_at = 123, access_count = 4, last_accessed_at = 99 WHERE rowid = ?",
      )
      .run(live.rowId);
    const snapshot = () =>
      ctx.db
        .prepare("SELECT * FROM memories ORDER BY rowid")
        .all();
    const before = snapshot();

    const proposal = expectStored(
      submit(ctx.db, liveNote, REPO, "codex", { tags: ["proposal"] }),
    );
    const result = approvePendingProposal(ctx.db, REPO, proposal.id, ctx.dir);
    assert.equal(result.status, "duplicate");
    if (result.status !== "duplicate") return;
    assert.equal(result.repeated, false);
    assert.equal(result.memoryRowId, live.rowId);
    assert.equal(result.memoryId, liveId);
    assert.equal(result.proposal.status, "duplicate");
    assert.equal(result.proposal.memoryRowId, live.rowId);
    assert.equal(result.proposal.memoryId, liveId);
    assert.deepEqual(snapshot(), before, "live memory must be untouched");
    assert.equal(listPendingProposals(ctx.db, REPO).length, 0);

    const retry = approvePendingProposal(ctx.db, REPO, proposal.id, ctx.dir);
    assert.equal(retry.status, "duplicate");
    if (retry.status === "duplicate") {
      assert.equal(retry.repeated, true);
      assert.equal(retry.memoryRowId, live.rowId);
    }
    const rejectedAfter = rejectPendingProposal(ctx.db, REPO, proposal.id);
    assert.equal(rejectedAfter.status, "duplicate");
    if (rejectedAfter.status === "duplicate") assert.equal(rejectedAfter.repeated, true);
    assert.deepEqual(snapshot(), before, "retries and rejection must leave live memory untouched");
    assert.equal(getProposal(ctx.db, REPO, proposal.id)?.status, "duplicate");
  } finally {
    ctx.cleanup();
  }
});

test("repeated decisions return prior outcomes without new memories or timestamp changes", () => {
  const ctx = createTestDb();
  try {
    const proposal = expectStored(submit(ctx.db, "Repeated approval fact REPEATAPPROVEMARKER"));
    const first = approvePendingProposal(ctx.db, REPO, proposal.id, ctx.dir);
    assert.equal(first.status, "approved");
    if (first.status !== "approved") return;
    assert.equal(first.repeated, false);
    ctx.db.prepare("UPDATE memories SET updated_at = 4242 WHERE rowid = ?").run(first.memoryRowId);
    const memoryBefore = ctx.db.prepare("SELECT * FROM memories WHERE rowid = ?").get(first.memoryRowId);

    const second = approvePendingProposal(ctx.db, REPO, proposal.id, ctx.dir);
    assert.equal(second.status, "approved");
    if (second.status === "approved") {
      assert.equal(second.repeated, true);
      assert.equal(second.memoryRowId, first.memoryRowId);
      assert.equal(second.memoryId, first.memoryId);
    }
    assert.deepEqual(
      ctx.db.prepare("SELECT * FROM memories WHERE rowid = ?").get(first.memoryRowId),
      memoryBefore,
    );
    assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 1);

    const rejectApproved = rejectPendingProposal(ctx.db, REPO, proposal.id);
    assert.equal(rejectApproved.status, "approved");
    if (rejectApproved.status === "approved") assert.equal(rejectApproved.repeated, true);

    const rejecting = expectStored(submit(ctx.db, "Repeated rejection fact REPEATREJECTMARKER"));
    const rejectOne = rejectPendingProposal(ctx.db, REPO, rejecting.id);
    assert.equal(rejectOne.status, "rejected");
    if (rejectOne.status === "rejected") assert.equal(rejectOne.repeated, false);
    const rejectTwo = rejectPendingProposal(ctx.db, REPO, rejecting.id);
    assert.equal(rejectTwo.status, "rejected");
    if (rejectTwo.status === "rejected") assert.equal(rejectTwo.repeated, true);
    const approveRejected = approvePendingProposal(ctx.db, REPO, rejecting.id, ctx.dir);
    assert.equal(approveRejected.status, "rejected");
    if (approveRejected.status === "rejected") assert.equal(approveRejected.repeated, true);
    assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 1);
    assert.equal(getProposal(ctx.db, REPO, rejecting.id)?.status, "rejected");
  } finally {
    ctx.cleanup();
  }
});

test("failed approval rolls back live memory and leaves the proposal pending", () => {
  const ctx = createTestDb();
  try {
    const proposal = expectStored(submit(ctx.db, "Approval failure fact FAILAPPROVEMARKER"));
    ctx.db.exec(`
      CREATE TRIGGER fail_approval_update
      BEFORE UPDATE ON memory_proposals
      WHEN NEW.status = 'approved'
      BEGIN SELECT RAISE(ABORT, 'synthetic approval failure'); END;
    `);
    const failed = approvePendingProposal(ctx.db, REPO, proposal.id, ctx.dir);
    assert.equal(failed.status, "failed");
    if (failed.status === "failed") {
      assert.match(failed.message, /proposal remains pending/);
      assert.doesNotMatch(failed.message, /synthetic approval failure/);
    }
    const after = getProposal(ctx.db, REPO, proposal.id);
    assert.equal(after?.status, "pending");
    assert.equal(after?.decidedAt, null);
    assert.equal(after?.memoryRowId, null);
    assert.equal(after?.memoryId, null);
    assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 0);
    assert.equal(
      (ctx.db.prepare("SELECT COUNT(*) AS n FROM memory_embeddings").get() as { n: number }).n,
      0,
    );

    const rejecting = expectStored(submit(ctx.db, "Rejection failure fact FAILREJECTMARKER"));
    ctx.db.exec(`
      CREATE TRIGGER fail_rejection_update
      BEFORE UPDATE ON memory_proposals
      WHEN NEW.status = 'rejected'
      BEGIN SELECT RAISE(ABORT, 'synthetic rejection failure'); END;
    `);
    const rejectFailed = rejectPendingProposal(ctx.db, REPO, rejecting.id);
    assert.equal(rejectFailed.status, "failed");
    const rejectAfter = getProposal(ctx.db, REPO, rejecting.id);
    assert.equal(rejectAfter?.status, "pending");
    assert.equal(rejectAfter?.decidedAt, null);
    assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 0);
  } finally {
    ctx.cleanup();
  }
});

function runDecider(
  dbPath: string,
  repo: string,
  id: string,
  action: "approve" | "reject",
  workspace: string,
  start: number,
) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(
      process.execPath,
      [
        tsxCli,
        "tests/fixtures/proposal-decider.ts",
        dbPath,
        repo,
        id,
        action,
        workspace,
        String(start),
      ],
      { env: { ...process.env } },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (data) => (out += data));
    child.stderr.on("data", (data) => (err += data));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("concurrent approve and reject leave one consistent outcome", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-proposal-concurrent-decision-"));
  const dbPath = join(dir, "memory.db");
  const workspace = join(dir, "workspace");
  try {
    mkdirSync(workspace);
    initDb(dbPath);
    closeDb();
    const setupDb = new Database(dbPath);
    let id: string;
    try {
      id = expectStored(
        submit(setupDb, "Concurrent decision fact CONCURRENTDECISIONMARKER", REPO, "codex"),
      ).id;
    } finally {
      setupDb.close();
    }

    const start = Date.now() + 1500;
    const [approveResult, rejectResult] = await Promise.all([
      runDecider(dbPath, REPO, id, "approve", workspace, start),
      runDecider(dbPath, REPO, id, "reject", workspace, start),
    ]);
    assert.equal(approveResult.code, 0, approveResult.err);
    assert.equal(rejectResult.code, 0, rejectResult.err);
    const approved = JSON.parse(approveResult.out) as Record<string, unknown>;
    const rejected = JSON.parse(rejectResult.out) as Record<string, unknown>;
    assert.ok(["approved", "rejected"].includes(String(approved.status)), approveResult.out);
    assert.equal(approved.status, rejected.status, `${approveResult.out} / ${rejectResult.out}`);
    const repeated = [approved.repeated, rejected.repeated].filter(Boolean);
    assert.equal(repeated.length, 1, "one decision wins, the other returns the prior outcome");

    const db = new Database(dbPath);
    try {
      const proposal = getProposal(db, REPO, id);
      const memories = db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number };
      assert.equal(listPendingProposals(db, REPO).length, 0);
      if (approved.status === "approved") {
        assert.equal(proposal?.status, "approved");
        assert.equal(approved.memoryRowId, rejected.memoryRowId);
        assert.equal(approved.memoryId, rejected.memoryId);
        assert.equal(memories.n, 1);
      } else {
        assert.equal(proposal?.status, "rejected");
        assert.equal(memories.n, 0);
      }
    } finally {
      db.close();
    }
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function cliSetup() {
  const dir = mkdtempSync(join(tmpdir(), "fossel-proposal-cli-"));
  const project = join(dir, "proj");
  mkdirSync(project);
  // Outside Git the workspace key is `proj~<hash of the physical directory>`.
  const key = canonicalRepoName(project).canonical;
  const dbPath = join(dir, "memory.db");
  const db = new Database(dbPath);
  runMigrations(db);
  let p1: string;
  let p2: string;
  let p3: string;
  try {
    p1 = expectStored(
      submitPendingProposal(
        db,
        { note: "Approve this CLI proposal CLIAPPROVEMARKER", type: "convention", tags: ["cli"] },
        { repo: key, sourceClient: "codex" },
      ),
    ).id;
    p2 = expectStored(
      submitPendingProposal(
        db,
        { note: "Other repo proposal OTHERREPOMARKER" },
        { repo: "other/repo", sourceClient: "codex" },
      ),
    ).id;
    p3 = expectStored(
      submitPendingProposal(
        db,
        { note: "Reject this CLI proposal CLIREJECTMARKER" },
        { repo: key, sourceClient: "claude" },
      ),
    ).id;
  } finally {
    db.close();
  }
  const run = (input: string) =>
    spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
      cwd: project,
      env: { ...process.env, FOSSEL_DB_PATH: dbPath },
      input,
      encoding: "utf8",
    });
  const withDb = <T>(fn: (db: Database.Database) => T): T => {
    const opened = new Database(dbPath);
    try {
      return fn(opened);
    } finally {
      opened.close();
    }
  };
  return {
    dir,
    project,
    key,
    dbPath,
    ids: { p1, p2, p3 },
    run,
    withDb,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

test("real CLI lists and shows scoped proposals and refuses unknown or out-of-scope IDs", () => {
  const s = cliSetup();
  try {
    const initial = s.run("proposals\nquit\n");
    assert.equal(initial.status, 0, initial.stderr);
    assert.match(initial.stdout, /Fossel inspector - proj~[0-9a-f]{12} \(0 live, 2 pending proposals; run "proposals"\)/);
    assert.match(initial.stdout, /CLIAPPROVEMARKER/);
    const listed = s.run(
      `repo all\nproposals\nrepo ${s.key}\nproposals\nproposal ${s.ids.p1}\nquit\n`,
    );
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /Proposal review needs one repo/);
    assert.match(listed.stdout, /Scope: proj~[0-9a-f]{12} \(0 live\)/);
    assert.match(listed.stdout, new RegExp(s.ids.p1));
    assert.match(listed.stdout, /CLIAPPROVEMARKER/);
    assert.doesNotMatch(listed.stdout, /OTHERREPOMARKER/);
    assert.doesNotMatch(listed.stdout, new RegExp(s.ids.p2));
    assert.match(listed.stdout, new RegExp(`Proposal ${s.ids.p1}`));
    assert.match(listed.stdout, /Status:\s+pending/);
    assert.match(listed.stdout, /Repo:\s+proj/);
    assert.match(listed.stdout, /Tags:\s+cli/);
    assert.match(listed.stdout, /Source:\s+codex/);
    assert.match(listed.stdout, /Approve this CLI proposal CLIAPPROVEMARKER/);
    assert.doesNotMatch(listed.stdout, /\u001b\[/, "piped output has no ANSI codes");

    const unknown = s.run("proposal does-not-exist\nquit\n");
    const outOfScope = s.run(`proposal ${s.ids.p2}\nquit\n`);
    assert.equal(unknown.status, 0);
    assert.equal(outOfScope.status, 0);
    const notFoundLines = (text: string) =>
      text.split(/\r?\n/).filter((line) => line.includes("Proposal not found."));
    assert.deepEqual(notFoundLines(unknown.stdout), ["Proposal not found."]);
    assert.deepEqual(notFoundLines(outOfScope.stdout), ["Proposal not found."]);
    assert.doesNotMatch(outOfScope.stdout, /OTHERREPOMARKER/);

    const outDecision = s.run(`approve ${s.ids.p2}\nquit\n`);
    assert.match(outDecision.stdout, /Proposal not found\./);
    assert.doesNotMatch(outDecision.stdout, /Approve proposal/);
    const outReject = s.run(`reject ${s.ids.p2}\ny\nquit\n`);
    assert.match(outReject.stdout, /Proposal not found\./);
    assert.doesNotMatch(outReject.stdout, /Reject proposal/);
    assert.equal(s.withDb((db) => getProposal(db, "other/repo", s.ids.p2)?.status), "pending");

    const missing = s.run("proposal\napprove\nreject\nquit\n");
    assert.equal((missing.stdout.match(/Missing proposal id/g) ?? []).length, 3);
  } finally {
    s.cleanup();
  }
});

test("real CLI confirms, cancels, approves, rejects and retries proposals safely", () => {
  const s = cliSetup();
  try {
    const cancelled = s.run(`approve ${s.ids.p1}\nn\nproposals\nquit\n`);
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.match(cancelled.stdout, new RegExp(`Approve proposal ${s.ids.p1} in proj~[0-9a-f]{12}\\?`));
    assert.match(cancelled.stdout, /Cancelled\. Nothing was approved\./);
    assert.match(cancelled.stdout, /CLIAPPROVEMARKER/);
    assert.equal(s.withDb((db) => getProposal(db, s.key, s.ids.p1)?.status), "pending");

    const eof = s.run(`approve ${s.ids.p1}\n`);
    assert.match(eof.stdout, /Input ended before confirmation\. Nothing was approved\./);
    assert.equal(s.withDb((db) => getProposal(db, s.key, s.ids.p1)?.status), "pending");

    const approved = s.run(
      `approve ${s.ids.p1}\ny\nproposal ${s.ids.p1}\nproposals\nquit\n`,
    );
    assert.equal(approved.status, 0, approved.stderr);
    assert.match(approved.stdout, /Approved proposal; saved memory \d+ \(legacy: [^)]+\)\./);
    assert.match(approved.stdout, /Status:\s+approved/);
    assert.match(approved.stdout, /Memory:\s+\d+ \(legacy:/);
    assert.doesNotMatch(approved.stdout, /CLIAPPROVEMARKER.*\n.*\n.*CLIAPPROVEMARKER/);
    const approvedState = s.withDb((db) => ({
      memoryCount: (db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n,
      status: getProposal(db, s.key, s.ids.p1)?.status,
      pending: listPendingProposals(db, s.key).map((p) => p.id),
      otherStatus: getProposal(db, "other/repo", s.ids.p2)?.status,
    }));
    assert.equal(approvedState.memoryCount, 1);
    assert.equal(approvedState.status, "approved");
    assert.deepEqual(approvedState.pending, [s.ids.p3]);
    assert.equal(approvedState.otherStatus, "pending");
    const recalled = s.withDb((db) =>
      fetchRepoContext(db, s.key, 10, undefined, { recordAccess: false }).map((r) => r.note),
    );
    assert.deepEqual(recalled, ["Approve this CLI proposal CLIAPPROVEMARKER"]);

    const fixedRow = s.withDb((db) => {
      const row = db
        .prepare("SELECT rowid AS row_id FROM memories WHERE note LIKE '%CLIAPPROVEMARKER%'")
        .get() as { row_id: number };
      db.prepare("UPDATE memories SET updated_at = 5555 WHERE rowid = ?").run(row.row_id);
      return row.row_id;
    });
    const retry = s.run(`approve ${s.ids.p1}\ny\nquit\n`);
    assert.match(retry.stdout, /Proposal was already approved; memory \d+ \(legacy: [^)]+\) is unchanged\./);
    const retryState = s.withDb((db) => ({
      count: (db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n,
      updated: (db.prepare("SELECT updated_at FROM memories WHERE rowid = ?").get(fixedRow) as { updated_at: number }).updated_at,
    }));
    assert.deepEqual(retryState, { count: 1, updated: 5555 });

    const cancelReject = s.run(`reject ${s.ids.p3}\nn\nproposal ${s.ids.p3}\nquit\n`);
    assert.match(cancelReject.stdout, new RegExp(`Reject proposal ${s.ids.p3} in proj~[0-9a-f]{12}\\?`));
    assert.match(cancelReject.stdout, /Cancelled\. Nothing was rejected\./);
    assert.match(cancelReject.stdout, /Status:\s+pending/);
    assert.equal(s.withDb((db) => getProposal(db, s.key, s.ids.p3)?.status), "pending");

    const rejected = s.run(`reject ${s.ids.p3}\ny\nproposal ${s.ids.p3}\nquit\n`);
    assert.equal(rejected.status, 0, rejected.stderr);
    assert.match(rejected.stdout, /Rejected proposal; no memory was created\./);
    assert.match(rejected.stdout, /Status:\s+rejected/);
    assert.match(rejected.stdout, /Memory:\s+-/);
    const retryReject = s.run(`reject ${s.ids.p3}\ny\napprove ${s.ids.p3}\ny\nquit\n`);
    assert.match(retryReject.stdout, /Proposal was already rejected; nothing changed\./);
    assert.match(retryReject.stdout, /Proposal was already rejected; nothing was approved\./);
    const finalState = s.withDb((db) => ({
      memoryCount: (db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n,
      status: getProposal(db, s.key, s.ids.p3)?.status,
      pendingProj: listPendingProposals(db, s.key).length,
    }));
    assert.deepEqual(finalState, { memoryCount: 1, status: "rejected", pendingProj: 0 });
  } finally {
    s.cleanup();
  }
});

function gitIn(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    { cwd, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function makeTrackedRepo(root: string, name: string, content: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "config.ts"), content);
  gitIn(dir, "init", "-q");
  gitIn(dir, "add", "src/config.ts");
  gitIn(dir, "commit", "-qm", "init");
  return { dir, blob: gitIn(dir, "rev-parse", "HEAD:src/config.ts") };
}

function reviewCliSetup() {
  const dir = mkdtempSync(join(tmpdir(), "fossel-proposal-checkout-"));
  const repoA = makeTrackedRepo(dir, "repo-a", "export const deployColor = 'red';\n");
  const repoB = makeTrackedRepo(dir, "repo-b", "export const deployColor = 'blue';\n");
  // Remotes give the checkouts `github.com/acme/repo-a` and `github.com/acme/repo-b` keys.
  gitIn(repoA.dir, "remote", "add", "origin", "https://github.com/acme/repo-a.git");
  gitIn(repoB.dir, "remote", "add", "origin", "https://github.com/acme/repo-b.git");
  const dbPath = join(dir, "memory.db");
  const db = new Database(dbPath);
  runMigrations(db);
  const proposalA = expectStored(
    submitPendingProposal(
      db,
      { note: "Repo A pending proposal for initial scope." },
      { repo: "github.com/acme/repo-a", sourceClient: "codex" },
    ),
  ).id;
  const proposalB = expectStored(
    submitPendingProposal(
      db,
      { note: "Deploy color is configured in src/config.ts for this service." },
      { repo: "github.com/acme/repo-b", sourceClient: "codex" },
    ),
  ).id;
  const proposalB2 = expectStored(
    submitPendingProposal(
      db,
      { note: "Deployment settings live in src/config.ts for the blue service." },
      { repo: "github.com/acme/repo-b", sourceClient: "codex" },
    ),
  ).id;
  db.close();
  const run = (cwd: string, input: string) =>
    spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
      cwd,
      env: { ...process.env, FOSSEL_DB_PATH: dbPath },
      input,
      encoding: "utf8",
    });
  const withDb = <T>(fn: (db: Database.Database) => T): T => {
    const opened = new Database(dbPath);
    try {
      return fn(opened);
    } finally {
      opened.close();
    }
  };
  return {
    dir,
    repoA,
    repoB,
    dbPath,
    ids: { proposalA, proposalB, proposalB2 },
    run,
    withDb,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

test("real CLI cross-checkout approval never records file refs from the review checkout", () => {
  const s = reviewCliSetup();
  try {
    const result = s.run(
      s.repoA.dir,
      `repo github.com/acme/repo-b\napprove ${s.ids.proposalB}\ny\nquit\n`,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Approved proposal; saved memory/);
    const state = s.withDb((db) => {
      const memory = db
        .prepare("SELECT rowid AS row_id, repo, note FROM memories WHERE repo = 'github.com/acme/repo-b'")
        .get() as { row_id: number; repo: string; note: string } | undefined;
      const refs = memory
        ? db
            .prepare(
              "SELECT path, blob_sha, tracked FROM memory_file_refs WHERE memory_rowid = ?",
            )
            .all(memory.row_id)
        : [];
      return { memory, refs, proposalStatus: getProposal(db, "github.com/acme/repo-b", s.ids.proposalB)?.status };
    });
    assert.equal(state.proposalStatus, "approved");
    assert.equal(state.memory?.repo, "github.com/acme/repo-b");
    assert.match(state.memory?.note ?? "", /src\/config\.ts/);
    assert.deepEqual(state.refs, [], "different checkout must not contribute file refs");
    assert.ok(
      !state.refs.some((ref) => (ref as { blob_sha: string }).blob_sha === s.repoA.blob),
      "repo A blob sha must never be attached to repo B",
    );

    const unverifiable = s.withDb((db) => {
      const pending = expectStored(
        submitPendingProposal(
          db,
          { note: "Unverifiable checkout fact mentions src/config.ts." },
          { repo: "github.com/acme/repo-b", sourceClient: "codex" },
        ),
      );
      const approved = approvePendingProposal(
        db,
        "github.com/acme/repo-b",
        pending.id,
        join(s.dir, "does-not-exist"),
      );
      assert.equal(approved.status, "approved");
      if (approved.status !== "approved") return null;
      const refs = db
        .prepare("SELECT path FROM memory_file_refs WHERE memory_rowid = ?")
        .all(approved.memoryRowId);
      return { refs, repo: (db.prepare("SELECT repo FROM memories WHERE rowid = ?").get(approved.memoryRowId) as { repo: string }).repo };
    });
    assert.deepEqual(unverifiable, { refs: [], repo: "github.com/acme/repo-b" });
  } finally {
    s.cleanup();
  }
});

test("real CLI approval without capture-checkout provenance records no file refs while ordinary remember still tracks refs", () => {
  const s = reviewCliSetup();
  try {
    const result = s.run(
      s.repoB.dir,
      `approve ${s.ids.proposalB2}\ny\nquit\n`,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Approved proposal; saved memory/);
    const state = s.withDb((db) => {
      const memory = db
        .prepare(
          "SELECT rowid AS row_id, repo FROM memories WHERE repo = 'github.com/acme/repo-b' ORDER BY rowid DESC LIMIT 1",
        )
        .get() as { row_id: number; repo: string } | undefined;
      const refs = memory
        ? db
            .prepare(
              "SELECT path, blob_sha, tracked FROM memory_file_refs WHERE memory_rowid = ? ORDER BY path",
            )
            .all(memory.row_id)
        : [];
      return { memory, refs };
    });
    assert.equal(state.memory?.repo, "github.com/acme/repo-b");
    // M2.2 cannot verify the capture checkout, even when reviewing from the
    // same path, so approval records no checkout-dependent refs.
    assert.deepEqual(state.refs, []);
    assert.ok(
      !state.refs.some((ref) => (ref as { blob_sha: string }).blob_sha === s.repoA.blob),
    );

    const defaultRememberRefs = s.withDb((db) => {
      const result = rememberNote(db, s.repoB.dir, {
        repo: "github.com/acme/repo-b",
        note: "Ordinary remember still tracks src/config.ts.",
        infer: false,
        sourceAgent: "codex",
      });
      assert.equal(result.status, "stored");
      if (result.status !== "stored") return [];
      return db
        .prepare("SELECT path, blob_sha, tracked FROM memory_file_refs WHERE memory_rowid = ?")
        .all(result.rowId);
    });
    assert.deepEqual(defaultRememberRefs, [
      { path: "src/config.ts", blob_sha: s.repoB.blob, tracked: 1 },
    ]);
  } finally {
    s.cleanup();
  }
});

test("real CLI approval from a same-basename remote-less checkout does not inherit its file refs", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-proposal-same-basename-"));
  try {
    const repoA = makeTrackedRepo(join(dir, "a"), "project", "export const deployColor = 'red';\n");
    const repoB = makeTrackedRepo(join(dir, "b"), "project", "export const deployColor = 'blue';\n");
    const dbPath = join(dir, "memory.db");
    const db = new Database(dbPath);
    let proposalId: string;
    try {
      runMigrations(db);
      proposalId = expectStored(
        submitPendingProposal(
          db,
          { note: "Deploy color settings are in src/config.ts for the blue service." },
          { repo: "project", sourceClient: "codex" },
        ),
      ).id;
    } finally {
      db.close();
    }

    const result = spawnSync(
      process.execPath,
      [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"],
      {
        cwd: repoA.dir,
        env: { ...process.env, FOSSEL_DB_PATH: dbPath },
        // The proposal is under the older bare key, so the reviewer selects it explicitly.
        input: `repo project\napprove ${proposalId}\ny\nquit\n`,
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Approved proposal; saved memory/);

    const reopened = new Database(dbPath);
    try {
      const memory = reopened
        .prepare("SELECT rowid AS row_id, repo FROM memories WHERE repo = 'project'")
        .get() as { row_id: number; repo: string } | undefined;
      assert.equal(memory?.repo, "project");
      const refs = reopened
        .prepare("SELECT path, blob_sha FROM memory_file_refs WHERE memory_rowid = ?")
        .all(memory!.row_id) as Array<{ path: string; blob_sha: string }>;
      assert.deepEqual(refs, [], "same-basename checkout A must not contribute file refs");
      assert.ok(!refs.some((ref) => ref.blob_sha === repoA.blob));
      assert.ok(!refs.some((ref) => ref.blob_sha === repoB.blob));
      assert.equal(getProposal(reopened, "project", proposalId)?.status, "approved");
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("real CLI renders proposal fields without raw terminal controls", () => {
  const s = cliSetup();
  try {
    s.withDb((db) => {
      db.prepare(
        `INSERT INTO memory_proposals
          (id, repo, note, type, tags, source_client, created_at, dedupe_key, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      ).run(
        "evil-proposal",
        s.key,
        "Line\u001b[31m RED\tTab\r\nSecond",
        "convention",
        JSON.stringify(["\u001b[32mtag"]),
        "bad\u001b[0m",
        100,
        "evil-dedupe",
      );
    });
    const result = s.run("proposals\nproposal evil-proposal\nquit\n");
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /\u001b/);
    assert.match(result.stdout, /\?\[31m RED/);
    assert.match(result.stdout, /\?\[32mtag/);
    assert.match(result.stdout, /bad\?\[0m/);
    assert.match(result.stdout, /Line\?\[31m RED  Tab/);
    assert.match(result.stdout, /Second/);
  } finally {
    s.cleanup();
  }
});
