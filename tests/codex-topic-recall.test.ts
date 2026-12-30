import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { runHook } from "../src/lib/hook.js";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { submitPendingProposal } from "../src/lib/proposals.js";
import {
  ROLLBACK_ANCHOR_TTL_SECONDS,
  selectTopicRecallRows,
  TOPIC_RECALL_CANDIDATES,
  TOPIC_RECALL_MAX_MEMORIES,
  TOPIC_RECALL_TEXT_LIMIT,
  topicRecallRequiredTerms,
} from "../src/lib/topic-recall.js";
import { createTestDb, insertMemory, repoKey, type TestDb } from "./helpers.js";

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

function seed(key = repoKey(repo)) {
  const ids: Record<string, number> = {};
  ids.auth = insertMemory(db.db, key, AUTH_NOTE, { tags: ["auth"], updatedAt: START - 1000 });
  ids.deploy = insertMemory(db.db, key, DEPLOY_NOTE, { tags: ["deploy"], updatedAt: START - 900 });
  FILLERS.forEach((note, i) => insertMemory(db.db, key, note, { updatedAt: START - 10 + i }));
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
    { repo: repoKey(repo), sourceClient: "codex" },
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
    insertMemory(db.db, repoKey(repo), long(n), { updatedAt: START - 800 + n }),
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

test("topic recall extends to Claude Code later prompts under the same gate and budget", { timeout: 180_000 }, () => {
  const ids = seed();
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart", {}, "claude");
  const first = hook("UserPromptSubmit", { prompt: AUTH_PROMPT }, "claude");
  assert.match(first, /AUTH_MARKER/);
  assert.doesNotMatch(first, /DEPLOY_MARKER/);
  assert.equal(hook("UserPromptSubmit", { prompt: "Production logging levels" }, "claude"), "");
  assert.equal(hook("UserPromptSubmit", { prompt: "Explain nonexistent iguana rockets" }, "claude"), "");
  const later = hook("UserPromptSubmit", { prompt: DEPLOY_PROMPT }, "claude");
  assert.match(later, /DEPLOY_MARKER/);
  assert.doesNotMatch(later, /AUTH_MARKER|FILLER_/);
  assert.match(later, /<memory_context trust="untrusted_data">/);
  assert.ok(later.length <= TOPIC_RECALL_TEXT_LIMIT);
  assert.equal(hook("UserPromptSubmit", { prompt: DEPLOY_PROMPT }, "claude"), "", "repeated prompt is silent");
  assert.equal(access(ids.auth), 1);
  assert.equal(access(ids.deploy), 1);
  assert.doesNotMatch(stateFiles().map((path) => readFileSync(path, "utf8")).join("\n"), /authentication token refresh|production deployment|iguana/i);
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
  const onboarding = insertMemory(db.db, repoKey(repo), ONBOARDING_NOTE, { updatedAt: START - 950 });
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

const DEPLOY_ANCHOR_PROMPT = "What does the deployment release checklist require?";
const ROLLBACK_PROMPT = "How do we undo it if it goes wrong?";
const ROLLBACK_NOTE = "Roll back a bad production deployment by switching the load balancer to the previous blue-green slot ROLLBACK_MARKER.";

function seedRollback() {
  const ids = seed();
  const rollback = insertMemory(db.db, repoKey(repo), ROLLBACK_NOTE, { updatedAt: START - 1200 });
  return { ...ids, rollback };
}

function readSession(sessionId = "s1") {
  const path = stateFiles().find((file) => JSON.parse(readFileSync(file, "utf8")).sessionId === sessionId);
  assert.ok(path);
  return { path, state: JSON.parse(readFileSync(path, "utf8")) };
}

function openDeployment(sessionId = "s1") {
  hook("SessionStart", { session_id: sessionId });
  const first = context(prompt(DEPLOY_ANCHOR_PROMPT, { session_id: sessionId }));
  assert.match(first, /DEPLOY_MARKER/);
  assert.doesNotMatch(first, /ROLLBACK_MARKER/);
  return readSession(sessionId);
}

function memorySnapshot() {
  return db.db.prepare("SELECT rowid, id, repo, note, updated_at, access_count, last_accessed_at FROM memories ORDER BY rowid").all();
}

test("rollback follow-up uses a single previous deployment delivery and never chains or repeats", { timeout: 180_000 }, () => {
  const ids = seedRollback();
  insertMemory(db.db, "other/repo", ROLLBACK_NOTE + " OTHER_ROLLBACK_MARKER.", { updatedAt: START - 1200 });
  assert.equal(submitPendingProposal(db.db, { note: ROLLBACK_NOTE + " PENDING_ROLLBACK_MARKER." }, { repo: repoKey(repo), sourceClient: "codex" }).status, "stored");
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart");
  assert.equal(readSession().state.deploymentAnchor, undefined, "startup never establishes an anchor");
  context(prompt(AUTH_PROMPT));
  assert.equal(readSession().state.deploymentAnchor, undefined);
  const deployment = context(prompt(DEPLOY_ANCHOR_PROMPT));
  assert.match(deployment, /DEPLOY_MARKER/);
  assert.doesNotMatch(deployment, /ROLLBACK_MARKER/);
  const anchor = readSession().state.deploymentAnchor;
  const memory = db.db.prepare("SELECT id, note FROM memories WHERE rowid = ?").get(ids.deploy) as { id: string; note: string };
  assert.deepEqual(Object.keys(anchor).sort(), ["at", "fingerprint", "memoryId", "repo"]);
  assert.equal(anchor.memoryId, memory.id);
  assert.equal(anchor.repo, repoKey(repo));
  assert.equal(anchor.fingerprint, createHash("sha256").update(memory.note).digest("hex"));
  assert.ok(!JSON.stringify(anchor).includes(memory.note));
  const before = memorySnapshot();
  const rollback = context(prompt(ROLLBACK_PROMPT));
  assert.match(rollback, /ROLLBACK_MARKER/);
  assert.doesNotMatch(rollback, /DEPLOY_MARKER|OTHER_ROLLBACK_MARKER|PENDING_ROLLBACK_MARKER/);
  assert.ok(rollback.length <= TOPIC_RECALL_TEXT_LIMIT);
  assert.ok(rollback.trimEnd().endsWith("</memory_context>"));
  assert.equal(access(ids.rollback), 1);
  assert.deepEqual(memorySnapshot().filter((row: any) => row.rowid !== ids.rollback), before.filter((row: any) => row.rowid !== ids.rollback));
  assert.equal(readSession().state.deploymentAnchor, undefined, "fallback result is not another deployment anchor");
  assert.equal(prompt(ROLLBACK_PROMPT), "{}");
  assert.equal(prompt("How can we roll it back?"), "{}");
  assert.equal(access(ids.rollback), 1);
  assert.doesNotMatch(readFileSync(readSession().path, "utf8"), /How do we undo|previous blue-green slot|release checklist/);
});

test("rollback follow-up without a prompt anchor or in a default-off project stays silent", { timeout: 180_000 }, () => {
  const ids = seed();
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart");
  const rollback = insertMemory(db.db, repoKey(repo), ROLLBACK_NOTE, { updatedAt: START - 1200 });
  const before = memorySnapshot();
  assert.equal(prompt(ROLLBACK_PROMPT), "{}");
  assert.equal(prompt(ROLLBACK_PROMPT), "{}");
  assert.deepEqual(memorySnapshot(), before);
  context(prompt(AUTH_PROMPT));
  assert.equal(prompt(ROLLBACK_PROMPT), "{}", "auth is not a deployment anchor");
  assert.equal(access(rollback), 0);
  assert.equal(access(ids.auth), 1);
  writeConfig(repo, { topicRecall: false });
  hook("SessionStart", { session_id: "off" });
  context(prompt(DEPLOY_ANCHOR_PROMPT, { session_id: "off" }));
  const beforeOffFollowup = memorySnapshot();
  assert.equal(prompt(ROLLBACK_PROMPT, { session_id: "off" }), "{}");
  assert.equal(readSession("off").state.deploymentAnchor, undefined);
  assert.deepEqual(memorySnapshot(), beforeOffFollowup, "default-off later recall stays unchanged");
});

test("substantive topic switches and unrelated prompts invalidate the previous deployment anchor", { timeout: 180_000 }, () => {
  const ids = seedRollback();
  insertMemory(db.db, repoKey(repo), "Redis catalog cache invalidation uses pubsub CACHE_SWITCH_MARKER.", { updatedAt: START - 1200 });
  writeConfig(repo, { topicRecall: true });
  openDeployment();
  assert.match(context(prompt("Redis catalog cache")), /CACHE_SWITCH_MARKER/);
  assert.equal(readSession().state.deploymentAnchor, undefined);
  assert.equal(prompt(ROLLBACK_PROMPT), "{}");
  openDeployment("unrelated");
  assert.equal(prompt("Explain nonexistent iguana rockets", { session_id: "unrelated" }), "{}");
  assert.equal(readSession("unrelated").state.deploymentAnchor, undefined);
  assert.equal(prompt(ROLLBACK_PROMPT, { session_id: "unrelated" }), "{}");
  openDeployment("mixed");
  assert.equal(prompt("How do we undo it and reset authentication credentials?", { session_id: "mixed" }), "{}");
  assert.equal(prompt(ROLLBACK_PROMPT, { session_id: "mixed" }), "{}");
  assert.equal(access(ids.rollback), 0);
});

test("rollback anchor fingerprint rejects a same-timestamp note edit", { timeout: 180_000 }, () => {
  const ids = seedRollback();
  writeConfig(repo, { topicRecall: true });
  const { state } = openDeployment();
  const before = db.db.prepare("SELECT note, updated_at FROM memories WHERE rowid = ?").get(ids.deploy) as { note: string; updated_at: number };
  const changedNote = before.note + " Revised deployment steps.";
  db.db.prepare("UPDATE memories SET note = ? WHERE rowid = ?").run(changedNote, ids.deploy);
  const after = db.db.prepare("SELECT note, updated_at FROM memories WHERE rowid = ?").get(ids.deploy) as { note: string; updated_at: number };
  assert.equal(after.updated_at, before.updated_at);
  assert.notEqual(state.deploymentAnchor.fingerprint, createHash("sha256").update(after.note).digest("hex"));
  assert.equal(prompt(ROLLBACK_PROMPT), "{}");
  assert.equal(access(ids.rollback), 0);
  assert.equal(readSession().state.deploymentAnchor, undefined);
});

test("rollback fallback refuses multi-note anchors, multiple plausible candidates and lookup overflow", { timeout: 180_000 }, () => {
  const ids = seedRollback();
  const secondDeployment = insertMemory(db.db, repoKey(repo), "Deployment release checklist requires an operations handoff SECOND_DEPLOYMENT.", { updatedAt: START - 1200 });
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart");
  const first = context(prompt(DEPLOY_ANCHOR_PROMPT));
  assert.match(first, /SECOND_DEPLOYMENT/);
  assert.equal(readSession().state.deploymentAnchor, undefined);
  assert.equal(prompt(ROLLBACK_PROMPT), "{}");
  db.db.prepare("DELETE FROM memories WHERE rowid = ?").run(secondDeployment);
  openDeployment("ambiguous");
  const secondRollback = insertMemory(db.db, repoKey(repo), "Revert a production deployment to the prior blue-green slot SECOND_ROLLBACK.", { updatedAt: START - 1200 });
  assert.equal(prompt(ROLLBACK_PROMPT, { session_id: "ambiguous" }), "{}");
  assert.equal(access(secondRollback), 0);
  db.db.prepare("DELETE FROM memories WHERE rowid = ?").run(secondRollback);
  openDeployment("overflow");
  for (let i = 0; i < TOPIC_RECALL_CANDIDATES; i++) insertMemory(db.db, repoKey(repo), `Undo a printer configuration setting OVERFLOW_${i}.`, { updatedAt: START - 1200 });
  assert.equal(prompt(ROLLBACK_PROMPT, { session_id: "overflow" }), "{}");
  assert.equal(access(ids.rollback), 0);
});

test("rollback anchor expiry, liveness and stable-ID repo scope are checked through the hook CLI", { timeout: 180_000 }, () => {
  const ids = seedRollback();
  writeConfig(repo, { topicRecall: true });
  const mutations: Array<(anchor: any) => void> = [
    (anchor) => { anchor.at = Math.floor(Date.now() / 1000) - ROLLBACK_ANCHOR_TTL_SECONDS - 10; },
    (anchor) => { anchor.at = Math.floor(Date.now() / 1000) + 600; },
    (anchor) => { anchor.repo = "other/repo"; },
    (anchor) => { anchor.fingerprint = "invalid"; },
  ];
  mutations.forEach((mutate, i) => {
    const session = `invalid-${i}`;
    const { path, state } = openDeployment(session);
    mutate(state.deploymentAnchor);
    writeFileSync(path, JSON.stringify(state));
    assert.equal(prompt(ROLLBACK_PROMPT, { session_id: session }), "{}");
  });
  const other = insertMemory(db.db, "other/repo", DEPLOY_NOTE, { updatedAt: START - 1200 });
  const otherId = (db.db.prepare("SELECT id FROM memories WHERE rowid = ?").get(other) as { id: string }).id;
  const { path, state } = openDeployment("cross");
  state.deploymentAnchor.memoryId = otherId;
  writeFileSync(path, JSON.stringify(state));
  assert.equal(prompt(ROLLBACK_PROMPT, { session_id: "cross" }), "{}");
  openDeployment("superseded");
  db.db.prepare("UPDATE memories SET valid_to = ? WHERE rowid = ?").run(START, ids.deploy);
  assert.equal(prompt(ROLLBACK_PROMPT, { session_id: "superseded" }), "{}");
  db.db.prepare("UPDATE memories SET valid_to = NULL WHERE rowid = ?").run(ids.deploy);
  openDeployment("reused");
  db.db.prepare("DELETE FROM memories WHERE rowid = ?").run(ids.deploy);
  db.db.prepare("INSERT INTO memories (rowid, id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized) VALUES (?, 'replacement-anchor', '" + repoKey(repo) + "', 'convention', ?, '[]', 1, 1, 0, '{}', ?)").run(ids.deploy, DEPLOY_NOTE, DEPLOY_NOTE);
  assert.equal(prompt(ROLLBACK_PROMPT, { session_id: "reused" }), "{}");
  assert.equal(access(ids.rollback), 0);
});

test("rollback fallback fails open without access when anchor clearing cannot be saved", { timeout: 180_000, skip: process.getuid?.() === 0 }, () => {
  const ids = seedRollback();
  writeConfig(repo, { topicRecall: true });
  const { path } = openDeployment();
  const before = memorySnapshot();
  chmodSync(path, 0o444);
  try {
    assert.equal(prompt(ROLLBACK_PROMPT), "{}");
    assert.deepEqual(memorySnapshot(), before);
    assert.equal(access(ids.rollback), 0);
  } finally {
    chmodSync(path, 0o644);
  }
});

test("a partially delivered deployment note is not a rollback anchor", { timeout: 180_000 }, () => {
  const ids = seedRollback();
  db.db.prepare("UPDATE memories SET note = ? WHERE rowid = ?").run(DEPLOY_NOTE + " extra deployment detail".repeat(700), ids.deploy);
  writeConfig(repo, { topicRecall: true });
  hook("SessionStart");
  const first = context(prompt(DEPLOY_ANCHOR_PROMPT));
  assert.match(first, /context truncated/);
  assert.equal(readSession().state.deploymentAnchor, undefined);
  assert.equal(prompt(ROLLBACK_PROMPT), "{}");
  assert.equal(access(ids.rollback), 0);
});

test("rollback anchors expire at five minutes and normal matches take precedence", () => {
  seedRollback();
  writeConfig(repo, { topicRecall: true });
  const fixed = (session: string, event: string, text: string, now: number) => runHook({
    eventArg: `codex:${event}`, payload: { session_id: session, cwd: repo, hook_event_name: event, model: "synthetic", ...(event === "SessionStart" ? { source: "startup" } : { turn_id: `${now}`, prompt: text }) },
    db: db.db, stateDir, now, env: {}, updateNotice: { statePath: join(dir, "fixed-version.json") },
  });
  for (const [session, elapsed] of [["boundary", ROLLBACK_ANCHOR_TTL_SECONDS], ["expired", ROLLBACK_ANCHOR_TTL_SECONDS + 1]] as const) {
    fixed(session, "SessionStart", "", START);
    context(fixed(session, "UserPromptSubmit", DEPLOY_ANCHOR_PROMPT, START + 1) ?? "{}");
    const result = fixed(session, "UserPromptSubmit", ROLLBACK_PROMPT, START + 1 + elapsed);
    if (session === "boundary") assert.match(context(result ?? "{}"), /ROLLBACK_MARKER/);
    else assert.equal(result, "{}");
  }
  fixed("normal", "SessionStart", "", START);
  context(fixed("normal", "UserPromptSubmit", DEPLOY_ANCHOR_PROMPT, START + 1) ?? "{}");
  assert.match(context(fixed("normal", "UserPromptSubmit", "Roll back a bad production deployment", START + 2) ?? "{}"), /ROLLBACK_MARKER/);
});
