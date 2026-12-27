import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { runMigrations } from "../src/db/migrate.js";
import { installHookConfigs } from "../src/lib/hook-config.js";
import { handoffScope, saveHandoff } from "../src/lib/handoff.js";
import { insertMemory } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");

function findKiroCli(): string | undefined {
  const explicit = process.env.KIRO_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    if (local) {
      const candidate = join(local, "Kiro-Cli", "kiro-cli.exe");
      if (existsSync(candidate)) return candidate;
    }
  }
  const lookup = spawnSync(process.platform === "win32" ? "where" : "which", ["kiro-cli"], { encoding: "utf8" });
  const found = lookup.status === 0 ? lookup.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) : undefined;
  return found && existsSync(found) ? found : undefined;
}

const KIRO_BIN = findKiroCli();

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(GIT_|FOSSEL_)/i.test(key) || ["CLAUDE_PROJECT_DIR", "CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT", "PI_CODING_AGENT_DIR", "KIRO_HOME"].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Kiro Live", "-c", "user.email=kiro-live@fossel.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", env: { ...cleanEnv(), GIT_AUTHOR_DATE: "@1600000000 +0000", GIT_COMMITTER_DATE: "@1600000000 +0000" } },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function makeRepo(path: string): string {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "a.ts"), "export const a = 1;\n");
  git(path, "add", "a.ts");
  git(path, "commit", "-qm", "fixture");
  return path;
}

function runKiro(kiroBin: string, repo: string, kiroHome: string, dbPath: string, stateDir: string, prompt: string) {
  return spawnSync(kiroBin, [
    "chat", "--v3", "--no-interactive",
    "--workspace-trust", "trusted",
    "--trust-tools=",
    "--output-format", "text",
    prompt,
  ], {
    cwd: repo,
    encoding: "utf8",
    timeout: 180_000,
    env: {
      ...cleanEnv(),
      KIRO_HOME: kiroHome,
      KIRO_DISABLE_TELEMETRY: "1",
      FOSSEL_DB_PATH: dbPath,
      FOSSEL_HOOK_STATE_DIR: stateDir,
      FOSSEL_NO_UPDATE_NOTICE: "1",
    },
  });
}

function stateFiles(stateDir: string): Array<Record<string, any>> {
  if (!existsSync(stateDir)) return [];
  const walk = (root: string): Array<Record<string, any>> =>
    readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      const path = join(root, entry.name);
      return entry.isDirectory() ? walk(path) : entry.name.endsWith(".json") ? [JSON.parse(readFileSync(path, "utf8")) as Record<string, any>] : [];
    });
  return walk(stateDir);
}

test("live installed Kiro CLI lifecycle acceptance stays isolated and uses MCP fallback reminders", { timeout: 360_000 }, (t) => {
  if (process.env.KIRO_LIVE_ACCEPTANCE !== "1") {
    t.skip("set KIRO_LIVE_ACCEPTANCE=1 to run the real authenticated Kiro CLI acceptance");
    return;
  }
  if (!KIRO_BIN) {
    t.skip("Kiro CLI is not installed on this machine");
    return;
  }
  const configured = spawnSync(KIRO_BIN, ["--version"], { encoding: "utf8", timeout: 20_000 });
  if (configured.status !== 0) {
    t.skip(`Kiro CLI could not report a version: ${configured.stderr || configured.stdout}`);
    return;
  }

  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-kiro-live-")));
  try {
    const command = `node "${tsxCli}" "${CLI}"`;

    // Scenario A: headless prompt-first recall + late SessionStart startup handoff.
    const repoA = makeRepo(join(root, "a", "app"));
    const dbPathA = join(root, "a.db");
    const stateDirA = join(root, "state-a");
    const kiroHomeA = join(root, "kiro-home-a");
    mkdirSync(join(repoA, ".fossel"), { recursive: true });
    writeFileSync(join(repoA, ".fossel", "config.json"), JSON.stringify({ topicRecall: true, startupHandoff: true }));
    const dbA = new Database(dbPathA);
    runMigrations(dbA);
    const repoKeyA = basename(repoA);
    insertMemory(dbA, repoKeyA, "Kiro startup runbook token KIRO_LIVE_START.", { pinned: true, tags: ["startup"], updatedAt: 1_700_000_000 });
    insertMemory(dbA, repoKeyA, "Authentication tokens refresh in the session middleware KIRO_LIVE_AUTH.", { tags: ["auth"], updatedAt: 1_699_999_990 });
    for (let i = 0; i < 5; i += 1) insertMemory(dbA, repoKeyA, `Live filler convention ${i} KIRO_LIVE_FILLER_${i}.`, { updatedAt: 1_699_999_980 + i });
    const located = handoffScope(repoA, cleanEnv());
    assert.ok(located.ok);
    saveHandoff(dbA, located.scope.key, repoKeyA, { goal: "Finish live Kiro acceptance KIRO_LIVE_HANDOFF", state: "Hooks live", next: "Record evidence" }, { replace: true });
    dbA.close();
    const installedA = installHookConfigs({ cwd: repoA, homeDir: root, clients: ["kiro"], command });
    assert.equal(installedA.written.length, 1);
    mkdirSync(kiroHomeA, { recursive: true });
    const runA = runKiro(KIRO_BIN, repoA, kiroHomeA, dbPathA, stateDirA, "Reply with every uppercase token containing an underscore that appears in your context, comma-separated. Do not use tools. Fix authentication token refresh middleware.");
    assert.equal(runA.status, 0, `Kiro exit ${runA.status}: ${runA.stderr?.slice(0, 800)}\n${runA.stdout?.slice(0, 800)}`);
    assert.match(runA.stdout, /KIRO_LIVE_AUTH/, "first-prompt topic recall reached the model");
    assert.match(runA.stdout, /KIRO_LIVE_HANDOFF/, "late SessionStart startup handoff reached the model");
    const verifyA = new Database(dbPathA, { readonly: true });
    try {
      const auth = verifyA.prepare("SELECT access_count FROM memories WHERE note LIKE '%KIRO_LIVE_AUTH%'").get() as { access_count: number };
      assert.equal(auth.access_count, 1);
      const startup = verifyA.prepare("SELECT access_count FROM memories WHERE note LIKE '%KIRO_LIVE_START%'").get() as { access_count: number };
      assert.equal(startup.access_count, 0, "headless prompt-first startup does not repeat durable startup context");
      assert.equal((verifyA.prepare("SELECT COUNT(*) AS n FROM repo_handoffs").get() as { n: number }).n, 1);
    } finally {
      verifyA.close();
    }
    const statesA = stateFiles(stateDirA);
    assert.equal(statesA.length, 1);
    assert.equal(statesA[0].promptRecallDone, true);
    assert.ok(statesA[0].gitBaseline);

    // Scenario B: bounded MCP-fallback Stop reminder on an opted-in Kiro task.
    const repoB = makeRepo(join(root, "b", "app"));
    const dbPathB = join(root, "b.db");
    const stateDirB = join(root, "state-b");
    const kiroHomeB = join(root, "kiro-home-b");
    mkdirSync(join(repoB, ".fossel"), { recursive: true });
    writeFileSync(join(repoB, ".fossel", "config.json"), JSON.stringify({ captureProposals: true, captureHandoffs: true }));
    const installedB = installHookConfigs({ cwd: repoB, homeDir: root, clients: ["kiro"], command });
    assert.equal(installedB.written.length, 1);
    mkdirSync(kiroHomeB, { recursive: true });
    const runB = runKiro(KIRO_BIN, repoB, kiroHomeB, dbPathB, stateDirB, "Reply with OK and do not use tools.");
    assert.equal(runB.status, 0, `Kiro exit ${runB.status}: ${runB.stderr?.slice(0, 800)}\n${runB.stdout?.slice(0, 800)}`);
    assert.ok((runB.stdout ?? "").trim().length > 0, "Kiro produced a response");
    const statesB = stateFiles(stateDirB);
    assert.equal(statesB.length, 1);
    assert.equal(statesB[0].taskSeq, 1);
    assert.equal(statesB[0].reminderCount, 1);
    assert.equal(statesB[0].lastReminderTaskSeq, 1);
    assert.equal(statesB[0].capturedTaskSeq, undefined);
    const verifyB = new Database(dbPathB, { readonly: true });
    try {
      assert.equal((verifyB.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n, 0, "Kiro Stop never fakes automatic proposal capture");
      assert.equal((verifyB.prepare("SELECT COUNT(*) AS n FROM repo_handoffs").get() as { n: number }).n, 0, "Kiro Stop never fakes automatic handoff capture");
    } finally {
      verifyB.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
