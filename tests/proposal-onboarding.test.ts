import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { closeDb } from "../src/db/client.js";
import { MAX_CONFIG_FILE_BYTES } from "../src/lib/config-inspection.js";
import { proposalCaptureEnabled } from "../src/lib/proposal-capture.js";
import { submitPendingProposal } from "../src/lib/proposals.js";
import { createTestDb, insertMemory } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("FOSSEL_") || key === "CLAUDE_PROJECT_DIR" || key === "CLAUDECODE" || key === "USER_PROMPT" || key === "PI_CODING_AGENT") {
      delete env[key];
    }
  }
  return env;
}

function runCli(cwd: string, args: string[], env: Record<string, string>, input?: string) {
  return spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), ...args], {
    cwd,
    input,
    encoding: "utf8",
    env: { ...cleanEnv(), ...env },
  });
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
}

function setupProject() {
  const dir = mkdtempSync(join(tmpdir(), "fossel-onboarding-"));
  const repo = join(dir, "project");
  const subdir = join(repo, "packages", "web");
  const home = join(dir, "home");
  mkdirSync(subdir, { recursive: true });
  mkdirSync(home, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "fixture.txt"), "fixture baseline\n");
  git(repo, "add", "fixture.txt");
  git(repo, "commit", "-qm", "baseline");
  const dbPath = join(dir, "memory.db");
  const stateDir = join(dir, "state");
  const env = {
    HOME: home,
    USERPROFILE: home,
    FOSSEL_DB_PATH: dbPath,
    FOSSEL_HOOK_STATE_DIR: stateDir,
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  return {
    dir,
    repo,
    subdir,
    home,
    dbPath,
    stateDir,
    env,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

test("fossel init --capture-proposals writes safe repository-root opt-in and stays default off otherwise", () => {
  const s = setupProject();
  try {
    const configPath = join(s.repo, ".fossel", "config.json");
    const plain = runCli(s.subdir, ["init", "--no-mcp", "--no-dedupe"], s.env);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(existsSync(configPath), false, "plain init keeps capture default-off");

    const enabled = runCli(s.subdir, ["init", "--no-mcp", "--no-dedupe", "--capture-proposals"], s.env);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.match(enabled.stdout, /Enabled proposal capture/);
    assert.match(enabled.stdout, /fossel inspect/);
    assert.equal(proposalCaptureEnabled(s.repo), true);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { captureProposals: true });

    const before = readFileSync(configPath, "utf8");
    const again = runCli(s.subdir, ["init", "--no-mcp", "--no-dedupe", "--capture-proposals"], s.env);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /already enabled/);
    assert.equal(readFileSync(configPath, "utf8"), before, "rerun is byte-identical");

    writeFileSync(configPath, JSON.stringify({ custom: { keep: true }, captureProposals: false }, null, 2));
    const merged = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--capture-proposals"], s.env);
    assert.equal(merged.status, 0, merged.stderr);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
      custom: { keep: true },
      captureProposals: true,
    });

    writeFileSync(configPath, "{ malformed");
    const malformed = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--capture-proposals"], s.env);
    assert.equal(malformed.status, 0, malformed.stderr);
    assert.match(malformed.stdout, /Warning: .*not valid JSON; left unchanged/);
    assert.equal(readFileSync(configPath, "utf8"), "{ malformed");

    rmSync(configPath);
    mkdirSync(configPath);
    const directory = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--capture-proposals"], s.env);
    assert.equal(directory.status, 0, directory.stderr);
    assert.match(directory.stdout, /Warning: .*not a regular file; left unchanged/);
    assert.equal(statSync(configPath).isDirectory(), true);
  } finally {
    s.cleanup();
  }
});

test("init --capture-proposals refuses a merge that would exceed the config reader limit", () => {
  const s = setupProject();
  try {
    const configPath = join(s.repo, ".fossel", "config.json");
    mkdirSync(join(s.repo, ".fossel"), { recursive: true });
    const originalFor = (padLength: number) =>
      JSON.stringify({ pad: "x".repeat(padLength), captureProposals: false });
    const mergedFor = (padLength: number) =>
      `${JSON.stringify({ pad: "x".repeat(padLength), captureProposals: true }, null, 2)}\n`;
    let padLength = MAX_CONFIG_FILE_BYTES;
    let originalText = originalFor(padLength);
    while (Buffer.byteLength(originalText, "utf8") > MAX_CONFIG_FILE_BYTES) {
      padLength -= 1;
      originalText = originalFor(padLength);
    }
    while (Buffer.byteLength(mergedFor(padLength), "utf8") <= MAX_CONFIG_FILE_BYTES) {
      padLength += 1;
      originalText = originalFor(padLength);
    }
    assert.ok(Buffer.byteLength(originalText, "utf8") <= MAX_CONFIG_FILE_BYTES);
    assert.ok(Buffer.byteLength(mergedFor(padLength), "utf8") > MAX_CONFIG_FILE_BYTES);
    writeFileSync(configPath, originalText);
    const before = readFileSync(configPath);

    const result = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--capture-proposals"], s.env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Warning: .*would exceed the 256 KiB config limit after merge; left unchanged/);
    assert.doesNotMatch(result.stdout, /Enabled proposal capture|already enabled|Capture works with/);
    assert.deepEqual(readFileSync(configPath), before, "oversized merged config leaves original bytes unchanged");
    assert.equal(proposalCaptureEnabled(s.repo), false);
  } finally {
    s.cleanup();
  }
});

test("init --capture-proposals config works with real Codex Stop-hook capture", () => {
  const s = setupProject();
  try {
    const init = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--capture-proposals"], s.env);
    assert.equal(init.status, 0, init.stderr);
    assert.equal(proposalCaptureEnabled(s.repo), true);

    const start = runCli(
      s.repo,
      ["hook", "codex:SessionStart"],
      s.env,
      JSON.stringify({
        session_id: "onboarding-session",
        cwd: s.repo,
        hook_event_name: "SessionStart",
        source: "startup",
        model: "synthetic-model",
        permission_mode: "default",
        transcript_path: null,
      }),
    );
    assert.equal(start.status, 0, start.stderr);
    const note = "Onboarding fixture convention uses the quokka runbook.";
    const message = ["Context", "```fossel-memory", JSON.stringify({ note, type: "convention" }), "```"].join("\n");
    const stop = runCli(
      s.repo,
      ["hook", "codex:Stop"],
      s.env,
      JSON.stringify({
        session_id: "onboarding-session",
        turn_id: "turn-1",
        cwd: s.repo,
        hook_event_name: "Stop",
        stop_hook_active: false,
        last_assistant_message: message,
        model: "synthetic-model",
        permission_mode: "default",
        transcript_path: null,
      }),
    );
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(stop.stdout, "{}\n");

    const db = new Database(s.dbPath);
    try {
      const row = db
        .prepare("SELECT repo, note, type, source_client, status FROM memory_proposals")
        .get() as { repo: string; note: string; type: string; source_client: string; status: string };
      assert.deepEqual({ ...row }, {
        repo: "project",
        note,
        type: "convention",
        source_client: "codex",
        status: "pending",
      });
    } finally {
      db.close();
    }
  } finally {
    s.cleanup();
  }
});

test("fossel inspect banner reports pending proposals and points to proposals", () => {
  const ctx = createTestDb();
  try {
    const project = join(ctx.dir, "proj");
    mkdirSync(project);
    insertMemory(ctx.db, "proj", "Live onboarding convention.");
    const env = {
      HOME: ctx.dir,
      USERPROFILE: ctx.dir,
      FOSSEL_DB_PATH: ctx.path,
      FOSSEL_NO_UPDATE_NOTICE: "1",
    };

    const blank = runCli(project, ["inspect"], env, "quit\n");
    assert.equal(blank.status, 0, blank.stderr);
    assert.match(blank.stdout, /^Fossel inspector - proj \(1 live\)\. Type "help" for commands\./);

    submitPendingProposal(ctx.db, { note: "First pending proposal." }, { repo: "proj", sourceClient: "codex" });
    const one = runCli(project, ["inspect"], env, "quit\n");
    assert.equal(one.status, 0, one.stderr);
    assert.match(one.stdout, /^Fossel inspector - proj \(1 live, 1 pending proposal; run "proposals"\)\. Type "help" for commands\./);

    submitPendingProposal(ctx.db, { note: "Second pending proposal." }, { repo: "proj", sourceClient: "claude-code" });
    const two = runCli(project, ["inspect"], env, "quit\n");
    assert.equal(two.status, 0, two.stderr);
    assert.match(two.stdout, /^Fossel inspector - proj \(1 live, 2 pending proposals; run "proposals"\)\./);

    const fresh = join(ctx.dir, "fresh");
    mkdirSync(fresh);
    const allScope = runCli(fresh, ["inspect"], env, "quit\n");
    assert.equal(allScope.status, 0, allScope.stderr);
    assert.match(allScope.stdout, /^Fossel inspector - all repos \(1 live, 2 pending proposals; choose a repo with "repo <key>"\)\./);
  } finally {
    closeDb();
    ctx.cleanup();
  }
});
