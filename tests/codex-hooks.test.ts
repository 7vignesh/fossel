import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { recordFileRefs } from "../src/lib/file-refs.js";
import { isSupportedHookEvent, resolveHookInvocation, runHook } from "../src/lib/hook.js";
import { createTestDb, insertMemory, repoKey, type TestDb } from "./helpers.js";

const START = 1_700_000_000;
const NOTE = "Quokka workers use the zephyr lattice runbook";
const PROMPT = "Implement the quokka zephyr lattice worker SYNTHETIC-PROMPT-MARKER";
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const cliPath = join(process.cwd(), "src", "cli.ts");
let dir: string;
let repo: string;
let stateDir: string;
let db: TestDb;
let gitDate: string;

function git(...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd: repo, encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_DATE: gitDate, GIT_COMMITTER_DATE: gitDate },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-codex-"));
  repo = join(dir, "app");
  stateDir = join(dir, "state");
  mkdirSync(repo);
  gitDate = "@1600000000 +0000";
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git("add", "a.ts");
  git("commit", "-qm", "fixture");
  gitDate = "@1700000030 +0000";
  db = createTestDb();
});
afterEach(() => { db.cleanup(); rmSync(dir, { recursive: true, force: true }); });

function payload(event: string, patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: "s1", cwd: repo, hook_event_name: event, model: "synthetic-model", permission_mode: "default", transcript_path: null,
    ...(event === "SessionStart" ? { source: "startup" } : { turn_id: "turn-1" }),
    ...(event === "UserPromptSubmit" ? { prompt: PROMPT } : {}),
    ...(event === "Stop" ? { stop_hook_active: false, last_assistant_message: null } : {}), ...patch,
  };
}
const hook = (event: string, patch: Record<string, unknown> = {}, now = START) =>
  runHook({ eventArg: `codex:${event}`, payload: payload(event, patch), db: db.db, stateDir, now, env: {}, updateNotice: { statePath: join(dir, "version.json") } });
const response = (raw: string | null) => JSON.parse(raw ?? "null") as Record<string, any>;
const context = (raw: string | null, event: string) => {
  const r = response(raw);
  assert.equal(r?.hookSpecificOutput?.hookEventName, event);
  assert.equal(typeof r.hookSpecificOutput.additionalContext, "string");
  return r.hookSpecificOutput.additionalContext as string;
};
function files(root = stateDir): string[] {
  return existsSync(root) ? readdirSync(root, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(root, entry.name)) : [join(root, entry.name)]) : [];
}
const state = () => JSON.parse(readFileSync(files()[0], "utf8")) as Record<string, any>;
const rawState = () => files().map((path) => readFileSync(path, "utf8")).join("\n");
const access = () => (db.db.prepare("SELECT SUM(access_count) AS n FROM memories").get() as { n: number }).n;
function cli(event: string, input: string, env: NodeJS.ProcessEnv = {}) {
  const home = join(dir, "home");
  return spawnSync(process.execPath, [tsx, cliPath, "hook", event], {
    cwd: repo, input, encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
      FOSSEL_DB_PATH: db.path, FOSSEL_HOOK_STATE_DIR: stateDir, FOSSEL_NO_UPDATE_NOTICE: "",
      FOSSEL_WORKSPACE: join(dir, "wrong-workspace"), USER_PROMPT: "wrong env prompt", CLAUDE_PROJECT_DIR: "", ...env },
  });
}
const edit = () => writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
const continued = () => { const r = response(hook("Stop", {}, START + 60)); assert.equal(r.decision, "block"); assert.match(r.reason, /repository changes/); assert.equal(r.continue, undefined); };

test("Codex explicit prefix wins over overlapping client fields and rejects unsupported events", () => {
  const p = payload("SessionStart", { transcript_path: "not-read.jsonl", conversation_id: "cursor-id", permission_mode: "default" });
  assert.equal(resolveHookInvocation("codex:SessionStart", p).client, "codex");
  for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) assert.equal(isSupportedHookEvent(`codex:${event}`), true);
  for (const event of ["PostToolUse", "beforeSubmitPrompt", "AgentSpawn", "sessionStart", "SessionEnd"]) assert.equal(isSupportedHookEvent(`codex:${event}`), false);
  assert.equal(isSupportedHookEvent("claude:SessionStart"), true);
});

test("Codex startup uses structured bounded context, records ids and captures a baseline", () => {
  insertMemory(db.db, repoKey(repo), NOTE, { pinned: true, updatedAt: START - 10 });
  insertMemory(db.db, "other", "Wrong repository marker", { updatedAt: START - 10 });
  const text = context(hook("SessionStart"), "SessionStart");
  assert.match(text, /zephyr lattice/);
  assert.doesNotMatch(text, /Wrong repository/);
  assert.match(text, /<memory_context trust="untrusted_data">/);
  assert.ok(text.endsWith("</memory_context>"));
  assert.ok(state().gitBaseline);
  assert.equal(state().shownMemoryIds.length, 1);
  assert.equal(access(), 1);
});

test("Codex startup and Stop without matches return valid empty JSON", () => {
  assert.deepEqual(response(hook("SessionStart")), {});
  assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
  assert.equal(state().stopNudgeFired, false);
});

test("Codex first prompt ignores acknowledgements and injects only fresh relevant notes", () => {
  hook("SessionStart");
  insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  for (const prompt of ["ok", "thanks", "/help", "..."]) assert.deepEqual(response(hook("UserPromptSubmit", { prompt })), {});
  assert.equal(state().promptRecallDone, false);
  assert.match(context(hook("UserPromptSubmit"), "UserPromptSubmit"), /zephyr lattice/);
  assert.equal(access(), 1);
  assert.deepEqual(response(hook("UserPromptSubmit", { prompt: "Another genuine task" })), {});
  assert.equal(access(), 1);
  assert.doesNotMatch(rawState(), /SYNTHETIC-PROMPT-MARKER|pendingPrompt|transcript/);
});

test("Codex zero-match recall has no recent backfill and startup notes are not reinjected", () => {
  insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  hook("SessionStart");
  assert.deepEqual(response(hook("UserPromptSubmit")), {});
  assert.equal(access(), 1);
  assert.equal(state().promptRecallDone, true);
  assert.deepEqual(response(hook("UserPromptSubmit", { session_id: "s2", prompt: "Explain nonexistent iguana rockets" })), {});
  assert.equal(access(), 1);
});

test("Codex resume and compact preserve baseline, recall and one-shot state without repeated access", () => {
  insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  hook("SessionStart");
  hook("UserPromptSubmit");
  edit();
  continued();
  const before = rawState();
  for (const source of ["resume", "compact"]) {
    assert.deepEqual(response(hook("SessionStart", { source }, START + 70)), {});
    assert.equal(rawState(), before);
    assert.deepEqual(response(hook("Stop", {}, START + 80)), {});
  }
  assert.equal(access(), 1);
});

test("Codex resume or compact without state recalls context but never invents a baseline", () => {
  insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  for (const source of ["resume", "compact"]) {
    assert.match(context(hook("SessionStart", { source, session_id: source }), "SessionStart"), /zephyr lattice/);
    const stored = files().map((path) => JSON.parse(readFileSync(path, "utf8"))).find((s) => s.sessionId === source);
    assert.equal(stored.gitBaseline, undefined);
    edit();
    assert.deepEqual(response(hook("Stop", { session_id: source }, START + 60)), {});
  }
});

test("Codex clear resets deliberately and a distinct fork does not inherit mutable state", () => {
  hook("SessionStart"); hook("UserPromptSubmit"); edit(); continued();
  assert.deepEqual(response(hook("SessionStart", { source: "clear" }, START + 70)), {});
  assert.equal(state().promptRecallDone, false);
  assert.equal(state().stopNudgeFired, false);
  assert.equal(state().startedAt, START + 70);
  hook("SessionStart", { source: "fork", session_id: "fork-1" }, START + 80);
  const fork = files().map((path) => JSON.parse(readFileSync(path, "utf8"))).find((s) => s.sessionId === "fork-1");
  assert.equal(fork.startedAt, START + 80);
  assert.equal(fork.stopNudgeFired, false);
  assert.equal(fork.promptRecallDone, false);
});

test("Codex Stop preserves dirty-start silence and emits one continuation for a genuine edit", () => {
  edit(); hook("SessionStart");
  assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
  writeFileSync(join(repo, "a.ts"), "export const a = 3;\n");
  assert.deepEqual(response(hook("Stop", { stop_hook_active: true }, START + 60)), {});
  continued();
  assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
});

test("Codex Stop detects committed work and work after an empty commit, not branch checkouts", () => {
  git("checkout", "-qb", "other"); edit(); git("commit", "-qam", "other branch work"); git("checkout", "-q", "main");
  hook("SessionStart"); git("checkout", "-q", "other");
  assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
  git("checkout", "-q", "main");
  hook("SessionStart", { session_id: "commit" }); edit(); git("commit", "-qam", "session work");
  assert.equal(response(hook("Stop", { session_id: "commit" }, START + 60)).decision, "block");
  hook("SessionStart", { session_id: "empty" }); git("commit", "--allow-empty", "-qm", "empty");
  writeFileSync(join(repo, "a.ts"), "export const a = 4;\n");
  assert.equal(response(hook("Stop", { session_id: "empty" }, START + 60)).decision, "block");
});

test("Codex Stop respects memory activity, missing baseline and corrupt session state", () => {
  hook("UserPromptSubmit"); edit();
  assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
  hook("SessionStart"); writeFileSync(join(repo, "a.ts"), "export const a = 5;\n");
  insertMemory(db.db, repoKey(repo), "Saved durable convention", { updatedAt: START + 30 });
  assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
  writeFileSync(files()[0], "{broken");
  assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
  assert.match(context(hook("SessionStart", { source: "resume" }, START + 70), "SessionStart"), /Saved durable convention/);
  assert.equal(state().gitBaseline, undefined);
});

test("Codex requires successful one-shot persistence before Stop continuation", { skip: process.getuid?.() === 0 }, () => {
  hook("SessionStart"); edit();
  const path = files()[0];
  chmodSync(path, 0o444);
  try {
    assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
    assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
  } finally { chmodSync(path, 0o644); }
  continued();
});

test("Codex isolates client/session/repository state while memories stay shared", () => {
  insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  const claude = (event: string, id = "s1") => runHook({ eventArg: `claude:${event}`, payload: { cwd: repo, session_id: id, prompt: PROMPT }, db: db.db, stateDir, now: START, env: {}, updateNotice: { statePath: join(dir, "version.json") } });
  assert.match(claude("SessionStart") ?? "", /zephyr lattice/);
  assert.match(context(hook("SessionStart"), "SessionStart"), /zephyr lattice/);
  hook("SessionStart", { session_id: "s2" });
  assert.equal(files().length, 3);
  edit();
  continued();
  assert.equal(response(claude("Stop")).decision, "block", "Claude did not consume Codex's flag");
  assert.equal(response(hook("Stop", { session_id: "s2" }, START + 60)).decision, "block", "second Codex session is independent");
  const other = join(dir, "other"); mkdirSync(other);
  hook("SessionStart", { cwd: other });
  assert.equal(files().length, 4, "same session ID in another workspace is independent");
});

test("Codex long context remains bounded JSON with provenance and untrusted delimiters", () => {
  const id = insertMemory(db.db, repoKey(repo), `${NOTE} ${"synthetic ".repeat(2000)}`, { updatedAt: START - 10 });
  const text = context(hook("SessionStart"), "SessionStart");
  assert.ok(text.length <= 9000);
  assert.match(text, /Fossel context truncated/);
  assert.ok(text.endsWith("</memory_context>"));
  assert.equal(state().shownMemoryIds[0], id);

  const ref = insertMemory(db.db, repoKey(repo), "Synthetic convention references a.ts and never-tracked.ts", { pinned: true, updatedAt: START - 10 });
  db.db.prepare("UPDATE memories SET source_agent = ? WHERE rowid = ?").run("synthetic-agent", ref);
  recordFileRefs(db.db, ref, "a.ts never-tracked.ts", repo);
  edit();
  const advisory = context(hook("SessionStart", { session_id: "advisory" }), "SessionStart");
  assert.match(advisory, /synthetic-agent/);
  assert.match(advisory, /may be stale: a.ts/);
  assert.match(advisory, /unverified: never-tracked.ts/);
});

test("Codex protocol validation rejects missing identity, invalid source and conflicting lifecycle fields", () => {
  insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  for (const patch of [
    { session_id: "" }, { session_id: undefined }, { cwd: undefined }, { cwd: "relative" },
    { hook_event_name: "Stop" }, { event: "Stop" }, { hookEventName: "Stop" }, { source: "unsupported" },
  ]) assert.deepEqual(response(hook("SessionStart", patch)), {}, JSON.stringify(patch));
  assert.equal(files().length, 0);
  assert.equal(access(), 0);
  assert.deepEqual(response(hook("Stop", { stop_hook_active: "false" })), {});
  assert.deepEqual(response(hook("UserPromptSubmit", { prompt: undefined })), {});
});

test("Codex CLI ignores unusable input before database, state, version or client writes", { timeout: 120_000 }, () => {
  const fresh = join(dir, "absent", "memory.db");
  for (const input of ["not json", " \n\t", "null", "[]", "42", '"scalar"', "", "{}", JSON.stringify(payload("SessionStart", { hook_event_name: "Stop" }))]) {
    const r = cli("codex:SessionStart", input, { FOSSEL_DB_PATH: fresh });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), {}, input);
    assert.equal(r.stderr, "");
  }
  const trace = join(dir, "active-git-trace.log");
  const active = cli("codex:Stop", JSON.stringify(payload("Stop", { stop_hook_active: true })), { FOSSEL_DB_PATH: fresh, GIT_TRACE: trace });
  assert.equal(active.status, 0, active.stderr);
  assert.deepEqual(JSON.parse(active.stdout), {});
  assert.equal(existsSync(trace), false, "an active Stop runs no Git commands");
  assert.equal(existsSync(join(dir, "absent")), false);
  assert.equal(files().length, 0);
  assert.equal(existsSync(join(dir, "home", ".codex")), false);
  for (const event of ["codex:SessionEnd", "codex:beforeSubmitPrompt", "codex:sessionStart"]) {
    const bad = cli(event, "{}");
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /Unknown hook event/);
  }
});

test("Codex CLI exercises structured startup, first prompt, repetition and Stop without notices", { timeout: 120_000 }, () => {
  const version = join(db.dir, "version.json");
  writeFileSync(version, JSON.stringify({ last_seen_version: "0.0.1", updated_at: 1 }));
  insertMemory(db.db, repoKey(repo), "Startup synthetic convention", { updatedAt: START - 10 });
  const send = (event: string, patch: Record<string, unknown> = {}) => {
    const r = cli(`codex:${event}`, JSON.stringify(payload(event, patch)));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    return r.stdout;
  };
  const startup = context(send("SessionStart"), "SessionStart");
  assert.match(startup, /Startup synthetic convention/);
  assert.match(startup, /Fossel was updated/);
  insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  assert.deepEqual(response(send("UserPromptSubmit", { prompt: "thanks" })), {});
  assert.match(context(send("UserPromptSubmit"), "UserPromptSubmit"), /zephyr lattice/);
  assert.deepEqual(response(send("UserPromptSubmit")), {});
  assert.doesNotMatch(rawState(), /SYNTHETIC-PROMPT-MARKER/);
  edit();
  writeFileSync(version, JSON.stringify({ last_seen_version: "0.0.1", updated_at: 1 }));
  const stop = response(send("Stop"));
  assert.equal(stop.decision, "block");
  assert.doesNotMatch(JSON.stringify(stop), /Fossel was updated/);
  assert.deepEqual(response(send("Stop")), {});
  assert.equal(JSON.parse(readFileSync(version, "utf8")).last_seen_version, "0.0.1");
});

test("Codex CLI fails open with unavailable DB/Git and does not read transcript files", { timeout: 120_000 }, () => {
  const blocker = join(dir, "blocker"); writeFileSync(blocker, "");
  const unavailable = cli("codex:SessionStart", JSON.stringify(payload("SessionStart")), { FOSSEL_DB_PATH: join(blocker, "db") });
  assert.equal(unavailable.status, 0, unavailable.stderr);
  assert.deepEqual(response(unavailable.stdout), {});
  const noGit = join(dir, "no-git"); mkdirSync(noGit);
  const r = cli("codex:SessionStart", JSON.stringify(payload("SessionStart", { transcript_path: blocker })), { PATH: noGit, Path: noGit });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(response(r.stdout), {});
  // #327: without Git a checkout has no verifiable identity, so no session state is created
  assert.equal(files().length, 0);
  assert.deepEqual(response(hook("Stop", {}, START + 60)), {});
  assert.equal(readFileSync(blocker, "utf8"), "");
});

const rowAccess = (id: number) => (db.db.prepare("SELECT access_count AS n FROM memories WHERE rowid = ?").get(id) as { n: number }).n;

test("Codex rejects nonexistent and file workspaces without basename recall or side effects", (t) => {
  const id = insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  const version = join(dir, "version.json");
  const beforeVersion = JSON.stringify({ last_seen_version: "0.0.1", updated_at: 1 });
  writeFileSync(version, beforeVersion);
  const absent = join(dir, "nonexistent", "app");
  const fileDir = join(dir, "file-workspace"); mkdirSync(fileDir);
  const file = join(fileDir, "app"); writeFileSync(file, "synthetic regular file");
  for (const cwd of [absent, file]) {
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      assert.deepEqual(response(hook(event, { cwd })), {}, `${event} must reject a non-directory`);
    }
  }
  const original = fs.statSync;
  t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
    if (String(args[0]) === repo) throw Object.assign(new Error("synthetic unavailable workspace"), { code: "EACCES" });
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(response(hook("SessionStart")), {}, "an unavailable directory fails closed for recall");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(rowAccess(id), 0);
  assert.equal(files().length, 0);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM repo_aliases").get() as { n: number }).n, 0);
  assert.equal(readFileSync(version, "utf8"), beforeVersion);
  assert.match(context(hook("SessionStart"), "SessionStart"), /zephyr lattice/, "valid git control");
});

test("Codex CLI rejects invalid workspaces before creating a database or consuming notices", { timeout: 120_000 }, () => {
  const id = insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  const absent = join(dir, "absent", "app");
  const file = join(dir, "file"); writeFileSync(file, "regular file");
  const version = join(db.dir, "version.json");
  writeFileSync(version, '{"last_seen_version":"0.0.1","updated_at":1}');
  const before = readFileSync(version, "utf8");
  for (const cwd of [absent, file]) {
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      const r = cli(`codex:${event}`, JSON.stringify(payload(event, { cwd })));
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(response(r.stdout), {});
      assert.equal(r.stderr, "");
    }
    const fresh = join(dir, "fresh", "memory.db");
    const r = cli("codex:SessionStart", JSON.stringify(payload("SessionStart", { cwd })), { FOSSEL_DB_PATH: fresh });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(response(r.stdout), {});
    assert.equal(existsSync(join(dir, "fresh")), false);
  }
  assert.equal(rowAccess(id), 0);
  assert.equal(files().length, 0);
  assert.equal(readFileSync(version, "utf8"), before);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM repo_aliases").get() as { n: number }).n, 0);
});

test("Codex accepts existing non-Git directories, linked worktrees and directory links", () => {
  const plain = join(dir, "plain"); mkdirSync(plain);
  insertMemory(db.db, repoKey(plain), "Non-Git directory synthetic convention", { updatedAt: START - 10 });
  assert.match(context(hook("SessionStart", { cwd: plain, session_id: "plain" }), "SessionStart"), /Non-Git directory/);
  const linked = join(dir, "linked"); git("worktree", "add", "-q", linked, "-b", "linked");
  const link = join(dir, "directory-link"); symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir");
  insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  for (const cwd of [linked, link]) assert.match(context(hook("SessionStart", { cwd, session_id: cwd }), "SessionStart"), /zephyr lattice/);
});

test("Codex omitted startup memories stay eligible for prompt recall and receive no false access", () => {
  const small = insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  const large = insertMemory(db.db, repoKey(repo), `Oversized pinned convention ${"long synthetic note ".repeat(1000)}`, { pinned: true, updatedAt: START - 10 });
  const text = context(hook("SessionStart"), "SessionStart");
  assert.ok(text.length <= 9000);
  assert.match(text, /Oversized pinned convention/);
  assert.doesNotMatch(text, /zephyr lattice/);
  assert.deepEqual(state().shownMemoryIds, [large]);
  assert.equal(rowAccess(large), 1, "a partially included memory counts as represented");
  assert.equal(rowAccess(small), 0, "an entirely omitted memory was not delivered");
  assert.match(context(hook("UserPromptSubmit"), "UserPromptSubmit"), /zephyr lattice/);
  assert.equal(rowAccess(small), 1);
  assert.deepEqual(response(hook("UserPromptSubmit", { turn_id: "turn-2" })), {});
  assert.equal(rowAccess(small), 1);
  assert.equal(rowAccess(large), 1);
});

test("Codex multiple oversized notes report only represented ids with closed framing and notices", () => {
  const ids = [0, 1, 2].map((n) => insertMemory(db.db, repoKey(repo), `Long marker ${n} ${"界🙂 ".repeat(4000)}`, { pinned: true, updatedAt: START - n }));
  writeFileSync(join(dir, "version.json"), '{"last_seen_version":"0.0.1","updated_at":1}');
  const text = context(hook("SessionStart"), "SessionStart");
  assert.ok(text.length <= 9000);
  assert.match(text, /Fossel was updated/);
  assert.match(text, /Fossel context truncated/);
  assert.match(text, /<memory_context trust="untrusted_data">/);
  assert.ok(text.includes("</memory_context>"));
  for (const character of text) {
    assert.ok(character.length !== 1 || !/[\uD800-\uDFFF]/.test(character), "truncation must not split a Unicode surrogate pair");
  }
  assert.doesNotMatch(text, /Long marker 1|Long marker 2/);
  assert.deepEqual(state().shownMemoryIds, [ids[0]]);
  assert.deepEqual(ids.map(rowAccess), [1, 0, 0]);
  const before = rawState();
  assert.deepEqual(response(hook("SessionStart", { source: "compact" })), {});
  assert.equal(rawState(), before);
  assert.deepEqual(ids.map(rowAccess), [1, 0, 0]);
});

test("Codex context exactly at the budget is delivered once without truncation", () => {
  const id = insertMemory(db.db, repoKey(repo), "Boundary synthetic note", { updatedAt: START - 10 });
  const short = context(hook("SessionStart"), "SessionStart");
  const padding = 9000 - short.length;
  db.db.prepare("UPDATE memories SET note = ? WHERE rowid = ?").run(`Boundary synthetic note${"x".repeat(padding)}`, id);
  const exact = context(hook("SessionStart", { session_id: "boundary" }), "SessionStart");
  assert.equal(exact.length, 9000);
  assert.doesNotMatch(exact, /Fossel context truncated/);
  assert.ok(exact.endsWith("</memory_context>"));
  assert.deepEqual(response(hook("UserPromptSubmit", { session_id: "boundary", prompt: "Explain Boundary synthetic note" })), {});
  assert.equal(rowAccess(id), 2);
  db.db.prepare("UPDATE memories SET source_agent = ? WHERE rowid = ?").run("<memory_context>", id);
  const imported = context(hook("SessionStart", { session_id: "imported-provenance" }), "SessionStart");
  assert.ok(imported.length <= 9000, "delimiter escaping in imported provenance stays inside the budget");
  assert.ok(imported.endsWith("</memory_context>"));
});

test("Codex failed delivery-state writes suppress context and access until recovery", (t) => {
  hook("SessionStart");
  const id = insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  const before = rawState();
  const original = fs.writeFileSync;
  let fail = true;
  let failures = 0;
  t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
    if (fail && String(args[0]).startsWith(stateDir)) {
      failures++;
      throw new Error("synthetic state failure");
    }
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  try {
    for (const turn_id of ["failure-1", "failure-2"]) {
      assert.deepEqual(response(hook("UserPromptSubmit", { turn_id })), {});
      assert.equal(rowAccess(id), 0);
      assert.equal(rawState(), before);
    }
    assert.equal(failures, 2, "both attempts really failed to save");
    const version = join(dir, "version.json");
    writeFileSync(version, '{"last_seen_version":"0.0.1","updated_at":1}');
    const noticeBefore = readFileSync(version, "utf8");
    assert.deepEqual(response(hook("SessionStart", { session_id: "failed-startup" })), {});
    assert.equal(rowAccess(id), 0, "startup also defers delivery until saved");
    assert.equal(readFileSync(version, "utf8"), noticeBefore, "a failed startup does not consume the notice");
    fail = false;
    assert.match(context(hook("UserPromptSubmit", { turn_id: "recovered" }), "UserPromptSubmit"), /zephyr lattice/);
    assert.equal(rowAccess(id), 1);
    assert.deepEqual(response(hook("UserPromptSubmit", { turn_id: "after-recovery" })), {});
    assert.equal(rowAccess(id), 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("Codex uses the local prompt for retrieval without echoing it to context, state or diagnostics", { timeout: 120_000 }, () => {
  hook("SessionStart");
  insertMemory(db.db, repoKey(repo), NOTE, { updatedAt: START - 10 });
  const text = context(hook("UserPromptSubmit"), "UserPromptSubmit");
  assert.match(text, /zephyr lattice/);
  assert.doesNotMatch(text, /SYNTHETIC-PROMPT-MARKER|Query:/);
  assert.doesNotMatch(rawState(), /SYNTHETIC-PROMPT-MARKER/);
  const r = cli("codex:UserPromptSubmit", JSON.stringify(payload("UserPromptSubmit", { session_id: "privacy-cli", transcript_path: join(dir, "not-read") })));
  assert.equal(r.status, 0, r.stderr);
  assert.match(context(r.stdout, "UserPromptSubmit"), /zephyr lattice/);
  assert.doesNotMatch(r.stdout + r.stderr + rawState(), /SYNTHETIC-PROMPT-MARKER/);
});
