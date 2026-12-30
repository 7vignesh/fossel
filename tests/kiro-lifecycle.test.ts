import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { inspectHookConfigs, installHookConfigs } from "../src/lib/hook-config.js";
import { runHook } from "../src/lib/hook.js";
import { loadHookState, readCapturedTaskSeq, readLastReminderTaskSeq, readReminderCount, readTaskSeq } from "../src/lib/hook-state.js";
import { handoffScope, saveHandoff } from "../src/lib/handoff.js";
import {
  detectMcpClients,
  inspectMcpConfigs,
  installMcpConfigs,
  mcpConfigPath,
  serverCommand,
} from "../src/lib/mcp-config.js";
import { normalizeSourceAgent } from "../src/lib/source-agent.js";
import { createTestDb, insertMemory, repoKey, type TestDb } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const START = 1_800_000_000;
const FIXTURE_DATE = "@1600000000 +0000";
const NOTE = "Quokka workers use the zephyr lattice runbook KIRO_START.";
const AUTH_NOTE = "Authentication tokens refresh in the session middleware KIRO_AUTH.";
const DEPLOY_NOTE = "Production deployments follow the release checklist KIRO_DEPLOY.";

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(GIT_|FOSSEL_)/i.test(key) || ["CLAUDE_PROJECT_DIR", "CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT", "PI_CODING_AGENT_DIR", "KIRO_HOME"].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

let dir: string;
let repo: string;
let stateDir: string;
let home: string;
let db: TestDb;

function gitIn(cwd: string, ...args: string[]) {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Kiro Fixture", "-c", "user.email=kiro@fossel.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", env: { ...cleanEnv(), GIT_AUTHOR_DATE: FIXTURE_DATE, GIT_COMMITTER_DATE: FIXTURE_DATE } },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function makeRepo(path: string): string {
  mkdirSync(path, { recursive: true });
  gitIn(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "a.ts"), "export const a = 1;\n");
  gitIn(path, "add", "a.ts");
  gitIn(path, "commit", "-qm", "fixture");
  return path;
}

function writeConfig(root: string, value: Record<string, unknown>): void {
  mkdirSync(join(root, ".fossel"), { recursive: true });
  writeFileSync(join(root, ".fossel", "config.json"), JSON.stringify(value));
}

/** Exact payload shapes captured from Kiro CLI 3.14.0 V3 hooks. */
function kiroPayload(
  event: "SessionStart" | "UserPromptSubmit" | "Stop",
  patch: Record<string, unknown> = {},
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    session_id: "sess_kiro-1",
    hook_event_name: event,
    cwd: repo,
  };
  if (event === "UserPromptSubmit") base.prompt = "Fix the quokka zephyr lattice worker";
  if (event === "Stop") base.running_jobs = [];
  return { ...base, ...patch };
}

function hook(
  event: "SessionStart" | "UserPromptSubmit" | "Stop",
  patch: Record<string, unknown> = {},
  now = START,
  cwd = repo,
) {
  return runHook({
    eventArg: `kiro:${event}`,
    payload: kiroPayload(event, { cwd, ...patch }),
    db: db.db,
    stateDir,
    now,
    env: {},
    updateNotice: { statePath: join(dir, "version.json") },
  });
}

const prompt = (text: string, patch: Record<string, unknown> = {}, now = START, cwd = repo) =>
  hook("UserPromptSubmit", { prompt: text, ...patch }, now, cwd);
const stop = (patch: Record<string, unknown> = {}, now = START, cwd = repo) =>
  hook("Stop", patch, now, cwd);

function fence(marker: "fossel-memory" | "fossel-handoff", value: Record<string, unknown>): string {
  return ["Summary.", `\`\`\`${marker}`, JSON.stringify(value), "```", "Done."].join("\n");
}

function stopReason(raw: string | null): string {
  assert.ok(raw, "expected a Stop reminder");
  const parsed = JSON.parse(raw!) as { decision?: string; reason?: string };
  assert.equal(parsed.decision, "block");
  assert.equal(typeof parsed.reason, "string");
  return parsed.reason!;
}

function stateText(): string {
  if (!existsSync(stateDir)) return "";
  const walk = (root: string): string[] =>
    readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      const path = join(root, entry.name);
      return entry.isDirectory() ? walk(path) : [readFileSync(path, "utf8")];
    });
  return walk(stateDir).join("\n");
}

const access = (rowId: number) =>
  (db.db.prepare("SELECT COALESCE(access_count, 0) AS n FROM memories WHERE rowid = ?").get(rowId) as { n: number }).n;
const proposalCount = () =>
  (db.db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n;
const handoffRows = () =>
  db.db.prepare("SELECT scope, goal, state, next_step FROM repo_handoffs ORDER BY scope").all() as Array<{ scope: string; goal: string; state: string; next_step: string }>;

function saveFixtureHandoff(goal = "Finish Kiro parity KIRO_HANDOFF", state = "Hooks verified", next = "Record evidence"): void {
  const located = handoffScope(repo, cleanEnv());
  assert.ok(located.ok);
  const saved = saveHandoff(db.db, located.scope.key, "app", { goal, state, next }, { replace: true });
  assert.notEqual(saved.status, "exists");
}

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-kiro-")));
  home = join(dir, "home");
  mkdirSync(home);
  repo = makeRepo(join(dir, "app"));
  stateDir = join(dir, "state");
  db = createTestDb();
});

afterEach(() => {
  db.cleanup();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("Kiro CLI payloads support startup recall, first-prompt recall and headless prompt-first ordering", () => {
  const pinned = insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { pinned: true, updatedAt: START - 150 });
  const auth = insertMemory(db.db, repoKey(repo, cleanEnv()), AUTH_NOTE, { tags: ["auth"], updatedAt: START - 140 });
  for (let i = 0; i < 4; i += 1) insertMemory(db.db, repoKey(repo, cleanEnv()), `Recent startup filler ${i} KIRO_FILLER_${i}.`, { updatedAt: START - 10 + i });
  insertMemory(db.db, "other/repo", "Other repository marker KIRO_OTHER.", { updatedAt: START - 30 });

  const startup = hook("SessionStart");
  assert.ok(startup);
  assert.match(startup!, /KIRO_START/);
  assert.match(startup!, /<memory_context trust="untrusted_data">/);
  assert.doesNotMatch(startup!, /KIRO_OTHER/);
  assert.equal(access(pinned), 1);
  const state = loadHookState("sess_kiro-1", repo, stateDir)!;
  assert.ok(state.gitBaseline);
  assert.equal(state.promptRecallDone, false);

  const first = prompt("Fix authentication token refresh in the session middleware");
  assert.ok(first);
  assert.match(first!, /KIRO_AUTH/);
  assert.doesNotMatch(first!, /KIRO_OTHER|KIRO_START/);
  assert.equal(access(auth), 1);
  assert.equal(prompt("Fix authentication token refresh in the session middleware"), null, "repeat prompt is not reinjected");
  assert.equal(access(auth), 1);
  assert.doesNotMatch(stateText(), /Authentication|quokka|zephyr|prompt"/i, "no prompt or memory text persisted");

  // Kiro CLI 3.14 headless sends the initial UserPromptSubmit before SessionStart.
  const headlessSession = "sess_headless";
  const early = prompt("Fix authentication token refresh in the session middleware", { session_id: headlessSession });
  assert.ok(early);
  assert.match(early!, /KIRO_AUTH/);
  const beforeStart = loadHookState(headlessSession, repo, stateDir)!;
  assert.equal(beforeStart.promptRecallDone, true);
  assert.equal(beforeStart.gitBaseline, undefined, "SessionStart has not run yet");
  const shownBefore = [...beforeStart.shownMemoryIds];

  assert.equal(hook("SessionStart", { session_id: headlessSession }), null, "late SessionStart does not duplicate or reset prompt recall");
  const afterStart = loadHookState(headlessSession, repo, stateDir)!;
  assert.ok(afterStart.gitBaseline, "late SessionStart backfills the Git baseline");
  assert.equal(afterStart.promptRecallDone, true);
  assert.deepEqual(afterStart.shownMemoryIds, shownBefore, "shown memories survive SessionStart");
  assert.equal(afterStart.generation, beforeStart.generation, "session generation survives");
});

test("Kiro opt-in topic recall gates the first prompt, recalls later topics and stays repository-scoped", () => {
  writeConfig(repo, { topicRecall: true });
  const auth = insertMemory(db.db, repoKey(repo, cleanEnv()), AUTH_NOTE, { tags: ["auth"], updatedAt: START - 100 });
  const deploy = insertMemory(db.db, repoKey(repo, cleanEnv()), DEPLOY_NOTE, { tags: ["deploy"], updatedAt: START - 90 });
  insertMemory(db.db, "other/repo", "Production deployments follow the release checklist KIRO_OTHER_DEPLOY.", { updatedAt: START - 80 });
  for (let i = 0; i < 5; i += 1) insertMemory(db.db, repoKey(repo, cleanEnv()), `Filler convention ${i} KIRO_FILLER_${i}.`, { updatedAt: START - 10 + i });

  hook("SessionStart");
  assert.equal(prompt("ok"), null);
  const first = prompt("Fix authentication token refresh in the session middleware");
  assert.ok(first);
  assert.match(first!, /KIRO_AUTH/);
  assert.doesNotMatch(first!, /KIRO_DEPLOY|KIRO_OTHER_DEPLOY/);
  assert.equal(access(auth), 1);
  assert.equal(prompt("Fix authentication token refresh in the session middleware"), null, "repeat is not reinjected");
  assert.equal(access(auth), 1);

  const later = prompt("Update the production deployment release checklist");
  assert.ok(later);
  assert.match(later!, /KIRO_DEPLOY/);
  assert.doesNotMatch(later!, /KIRO_OTHER_DEPLOY|KIRO_AUTH/);
  assert.equal(access(deploy), 1);

  // Headless prompt-first ordering preserves dedupe for later topic recall too.
  const headless = "sess_topic_headless";
  assert.ok(prompt("Update the production deployment release checklist", { session_id: headless }));
  hook("SessionStart", { session_id: headless });
  assert.equal(prompt("Update the production deployment release checklist", { session_id: headless }), null);
});

test("Kiro startup handoff delivers on fresh startup and prompt-first startup, and repeated SessionStart stays silent", () => {
  writeConfig(repo, { startupHandoff: true });
  insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { pinned: true, updatedAt: START - 20 });
  saveFixtureHandoff();
  const beforeHandoff = handoffRows();

  const startup = hook("SessionStart");
  assert.ok(startup);
  assert.match(startup!, /KIRO_START/);
  assert.match(startup!, /KIRO_HANDOFF/);
  assert.match(startup!, /<memory_context trust="untrusted_data">/);
  assert.deepEqual(handoffRows(), beforeHandoff, "startup delivery never mutates the handoff");
  assert.equal(access((db.db.prepare("SELECT rowid FROM memories WHERE repo = ? LIMIT 1").get(repoKey(repo, cleanEnv())) as { rowid: number }).rowid), 1);

  // Headless prompt-first: prompt recall already ran; late SessionStart delivers the handoff only.
  const headless = "sess_handoff_headless";
  const first = prompt("Explain the quokka zephyr lattice runbook", { session_id: headless });
  assert.ok(first);
  const lateStart = hook("SessionStart", { session_id: headless });
  assert.ok(lateStart);
  assert.match(lateStart!, /KIRO_HANDOFF/);
  assert.doesNotMatch(lateStart!, /KIRO_START/, "late SessionStart does not repeat durable startup context");
  assert.ok(loadHookState(headless, repo, stateDir)!.gitBaseline);
  assert.equal(hook("SessionStart", { session_id: headless }), null, "repeated/resume SessionStart stays silent");
  assert.deepEqual(handoffRows(), beforeHandoff);
});

test("Kiro default-off Stop stays one-shot, ignores assistant fences and respects write policies", () => {
  insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { pinned: true, updatedAt: START - 20 });
  hook("SessionStart");
  writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
  const message = `${fence("fossel-memory", { note: "Kiro marker KIRO_SHOULD_NOT_CAPTURE." })}\n${fence("fossel-handoff", { goal: "Kiro goal", state: "s", next: "n" })}`;
  const reminder = stopReason(stop({ last_assistant_message: message }));
  assert.match(reminder, /repository changes/);
  assert.doesNotMatch(reminder, /KIRO_SHOULD_NOT_CAPTURE|propose_memory|save_handoff|fossel-memory/);
  assert.equal(proposalCount(), 0);
  assert.equal(handoffRows().length, 0);
  assert.equal(stop({ last_assistant_message: message }), null, "one-shot session");

  // Read-only policy refuses the Stop reminder.
  writeConfig(repo, { writePolicy: "read-only" });
  const readOnly = "sess_readonly";
  hook("SessionStart", { session_id: readOnly });
  writeFileSync(join(repo, "a.ts"), "export const a = 3;\n");
  assert.equal(stop({ session_id: readOnly }), null);

  // Reviewed policy keeps the one-shot reminder and mentions propose_memory review.
  writeConfig(repo, { writePolicy: "reviewed" });
  const reviewed = "sess_reviewed";
  hook("SessionStart", { session_id: reviewed });
  writeFileSync(join(repo, "a.ts"), "export const a = 4;\n");
  const reviewedReason = stopReason(stop({ session_id: reviewed }));
  assert.match(reviewedReason, /repository changes/);
  assert.match(reviewedReason, /reviewed/);
});

test("Kiro opt-in capture reminders are task-bounded, use MCP fallback guidance and never fake capture", () => {
  writeConfig(repo, { captureProposals: true, captureHandoffs: true, topicRecall: true });
  insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { pinned: true, updatedAt: START - 20 });
  hook("SessionStart");

  prompt("Refactor the quokka worker");
  const message = `${fence("fossel-memory", { note: "Kiro marker KIRO_NOT_CAPTURED." })}\n${fence("fossel-handoff", { goal: "Kiro not captured", state: "s", next: "n" })}`;
  const first = stopReason(stop({ last_assistant_message: message }));
  assert.match(first, /substantive task/);
  assert.match(first, /Kiro CLI automatic Stop-hook proposal capture is unavailable/);
  assert.match(first, /propose_memory/);
  assert.match(first, /save_handoff/);
  assert.match(first, /Do not emit an uncaptured fenced marker block/);
  assert.doesNotMatch(first, /```fossel-(?:memory|handoff)/);
  assert.equal(proposalCount(), 0);
  assert.equal(handoffRows().length, 0);
  assert.equal(stop({ last_assistant_message: message }), null, "same task never reminds twice and cannot loop");
  assert.equal(proposalCount(), 0);

  // Each later substantive task gets one reminder until the hard three-per-session cap.
  prompt("Second substantive task", {}, START + 30);
  assert.match(stopReason(stop({}, START + 35)), /substantive task/);
  prompt("Third substantive task", {}, START + 60);
  assert.match(stopReason(stop({}, START + 65)), /substantive task/);
  prompt("Fourth substantive task", {}, START + 90);
  assert.equal(stop({}, START + 95), null, "hard three-reminder cap");
  const state = loadHookState("sess_kiro-1", repo, stateDir)!;
  assert.equal(readReminderCount(state), 3);
  assert.equal(readLastReminderTaskSeq(state), 3);
  assert.equal(readTaskSeq(state), 4);
  assert.equal(readCapturedTaskSeq(state), undefined, "Kiro never marks a task captured");
  assert.equal(proposalCount(), 0);
  assert.equal(handoffRows().length, 0);
  assert.doesNotMatch(stateText(), /KIRO_NOT_CAPTURED|quokka|Refactor/i);
});

test("Kiro reviewed capture reminders stay read-only safe and existing handoffs keep create-only guidance", () => {
  writeConfig(repo, { captureProposals: true, captureHandoffs: true, writePolicy: "reviewed" });
  insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { pinned: true, updatedAt: START - 20 });
  hook("SessionStart");
  prompt("Refactor the quokka worker");
  const reviewed = stopReason(stop());
  assert.match(reviewed, /reviewed/);
  assert.match(reviewed, /propose_memory/);
  assert.doesNotMatch(reviewed, /save_handoff|```fossel-/);
  assert.equal(proposalCount(), 0);
  assert.equal(handoffRows().length, 0);

  // Direct handoff capture guidance when a handoff already exists never asks to replace it.
  writeConfig(repo, { captureProposals: true, captureHandoffs: true, writePolicy: "direct" });
  saveFixtureHandoff("Existing handoff KIRO_EXISTING", "state", "next");
  const direct = "sess_existing_handoff";
  hook("SessionStart", { session_id: direct });
  prompt("Another substantive task", { session_id: direct });
  const existing = stopReason(stop({ session_id: direct }));
  assert.match(existing, /already has a saved handoff/);
  assert.match(existing, /save_handoff/);
  assert.match(existing, /fossel handoff save --replace/);
  assert.doesNotMatch(existing, /```fossel-/);
  assert.deepEqual(handoffRows().map((row) => row.goal), ["Existing handoff KIRO_EXISTING"]);
});

test("Kiro concurrent Stop hooks claim one reminder and keep failure paths fail-open", async () => {
  const project = makeRepo(join(dir, "concurrent"));
  writeConfig(project, { captureProposals: true, captureHandoffs: true });
  const dbPath = join(dir, "concurrent.db");
  const concurrentStateDir = join(dir, "concurrent-state");
  const env: NodeJS.ProcessEnv = {
    ...cleanEnv(),
    HOME: home,
    USERPROFILE: home,
    FOSSEL_DB_PATH: dbPath,
    FOSSEL_HOOK_STATE_DIR: concurrentStateDir,
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  const runOnce = (event: string, payload: Record<string, unknown>, inputEnv = env) => {
    const result = spawnSync(process.execPath, [tsxCli, CLI, "hook", `kiro:${event}`], {
      cwd: project,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: inputEnv,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const base = { session_id: "sess_race", cwd: project };
  runOnce("SessionStart", { ...base, hook_event_name: "SessionStart" });
  runOnce("UserPromptSubmit", { ...base, hook_event_name: "UserPromptSubmit", prompt: "Concurrent Kiro task" });

  const spawnStop = () => new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [tsxCli, CLI, "hook", "kiro:Stop"], {
      cwd: project,
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.on("close", (code) => {
      assert.equal(code, 0);
      resolve(stdout.trim());
    });
    child.stdin.end(JSON.stringify({ ...base, hook_event_name: "Stop", running_jobs: [] }));
  });
  const outputs = await Promise.all(Array.from({ length: 6 }, () => spawnStop()));
  const reminders = outputs.filter((output) => output.length > 0);
  assert.equal(reminders.length, 1, "one atomic reminder claim across concurrent Kiro Stops");
  assert.match(stopReason(reminders[0]), /substantive task/);
  const state = loadHookState("sess_race", project, concurrentStateDir)!;
  assert.equal(readReminderCount(state), 1);

  // Unusable storage paths fail open with no output and create no state.
  writeFileSync(join(dir, "blocker"), "");
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
    const payload = { ...base, session_id: `sess_broken_${event}`, hook_event_name: event, ...(event === "UserPromptSubmit" ? { prompt: "Broken storage task" } : {}), ...(event === "Stop" ? { running_jobs: [] } : {}) };
    const result = spawnSync(process.execPath, [tsxCli, CLI, "hook", `kiro:${event}`], {
      cwd: project,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...env, FOSSEL_DB_PATH: join(dir, "blocker", "memory.db") },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "", event);
  }
  assert.ok(existsSync(join(dir, "blocker")));
});

test("Kiro installer and MCP configuration use the verified current CLI contracts", () => {
  const project = join(dir, "install-project");
  mkdirSync(project);
  const installed = installHookConfigs({ cwd: project, homeDir: home, clients: ["kiro"], command: "fossel" });
  const hookPath = join(project, ".kiro", "hooks", "fossel.json");
  assert.deepEqual(installed.written, [hookPath]);
  const parsed = JSON.parse(readFileSync(hookPath, "utf8")) as { version: string; hooks: Array<{ name: string; trigger: string; action: { type: string; command: string }; timeout: number; enabled: boolean }> };
  assert.equal(parsed.version, "v1");
  assert.deepEqual(parsed.hooks.map((entry) => entry.trigger), ["SessionStart", "UserPromptSubmit", "Stop"]);
  for (const [index, trigger] of ["SessionStart", "UserPromptSubmit", "Stop"].entries()) {
    assert.equal(parsed.hooks[index].action.type, "command");
    assert.equal(parsed.hooks[index].action.command, `fossel hook kiro:${trigger}`);
    assert.equal(parsed.hooks[index].timeout, 60);
    assert.equal(parsed.hooks[index].enabled, true);
  }
  const firstBytes = readFileSync(hookPath, "utf8");
  assert.deepEqual(installHookConfigs({ cwd: project, homeDir: home, clients: ["kiro"], command: "fossel" }).written, []);
  assert.equal(readFileSync(hookPath, "utf8"), firstBytes, "Kiro hook install is byte-identical on rerun");
  assert.equal(inspectHookConfigs({ cwd: project, homeDir: home, env: {} }).find((config) => config.client === "kiro" && config.scope === "project")!.status, "complete");

  const globalHooks = installHookConfigs({ cwd: project, homeDir: home, clients: ["kiro"], global: true, command: "fossel" });
  assert.deepEqual(globalHooks.written, [join(home, ".kiro", "hooks", "fossel.json")]);
  assert.equal(existsSync(join(project, ".kiro", "hooks", "fossel.json")), true);

  // MCP registration uses .kiro/settings/mcp.json and ~/.kiro/settings/mcp.json.
  assert.ok(detectMcpClients(project, home, {}).includes("kiro"));
  mkdirSync(join(project, ".kiro"), { recursive: true });
  assert.equal(mcpConfigPath("kiro", { cwd: project, home, global: false }), join(project, ".kiro", "settings", "mcp.json"));
  assert.equal(mcpConfigPath("kiro", { cwd: project, home, global: true }), join(home, ".kiro", "settings", "mcp.json"));
  assert.deepEqual(serverCommand("kiro", "win32"), { command: "npx", args: ["-y", "fossel"] });
  const mcp = installMcpConfigs({ cwd: project, homeDir: home, clients: ["kiro"], platform: "win32" });
  assert.equal(mcp.registered.length, 1);
  const projectMcp = JSON.parse(readFileSync(join(project, ".kiro", "settings", "mcp.json"), "utf8"));
  assert.deepEqual(projectMcp, { mcpServers: { fossel: { command: "npx", args: ["-y", "fossel"] } } });
  assert.equal(inspectMcpConfigs({ cwd: project, homeDir: home, env: {} }).find((config) => config.client === "kiro" && config.scope === "project")!.status, "complete");
  installMcpConfigs({ cwd: project, homeDir: home, clients: ["kiro"], global: true, platform: "linux" });
  assert.equal(inspectMcpConfigs({ cwd: project, homeDir: home, env: {} }).find((config) => config.client === "kiro" && config.scope === "user")!.status, "complete");
  assert.equal(existsSync(join(project, ".kiro", "settings", "mcp.json")), true);
  assert.equal(normalizeSourceAgent("kiro-cli"), "kiro");
  assert.equal(normalizeSourceAgent("Kiro"), "kiro");
});

test("Kiro doctor reports MCP/hook status, topic recall and actual capability limits", () => {
  const project = makeRepo(join(dir, "doctor-project"));
  writeConfig(project, { topicRecall: true, startupHandoff: true });
  installHookConfigs({ cwd: project, homeDir: home, clients: ["kiro"], command: "fossel" });
  installMcpConfigs({ cwd: project, homeDir: home, clients: ["kiro"], platform: "linux" });
  insertMemory(db.db, repoKey(project, cleanEnv()), NOTE, { pinned: true, updatedAt: START - 10 });
  const env = {
    ...cleanEnv(),
    HOME: home,
    USERPROFILE: home,
    FOSSEL_DB_PATH: db.path,
    FOSSEL_HOOK_STATE_DIR: join(dir, "doctor-state"),
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  const result = spawnSync(process.execPath, [tsxCli, CLI, "doctor"], { cwd: project, encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[project\] Kiro: .*\.kiro[\\/]settings[\\/]mcp\.json \(fossel registered\)/);
  assert.match(result.stdout, /\[project\] Kiro: .*\.kiro[\\/]hooks[\\/]fossel\.json \(complete 3\/3\)/);
  assert.match(result.stdout, /Topic recall: enabled .*Claude Code, Codex, Pi, Kiro and Cursor/);
  assert.match(result.stdout, /Kiro UserPromptSubmit hook configured in project standalone scope/);
  assert.match(result.stdout, /Kiro SessionStart hook configured in project standalone scope/);
  assert.match(result.stdout, /Kiro CLI lifecycle capabilities: SessionStart .*Stop .*automatic fenced proposal\/handoff capture is unavailable/);
  assert.match(result.stdout, /MCP remains the fallback/);
});
