import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { gatherHandoffDiagnostics } from "../src/lib/handoff-diagnostics.js";
import { canonicalRepoName } from "../src/lib/repo.js";
import { createTestDb, insertMemory, type TestDb } from "./helpers.js";

const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const cliPath = join(import.meta.dirname, "..", "src", "cli.ts");
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|FOSSEL_)/i.test(key)));
let dir: string;
let repo: string;
let db: TestDb;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: baseEnv });
  assert.equal(result.status, 0, result.stderr);
}
function makeRepo(path: string) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q");
  return path;
}
function cli(cwd: string, args: string[], overrides: NodeJS.ProcessEnv = {}, input?: string) {
  const result = spawnSync(process.execPath, [tsx, cliPath, ...args], { cwd, encoding: "utf8", env: { ...env, ...overrides }, input });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}
function config(value: unknown) {
  mkdirSync(join(repo, ".fossel"), { recursive: true });
  writeFileSync(join(repo, ".fossel", "config.json"), typeof value === "string" ? value : JSON.stringify(value));
}
function hooks(root = join(repo, ".codex"), handler: Record<string, unknown> = {}) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "fossel hook codex:SessionStart", ...handler }] }] } }));
}
function save() {
  cli(repo, ["handoff", "save", "--goal", "PRIVATE-GOAL-MARKER", "--state", "PRIVATE-STATE-MARKER", "--next", "PRIVATE-NEXT-MARKER"]);
}
function records() {
  return {
    handoffs: db.db.prepare("SELECT * FROM repo_handoffs ORDER BY scope").all(),
    memories: db.db.prepare("SELECT * FROM memories ORDER BY rowid").all(),
  };
}
function doctor(cwd = repo, fix = false, overrides: NodeJS.ProcessEnv = {}) {
  const before = records();
  const output = cli(cwd, ["doctor", ...(fix ? ["--fix"] : [])], overrides);
  assert.deepEqual(records(), before, "doctor leaves saved handoffs and memories/access unchanged");
  assert.doesNotMatch(output, /PRIVATE-(GOAL|STATE|NEXT)-MARKER/);
  return output;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-doctor-handoff-"));
  repo = makeRepo(join(dir, "app"));
  db = createTestDb();
  const home = join(dir, "home");
  mkdirSync(home);
  env = { ...baseEnv, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, "codex"), FOSSEL_DB_PATH: db.path,
    FOSSEL_HOOK_STATE_DIR: join(dir, "state"), FOSSEL_NO_UPDATE_NOTICE: "1" };
});
afterEach(() => { db.cleanup(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

test("CLI save → doctor eligible → separate fresh startup → resume without a second injection", () => {
  config({ startupHandoff: true, startupHandoffMaxAgeHours: 24 });
  hooks(); save();
  insertMemory(db.db, canonicalRepoName(repo).canonical, "Durable fixture DURABLE-DOCTOR-MARKER");
  const file = join(repo, ".codex", "hooks.json");
  const bytes = readFileSync(file, "utf8");
  const output = doctor();
  assert.match(output, /Startup handoff: enabled/);
  assert.match(output, /freshness: 24 hours \(inclusive cutoff/);
  assert.match(output, /Handoff scope: Git repository at/);
  assert.match(output, /Handoff in current scope: saved \(updated/);
  assert.match(output, /eligibility: eligible for a fresh Codex SessionStart/);
  assert.match(output, /Codex SessionStart hook configured in project standalone scope; trust, execution and delivery remain unverified/);
  assert.match(output, /Status: OK/);
  doctor(repo, true);
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.equal(existsSync(env.FOSSEL_HOOK_STATE_DIR!), false, "doctor writes no hook state");

  const before = records();
  const start = cli(repo, ["hook", "codex:SessionStart"], {}, JSON.stringify({ session_id: "doctor-flow", cwd: repo, hook_event_name: "SessionStart", source: "startup" }));
  const context = JSON.parse(start).hookSpecificOutput.additionalContext as string;
  assert.match(context, /PRIVATE-GOAL-MARKER/); assert.match(context, /DURABLE-DOCTOR-MARKER/);
  assert.deepEqual(records().handoffs, before.handoffs);
  assert.equal((db.db.prepare("SELECT access_count FROM memories").get() as { access_count: number }).access_count, 1);
  const afterStart = records();
  assert.equal(cli(repo, ["hook", "codex:SessionStart"], {}, JSON.stringify({ session_id: "doctor-flow", cwd: repo, hook_event_name: "SessionStart", source: "resume" })).trim(), "{}");
  assert.deepEqual(records(), afterStart);
  doctor();
});

test("stale is suppressed but readable; no limit restores eligibility; fixed clock matches inclusive production cutoff", () => {
  config({ startupHandoff: true, startupHandoffMaxAgeHours: 1 }); save();
  db.db.prepare("UPDATE repo_handoffs SET updated_at = ?").run(Math.floor(Date.now() / 1000) - 7200);
  assert.match(doctor(), /eligibility: stale/);
  assert.match(cli(repo, ["handoff", "show"]), /Stale: yes/);
  const start = cli(repo, ["hook", "codex:SessionStart"], {}, JSON.stringify({ session_id: "stale", cwd: repo, hook_event_name: "SessionStart", source: "startup" }));
  assert.doesNotMatch(start, /PRIVATE-GOAL-MARKER/);
  const now = 1_700_000_000;
  db.db.prepare("UPDATE repo_handoffs SET updated_at = ?").run(now - 3600);
  assert.match(gatherHandoffDiagnostics(db.db, repo, now).join("\n"), /eligibility: eligible/);
  assert.match(gatherHandoffDiagnostics(db.db, repo, now + 1).join("\n"), /eligibility: stale/);
  config({ startupHandoff: true });
  assert.match(doctor(), /freshness: no age limit configured/);
  assert.match(doctor(), /eligibility: eligible/);
});

test("missing and disabled are informational, with CLI save and explicit opt-in guidance", () => {
  config({ startupHandoff: true });
  assert.match(doctor(), /eligibility: missing/);
  assert.match(doctor(), /handoff save --goal/);
  save(); config({ startupHandoff: false });
  assert.match(doctor(), /Startup handoff: disabled/);
  assert.match(doctor(), /Handoff in current scope: saved/);
  assert.match(doctor(), /eligibility: disabled/);
  rmSync(join(repo, ".fossel", "config.json"));
  assert.match(doctor(), /default off; set startupHandoff: true/);
  const start = cli(repo, ["hook", "codex:SessionStart"], {}, JSON.stringify({ session_id: "disabled", cwd: repo, hook_event_name: "SessionStart", source: "startup" }));
  assert.doesNotMatch(start, /PRIVATE-GOAL-MARKER/);
});

test("invalid opt-in, malformed/unreadable/oversized config and invalid limits never expose values or claim eligible", () => {
  save();
  for (const value of ["true", 1, null, [], {}]) {
    config({ startupHandoff: value });
    assert.match(doctor(), /eligibility: unavailable/);
    assert.match(doctor(), /startupHandoff must be the literal boolean true/);
  }
  for (const value of [0, -1, 1.5, "24", true, null, [], {}]) {
    config({ startupHandoff: true, startupHandoffMaxAgeHours: value });
    assert.match(doctor(), /freshness: invalid setting/);
    assert.match(doctor(), /eligibility: unavailable/);
  }
  config({ startupHandoffMaxAgeHours: 0 });
  assert.match(doctor(), /eligibility: disabled/);
  for (const value of ['{"SENSITIVE-CONFIG-MARKER": invalid', "[]", " ".repeat(300000)]) {
    config(value);
    const output = doctor(); assert.match(output, /eligibility: unavailable/); assert.doesNotMatch(output, /SENSITIVE-CONFIG-MARKER/);
  }
  rmSync(join(repo, ".fossel", "config.json")); mkdirSync(join(repo, ".fossel", "config.json"));
  assert.match(doctor(), /unreadable or exceeds the inspection limit/);
});

test("SessionStart setup: missing, disabled, async, restricted, wrong-event and platform overrides are not usable; user scope is detected", () => {
  config({ startupHandoff: true }); save();
  const missing = /No usable Codex SessionStart hook confirmed.*fossel init --hooks --codex/;
  assert.match(doctor(), missing);
  for (const handler of [{ enabled: false }, { async: true }, { command: "fossel hook codex:Stop" }, { commandWindows: "unrelated-command" }]) {
    hooks(undefined, handler);
    const output = doctor();
    assert.match(output, missing);
  }
  hooks();
  const file = join(repo, ".codex", "hooks.json");
  const value = JSON.parse(readFileSync(file, "utf8")); value.hooks.SessionStart[0].matcher = "startup";
  writeFileSync(file, JSON.stringify(value)); assert.match(doctor(), missing);
  hooks(env.CODEX_HOME);
  assert.match(doctor(), /SessionStart hook configured in user standalone scope/);
});

test("subdirectories and linked worktrees share physical scope; same-named clones and outside-Git directories do not", () => {
  config({ startupHandoff: true }); hooks(); save();
  const sub = join(repo, "src"); mkdirSync(sub);
  assert.match(doctor(sub), /eligibility: eligible/);
  assert.match(doctor(sub), /SessionStart hook configured in project/);
  writeFileSync(join(repo, "a.txt"), "fixture\n"); git(repo, "add", "a.txt");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  const linked = join(dir, "linked"); git(repo, "worktree", "add", "-qb", "linked", linked);
  mkdirSync(join(linked, ".fossel")); writeFileSync(join(linked, ".fossel", "config.json"), '{"startupHandoff":true}');
  assert.match(doctor(linked), /eligibility: eligible/);
  const clone = makeRepo(join(dir, "other", "app"));
  mkdirSync(join(clone, ".fossel")); writeFileSync(join(clone, ".fossel", "config.json"), '{"startupHandoff":true}');
  assert.match(doctor(clone), /eligibility: missing/);
  assert.match(doctor(clone, false, { GIT_DIR: join(repo, ".git"), GIT_WORK_TREE: repo }), /eligibility: missing/);
  const outside = join(dir, "outside"); mkdirSync(outside);
  assert.match(doctor(outside), /Handoff scope: directory/);
  assert.match(doctor(outside), /Handoff in current scope: missing/);
});

test("Git unavailable inside a checkout reports an unverifiable scope and does not guess a directory handoff", () => {
  config({ startupHandoff: true }); save();
  const noPath = Object.fromEntries(Object.keys(env).filter(key => key.toLowerCase() === "path").map(key => [key, ""]));
  const output = doctor(repo, false, { ...noPath, PATH: "" });
  assert.match(output, /physical repository identity could not be verified/);
  assert.match(output, /eligibility: unavailable \(unverifiable physical scope\)/);
  assert.doesNotMatch(output, /Handoff scope: directory|eligibility: eligible/);
});
