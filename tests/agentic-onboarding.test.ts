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
      /captureProposals: Claude Code and Codex Stop hooks/,
      /captureHandoffs: Claude Code and Codex Stop hooks/,
      /topicRecall: Claude Code and Codex/,
      /startupHandoff: a fresh Claude Code or Codex SessionStart/,
      /did not install or trust hooks, change MCP permissions or enable direct autonomous memory changes/,
      /fossel init --hooks/,
      /fossel init --hooks --codex/,
      /Cursor and Kiro keep their existing behavior/,
      /FOSSEL_TOOLS=core,propose_memory/,
      /supersedes_id/,
      /fossel doctor.*configuration separately from hook trust and execution/,
    ]) {
      assert.match(first.stdout, text, String(text));
    }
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
    assert.match(doctor.stdout, /Topic recall: enabled \(repository configuration only; Claude Code and Codex hook execution and delivery are not verified\)\./);
    assert.match(doctor.stdout, /Proposal capture: enabled \(repository configuration only; Claude Code and Codex Stop hook trust, execution and capture are not verified; review pending proposals in `fossel inspect`\)\./);
    assert.match(doctor.stdout, /Startup handoff: enabled \(repository configuration only\)\./);
    assert.match(doctor.stdout, /Startup handoff freshness: 48 hours/);
    assert.match(doctor.stdout, /Handoff capture: enabled \(repository configuration only\)/);
    assert.match(doctor.stdout, /no usable Claude Code or Codex Stop hook was confirmed/);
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
