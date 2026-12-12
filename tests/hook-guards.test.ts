import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { installHookConfigs } from "../src/lib/hook-config.js";
import { parseHookPayload, runHook } from "../src/lib/hook.js";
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
  runHook({ eventArg, payload: { cwd: repo, ...payload }, db: t.db, stateDir, now, env: {} });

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
