import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { submitPendingProposal } from "../src/lib/proposals.js";
import {
  selectTopicRecallRows,
  TOPIC_RECALL_MAX_MEMORIES,
  TOPIC_RECALL_TEXT_LIMIT,
  topicRecallRequiredTerms,
} from "../src/lib/topic-recall.js";
import { createTestDb, insertMemory, type TestDb } from "./helpers.js";

const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const cliPath = join(process.cwd(), "src", "cli.ts");
const START = Math.floor(Date.now() / 1000);

const AUTH_NOTE = "Authentication tokens refresh in the session middleware before expiry AUTH_MARKER.";
const DEPLOY_NOTE = "Production deployments follow the release checklist with blue-green rollout DEPLOY_MARKER.";
const ONBOARDING_NOTE = "New contributors follow the onboarding checklist in docs/onboarding.md ONBOARDING_MARKER.";
const FILLERS = [
  "Lint rules forbid default exports in components FILLER_ONE.",
  "Storybook stories live beside components FILLER_TWO.",
  "Localization strings live in locales directory FILLER_THREE.",
  "Analytics events use snake_case names FILLER_FOUR.",
  "Feature flags are read from flags.json FILLER_FIVE.",
];
const AUTH_PROMPT = "Fix authentication token refresh middleware";
const DEPLOY_PROMPT = "Update production deployment release checklist";

let dir: string;
let repo: string;
let stateDir: string;
let home: string;
let db: TestDb;
let turn = 0;

function git(cwd: string, ...args: string[]) {
  const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

function makeRepo(path: string) {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  writeFileSync(join(path, "a.ts"), "export const a = 1;\n");
  git(path, "add", "a.ts");
  git(path, "commit", "-qm", "fixture");
}

function writeConfig(path: string, value: unknown) {
  mkdirSync(join(path, ".fossel"), { recursive: true });
  writeFileSync(join(path, ".fossel", "config.json"), typeof value === "string" ? value : JSON.stringify(value));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-topic-"));
  repo = join(dir, "app");
  stateDir = join(dir, "state");
  home = join(dir, "home");
  makeRepo(repo);
  db = createTestDb();
  turn = 0;
});
afterEach(() => {
  db.cleanup();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function seed(repoKey = "app") {
  const ids: Record<string, number> = {};
  ids.auth = insertMemory(db.db, repoKey, AUTH_NOTE, { tags: ["auth"], updatedAt: START - 1000 });
  ids.deploy = insertMemory(db.db, repoKey, DEPLOY_NOTE, { tags: ["deploy"], updatedAt: START - 900 });
  FILLERS.forEach((note, i) => insertMemory(db.db, repoKey, note, { updatedAt: START - 10 + i }));
  return ids;
}

function hook(event: string, patch: Record<string, unknown> = {}, client = "codex") {
  turn += 1;
  const payload: Record<string, unknown> = client === "codex"
    ? {
        session_id: "s1",
        cwd: repo,
        hook_event_name: event,
        model: "synthetic",
        ...(event === "SessionStart" ? { source: "startup" } : { turn_id: `turn-${turn}` }),
        ...patch,
      }
    : { session_id: "s1", cwd: repo, ...patch };
  const r = spawnSync(process.execPath, [tsx, cliPath, "hook", `${client}:${event}`], {
    cwd: repo,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: join(home, ".codex"),
      FOSSEL_DB_PATH: db.path,
      FOSSEL_HOOK_STATE_DIR: stateDir,
      FOSSEL_NO_UPDATE_NOTICE: "1",
      CLAUDE_PROJECT_DIR: "",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const prompt = (text: string, patch: Record<string, unknown> = {}) =>
  hook("UserPromptSubmit", { prompt: text, ...patch });

function context(raw: string): string {
  const parsed = JSON.parse(raw) as { hookSpecificOutput?: { hookEventName: string; additionalContext: string } };
  assert.equal(parsed.hookSpecificOutput?.hookEventName, "UserPromptSubmit", raw);
  return parsed.hookSpecificOutput.additionalContext;
}

function stateFiles(root = stateDir): string[] {
  return existsSync(root)
    ? readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? stateFiles(join(root, entry.name)) : [join(root, entry.name)],
      )
    : [];
}

const access = (rowId: number) =>
  (db.db.prepare("SELECT COALESCE(access_count, 0) AS n FROM memories WHERE rowid = ?").get(rowId) as { n: number }).n;

test("opted-in Codex surfaces the deployment note on a later prompt after an auth first prompt", { timeout: 180_000 }, () => {
  const ids = seed();
  insertMemory(db.db, "other/repo", "Production deployments follow the release checklist OTHER_REPO_DEPLOY.");
  const pending = submitPendingProposal(
    db.db,
    { note: "Production deployment release checklist needs PENDING_DEPLOY_MARKER." },
    { repo: "app", sourceClient: "codex" },
  );
  assert.equal(pending.status, "stored");
  writeConfig(repo, { topicRecall: true });

  const startup = JSON.parse(hook("SessionStart")).hookSpecificOutput.additionalContext as string;
  assert.match(startup, /FILLER_ONE/);
  assert.doesNotMatch(startup, /AUTH_MARKER|DEPLOY_MARKER/, "startup behavior unchanged: recent fillers only");

  const first = context(prompt(AUTH_PROMPT));
  assert.match(first, /AUTH_MARKER/);
  assert.doesNotMatch(first, /DEPLOY_MARKER/);

  assert.equal(prompt("Production logging levels"), "{}", "one shared term is below the relevance gate");
  assert.equal(prompt("Explain nonexistent iguana rockets"), "{}", "off-topic prompt stays quiet");
  assert.equal(prompt("ok"), "{}", "acknowledgements are not substantive");

  const later = context(prompt(DEPLOY_PROMPT));
  assert.match(later, /DEPLOY_MARKER/);
  assert.match(later, /<memory_context trust="untrusted_data">/);
  assert.ok(later.trimEnd().endsWith("</memory_context>"));
  assert.doesNotMatch(later, /AUTH_MARKER|FILLER_|OTHER_REPO_DEPLOY|PENDING_DEPLOY_MARKER/);
  assert.doesNotMatch(later, /Update production deployment release checklist/, "prompt is not echoed");
  assert.ok(later.length <= TOPIC_RECALL_TEXT_LIMIT);

  assert.equal(prompt(DEPLOY_PROMPT), "{}", "repeated prompt does not re-inject shown memories");
  assert.equal(prompt(AUTH_PROMPT), "{}", "first-prompt memory is not shown again");

  assert.equal(access(ids.auth), 1);
  assert.equal(access(ids.deploy), 1);
  const raw = stateFiles().map((path) => readFileSync(path, "utf8")).join("\n");
  assert.doesNotMatch(raw, /authentication token refresh|production deployment|iguana/i, "raw prompts are not persisted");
});

test("topic recall is default-off and ignores non-true or malformed config", { timeout: 180_000 }, () => {
  const ids = seed();
  const configs: Array<unknown> = [undefined, { topicRecall: false }, { topicRecall: "true" }, "{not json", { captureProposals: true }];
  configs.forEach((config, i) => {
    rmSync(join(repo, ".fossel"), { recursive: true, force: true });
    if (config !== undefined) writeConfig(repo, config);
    const session = `off-${i}`;
    hook("SessionStart", { session_id: session });
    assert.match(context(prompt(AUTH_PROMPT, { session_id: session })), /AUTH_MARKER/, "first prompt unchanged");
    assert.equal(prompt(DEPLOY_PROMPT, { session_id: session }), "{}", `later prompt stays quiet for ${JSON.stringify(config)}`);
  });
  assert.equal(access(ids.deploy), 0);
});

test("topic recall output stays within the memory and character budget", { timeout: 180_000 }, () => {
  const ids = seed();
  const long = (n: number) =>
    `Production deployment release checklist step ${n} ${"rollback guard ".repeat(120)} BUDGET_${n}.`;
  const extra = Array.from({ length: 6 }, (_, n) =>
    insertMemory(db.db, "app", long(n), { updatedAt: START - 800 + n }),
  );
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart");
  context(prompt(AUTH_PROMPT));
  const later = context(prompt(DEPLOY_PROMPT));
  assert.ok(later.length <= TOPIC_RECALL_TEXT_LIMIT, `length ${later.length}`);
  assert.ok(later.trimEnd().endsWith("</memory_context>"));
  const candidates = [ids.deploy, ...extra];
  const delivered = candidates.filter((rowId) => access(rowId) > 0);
  assert.ok(delivered.length >= 1 && delivered.length <= TOPIC_RECALL_MAX_MEMORIES, `delivered ${delivered.length}`);
  const state = JSON.parse(readFileSync(stateFiles()[0], "utf8")) as { shownMemoryIds: number[] };
  for (const rowId of candidates) {
    assert.equal(access(rowId), state.shownMemoryIds.includes(rowId) ? 1 : 0, "access only for delivered memories");
  }
});

test("topic recall keeps repositories isolated and fails open when state cannot be saved", { timeout: 180_000, skip: process.getuid?.() === 0 }, () => {
  seed();
  const other = join(dir, "other");
  makeRepo(other);
  insertMemory(db.db, "other", "Production deployments follow the release checklist OTHER_CHECKOUT_DEPLOY.");
  writeConfig(repo, { topicRecall: true });

  hook("SessionStart");
  context(prompt(AUTH_PROMPT));
  const path = stateFiles()[0];
  chmodSync(path, 0o444);
  try {
    assert.equal(prompt(DEPLOY_PROMPT), "{}", "unsaved state returns empty JSON");
  } finally {
    chmodSync(path, 0o644);
  }
  const deployId = (db.db.prepare("SELECT rowid AS id FROM memories WHERE note = ?").get(DEPLOY_NOTE) as { id: number }).id;
  assert.equal(access(deployId), 0, "no access increment without saved state");
  const recovered = context(prompt(DEPLOY_PROMPT));
  assert.match(recovered, /DEPLOY_MARKER/, "recovers on a later prompt");
  assert.doesNotMatch(recovered, /OTHER_CHECKOUT_DEPLOY/, "other repository memories stay out");

  assert.equal(hook("UserPromptSubmit", { prompt: DEPLOY_PROMPT, turn_id: undefined }), "{}", "malformed payload fails open");

  // Same session id in a checkout without the opt-in stays quiet.
  hook("SessionStart", { cwd: other });
  prompt("Fix the other checkout bootstrap", { cwd: other });
  const otherOut = prompt(DEPLOY_PROMPT, { cwd: other });
  assert.equal(otherOut, "{}");
});

test("topic relevance gate requires two shared distinctive terms and skips shown memories", () => {
  const row = (row_id: number, note: string) =>
    ({ row_id, id: `m${row_id}`, repo: "app", type: "general", note, tags: "[]", created_at: 0, updated_at: 0, pinned: 0, source: "search" }) as const;
  const rows = [row(1, DEPLOY_NOTE), row(2, AUTH_NOTE)];
  assert.deepEqual(selectTopicRecallRows("Production logging levels", rows, []), [], "one shared term");
  assert.deepEqual(selectTopicRecallRows("Update the code please", rows, []), [], "generic words only");
  assert.deepEqual(selectTopicRecallRows(DEPLOY_PROMPT, rows, []).map((r) => r.row_id), [1]);
  assert.deepEqual(selectTopicRecallRows(DEPLOY_PROMPT, rows, [1]), [], "already shown");
});

test("later-prompt gate scales the shared-term requirement with prompt length", () => {
  assert.deepEqual([1, 3, 4, 6, 7, 9, 12].map(topicRecallRequiredTerms), [2, 2, 2, 2, 3, 3, 4]);
  const row = (row_id: number, note: string) =>
    ({ row_id, id: `m${row_id}`, repo: "app", type: "general", note, tags: "[]", created_at: 0, updated_at: 0, pinned: 0, source: "search" }) as const;
  const rows = [row(1, DEPLOY_NOTE), row(2, ONBOARDING_NOTE)];
  const longDeploy = "What rollout process do production deployments follow for the release checklist?";
  assert.deepEqual(
    selectTopicRecallRows(longDeploy, rows, []).map((r) => r.row_id),
    [1],
    "two incidental terms (follow, checklist) of seven are not enough",
  );
  assert.deepEqual(
    selectTopicRecallRows("Update the onboarding checklist for new contributors", rows, []).map((r) => r.row_id),
    [2],
    "a short on-topic prompt still recalls",
  );
});

test("topic recall leaves Claude Code later prompts unchanged", { timeout: 180_000 }, () => {
  seed();
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart", {}, "claude");
  assert.match(hook("UserPromptSubmit", { prompt: AUTH_PROMPT }, "claude"), /AUTH_MARKER/);
  assert.equal(hook("UserPromptSubmit", { prompt: DEPLOY_PROMPT }, "claude"), "");
});

// Shares only "the" with the deployment note, which the ungated first-prompt
// recall would otherwise match through FTS's OR tier.
const COMMON_WORD_AUTH_PROMPT = "How are authentication tokens refreshed by the session middleware?";
const shownIds = (): number[] =>
  (JSON.parse(readFileSync(stateFiles()[0], "utf8")) as { shownMemoryIds: number[] }).shownMemoryIds;

test("opted-in first prompt recalls auth without spending the deployment note", { timeout: 180_000 }, () => {
  const ids = seed();
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart");
  const first = context(prompt(COMMON_WORD_AUTH_PROMPT));
  assert.match(first, /AUTH_MARKER/);
  assert.doesNotMatch(first, /DEPLOY_MARKER/, "deployment note is not spent on the auth prompt");
  assert.ok(!shownIds().includes(ids.deploy), "skipped note is not added to the shown list");
  assert.equal(access(ids.deploy), 0, "skipped note gains no access count");
  assert.equal(access(ids.auth), 1);

  const later = context(prompt(DEPLOY_PROMPT));
  assert.match(later, /DEPLOY_MARKER/, "a later deployment prompt can still recall the note");
  assert.equal(access(ids.deploy), 1);
});

test("opted-in off-topic first prompt stays silent and a later relevant prompt still recalls", { timeout: 180_000 }, () => {
  const ids = seed();
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart");
  const startupShown = shownIds();
  assert.equal(prompt("Explain the nonexistent iguana rockets in the sky"), "{}");
  assert.deepEqual(shownIds(), startupShown, "nothing enters the shown list");
  assert.equal(access(ids.auth), 0);
  assert.equal(access(ids.deploy), 0);
  assert.match(context(prompt(AUTH_PROMPT)), /AUTH_MARKER/, "later relevant prompt still gets recall");
  assert.equal(access(ids.auth), 1);
  assert.equal(access(ids.deploy), 0);
});

test("default-off first prompt keeps the ungated behavior", { timeout: 180_000 }, () => {
  seed();
  hook("SessionStart");
  const first = context(prompt(COMMON_WORD_AUTH_PROMPT));
  assert.match(first, /AUTH_MARKER/);
  assert.match(first, /DEPLOY_MARKER/, "without topicRecall the common-word match is unchanged");
});

test("later prompt skips an incidental-overlap note without spending it", { timeout: 180_000 }, () => {
  const ids = seed();
  const onboarding = insertMemory(db.db, "app", ONBOARDING_NOTE, { updatedAt: START - 950 });
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart");
  context(prompt(AUTH_PROMPT));
  const later = context(prompt("What rollout process do production deployments follow for the release checklist?"));
  assert.match(later, /DEPLOY_MARKER/);
  assert.doesNotMatch(later, /ONBOARDING_MARKER/, "follow + checklist alone does not qualify a seven-term prompt");
  assert.ok(!shownIds().includes(onboarding), "skipped note is not marked shown");
  assert.equal(access(onboarding), 0);
  assert.equal(access(ids.deploy), 1);
  assert.match(context(prompt("Update the onboarding checklist for new contributors")), /ONBOARDING_MARKER/);
  assert.equal(access(onboarding), 1);
});
