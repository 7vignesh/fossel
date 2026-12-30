import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  handoffScope,
  saveHandoff,
  STARTUP_HANDOFF_MAX_AGE_CONFIG_KEY,
} from "../src/lib/handoff.js";
import { runHook } from "../src/lib/hook.js";
import { createTestDb, insertMemory, repoKey, type TestDb } from "./helpers.js";

const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const cliPath = join(process.cwd(), "src", "cli.ts");
const START = 1_700_000_000;
const HOURS = STARTUP_HANDOFF_MAX_AGE_CONFIG_KEY;
const BASE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(GIT_|FOSSEL_)/i.test(key) && !["CLAUDE_PROJECT_DIR", "CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT"].includes(key),
  ),
) as Record<string, string>;

let dir: string;
let repo: string;
let stateDir: string;
let home: string;
let db: TestDb;

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", env: BASE_ENV,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function makeRepo(path: string): string {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "a.ts"), "export const a = 1;\n");
  git(path, "add", "a.ts");
  git(path, "commit", "-qm", "fixture");
  return path;
}

function writeConfig(root: string, value: unknown) {
  mkdirSync(join(root, ".fossel"), { recursive: true });
  writeFileSync(join(root, ".fossel", "config.json"), typeof value === "string" ? value : JSON.stringify(value));
}

function scopeKey(): string {
  const located = handoffScope(repo, BASE_ENV);
  assert.ok(located.ok);
  return located.scope.key;
}

function storeHandoff(updatedAt: number, goal = `Goal updated ${updatedAt}`) {
  saveHandoff(db.db, scopeKey(), "app", { goal, state: "state", next: "next" }, { replace: true, now: updatedAt });
}

function codexStartup(now: number, session: string): string | undefined {
  const raw = runHook({
    eventArg: "codex:SessionStart",
    payload: { session_id: session, cwd: repo, hook_event_name: "SessionStart", source: "startup" },
    db: db.db, stateDir, now, env: BASE_ENV, updateNotice: { statePath: join(dir, "version.json") },
  });
  return (JSON.parse(raw ?? "{}") as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
}

function storedRows() {
  return db.db.prepare("SELECT * FROM repo_handoffs ORDER BY scope").all();
}

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-freshness-")));
  repo = join(dir, "app");
  stateDir = join(dir, "state");
  home = join(dir, "home");
  makeRepo(repo);
  db = createTestDb();
});
afterEach(() => {
  db.cleanup();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("fixed clock: inclusive cutoff delivers, one second past is stale, and an absent limit keeps current behavior", () => {
  writeConfig(repo, { startupHandoff: true, [HOURS]: 2 });
  storeHandoff(START - 7200, "EXACT_CUTOFF_GOAL");
  assert.match(codexStartup(START, "exact")!, /EXACT_CUTOFF_GOAL/, "exactly the limit is still eligible");
  storeHandoff(START - 7201, "ONE_SECOND_PAST_GOAL");
  assert.equal(codexStartup(START, "past"), undefined, "one second past the limit is stale and not delivered");
  storeHandoff(START - 7199, "WITHIN_LIMIT_GOAL");
  assert.match(codexStartup(START, "within")!, /WITHIN_LIMIT_GOAL/);

  writeConfig(repo, { startupHandoff: true });
  storeHandoff(START - 10 * 365 * 24 * 3600, "NO_LIMIT_GOAL");
  assert.match(codexStartup(START, "no-limit")!, /NO_LIMIT_GOAL/, "absent setting preserves the previous no-age-limit behavior");

  const before = storedRows();
  assert.equal(before.length, 1);
  assert.deepEqual(storedRows(), before, "freshness evaluation changes no handoff row");
});

test("fixed clock: an invalid limit warns and suppresses automatic delivery without touching the handoff or access records", () => {
  insertMemory(db.db, repoKey(repo, BASE_ENV), "Durable startup note DURABLE_FRESHNESS.", { updatedAt: START - 60 });
  writeConfig(repo, { startupHandoff: true, [HOURS]: 1 });
  storeHandoff(START - 2 * 3600, "STALE_HANDOFF_GOAL");
  const handoffBefore = storedRows();

  const warnings: unknown[] = [0, -1, 1.5, "24", true, null, [], {}];
  for (const [index, invalid] of warnings.entries()) {
    writeConfig(repo, { startupHandoff: true, [HOURS]: invalid });
    const text = codexStartup(START, `invalid-${index}`);
    assert.match(text!, /Fossel configuration warning: startupHandoffMaxAgeHours must be a positive whole number of hours\./, JSON.stringify(invalid));
    assert.match(text!, /Automatic startup handoff delivery is suppressed; the handoff is still available/, JSON.stringify(invalid));
    assert.match(text!, /DURABLE_FRESHNESS/, "durable recall still runs");
    assert.doesNotMatch(text!, /STALE_HANDOFF_GOAL|Active handoff for/, "automatic delivery is suppressed");
  }
  assert.deepEqual(storedRows(), handoffBefore, "invalid configuration changes no handoff row");

  // The opt-in is still required: an invalid age value alone does not warn or deliver.
  writeConfig(repo, { [HOURS]: 0 });
  const noOptIn = codexStartup(START, "no-opt-in");
  assert.match(noOptIn!, /DURABLE_FRESHNESS/, "startup recall is unchanged without the opt-in");
  assert.doesNotMatch(noOptIn!, /configuration warning|Active handoff for/);

  // A stale handoff is not an access-tracked memory: only durable startup recall moves.
  writeConfig(repo, { startupHandoff: true, [HOURS]: 1 });
  const accessBefore = (db.db.prepare("SELECT access_count AS n FROM memories WHERE rowid = 1").get() as { n: number }).n;
  codexStartup(START, "stale-access");
  const accessAfter = (db.db.prepare("SELECT access_count AS n FROM memories WHERE rowid = 1").get() as { n: number }).n;
  assert.equal(accessAfter, accessBefore + 1, "normal durable startup access is preserved");
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 1, "the handoff is not stored as a memory");
  assert.deepEqual(storedRows(), handoffBefore, "the stale handoff was neither cleared nor edited");
});

test("real hook CLI: stale handoffs are suppressed at startup but explicitly readable and labelled stale", { timeout: 180_000 }, async () => {
  const env = {
    ...BASE_ENV, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    FOSSEL_DB_PATH: db.path, FOSSEL_HOOK_STATE_DIR: stateDir, FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, [tsx, cliPath, ...args], { cwd: repo, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const hook = (session: string) => {
    const r = spawnSync(process.execPath, [tsx, cliPath, "hook", "codex:SessionStart"], {
      cwd: repo, encoding: "utf8", env,
      input: JSON.stringify({ session_id: session, cwd: repo, hook_event_name: "SessionStart", source: "startup" }),
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const context = (raw: string) => (JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
  const session = async () => {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [tsx, join(process.cwd(), "src", "index.ts")], cwd: dir, stderr: "pipe",
      env: { ...env, FOSSEL_WORKSPACE: repo, FOSSEL_TOOLS: "core,get_handoff" },
    });
    const client = new Client({ name: "freshness-mcp", version: "1.0.0" });
    await client.connect(transport);
    return client;
  };
  const getHandoff = async (client: Client) => {
    const result = await client.callTool({ name: "get_handoff", arguments: {} });
    return (result.content as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
  };
  const handoffRows = () => db.db.prepare("SELECT * FROM repo_handoffs ORDER BY scope").all() as Array<{ updated_at: number; goal: string }>;

  writeConfig(repo, { startupHandoff: true, [HOURS]: 24 });
  cli("handoff", "save", "--goal", "Fresh handoff FRESH_HANDOFF_GOAL", "--state", "fresh state", "--next", "fresh next");
  assert.match(context(hook("fresh"))!, /FRESH_HANDOFF_GOAL/, "a fresh handoff is delivered by the real hook CLI");
  assert.doesNotMatch(cli("handoff", "show"), /Stale:/, "a fresh handoff is not labelled stale");

  db.db.prepare("UPDATE repo_handoffs SET updated_at = ?").run(Math.floor(Date.now() / 1000) - 25 * 3600);
  const before = handoffRows();
  const staleContext = context(hook("stale"));
  assert.ok(!staleContext || !staleContext.includes("FRESH_HANDOFF_GOAL"), "a stale handoff is not delivered");
  assert.ok(handoffRows()[0].updated_at < Math.floor(Date.now() / 1000) - 24 * 3600);
  const shown = cli("handoff", "show");
  assert.match(shown, /Stale: yes \(older than the configured startupHandoffMaxAgeHours limit of 24 hours; not eligible for automatic startup delivery\)\./);
  assert.match(shown, /FRESH_HANDOFF_GOAL/);

  const client = await session();
  try {
    const mcp = await getHandoff(client);
    assert.match(mcp, /This handoff is stale: its last update is older than the configured startupHandoffMaxAgeHours limit of 24 hours/);
    assert.match(mcp, /It is still returned here\./);
    assert.match(mcp, /FRESH_HANDOFF_GOAL/);
  } finally {
    await client.close();
  }
  assert.deepEqual(handoffRows(), before, "explicit reads change no handoff row");

  writeConfig(repo, { startupHandoff: true });
  assert.doesNotMatch(cli("handoff", "show"), /Stale:/, "an absent limit adds no stale label");
  const noLimitClient = await session();
  try {
    assert.doesNotMatch(await getHandoff(noLimitClient), /This handoff is stale/);
  } finally {
    await noLimitClient.close();
  }
  assert.match(context(hook("no-limit"))!, /FRESH_HANDOFF_GOAL/, "an absent limit keeps automatic delivery unchanged");

  writeConfig(repo, { startupHandoff: true, [HOURS]: 0 });
  const invalid = context(hook("invalid"));
  assert.match(invalid!, /Fossel configuration warning: startupHandoffMaxAgeHours must be a positive whole number of hours\./);
  assert.doesNotMatch(invalid!, /FRESH_HANDOFF_GOAL|Active handoff for/);
});