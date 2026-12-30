import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { closeDb } from "../src/db/client.js";
import { MAX_CONFIG_FILE_BYTES } from "../src/lib/config-inspection.js";
import { proposalCaptureEnabled } from "../src/lib/proposal-capture.js";
import { topicRecallEnabled } from "../src/lib/topic-recall.js";
import { submitPendingProposal } from "../src/lib/proposals.js";
import { createTestDb, insertMemory, repoKey } from "./helpers.js";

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
    CODEX_HOME: join(home, ".codex"),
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
        repo: repoKey(s.repo),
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
    const key = repoKey(project);
    insertMemory(ctx.db, key, "Live onboarding convention.");
    const env = {
      HOME: ctx.dir,
      USERPROFILE: ctx.dir,
      FOSSEL_DB_PATH: ctx.path,
      FOSSEL_NO_UPDATE_NOTICE: "1",
    };

    const blank = runCli(project, ["inspect"], env, "quit\n");
    assert.equal(blank.status, 0, blank.stderr);
    assert.match(blank.stdout, /^Fossel inspector - proj~[0-9a-f]{12} \(1 live\)\. Type "help" for commands\./);

    submitPendingProposal(ctx.db, { note: "First pending proposal." }, { repo: key, sourceClient: "codex" });
    const one = runCli(project, ["inspect"], env, "quit\n");
    assert.equal(one.status, 0, one.stderr);
    assert.match(one.stdout, /^Fossel inspector - proj~[0-9a-f]{12} \(1 live, 1 pending proposal; run "proposals"\)\. Type "help" for commands\./);

    submitPendingProposal(ctx.db, { note: "Second pending proposal." }, { repo: key, sourceClient: "claude-code" });
    const two = runCli(project, ["inspect"], env, "quit\n");
    assert.equal(two.status, 0, two.stderr);
    assert.match(two.stdout, /^Fossel inspector - proj~[0-9a-f]{12} \(1 live, 2 pending proposals; run "proposals"\)\./);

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

test("init --topic-recall enables the repo-root setting from a subdirectory and plain init stays off", () => {
  const s = setupProject();
  try {
    const config = join(s.repo, ".fossel", "config.json");
    const plain = runCli(s.subdir, ["init", "--no-mcp", "--no-dedupe"], s.env);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(existsSync(config), false);
    assert.equal(topicRecallEnabled(s.subdir), false);
    const enabled = runCli(s.subdir, ["init", "--no-mcp", "--no-dedupe", "--topic-recall"], s.env);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.match(enabled.stdout, /Enabled topic recall/);
    assert.match(enabled.stdout, /Claude Code and Codex UserPromptSubmit hooks, the Pi before_agent_start extension event, the Kiro UserPromptSubmit hook and Cursor's beforeSubmitPrompt\/postToolUse\/postToolUseFailure sequence/);
    assert.match(enabled.stdout, /Configuration does not verify execution or delivery/);
    assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { topicRecall: true });
    assert.equal(topicRecallEnabled(s.subdir), true);
    assert.equal(proposalCaptureEnabled(s.repo), false);
    assert.equal(existsSync(join(s.subdir, ".fossel")), false);
    assert.equal(existsSync(join(s.repo, ".codex", "hooks.json")), false, "setting opt-in does not install hooks by itself");
    const help = runCli(s.repo, ["init", "--help"], s.env);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--topic-recall/);
  } finally { s.cleanup(); }
});

test("init combines topic recall and proposal capture while preserving keys and byte-identical reruns", () => {
  const s = setupProject();
  try {
    const config = join(s.repo, ".fossel", "config.json");
    mkdirSync(join(s.repo, ".fossel"));
    writeFileSync(config, JSON.stringify({ custom: { keep: true }, captureProposals: false, topicRecall: false }));
    const args = ["init", "--no-mcp", "--no-dedupe", "--topic-recall", "--capture-proposals"];
    const enabled = runCli(s.subdir, args, s.env);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.match(enabled.stdout, /Enabled topic recall/);
    assert.match(enabled.stdout, /Enabled proposal capture/);
    assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { custom: { keep: true }, captureProposals: true, topicRecall: true });
    const bytes = readFileSync(config);
    const mtime = statSync(config).mtimeMs;
    const again = runCli(s.subdir, args, s.env);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /Topic recall is already enabled/);
    assert.match(again.stdout, /Proposal capture is already enabled/);
    assert.deepEqual(readFileSync(config), bytes);
    assert.equal(statSync(config).mtimeMs, mtime);
    const topicOnly = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--topic-recall"], s.env);
    assert.equal(topicOnly.status, 0, topicOnly.stderr);
    assert.deepEqual(readFileSync(config), bytes, "topic-only rerun preserves capture and custom keys");
    const plain = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe"], s.env);
    assert.equal(plain.status, 0, plain.stderr);
    assert.deepEqual(readFileSync(config), bytes, "plain init does not clear an existing opt-in");
  } finally { s.cleanup(); }
});

test("topic-recall init preserves malformed, non-object, oversized and nonregular configs", () => {
  const s = setupProject();
  try {
    const config = join(s.repo, ".fossel", "config.json");
    mkdirSync(join(s.repo, ".fossel"));
    for (const text of ["{ malformed", "[]", JSON.stringify({ topicRecall: true, pad: "x".repeat(MAX_CONFIG_FILE_BYTES) })]) {
      writeFileSync(config, text);
      const bytes = readFileSync(config);
      const result = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--topic-recall", "--capture-proposals"], s.env);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Warning: .*left unchanged/);
      assert.doesNotMatch(result.stdout, /Enabled topic recall|Enabled proposal capture|already enabled|Capture works with/);
      assert.deepEqual(readFileSync(config), bytes);
    }
    rmSync(config);
    mkdirSync(config);
    const directory = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--topic-recall"], s.env);
    assert.equal(directory.status, 0, directory.stderr);
    assert.match(directory.stdout, /not a regular file; left unchanged/);
    assert.equal(statSync(config).isDirectory(), true);
  } finally { s.cleanup(); }
});

test("combined opt-in merge overflow leaves both settings unchanged without a partial write", () => {
  const s = setupProject();
  try {
    const config = join(s.repo, ".fossel", "config.json");
    mkdirSync(join(s.repo, ".fossel"));
    const one = (pad: number) => JSON.stringify({ pad: "x".repeat(pad), captureProposals: true }, null, 2) + "\n";
    const pad = MAX_CONFIG_FILE_BYTES - Buffer.byteLength(one(0), "utf8");
    const original = JSON.stringify({ pad: "x".repeat(pad), captureProposals: false });
    const both = JSON.stringify({ pad: "x".repeat(pad), captureProposals: true, topicRecall: true }, null, 2) + "\n";
    assert.ok(Buffer.byteLength(original) <= MAX_CONFIG_FILE_BYTES);
    assert.equal(Buffer.byteLength(one(pad)), MAX_CONFIG_FILE_BYTES);
    assert.ok(Buffer.byteLength(both) > MAX_CONFIG_FILE_BYTES);
    writeFileSync(config, original);
    const bytes = readFileSync(config);
    const result = runCli(s.subdir, ["init", "--no-mcp", "--no-dedupe", "--capture-proposals", "--topic-recall"], s.env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /would exceed the 256 KiB config limit after merge; left unchanged/);
    assert.doesNotMatch(result.stdout, /Enabled topic recall|Enabled proposal capture|already enabled/);
    assert.deepEqual(readFileSync(config), bytes);
    assert.equal(proposalCaptureEnabled(s.repo), false);
    assert.equal(topicRecallEnabled(s.repo), false);
  } finally { s.cleanup(); }
});

test("topic-recall init preserves config file symlinks and their targets", (t) => {
  const s = setupProject();
  try {
    mkdirSync(join(s.repo, ".fossel"));
    const config = join(s.repo, ".fossel", "config.json");
    const target = join(s.dir, "target-config.json");
    writeFileSync(target, '{"topicRecall":false,"custom":"preserve"}');
    try { symlinkSync(target, config, "file"); }
    catch (error) {
      if (process.platform === "win32" && ["EPERM", "EACCES", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        t.skip("Windows file symlink creation is not permitted"); return;
      }
      throw error;
    }
    const bytes = readFileSync(target);
    const link = readlinkSync(config);
    const result = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--topic-recall", "--capture-proposals"], s.env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /symbolic link; left unchanged/);
    assert.equal(lstatSync(config).isSymbolicLink(), true);
    assert.equal(readlinkSync(config), link);
    assert.deepEqual(readFileSync(target), bytes);
  } finally { s.cleanup(); }
});

test("topic-recall init preserves a symlinked config directory", () => {
  const s = setupProject();
  try {
    const target = join(s.dir, "shared-config");
    mkdirSync(target);
    const config = join(target, "config.json");
    writeFileSync(config, '{"topicRecall":false,"captureProposals":false}');
    const bytes = readFileSync(config);
    const link = join(s.repo, ".fossel");
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    const result = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--topic-recall", "--capture-proposals"], s.env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /not a regular directory; left unchanged/);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(readFileSync(config), bytes);
  } finally { s.cleanup(); }
});

test("doctor reports enabled, disabled and missing Codex prompt hooks without changing configuration", () => {
  const s = setupProject();
  try {
    const config = join(s.repo, ".fossel", "config.json");
    const disabled = runCli(s.subdir, ["doctor"], s.env);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.match(disabled.stdout, /Topic recall: disabled/);
    assert.match(disabled.stdout, /fossel init --topic-recall/);
    assert.equal(existsSync(config), false, "doctor does not create config");
    const enable = runCli(s.subdir, ["init", "--no-mcp", "--no-dedupe", "--topic-recall"], s.env);
    assert.equal(enable.status, 0, enable.stderr);
    const bytes = readFileSync(config);
    const memoryRows = () => {
      const db = new Database(s.dbPath, { readonly: true });
      try { return db.prepare("SELECT rowid, id, note, access_count, last_accessed_at, updated_at FROM memories ORDER BY rowid").all(); }
      finally { db.close(); }
    };
    const before = memoryRows();
    for (const args of [["doctor"], ["doctor", "--fix"]]) {
      const noHooks = runCli(s.subdir, args, s.env);
      assert.equal(noHooks.status, 0, noHooks.stderr);
      assert.match(noHooks.stdout, /Topic recall: enabled \(repository configuration only; Claude Code, Codex, Pi, Kiro and Cursor hook execution and delivery are not verified\)/);
      assert.match(noHooks.stdout, /No usable Codex UserPromptSubmit hook confirmed/);
      assert.match(noHooks.stdout, /fossel init --hooks --codex/);
      assert.match(noHooks.stdout, /No usable Claude Code UserPromptSubmit hook confirmed/);
      assert.match(noHooks.stdout, /fossel init --hooks --claude/);
      assert.deepEqual(readFileSync(config), bytes);
      assert.deepEqual(memoryRows(), before);
      assert.equal(existsSync(s.stateDir), false);
    }
    const install = runCli(s.repo, ["init", "--no-mcp", "--no-dedupe", "--hooks", "--codex", "--topic-recall"], s.env);
    assert.equal(install.status, 0, install.stderr);
    const hooks = join(s.repo, ".codex", "hooks.json");
    const hookBytes = readFileSync(hooks);
    const configured = runCli(s.subdir, ["doctor"], s.env);
    assert.equal(configured.status, 0, configured.stderr);
    assert.match(configured.stdout, /Topic recall: enabled/);
    assert.match(configured.stdout, /Codex UserPromptSubmit hook configured in project standalone scope; trust, execution and delivery remain unverified/);
    assert.doesNotMatch(configured.stdout, /No usable Codex UserPromptSubmit hook/);
    assert.deepEqual(readFileSync(hooks), hookBytes);
    assert.deepEqual(readFileSync(config), bytes);
    const hookJson = (event: string) => JSON.stringify({ hooks: { [event]: [{ hooks: [{ type: "command", command: `fossel hook codex:${event}` }] }] } });
    writeFileSync(hooks, JSON.stringify({ hooks: {
      SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "fossel hook codex:SessionStart" }] }],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "fossel hook codex:UserPromptSubmit" }] }],
    } }));
    const mixed = runCli(s.repo, ["doctor"], s.env);
    assert.equal(mixed.status, 0, mixed.stderr);
    assert.match(mixed.stdout, /Codex UserPromptSubmit hook configured in project standalone scope/);
    assert.doesNotMatch(mixed.stdout, /No usable Codex UserPromptSubmit hook/);
    writeFileSync(hooks, hookJson("SessionStart"));
    const partial = runCli(s.repo, ["doctor"], s.env);
    assert.equal(partial.status, 0, partial.stderr);
    assert.match(partial.stdout, /No usable Codex UserPromptSubmit hook confirmed/);
    mkdirSync(s.env.CODEX_HOME, { recursive: true });
    writeFileSync(join(s.env.CODEX_HOME, "hooks.json"), hookJson("UserPromptSubmit"));
    const userHook = runCli(s.subdir, ["doctor"], s.env);
    assert.equal(userHook.status, 0, userHook.stderr);
    assert.match(userHook.stdout, /Codex UserPromptSubmit hook configured in user standalone scope/);
    assert.doesNotMatch(userHook.stdout, /No usable Codex UserPromptSubmit hook/);
    writeFileSync(config, '{"topicRecall":false}');
    const off = runCli(s.repo, ["doctor"], s.env);
    assert.equal(off.status, 0, off.stderr);
    assert.match(off.stdout, /Topic recall: disabled/);
    assert.equal(readFileSync(config, "utf8"), '{"topicRecall":false}');
    assert.deepEqual(memoryRows(), before);
    assert.equal(existsSync(s.stateDir), false, "diagnostics never execute hooks");
  } finally { s.cleanup(); }
});
