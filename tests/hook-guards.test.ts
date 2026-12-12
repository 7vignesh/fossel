import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { installHookConfigs } from "../src/lib/hook-config.js";
import { parseHookPayload, runHook } from "../src/lib/hook.js";
import { PENDING_PROMPT_TTL_SECONDS } from "../src/lib/hook-state.js";
import { createTestDb, insertMemory, type TestDb } from "./helpers.js";

let dir: string;
let repo: string;
let stateDir: string;
let t: TestDb;

function git(...args: string[]) {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-hooks-"));
  repo = join(dir, "app");
  stateDir = join(dir, "state");
  mkdirSync(repo);
  git("init", "-q");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git("add", ".");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  t = createTestDb();
});

afterEach(() => {
  t.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const hook = (eventArg: string, payload: Record<string, unknown>, now = 1_000) =>
  runHook({
    eventArg,
    payload: { cwd: repo, ...payload },
    db: t.db,
    stateDir,
    now,
    env: {},
    updateNotice: { statePath: join(dir, "version.json") },
  });

test("Claude Stop nudges once per session when files changed and nothing was saved", () => {
  hook("claude:SessionStart", { session_id: "s1" });
  writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");

  const first = hook("claude:Stop", { session_id: "s1", stop_hook_active: false });
  assert.ok(first);
  assert.equal(JSON.parse(first).decision, "block");
  assert.equal(hook("claude:Stop", { session_id: "s1" }), null, "fires at most once");
});

test("stop_hook_active short-circuits the nudge, so it can never loop", () => {
  hook("claude:SessionStart", { session_id: "s2" });
  writeFileSync(join(repo, "a.ts"), "export const a = 3;\n");
  assert.equal(hook("claude:Stop", { session_id: "s2", stop_hook_active: true }), null);
  assert.equal(hook("kiro:Stop", { session_id: "s2", stopHookActive: true }), null);
});

test("no nudge without a SessionStart record, a clean tree, or after a save", () => {
  writeFileSync(join(repo, "a.ts"), "export const a = 4;\n");
  assert.equal(hook("claude:Stop", { session_id: "never-started" }), null);

  hook("claude:SessionStart", { session_id: "s3" }, 1_000);
  insertMemory(t.db, "app", "Saved during the session", { updatedAt: 1_500 });
  assert.equal(hook("claude:Stop", { session_id: "s3" }, 2_000), null);

  git("checkout", "--", "a.ts");
  hook("claude:SessionStart", { session_id: "s4" });
  assert.equal(hook("claude:Stop", { session_id: "s4" }), null);
});

test("Cursor stop never nudges", () => {
  hook("cursor:sessionStart", { conversation_id: "c1" });
  writeFileSync(join(repo, "a.ts"), "export const a = 5;\n");
  assert.equal(hook("cursor:stop", { conversation_id: "c1" }), null);
});

test("SessionStart returns context and a broken database fails open", () => {
  insertMemory(t.db, "app", "Use pnpm in this repo");
  assert.match(hook("claude:SessionStart", { session_id: "s5" }) ?? "", /Use pnpm in this repo/);
  t.db.close();
  assert.equal(hook("claude:SessionStart", { session_id: "s6" }), null);
});

test("installHookConfigs: Cursor gets version 1 and no Stop entry; reruns are byte-identical", () => {
  const command = "fossel";
  installHookConfigs({ cwd: repo, command });
  const cursor = JSON.parse(readFileSync(join(repo, ".cursor", "hooks.json"), "utf8"));
  assert.equal(cursor.version, 1);
  assert.equal(cursor.hooks.stop, undefined);
  const claude = JSON.parse(readFileSync(join(repo, ".claude", "settings.json"), "utf8"));
  assert.ok(claude.hooks.Stop[0].hooks[0].command.endsWith("hook claude:Stop"));

  const paths = [".cursor/hooks.json", ".claude/settings.json", ".kiro/hooks/fossel.json"].map((p) => join(repo, p));
  const before = paths.map((p) => readFileSync(p, "utf8"));
  assert.deepEqual(installHookConfigs({ cwd: repo, command }).written, []);
  assert.deepEqual(paths.map((p) => readFileSync(p, "utf8")), before);
});

const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

test("fossel hook exits 0 with no output on garbage stdin, unknown DB path, and active stop", { timeout: 60_000 }, () => {
  // A path under a regular file cannot be created or opened.
  writeFileSync(join(dir, "blocker"), "");
  const unopenable = join(dir, "blocker", "memory.db");
  const cases: Array<[string, string, NodeJS.ProcessEnv]> = [
    ["claude:SessionStart", "not json", {}],
    ["claude:Stop", JSON.stringify({ stop_hook_active: true }), { FOSSEL_DB_PATH: unopenable }],
    ["claude:SessionStart", "{}", { FOSSEL_DB_PATH: unopenable }],
  ];
  for (const [event, input, env] of cases) {
    const r = spawnSync(process.execPath, [tsxCli, join(process.cwd(), "src", "cli.ts"), "hook", event], {
      cwd: repo,
      input,
      env: { ...process.env, FOSSEL_DB_PATH: join(dir, "hook.db"), FOSSEL_HOOK_STATE_DIR: stateDir, ...env },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `${event}: ${r.stderr}`);
    assert.equal(r.stdout, "", event);
  }
});

const MALFORMED_STDIN = ["not json", " \n\t ", "null", "[]", '[{"session_id":"s"}]', "42", '"zephyr"', "true"];

test("parseHookPayload rejects non-object input but keeps the zero-byte fallback", () => {
  for (const input of [...MALFORMED_STDIN, "{", "\uFEFF{}"]) {
    assert.equal(parseHookPayload(input), null, JSON.stringify(input));
  }
  assert.deepEqual(parseHookPayload(""), {});
  assert.deepEqual(parseHookPayload("{}"), {});
  assert.deepEqual(parseHookPayload(' {"session_id":"s1"}\n'), { session_id: "s1" });
});

/** Run the real CLI with the database, hook state, version state and homes isolated. */
function isolatedHookCli(dbPath: string) {
  const home = join(dir, "home");
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const key of ["FOSSEL_WORKSPACE", "CLAUDE_PROJECT_DIR", "USER_PROMPT"]) delete base[key];
  return (event: string, input: string, env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [tsxCli, join(process.cwd(), "src", "cli.ts"), "hook", event], {
      cwd: repo,
      input,
      env: {
        ...base,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: join(home, ".codex"),
        FOSSEL_DB_PATH: dbPath,
        FOSSEL_HOOK_STATE_DIR: stateDir,
        FOSSEL_NO_UPDATE_NOTICE: "",
        ...env,
      },
      encoding: "utf8",
    });
}

test("fossel hook ignores malformed stdin before recall, access tracking, notices or state writes", { timeout: 180_000 }, () => {
  const id = insertMemory(t.db, "app", "Quokka deploys use the zephyr lattice runbook");
  const versionPath = join(t.dir, "version.json");
  const staleVersion = JSON.stringify({ last_seen_version: "0.0.1", updated_at: 1 });
  writeFileSync(versionPath, staleVersion);
  const accessCount = () =>
    (t.db.prepare("SELECT access_count AS n FROM memories WHERE rowid = ?").get(id) as { n: number }).n;
  const cli = isolatedHookCli(t.path);
  const prompt = { USER_PROMPT: "How do quokka deploys use the zephyr lattice runbook?" };

  for (const input of MALFORMED_STDIN) {
    for (const [event, env] of [["claude:SessionStart", {}], ["kiro:UserPromptSubmit", prompt]] as const) {
      const label = `${event} ${JSON.stringify(input)}`;
      const r = cli(event, input, env);
      assert.equal(r.status, 0, `${label}: ${r.stderr}`);
      assert.equal(r.stdout, "", label);
      assert.equal(accessCount(), 0, `${label} recorded access`);
      assert.equal(existsSync(stateDir), false, `${label} wrote hook state`);
      assert.equal(readFileSync(versionPath, "utf8"), staleVersion, `${label} consumed the update notice`);
    }
  }

  const named = cli("claude:SessionStart", JSON.stringify({ session_id: "named-1", cwd: repo }));
  assert.equal(named.status, 0, named.stderr);
  assert.match(named.stdout, /zephyr lattice runbook/, "a valid payload for the same workspace recalls the note");
  assert.match(named.stdout, /Fossel was updated/);
  assert.equal(accessCount(), 1);
  assert.ok(existsSync(stateDir), "a valid named session records state");

  const envOnly = cli("kiro:UserPromptSubmit", "", prompt);
  assert.equal(envOnly.status, 0, envOnly.stderr);
  assert.match(envOnly.stdout, /zephyr lattice runbook/, "zero-byte stdin keeps the empty-object fallback");
  assert.equal(accessCount(), 2);
});

test("malformed hook stdin never creates the database; a valid empty object still does", { timeout: 120_000 }, () => {
  const freshDir = join(dir, "fresh");
  const freshDb = join(freshDir, "memory.db");
  const cli = isolatedHookCli(freshDb);
  const events = ["claude:SessionStart", "cursor:sessionStart", "kiro:UserPromptSubmit", "claude:Stop", "cursor:postToolUse"];

  const cases: Array<[string, string]> = MALFORMED_STDIN.map((input, i) => [events[i % events.length], input]);
  cases.push(["claude:Stop", JSON.stringify({ stop_hook_active: true })]);
  for (const [event, input] of cases) {
    const label = `${event} ${JSON.stringify(input)}`;
    const r = cli(event, input, { USER_PROMPT: "zephyr lattice runbook" });
    assert.equal(r.status, 0, `${label}: ${r.stderr}`);
    assert.equal(r.stdout, "", label);
    assert.equal(existsSync(freshDir), false, `${label} created the database directory`);
    assert.equal(existsSync(stateDir), false, `${label} wrote hook state`);
  }

  const valid = cli("claude:SessionStart", "{}");
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout, "");
  assert.ok(existsSync(freshDb), "an empty object is a valid payload and runs the event");
});

const NOTE = "Quokka deploys use the zephyr lattice runbook";
const recallPrompt = (marker: string) => `How do quokka deploys use the zephyr lattice runbook? ${marker}`;
const cursor = (event: string, conversation: string, payload: Record<string, unknown> = {}, now = 1_000) =>
  hook(`cursor:${event}`, { conversation_id: conversation, ...payload }, now);
const injected = (output: string | null) => (JSON.parse(output ?? "{}") as { additional_context?: string }).additional_context ?? "";

function sessionFile(sessionId: string): { path: string; raw: string; state: Record<string, unknown> } {
  for (const name of existsSync(stateDir) ? readdirSync(stateDir) : []) {
    const path = join(stateDir, name);
    const raw = readFileSync(path, "utf8");
    try {
      const state = JSON.parse(raw) as Record<string, unknown>;
      if (state.sessionId === sessionId) return { path, raw, state };
    } catch {
      // Another session's deliberately corrupted file.
    }
  }
  throw new Error(`no state file for ${sessionId}`);
}

const allStateText = () =>
  existsSync(stateDir) ? readdirSync(stateDir).map((name) => readFileSync(join(stateDir, name), "utf8")).join("\n") : "";

test("Cursor recall consumes the first substantive prompt once and leaves no prompt text on disk", () => {
  cursor("sessionStart", "c1");
  insertMemory(t.db, "app", NOTE);
  const prompt = recallPrompt("PROMPT-MARKER-A1");
  assert.equal(cursor("beforeSubmitPrompt", "c1", { prompt }, 1_010), null);
  assert.equal(sessionFile("c1").state.pendingPrompt, prompt);
  assert.equal(sessionFile("c1").state.pendingPromptAt, 1_010);

  assert.match(injected(cursor("postToolUse", "c1", {}, 1_020)), /zephyr lattice runbook/);
  const consumed = sessionFile("c1");
  assert.equal(consumed.state.promptRecallDone, true);
  assert.equal("pendingPrompt" in consumed.state, false);
  assert.equal("pendingPromptAt" in consumed.state, false);
  assert.doesNotMatch(consumed.raw, /PROMPT-MARKER-A1/);

  assert.equal(cursor("postToolUse", "c1", {}, 1_030), null, "no duplicate injection");
  assert.equal(cursor("stop", "c1", {}, 1_040), null, "Cursor Stop stays silent");
  assert.equal(sessionFile("c1").raw, consumed.raw, "neither event rewrites the state");
});

test("Cursor never stores a prompt submitted after first recall completed", () => {
  insertMemory(t.db, "app", NOTE);
  cursor("beforeSubmitPrompt", "c2", { prompt: recallPrompt("PROMPT-MARKER-D1") }, 1_000);
  assert.ok(cursor("postToolUse", "c2", {}, 1_010));
  const done = sessionFile("c2").raw;

  assert.equal(cursor("beforeSubmitPrompt", "c2", { prompt: recallPrompt("PROMPT-MARKER-D2") }, 1_020), null);
  assert.equal(sessionFile("c2").raw, done, "the later prompt is not written");
  assert.equal(cursor("postToolUse", "c2", {}, 1_030), null);
  assert.doesNotMatch(allStateText(), /PROMPT-MARKER-D2/);
});

test("Cursor zero-match recall still clears the pending prompt", () => {
  cursor("sessionStart", "c3");
  cursor("beforeSubmitPrompt", "c3", { prompt: "Explain the unmatched gizmo pipeline PROMPT-MARKER-E1" }, 1_010);
  assert.equal(cursor("postToolUse", "c3", {}, 1_020), null);
  const { raw, state } = sessionFile("c3");
  assert.equal(state.promptRecallDone, true);
  assert.doesNotMatch(raw, /PROMPT-MARKER-E1|pendingPrompt/);
});

test("Cursor discards an expired pending prompt and captures a fresh one after it", () => {
  insertMemory(t.db, "app", NOTE);
  const expired = 1_000 + PENDING_PROMPT_TTL_SECONDS + 1;

  cursor("beforeSubmitPrompt", "c4", { prompt: recallPrompt("PROMPT-MARKER-F1") }, 1_000);
  assert.equal(cursor("postToolUse", "c4", {}, expired), null, "an expired prompt is not injected");
  const stale = sessionFile("c4");
  assert.equal(stale.state.promptRecallDone, false, "expiry does not use up the session's recall");
  assert.doesNotMatch(stale.raw, /PROMPT-MARKER-F1|pendingPrompt/);

  cursor("beforeSubmitPrompt", "c4", { prompt: recallPrompt("PROMPT-MARKER-G1") }, expired + 10);
  assert.match(injected(cursor("postToolUse", "c4", {}, expired + 20)), /zephyr lattice runbook/);
  assert.doesNotMatch(sessionFile("c4").raw, /PROMPT-MARKER-G1/);

  cursor("beforeSubmitPrompt", "c5", { prompt: recallPrompt("PROMPT-MARKER-F2") }, 1_000);
  assert.equal(cursor("beforeSubmitPrompt", "c5", { prompt: "ok" }, expired), null);
  assert.doesNotMatch(sessionFile("c5").raw, /PROMPT-MARKER-F2/, "the next capture event also removes it");

  cursor("beforeSubmitPrompt", "c6", { prompt: recallPrompt("PROMPT-MARKER-F3") }, 1_000);
  assert.ok(cursor("postToolUse", "c6", {}, 1_000 + PENDING_PROMPT_TTL_SECONDS), "still valid at the limit");
});

test("Cursor ignores missing, malformed or future pending timestamps and recovers on fresh input", () => {
  insertMemory(t.db, "app", NOTE);
  const variants: Array<Record<string, unknown>> = [
    { pendingPromptAt: undefined },
    { pendingPromptAt: "1000" },
    { pendingPromptAt: null },
    { pendingPromptAt: 1_000 + 10 * PENDING_PROMPT_TTL_SECONDS },
    { pendingPrompt: 42 },
    { pendingPrompt: ["PROMPT-MARKER-H"] },
  ];
  for (const [i, patch] of variants.entries()) {
    const id = `h${i}`;
    cursor("beforeSubmitPrompt", id, { prompt: recallPrompt(`PROMPT-MARKER-H${i}`) }, 1_000);
    const { path, state } = sessionFile(id);
    writeFileSync(path, JSON.stringify({ ...state, ...patch }));

    assert.equal(cursor("postToolUse", id, {}, 1_010), null, `variant ${i}`);
    const after = sessionFile(id);
    assert.doesNotMatch(after.raw, /PROMPT-MARKER-H|pendingPrompt/, `variant ${i} left pending data`);
    assert.equal(after.state.promptRecallDone, false, `variant ${i}`);

    cursor("beforeSubmitPrompt", id, { prompt: recallPrompt("fresh") }, 1_020);
    assert.ok(cursor("postToolUse", id, {}, 1_030), `variant ${i}: fresh input still recalls`);
  }
});

test("Cursor removes leftover prompt text from an already completed session state", () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ["l1", "postToolUse", {}],
    ["l2", "beforeSubmitPrompt", { prompt: "ok" }],
    ["l3", "beforeSubmitPrompt", { prompt: recallPrompt("PROMPT-MARKER-I-NEW") }],
  ];
  for (const [id, event, payload] of cases) {
    cursor("sessionStart", id);
    const { path, state } = sessionFile(id);
    const legacy = { ...state, promptRecallDone: true, pendingPrompt: "Old task PROMPT-MARKER-I-OLD", pendingPromptAt: 1_000 };
    writeFileSync(path, JSON.stringify(legacy));

    assert.equal(cursor(event, id, payload, 1_010), null, `${id} ${event}`);
    const after = sessionFile(id);
    assert.doesNotMatch(after.raw, /PROMPT-MARKER-I|pendingPrompt/, `${id} ${event}`);
    assert.equal(after.state.promptRecallDone, true);
  }
});

test("Cursor keeps two conversations' pending prompts separate", () => {
  cursor("sessionStart", "ca");
  cursor("sessionStart", "cb");
  insertMemory(t.db, "app", NOTE);
  cursor("beforeSubmitPrompt", "ca", { prompt: recallPrompt("PROMPT-MARKER-JA") }, 1_010);
  cursor("beforeSubmitPrompt", "cb", { prompt: recallPrompt("PROMPT-MARKER-JB") }, 1_010);

  assert.match(injected(cursor("postToolUse", "ca", {}, 1_020)), /zephyr lattice runbook/);
  assert.doesNotMatch(sessionFile("ca").raw, /PROMPT-MARKER-J/);
  assert.equal(sessionFile("cb").state.pendingPrompt, recallPrompt("PROMPT-MARKER-JB"));
  assert.equal(sessionFile("cb").state.promptRecallDone, false);

  assert.match(injected(cursor("postToolUse", "cb", {}, 1_030)), /zephyr lattice runbook/);
  assert.doesNotMatch(allStateText(), /PROMPT-MARKER-J/);
});

test("Cursor acknowledgements neither queue a prompt nor disturb a queued one", () => {
  insertMemory(t.db, "app", NOTE);
  assert.equal(cursor("beforeSubmitPrompt", "k1", { prompt: "ok" }, 1_000), null);
  assert.equal(existsSync(stateDir), false, "an acknowledgement alone writes no state");

  cursor("beforeSubmitPrompt", "k1", { prompt: recallPrompt("PROMPT-MARKER-K1") }, 1_010);
  const queued = sessionFile("k1").raw;
  for (const ack of ["thanks", "/help", "..."]) {
    assert.equal(cursor("beforeSubmitPrompt", "k1", { prompt: ack }, 1_020), null);
  }
  assert.equal(sessionFile("k1").raw, queued, "acknowledgements keep the queued prompt without rewriting it");
  assert.match(injected(cursor("postToolUse", "k1", {}, 1_030)), /zephyr lattice runbook/);
});

test("Cursor fails open on a corrupted session file and recovers on fresh input", () => {
  insertMemory(t.db, "app", NOTE);
  cursor("beforeSubmitPrompt", "m1", { prompt: recallPrompt("PROMPT-MARKER-M1") }, 1_000);
  const { path } = sessionFile("m1");
  for (const garbage of ["{not json", "[]", JSON.stringify({ version: 1, sessionId: "m1" })]) {
    writeFileSync(path, garbage);
    assert.equal(cursor("postToolUse", "m1", {}, 1_010), null, garbage);
    assert.equal(readFileSync(path, "utf8"), garbage, "not rewritten without new input");
  }
  cursor("beforeSubmitPrompt", "m1", { prompt: recallPrompt("PROMPT-MARKER-M2") }, 1_020);
  assert.match(injected(cursor("postToolUse", "m1", {}, 1_030)), /zephyr lattice runbook/);
  assert.doesNotMatch(readFileSync(path, "utf8"), /PROMPT-MARKER-M/);
});

test("fossel hook: the Cursor CLI sequence leaves no later prompt on disk", { timeout: 120_000 }, () => {
  const cli = isolatedHookCli(t.path);
  const send = (event: string, payload: Record<string, unknown> = {}) => {
    const r = cli(`cursor:${event}`, JSON.stringify({ conversation_id: "cli-1", cwd: repo, ...payload }));
    assert.equal(r.status, 0, `${event}: ${r.stderr}`);
    return r.stdout;
  };
  assert.equal(send("sessionStart"), "");
  insertMemory(t.db, "app", NOTE);
  assert.equal(send("beforeSubmitPrompt", { prompt: recallPrompt("PROMPT-MARKER-CLI1") }), "");
  assert.match(injected(send("postToolUse")), /zephyr lattice runbook/);
  assert.equal(send("beforeSubmitPrompt", { prompt: recallPrompt("PROMPT-MARKER-CLI2") }), "");
  assert.equal(send("postToolUse"), "");
  assert.doesNotMatch(allStateText(), /PROMPT-MARKER-CLI/);
});
