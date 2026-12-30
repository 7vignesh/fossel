import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { insertMemory, repoKey } from "./helpers.js";

// Fixture evidence only: real `fossel hook` CLI processes with synthetic Claude Code
// and Codex payloads. No authenticated model session is involved.
const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const AUTH_NOTE = "Authentication tokens refresh in the session middleware before expiry AUTH_MARKER.";
const AUTH_PROMPT = "How are authentication tokens refreshed by the session middleware?";
const FILLERS = [
  "Lint rules forbid default exports in components FILLER_ONE.",
  "Storybook stories live beside components FILLER_TWO.",
  "Localization strings live in locales directory FILLER_THREE.",
  "Analytics events use snake_case names FILLER_FOUR.",
  "Feature flags are read from flags.json FILLER_FIVE.",
];
const OPTED_IN = { captureHandoffs: true, startupHandoff: true, topicRecall: true };

type Client = "claude" | "codex";

function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(GIT_|FOSSEL_)/i.test(key) && !["CLAUDE_PROJECT_DIR", "CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT"].includes(key)));
}

function sandbox() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-cross-client-")));
  const home = join(dir, "home");
  mkdirSync(home);
  const dbPath = join(dir, "memory.db");
  const stateDir = join(dir, "state");
  const env = {
    ...cleanEnv(), HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    FOSSEL_DB_PATH: dbPath, FOSSEL_HOOK_STATE_DIR: stateDir, FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  const repo = (relative: string, config?: Record<string, unknown>) => {
    const path = join(dir, relative);
    mkdirSync(path, { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: path, env: cleanEnv() }).status, 0);
    if (config) {
      mkdirSync(join(path, ".fossel"));
      writeFileSync(join(path, ".fossel", "config.json"), JSON.stringify(config));
    }
    return path;
  };
  const run = (cwd: string, args: string[], input?: string) => {
    const result = spawnSync(process.execPath, [tsxCli, CLI, ...args], { cwd, input, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return result.stdout;
  };
  let turn = 0;
  const hook = (client: Client, event: string, cwd: string, session: string, extra: Record<string, unknown> = {}) => {
    turn += 1;
    const payload: Record<string, unknown> = client === "codex"
      ? { session_id: session, cwd, hook_event_name: event, model: "synthetic", ...(event === "SessionStart" ? { source: "startup" } : { turn_id: `turn-${turn}` }) }
      : { session_id: session, cwd, hook_event_name: event, transcript_path: join(dir, "never-read.jsonl"), ...(event === "SessionStart" ? { source: "startup" } : {}) };
    if (event === "Stop") payload.stop_hook_active = false;
    const raw = run(cwd, ["hook", `${client}:${event}`], JSON.stringify({ ...payload, ...extra })).trimEnd();
    if (client === "claude") return raw;
    if (raw === "{}") return "";
    return String((JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? raw);
  };
  const stopWith = (client: Client, cwd: string, session: string, fields: { goal: string; state: string; next: string }) =>
    hook(client, "Stop", cwd, session, {
      last_assistant_message: ["Pausing here.", "```fossel-handoff", JSON.stringify(fields), "```"].join("\n"),
    });
  const read = <T>(sql: string): T[] => {
    const db = new Database(dbPath, { readonly: true });
    try { return db.prepare(sql).all() as T[]; } finally { db.close(); }
  };
  const stateText = () => {
    const walk = (path: string): string[] => existsSync(path)
      ? readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory() ? walk(join(path, entry.name)) : [readFileSync(join(path, entry.name), "utf8")])
      : [];
    return walk(stateDir).join("\n");
  };
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return { dir, dbPath, repo, run, hook, stopWith, read, stateText, cleanup };
}

function seed(dbPath: string, key: string): number {
  const db = new Database(dbPath);
  try {
    const auth = insertMemory(db, key, AUTH_NOTE, { tags: ["auth"], updatedAt: Math.floor(Date.now() / 1000) - 1500 });
    FILLERS.forEach((note, i) => insertMemory(db, key, note, { updatedAt: Math.floor(Date.now() / 1000) - 10 + i }));
    return auth;
  } finally { db.close(); }
}

test("cross-client: Codex Stop capture reaches Claude startup, Claude topic recall stays deduped, clear ends delivery", { timeout: 300_000 }, () => {
  const s = sandbox();
  try {
    const app = s.repo("a/app", OPTED_IN);
    const twin = s.repo("b/app", OPTED_IN);
    s.hook("codex", "SessionStart", app, "codex-a");
    const authId = seed(s.dbPath, repoKey(app, cleanEnv()));
    const memoriesBefore = s.read<{ n: number }>("SELECT COUNT(*) AS n FROM memories")[0].n;

    assert.equal(s.stopWith("codex", app, "codex-a", { goal: "Finish token refresh GOAL_CX", state: "Middleware patched STATE_CX", next: "Add expiry tests NEXT_CX" }), "");
    assert.match(s.run(app, ["handoff", "show"]), /Goal: {2}Finish token refresh GOAL_CX/);

    const startup = s.hook("claude", "SessionStart", app, "claude-a");
    assert.match(startup, /FILLER_ONE/, "durable startup recall still arrives");
    assert.doesNotMatch(startup, /AUTH_MARKER/, "the topic memory is not in the startup set");
    assert.match(startup, /Active handoff for app \(updated [^)]+\)\.[\s\S]*Goal: Finish token refresh GOAL_CX\nState: Middleware patched STATE_CX\nNext: Add expiry tests NEXT_CX/);
    assert.equal((startup.match(/<memory_context trust="untrusted_data">/g) ?? []).length, 2, "durable and working context are framed separately");
    assert.ok(!startup.includes(app) && !startup.includes(join(app, ".git")), "no physical path is exposed");

    const recall = s.hook("claude", "UserPromptSubmit", app, "claude-a", { prompt: AUTH_PROMPT });
    assert.match(recall, /AUTH_MARKER/, "topic-aware recall retrieves the relevant durable memory");
    assert.doesNotMatch(recall, /GOAL_CX|Active handoff/, "recall is durable memory only");
    const access = () => s.read<{ n: number }>(`SELECT COALESCE(access_count, 0) AS n FROM memories WHERE rowid = ${authId}`)[0].n;
    assert.equal(access(), 1);
    assert.equal(s.hook("claude", "UserPromptSubmit", app, "claude-a", { prompt: AUTH_PROMPT }), "", "a repeated prompt adds no duplicate recall");
    assert.equal(access(), 1);

    // Physical scope: a same-name clone sees neither the handoff nor gets one by capture elsewhere.
    assert.doesNotMatch(s.hook("claude", "SessionStart", twin, "claude-twin"), /Active handoff/);
    // An existing handoff cannot be overwritten automatically, from either client.
    s.hook("claude", "Stop", app, "claude-a", { last_assistant_message: ["```fossel-handoff", JSON.stringify({ goal: "Overwrite GOAL_X", state: "s", next: "n" }), "```"].join("\n") });
    assert.match(s.run(app, ["handoff", "show"]), /GOAL_CX/);
    assert.doesNotMatch(s.run(app, ["handoff", "show"]), /GOAL_X/);

    assert.equal(s.read<{ n: number }>("SELECT COUNT(*) AS n FROM memories")[0].n, memoriesBefore, "capture adds no durable memory");
    assert.deepEqual(s.read("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'GOAL_CX'"), []);

    s.run(app, ["handoff", "clear"]);
    assert.doesNotMatch(s.hook("claude", "SessionStart", app, "claude-b"), /Active handoff|GOAL_CX/);
    assert.equal(s.stopWith("codex", app, "codex-a", { goal: "Finish token refresh GOAL_CX", state: "Middleware patched STATE_CX", next: "Add expiry tests NEXT_CX" }), "");
    assert.deepEqual(s.read("SELECT * FROM repo_handoffs"), [], "a replayed Codex Stop does not recreate the cleared handoff");

    const persisted = s.stateText();
    assert.doesNotMatch(persisted, /GOAL_CX|STATE_CX|NEXT_CX|AUTH_MARKER|authentication tokens refreshed/i, "no handoff text, memory text or raw prompt in hook state");
    assert.ok(!existsSync(join(s.dir, "never-read.jsonl")), "no transcript is read or created");
  } finally { s.cleanup(); }
});

test("cross-client: Claude Stop capture reaches Codex startup, and disabled projects keep existing behavior", { timeout: 300_000 }, () => {
  const s = sandbox();
  try {
    const app = s.repo("app", OPTED_IN);
    s.hook("claude", "SessionStart", app, "claude-a");
    assert.equal(s.stopWith("claude", app, "claude-a", { goal: "Ship migration GOAL_CL", state: "Schema written", next: "Backfill rows" }), "");
    const codex = s.hook("codex", "SessionStart", app, "codex-a");
    assert.match(codex, /Active handoff for app [\s\S]*Goal: Ship migration GOAL_CL\nState: Schema written\nNext: Backfill rows/);
    s.run(app, ["handoff", "clear"]);
    assert.doesNotMatch(s.hook("codex", "SessionStart", app, "codex-b"), /GOAL_CL/);

    // Default-off project: no capture, no startup handoff, and Claude resume reloads startup context as before.
    const plain = s.repo("plain");
    const db = new Database(s.dbPath);
    insertMemory(db, repoKey(plain, cleanEnv()), "Plain durable note PLAIN_MARKER.");
    db.close();
    const first = s.hook("claude", "SessionStart", plain, "plain-claude");
    assert.match(first, /PLAIN_MARKER/);
    assert.equal(s.stopWith("claude", plain, "plain-claude", { goal: "Ignored GOAL_OFF", state: "s", next: "n" }), "");
    assert.equal(s.stopWith("codex", plain, "plain-codex", { goal: "Ignored GOAL_OFF", state: "s", next: "n" }), "");
    assert.deepEqual(s.read("SELECT * FROM repo_handoffs"), [], "disabled projects capture nothing");
    s.run(plain, ["handoff", "save", "--goal", "Manual GOAL_MANUAL", "--state", "s", "--next", "n"]);
    assert.doesNotMatch(s.hook("claude", "SessionStart", plain, "plain-claude-2"), /GOAL_MANUAL/, "startup delivery stays opt-in");
    assert.equal(s.hook("claude", "SessionStart", plain, "plain-claude", { source: "resume" }), first, "default-off Claude resume reloads startup context");
  } finally { s.cleanup(); }
});
