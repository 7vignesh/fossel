import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import Database from "better-sqlite3";
import { installHookConfigs } from "../src/lib/hook-config.js";
import {
  hasCapturableAssistantResponse,
  isCursorAssistantResponseHook,
  resolveHookInvocation,
  runHook,
} from "../src/lib/hook.js";
import {
  PENDING_PROMPT_TTL_SECONDS,
  createHookState,
  MAX_CAPTURE_STOP_REMINDERS,
  readCapturedTaskSeq,
  readReminderCount,
  readTaskSeq,
  saveHookState,
  type HookSessionState,
} from "../src/lib/hook-state.js";
import { clearHandoff, handoffScope, saveHandoff } from "../src/lib/handoff.js";
import { createTestDb, insertMemory, repoKey, type TestDb } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const START = 1_800_000_000;
const FIXTURE_DATE = "@1600000000 +0000";

const NOTE = "Quokka workers use the zephyr lattice runbook NOTE_CURSOR_MARKER.";
const OTHER_NOTE = "Quokka workers use the zephyr lattice runbook OTHER_CURSOR_MARKER.";
const AUTH_NOTE = "Authentication tokens refresh in the session middleware before expiry AUTH_CURSOR_MARKER.";
const DEPLOY_NOTE = "Production deployments follow the release checklist with blue-green rollout DEPLOY_CURSOR_MARKER.";
const REDIS_NOTE = "Redis caches product listings for five minutes REDIS_CURSOR_MARKER.";
const AUTH_PROMPT = "Fix authentication token refresh middleware";
const DEPLOY_PROMPT = "Update production deployment release checklist";
const REDIS_PROMPT = "Fix Redis cache expiration";
const COMMON_WORD_AUTH_PROMPT = "How are authentication tokens refreshed by the session middleware?";
const RECALL_PROMPT = "How do quokka workers use the zephyr lattice runbook?";

type CursorEvent =
  | "sessionStart"
  | "beforeSubmitPrompt"
  | "postToolUse"
  | "postToolUseFailure"
  | "afterAgentResponse"
  | "stop";

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(GIT_|FOSSEL_)/i.test(key) ||
      [
        "CLAUDE_PROJECT_DIR",
        "CURSOR_PROJECT_DIR",
        "CLAUDECODE",
        "USER_PROMPT",
        "PI_CODING_AGENT",
        "PI_CODING_AGENT_DIR",
      ].includes(key)
    ) {
      delete env[key];
    }
  }
  return env;
}

function gitIn(cwd: string, date: string, ...args: string[]) {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...cleanEnv(), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function makeRepo(path: string): string {
  mkdirSync(path, { recursive: true });
  gitIn(path, FIXTURE_DATE, "init", "-q", "-b", "main");
  writeFileSync(join(path, "a.ts"), "export const a = 1;\n");
  gitIn(path, FIXTURE_DATE, "add", "a.ts");
  gitIn(path, FIXTURE_DATE, "commit", "-qm", "fixture");
  return path;
}

function writeConfig(root: string, value: Record<string, unknown>): void {
  mkdirSync(join(root, ".fossel"), { recursive: true });
  writeFileSync(join(root, ".fossel", "config.json"), JSON.stringify(value));
}

function fence(marker: "fossel-memory" | "fossel-handoff", value: Record<string, unknown>): string {
  return ["Summary.", `\`\`\`${marker}`, JSON.stringify(value), "```", "Done."].join("\n");
}

let dir: string;
let repo: string;
let other: string;
let stateDir: string;
let home: string;
let db: TestDb;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-cursor-"));
  stateDir = join(dir, "state");
  home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  repo = makeRepo(join(dir, "app"));
  other = makeRepo(join(dir, "other"));
  db = createTestDb();
});

afterEach(() => {
  db.cleanup();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function cursorPayload(
  event: CursorEvent,
  session: string,
  patch: Record<string, unknown> = {},
  cwd = repo,
): Record<string, unknown> {
  return {
    conversation_id: session,
    generation_id: "gen-1",
    model: "synthetic-model",
    model_id: "synthetic-model",
    model_params: {},
    hook_event_name: event,
    cursor_version: "1.0.0",
    workspace_roots: [cwd],
    user_email: "fixture@example.invalid",
    transcript_path: join(dir, "never-read-cursor-transcript.jsonl"),
    ...(event === "sessionStart"
      ? { session_id: session, is_background_agent: false, composer_mode: "agent" }
      : {}),
    ...(event === "beforeSubmitPrompt" ? { prompt: "", attachments: [] } : {}),
    ...(event === "postToolUse"
      ? { tool_name: "read_file", tool_input: {}, tool_output: "ok", tool_use_id: "tu-1", cwd, duration: 12 }
      : {}),
    ...(event === "postToolUseFailure"
      ? {
          tool_name: "run_shell",
          tool_input: {},
          error_message: "command failed",
          tool_use_id: "tu-2",
          cwd,
          duration: 9,
          is_interrupt: false,
        }
      : {}),
    ...(event === "afterAgentResponse" ? { text: "" } : {}),
    ...(event === "stop" ? { status: "completed", loop_count: 0 } : {}),
    ...patch,
  };
}

function cursor(
  event: CursorEvent,
  session: string,
  patch: Record<string, unknown> = {},
  now = START,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): string | null {
  const cwd = options.cwd ?? repo;
  return runHook({
    eventArg: `cursor:${event}`,
    payload: cursorPayload(event, session, patch, cwd),
    db: db.db,
    stateDir,
    now,
    env: { ...cleanEnv(), ...options.env },
    updateNotice: { statePath: join(dir, "version.json") },
  });
}

function injected(output: string | null): string {
  return (JSON.parse(output ?? "{}") as { additional_context?: string }).additional_context ?? "";
}

function followup(output: string | null): string {
  return (JSON.parse(output ?? "{}") as { followup_message?: string }).followup_message ?? "";
}

function findState(root: string, session: string, cwd = repo): { path: string; raw: string; state: Record<string, unknown> } {
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    const path = join(root, name);
    const raw = readFileSync(path, "utf8");
    try {
      const state = JSON.parse(raw) as Record<string, unknown>;
      if (state.sessionId === session && state.cwd === cwd) return { path, raw, state };
    } catch {
      // Another session's deliberately corrupted file.
    }
  }
  throw new Error(`no state file for ${session} in ${cwd}`);
}

function stateOf(session: string, root = stateDir, cwd = repo): HookSessionState {
  return findState(root, session, cwd).state as unknown as HookSessionState;
}

function access(id: number): number {
  return (db.db.prepare("SELECT access_count AS n FROM memories WHERE rowid = ?").get(id) as { n: number }).n;
}

interface ProposalRow {
  id: string;
  repo: string;
  note: string;
  type: string | null;
  tags: string;
  source_client: string;
  status: string;
}

function proposals(): ProposalRow[] {
  return db.db
    .prepare("SELECT id, repo, note, type, tags, source_client, status FROM memory_proposals ORDER BY rowid")
    .all() as ProposalRow[];
}

interface HandoffRow {
  scope: string;
  repo: string;
  goal: string;
  state: string;
  next_step: string;
}

function handoffs(): HandoffRow[] {
  return db.db.prepare("SELECT scope, repo, goal, state, next_step FROM repo_handoffs ORDER BY scope").all() as HandoffRow[];
}

function saveRepoHandoff(goal: string, now = START): HandoffRow {
  const located = handoffScope(repo, cleanEnv());
  assert.ok(located.ok);
  const result = saveHandoff(
    db.db,
    located.scope.key,
    "app",
    { goal, state: `State for ${goal}`, next: `Next for ${goal}` },
    { replace: false, now },
  );
  assert.equal(result.status, "saved");
  return handoffs()[0];
}

function cliEnv(overrides: NodeJS.ProcessEnv = {}, dbPath = db.path, hookStateDir = stateDir): NodeJS.ProcessEnv {
  return {
    ...cleanEnv(),
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, ".codex"),
    FOSSEL_DB_PATH: dbPath,
    FOSSEL_HOOK_STATE_DIR: hookStateDir,
    FOSSEL_NO_UPDATE_NOTICE: "1",
    ...overrides,
  };
}

function runCli(
  args: string[],
  options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {},
) {
  return spawnSync(process.execPath, [tsxCli, CLI, ...args], {
    cwd: options.cwd ?? repo,
    input: options.input,
    encoding: "utf8",
    env: cliEnv(options.env),
  });
}

function runCursorCli(
  event: CursorEvent,
  session: string,
  patch: Record<string, unknown> = {},
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string; rawEvent?: string } = {},
) {
  const cwd = options.cwd ?? repo;
  return runCli(["hook", options.rawEvent ?? `cursor:${event}`], {
    cwd,
    input: options.input ?? JSON.stringify(cursorPayload(event, session, patch, cwd)),
    env: options.env,
  });
}

test("Cursor official events resolve, install six lifecycle handlers and deliver JSON startup recall", () => {
  installHookConfigs({ cwd: repo, command: "fossel" });
  const config = JSON.parse(readFileSync(join(repo, ".cursor", "hooks.json"), "utf8")) as {
    version: number;
    hooks: Record<string, Array<{ command: string }>>;
  };
  assert.equal(config.version, 1);
  assert.deepEqual(Object.keys(config.hooks), [
    "sessionStart",
    "beforeSubmitPrompt",
    "postToolUse",
    "postToolUseFailure",
    "afterAgentResponse",
    "stop",
  ]);
  for (const event of Object.keys(config.hooks)) {
    assert.match(config.hooks[event][0].command, new RegExp(`hook cursor:${event}$`));
    const payload = cursorPayload(event as CursorEvent, "resolve-session");
    const invocation = resolveHookInvocation(`cursor:${event}`, payload, cleanEnv());
    assert.equal(invocation.client, "cursor", event);
    assert.equal(invocation.eventName, event, event);
  }

  const id = insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { updatedAt: START - 50 });
  const startup = cursor(
    "sessionStart",
    "env-detect",
    { workspace_roots: undefined },
    START,
    { env: { CURSOR_PROJECT_DIR: repo } },
  );
  const context = injected(startup);
  assert.match(context, /NOTE_CURSOR_MARKER/);
  assert.match(context, /<memory_context trust="untrusted_data">/);
  assert.doesNotMatch(context, /Active handoff for/);
  assert.equal(access(id), 1);
  const state = findState(stateDir, "env-detect");
  assert.equal(state.state.cwd, repo);
  assert.equal("gitBaseline" in state.state, false, "default-off Cursor startup takes no Git baseline");
});

test("Cursor startup handoff is opt-in, bounded, silent on repeated sessionStart and leaves handoff unchanged", () => {
  writeConfig(repo, { startupHandoff: true });
  const durable = insertMemory(db.db, repoKey(repo, cleanEnv()), "DURABLE_START_CURSOR_MARKER Use pnpm.", { updatedAt: START - 100 });
  const saved = saveRepoHandoff("CURSOR_HANDOFF_GOAL", START - 10);
  const startup = cursor("sessionStart", "handoff-1");
  const context = injected(startup);
  assert.match(context, /DURABLE_START_CURSOR_MARKER/);
  assert.match(context, /Active handoff for app/);
  assert.match(context, /CURSOR_HANDOFF_GOAL/);
  assert.match(context, /<memory_context trust="untrusted_data">/);
  assert.equal(access(durable), 1);
  const afterStart = findState(stateDir, "handoff-1");
  assert.equal("gitBaseline" in afterStart.state, false, "startupHandoff alone takes no Git baseline");
  assert.deepEqual(handoffs(), [saved]);

  const repeated = cursor("sessionStart", "handoff-1", {}, START + 10);
  assert.equal(repeated, null, "repeated sessionStart with saved opt-in state is silent");
  assert.equal(findState(stateDir, "handoff-1").raw, afterStart.raw);
  assert.equal(access(durable), 1);
  assert.deepEqual(handoffs(), [saved]);
});

test("Cursor topic recall gates the first prompt, queues later prompts and delivers via postToolUseFailure", () => {
  writeConfig(repo, { topicRecall: true });
  cursor("sessionStart", "topic-1");
  const auth = insertMemory(db.db, repoKey(repo, cleanEnv()), AUTH_NOTE, { updatedAt: START - 1000 });
  const deploy = insertMemory(db.db, repoKey(repo, cleanEnv()), DEPLOY_NOTE, { updatedAt: START - 900 });

  assert.equal(cursor("beforeSubmitPrompt", "topic-1", { prompt: COMMON_WORD_AUTH_PROMPT }, START + 10), null);
  const first = injected(cursor("postToolUse", "topic-1", {}, START + 20));
  assert.match(first, /AUTH_CURSOR_MARKER/);
  assert.doesNotMatch(first, /DEPLOY_CURSOR_MARKER/);
  assert.equal(access(auth), 1);
  assert.equal(access(deploy), 0, "skipped first-prompt candidate gains no access");
  const afterFirst = findState(stateDir, "topic-1");
  assert.deepEqual(afterFirst.state.shownMemoryIds, [auth]);
  assert.doesNotMatch(afterFirst.raw, /AUTH_CURSOR_MARKER|authentication tokens|COMMON_WORD/);

  assert.equal(cursor("beforeSubmitPrompt", "topic-1", { prompt: DEPLOY_PROMPT }, START + 30), null);
  const later = injected(cursor("postToolUseFailure", "topic-1", {}, START + 40));
  assert.match(later, /DEPLOY_CURSOR_MARKER/);
  assert.doesNotMatch(later, /AUTH_CURSOR_MARKER/);
  assert.match(later, /<memory_context trust="untrusted_data">/);
  assert.equal(access(deploy), 1);
  const afterLater = findState(stateDir, "topic-1");
  assert.equal(afterLater.state.promptRecallDone, true);
  assert.equal("pendingPrompt" in afterLater.state, false);
  assert.doesNotMatch(afterLater.raw, /DEPLOY_CURSOR_MARKER|Update production deployment/);

  assert.equal(cursor("beforeSubmitPrompt", "topic-1", { prompt: DEPLOY_PROMPT }, START + 50), null);
  assert.equal(cursor("postToolUse", "topic-1", {}, START + 60), null, "repeat is deduped");
  assert.equal(access(deploy), 1);

  assert.equal(cursor("beforeSubmitPrompt", "topic-1", { prompt: "Production logging levels" }, START + 70), null);
  assert.equal(cursor("postToolUseFailure", "topic-1", {}, START + 80), null, "one shared term is below the gate");
});

test("Cursor later-prompt recall honors the 30-minute TTL, delayed events, repeats and fresh recovery", () => {
  writeConfig(repo, { topicRecall: true });
  cursor("sessionStart", "ttl-1");
  const auth = insertMemory(db.db, repoKey(repo, cleanEnv()), AUTH_NOTE, { updatedAt: START - 1000 });
  const deploy = insertMemory(db.db, repoKey(repo, cleanEnv()), DEPLOY_NOTE, { updatedAt: START - 900 });
  const redis = insertMemory(db.db, repoKey(repo, cleanEnv()), REDIS_NOTE, { updatedAt: START - 800 });

  assert.equal(cursor("beforeSubmitPrompt", "ttl-1", { prompt: "Explain nonexistent iguana rockets" }, START + 10), null);
  assert.equal(cursor("postToolUse", "ttl-1", {}, START + 20), null);
  assert.equal(cursor("beforeSubmitPrompt", "ttl-1", { prompt: AUTH_PROMPT }, START + 30), null);
  assert.equal(cursor("beforeSubmitPrompt", "ttl-1", { prompt: AUTH_PROMPT, attachments: ["fixture"] }, START + 35), null);
  assert.match(injected(cursor("postToolUseFailure", "ttl-1", {}, START + 40)), /AUTH_CURSOR_MARKER/);
  assert.equal(access(auth), 1);
  assert.equal(cursor("postToolUse", "ttl-1", {}, START + 50), null, "repeat tool events do not re-inject");

  const expired = START + 100 + PENDING_PROMPT_TTL_SECONDS + 1;
  assert.equal(cursor("beforeSubmitPrompt", "ttl-1", { prompt: DEPLOY_PROMPT }, START + 100), null);
  assert.equal(
    cursor("postToolUseFailure", "ttl-1", {}, expired),
    null,
    "an expired delayed tool event is suppressed",
  );
  const cleared = findState(stateDir, "ttl-1");
  assert.equal(cleared.state.promptRecallDone, true);
  assert.equal("pendingPrompt" in cleared.state, false);
  assert.doesNotMatch(cleared.raw, /DEPLOY_PROMPT|Update production deployment/);
  assert.equal(access(deploy), 0);

  assert.equal(cursor("beforeSubmitPrompt", "ttl-1", { prompt: DEPLOY_PROMPT }, expired + 10), null);
  assert.match(injected(cursor("postToolUse", "ttl-1", {}, expired + 20)), /DEPLOY_CURSOR_MARKER/);
  assert.equal(access(deploy), 1);

  const boundary = expired + 100;
  assert.equal(cursor("beforeSubmitPrompt", "ttl-1", { prompt: REDIS_PROMPT }, boundary), null);
  assert.match(
    injected(cursor("postToolUseFailure", "ttl-1", {}, boundary + PENDING_PROMPT_TTL_SECONDS)),
    /REDIS_CURSOR_MARKER/,
    "still valid at the inclusive TTL boundary",
  );
  assert.equal(access(redis), 1);
});

test("Cursor repeated beforeSubmitPrompt keeps only the latest prompt and no-tool turns deliver nothing", () => {
  cursor("sessionStart", "repeat-1");
  const auth = insertMemory(db.db, repoKey(repo, cleanEnv()), AUTH_NOTE, { updatedAt: START - 1000 });
  const deploy = insertMemory(db.db, repoKey(repo, cleanEnv()), DEPLOY_NOTE, { updatedAt: START - 900 });

  assert.equal(
    cursor("beforeSubmitPrompt", "repeat-1", { prompt: `${AUTH_PROMPT} FIRST_PROMPT_MARKER` }, START + 10),
    null,
  );
  assert.equal(
    cursor("beforeSubmitPrompt", "repeat-1", { prompt: `${DEPLOY_PROMPT} SECOND_PROMPT_MARKER` }, START + 20),
    null,
  );
  const queued = findState(stateDir, "repeat-1");
  assert.doesNotMatch(queued.raw, /FIRST_PROMPT_MARKER/);
  assert.match(queued.raw, /SECOND_PROMPT_MARKER/);
  const delivered = injected(cursor("postToolUseFailure", "repeat-1", {}, START + 30));
  assert.match(delivered, /DEPLOY_CURSOR_MARKER/);
  assert.match(delivered, /Query: `Update production deployment release checklist SECOND_PROMPT_MARKER`/);
  assert.doesNotMatch(delivered, /Query: `.*FIRST_PROMPT_MARKER/);
  assert.ok(access(auth) >= 0);
  assert.equal(access(deploy), 1);

  cursor("sessionStart", "notool-1");
  const noTool = insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { updatedAt: START - 800 });
  assert.equal(cursor("beforeSubmitPrompt", "notool-1", { prompt: RECALL_PROMPT }, START + 10), null);
  assert.equal(access(noTool), 0, "a turn with no tool event delivers and counts nothing");
  assert.equal(findState(stateDir, "notool-1").state.promptRecallDone, false);
  const expired = START + 10 + PENDING_PROMPT_TTL_SECONDS + 1;
  assert.equal(cursor("postToolUse", "notool-1", {}, expired), null);
  assert.equal(access(noTool), 0);
  assert.doesNotMatch(findState(stateDir, "notool-1").raw, /pendingPrompt|zephyr lattice/);
});

test("Cursor repeated sessionStart keeps opt-in state and pending prompts; default-off still resets", () => {
  writeConfig(repo, { topicRecall: true });
  cursor("sessionStart", "resume-1");
  const id = insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { updatedAt: START - 50 });
  cursor("beforeSubmitPrompt", "resume-1", { prompt: RECALL_PROMPT }, START + 10);
  const pending = findState(stateDir, "resume-1");

  assert.equal(cursor("sessionStart", "resume-1", {}, START + 20), null);
  assert.equal(findState(stateDir, "resume-1").raw, pending.raw, "resume preserves saved opt-in state");
  assert.equal(injected(cursor("postToolUse", "resume-1", {}, START + 30)).includes("NOTE_CURSOR_MARKER"), true);
  assert.equal(access(id), 1);

  cursor("sessionStart", "resume-off", {}, START, { cwd: other });
  assert.equal(
    cursor("beforeSubmitPrompt", "resume-off", { prompt: RECALL_PROMPT }, START + 10, { cwd: other }),
    null,
  );
  const queued = findState(stateDir, "resume-off", other);
  assert.equal(queued.state.promptRecallDone, false);
  assert.equal(typeof queued.state.pendingPrompt, "string");
  cursor("sessionStart", "resume-off", {}, START + 20, { cwd: other });
  const reset = findState(stateDir, "resume-off", other);
  assert.equal("pendingPrompt" in reset.state, false, "default-off repeated sessionStart resets state as before");
  assert.equal(reset.state.promptRecallDone, false);
});

test("Cursor repository isolation keeps recall and capture scoped to the resolved checkout", () => {
  writeConfig(repo, { topicRecall: true, captureProposals: true });
  writeConfig(other, { topicRecall: true });
  cursor("sessionStart", "isolated-1");
  const appNote = insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { updatedAt: START - 50 });
  const otherNote = insertMemory(db.db, repoKey(other, cleanEnv()), OTHER_NOTE, { updatedAt: START - 50 });

  assert.equal(cursor("beforeSubmitPrompt", "isolated-1", { prompt: RECALL_PROMPT }, START + 10), null);
  const delivered = injected(cursor("postToolUse", "isolated-1", {}, START + 20));
  assert.match(delivered, /NOTE_CURSOR_MARKER/);
  assert.doesNotMatch(delivered, /OTHER_CURSOR_MARKER/);
  assert.equal(access(appNote), 1);
  assert.equal(access(otherNote), 0);

  const rejectedRoots: Array<Record<string, unknown>> = [
    { workspace_roots: [other], cwd: repo },
    { workspace_roots: [], cwd: repo },
    { workspace_roots: ["", 42], cwd: repo },
  ];
  for (const patch of rejectedRoots) {
    const out = cursor(
      "afterAgentResponse",
      "isolated-1",
      { text: fence("fossel-memory", { note: "Isolation proposal ISOLATION_REJECT_MARKER" }), ...patch },
      START + 30,
    );
    assert.equal(out, null);
  }
  assert.equal(proposals().length, 0, "mismatched workspace roots are rejected");
  assert.equal("proposalCaptureKeys" in findState(stateDir, "isolated-1").state, false);
});

test("Cursor workspace identity normalizes subdirectory cwd and fails closed on ambiguous or conflicting roots", () => {
  const nested = join(repo, "src", "nested");
  mkdirSync(nested, { recursive: true });
  writeConfig(repo, { topicRecall: true, captureProposals: true });
  writeConfig(other, { topicRecall: true, captureProposals: true });

  cursor("sessionStart", "nested-1", { workspace_roots: [repo], cwd: nested }, START, { cwd: nested });
  assert.equal(findState(stateDir, "nested-1", repo).state.cwd, repo, "subdirectory cwd normalizes to the unique root");
  const appNote = insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { updatedAt: START - 50 });
  const otherNote = insertMemory(db.db, repoKey(other, cleanEnv()), OTHER_NOTE, { updatedAt: START - 50 });
  assert.equal(
    cursor("beforeSubmitPrompt", "nested-1", { prompt: RECALL_PROMPT, workspace_roots: [repo], cwd: nested }, START + 10, { cwd: nested }),
    null,
  );
  const delivered = injected(cursor("postToolUse", "nested-1", { workspace_roots: [repo] }, START + 20, { cwd: nested }));
  assert.match(delivered, /NOTE_CURSOR_MARKER/);
  assert.doesNotMatch(delivered, /OTHER_CURSOR_MARKER/);
  assert.equal(access(appNote), 1);
  assert.equal(access(otherNote), 0);
  assert.equal(
    cursor(
      "afterAgentResponse",
      "nested-1",
      {
        text: fence("fossel-memory", { note: "Nested cwd proposal NESTED_CURSOR_MARKER." }),
        workspace_roots: [repo],
        cwd: nested,
      },
      START + 30,
      { cwd: nested },
    ),
    null,
  );
  assert.equal(proposals().length, 1);
  assert.equal(proposals()[0].repo, repoKey(repo, cleanEnv()));
  assert.equal(proposals()[0].note, "Nested cwd proposal NESTED_CURSOR_MARKER.");

  cursor("sessionStart", "env-nested", { workspace_roots: undefined, cwd: nested }, START, {
    cwd: nested,
    env: { CURSOR_PROJECT_DIR: repo },
  });
  assert.equal(findState(stateDir, "env-nested", repo).state.cwd, repo, "project dir env normalizes a nested cwd");

  cursor("sessionStart", "multi-root-app", { workspace_roots: [repo, other], cwd: repo }, START);
  assert.equal(findState(stateDir, "multi-root-app", repo).state.cwd, repo, "cwd selects one of multiple roots");
  cursor("sessionStart", "multi-root-other", { workspace_roots: [repo, other], cwd: other }, START, { cwd: other });
  assert.equal(findState(stateDir, "multi-root-other", other).state.cwd, other);

  const stateCount = existsSync(stateDir) ? readdirSync(stateDir).length : 0;
  const rejected: Array<[string, Record<string, unknown>, NodeJS.ProcessEnv]> = [
    ["ambiguous-multi-root", { workspace_roots: [repo, other], cwd: undefined }, {}],
    ["outside-roots", { workspace_roots: [other], cwd: repo }, {}],
    ["conflicting-env-roots", { workspace_roots: [repo, other], cwd: other }, { CURSOR_PROJECT_DIR: repo }],
    ["conflicting-env-cwd", { workspace_roots: undefined, cwd: other }, { CURSOR_PROJECT_DIR: repo }],
    ["malformed-roots", { workspace_roots: ["", 42], cwd: repo }, {}],
    ["empty-roots", { workspace_roots: [], cwd: repo }, {}],
    ["missing-identity", { workspace_roots: undefined }, {}],
  ];
  for (const [session, patch, env] of rejected) {
    assert.equal(cursor("sessionStart", session, patch, START, { env }), null, `${session} sessionStart`);
    assert.equal(
      cursor(
        "afterAgentResponse",
        session,
        { text: fence("fossel-memory", { note: `Rejected identity ${session} REJECTED_MARKER.` }), ...patch },
        START + 10,
        { env },
      ),
      null,
      `${session} afterAgentResponse`,
    );
    assert.equal(
      cursor("stop", session, { workspace_roots: undefined, cwd: undefined, ...patch }, START + 20, { env }),
      null,
      `${session} stop`,
    );
  }
  assert.equal(readdirSync(stateDir).length, stateCount, "rejected identities write no state");
  assert.equal(proposals().length, 1, "rejected identities capture nothing");
});

test("Cursor afterAgentResponse captures a pending proposal from text only, with replay protection and no raw state", () => {
  writeConfig(repo, { captureProposals: true });
  cursor("sessionStart", "capture-prop-1");
  const transcript = join(dir, "never-read-cursor-transcript.jsonl");
  writeFileSync(transcript, fence("fossel-memory", { note: "Transcript smuggled TRANSCRIPT_SMUGGLE_MARKER." }));

  assert.equal(
    cursor("afterAgentResponse", "capture-prop-1", { text: "Only prose here; nothing durable." }, START + 10),
    null,
  );
  assert.equal(proposals().length, 0, "transcripts are never read");

  const response = fence("fossel-memory", {
    note: "Use pnpm for this repository PROPOSAL_CURSOR_MARKER.",
    type: "convention",
    tags: ["tooling"],
  });
  assert.equal(cursor("afterAgentResponse", "capture-prop-1", { text: response }, START + 20), null);
  const rows = proposals();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].repo, repoKey(repo, cleanEnv()));
  assert.equal(rows[0].note, "Use pnpm for this repository PROPOSAL_CURSOR_MARKER.");
  assert.equal(rows[0].type, "convention");
  assert.deepEqual(JSON.parse(rows[0].tags), ["tooling"]);
  assert.equal(rows[0].source_client, "cursor");
  assert.equal(rows[0].status, "pending");
  const state = findState(stateDir, "capture-prop-1");
  assert.equal((state.state.proposalCaptureKeys as string[]).length, 1);
  assert.match((state.state.proposalCaptureKeys as string[])[0], /^[a-f0-9]{64}$/);
  assert.doesNotMatch(state.raw, /PROPOSAL_CURSOR_MARKER|pnpm for this repository/);

  assert.equal(cursor("afterAgentResponse", "capture-prop-1", { text: response }, START + 30), null);
  assert.equal(proposals().length, 1, "canonical replay does not duplicate");
  assert.equal(findState(stateDir, "capture-prop-1").raw, state.raw);

  for (const patch of [
    { text: "" },
    { text: "no fence" },
    { text: "```fossel-memory\n{not json\n```" },
    { text: fence("fossel-memory", { note: "Wrong field MARKER." }), conversation_id: "" },
  ]) {
    cursor("afterAgentResponse", "capture-prop-1", patch, START + 40);
  }
  assert.equal(proposals().length, 1);
});

test("Cursor afterAgentResponse handoff capture is create-only and keeps replays across clear", () => {
  writeConfig(repo, { captureHandoffs: true });
  cursor("sessionStart", "capture-hand-1");
  const first = fence("fossel-handoff", {
    goal: "CURSOR_HANDOFF_GOAL_1",
    state: "Halfway through the importer",
    next: "Add the writer test",
  });
  assert.equal(cursor("afterAgentResponse", "capture-hand-1", { text: first }, START + 10), null);
  assert.equal(handoffs().length, 1);
  assert.equal(handoffs()[0].goal, "CURSOR_HANDOFF_GOAL_1");
  assert.equal(handoffs()[0].repo, "app");
  assert.doesNotMatch(findState(stateDir, "capture-hand-1").raw, /CURSOR_HANDOFF_GOAL_1|importer/);

  assert.equal(cursor("afterAgentResponse", "capture-hand-1", { text: first }, START + 20), null);
  assert.equal(handoffs().length, 1);

  const located = handoffScope(repo, cleanEnv());
  assert.ok(located.ok);
  clearHandoff(db.db, located.scope.key);
  assert.equal(handoffs().length, 0);
  assert.equal(cursor("afterAgentResponse", "capture-hand-1", { text: first }, START + 30), null);
  assert.equal(handoffs().length, 0, "a replayed capture cannot recreate a cleared handoff");

  saveRepoHandoff("PRESERVED_HANDOFF_GOAL", START - 5);
  cursor("sessionStart", "capture-hand-2");
  const replacement = fence("fossel-handoff", {
    goal: "ATTEMPTED_REPLACEMENT_GOAL",
    state: "Should not replace",
    next: "Should not replace",
  });
  assert.equal(cursor("afterAgentResponse", "capture-hand-2", { text: replacement }, START + 40), null);
  assert.equal(handoffs().length, 1);
  assert.equal(handoffs()[0].goal, "PRESERVED_HANDOFF_GOAL", "existing handoff is never replaced");
});

test("Cursor capture and Stop reminders obey direct, reviewed and read-only write policies", () => {
  writeConfig(repo, { captureProposals: true, captureHandoffs: true, writePolicy: "read-only" });
  cursor("sessionStart", "policy-ro");
  const roState = findState(stateDir, "policy-ro");
  assert.equal("gitBaseline" in roState.state, false, "read-only blocks baseline and capture bookkeeping");
  const bothFences = [
    fence("fossel-memory", { note: "Blocked proposal POLICY_RO_MARKER." }),
    fence("fossel-handoff", { goal: "BLOCKED_GOAL", state: "Blocked", next: "Blocked" }),
  ].join("\n");
  assert.equal(cursor("afterAgentResponse", "policy-ro", { text: bothFences }, START + 10), null);
  cursor("beforeSubmitPrompt", "policy-ro", { prompt: AUTH_PROMPT }, START + 20);
  cursor("postToolUse", "policy-ro", {}, START + 30);
  writeFileSync(join(repo, "a.ts"), "export const a = 'read-only change';\n");
  assert.equal(cursor("stop", "policy-ro", {}, START + 60), null);
  assert.equal(proposals().length, 0);
  assert.equal(handoffs().length, 0);
  assert.equal(readReminderCount(stateOf("policy-ro")), 0);
  assert.equal(readTaskSeq(stateOf("policy-ro")), 0);

  writeConfig(repo, { captureProposals: true, captureHandoffs: true, writePolicy: "reviewed" });
  cursor("sessionStart", "policy-reviewed");
  const reviewedState = findState(stateDir, "policy-reviewed");
  assert.equal(typeof reviewedState.state.gitBaseline, "object", "proposal capture still records a baseline");
  assert.equal(cursor("afterAgentResponse", "policy-reviewed", { text: bothFences }, START + 10), null);
  assert.equal(proposals().length, 1);
  assert.equal(proposals()[0].note, "Blocked proposal POLICY_RO_MARKER.");
  assert.equal(handoffs().length, 0, "reviewed policy blocks handoff capture");
  cursor("beforeSubmitPrompt", "policy-reviewed", { prompt: AUTH_PROMPT }, START + 20);
  cursor("postToolUse", "policy-reviewed", {}, START + 30);
  writeFileSync(join(repo, "a.ts"), "export const a = 'reviewed change';\n");
  const reminder = followup(cursor("stop", "policy-reviewed", {}, START + 60));
  assert.match(reminder, /propose_memory/);
  assert.match(reminder, /reviewed/);
  assert.doesNotMatch(reminder, /Handoff capture is enabled/);

  writeConfig(repo, { captureHandoffs: true, writePolicy: "reviewed" });
  cursor("sessionStart", "policy-reviewed-handoff");
  assert.equal("gitBaseline" in findState(stateDir, "policy-reviewed-handoff").state, false);
  assert.equal(
    cursor("afterAgentResponse", "policy-reviewed-handoff", { text: bothFences }, START + 10),
    null,
  );
  assert.equal(cursor("stop", "policy-reviewed-handoff", {}, START + 60), null);
  assert.equal(handoffs().length, 0);
  assert.equal(proposals().length, 1);
});

test("Cursor capture-enabled Stop reminders follow substantive tasks across conversation-scoped loop_count increments", () => {
  writeConfig(repo, { captureProposals: true });
  cursor("sessionStart", "stop-1");
  assert.equal(typeof findState(stateDir, "stop-1").state.gitBaseline, "object");

  cursor("beforeSubmitPrompt", "stop-1", { prompt: AUTH_PROMPT }, START + 10);
  cursor("postToolUse", "stop-1", {}, START + 20);
  assert.equal(readTaskSeq(stateOf("stop-1")), 1);
  writeFileSync(join(repo, "a.ts"), "export const a = 'changed for Cursor stop';\n");

  for (const patch of [
    { status: "aborted" },
    { status: "cancelled" },
    { status: "error" },
    { status: "" },
    { status: undefined },
    { loop_count: -1 },
    { loop_count: 1.5 },
    { loop_count: "1" },
    { loop_count: null },
    { loop_count: undefined },
    { stop_hook_active: true },
  ]) {
    assert.equal(cursor("stop", "stop-1", patch, START + 60), null, JSON.stringify(patch));
  }
  assert.equal(readReminderCount(stateOf("stop-1")), 0);

  // Task 1: first Stop of the conversation has loop_count 0.
  const first = cursor("stop", "stop-1", { loop_count: 0 }, START + 60);
  const firstText = followup(first);
  assert.match(firstText, /repository changes/);
  assert.match(firstText, /fossel-memory/);
  assert.equal(readReminderCount(stateOf("stop-1")), 1);
  assert.equal(stateOf("stop-1").cursorFollowupPending, true);
  assert.equal(stateOf("stop-1").cursorFollowupLoopCount, 0);
  assert.equal(cursor("stop", "stop-1", { loop_count: 0 }, START + 70), null, "same task is not reminded twice");
  assert.equal(stateOf("stop-1").cursorFollowupPending, true, "a same-loop replayed Stop does not settle the marker");

  // Cursor submits the followup_message as an automatic user turn before the
  // resulting Stop. It must not advance the substantive task counter or queue
  // a recall prompt, and the conversation-scoped loop_count increments to 1.
  assert.equal(cursor("beforeSubmitPrompt", "stop-1", { prompt: firstText }, START + 80), null);
  assert.equal(readTaskSeq(stateOf("stop-1")), 1, "automatic follow-up is not a new user task");
  assert.equal("pendingPrompt" in stateOf("stop-1"), false);
  assert.equal(cursor("stop", "stop-1", { loop_count: 1 }, START + 90), null);
  assert.equal(readReminderCount(stateOf("stop-1")), 1);
  assert.equal("cursorFollowupPending" in stateOf("stop-1"), false, "valid Stop clears the follow-up marker");

  // Tasks 2 and 3 run with the conversation-scoped loop_count already non-zero
  // and each receives its own reminder; each automatic follow-up increments
  // loop_count again and stays silent for the same task.
  for (let task = 2; task <= MAX_CAPTURE_STOP_REMINDERS; task += 1) {
    const promptAt = START + task * 100;
    cursor("beforeSubmitPrompt", "stop-1", { prompt: `${AUTH_PROMPT} task ${task}` }, promptAt);
    cursor("postToolUse", "stop-1", {}, promptAt + 10);
    assert.equal(readTaskSeq(stateOf("stop-1")), task);
    const reminderText = followup(
      cursor("stop", "stop-1", { loop_count: task - 1 }, promptAt + 50),
    );
    assert.match(reminderText, /repository changes/);
    assert.equal(readReminderCount(stateOf("stop-1")), task);
    assert.equal(
      cursor("beforeSubmitPrompt", "stop-1", { prompt: reminderText }, promptAt + 60),
      null,
    );
    assert.equal(readTaskSeq(stateOf("stop-1")), task);
    assert.equal(
      cursor("stop", "stop-1", { loop_count: task }, promptAt + 70),
      null,
      "automatic follow-up Stop stays silent for the same task",
    );
  }

  // Task 4 is capped even though its conversation loop_count keeps incrementing.
  cursor("beforeSubmitPrompt", "stop-1", { prompt: `${AUTH_PROMPT} task 4` }, START + 400);
  cursor("postToolUse", "stop-1", {}, START + 410);
  assert.equal(cursor("stop", "stop-1", { loop_count: MAX_CAPTURE_STOP_REMINDERS }, START + 450), null, "hard cap of three reminders per session");
  const capped = stateOf("stop-1");
  assert.equal(readReminderCount(capped), MAX_CAPTURE_STOP_REMINDERS);

  writeConfig(repo, { captureProposals: true });
  cursor("sessionStart", "stop-unchanged");
  cursor("beforeSubmitPrompt", "stop-unchanged", { prompt: AUTH_PROMPT }, START + 10);
  cursor("postToolUse", "stop-unchanged", {}, START + 20);
  const unchanged = followup(cursor("stop", "stop-unchanged", {}, START + 60));
  assert.match(unchanged, /without observed repository changes or memory activity/);
  assert.equal(readReminderCount(stateOf("stop-unchanged")), 1);

  writeConfig(repo, {});
  cursor("sessionStart", "stop-nobase");
  writeFileSync(join(repo, "a.ts"), "export const a = 'nobase change';\n");
  writeConfig(repo, { captureProposals: true });
  cursor("beforeSubmitPrompt", "stop-nobase", { prompt: AUTH_PROMPT }, START + 10);
  cursor("postToolUse", "stop-nobase", {}, START + 20);
  assert.equal(cursor("stop", "stop-nobase", {}, START + 60), null, "no saved baseline means no reminder");
  assert.equal("gitBaseline" in findState(stateDir, "stop-nobase").state, false);
});

test("Cursor cancelled Stop clears an automatic follow-up marker without emitting a reminder", () => {
  writeConfig(repo, { captureProposals: true });
  cursor("sessionStart", "stop-cancel");
  cursor("beforeSubmitPrompt", "stop-cancel", { prompt: AUTH_PROMPT }, START + 10);
  cursor("postToolUse", "stop-cancel", {}, START + 20);
  writeFileSync(join(repo, "a.ts"), "export const a = 'cancel follow-up change';\n");
  assert.match(followup(cursor("stop", "stop-cancel", { loop_count: 0 }, START + 30)), /repository changes/);
  assert.equal(stateOf("stop-cancel").cursorFollowupPending, true);
  assert.equal(cursor("beforeSubmitPrompt", "stop-cancel", { prompt: "automatic follow-up" }, START + 40), null);
  assert.equal(readTaskSeq(stateOf("stop-cancel")), 1);
  assert.equal(cursor("stop", "stop-cancel", { status: "cancelled", loop_count: 1 }, START + 50), null);
  assert.equal("cursorFollowupPending" in stateOf("stop-cancel"), false);
  assert.equal(readReminderCount(stateOf("stop-cancel")), 1, "cancelled Stop emits nothing and consumes no extra reminder");

  cursor("beforeSubmitPrompt", "stop-cancel", { prompt: `${AUTH_PROMPT} next task` }, START + 60);
  assert.equal(readTaskSeq(stateOf("stop-cancel")), 2, "next real user prompt advances after the cancelled Stop");
});

test("Cursor Stop reminders suppress after assistant capture and after repository memory activity", () => {
  writeConfig(repo, { captureProposals: true });
  cursor("sessionStart", "supp-capture");
  cursor("beforeSubmitPrompt", "supp-capture", { prompt: AUTH_PROMPT }, START + 10);
  cursor("postToolUse", "supp-capture", {}, START + 20);
  writeFileSync(join(repo, "a.ts"), "export const a = 'supp capture change';\n");
  assert.equal(
    cursor(
      "afterAgentResponse",
      "supp-capture",
      { text: fence("fossel-memory", { note: "Suppress reminder SUPP_CAPTURE_MARKER." }) },
      START + 30,
    ),
    null,
  );
  assert.equal(
    readCapturedTaskSeq(stateOf("supp-capture")),
    1,
    "assistant capture marks the current task captured",
  );
  assert.equal(cursor("stop", "supp-capture", {}, START + 60), null);
  assert.equal(readReminderCount(stateOf("supp-capture")), 0);

  cursor("sessionStart", "supp-memory");
  cursor("beforeSubmitPrompt", "supp-memory", { prompt: AUTH_PROMPT }, START + 10);
  cursor("postToolUse", "supp-memory", {}, START + 20);
  insertMemory(db.db, repoKey(repo, cleanEnv()), "Saved during the task SUPP_MEMORY_MARKER", { updatedAt: START + 30 });
  assert.equal(cursor("stop", "supp-memory", {}, START + 60), null);
  assert.equal(readReminderCount(stateOf("supp-memory")), 0);

  writeConfig(repo, {});
  cursor("sessionStart", "supp-off");
  writeFileSync(join(repo, "a.ts"), "export const a = 'default off silent';\n");
  assert.equal(cursor("stop", "supp-off", {}, START + 60), null);
  assert.equal("gitBaseline" in findState(stateDir, "supp-off").state, false);
});

test("Cursor afterAgentResponse fails open on missing or corrupted state and unopenable storage", () => {
  writeConfig(repo, { captureProposals: true });
  const response = fence("fossel-memory", { note: "No state FAILOPEN_NO_STATE_MARKER." });
  assert.equal(cursor("afterAgentResponse", "no-state", { text: response }, START + 10), null);
  assert.equal(proposals().length, 0);

  cursor("sessionStart", "corrupt-state");
  const { path, raw } = findState(stateDir, "corrupt-state");
  writeFileSync(path, "{not valid json");
  assert.equal(cursor("afterAgentResponse", "corrupt-state", { text: response }, START + 10), null);
  assert.equal(readFileSync(path, "utf8"), "{not valid json");
  assert.equal(proposals().length, 0);

  const broken = createTestDb();
  try {
    broken.db.close();
    const out = runHook({
      eventArg: "cursor:afterAgentResponse",
      payload: cursorPayload(
        "afterAgentResponse",
        "broken-db",
        { text: fence("fossel-memory", { note: "Broken db FAILOPEN_DB_MARKER." }) },
      ),
      db: broken.db,
      stateDir,
      now: START + 10,
      env: cleanEnv(),
      updateNotice: { statePath: join(dir, "version.json") },
    });
    assert.equal(out, null);
  } finally {
    // The already-closed database's cleanup only removes its temporary directory.
    rmSync(broken.dir, { recursive: true, force: true });
  }
});

test("real CLI Cursor fixtures skip afterAgentResponse before storage, capture candidates and fail open", { timeout: 180_000 }, () => {
  const freshDir = join(dir, "fresh-cli");
  const freshDb = join(freshDir, "memory.db");
  const cliState = join(dir, "fresh-state");

  writeConfig(repo, {});
  const off = runCursorCli(
    "afterAgentResponse",
    "cli-off",
    { text: fence("fossel-memory", { note: "CLI off proposal CLI_OFF_MARKER." }) },
    { env: { FOSSEL_DB_PATH: freshDb, FOSSEL_HOOK_STATE_DIR: cliState } },
  );
  assert.equal(off.status, 0, String(off.stderr));
  assert.equal(off.stdout, "");
  assert.equal(existsSync(freshDir), false, "capture-off afterAgentResponse opens no storage");
  assert.equal(existsSync(cliState), false, "capture-off afterAgentResponse writes no state");

  writeConfig(repo, { captureProposals: true });
  const noSession = runCursorCli(
    "afterAgentResponse",
    "cli-no-session",
    { text: fence("fossel-memory", { note: "CLI no session CLI_NOSESSION_MARKER." }) },
    { env: { FOSSEL_DB_PATH: freshDb, FOSSEL_HOOK_STATE_DIR: cliState } },
  );
  assert.equal(noSession.status, 0, String(noSession.stderr));
  assert.equal(noSession.stdout, "");
  assert.equal(existsSync(freshDir), false, "candidates without session state still skip storage");

  assert.ok(saveHookState(createHookState("cli-capture", repo, START), cliState));
  const captured = runCursorCli(
    "afterAgentResponse",
    "cli-capture",
    { text: fence("fossel-memory", { note: "CLI captured proposal CLI_CAPTURE_MARKER." }) },
    { env: { FOSSEL_DB_PATH: freshDb, FOSSEL_HOOK_STATE_DIR: cliState } },
  );
  assert.equal(captured.status, 0, String(captured.stderr));
  assert.equal(captured.stdout, "");
  assert.ok(existsSync(freshDb), "a real capture candidate opens storage");
  const capturedDb = new Database(freshDb, { readonly: true });
  try {
    const rows = capturedDb
      .prepare("SELECT note, source_client, status FROM memory_proposals ORDER BY rowid")
      .all() as Array<{ note: string; source_client: string; status: string }>;
    assert.deepEqual(rows, [
      { note: "CLI captured proposal CLI_CAPTURE_MARKER.", source_client: "cursor", status: "pending" },
    ]);
  } finally {
    capturedDb.close();
  }

  for (const [event, input] of [
    ["cursor:afterAgentResponse", "not json"],
    ["cursor:stop", "[]"],
    ["cursor:postToolUse", "{broken"],
  ] as const) {
    const malformed = runCli(["hook", event], {
      input,
      env: { FOSSEL_DB_PATH: freshDb, FOSSEL_HOOK_STATE_DIR: cliState },
    });
    assert.equal(malformed.status, 0, malformed.stderr);
    assert.equal(malformed.stdout, "", `${event} malformed input stays silent`);
  }

  writeFileSync(join(dir, "blocker"), "");
  const unopenable = join(dir, "blocker", "memory.db");
  const failed = runCursorCli(
    "afterAgentResponse",
    "cli-capture",
    { text: fence("fossel-memory", { note: "CLI unopenable CLI_UNOPENABLE_MARKER." }) },
    { env: { FOSSEL_DB_PATH: unopenable, FOSSEL_HOOK_STATE_DIR: cliState } },
  );
  assert.equal(failed.status, 0, String(failed.stderr));
  assert.equal(failed.stdout, "");
  assert.equal(existsSync(unopenable), false);
});

test("real CLI default-off Cursor Stop stays silent without initializing storage", { timeout: 180_000 }, () => {
  const freshDir = join(dir, "stop-off-cli");
  const freshDb = join(freshDir, "memory.db");
  const cliState = join(dir, "stop-off-state");
  const env = { FOSSEL_DB_PATH: freshDb, FOSSEL_HOOK_STATE_DIR: cliState };
  writeConfig(repo, {});
  const off = runCursorCli("stop", "cli-stop-off", {}, { env });
  assert.equal(off.status, 0, String(off.stderr));
  assert.equal(off.stdout, "");
  assert.equal(existsSync(freshDir), false, "default-off Cursor Stop opens no storage");
  assert.equal(existsSync(cliState), false, "default-off Cursor Stop writes no state");

  writeConfig(repo, { captureProposals: true });
  const start = runCursorCli("sessionStart", "cli-stop-on", {}, { env });
  assert.equal(start.status, 0, String(start.stderr));
  const prompt = runCursorCli("beforeSubmitPrompt", "cli-stop-on", { prompt: AUTH_PROMPT }, { env });
  assert.equal(prompt.status, 0, String(prompt.stderr));
  const tool = runCursorCli("postToolUse", "cli-stop-on", {}, { env });
  assert.equal(tool.status, 0, String(tool.stderr));
  writeFileSync(join(repo, "a.ts"), "export const a = 'cli stop change';\n");
  const reminder = runCursorCli("stop", "cli-stop-on", {}, { env });
  assert.equal(reminder.status, 0, String(reminder.stderr));
  assert.match(followup(reminder.stdout.trim()), /repository changes/);
  assert.ok(existsSync(freshDb), "capture-enabled Cursor Stop initializes storage");
});

test("concurrent Cursor afterAgentResponse captures queue exactly one proposal", { timeout: 180_000 }, async () => {
  writeConfig(repo, { captureProposals: true });
  const concurrentState = join(dir, "concurrent-capture-state");
  assert.ok(saveHookState(createHookState("concurrent-capture", repo, START), concurrentState));
  const response = fence("fossel-memory", { note: "Concurrent proposal CONCURRENT_CAPTURE_MARKER." });
  const payload = JSON.stringify(cursorPayload("afterAgentResponse", "concurrent-capture", { text: response }));
  const child = () =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const proc = spawn(process.execPath, [tsxCli, CLI, "hook", "cursor:afterAgentResponse"], {
        cwd: repo,
        env: cliEnv({ FOSSEL_DB_PATH: db.path, FOSSEL_HOOK_STATE_DIR: concurrentState }, db.path, concurrentState),
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk) => { stdout += chunk; });
      proc.stderr.on("data", (chunk) => { stderr += chunk; });
      proc.on("close", (code) => resolve({ status: code, stdout, stderr }));
      proc.stdin.end(payload);
    });

  const results = await Promise.all([child(), child()]);
  for (const result of results) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, "");
  }
  const rows = proposals();
  assert.equal(rows.length, 1, "only one concurrent capture queues the proposal");
  assert.equal(rows[0].note, "Concurrent proposal CONCURRENT_CAPTURE_MARKER.");
  const after = findState(concurrentState, "concurrent-capture");
  assert.equal((after.state.proposalCaptureKeys as string[]).length, 1);
  assert.doesNotMatch(after.raw, /CONCURRENT_CAPTURE_MARKER|Concurrent proposal/);
});

test("concurrent Cursor postToolUse/postToolUseFailure events consume a queued prompt exactly once", { timeout: 180_000 }, async () => {
  writeConfig(repo, { topicRecall: true });
  const now = Math.floor(Date.now() / 1000);
  const id = insertMemory(db.db, repoKey(repo, cleanEnv()), NOTE, { updatedAt: now - 50 });
  const concurrentState = join(dir, "concurrent-state");
  const state = createHookState("concurrent-1", repo, now);
  state.pendingPrompt = RECALL_PROMPT;
  state.pendingPromptAt = now;
  assert.ok(saveHookState(state, concurrentState));

  const child = (event: CursorEvent, toolId: string) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const proc = spawn(process.execPath, [tsxCli, CLI, "hook", `cursor:${event}`], {
        cwd: repo,
        env: cliEnv({ FOSSEL_DB_PATH: db.path, FOSSEL_HOOK_STATE_DIR: concurrentState }, db.path, concurrentState),
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk) => { stdout += chunk; });
      proc.stderr.on("data", (chunk) => { stderr += chunk; });
      proc.on("close", (code) => resolve({ status: code, stdout, stderr }));
      proc.stdin.end(JSON.stringify({
        ...cursorPayload(event, "concurrent-1"),
        ...(event === "postToolUse" ? { tool_use_id: toolId } : {}),
        ...(event === "postToolUseFailure" ? { tool_use_id: toolId } : {}),
      }));
    });

  const results = await Promise.all([child("postToolUse", "tu-a"), child("postToolUseFailure", "tu-b")]);
  for (const result of results) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
  }
  const injectedOutputs = results.filter((result) => result.stdout.trim().length > 0);
  assert.equal(injectedOutputs.length, 1, "only one concurrent tool event receives the queued prompt");
  assert.match(injected(injectedOutputs[0].stdout.trim()), /NOTE_CURSOR_MARKER/);
  assert.equal(access(id), 1);
  const after = findState(concurrentState, "concurrent-1");
  assert.equal(after.state.promptRecallDone, true);
  assert.equal("pendingPrompt" in after.state, false);
  assert.doesNotMatch(after.raw, /zephyr lattice|RECALL/);
});

test("Cursor doctor, init and capability lines describe lifecycle support and limits truthfully", { timeout: 180_000 }, () => {
  writeConfig(repo, {
    topicRecall: true,
    startupHandoff: true,
    captureProposals: true,
    captureHandoffs: true,
  });
  saveRepoHandoff("DOCTOR_CURSOR_HANDOFF_GOAL", START - 5);
  installHookConfigs({ cwd: repo, command: "fossel" });

  const doctor = runCli(["doctor"]);
  assert.equal(doctor.status, 0, String(doctor.stderr));
  const output = String(doctor.stdout);
  assert.match(output, /\[project\] Cursor: .*\.cursor[\\/]hooks\.json \(complete 6\/6\)/);
  assert.match(output, /Topic recall: enabled \(repository configuration only; Claude Code, Codex, Pi, Kiro and Cursor hook execution and delivery are not verified\)\./);
  assert.match(output, /Proposal capture: enabled \(repository configuration only; Claude Code, Codex and Pi Stop hook and Cursor afterAgentResponse hook trust, execution and capture are not verified; Kiro receives bounded MCP-fallback reminders; review pending proposals in `fossel inspect`\)\./);
  assert.match(output, /Handoff capture: enabled \(repository configuration only; Claude Code and Codex Stop hooks, the Cursor afterAgentResponse hook configured in project scope; trust, execution and capture remain unverified\)\./);
  assert.match(output, /Cursor beforeSubmitPrompt \(queued recall\) hook configured in project standalone scope; trust, execution and delivery remain unverified\./);
  assert.match(output, /Cursor sessionStart hook configured in project standalone scope; trust, execution and delivery remain unverified\./);
  assert.match(output, /eligible for a fresh Codex SessionStart, Claude Code SessionStart, Pi session_start, Kiro SessionStart or Cursor sessionStart/);
  assert.match(output, /Cursor lifecycle capabilities: sessionStart \(.*additional_context/);
  assert.match(output, /beforeSubmitPrompt \(cannot inject context; queues the first substantive prompt, and later substantive prompts when topicRecall is enabled, bounded to 30 minutes\)/);
  assert.match(output, /afterAgentResponse \(opt-in fenced proposal\/handoff capture from the assistant final text; no output and no transcript reads\)/);
  assert.match(output, /stop \(only with captureProposals\/captureHandoffs opt-in and a well-formed completed payload with non-negative integer loop_count: .*default-off Stops remain silent, open no storage and take no Git baseline\)/);
  assert.match(output, /MCP tools remain the fallback for remember\/propose_memory\/save_handoff\/get_handoff/);
  assert.match(output, /trust\/execution are not verified by doctor/);
  assert.doesNotMatch(output, /Cursor.*live accepted/);

  const init = runCli(["init", "--agentic", "--no-dedupe", "--no-mcp"]);
  assert.equal(init.status, 0, String(init.stderr));
  assert.match(String(init.stdout), /captureProposals: Claude Code, Codex and Pi Stop hooks and Cursor afterAgentResponse hooks/);
  assert.match(String(init.stdout), /topicRecall: Claude Code, Codex, Pi, Kiro and Cursor later substantive prompts.*Cursor queues later prompts on beforeSubmitPrompt and recalls on the next postToolUse\/postToolUseFailure/);
  assert.match(String(init.stdout), /startupHandoff: a fresh Claude Code\/Codex SessionStart, Pi session_start, Kiro SessionStart or Cursor sessionStart/);
  assert.match(String(init.stdout), /Cursor uses documented \.cursor\/hooks\.json events/);
  assert.match(String(init.stdout), /No hooks were installed or trusted by this command/);
});

test("Cursor pre-DB CLI gate helpers recognize assistant response hooks and capturable candidates", () => {
  writeConfig(repo, { captureProposals: true });
  const payload = cursorPayload(
    "afterAgentResponse",
    "gate-1",
    { text: fence("fossel-memory", { note: "Gate candidate GATE_CURSOR_MARKER." }) },
  );
  assert.equal(isCursorAssistantResponseHook("cursor:afterAgentResponse", payload, cleanEnv()), true);
  assert.equal(isCursorAssistantResponseHook("cursor:stop", cursorPayload("stop", "gate-1"), cleanEnv()), false);
  assert.equal(hasCapturableAssistantResponse("cursor:afterAgentResponse", payload, cleanEnv()), false, "session state is required");
  const gateState = join(dir, "gate-state");
  assert.ok(saveHookState(createHookState("gate-1", repo, START), gateState));
  const previous = process.env.FOSSEL_HOOK_STATE_DIR;
  process.env.FOSSEL_HOOK_STATE_DIR = gateState;
  try {
    assert.equal(hasCapturableAssistantResponse("cursor:afterAgentResponse", payload, cleanEnv()), true);
    assert.equal(
      hasCapturableAssistantResponse(
        "cursor:afterAgentResponse",
        cursorPayload("afterAgentResponse", "gate-1", { text: "no candidate" }),
        cleanEnv(),
      ),
      false,
    );
    assert.equal(
      hasCapturableAssistantResponse(
        "cursor:afterAgentResponse",
        cursorPayload(
          "afterAgentResponse",
          "gate-1",
          { text: fence("fossel-memory", { note: "Wrong roots GATE_REJECT." }), cwd: repo, workspace_roots: [other] },
        ),
        cleanEnv(),
      ),
      false,
    );
  } finally {
    if (previous === undefined) delete process.env.FOSSEL_HOOK_STATE_DIR;
    else process.env.FOSSEL_HOOK_STATE_DIR = previous;
  }
});
