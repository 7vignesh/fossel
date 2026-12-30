import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runMigrations } from "../src/db/migrate.js";
import { normalizeText } from "../src/lib/dedupe.js";
import { exportMemories } from "../src/lib/portability.js";
import { approvePendingProposal, getProposal, submitPendingProposal } from "../src/lib/proposals.js";
import { insertMemory, repoKey } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("FOSSEL_") &&
        !["CLAUDE_PROJECT_DIR", "CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT"].includes(key),
    ),
  );
}

interface Session {
  dir: string;
  workspace: string;
  repo: string;
  dbPath: string;
  client: Client;
  close: () => Promise<void>;
  cleanup: () => void;
}

async function connectSession(options: { tools?: string; clientName?: string } = {}): Promise<Session> {
  const dir = mkdtempSync(join(tmpdir(), "fossel-proposal-correction-"));
  const workspace = join(dir, "project");
  mkdirSync(workspace, { recursive: true });
  const dbPath = join(dir, "memory.db");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, join(ROOT, "src", "index.ts")],
    cwd: workspace,
    env: {
      ...cleanEnv(),
      FOSSEL_DB_PATH: dbPath,
      FOSSEL_WORKSPACE: workspace,
      FOSSEL_NO_UPDATE_NOTICE: "1",
      FOSSEL_TOOLS: options.tools ?? "core,propose_memory",
    },
  });
  const client = new Client({ name: options.clientName ?? "claude-code", version: "1.0.0" });
  await client.connect(transport);
  return {
    dir,
    workspace,
    repo: repoKey(workspace),
    dbPath,
    client,
    close: () => client.close(),
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

function toolText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.find((item) => item.type === "text")?.text ?? "";
}

function toolError(result: unknown): boolean {
  return Boolean((result as { isError?: boolean }).isError);
}

function cli(s: Session, input: string) {
  const result = spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
    cwd: s.workspace,
    input,
    encoding: "utf8",
    env: {
      ...cleanEnv(),
      FOSSEL_DB_PATH: s.dbPath,
      FOSSEL_WORKSPACE: s.workspace,
      FOSSEL_NO_UPDATE_NOTICE: "1",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function withDb<T>(s: Session, fn: (db: Database.Database) => T): T {
  const db = new Database(s.dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function remember(s: Session, note: string, type = "convention"): Promise<{ rowId: number; id: string }> {
  const result = await s.client.callTool({ name: "remember", arguments: { note, type } });
  assert.equal(toolError(result), false, toolText(result));
  return withDb(s, (db) => {
    const row = db
      .prepare("SELECT rowid AS row_id, id FROM memories WHERE repo = ? AND note = ? ORDER BY rowid DESC LIMIT 1")
      .get(s.repo, note) as { row_id: number; id: string } | undefined;
    assert.ok(row, `seeded memory not found: ${note}`);
    return { rowId: row.row_id, id: row.id };
  });
}

async function search(s: Session, query: string): Promise<string> {
  const result = await s.client.callTool({
    name: "search_memory",
    arguments: { query, repo: s.repo },
  });
  return toolText(result);
}

async function proposeCorrection(
  s: Session,
  note: string,
  supersedes_id: number | string,
): Promise<{ text: string; isError: boolean }> {
  const result = await s.client.callTool({
    name: "propose_memory",
    arguments: { note, type: "convention", tags: ["correction"], supersedes_id },
  });
  return { text: toolText(result), isError: toolError(result) };
}

function proposalId(text: string): string {
  const id = /proposal ([A-Za-z0-9_-]+) for project~[0-9a-f]{12}/.exec(text)?.[1];
  assert.ok(id, text);
  return id;
}

function latestProposalId(s: Session): string {
  return withDb(s, (db) => {
    const row = db
      .prepare("SELECT id FROM memory_proposals WHERE repo = ? ORDER BY rowid DESC LIMIT 1")
      .get(s.repo) as { id: string } | undefined;
    assert.ok(row, "no proposal stored");
    return row.id;
  });
}

interface MemoryRow {
  rowid: number;
  id: string;
  repo: string;
  type: string;
  note: string;
  pinned: number;
  valid_to: number | null;
  metadata_json: string;
}

function memoryRow(s: Session, rowId: number): MemoryRow {
  return withDb(s, (db) => db.prepare("SELECT rowid, id, repo, type, note, pinned, valid_to, metadata_json FROM memories WHERE rowid = ?").get(rowId) as MemoryRow);
}

function memoryCount(s: Session): number {
  return withDb(s, (db) => (db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n);
}

function edges(s: Session, type: string): Array<{ src_id: string; dst_id: string }> {
  return withDb(s, (db) => db.prepare("SELECT src_id, dst_id FROM memory_edges WHERE type = ? ORDER BY rowid").all(type) as Array<{ src_id: string; dst_id: string }>);
}

async function closeSession(s: Session): Promise<void> {
  await s.close().catch(() => undefined);
  s.cleanup();
}

test("correction lifecycle: MCP proposal, review, approval, historical target, recallable replacement and provenance", { timeout: 180_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    const oldNote = `Deployments go out every Friday morning. deltaoak runs the release.\nSecond line of the old convention stays here.`;
    const newNote = `Deployments go out every Tuesday morning. sigmapine runs the release.\nSecond line of the correction stays here.`;
    const target = await remember(s, oldNote);
    assert.match(await search(s, "deltaoak"), /Deployments go out every Friday morning/);

    const proposed = await proposeCorrection(s, newNote, target.rowId);
    assert.equal(proposed.isError, false, proposed.text);
    assert.match(proposed.text, new RegExp(`Queued correction proposal \\S+ for project~[0-9a-f]{12} \\(replaces memory #${target.rowId}, stable id ${target.id}; type convention, tags: correction\\)\\.`));
    const id = proposalId(proposed.text);

    const stored = withDb(s, (db) => getProposal(db, s.repo, id));
    assert.ok(stored);
    assert.equal(stored.status, "pending");
    assert.equal(stored.correction?.memoryId, target.id);
    assert.equal(stored.correction?.rowId, target.rowId);
    assert.equal(stored.correction?.repo, s.repo);
    assert.equal(stored.correction?.note, oldNote);
    assert.match(stored.correction?.fingerprint ?? "", /^[0-9a-f]{64}$/);
    assert.equal(memoryCount(s), 1, "pending correction creates no durable memory");

    // Pending correction leaves recall and target unchanged.
    assert.doesNotMatch(await search(s, "sigmapine"), /Deployments go out every Tuesday morning/);
    assert.match(await search(s, "deltaoak"), /Deployments go out every Friday morning/);

    const review = cli(s, `proposal ${id}\nquit\n`);
    assert.match(review, new RegExp(`Target: {3}#${target.rowId} \\(stable id: ${target.id}\\) - live \\(reviewed content matches`));
    assert.ok(review.includes("Original memory (reviewed when proposed):"));
    assert.ok(review.includes("Second line of the old convention stays here."));
    assert.ok(review.includes("Proposed replacement:"));
    assert.ok(review.includes("Second line of the correction stays here."));
    assert.match(review, /Status:\s+pending/);

    const approvePreview = cli(s, `approve ${id}\nn\nquit\n`);
    assert.match(approvePreview, /Approve correction proposal/);
    assert.ok(approvePreview.includes("Second line of the old convention stays here."), "approval preview shows the complete original");
    assert.ok(approvePreview.includes("Second line of the correction stays here."), "approval preview shows the complete replacement");
    assert.match(approvePreview, /Effect: approval atomically saves the proposed replacement, marks the reviewed target historical/);
    assert.match(approvePreview, /Cancelled\. Nothing was approved\./);
    assert.equal(memoryCount(s), 1);
    assert.equal(memoryRow(s, target.rowId).valid_to, null);

    const approved = cli(s, `approve ${id}\ny\nquit\n`);
    assert.match(approved, /Approved correction proposal; saved replacement memory (\d+) \(legacy: ([^)]+)\); target memory #\d+ \(stable id [^)]+\) is now historical\./);
    const replacement = withDb(s, (db) => {
      const p = getProposal(db, s.repo, id);
      assert.ok(p);
      return { p, row: db.prepare("SELECT rowid AS row_id, id, note, repo FROM memories WHERE id = ?").get(p.memoryId!) as { row_id: number; id: string; note: string; repo: string } };
    });
    assert.equal(replacement.p.status, "approved");
    assert.equal(replacement.row.note, newNote);
    assert.equal(replacement.row.repo, s.repo);

    const oldRow = memoryRow(s, target.rowId);
    assert.ok(oldRow.valid_to, "the old memory is historical");
    const oldMeta = JSON.parse(oldRow.metadata_json) as { changelog: Array<Record<string, unknown>> };
    const supersededEntry = oldMeta.changelog.at(-1)!;
    assert.equal(supersededEntry.action, "superseded");
    assert.equal(supersededEntry.superseded_by, replacement.row.row_id);
    assert.equal(supersededEntry.superseded_by_id, replacement.row.id);
    assert.deepEqual(edges(s, "supersedes"), [{ src_id: replacement.row.id, dst_id: target.id }]);
    assert.equal(memoryCount(s), 2);

    assert.match(await search(s, "sigmapine"), /Deployments go out every Tuesday morning/, "the replacement is recallable");
    assert.doesNotMatch(await search(s, "deltaoak"), /Deployments go out every Friday morning/, "the historical memory is excluded from recall");

    const history = cli(s, `history ${target.rowId}\nshow ${replacement.row.row_id}\nproposal ${id}\nquit\n`);
    assert.match(history, /Status:\s+superseded \(historical; excluded from live recall and search\)/);
    assert.match(history, new RegExp(`Replacement: #${replacement.row.row_id} - live \\(updated \\d{4}-\\d{2}-\\d{2}\\) \\(stable id ${replacement.row.id}\\)`));
    assert.match(history, new RegExp(`superseded by #${replacement.row.row_id} \\(stable id ${replacement.row.id}\\)`));
    assert.match(history, new RegExp(`Proposal: ${id}`));
    assert.match(history, /Proposer:\s+claude-code/);
    assert.match(history, /Status:\s+approved/);
    assert.match(history, /Target:\s+.*superseded/);

    const exported = withDb(s, (db) => exportMemories(db).memories);
    assert.ok(exported.some((memory) => memory.id === target.id && memory.valid_to !== null));
    assert.ok(exported.some((memory) => memory.id === replacement.row.id && memory.valid_to === null));

    const repeat = cli(s, `approve ${id}\ny\nquit\n`);
    assert.match(repeat, /Proposal was already approved; memory \d+ \(legacy: [^)]+\) is unchanged\./);
    assert.equal(memoryCount(s), 2);
    assert.equal(JSON.parse(memoryRow(s, target.rowId).metadata_json).changelog.length, 2);
  } finally {
    await closeSession(s);
  }
});

test("correction submission validates target scope, stable ids, target-scoped dedupe and ordinary compatibility", { timeout: 180_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    const target = await remember(s, "Use yarn classic for the legacy workspace.");
    const other = await remember(s, "Use npm ci in continuous integration.");
    const replacementNote = "Use pnpm workspaces for the legacy workspace.";

    const byStable = await proposeCorrection(s, replacementNote, target.id);
    assert.equal(byStable.isError, false, byStable.text);
    const id = proposalId(byStable.text);
    assert.match(byStable.text, new RegExp(`replaces memory #${target.rowId}, stable id ${target.id}`));

    const duplicate = await proposeCorrection(s, replacementNote, target.rowId);
    assert.equal(duplicate.isError, false);
    assert.match(duplicate.text, new RegExp(`Duplicate pending correction proposal ${id}`));
    assert.equal(withDb(s, (db) => (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n), 1);

    // The same note as an ordinary proposal has a separate key and remains compatible.
    const ordinary = await s.client.callTool({ name: "propose_memory", arguments: { note: replacementNote } });
    assert.equal(toolError(ordinary), false, toolText(ordinary));
    assert.match(toolText(ordinary), /Queued memory proposal \S+ for project~[0-9a-f]{12} \(type unspecified, tags: none\)\./);
    assert.notEqual(proposalId(toolText(ordinary)), id);
    assert.equal(withDb(s, (db) => (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n), 2);

    // Another target with the same proposed note gets its own pending correction.
    const otherCorrection = await proposeCorrection(s, replacementNote, other.rowId);
    assert.equal(otherCorrection.isError, false, otherCorrection.text);
    assert.notEqual(proposalId(otherCorrection.text), id);
    assert.equal(withDb(s, (db) => (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n), 3);

    for (const bad of [99999, -1, 0, 1.5]) {
      const result = await proposeCorrection(s, "Invalid target note.", bad);
      if (bad === -1 || bad === 0 || bad === 1.5) {
        assert.equal(result.isError, true, `numeric id ${bad} must be rejected`);
      } else {
        assert.equal(result.isError, true);
        assert.match(result.text, /correction target memory was not found/);
      }
    }
    const controlId = "bad\u0001id";
    const badStable = await proposeCorrection(s, "Invalid target note.", controlId);
    assert.equal(badStable.isError, true);
    assert.match(badStable.text, /correction target memory was not found|unsupported|invalid/i);
    const notFound = await proposeCorrection(s, "Missing target note.", 99999);
    assert.equal(notFound.isError, true);
    assert.match(notFound.text, /correction target memory was not found; not proposed\./);

    // A memory in another repository cannot be targeted.
    const foreignRow = withDb(s, (db) => insertMemory(db, "other/repo", "Foreign repository memory."));
    const foreign = await proposeCorrection(s, "Cross repository replacement.", foreignRow);
    assert.equal(foreign.isError, true);
    assert.match(foreign.text, /correction target memory belongs to another repository; not proposed\./);

    // A retired target cannot be targeted.
    const superseded = cli(s, `supersede ${target.rowId} ${other.rowId}\ny\nquit\n`);
    assert.match(superseded, /Superseded memory/);
    const retired = await proposeCorrection(s, "Replacement after retirement.", target.id);
    assert.equal(retired.isError, true);
    assert.match(retired.text, /correction target memory is no longer live; not proposed\./);
    assert.equal(memoryCount(s), 3);
  } finally {
    await closeSession(s);
  }
});

test("correction rejection and cancellation leave memories unchanged", { timeout: 180_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    const target = await remember(s, "Feature flags live in flags.json.");
    const proposed = await proposeCorrection(s, "Feature flags live in config/flags.json.", target.rowId);
    const id = proposalId(proposed.text);
    const before = withDb(s, (db) => db.prepare("SELECT * FROM memories ORDER BY rowid").all());

    const cancelApprove = cli(s, `approve ${id}\nn\nquit\n`);
    assert.match(cancelApprove, /Cancelled\. Nothing was approved\./);
    const cancelReject = cli(s, `reject ${id}\nn\nquit\n`);
    assert.match(cancelReject, /Cancelled\. Nothing was rejected\./);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, id)?.status), "pending");

    const rejected = cli(s, `reject ${id}\ny\nproposal ${id}\nquit\n`);
    assert.match(rejected, /Rejected proposal; no memory was created\./);
    assert.match(rejected, /Status:\s+rejected/);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, id)?.status), "rejected");
    assert.deepEqual(withDb(s, (db) => db.prepare("SELECT * FROM memories ORDER BY rowid").all()), before);
    assert.deepEqual(edges(s, "supersedes"), []);
    assert.match(cli(s, `approve ${id}\ny\nquit\n`), /Proposal was already rejected; nothing was approved\./);
    assert.match(cli(s, `reject ${id}\ny\nquit\n`), /Proposal was already rejected; nothing changed\./);
    assert.equal(memoryCount(s), 1);
  } finally {
    await closeSession(s);
  }
});

test("correction approval refuses changed, missing, retired and cross-repository targets without partial writes", { timeout: 240_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    // Changed target after proposal.
    const changed = await remember(s, "Changed target original one.");
    const changedProposal = proposalId((await proposeCorrection(s, "Changed target replacement one.", changed.rowId)).text);
    withDb(s, (db) => db.prepare("UPDATE memories SET note = ?, updated_at = updated_at + 10 WHERE rowid = ?").run("Changed target edited one.", changed.rowId));
    const changedOut = cli(s, `approve ${changedProposal}\ny\nquit\n`);
    assert.match(changedOut, new RegExp(`Correction target memory changed after the proposal was reviewed\\. Nothing was approved; reload it with \`proposal ${changedProposal}\` and reconfirm\\.`));
    assert.equal(memoryRow(s, changed.rowId).valid_to, null);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, changedProposal)?.status), "pending");

    // Missing target after proposal.
    const missing = await remember(s, "Missing target original two.");
    const missingProposal = proposalId((await proposeCorrection(s, "Missing target replacement two.", missing.rowId)).text);
    withDb(s, (db) => db.prepare("DELETE FROM memories WHERE rowid = ?").run(missing.rowId));
    const missingOut = cli(s, `approve ${missingProposal}\ny\nquit\n`);
    assert.match(missingOut, new RegExp(`Correction target memory is missing \\(it may have been deleted\\)\\. Nothing was approved; proposal ${missingProposal} remains pending\\.`));
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, missingProposal)?.status), "pending");

    // Retired target after proposal.
    const retired = await remember(s, "Retired target original three.");
    const successor = await remember(s, "Retired target successor three.");
    const retiredProposal = proposalId((await proposeCorrection(s, "Retired target replacement three.", retired.rowId)).text);
    assert.match(cli(s, `supersede ${retired.rowId} ${successor.rowId}\ny\nquit\n`), /Superseded memory/);
    const retiredCount = memoryCount(s);
    const retiredOut = cli(s, `approve ${retiredProposal}\ny\nquit\n`);
    assert.match(retiredOut, new RegExp(`Correction target memory is already superseded\\. Nothing was approved; proposal ${retiredProposal} remains pending\\.`));
    assert.equal(memoryCount(s), retiredCount);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, retiredProposal)?.status), "pending");

    // Target moved out of the proposal repository after proposal.
    const moved = await remember(s, "Moved target original four.");
    const movedProposal = proposalId((await proposeCorrection(s, "Moved target replacement four.", moved.rowId)).text);
    withDb(s, (db) => db.prepare("UPDATE memories SET repo = 'other/repo' WHERE rowid = ?").run(moved.rowId));
    const movedCount = memoryCount(s);
    const movedOut = cli(s, `approve ${movedProposal}\ny\nquit\n`);
    assert.match(movedOut, new RegExp(`Correction target memory is no longer in project~[0-9a-f]{12}\\. Nothing was approved; proposal ${movedProposal} remains pending\\.`));
    assert.equal(memoryCount(s), movedCount);
    assert.equal(memoryRow(s, moved.rowId).valid_to, null);

    // Target changes between approval preview and confirmation.
    const previewTarget = await remember(s, "Preview target original five.");
    const previewProposal = proposalId((await proposeCorrection(s, "Preview target replacement five.", previewTarget.rowId)).text);
    const child = spawn(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "inspect"], {
      cwd: s.workspace,
      env: { ...cleanEnv(), FOSSEL_DB_PATH: s.dbPath, FOSSEL_WORKSPACE: s.workspace, FOSSEL_NO_UPDATE_NOTICE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    const previewed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error(`preview timed out: ${stdout}`)); }, 30_000);
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.includes("Type y to approve")) { clearTimeout(timer); resolve(); }
      });
    });
    child.stdin.write(`approve ${previewProposal}\n`);
    await previewed;
    withDb(s, (db) => db.prepare("UPDATE memories SET note = ?, updated_at = updated_at + 5 WHERE rowid = ?").run("Preview target edited five.", previewTarget.rowId));
    const closed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error("inspect did not exit after approve confirmation")); }, 30_000);
      child.on("close", () => { clearTimeout(timer); resolve(); });
    });
    child.stdin.write("y\nquit\n");
    await closed;
    assert.match(stdout, new RegExp(`Correction target memory changed after the proposal was reviewed\\. Nothing was approved; reload it with \`proposal ${previewProposal}\` and reconfirm\\.`));
    assert.equal(memoryRow(s, previewTarget.rowId).valid_to, null);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, previewProposal)?.status), "pending");

    // No new memory was created by any refused approval.
    assert.equal(memoryCount(s), 5, "only the explicit memories remain; no correction approval added one");
  } finally {
    await closeSession(s);
  }
});

test("correction target binding survives reused numeric row ids", { timeout: 180_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    const target = await remember(s, "Original target for row-id reuse.");
    const id = proposalId((await proposeCorrection(s, "Replacement for row-id reuse.", target.rowId)).text);

    // Delete the target and put an unrelated memory into the same numeric row id.
    withDb(s, (db) => {
      db.prepare("DELETE FROM memories WHERE rowid = ?").run(target.rowId);
      db.prepare(
        `INSERT INTO memories (rowid, id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized)
         VALUES (?, 'reusedstableid', ?, 'general', 'Unrelated reused row content.', '[]', 10, 10, 0, '{}', ?)`,
      ).run(target.rowId, s.repo, normalizeText("Unrelated reused row content."));
    });

    const out = cli(s, `approve ${id}\ny\nquit\n`);
    assert.match(out, /Correction target memory is missing \(it may have been deleted\)\. Nothing was approved/);
    const reused = memoryRow(s, target.rowId);
    assert.equal(reused.id, "reusedstableid");
    assert.equal(reused.note, "Unrelated reused row content.");
    assert.equal(reused.valid_to, null, "the reused row is not superseded");
    assert.equal(memoryCount(s), 1);
    assert.deepEqual(edges(s, "supersedes"), []);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, id)?.status), "pending");
  } finally {
    await closeSession(s);
  }
});

test("pinned correction targets require an exact extra acknowledgement", { timeout: 180_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    const target = await remember(s, "Pinned target convention stays protected.");
    withDb(s, (db) => db.prepare("UPDATE memories SET pinned = 1 WHERE rowid = ?").run(target.rowId));
    const id = proposalId((await proposeCorrection(s, "Unpinned replacement convention.", target.rowId)).text);

    const preview = cli(s, `approve ${id}\nquit\n`);
    assert.match(preview, /Target:.*\[pinned\]/);
    assert.match(preview, /This target memory is pinned\. Approving a correction to a pinned memory requires explicit additional confirmation\./);
    assert.match(preview, new RegExp(`Type \`approve pinned ${id}\` exactly to approve, anything else to cancel:`));
    assert.match(preview, /Cancelled\. Nothing was approved\./);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, id)?.status), "pending");

    for (const wrong of ["y", "yes", `approve pinned wrong`, `APPROVE PINNED ${id}`]) {
      const out = cli(s, `approve ${id}\n${wrong}\nquit\n`);
      assert.match(out, /Cancelled\. Nothing was approved\./, wrong);
      assert.equal(withDb(s, (db) => getProposal(db, s.repo, id)?.status), "pending");
      assert.equal(memoryRow(s, target.rowId).valid_to, null);
    }

    // Direct library approval without the pinned acknowledgement is refused.
    const direct = withDb(s, (db) => approvePendingProposal(db, s.repo, id, s.workspace));
    assert.equal(direct.status, "stale");
    if (direct.status === "stale") assert.equal(direct.staleReason, "correction_target_pinned");
    assert.equal(memoryRow(s, target.rowId).valid_to, null);

    const confirmed = cli(s, `approve ${id}\napprove pinned ${id}\nquit\n`);
    assert.match(confirmed, /Approved correction proposal; saved replacement memory/);
    assert.ok(memoryRow(s, target.rowId).valid_to);
    const replacement = withDb(s, (db) => {
      const proposal = getProposal(db, s.repo, id);
      assert.ok(proposal?.memoryId);
      return {
        proposal,
        row: db
          .prepare("SELECT rowid, id, note, pinned, valid_to FROM memories WHERE id = ?")
          .get(proposal.memoryId) as { rowid: number; id: string; note: string; pinned: number; valid_to: number | null },
      };
    });
    assert.equal(replacement.row.pinned, 1, "the replacement preserves the pinned target's pin");
    assert.equal(replacement.row.valid_to, null);
    assert.equal(replacement.row.note, "Unpinned replacement convention.");
    assert.equal(replacement.proposal.memoryRowId, replacement.row.rowid);
  } finally {
    await closeSession(s);
  }
});

test("correction duplicate replacement leaves both memories unchanged and similar-to-target corrections still apply", { timeout: 240_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    const target = await remember(s, "The release checklist begins with the accessibility audit.");
    const duplicate = await remember(s, "Feature flags are stored in the flags.json file for local runs.");
    const duplicateBefore = memoryRow(s, duplicate.rowId);
    const id = proposalId((await proposeCorrection(s, "Feature flags are stored in the flags.json file for local runs.", target.rowId)).text);
    const duplicateOut = cli(s, `approve ${id}\ny\nquit\n`);
    assert.match(duplicateOut, /Correction proposal matches existing live memory \d+ \(legacy: [^)]+\); existing memory and target memory #\d+ \(stable id [^)]+\) were left unchanged\. Proposal marked duplicate\./);
    const duplicateProposal = withDb(s, (db) => getProposal(db, s.repo, id));
    assert.equal(duplicateProposal?.status, "duplicate");
    assert.equal(duplicateProposal?.memoryId, duplicate.id);
    assert.equal(memoryRow(s, target.rowId).valid_to, null, "target stays live on duplicate replacement");
    const duplicateAfter = memoryRow(s, duplicate.rowId);
    assert.equal(duplicateAfter.valid_to, null);
    assert.equal(duplicateAfter.note, duplicateBefore.note);
    assert.deepEqual(edges(s, "supersedes"), []);
    assert.equal(memoryCount(s), 2);

    // A near-duplicate of the target itself must not be treated as a duplicate:
    // the target is excluded from duplicate checks and becomes historical.
    const nearTarget = await remember(s, "Release builds publish artifacts to the staging bucket after validation.");
    const nearId = proposalId((await proposeCorrection(s, "Release builds publish artifacts to the staging bucket after review.", nearTarget.rowId)).text);
    const applied = cli(s, `approve ${nearId}\ny\nquit\n`);
    assert.match(applied, /Approved correction proposal; saved replacement memory/);
    assert.ok(memoryRow(s, nearTarget.rowId).valid_to, "similar replacement supersedes the target");
    const replacement = withDb(s, (db) => {
      const p = getProposal(db, s.repo, nearId);
      return db.prepare("SELECT rowid, id, note, valid_to FROM memories WHERE id = ?").get(p!.memoryId!) as { rowid: number; id: string; note: string; valid_to: number | null };
    });
    assert.equal(replacement.note, "Release builds publish artifacts to the staging bucket after review.");
    assert.equal(replacement.valid_to, null);
    assert.equal(memoryCount(s), 4);
    assert.deepEqual(edges(s, "supersedes"), [{ src_id: replacement.id, dst_id: nearTarget.id }]);
  } finally {
    await closeSession(s);
  }
});

test("correction revision preserves the target and concurrent decisions are safe", { timeout: 240_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    const target = await remember(s, "Cache entries expire after four hours.");
    const correction = await proposeCorrection(s, "Cache entries expire after six hours.", target.rowId);
    const id = proposalId(correction.text);
    const ordinary = await s.client.callTool({ name: "propose_memory", arguments: { note: "Cache entries expire after eight hours." } });
    const ordinaryId = proposalId(toolText(ordinary));
    const revised = cli(s, `revise ${id} Cache entries expire after eight hours.\ny\nquit\n`);
    assert.match(revised, /Revised proposal/);
    const stored = withDb(s, (db) => getProposal(db, s.repo, id));
    assert.equal(stored?.note, "Cache entries expire after eight hours.");
    assert.equal(stored?.correction?.memoryId, target.id, "revision keeps the correction target");
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, ordinaryId)?.status), "pending");
    assert.notEqual(stored?.dedupeKey, withDb(s, (db) => getProposal(db, s.repo, ordinaryId)?.dedupeKey));

    // Concurrent approvals from separate processes: one applies, the other reports the recorded outcome.
    const dbPath = s.dbPath;
    const workspace = s.workspace;
    const runDecider = (action: "approve" | "reject", start: number) =>
      new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          [tsxCli, "tests/fixtures/proposal-decider.ts", dbPath, s.repo, id, action, workspace, String(start)],
          { cwd: ROOT, env: { ...process.env } },
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (data) => (out += data));
        child.stderr.on("data", (data) => (err += data));
        child.on("close", (code) => resolve({ code, out, err }));
      });
    const start = Date.now() + 1500;
    const results = await Promise.all([runDecider("approve", start), runDecider("approve", start)]);
    for (const result of results) assert.equal(result.code, 0, result.err);
    const parsed = results.map((result) => JSON.parse(result.out) as { status: string; repeated: boolean; memoryRowId?: number; memoryId?: string });
    assert.deepEqual(parsed.map((r) => r.status), ["approved", "approved"]);
    assert.equal(parsed.filter((r) => !r.repeated).length, 1, "exactly one approval applies");
    assert.equal(parsed.filter((r) => r.repeated).length, 1, "the concurrent approval returns the prior outcome");
    assert.equal(parsed[0].memoryId, parsed[1].memoryId);
    assert.equal(memoryCount(s), 2, "one target plus one replacement only");
    assert.equal(memoryRow(s, target.rowId).valid_to !== null, true);
    assert.equal(JSON.parse(memoryRow(s, target.rowId).metadata_json).changelog.length, 2);
    assert.deepEqual(edges(s, "supersedes"), [{ src_id: parsed[0].memoryId!, dst_id: target.id }]);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, ordinaryId)?.status), "pending", "ordinary proposal is independent");
  } finally {
    await closeSession(s);
  }
});

test("correction approval failure rolls back the replacement, supersession and decision atomically", { timeout: 180_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    const target = await remember(s, "Rollback target memory stays live.");
    const id = proposalId((await proposeCorrection(s, "Rollback replacement memory.", target.rowId)).text);
    withDb(s, (db) => {
      db.exec(`
        CREATE TRIGGER fail_correction_decision
        BEFORE UPDATE OF status ON memory_proposals
        WHEN NEW.status = 'approved' AND NEW.id = '${id.replace(/'/g, "''")}'
        BEGIN
          SELECT RAISE(ABORT, 'synthetic decision failure');
        END;
      `);
    });

    const failed = cli(s, `approve ${id}\ny\nquit\n`);
    assert.match(failed, /Approval failed; proposal remains pending\./);
    assert.equal(memoryCount(s), 1, "no replacement memory was left behind");
    assert.equal(memoryRow(s, target.rowId).valid_to, null, "the target remains live");
    assert.equal(memoryRow(s, target.rowId).note, "Rollback target memory stays live.");
    assert.equal(JSON.parse(memoryRow(s, target.rowId).metadata_json).changelog.length, 1, "no superseded changelog entry was added");
    assert.deepEqual(edges(s, "supersedes"), []);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, id)?.status), "pending");

    withDb(s, (db) => db.exec("DROP TRIGGER fail_correction_decision;"));
    const retried = cli(s, `approve ${id}\ny\nquit\n`);
    assert.match(retried, /Approved correction proposal; saved replacement memory/);
    assert.equal(memoryCount(s), 2);
    assert.ok(memoryRow(s, target.rowId).valid_to);
  } finally {
    await closeSession(s);
  }
});

test("correction review output is terminal-safe for original and proposed notes", { timeout: 180_000 }, async () => {
  const s = await connectSession({ tools: "core,propose_memory" });
  try {
    const rawTarget = `Original note ${"\u001b[31m"}red${"\u0007"} bell\nsecond original line`;
    const rowId = withDb(s, (db) => insertMemory(db, s.repo, rawTarget));
    const id = proposalId((await proposeCorrection(s, "Proposed replacement plain note\nsecond proposed line", rowId)).text);
    const out = cli(s, `proposal ${id}\napprove ${id}\nn\nquit\n`);
    assert.doesNotMatch(out, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
    assert.ok(out.includes("Original note ?[31mred? bell"));
    assert.ok(out.includes("second original line"));
    assert.ok(out.includes("Proposed replacement plain note"));
    assert.ok(out.includes("second proposed line"));
    assert.match(out, /Cancelled\. Nothing was approved\./);
    assert.equal(withDb(s, (db) => getProposal(db, s.repo, id)?.status), "pending");
    assert.equal(memoryRow(s, rowId).valid_to, null);
  } finally {
    await closeSession(s);
  }
});

test("migration 020 is additive and preserves existing proposal databases", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-correction-migration-"));
  const dbPath = join(dir, "memory.db");
  const workspace = join(dir, "project");
  try {
    mkdirSync(workspace, { recursive: true });
    const first = new Database(dbPath);
    try {
      runMigrations(first);
      const columns = (first.prepare("PRAGMA table_info(memory_proposals)").all() as Array<{ name: string }>).map((c) => c.name);
      assert.ok(columns.includes("correction_target_json"));
      first.exec("ALTER TABLE memory_proposals DROP COLUMN correction_target_json;");
      first.prepare("DELETE FROM migrations WHERE name = '020_add_memory_proposal_corrections'").run();
      first
        .prepare(
          `INSERT INTO memory_proposals
            (id, repo, note, type, tags, source_client, created_at, dedupe_key, status, decided_at, memory_row_id, memory_id)
           VALUES ('legacy-plan', 'project', 'Legacy ordinary proposal note.', 'convention', '["legacy"]', 'codex', 10, 'legacy-dedupe-key', 'pending', NULL, NULL, NULL)`,
        )
        .run();
      const liveId = insertMemory(first, "project", "Existing live memory before upgrade.");
      assert.ok(liveId > 0);
    } finally {
      first.close();
    }

    const upgraded = new Database(dbPath);
    try {
      runMigrations(upgraded);
      runMigrations(upgraded);
      const columns = (upgraded.prepare("PRAGMA table_info(memory_proposals)").all() as Array<{ name: string }>).map((c) => c.name);
      assert.ok(columns.includes("correction_target_json"));
      const legacy = getProposal(upgraded, "project", "legacy-plan");
      assert.ok(legacy);
      assert.equal(legacy.status, "pending");
      assert.equal(legacy.correction, null);
      assert.equal(legacy.correctionInvalid, undefined);
      assert.equal((upgraded.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 1);
      const approved = approvePendingProposal(upgraded, "project", "legacy-plan", workspace);
      assert.equal(approved.status, "approved");
      assert.equal((upgraded.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 2);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("submitPendingProposal rejects invalid correction targets before storing anything", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-correction-submit-"));
  const dbPath = join(dir, "memory.db");
  try {
    const db = new Database(dbPath);
    try {
      runMigrations(db);
      const targetRow = insertMemory(db, "acme/app", "Valid correction target.");
      for (const bad of [0, -5, 1.5, "  ", "bad\u0000id", ["1"]]) {
        const result = submitPendingProposal(
          db,
          { note: "Replacement note.", supersedes_id: bad },
          { repo: "acme/app", sourceClient: "codex" },
        );
        assert.equal(result.status, "rejected", JSON.stringify(bad));
      }
      const missing = submitPendingProposal(
        db,
        { note: "Replacement note.", supersedes_id: 99999 },
        { repo: "acme/app", sourceClient: "codex" },
      );
      assert.equal(missing.status, "rejected");
      if (missing.status === "rejected") assert.match(missing.message, /correction target memory was not found/);
      const ok = submitPendingProposal(
        db,
        { note: "Replacement note.", supersedes_id: targetRow },
        { repo: "acme/app", sourceClient: "codex" },
      );
      assert.equal(ok.status, "stored");
      if (ok.status === "stored") {
        assert.equal(ok.proposal.correction?.memoryId, (db.prepare("SELECT id FROM memories WHERE rowid = ?").get(targetRow) as { id: string }).id);
      }
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n, 1);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
