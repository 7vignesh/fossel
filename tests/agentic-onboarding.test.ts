import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stopProposalGuidance } from "../src/lib/proposal-capture.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("FOSSEL_") &&
        !/^(GIT_|CLAUDE_)/i.test(key) &&
        !["CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT"].includes(key),
    ),
  );
}

function setup() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-onboard-")));
  const repo = join(dir, "project");
  const home = join(dir, "home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(home, { recursive: true });
  const git = spawnSync("git", ["init", "-q"], { cwd: repo, env: cleanEnv() });
  assert.equal(git.status, 0, String(git.stderr));
  const env = {
    ...cleanEnv(),
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, ".codex"),
    FOSSEL_DB_PATH: join(dir, "memory.db"),
    FOSSEL_HOOK_STATE_DIR: join(dir, "state"),
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  const run = (args: string[]) =>
    spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
    });
  return {
    dir,
    repo,
    home,
    configPath: join(repo, ".fossel", "config.json"),
    run,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

function readConfig(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

test("default init leaves repository agentic configuration untouched and disabled", () => {
  const s = setup();
  try {
    const out = s.run(["init", "--no-dedupe", "--no-mcp"]);
    assert.equal(out.status, 0, out.stderr);
    assert.equal(existsSync(s.configPath), false, "default init creates no agentic config");
    assert.doesNotMatch(out.stdout, /agentic/i);
    assert.equal(existsSync(join(s.repo, ".codex", "hooks.json")), false);
    assert.equal(existsSync(join(s.repo, ".claude", "settings.json")), false);
  } finally {
    s.cleanup();
  }
});

test("init --agentic enables all supported capabilities atomically, preserves keys, is idempotent and explains clients", () => {
  const s = setup();
  try {
    mkdirSync(join(s.repo, ".fossel"), { recursive: true });
    writeFileSync(
      s.configPath,
      JSON.stringify({ startupHandoffMaxAgeHours: 48, unrelated: { keep: true }, captureProposals: true }, null, 2),
    );
    const first = s.run(["init", "--agentic", "--no-dedupe", "--no-mcp"]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Enabled agentic onboarding in .*config\.json\./);
    assert.deepEqual(readConfig(s.configPath), {
      startupHandoffMaxAgeHours: 48,
      unrelated: { keep: true },
      captureProposals: true,
      topicRecall: true,
      startupHandoff: true,
      captureHandoffs: true,
    });
    for (const text of [
      /captureProposals: Claude Code, Codex and Pi Stop hooks and Cursor afterAgentResponse hooks/,
      /captureHandoffs: Claude Code, Codex and Pi Stop hooks and Cursor afterAgentResponse hooks/,
      /topicRecall: Claude Code, Codex, Pi, Kiro and Cursor/,
      /startupHandoff: a fresh Claude Code\/Codex SessionStart, Pi session_start, Kiro SessionStart or Cursor sessionStart/,
      /No hooks were installed or trusted by this command/,
      /--agentic` flag does not trust hooks, change the MCP tool surface or add MCP permissions/,
      /Normal init MCP configuration is separate/,
      /five core tools remain the default/,
      /fossel init --hooks/,
      /fossel init --hooks --codex/,
      /Kiro uses standalone hooks/,
      /Cursor uses documented \.cursor\/hooks\.json events/,
      /FOSSEL_TOOLS=core,propose_memory/,
      /supersedes_id/,
      /fossel doctor.*configuration separately from hook trust and execution/,
    ]) {
      assert.match(first.stdout, text, String(text));
    }
    assert.doesNotMatch(first.stdout, /Hooks were installed in this command/);
    assert.equal(existsSync(join(s.repo, ".codex", "hooks.json")), false, "no hooks installed");
    assert.equal(existsSync(join(s.repo, ".claude", "settings.json")), false, "no Claude hooks installed");
    const files = ["AGENTS.md", ".mcp.json", ".cursor/mcp.json"].filter((f) => existsSync(join(s.repo, f)));
    for (const file of files) {
      assert.doesNotMatch(readFileSync(join(s.repo, file), "utf8"), /FOSSEL_TOOLS/, file);
    }

    const bytes = readFileSync(s.configPath);
    const second = s.run(["init", "--agentic", "--no-dedupe", "--no-mcp"]);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /Agentic onboarding is already enabled in /);
    assert.deepEqual(readFileSync(s.configPath), bytes, "re-running writes nothing");

    // Default init later still leaves the config untouched.
    const plain = s.run(["init", "--no-dedupe", "--no-mcp"]);
    assert.equal(plain.status, 0, plain.stderr);
    assert.deepEqual(readFileSync(s.configPath), bytes);
  } finally {
    s.cleanup();
  }
});

test("init --agentic refuses malformed or non-regular configuration without partial changes", () => {
  const malformed = setup();
  try {
    mkdirSync(join(malformed.repo, ".fossel"), { recursive: true });
    writeFileSync(malformed.configPath, "{not valid json");
    const out = malformed.run(["init", "--agentic", "--no-dedupe", "--no-mcp"]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /Warning: .*is not valid JSON; left unchanged\./);
    assert.match(out.stdout, /Agentic onboarding was not changed/);
    assert.equal(readFileSync(malformed.configPath, "utf8"), "{not valid json");
  } finally {
    malformed.cleanup();
  }
  const nonRegular = setup();
  try {
    mkdirSync(join(nonRegular.repo, ".fossel", "config.json"), { recursive: true });
    const out = nonRegular.run(["init", "--agentic", "--no-dedupe", "--no-mcp"]);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /Warning: .*is not a regular file; left unchanged\./);
    assert.match(out.stdout, /Agentic onboarding was not changed/);
    assert.equal(existsSync(join(nonRegular.repo, ".fossel", "config.json")), true);
  } finally {
    nonRegular.cleanup();
  }
});

test("doctor reports agentic repository configuration separately from hook trust and execution", () => {
  const s = setup();
  try {
    mkdirSync(join(s.repo, ".fossel"), { recursive: true });
    writeFileSync(s.configPath, JSON.stringify({ startupHandoff: true, startupHandoffMaxAgeHours: 48 }));
    const init = s.run(["init", "--agentic", "--no-dedupe", "--no-mcp"]);
    assert.equal(init.status, 0, init.stderr);
    const doctor = s.run(["doctor"]);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /Topic recall: enabled \(repository configuration only; Claude Code, Codex, Pi, Kiro and Cursor hook execution and delivery are not verified\)\./);
    assert.match(doctor.stdout, /Proposal capture: enabled \(repository configuration only; Claude Code, Codex and Pi Stop hook and Cursor afterAgentResponse hook trust, execution and capture are not verified; Kiro receives bounded MCP-fallback reminders; review pending proposals in `fossel inspect`\)\./);
    assert.match(doctor.stdout, /Startup handoff: enabled \(repository configuration only\)\./);
    assert.match(doctor.stdout, /Startup handoff freshness: 48 hours/);
    assert.match(doctor.stdout, /Handoff capture: enabled \(repository configuration only\)/);
    assert.match(doctor.stdout, /no usable Claude Code or Codex Stop hook, Cursor afterAgentResponse hook or Pi agent_before_settle extension handler was confirmed/);
  } finally {
    s.cleanup();
  }
});

test("init --agentic --hooks installs hooks while keeping configuration, trust and MCP registration distinct", () => {
  const s = setup();
  try {
    mkdirSync(join(s.home, ".cursor"), { recursive: true });
    const args = ["init", "--agentic", "--hooks", "--claude", "--codex", "--no-dedupe"];
    const first = s.run(args);
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(readConfig(s.configPath), {
      captureProposals: true,
      topicRecall: true,
      startupHandoff: true,
      captureHandoffs: true,
    });
    const claudeHooks = join(s.repo, ".claude", "settings.json");
    const codexHooks = join(s.repo, ".codex", "hooks.json");
    assert.equal(existsSync(claudeHooks), true, "Claude hooks installed");
    assert.equal(existsSync(codexHooks), true, "Codex hooks installed");
    assert.equal(existsSync(join(s.repo, ".cursor", "hooks.json")), false, "client filter limits hook install");
    assert.match(first.stdout, /Installed Fossel hooks in /);
    assert.match(first.stdout, /Hooks were installed in this command in /);
    assert.ok(first.stdout.includes(claudeHooks), "reports installed Claude hook path");
    assert.ok(first.stdout.includes(codexHooks), "reports installed Codex hook path");
    assert.match(first.stdout, /Installation is not trust or execution/);
    assert.match(first.stdout, /Codex configuration is not trust or execution/);
    assert.doesNotMatch(first.stdout, /No hooks were installed/);
    assert.doesNotMatch(first.stdout, /did not install or trust hooks/);
    assert.match(first.stdout, /Normal init MCP configuration is separate/);
    assert.match(first.stdout, /unless `--no-mcp` is given/);
    assert.match(first.stdout, /five core tools remain the default/);
    assert.match(first.stdout, /FOSSEL_TOOLS=core,propose_memory/);
    assert.match(first.stdout, /Registered the Fossel MCP server in Cursor/);
    const mcpPath = join(s.repo, ".cursor", "mcp.json");
    assert.equal(existsSync(mcpPath), true, "normal MCP registration still runs");
    for (const file of [mcpPath, claudeHooks, codexHooks, join(s.repo, "AGENTS.md")]) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /FOSSEL_TOOLS/, file);
    }
    const configBytes = readFileSync(s.configPath);
    const claudeBytes = readFileSync(claudeHooks);
    const codexBytes = readFileSync(codexHooks);
    const second = s.run(args);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /Agentic onboarding is already enabled/);
    assert.match(second.stdout, /No new hook files were written by this command/);
    assert.doesNotMatch(second.stdout, /No hooks were installed/);
    assert.doesNotMatch(second.stdout, /did not install or trust hooks/);
    assert.deepEqual(readFileSync(s.configPath), configBytes);
    assert.deepEqual(readFileSync(claudeHooks), claudeBytes);
    assert.deepEqual(readFileSync(codexHooks), codexBytes);
  } finally {
    s.cleanup();
  }
});

test("explicit topic-recall with --hooks reports installed hooks instead of asking for another install", () => {
  const s = setup();
  try {
    const out = s.run(["init", "--topic-recall", "--hooks", "--claude", "--no-dedupe", "--no-mcp"]);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(readConfig(s.configPath), { topicRecall: true });
    assert.match(out.stdout, /Hooks were installed in this command in /);
    assert.doesNotMatch(out.stdout, /No hooks were installed/);
    assert.match(out.stdout, /Configuration does not verify execution or delivery/);
    assert.equal(existsSync(join(s.repo, ".claude", "settings.json")), true);
  } finally {
    s.cleanup();
  }
});

test("existing Stop proposal guidance teaches correction proposals without weakening ordinary guidance", () => {
  const guidance = stopProposalGuidance();
  assert.match(guidance, /supersedes_id/);
  assert.match(guidance, /explicit correction/);
  assert.match(guidance, /complete original and proposed replacement/);
  assert.match(guidance, /If this was one-off task work.*skip it/);
});
