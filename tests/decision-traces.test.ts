import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { checkCommandArgs } from "../src/cli.js";
import {
  DECISION_TRACE_MAX_EVENTS,
  DECISION_TRACE_MAX_FILE_BYTES,
  DECISION_TRACE_RETENTION_SECONDS,
  clearDecisionTraces,
  createContextTraceStats,
  createDecisionTraceRecorder,
  createRecallGateTrace,
  decisionTracesEnabled,
  defaultTraceDir,
  formatDecisionTraces,
  readDecisionTraces,
  recordDecisionTrace,
  traceFilePath,
  traceRepoId,
  type DecisionTraceEvent,
} from "../src/lib/decision-traces.js";
import { fetchRepoContextWithRefs, type ContextRow } from "../src/lib/context.js";
import { runHook } from "../src/lib/hook.js";
import {
  selectFirstPromptRows,
  selectTopicRecallRows,
} from "../src/lib/topic-recall.js";
import { createTestDb, insertMemory, repoKey, type TestDb } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const SERVER = join(ROOT, "src", "index.ts");
const MODULE = join(ROOT, "src", "lib", "decision-traces.ts");
const START = 1_800_000_000;
const REPO_A = "0123456789ab";
const CORR = "abcdefabcdef";

const ALLOWED_KEYS = new Set([
  "version",
  "id",
  "at",
  "correlationId",
  "repo",
  "kind",
  "stage",
  "outcome",
  "reason",
  "client",
  "event",
  "latencyMs",
  "counts",
  "selectedIds",
  "emittedIds",
  "rejectedIds",
  "rejectionReasons",
  "delivery",
]);

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(GIT_|FOSSEL_)/i.test(key) || ["CLAUDE_PROJECT_DIR", "CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT", "CURSOR_PROJECT_DIR"].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

function writeConfig(root: string, value: Record<string, unknown>): void {
  mkdirSync(join(root, ".fossel"), { recursive: true });
  writeFileSync(join(root, ".fossel", "config.json"), JSON.stringify(value));
}

function traceLines(dir: string): DecisionTraceEvent[] {
  const path = traceFilePath(dir);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as DecisionTraceEvent);
}

function hexId(index: number): string {
  return index.toString(16).padStart(12, "0");
}

function safeId(seed: string | number): string {
  const body = String(seed).replace(/[^A-Za-z0-9_-]/g, "");
  return `M${body}`.padEnd(21, "0").slice(0, 21);
}

function assignStableId(rowId: number, id: string): string {
  db.db.prepare("UPDATE memories SET id = ? WHERE rowid = ?").run(id, rowId);
  return id;
}

function mkEvent(overrides: Partial<DecisionTraceEvent> = {}): DecisionTraceEvent {
  return {
    version: 1,
    id: "aaaaaaaaaaaa",
    at: START,
    correlationId: CORR,
    repo: REPO_A,
    kind: "recall",
    stage: "startup_context",
    outcome: "emitted",
    delivery: { status: "emitted_unverified", clientDeliveryObserved: false },
    ...overrides,
  };
}

function contextRow(rowId: number, id: string, note: string, tags = "[]"): ContextRow {
  return {
    row_id: rowId,
    id,
    repo: "owner/repo",
    type: "general",
    note,
    tags,
    created_at: 1,
    updated_at: 1,
    pinned: 0,
    source: "search",
  };
}

function fence(marker: "fossel-memory" | "fossel-handoff", value: Record<string, unknown>): string {
  return ["Summary.", `\`\`\`${marker}`, JSON.stringify(value), "```", "Done."].join("\n");
}

let dir: string;
let db: TestDb;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-decision-traces-")));
  db = createTestDb();
});

afterEach(() => {
  db.cleanup();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// --- unit: opt-in, sanitizer, retention, bounds -----------------------------

test("decision traces are default-off and require a literal repository opt-in", () => {
  const repo = join(dir, "app");
  mkdirSync(repo);
  assert.equal(decisionTracesEnabled(repo), false);
  assert.equal(createDecisionTraceRecorder({ cwd: repo, dir: join(dir, "traces") }), undefined);
  assert.equal(existsSync(join(dir, "traces")), false, "disabled traces create no directory");

  for (const value of [false, "true", 1, { enabled: true }]) {
    writeConfig(repo, { decisionTraces: value });
    assert.equal(decisionTracesEnabled(repo), false, `${JSON.stringify(value)} must stay off`);
  }
  writeConfig(repo, { decisionTraces: true });
  assert.equal(decisionTracesEnabled(repo), true);
  assert.ok(createDecisionTraceRecorder({ cwd: repo, dir: join(dir, "traces") }));
  assert.equal(existsSync(join(dir, "traces")), false, "recording creates storage lazily");
});

test("trace events are rebuilt from the whitelist and never keep raw prompts, notes, paths or credentials", () => {
  const traceDir = join(dir, "traces");
  const marker = "TRACE_PRIVATE_MARKER sk-live-SECRET /home/private/project";
  const written = recordDecisionTrace(
    {
      kind: "recall",
      stage: "get_context",
      outcome: "emitted",
      reason: `raw prompt ${marker}`,
      client: "evil-client",
      event: "get_context",
      latencyMs: 12.6,
      counts: {
        candidates: 2,
        BadKey: 1,
        "bad-key": 2,
        negative: -1,
        fractional: 1.5,
        selected: 1,
        user_controlled_key: 1,
      },
      selectedIds: [
        "stable-one",
        safeId("one"),
        safeId("one"),
        "bad/path",
        "contains space",
        `secret ${marker}`,
        "x".repeat(80),
        safeId("two"),
      ],
      rejectedIds: Array.from({ length: 25 }, (_, i) => safeId(`r${i}`)),
      rejectionReasons: {
        duplicate_note: 1,
        "bad key": 3,
        user_supplied_rejection_reason: 2,
      },
      delivery: { status: "emitted_unverified", clientDeliveryObserved: true as false },
    },
    { dir: traceDir, repoId: REPO_A, correlationId: CORR, now: START },
  );
  assert.equal(written, true);

  const [event] = readDecisionTraces({ dir: traceDir, now: START });
  assert.ok(event);
  assert.equal(event.stage, "get_context");
  assert.equal(event.client, undefined);
  assert.equal(event.reason, undefined);
  assert.equal(event.latencyMs, 13);
  assert.deepEqual(event.counts, { candidates: 2, selected: 1 });
  assert.deepEqual(event.selectedIds, [safeId("one"), safeId("two")]);
  assert.equal(event.rejectedIds?.length, 20);
  assert.deepEqual(event.rejectionReasons, { duplicate_note: 1 });
  assert.deepEqual(event.delivery, { status: "emitted_unverified", clientDeliveryObserved: false });
  for (const key of Object.keys(event)) assert.ok(ALLOWED_KEYS.has(key), `unexpected field ${key}`);
  assert.equal(JSON.stringify(event).includes("TRACE_PRIVATE_MARKER"), false);

  // A tampered file line carrying extra private fields is still read through the whitelist.
  const path = traceFilePath(traceDir);
  const tampered = {
    ...mkEvent({ id: "bbbbbbbbbbbb" }),
    reason: `raw prompt ${marker}`,
    event: "UserControlledEvent",
    rawPrompt: marker,
    note: marker,
    path: "/etc/passwd",
    credential: marker,
    counts: { candidates: 1, "raw prompt": 4 },
    selectedIds: [safeId("one"), "user-controlled-id", marker],
    delivery: { status: "emitted_unverified", clientDeliveryObserved: true },
  };
  writeFileSync(path, `${readFileSync(path, "utf8")}${JSON.stringify(tampered)}\n`);
  const events = readDecisionTraces({ dir: traceDir, now: START });
  assert.equal(events.length, 2);
  const rebuilt = events.find((entry) => entry.id === "bbbbbbbbbbbb");
  assert.ok(rebuilt);
  assert.equal(rebuilt.stage, "startup_context");
  assert.equal(rebuilt.reason, undefined);
  assert.equal(rebuilt.event, undefined);
  assert.deepEqual(rebuilt.counts, { candidates: 1 });
  assert.deepEqual(rebuilt.selectedIds, [safeId("one")]);
  assert.equal(rebuilt.delivery?.clientDeliveryObserved, false);
  assert.equal(JSON.stringify(rebuilt).includes("TRACE_PRIVATE_MARKER"), false);
  for (const key of Object.keys(rebuilt)) assert.ok(ALLOWED_KEYS.has(key));
  const raw = readFileSync(path, "utf8");
  assert.ok(raw.includes("TRACE_PRIVATE_MARKER"), "fixture check: tampered bytes reached the file");
  assert.equal(JSON.stringify(readDecisionTraces({ dir: traceDir, now: START })).includes("TRACE_PRIVATE_MARKER"), false);
});

test("sanitizer accepts only known diagnostic codes and nanoid-shaped memory ids", () => {
  const traceDir = join(dir, "allowlist");
  const base = { dir: traceDir, repoId: REPO_A, correlationId: CORR, now: START };

  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "user_supplied_stage", outcome: "emitted" }, base),
    false,
  );
  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "get_context", outcome: "user_supplied_outcome" }, base),
    false,
  );
  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "proposal_capture", outcome: "emitted" }, base),
    false,
  );
  assert.equal(existsSync(traceFilePath(traceDir)), false, "rejected events create no trace file");

  assert.equal(
    recordDecisionTrace(
      {
        kind: "recall",
        stage: "get_context",
        outcome: "emitted",
        reason: "user_supplied_reason",
        event: "UserSuppliedEvent",
        counts: { candidates: 1, user_supplied_key: 2 },
        selectedIds: [
          safeId("k"),
          "user-supplied-identifier",
          "path/with/slash",
          "user@example.com",
          "A".repeat(64),
        ],
        rejectionReasons: { tag_filter: 2, user_supplied_rejection: 1 },
      },
      base,
    ),
    true,
  );
  const [event] = readDecisionTraces({ dir: traceDir, now: START });
  assert.ok(event);
  assert.equal(event.reason, undefined);
  assert.equal(event.event, undefined);
  assert.deepEqual(event.counts, { candidates: 1 });
  assert.deepEqual(event.selectedIds, [safeId("k")]);
  assert.deepEqual(event.rejectionReasons, { tag_filter: 2 });

  const path = traceFilePath(traceDir);
  writeFileSync(
    path,
    [
      readFileSync(path, "utf8").trim(),
      JSON.stringify(mkEvent({ id: "cccccccccccc", stage: "user_supplied_stage" })),
      JSON.stringify(mkEvent({ id: "dddddddddddd", outcome: "user_supplied_outcome" })),
    ].join("\n") + "\n",
  );
  const events = readDecisionTraces({ dir: traceDir, now: START });
  assert.equal(events.length, 1, "tampered unknown codes are dropped on read");
  assert.equal(events[0].id, event.id);
});

test("retention, event count and file size stay bounded", () => {
  const traceDir = join(dir, "retention");
  mkdirSync(traceDir, { recursive: true });
  const old = mkEvent({ id: "000000000001", at: START - DECISION_TRACE_RETENTION_SECONDS - 1, stage: "startup_context" });
  const fresh = mkEvent({ id: "000000000002", at: START - 10, stage: "first_prompt_recall" });
  const future = mkEvent({ id: "000000000003", at: START + 1000, stage: "later_prompt_recall" });
  writeFileSync(
    traceFilePath(traceDir),
    [JSON.stringify(old), "{not json", JSON.stringify(fresh), JSON.stringify(future)].join("\n") + "\n",
  );
  const retained = readDecisionTraces({ dir: traceDir, now: START });
  assert.deepEqual(retained.map((event) => event.id), ["000000000002"]);

  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "get_context", outcome: "emitted" }, { dir: traceDir, repoId: REPO_A, correlationId: CORR, now: START }),
    true,
  );
  assert.deepEqual(traceLines(traceDir).map((event) => event.stage), ["first_prompt_recall", "get_context"]);

  const manyDir = join(dir, "many");
  mkdirSync(manyDir, { recursive: true });
  const many = Array.from({ length: DECISION_TRACE_MAX_EVENTS }, (_, i) =>
    JSON.stringify(mkEvent({ id: hexId(i), at: START, stage: "startup_context" })),
  );
  writeFileSync(traceFilePath(manyDir), `${many.join("\n")}\n`);
  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "get_context", outcome: "emitted" }, { dir: manyDir, repoId: REPO_A, correlationId: CORR, now: START }),
    true,
  );
  const boundedEvents = traceLines(manyDir);
  assert.equal(boundedEvents.length, DECISION_TRACE_MAX_EVENTS);
  assert.notEqual(boundedEvents[0].id, hexId(0));
  assert.equal(boundedEvents.at(-1)?.stage, "get_context");
  assert.deepEqual(readDecisionTraces({ dir: manyDir, now: START, limit: 500 }).map((event) => event.id).at(-1), boundedEvents.at(-1)?.id);

  const bytesDir = join(dir, "bytes");
  mkdirSync(bytesDir, { recursive: true });
  const bigIds = Array.from({ length: 20 }, (_, j) => safeId(`b${j}`));
  const big = Array.from({ length: 400 }, (_, i) =>
    JSON.stringify(mkEvent({ id: hexId(i), at: START, stage: "startup_context", rejectedIds: bigIds })),
  );
  writeFileSync(traceFilePath(bytesDir), `${big.join("\n")}\n`);
  assert.ok(lstatSync(traceFilePath(bytesDir)).size > DECISION_TRACE_MAX_FILE_BYTES);
  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "get_context", outcome: "emitted" }, { dir: bytesDir, repoId: REPO_A, correlationId: CORR, now: START }),
    true,
  );
  assert.ok(lstatSync(traceFilePath(bytesDir)).size <= DECISION_TRACE_MAX_FILE_BYTES);
  assert.equal(traceLines(bytesDir).at(-1)?.stage, "get_context");
});

test("unsafe trace targets fail open, symlinks are refused and stale locks are broken", () => {
  const notDir = join(dir, "not-a-dir");
  writeFileSync(notDir, "regular file");
  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "get_context", outcome: "emitted" }, { dir: notDir, repoId: REPO_A, correlationId: CORR, now: START }),
    false,
  );
  assert.deepEqual(readDecisionTraces({ dir: notDir, now: START }), []);

  const traceDir = join(dir, "traces");
  mkdirSync(traceDir, { recursive: true });
  const victim = join(dir, "victim.txt");
  writeFileSync(victim, "keep me");
  symlinkSync(victim, traceFilePath(traceDir));
  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "get_context", outcome: "emitted" }, { dir: traceDir, repoId: REPO_A, correlationId: CORR, now: START }),
    false,
  );
  assert.equal(readFileSync(victim, "utf8"), "keep me");
  assert.deepEqual(readDecisionTraces({ dir: traceDir, now: START }), []);
  assert.deepEqual(clearDecisionTraces({ dir: traceDir, all: true, now: START }), { ok: false, removed: 0, remaining: 0 });

  const linkDir = join(dir, "link-dir");
  const realDir = join(dir, "real-dir");
  mkdirSync(realDir);
  symlinkSync(realDir, linkDir);
  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "get_context", outcome: "emitted" }, { dir: linkDir, repoId: REPO_A, correlationId: CORR, now: START }),
    false,
  );
  assert.equal(existsSync(join(realDir, "events.jsonl")), false);

  const fileTarget = join(dir, "file-target");
  mkdirSync(fileTarget, { recursive: true });
  mkdirSync(traceFilePath(fileTarget));
  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "get_context", outcome: "emitted" }, { dir: fileTarget, repoId: REPO_A, correlationId: CORR, now: START }),
    false,
  );

  const staleDir = join(dir, "stale");
  mkdirSync(staleDir, { recursive: true });
  const lock = `${traceFilePath(staleDir)}.lock`;
  writeFileSync(lock, "");
  const old = (Date.now() - 10_000) / 1000;
  utimesSync(lock, old, old);
  assert.equal(
    recordDecisionTrace({ kind: "recall", stage: "startup_context", outcome: "emitted" }, { dir: staleDir, repoId: REPO_A, correlationId: CORR, now: START }),
    true,
  );
  assert.equal(existsSync(lock), false);
  assert.equal(traceLines(staleDir).length, 1);
});

test("FOSSEL_TRACE_DIR overrides only the default trace directory", () => {
  const custom = join(dir, "custom-traces");
  const previous = process.env.FOSSEL_TRACE_DIR;
  try {
    delete process.env.FOSSEL_TRACE_DIR;
    assert.equal(defaultTraceDir(), join(homedir(), ".fossel", "traces"));
    process.env.FOSSEL_TRACE_DIR = custom;
    assert.equal(defaultTraceDir(), custom);
  } finally {
    if (previous === undefined) delete process.env.FOSSEL_TRACE_DIR;
    else process.env.FOSSEL_TRACE_DIR = previous;
  }
});

test("concurrent processes serialize trace writes without loss or corruption", { timeout: 60_000 }, async () => {
  const traceDir = join(dir, "concurrent");
  const worker = join(dir, "worker.ts");
  writeFileSync(
    worker,
    [
      'import { pathToFileURL } from "node:url";',
      "const [modulePath, targetDir, repoId, correlationId] = process.argv.slice(2);",
      "(async () => {",
      '  const mod = await import(pathToFileURL(modulePath).href);',
      "  for (let i = 0; i < 5; i += 1) {",
      '    if (!mod.recordDecisionTrace({ kind: "recall", stage: "get_context", outcome: "emitted", counts: { selected: i } }, { dir: targetDir, repoId, correlationId, now: Math.floor(Date.now() / 1000) })) process.exit(1);',
      "  }",
      "})().catch((error) => { console.error(error); process.exit(1); });",
    ].join("\n"),
  );
  const workers = Array.from({ length: 4 }, (_, i) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [tsxCli, worker, MODULE, traceDir, REPO_A, CORR], {
        env: cleanEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += String(chunk)));
      child.on("error", reject);
      child.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`worker ${i} exited ${code}: ${stderr}`));
      });
    }),
  );
  await Promise.all(workers);
  const events = readDecisionTraces({ dir: traceDir, limit: 500 });
  assert.equal(events.length, 20);
  assert.equal(new Set(events.map((event) => event.id)).size, 20);
  assert.equal(events.every((event) => event.stage === "get_context" && event.correlationId === CORR), true);
  assert.equal(existsSync(`${traceFilePath(traceDir)}.lock`), false);
});

// #321: on Windows, creating the lock while a just-removed one is still
// delete-pending fails with EPERM instead of EEXIST. That is contention and must
// wait within the lock deadline; elsewhere EPERM is a real error and fails fast.
function withLockOpenFailures(code: string, failures: number, platform: NodeJS.Platform, fn: () => void): number {
  const realOpenSync = fs.openSync;
  const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let lockOpens = 0;
  fs.openSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path).endsWith(".lock")) {
      lockOpens += 1;
      if (lockOpens <= failures) throw Object.assign(new Error(`synthetic ${code}`), { code });
    }
    return (realOpenSync as (...args: unknown[]) => number)(path, ...rest);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
  try {
    fn();
  } finally {
    Object.defineProperty(process, "platform", realPlatform);
    fs.openSync = realOpenSync;
    syncBuiltinESMExports();
  }
  return lockOpens;
}

test("a Windows delete-pending lock (EPERM) is waited out, not treated as a failed write", () => {
  const traceDir = join(dir, "eperm-win32");
  let written = false;
  const opens = withLockOpenFailures("EPERM", 3, "win32", () => {
    written = recordDecisionTrace(
      { kind: "recall", stage: "get_context", outcome: "emitted" },
      { dir: traceDir, repoId: REPO_A, correlationId: CORR },
    );
  });
  assert.equal(written, true, "the write succeeds once the lock can be created");
  assert.equal(opens, 4, "three contended attempts, then the successful one");
  assert.equal(readDecisionTraces({ dir: traceDir, limit: 10 }).length, 1);
  assert.equal(existsSync(`${traceFilePath(traceDir)}.lock`), false);
});

test("outside Windows a lock EPERM is a real permission error and fails fast", () => {
  const traceDir = join(dir, "eperm-posix");
  let written = true;
  const started = Date.now();
  const opens = withLockOpenFailures("EPERM", Number.POSITIVE_INFINITY, "linux", () => {
    written = recordDecisionTrace(
      { kind: "recall", stage: "get_context", outcome: "emitted" },
      { dir: traceDir, repoId: REPO_A, correlationId: CORR },
    );
  });
  assert.equal(written, false);
  assert.equal(opens, 1, "no retry on a non-contention error");
  assert.ok(Date.now() - started < 1000, "does not wait for the lock deadline");
});

// --- selection, gate and hook instrumentation -------------------------------

test("context selection traces counts and rejection reasons without changing ranking", () => {
  const repo = "owner/repo";
  insertMemory(db.db, repo, "Pinned webhook retry convention alpha", { pinned: true, updatedAt: 100, tags: ["ops"] });
  insertMemory(db.db, repo, "Pinned webhook retry convention beta", { pinned: true, updatedAt: 90, tags: ["other"] });
  insertMemory(db.db, repo, "Webhook retries are idempotent", { updatedAt: 300, tags: ["ops"] });
  insertMemory(db.db, repo, "Webhook retries are idempotent", { updatedAt: 310, tags: ["ops"] });
  insertMemory(db.db, repo, "Unrelated zebra note", { updatedAt: 50, tags: [] });

  const plain = fetchRepoContextWithRefs(db.db, repo, 10, "webhook", { recordAccess: false }).rows;
  const trace = createContextTraceStats();
  const traced = fetchRepoContextWithRefs(db.db, repo, 10, "webhook", { recordAccess: false, trace }).rows;
  assert.deepEqual(traced.map((row) => [row.row_id, row.id, row.note]), plain.map((row) => [row.row_id, row.id, row.note]));
  assert.deepEqual(trace.selectedIds, traced.map((row) => row.id));
  assert.equal(trace.candidateCount >= trace.selectedIds.length, true);
  assert.ok((trace.rejectionReasons.duplicate_row_id ?? 0) >= 1, JSON.stringify(trace.rejectionReasons));
  assert.ok((trace.rejectionReasons.duplicate_note ?? 0) >= 1, JSON.stringify(trace.rejectionReasons));
  assert.equal(trace.query, true);
  assert.equal(trace.tagFilter, false);
  assert.equal(trace.sourceCounts.pinned, 2);
  assert.equal(trace.sourceCounts.fts !== undefined && trace.sourceCounts.fts >= 1, true);
  assert.ok(trace.latencyMs >= 0);

  const tagTrace = createContextTraceStats();
  const tagged = fetchRepoContextWithRefs(db.db, repo, 10, "webhook", { tags: ["ops"], recordAccess: false, trace: tagTrace }).rows;
  assert.equal(tagTrace.tagFilter, true);
  assert.ok((tagTrace.rejectionReasons.tag_filter ?? 0) >= 1, JSON.stringify(tagTrace.rejectionReasons));
  assert.equal(tagged.every((row) => row.tags.includes("ops")), true);

  const limitRepo = "owner/limit";
  insertMemory(db.db, limitRepo, "Pinned unrelated rule", { pinned: true, updatedAt: 110 });
  insertMemory(db.db, limitRepo, "Zephyr runbook alpha", { updatedAt: 100 });
  insertMemory(db.db, limitRepo, "Zephyr runbook beta", { updatedAt: 90 });
  insertMemory(db.db, limitRepo, "Zephyr runbook gamma", { updatedAt: 80 });
  insertMemory(db.db, limitRepo, "Zephyr runbook delta", { updatedAt: 70 });
  const limitTrace = createContextTraceStats();
  const limited = fetchRepoContextWithRefs(db.db, limitRepo, 2, "zephyr", { recordAccess: false, trace: limitTrace }).rows;
  assert.equal(limited.length, 2);
  assert.ok((limitTrace.rejectionReasons.selection_limit ?? 0) >= 1, JSON.stringify(limitTrace.rejectionReasons));
  assert.equal(limitTrace.selectedIds.length, 2);
  assert.equal(limitTrace.query, true);
});

test("first-prompt and later-prompt gates trace selection, rejection, dedupe and limit reasons", () => {
  const gateRowId = (index: number) => safeId(`g${index}`);
  const rows = [
    contextRow(1, gateRowId(1), "quokka zephyr lattice runbook alpha"),
    contextRow(2, gateRowId(2), "quokka zephyr lattice runbook beta"),
    contextRow(3, gateRowId(3), "quokka zephyr lattice runbook gamma"),
    contextRow(4, gateRowId(4), "quokka zephyr lattice runbook delta"),
    contextRow(5, gateRowId(5), "quokka zephyr lattice runbook shown"),
    contextRow(6, gateRowId(6), "quokka alone note"),
  ];
  const prompt = "How do quokka workers use the zephyr lattice runbook?";
  const plain = selectTopicRecallRows(prompt, rows, [5]);
  const gate = createRecallGateTrace();
  const traced = selectTopicRecallRows(prompt, rows, [5], gate);
  assert.deepEqual(traced.map((row) => row.id), plain.map((row) => row.id));
  assert.deepEqual(gate.selectedIds, plain.map((row) => row.id));
  assert.equal(gate.reason, "eligible");
  assert.equal(gate.requiredTerms, 2);
  assert.equal(gate.promptTermCount > 0, true);
  assert.equal(gate.candidateCount, rows.length);
  assert.equal(gate.eligibleCount, 4);
  assert.ok((gate.rejectionReasons.already_shown ?? 0) >= 1);
  assert.ok((gate.rejectionReasons.below_relevance_gate ?? 0) >= 1);
  assert.ok((gate.rejectionReasons.selection_limit ?? 0) >= 1);
  assert.ok(gate.rejectedIds.includes(gateRowId(5)) && gate.rejectedIds.includes(gateRowId(6)));

  const insufficient = createRecallGateTrace();
  assert.deepEqual(selectTopicRecallRows("quokka", rows, [], insufficient), []);
  assert.equal(insufficient.reason, "insufficient_prompt_terms");
  assert.deepEqual(insufficient.rejectionReasons, { insufficient_prompt_terms: rows.length });

  const none = createRecallGateTrace();
  assert.deepEqual(selectTopicRecallRows(prompt, [], [], none), []);
  assert.equal(none.reason, "no_candidates");

  const first = createRecallGateTrace();
  const selected = selectFirstPromptRows(prompt, rows, first);
  assert.deepEqual(selected.map((row) => row.id), [
    gateRowId(1),
    gateRowId(2),
    gateRowId(3),
    gateRowId(4),
    gateRowId(5),
  ]);
  assert.equal(first.reason, "eligible");
  assert.deepEqual(first.rejectionReasons, { below_relevance_gate: 1 });

  const firstMiss = createRecallGateTrace();
  assert.deepEqual(selectFirstPromptRows(prompt, [rows[5]], firstMiss), []);
  assert.equal(firstMiss.reason, "below_relevance_gate");
  assert.deepEqual(firstMiss.rejectionReasons, { below_relevance_gate: 1 });
});

test("enabled hooks trace recall emission, dedupe and delivery without storing raw text", () => {
  const repo = join(dir, "app");
  mkdirSync(repo);
  writeConfig(repo, { decisionTraces: true });
  const note = "Quokka workers use the zephyr lattice runbook TRACE_NOTE_SECRET.";
  const inserted = insertMemory(db.db, repoKey(repo, cleanEnv()), note, { type: "convention" });
  const stableId = assignStableId(inserted, safeId("hook"));
  const traceDir = join(dir, "traces");
  const stateDir = join(dir, "state");

  const startup = runHook({
    eventArg: "claude:SessionStart",
    payload: { session_id: "start", cwd: repo, hook_event_name: "SessionStart", source: "startup" },
    db: db.db,
    stateDir,
    traceDir,
    now: START,
    env: {},
    updateNotice: { statePath: join(dir, "version.json") },
  });
  assert.match(startup ?? "", /TRACE_NOTE_SECRET/);

  const prompt = "How do quokka workers use the zephyr lattice runbook?";
  const output = runHook({
    eventArg: "claude:UserPromptSubmit",
    payload: { session_id: "prompt", cwd: repo, hook_event_name: "UserPromptSubmit", prompt },
    db: db.db,
    stateDir,
    traceDir,
    now: START + 1,
    env: {},
    updateNotice: { statePath: join(dir, "version.json") },
  });
  assert.match(output ?? "", /TRACE_NOTE_SECRET/);

  const events = readDecisionTraces({ dir: traceDir, now: START + 2 });
  const startupEvent = events.find((event) => event.stage === "startup_context");
  assert.ok(startupEvent);
  assert.equal(startupEvent.kind, "recall");
  assert.equal(startupEvent.outcome, "emitted");
  assert.equal(startupEvent.client, "claude");
  assert.equal(startupEvent.delivery?.status, "emitted_unverified");
  assert.equal(startupEvent.delivery?.clientDeliveryObserved, false);
  assert.deepEqual(startupEvent.selectedIds, [stableId]);
  assert.deepEqual(startupEvent.emittedIds, [stableId]);

  const recall = events.find((event) => event.stage === "first_prompt_recall");
  assert.ok(recall);
  assert.equal(recall.outcome, "emitted");
  assert.equal(recall.client, "claude");
  assert.equal(recall.event, "UserPromptSubmit");
  assert.equal(recall.delivery?.status, "emitted_unverified");
  assert.equal(recall.delivery?.clientDeliveryObserved, false);
  assert.deepEqual(recall.selectedIds, [stableId]);
  assert.deepEqual(recall.emittedIds, [stableId]);
  assert.equal(recall.counts?.query, 1);
  assert.equal(recall.counts?.search_only, 1);
  assert.ok((recall.counts?.candidates ?? 0) >= 1);
  assert.ok(recall.latencyMs !== undefined && recall.latencyMs >= 0);

  const raw = readFileSync(traceFilePath(traceDir), "utf8");
  assert.equal(raw.includes("TRACE_NOTE_SECRET"), false);
  assert.equal(raw.includes("How do quokka workers"), false);
  assert.equal(raw.includes(repo), false, "filesystem paths are never stored");
  assert.equal(raw.includes(stableId), true, "safe memory identifiers are stored");
});

test("disabled hooks write no traces and trace storage failures fail open silently", () => {
  const repo = join(dir, "app");
  mkdirSync(repo);
  const note = "Disabled traces still return quokka zephyr lattice memory DISABLED_OK.";
  insertMemory(db.db, repoKey(repo, cleanEnv()), note);
  const disabledTraceDir = join(dir, "disabled-traces");
  const disabled = runHook({
    eventArg: "claude:UserPromptSubmit",
    payload: { session_id: "off", cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "How do quokka workers use the zephyr lattice runbook?" },
    db: db.db,
    stateDir: join(dir, "state-off"),
    traceDir: disabledTraceDir,
    now: START,
    env: {},
    updateNotice: { statePath: join(dir, "version.json") },
  });
  assert.match(disabled ?? "", /DISABLED_OK/);
  assert.equal(existsSync(disabledTraceDir), false);
  assert.equal(existsSync(traceFilePath(disabledTraceDir)), false);

  writeConfig(repo, { decisionTraces: true });
  const blocker = join(dir, "trace-blocker");
  writeFileSync(blocker, "regular file");
  const failOpen = runHook({
    eventArg: "claude:UserPromptSubmit",
    payload: { session_id: "fail-open", cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "How do quokka workers use the zephyr lattice runbook?" },
    db: db.db,
    stateDir: join(dir, "state-fail-open"),
    traceDir: blocker,
    now: START,
    env: {},
    updateNotice: { statePath: join(dir, "version.json") },
  });
  assert.match(failOpen ?? "", /DISABLED_OK/);
  assert.equal(readFileSync(blocker, "utf8"), "regular file");

  // With topic recall on, a state save failure is reported honestly as not
  // emitted and still fails open.
  writeConfig(repo, { decisionTraces: true, topicRecall: true });
  const stateBlocker = join(dir, "state-blocker");
  writeFileSync(stateBlocker, "regular file");
  const stateFailTraceDir = join(dir, "state-fail-traces");
  const stateFail = runHook({
    eventArg: "claude:UserPromptSubmit",
    payload: { session_id: "state-fail", cwd: repo, hook_event_name: "UserPromptSubmit", prompt: "How do quokka workers use the zephyr lattice runbook?" },
    db: db.db,
    stateDir: join(stateBlocker, "sub"),
    traceDir: stateFailTraceDir,
    now: START,
    env: {},
    updateNotice: { statePath: join(dir, "version.json") },
  });
  assert.equal(stateFail, null);
  const stateEvents = readDecisionTraces({ dir: stateFailTraceDir, now: START + 1 });
  const failed = stateEvents.find((event) => event.stage === "first_prompt_recall");
  assert.ok(failed);
  assert.equal(failed.outcome, "not_emitted");
  assert.equal(failed.reason, "state_save_failed");
  assert.equal(failed.delivery?.status, "not_emitted");
  assert.equal(failed.delivery?.clientDeliveryObserved, false);
});

test("policy and capture decisions are traced with outcomes and reasons", () => {
  const repo = join(dir, "app");
  mkdirSync(repo);
  const traceDir = join(dir, "traces");
  const stateDir = join(dir, "state");
  const versionState = { statePath: join(dir, "version.json") };

  // Read-only policy blocks capture at both layers.
  writeConfig(repo, { decisionTraces: true, captureProposals: true, captureHandoffs: true, writePolicy: "read-only" });
  const message = [
    fence("fossel-memory", { note: "Read-only proposal READONLY_PROPOSAL." }),
    fence("fossel-handoff", { goal: "Read-only goal", state: "state", next: "next" }),
  ].join("\n\n");
  runHook({
    eventArg: "claude:Stop",
    payload: { session_id: "readonly", cwd: repo, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: message },
    db: db.db,
    stateDir,
    traceDir,
    now: START,
    env: {},
    updateNotice: versionState,
  });
  let events = readDecisionTraces({ dir: traceDir, now: START + 1 });
  const policy = events.find((event) => event.kind === "policy" && event.stage === "write_policy");
  assert.ok(policy);
  assert.equal(policy.outcome, "read_only");
  assert.equal(policy.reason, "all_writes_refused");
  assert.equal(policy.counts?.proposals_allowed, 0);
  assert.equal(policy.counts?.handoff_allowed, 0);
  assert.equal(events.filter((event) => event.kind === "capture" && event.outcome === "skipped" && event.reason === "write_policy_denied").length, 2);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM memory_proposals").get()!.n, 0);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM repo_handoffs").get() as { n: number }).n, 0);

  // Direct policy captures a proposal and a handoff.
  const directRepo = join(dir, "direct");
  mkdirSync(directRepo);
  writeConfig(directRepo, { decisionTraces: true, captureProposals: true, captureHandoffs: true });
  const directTraceDir = join(dir, "direct-traces");
  const directState = join(dir, "direct-state");
  runHook({
    eventArg: "claude:SessionStart",
    payload: { session_id: "direct", cwd: directRepo, hook_event_name: "SessionStart", source: "startup" },
    db: db.db,
    stateDir: directState,
    traceDir: directTraceDir,
    now: START,
    env: {},
    updateNotice: versionState,
  });
  runHook({
    eventArg: "claude:Stop",
    payload: {
      session_id: "direct",
      cwd: directRepo,
      hook_event_name: "Stop",
      stop_hook_active: false,
      last_assistant_message: [
        fence("fossel-memory", { note: "Direct capture proposal DIRECT_PROPOSAL_NOTE." }),
        fence("fossel-handoff", { goal: "Direct goal", state: "Direct state", next: "Direct next" }),
      ].join("\n\n"),
    },
    db: db.db,
    stateDir: directState,
    traceDir: directTraceDir,
    now: START + 2,
    env: {},
    updateNotice: versionState,
  });
  events = readDecisionTraces({ dir: directTraceDir, now: START + 3 });
  const proposal = events.find((event) => event.kind === "capture" && event.stage === "proposal_capture");
  assert.ok(proposal);
  assert.equal(proposal.outcome, "stored");
  assert.equal(proposal.reason, "queued_for_review");
  const handoff = events.find((event) => event.kind === "capture" && event.stage === "handoff_capture");
  assert.ok(handoff);
  assert.equal(handoff.outcome, "saved");
  assert.equal(handoff.reason, "created");
  const raw = readFileSync(traceFilePath(directTraceDir), "utf8");
  assert.equal(raw.includes("DIRECT_PROPOSAL_NOTE"), false);
  assert.equal(raw.includes("Direct state"), false);
});

test("Cursor queue to delivery shares one correlation id and clears pending correlation", () => {
  const repo = join(dir, "app");
  mkdirSync(repo);
  writeConfig(repo, { decisionTraces: true });
  const note = "Cursor quokka zephyr lattice runbook CURSOR_TRACE_NOTE.";
  const inserted = insertMemory(db.db, repoKey(repo, cleanEnv()), note);
  const stableId = assignStableId(inserted, safeId("cursor"));
  const traceDir = join(dir, "cursor-traces");
  const stateDir = join(dir, "cursor-state");
  const versionState = { statePath: join(dir, "version.json") };
  const base = {
    conversation_id: "conv-trace",
    generation_id: "gen-1",
    model: "synthetic-model",
    cursor_version: "1.0.0",
    workspace_roots: [repo],
    cwd: repo,
    user_email: "fixture@example.invalid",
  };
  const queued = runHook({
    eventArg: "cursor:beforeSubmitPrompt",
    payload: {
      ...base,
      hook_event_name: "beforeSubmitPrompt",
      prompt: "How do quokka workers use the zephyr lattice runbook?",
      attachments: [],
    },
    db: db.db,
    stateDir,
    traceDir,
    now: START,
    env: {},
    updateNotice: versionState,
  });
  assert.equal(queued, null);
  const queueEvents = readDecisionTraces({ dir: traceDir, now: START + 1 });
  const queueEvent = queueEvents.find((event) => event.stage === "cursor_prompt_queue");
  assert.ok(queueEvent);
  assert.equal(queueEvent.outcome, "queued");
  assert.equal(queueEvent.reason, "first_prompt");
  assert.equal(queueEvent.delivery?.status, "not_applicable");
  const correlationId = queueEvent.correlationId;

  const delivered = runHook({
    eventArg: "cursor:postToolUse",
    payload: {
      ...base,
      hook_event_name: "postToolUse",
      tool_name: "read_file",
      tool_input: {},
      tool_output: "ok",
      tool_use_id: "tu-1",
      duration: 5,
    },
    db: db.db,
    stateDir,
    traceDir,
    now: START + 2,
    env: {},
    updateNotice: versionState,
  });
  assert.match(delivered ?? "", /CURSOR_TRACE_NOTE/);
  const events = readDecisionTraces({ dir: traceDir, now: START + 3 });
  const recall = events.find((event) => event.stage === "first_prompt_recall");
  assert.ok(recall);
  assert.equal(recall.correlationId, correlationId);
  assert.equal(recall.outcome, "emitted");
  assert.equal(recall.delivery?.status, "emitted_unverified");
  assert.equal(recall.delivery?.clientDeliveryObserved, false);
  assert.deepEqual(recall.emittedIds, [stableId]);

  const stateFiles = readFileSync(
    join(stateDir, readdirSync(stateDir).find((name) => name.endsWith(".json"))!),
    "utf8",
  );
  const state = JSON.parse(stateFiles) as Record<string, unknown>;
  assert.equal("pendingTraceCorrelationId" in state, false);
});

test("get_context traces selection with mcp delivery status and unchanged output", { timeout: 60_000 }, async () => {
  const repo = join(dir, "app");
  mkdirSync(repo);
  const git = spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo, encoding: "utf8", env: cleanEnv() });
  assert.equal(git.status, 0, git.stderr);
  writeConfig(repo, { decisionTraces: true });
  const note = "Quokka workers use the zephyr lattice runbook GET_CONTEXT_TRACE_NOTE.";
  const inserted = insertMemory(db.db, repoKey(repo, cleanEnv()), note);
  const stableId = assignStableId(inserted, safeId("ctx"));
  const crossNote = "Platypus workers use the other runbook CROSS_REPO_TRACE_NOTE.";
  const crossInserted = insertMemory(db.db, "github.com/other/repo", crossNote);
  const crossStableId = assignStableId(crossInserted, safeId("cross"));
  const traceDir = join(dir, "mcp-traces");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, SERVER],
    cwd: repo,
    stderr: "pipe",
    env: {
      ...cleanEnv(),
      HOME: dir,
      USERPROFILE: dir,
      FOSSEL_DB_PATH: db.path,
      FOSSEL_WORKSPACE: repo,
      FOSSEL_TRACE_DIR: traceDir,
      FOSSEL_NO_UPDATE_NOTICE: "1",
    } as Record<string, string>,
  });
  const client = new Client({ name: "decision-traces-mcp", version: "1.0.0" });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: "get_context", arguments: { query: "quokka zephyr lattice", limit: 5 } });
    const text = ((result.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
    assert.match(text, /GET_CONTEXT_TRACE_NOTE/);
    assert.equal(result.isError, undefined);

    const crossResult = await client.callTool({
      name: "get_context",
      arguments: { repo: "github.com/other/repo", query: "platypus", limit: 5 },
    });
    const crossText = ((crossResult.content ?? []) as Array<{ text?: string }>).map((part) => part.text ?? "").join("\n");
    assert.match(crossText, /CROSS_REPO_TRACE_NOTE/);
    assert.equal(crossResult.isError, undefined);
  } finally {
    await client.close();
  }
  const repoId = traceRepoId(repo);
  const events = readDecisionTraces({ dir: traceDir, repoId, now: Math.floor(Date.now() / 1000) + 5 });
  const recalls = events.filter((event) => event.stage === "get_context");
  assert.equal(recalls.length, 1, "explicit cross-repository reads are not traced under the workspace repo");
  const recall = recalls[0];
  assert.ok(recall);
  assert.equal(recall.kind, "recall");
  assert.equal(recall.outcome, "emitted");
  assert.equal(recall.client, "mcp");
  assert.equal(recall.event, "get_context");
  assert.equal(recall.delivery?.status, "emitted_unverified");
  assert.equal(recall.delivery?.clientDeliveryObserved, false);
  assert.deepEqual(recall.selectedIds, [stableId]);
  assert.deepEqual(recall.emittedIds, [stableId]);
  assert.equal(recall.counts?.query, 1);
  assert.equal(recall.counts?.result_count, 1);
  assert.equal(recall.counts?.limit, 5);
  assert.ok((recall.counts?.fts ?? 0) >= 1);
  assert.ok(recall.latencyMs !== undefined && recall.latencyMs >= 0);
  const raw = readFileSync(traceFilePath(traceDir), "utf8");
  assert.equal(raw.includes("GET_CONTEXT_TRACE_NOTE"), false);
  assert.equal(raw.includes(repo), false);
  assert.equal(raw.includes(crossStableId), false);
  assert.equal(raw.includes("CROSS_REPO_TRACE_NOTE"), false);
  assert.equal(raw.includes("github.com/other/repo"), false);
});

// --- CLI --------------------------------------------------------------------

function cli(cwd: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [tsxCli, CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...cleanEnv(), HOME: dir, USERPROFILE: dir, FOSSEL_NO_UPDATE_NOTICE: "1", ...env },
  });
}

test("CLI argument checks accept traces show/clear options and reject invalid combinations", () => {
  assert.deepEqual(checkCommandArgs("traces", ["show"]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("traces", ["clear", "--all"]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("traces", ["show", "--limit", "5", "--correlation", CORR]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("traces", ["--limit=5"]), { ok: true, help: false });
  assert.deepEqual(checkCommandArgs("traces", ["--help"]), { ok: true, help: true });
  assert.deepEqual(checkCommandArgs("init", ["--decision-traces"]), { ok: true, help: false });
  const rejected: Array<[string[], RegExp]> = [
    [["show", "--limit", "0"], /--limit must be between 1 and 500/],
    [["show", "--limit", "501"], /--limit must be between 1 and 500/],
    [["show", "--limit", "x"], /--limit needs a positive integer/],
    [["show", "--correlation", "ABC"], /12-character lowercase hex/],
    [["clear", "--correlation", CORR], /apply to `traces show` only/],
    [["clear", "--limit", "5"], /apply to `traces show` only/],
    [["bogus"], /Unknown traces action/],
    [["show", "extra"], /Unknown option for traces|Unexpected argument/],
    [["--bogus"], /Unknown option for traces/],
  ];
  for (const [args, message] of rejected) {
    const result = checkCommandArgs("traces", args);
    assert.equal(result.ok, false, args.join(" "));
    if (!result.ok) assert.match(result.message, message);
  }
});

test("init --decision-traces opts in, doctor reports it, and --agentic does not enable it", () => {
  const project = join(dir, "proj");
  mkdirSync(project);
  const dbPath = join(dir, "cli.db");
  const env = { FOSSEL_DB_PATH: dbPath, FOSSEL_TRACE_DIR: join(dir, "cli-traces") };
  const doctorOff = cli(project, ["doctor"], env);
  assert.equal(doctorOff.status, 0, doctorOff.stderr);
  assert.match(doctorOff.stdout, /Decision traces: disabled/);

  const initOff = cli(project, ["init", "--decision-traces", "--no-dedupe", "--no-mcp"], env);
  assert.equal(initOff.status, 0, initOff.stderr);
  assert.match(initOff.stdout, /Enabled decision traces/);
  assert.match(initOff.stdout, /nothing is sent over the network/);
  assert.deepEqual(JSON.parse(readFileSync(join(project, ".fossel", "config.json"), "utf8")).decisionTraces, true);
  const doctorOn = cli(project, ["doctor"], env);
  assert.equal(doctorOn.status, 0, doctorOn.stderr);
  assert.match(doctorOn.stdout, /Decision traces: enabled/);

  const again = cli(project, ["init", "--decision-traces", "--no-dedupe", "--no-mcp"], env);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Decision traces are already enabled/);

  const agentic = join(dir, "agentic");
  mkdirSync(agentic);
  const initAgentic = cli(agentic, ["init", "--agentic", "--no-dedupe", "--no-mcp"], env);
  assert.equal(initAgentic.status, 0, initAgentic.stderr);
  assert.match(initAgentic.stdout, /decisionTraces is not enabled by --agentic/);
  const agenticConfig = JSON.parse(readFileSync(join(agentic, ".fossel", "config.json"), "utf8")) as Record<string, unknown>;
  assert.equal(agenticConfig.captureProposals, true);
  assert.equal("decisionTraces" in agenticConfig, false);
});

test("traces show and clear are repository-scoped, filterable, read-only and never open the database", () => {
  const project = join(dir, "proj");
  const other = join(dir, "other");
  mkdirSync(project);
  mkdirSync(other);
  const traceDir = join(dir, "cli-traces");
  const projectRepo = traceRepoId(project);
  const otherRepo = traceRepoId(other);
  const now = Math.floor(Date.now() / 1000);
  recordDecisionTrace(
    { kind: "recall", stage: "get_context", outcome: "emitted", delivery: { status: "emitted_unverified" } },
    { dir: traceDir, repoId: projectRepo, correlationId: "111111111111", now },
  );
  recordDecisionTrace(
    { kind: "capture", stage: "proposal_capture", outcome: "stored", reason: "queued_for_review" },
    { dir: traceDir, repoId: projectRepo, correlationId: CORR, now: now + 1 },
  );
  recordDecisionTrace(
    { kind: "policy", stage: "write_policy", outcome: "reviewed", reason: "direct_writes_refused" },
    { dir: traceDir, repoId: otherRepo, correlationId: "222222222222", now: now + 2 },
  );
  const neverDb = join(dir, "never-created.db");
  const env = { FOSSEL_DB_PATH: neverDb, FOSSEL_TRACE_DIR: traceDir };

  const scoped = cli(project, ["traces", "show"], env);
  assert.equal(scoped.status, 0, scoped.stderr);
  assert.match(scoped.stdout, /get_context/);
  assert.match(scoped.stdout, /proposal_capture/);
  assert.doesNotMatch(scoped.stdout, /write_policy/);
  assert.match(scoped.stdout, /delivery=emitted_unverified\(client_delivery_observed=false\)/);
  assert.match(scoped.stdout, /client delivery is not observed/);
  assert.equal(existsSync(neverDb), false, "traces show does not open the database");

  const all = cli(project, ["traces", "show", "--all", "--limit", "2"], env);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /write_policy/);
  assert.match(all.stdout, /proposal_capture/);
  assert.doesNotMatch(all.stdout, /get_context/);

  const correlated = cli(project, ["traces", "show", "--correlation", CORR], env);
  assert.equal(correlated.status, 0, correlated.stderr);
  assert.match(correlated.stdout, /proposal_capture/);
  assert.doesNotMatch(correlated.stdout, /get_context/);

  const cleared = cli(project, ["traces", "clear"], env);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.match(cleared.stdout, /Cleared 2 decision trace events for this repository \(1 remaining for other repositories\)\./);
  assert.equal(existsSync(neverDb), false, "traces clear does not open the database");
  assert.equal(readDecisionTraces({ dir: traceDir, now: now + 5 }).length, 1);
  assert.equal(readDecisionTraces({ dir: traceDir, now: now + 5 })[0].stage, "write_policy");

  const clearedAll = cli(project, ["traces", "clear", "--all"], env);
  assert.equal(clearedAll.status, 0, clearedAll.stderr);
  assert.match(clearedAll.stdout, /Cleared 1 decision trace event \(0 remaining\)\./);
  assert.deepEqual(readDecisionTraces({ dir: traceDir, now: now + 5 }), []);
  assert.equal(formatDecisionTraces([], { repoScoped: true })[0], "No decision traces recorded for this repository in the retention window.");

  const invalid = cli(project, ["traces", "show", "--limit", "0"], env);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--limit must be between 1 and 500/);
  const help = cli(project, ["traces", "--help"], env);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: fossel/);
});

test("traces clear fails with a clear error when trace storage is unsafe", () => {
  const project = join(dir, "proj");
  mkdirSync(project);
  const traceDir = join(dir, "unsafe-traces");
  mkdirSync(traceDir, { recursive: true });
  symlinkSync(join(dir, "victim"), traceFilePath(traceDir));
  writeFileSync(join(dir, "victim"), "keep");
  const env = { FOSSEL_DB_PATH: join(dir, "db"), FOSSEL_TRACE_DIR: traceDir };
  const cleared = cli(project, ["traces", "clear", "--all"], env);
  assert.equal(cleared.status, 1);
  assert.match(cleared.stderr, /Failed to clear decision traces/);
  assert.equal(readFileSync(join(dir, "victim"), "utf8"), "keep");
});
