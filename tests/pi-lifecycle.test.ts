import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, test } from "node:test";
import Database from "better-sqlite3";
import { checkCommandArgs } from "../src/cli.js";
import {
  installHookConfigs,
  inspectHookConfigs,
} from "../src/lib/hook-config.js";
import { isSupportedHookEvent, resolveHookInvocation, runHook } from "../src/lib/hook.js";
import { loadHookState, readCapturedTaskSeq, readReminderCount, readTaskSeq } from "../src/lib/hook-state.js";
import {
  PI_EXTENSION_EVENTS,
  PI_EXTENSION_MARKER,
  installPiExtension,
  inspectPiExtension,
  piExtensionPath,
  renderPiExtension,
  uninstallPiExtension,
} from "../src/lib/pi-extension.js";
import { createTestDb, insertMemory, type TestDb } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const START = 1_800_000_000;
const FIXTURE_DATE = "@1600000000 +0000";
const NOTE = "Quokka workers use the zephyr lattice runbook NOTE_MARKER.";
const SECOND_NOTE = "Redis caches product listings for five minutes REDIS_MARKER.";

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(GIT_|FOSSEL_)/i.test(key) || ["CLAUDE_PROJECT_DIR", "CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT", "PI_CODING_AGENT_DIR"].includes(key)) {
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
    ["-c", "user.name=Pi Fixture", "-c", "user.email=pi@fossel.invalid", "-c", "commit.gpgsign=false", ...args],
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

function piEvent(event: "session_start" | "before_agent_start" | "agent_before_settle", patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hook_event_name: event,
    session_id: "pi-s1",
    cwd: repo,
    ...(event === "session_start" ? { source: "startup" } : {}),
    ...(event === "before_agent_start" ? { prompt: "Fix the quokka zephyr lattice worker" } : {}),
    ...(event === "agent_before_settle" ? { last_assistant_message: null, stop_hook_active: false } : {}),
    ...patch,
  };
}

function hook(
  event: "session_start" | "before_agent_start" | "agent_before_settle",
  patch: Record<string, unknown> = {},
  now = START,
  cwd = repo,
) {
  const payload = piEvent(event, { cwd, ...patch });
  return runHook({
    eventArg: `pi:${event}`,
    payload,
    db: db.db,
    stateDir,
    now,
    env: {},
    updateNotice: { statePath: join(dir, "version.json") },
  });
}

const prompt = (text: string, patch: Record<string, unknown> = {}, now = START, cwd = repo) =>
  hook("before_agent_start", { prompt: text, ...patch }, now, cwd);
const stop = (message: string | null, patch: Record<string, unknown> = {}, now = START, cwd = repo) =>
  hook("agent_before_settle", { last_assistant_message: message, stop_hook_active: false, ...patch }, now, cwd);

function fence(marker: "fossel-memory" | "fossel-handoff", value: Record<string, unknown>): string {
  return ["Summary.", `\`\`\`${marker}`, JSON.stringify(value), "```", "Done."].join("\n");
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

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-pi-")));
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

test("Pi events are recognized explicitly and never share another client's prefix", () => {
  for (const event of PI_EXTENSION_EVENTS) {
    assert.equal(isSupportedHookEvent(`pi:${event}`), true);
    assert.equal(isSupportedHookEvent(`pi:${event.replace(/_/g, "")}`), true);
  }
  assert.equal(isSupportedHookEvent("pi:post_tool_use"), false);
  assert.equal(isSupportedHookEvent("pi:input"), false);
  assert.deepEqual(resolveHookInvocation("pi:before_agent_start", { conversation_id: "cursor-id" }).client, "pi");
  assert.deepEqual(resolveHookInvocation("pi:agent_before_settle", { transcript_path: "never.jsonl" }).client, "pi");
  assert.equal(resolveHookInvocation("session_start", { hook_event_name: "session_start" }).client, "pi");
});

test("Pi install is explicit opt-in, idempotent, inspectable and cleanly removable", () => {
  const project = join(dir, "project");
  mkdirSync(project);
  assert.equal(checkCommandArgs("init", ["--hooks", "--pi"]).ok, true);
  assert.equal(checkCommandArgs("init", ["--hooks", "--pi", "--global"]).ok, true);
  assert.equal(checkCommandArgs("init", ["--hooks", "--pi", "--uninstall"]).ok, true);
  assert.equal(checkCommandArgs("init", ["--pi"]).ok, false);
  assert.equal(checkCommandArgs("init", ["--uninstall"]).ok, false);
  assert.equal(checkCommandArgs("init", ["--hooks", "--uninstall"]).ok, false);
  assert.equal(checkCommandArgs("init", ["--hooks", "--pi", "--claude", "--uninstall"]).ok, false);

  const defaults = installHookConfigs({ cwd: project, homeDir: home, command: "fossel" });
  assert.equal(defaults.written.length, 3);
  assert.equal(existsSync(join(project, ".pi", "extensions", "fossel.js")), false, "plain install never adds Pi");

  const installed = installHookConfigs({ cwd: project, homeDir: home, clients: ["pi"], command: "fossel" });
  const path = piExtensionPath({ cwd: project, homeDir: home, env: {} });
  assert.deepEqual(installed.written, [path]);
  assert.equal(installed.warnings.length, 0);
  const first = readFileSync(path, "utf8");
  assert.ok(first.startsWith(PI_EXTENSION_MARKER));
  assert.match(first, /pi\.on\("session_start"/);
  assert.match(first, /pi\.on\("before_agent_start"/);
  assert.match(first, /pi\.on\("agent_before_settle"/);
  assert.equal(renderPiExtension("fossel"), first);

  const again = installHookConfigs({ cwd: project, homeDir: home, clients: ["pi"], command: "fossel" });
  assert.deepEqual(again.written, []);
  assert.equal(readFileSync(path, "utf8"), first, "rerun is byte-identical");

  const inspected = inspectHookConfigs({ cwd: project, homeDir: home, env: {} });
  const piProject = inspected.find((config) => config.client === "pi" && config.scope === "project")!;
  assert.equal(piProject.status, "complete");
  assert.deepEqual(piProject.events, [...PI_EXTENSION_EVENTS]);
  assert.equal(inspected.find((config) => config.client === "pi" && config.scope === "user")!.status, "missing");

  const scriptOnly = join(dir, "global-agent");
  const globalInstall = installHookConfigs({
    cwd: project, homeDir: home, clients: ["pi"], global: true, command: "npx -y fossel", env: { PI_CODING_AGENT_DIR: scriptOnly },
  });
  const globalPath = join(scriptOnly, "extensions", "fossel.js");
  assert.deepEqual(globalInstall.written, [globalPath]);
  assert.match(readFileSync(globalPath, "utf8"), /const FOSSEL_COMMAND = "npx -y fossel"/);
  assert.equal(readFileSync(path, "utf8"), first, "global scope never changes project scope");
  assert.equal(inspectHookConfigs({ cwd: project, homeDir: home, env: { PI_CODING_AGENT_DIR: scriptOnly } })
    .find((config) => config.client === "pi" && config.scope === "user")!.status, "complete");

  const uninstalled = installHookConfigs({ cwd: project, homeDir: home, clients: ["pi"], command: "fossel", uninstall: true });
  assert.deepEqual(uninstalled.removed, [path]);
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(join(project, ".pi")), false, "empty Fossel-created project directories are pruned");
  const absent = installHookConfigs({ cwd: project, homeDir: home, clients: ["pi"], command: "fossel", uninstall: true });
  assert.deepEqual(absent.removed, []);
  assert.equal(absent.warnings.length, 0);

  // An unrelated file is never overwritten or removed.
  mkdirSync(join(project, ".pi", "extensions"), { recursive: true });
  writeFileSync(path, "export default function custom() {}\n");
  const refused = installHookConfigs({ cwd: project, homeDir: home, clients: ["pi"], command: "fossel" });
  assert.deepEqual(refused.written, []);
  assert.match(refused.warnings.join("\n"), /not a Fossel-generated Pi extension/);
  const refusedUninstall = uninstallPiExtension({ cwd: project, homeDir: home, env: {} });
  assert.equal(refusedUninstall.status, "skipped");
  assert.equal(readFileSync(path, "utf8"), "export default function custom() {}\n");
  assert.equal(inspectPiExtension(path).status, "missing-entry");
});

test("Pi default-off startup, first prompt, repeat suppression, one-shot Stop and resume isolation", () => {
  const noteId = insertMemory(db.db, "app", NOTE, { pinned: true, updatedAt: START - 20 });
  insertMemory(db.db, "other/repo", "Other repository marker OTHER_REPO", { updatedAt: START - 10 });

  const startup = hook("session_start");
  assert.ok(startup);
  assert.match(startup!, /NOTE_MARKER/);
  assert.doesNotMatch(startup!, /OTHER_REPO/);
  assert.doesNotMatch(startup!, /^\{/);
  assert.equal(access(noteId), 1);
  const state = loadHookState("pi-s1", repo, stateDir)!;
  assert.ok(state.gitBaseline);
  assert.equal(state.shownMemoryIds.length, 1);

  // Acknowledgements do not consume the first recall or advance a capture task.
  assert.equal(prompt("ok"), null);
  assert.equal(prompt("/help"), null);
  assert.equal(loadHookState("pi-s1", repo, stateDir)!.promptRecallDone, false);

  const secondId = insertMemory(db.db, "app", SECOND_NOTE, { updatedAt: START - 10 });
  const first = prompt("How does Redis cache product listings?");
  assert.ok(first);
  assert.match(first!, /REDIS_MARKER/);
  assert.equal(access(secondId), 1);
  assert.equal(loadHookState("pi-s1", repo, stateDir)!.promptRecallDone, true);
  assert.equal(prompt("Tell me more about Redis caching semantics"), null, "later prompts stay silent when topic recall is off");

  const rawState = stateText();
  assert.doesNotMatch(rawState, /quokka|Redis|zephyr|prompt"/i, "no prompt or memory text is persisted");

  // Default-off Stop reminder remains one-shot and needs a readable changed tree with no memory activity.
  writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
  const reminder = stop(null);
  assert.ok(reminder);
  const parsed = JSON.parse(reminder!) as { decision: string; reason: string };
  assert.equal(parsed.decision, "block");
  assert.match(parsed.reason, /repository changes/);
  assert.equal(stop(null), null, "one-shot session");
  assert.equal(stop(null, { stop_hook_active: true }), null, "active Stop never continues");

  // Resume/reload keeps the session state and emits no repeated startup context.
  const before = stateText();
  for (const source of ["resume", "compact"]) {
    assert.equal(hook("session_start", { source }), null);
    assert.equal(stateText(), before);
  }
  // A new session id starts independent state and receives startup recall again.
  const otherSession = hook("session_start", { session_id: "pi-s2" });
  assert.ok(otherSession);
  assert.match(otherSession!, /NOTE_MARKER/);
});

test("Pi topic recall is opt-in, task-aware, repo-scoped and duplicate-free", () => {
  writeConfig(repo, { topicRecall: true, captureProposals: true, captureHandoffs: true });
  const auth = insertMemory(db.db, "app", "Authentication tokens refresh in the session middleware AUTH_MARKER.", { tags: ["auth"], updatedAt: START - 100 });
  const deploy = insertMemory(db.db, "app", "Production deployments follow the release checklist DEPLOY_MARKER.", { tags: ["deploy"], updatedAt: START - 90 });
  insertMemory(db.db, "other/repo", "Production deployments follow the release checklist OTHER_REPO_DEPLOY.", { updatedAt: START - 80 });
  for (let i = 0; i < 5; i += 1) insertMemory(db.db, "app", `Filler convention number ${i} FILLER_${i}.`, { updatedAt: START - 10 + i });

  assert.ok(hook("session_start"));
  const first = prompt("Fix authentication token refresh in the session middleware");
  assert.ok(first);
  assert.match(first!, /AUTH_MARKER/);
  assert.doesNotMatch(first!, /DEPLOY_MARKER|OTHER_REPO_DEPLOY/);
  assert.equal(access(auth), 1);
  assert.equal(prompt("Fix authentication token refresh in the session middleware"), null, "repeat is not reinjected");
  assert.equal(access(auth), 1);

  const later = prompt("Update the production deployment release checklist");
  assert.ok(later);
  assert.match(later!, /DEPLOY_MARKER/);
  assert.doesNotMatch(later!, /OTHER_REPO_DEPLOY|AUTH_MARKER/);
  assert.equal(access(deploy), 1);
});

test("Pi startup handoff delivers once on fresh start and stays silent on resume or reload", () => {
  writeConfig(repo, { startupHandoff: true });
  insertMemory(db.db, "app", NOTE, { pinned: true, updatedAt: START - 20 });
  const saved = spawnSync(process.execPath, [tsxCli, CLI, "handoff", "save", "--goal", "Finish Pi adapter HANDOFF_GOAL", "--state", "Hooks wired", "--next", "Run acceptance"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...cleanEnv(), HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, "agent"), FOSSEL_DB_PATH: db.path, FOSSEL_HOOK_STATE_DIR: stateDir, FOSSEL_NO_UPDATE_NOTICE: "1" },
  });
  assert.equal(saved.status, 0, saved.stderr);
  const first = hook("session_start");
  assert.ok(first);
  assert.match(first!, /NOTE_MARKER/);
  assert.match(first!, /HANDOFF_GOAL/);
  assert.match(first!, /<memory_context trust="untrusted_data">/);
  assert.equal(hook("session_start", { source: "resume" }), null);
  assert.equal(hook("session_start", { source: "compact" }), null);
  assert.ok(hook("session_start", { session_id: "pi-new" }));
});

test("Pi opt-in capture queues human-reviewed proposals, saves create-only handoffs and replays safely", () => {
  writeConfig(repo, { captureProposals: true, captureHandoffs: true, topicRecall: true });
  insertMemory(db.db, "app", NOTE, { pinned: true, updatedAt: START - 20 });
  hook("session_start");
  prompt("Refactor the quokka worker");

  const memoryFence = fence("fossel-memory", { note: "Quokka workers retry transient failures with capped backoff CAP_PROPOSAL." });
  const handoffFence = fence("fossel-handoff", { goal: "Finish worker refactor GOAL_PI", state: "Parser changed", next: "Run the worker tests" });
  const combined = `${memoryFence}\n\n${handoffFence}`;

  // First Stop: guidance only, no capture, one continuation claim.
  const reminder = stop(null);
  assert.ok(reminder);
  const parsed = JSON.parse(reminder!) as { decision: string; reason: string };
  assert.equal(parsed.decision, "block");
  assert.match(parsed.reason, /fossel-memory/);
  assert.match(parsed.reason, /fossel-handoff/);
  assert.match(parsed.reason, /substantive task/);

  // Active continuation carries strict markers; capture is silent and marks the task captured.
  assert.equal(stop(combined, { stop_hook_active: true }, START + 60), null);
  const proposals = db.db.prepare("SELECT note, repo, status, source_client FROM memory_proposals WHERE repo = 'app'").all() as Array<{ note: string; status: string; source_client: string }>;
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].status, "pending");
  assert.equal(proposals[0].source_client, "pi");
  assert.match(proposals[0].note, /CAP_PROPOSAL/);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = 'app' AND note LIKE '%CAP_PROPOSAL%'").get() as { n: number }).n, 0, "proposals stay pending until human review");
  const handoffs = db.db.prepare("SELECT goal, state, next_step FROM repo_handoffs").all() as Array<{ goal: string; state: string; next_step: string }>;
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].goal, "Finish worker refactor GOAL_PI");
  const state = loadHookState("pi-s1", repo, stateDir)!;
  assert.equal(readCapturedTaskSeq(state), readTaskSeq(state));

  // Replays in the same session cannot duplicate proposals or replace/clear the handoff.
  assert.equal(stop(combined, {}, START + 70), null);
  assert.equal(stop(combined, { stop_hook_active: true }, START + 80), null);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n, 1);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM repo_handoffs").get() as { n: number }).n, 1);

  // Later substantive tasks are eligible again up to the session cap, without repeating task 1.
  prompt("Second substantive task", {}, START + 90);
  const secondReminder = stop(null, {}, START + 95);
  assert.ok(secondReminder);
  const secondParsed = JSON.parse(secondReminder!) as { reason: string };
  assert.match(secondParsed.reason, /substantive task/);
  assert.equal(readReminderCount(loadHookState("pi-s1", repo, stateDir)!), 2);
  const raw = stateText();
  assert.doesNotMatch(raw, /CAP_PROPOSAL|GOAL_PI|Parser changed|Finish worker|Refactor the quokka/i);
  assert.match(raw, /"proposalCaptureKeys":\["[0-9a-f]{64}"/);
  assert.match(raw, /"handoffCaptureKeys":\["[0-9a-f]{64}"/);
});

test("Pi capture respects reviewed and read-only write policies", () => {
  // read-only: no reminder, no proposal, no handoff.
  writeConfig(repo, { captureProposals: true, captureHandoffs: true, writePolicy: "read-only" });
  insertMemory(db.db, "app", NOTE, { pinned: true, updatedAt: START - 20 });
  hook("session_start");
  prompt("Refactor the quokka worker");
  assert.equal(stop(null), null);
  assert.equal(stop(`${fence("fossel-memory", { note: "Never queued READONLY_MARKER." })}\n${fence("fossel-handoff", { goal: "Never saved", state: "s", next: "n" })}`), null);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n, 0);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM repo_handoffs").get() as { n: number }).n, 0);

  // reviewed: proposals queue for review; handoffs stay blocked; reminder is still bounded.
  const reviewedRepo = makeRepo(join(dir, "reviewed"));
  writeConfig(reviewedRepo, { captureProposals: true, captureHandoffs: true, writePolicy: "reviewed" });
  insertMemory(db.db, "reviewed", NOTE, { pinned: true, updatedAt: START - 10 });
  assert.ok(hook("session_start", {}, START, reviewedRepo));
  prompt("Review the quokka worker", {}, START, reviewedRepo);
  const reminder = stop(null, {}, START, reviewedRepo);
  assert.ok(reminder);
  assert.match((JSON.parse(reminder!) as { reason: string }).reason, /reviewed/);
  assert.equal(stop(`${fence("fossel-memory", { note: "Reviewed fact REVIEWED_PROPOSAL." })}\n${fence("fossel-handoff", { goal: "Blocked handoff", state: "s", next: "n" })}`, { stop_hook_active: true }, START + 60, reviewedRepo), null);
  const pending = db.db.prepare("SELECT note, status, source_client FROM memory_proposals WHERE repo = 'reviewed'").all() as Array<{ note: string; status: string; source_client: string }>;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, "pending");
  assert.equal(pending[0].source_client, "pi");
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM repo_handoffs WHERE repo = 'reviewed'").get() as { n: number }).n, 0);
});

test("generated Pi extension wires lifecycle events through the real CLI and fails open", async () => {
  const extDir = join(dir, "extension");
  mkdirSync(extDir);
  const project = makeRepo(join(dir, "project"));
  writeConfig(project, { topicRecall: true, captureProposals: true, captureHandoffs: true });
  const dbPath = join(dir, "ext.db");
  const hookStateDir = join(dir, "ext-state");
  const command = `node "${tsxCli}" "${CLI}"`;
  const install = installPiExtension(command, { cwd: project, homeDir: home, env: {} });
  assert.equal(install.status, "written");
  const modulePath = join(extDir, "fossel-extension.mjs");
  writeFileSync(modulePath, readFileSync(install.path, "utf8"));

  const envKeys = ["HOME", "USERPROFILE", "FOSSEL_DB_PATH", "FOSSEL_HOOK_STATE_DIR", "FOSSEL_NO_UPDATE_NOTICE", "PI_CODING_AGENT", "PI_CODING_AGENT_DIR"] as const;
  const previous = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.FOSSEL_DB_PATH = dbPath;
  process.env.FOSSEL_HOOK_STATE_DIR = hookStateDir;
  process.env.FOSSEL_NO_UPDATE_NOTICE = "1";
  process.env.PI_CODING_AGENT = "true";
  delete process.env.PI_CODING_AGENT_DIR;

  try {
    const realNow = Math.floor(Date.now() / 1000);
    const seedDb = new Database(dbPath);
    const { runMigrations } = await import("../src/db/migrate.js");
    runMigrations(seedDb);
    insertMemory(seedDb, "project", "Quokka workers use the zephyr lattice runbook PI_EXT_NOTE.", { pinned: true, updatedAt: realNow - 120 });
    seedDb.close();

    const mod = await import(`${pathToFileURL(modulePath).href}?v=${Date.now()}`);
    const handlers: Record<string, (event: any, ctx: any) => Promise<any>> = {};
    const sent: Array<{ message: any; options: any }> = [];
    mod.default({
      on(event: string, handler: (event: any, ctx: any) => Promise<any>) { handlers[event] = handler; },
      sendMessage(message: any, options: any) { sent.push({ message, options }); },
    });
    assert.deepEqual(Object.keys(handlers).sort(), [...PI_EXTENSION_EVENTS].sort());

    const sessionId = "pi-ext-session";
    const ctx = { cwd: project, sessionManager: { getSessionId: () => sessionId } };

    // session_start queues a hidden next-turn custom message with repository recall.
    await handlers.session_start({ type: "session_start", reason: "startup" }, ctx);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].message.customType, "fossel-context");
    assert.equal(sent[0].message.display, false);
    assert.match(sent[0].message.content, /PI_EXT_NOTE/);
    assert.deepEqual(sent[0].options, { deliverAs: "nextTurn", triggerTurn: false });

    // Resume/reload sends no duplicate startup context.
    await handlers.session_start({ type: "session_start", reason: "resume" }, ctx);
    assert.equal(sent.length, 1);

    // Acknowledgements are silent; the first substantive prompt is not repeated after delivery.
    const liveDb = new Database(dbPath);
    insertMemory(liveDb, "project", "Redis caches product listings REDIS_EXT_NOTE.", { updatedAt: realNow - 60 });
    liveDb.close();
    assert.equal(await handlers.before_agent_start({ type: "before_agent_start", messageType: "user", prompt: "ok" }, ctx), undefined);
    const firstPrompt = await handlers.before_agent_start({ type: "before_agent_start", messageType: "user", prompt: "How does Redis cache product listings?" }, ctx);
    assert.equal(firstPrompt.message.customType, "fossel-context");
    assert.equal(firstPrompt.message.display, false);
    assert.match(firstPrompt.message.content, /REDIS_EXT_NOTE/);
    assert.equal(await handlers.before_agent_start({ type: "before_agent_start", messageType: "user", prompt: "How does Redis cache product listings?" }, ctx), undefined);
    assert.equal(await handlers.before_agent_start({ type: "before_agent_start", messageType: "custom", prompt: "ignored" }, ctx), undefined);

    // agent_before_settle translates a Stop reminder into one hidden continuation entry.
    const reminder = await handlers.agent_before_settle({
      type: "agent_before_settle",
      entries: [],
      context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "One-off answer." }] }] },
    }, ctx);
    assert.equal(reminder.continue, true);
    assert.equal(reminder.entries.length, 1);
    assert.equal(reminder.entries[0].type, "custom_message");
    assert.equal(reminder.entries[0].customType, "fossel-reminder");
    assert.equal(reminder.entries[0].display, false);
    assert.match(reminder.entries[0].content, /fossel-memory/);

    // The next settle (stop_hook_active internally) captures strict blocks silently and returns no continuation.
    const block = [
      "I left a proposal and handoff.",
      "```fossel-memory",
      JSON.stringify({ note: "Pi extension capture note PI_EXT_PROPOSAL." }),
      "```",
      "```fossel-handoff",
      JSON.stringify({ goal: "Finish Pi extension GOAL_EXT", state: "Events wired", next: "Verify capture" }),
      "```",
    ].join("\n");
    const captured = await handlers.agent_before_settle({
      type: "agent_before_settle",
      entries: [],
      context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: block }] }] },
    }, ctx);
    assert.equal(captured, undefined);

    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const proposals = verifyDb.prepare("SELECT note, status, source_client FROM memory_proposals WHERE repo = 'project'").all() as Array<{ note: string; status: string; source_client: string }>;
      assert.equal(proposals.length, 1);
      assert.equal(proposals[0].status, "pending");
      assert.equal(proposals[0].source_client, "pi");
      const handoffs = verifyDb.prepare("SELECT goal, next_step FROM repo_handoffs").all() as Array<{ goal: string; next_step: string }>;
      assert.equal(handoffs.length, 1);
      assert.equal(handoffs[0].goal, "Finish Pi extension GOAL_EXT");
      assert.equal(handoffs[0].next_step, "Verify capture");
    } finally {
      verifyDb.close();
    }

    // Replaying the same settle does not duplicate writes or emit another continuation.
    const replay = await handlers.agent_before_settle({
      type: "agent_before_settle",
      entries: [],
      context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: block }] }] },
    }, ctx);
    assert.equal(replay, undefined);
    const replayDb = new Database(dbPath, { readonly: true });
    try {
      assert.equal((replayDb.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get() as { n: number }).n, 1);
      assert.equal((replayDb.prepare("SELECT COUNT(*) AS n FROM repo_handoffs").get() as { n: number }).n, 1);
    } finally {
      replayDb.close();
    }

    // A new substantive task gets one reminder; an active continuation without markers never gets a second one.
    const secondPrompt = await handlers.before_agent_start({ type: "agent_before_settle", messageType: "user", prompt: "Second substantive task" }, ctx);
    assert.equal(secondPrompt?.message?.customType ?? "fossel-context", "fossel-context");
    const nextReminder = await handlers.agent_before_settle({
      type: "agent_before_settle",
      entries: [],
      context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "Plain second answer." }] }] },
    }, ctx);
    assert.equal(nextReminder?.continue, true);
    assert.equal(await handlers.agent_before_settle({
      type: "agent_before_settle",
      entries: [],
      context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "Active continuation answer." }] }] },
    }, ctx), undefined, "active continuation never emits a second reminder");

    // A failing hook command fails open: every handler resolves with no action.
    const failingPath = join(dir, "failing", "fossel.js");
    mkdirSync(join(dir, "failing"), { recursive: true });
    writeFileSync(failingPath, renderPiExtension('node -e "process.exit(1)"'));
    const failingMod = await import(`${pathToFileURL(failingPath).href}?v=${Date.now()}`);
    const failingHandlers: Record<string, (event: any, ctx: any) => Promise<any>> = {};
    const failingSent: unknown[] = [];
    failingMod.default({
      on(event: string, handler: (event: any, ctx: any) => Promise<any>) { failingHandlers[event] = handler; },
      sendMessage(message: any) { failingSent.push(message); },
    });
    await failingHandlers.session_start({ type: "session_start", reason: "startup" }, ctx);
    assert.equal(failingSent.length, 0);
    assert.equal(await failingHandlers.before_agent_start({ type: "before_agent_start", messageType: "user", prompt: "Fix something" }, ctx), undefined);
    assert.equal(await failingHandlers.agent_before_settle({ type: "agent_before_settle", entries: [], context: { contextMessages: [] } }, ctx), undefined);
  } finally {
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("Pi doctor reports extension status, capabilities and duplicate project/user scopes", () => {
  const project = makeRepo(join(dir, "doctor-project"));
  writeConfig(project, { topicRecall: true });
  const env = { ...cleanEnv(), HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, "agent"), FOSSEL_HOOK_STATE_DIR: join(dir, "doctor-state"), FOSSEL_NO_UPDATE_NOTICE: "1" };
  const projectExt = installPiExtension("fossel", { cwd: project, homeDir: home, env });
  assert.equal(projectExt.status, "written");
  const run = () => spawnSync(process.execPath, [tsxCli, CLI, "doctor"], { cwd: project, encoding: "utf8", env: { ...env, FOSSEL_DB_PATH: join(dir, "doctor.db") } });
  const single = run();
  assert.equal(single.status, 0, single.stderr);
  assert.match(single.stdout, /\[project\] Pi: .*fossel\.js \(complete 3\/3\)/);
  assert.match(single.stdout, /Topic recall: enabled .*Claude Code, Codex and Pi/);
  assert.match(single.stdout, /Pi before_agent_start extension handler configured in project standalone scope; trust, execution and delivery remain unverified/);
  assert.match(single.stdout, /Pi native extension capabilities: session_start .*agent_before_settle/);
  assert.match(single.stdout, /MCP tools remain the fallback/);
  assert.doesNotMatch(single.stdout, /Potential duplicate Pi hook events/);

  const userExt = installPiExtension("fossel", { cwd: project, homeDir: home, global: true, env });
  assert.equal(userExt.status, "written");
  const duplicate = run();
  assert.equal(duplicate.status, 0, duplicate.stderr);
  assert.match(duplicate.stdout, /\[user\] Pi: .*fossel\.js \(complete 3\/3\)/);
  assert.match(duplicate.stdout, /Potential duplicate Pi hook events: session_start, before_agent_start, agent_before_settle/);
  assert.match(duplicate.stdout, /Pi before_agent_start extension handler configured in project and user standalone scope/);

  // A non-Fossel file at the path is reported as an entry, never overwritten or executed.
  writeFileSync(projectExt.path, "export default function custom() {}\n");
  const custom = run();
  assert.equal(custom.status, 0, custom.stderr);
  assert.match(custom.stdout, /\[project\] Pi: .*missing-entry 0\/3; missing session_start, before_agent_start, agent_before_settle; not a Fossel-generated Pi extension/);
});

test("Pi init install and uninstall CLI leave no database or rules writes", () => {
  const project = makeRepo(join(dir, "cli-project"));
  const cliEnv = {
    ...cleanEnv(),
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: join(home, "agent"),
    FOSSEL_DB_PATH: join(dir, "never", "memory.db"),
    FOSSEL_HOOK_STATE_DIR: join(dir, "never-state"),
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  const run = (args: string[]) => spawnSync(process.execPath, [tsxCli, CLI, ...args], { cwd: project, encoding: "utf8", env: cliEnv });
  const installed = run(["init", "--hooks", "--pi", "--no-mcp"]);
  assert.equal(installed.status, 0, installed.stderr);
  const extPath = join(project, ".pi", "extensions", "fossel.js");
  assert.ok(existsSync(extPath));
  assert.match(installed.stdout, /Pi configuration is not trust or execution/);

  // Uninstall exits before database/rules work: verify it removes only the generated extension.
  const uninstallProject = makeRepo(join(dir, "cli-uninstall"));
  const installExt = installPiExtension("fossel", { cwd: uninstallProject, homeDir: home, env: cliEnv });
  assert.equal(installExt.status, "written");
  const dbPath = join(dir, "never-uninstall", "memory.db");
  const uninstall = spawnSync(process.execPath, [tsxCli, CLI, "init", "--hooks", "--pi", "--uninstall"], {
    cwd: uninstallProject, encoding: "utf8", env: { ...cliEnv, FOSSEL_DB_PATH: dbPath },
  });
  assert.equal(uninstall.status, 0, uninstall.stderr);
  assert.match(uninstall.stdout, /Removed the Fossel Pi extension/);
  assert.equal(existsSync(installExt.path), false);
  assert.equal(existsSync(dbPath), false);
  assert.equal(existsSync(join(uninstallProject, "AGENTS.md")), false);
  assert.ok(lstatSync(uninstallProject).isDirectory());
});
