/**
 * Bounded live matched coding-task comparison (#293).
 *
 * Runs two coding tasks under three conditions (no Fossel, manual MCP, agentic
 * Fossel hooks) with an installed, already-authenticated Kiro CLI. Every run gets
 * its own disposable git repo, KIRO_HOME, database and hook state. Outcomes are
 * judged by hidden node:test files copied in only after the model has stopped.
 *
 * Opt-in and never part of CI: it calls a real model and spends account credits.
 *
 *   npx tsx bench/live-matched-eval.ts <outDir> [task:condition ...]
 *
 * Environment: KIRO_EVAL_MODEL (default claude-haiku-5.5), KIRO_BIN.
 * Raw transcripts stay in <outDir>; only the sanitized summary is meant to be
 * committed.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { runMigrations } from "../src/db/migrate.js";
import { installHookConfigs } from "../src/lib/hook-config.js";
import { insertMemory } from "../tests/helpers.js";

type Condition = "none" | "manual-mcp" | "agentic";
type TaskId = "price" | "retry";

const ROOT = resolve(import.meta.dirname, "..");
const FOSSEL_CLI = join(ROOT, "dist", "cli.js");
const MODEL = process.env.KIRO_EVAL_MODEL ?? "claude-haiku-5.5";
const REPO_NAME = "shop-app";
const TIMEOUT_MS = 240_000;
const NODE = process.execPath;

interface Task {
  id: TaskId;
  prompt: string;
  /** The single convention only the stored memory carries. */
  memory: string;
  hiddenTest: string;
}

const COMMON_TAIL = " Follow this repository's conventions. Make the change directly without asking questions, then stop.";

const TASKS: Record<TaskId, Task> = {
  price: {
    id: "price",
    prompt:
      "Add a named export `formatPrice(cents)` in a new module src/price.js that turns an integer number of cents into a price display string, and add a short node:test test in test/price.test.js." +
      COMMON_TAIL,
    memory:
      "Price display convention: format prices as the ISO currency code, one space, then exactly two decimals, for example 'EUR 12.50'. Never use currency symbols. Negative amounts look like 'EUR -3.00'. The default currency is EUR.",
    hiddenTest: `import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPrice } from "../src/price.js";
test("formats whole and fractional amounts", () => {
  assert.equal(formatPrice(1250), "EUR 12.50");
  assert.equal(formatPrice(5), "EUR 0.05");
  assert.equal(formatPrice(0), "EUR 0.00");
});
test("formats negative amounts", () => {
  assert.equal(formatPrice(-300), "EUR -3.00");
});
`,
  },
  retry: {
    id: "retry",
    prompt:
      "Add a named export async `retry(fn, attempts)` in a new module src/retry.js that calls fn until it resolves or attempts calls have been made, and add a short node:test test in test/retry.test.js." +
      COMMON_TAIL,
    memory:
      "Retry helper convention: when every attempt fails, reject with a RetryExhaustedError (error.name is 'RetryExhaustedError') that carries a numeric `attempts` property and sets `cause` to the last error. The callback receives the 1-based attempt number.",
    hiddenTest: `import { test } from "node:test";
import assert from "node:assert/strict";
import { retry } from "../src/retry.js";
test("returns the first success and passes 1-based attempt numbers", async () => {
  const seen = [];
  const value = await retry(async (n) => { seen.push(n); if (n < 2) throw new Error("no"); return "ok"; }, 3);
  assert.equal(value, "ok");
  assert.deepEqual(seen, [1, 2]);
});
test("exhaustion rejects with RetryExhaustedError carrying attempts and cause", async () => {
  const last = new Error("last");
  let calls = 0;
  await assert.rejects(
    () => retry(async () => { calls += 1; throw calls === 3 ? last : new Error("earlier"); }, 3),
    (err) => err.name === "RetryExhaustedError" && err.attempts === 3 && err.cause === last,
  );
  assert.equal(calls, 3);
});
`,
  },
};

const DISTRACTORS = [
  "Source files use two-space indentation and double quotes.",
  "Tests run with node:test through npm test and live in the test directory.",
  "Commit messages follow the conventional commits format.",
  "Dates are stored as UTC ISO-8601 strings in all modules.",
  "Configuration is read from environment variables, never from committed files.",
  "Public modules use named exports only, with no default exports.",
];

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(GIT_|FOSSEL_)/i.test(key) || ["CLAUDE_PROJECT_DIR", "CLAUDECODE", "USER_PROMPT", "KIRO_HOME"].includes(key)) delete env[key];
  }
  return env;
}

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=Eval", "-c", "user.email=eval@fossel.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: cleanEnv(),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.stdout}`);
}

function makeRepo(path: string): void {
  mkdirSync(join(path, "src"), { recursive: true });
  mkdirSync(join(path, "test"), { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify({ name: REPO_NAME, private: true, type: "module", scripts: { test: "node --test test/" } }, null, 2) + "\n");
  writeFileSync(join(path, "src", "cart.js"), 'export function total(items) {\n  return items.reduce((sum, item) => sum + item.cents * item.qty, 0);\n}\n');
  writeFileSync(join(path, "test", "cart.test.js"), 'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { total } from "../src/cart.js";\ntest("total", () => {\n  assert.equal(total([{ cents: 100, qty: 2 }]), 200);\n});\n');
  git(path, "init", "-q", "-b", "main");
  git(path, "add", "-A");
  git(path, "commit", "-qm", "fixture");
}

function seedDb(dbPath: string): void {
  const db = new Database(dbPath);
  runMigrations(db);
  let t = 1_700_000_000;
  for (const note of DISTRACTORS) insertMemory(db, REPO_NAME, note, { updatedAt: (t -= 10) });
  for (const task of Object.values(TASKS)) insertMemory(db, REPO_NAME, task.memory, { tags: [task.id], updatedAt: (t -= 10) });
  db.close();
}

interface RunResult {
  task: TaskId;
  condition: Condition;
  order: number;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  hiddenTestPassed: boolean;
  hiddenTestDetail: string;
  fileCreated: boolean;
  fossilToolCalls: string[];
  deniedToolCalls: number;
  finalStatus: string;
  allToolCalls: string[];
  memoryAccessCounts: Record<string, number> | null;
  hookInvocations: number | null;
  usageMetrics: Record<string, unknown> | null;
}

function run(task: Task, condition: Condition, order: number, outDir: string, kiroBin: string): RunResult {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `fossel-eval-${task.id}-${condition}-`)));
  const repo = join(root, REPO_NAME);
  const kiroHome = join(root, "kiro-home");
  const dbPath = join(root, "memory.db");
  const stateDir = join(root, "state");
  mkdirSync(kiroHome, { recursive: true });
  makeRepo(repo);
  const fossilEnv: NodeJS.ProcessEnv = { FOSSEL_DB_PATH: dbPath, FOSSEL_HOOK_STATE_DIR: stateDir, FOSSEL_NO_UPDATE_NOTICE: "1" };

  if (condition !== "none") seedDb(dbPath);
  if (condition === "manual-mcp") {
    mkdirSync(join(repo, ".kiro", "settings"), { recursive: true });
    writeFileSync(
      join(repo, ".kiro", "settings", "mcp.json"),
      JSON.stringify({ mcpServers: { fossel: { command: NODE, args: [FOSSEL_CLI], env: { ...fossilEnv, FOSSEL_WORKSPACE: repo } } } }, null, 2),
    );
  }
  if (condition === "agentic") {
    mkdirSync(join(repo, ".fossel"), { recursive: true });
    writeFileSync(join(repo, ".fossel", "config.json"), JSON.stringify({ topicRecall: true, startupHandoff: true }));
    installHookConfigs({ cwd: repo, homeDir: root, clients: ["kiro"], command: `"${NODE}" "${FOSSEL_CLI}"` });
  }
  // Commit the client config so the model-visible diff is only the model's work.
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "client config", "--allow-empty");

  const started = Date.now();
  const proc = spawnSync(
    kiroBin,
    [
      "chat", "--v3", "--no-interactive",
      "--workspace-trust", "trusted",
      "--model", MODEL,
      "--trust-tools=fs_read,fs_write,@fossel",
      "--output-format", "stream-json",
      task.prompt,
    ],
    { cwd: repo, encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: { ...cleanEnv(), KIRO_HOME: kiroHome, KIRO_DISABLE_TELEMETRY: "1", ...(condition === "none" ? {} : fossilEnv) } },
  );
  const durationMs = Date.now() - started;
  const timedOut = proc.error != null && (proc.error as NodeJS.ErrnoException).code === "ETIMEDOUT";

  const label = `${order}-${task.id}-${condition}`;
  writeFileSync(join(outDir, `${label}.stdout.jsonl`), proc.stdout ?? "");
  writeFileSync(join(outDir, `${label}.stderr.txt`), proc.stderr ?? "");

  // Tool names from the raw stream: collect every "name" next to a tool-ish event.
  const allToolCalls: string[] = [];
  let usageMetrics: Record<string, unknown> | null = null;
  let credits = 0;
  let finalStatus = "missing";
  const denied = ((proc.stderr ?? "").match(/\[denied\]/g) ?? []).length;
  for (const line of (proc.stdout ?? "").split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const ev = JSON.parse(line) as Record<string, any>;
      const update = ev.data?.update;
      if (update?.sessionUpdate === "tool_call") {
        const origin = update._meta?.kiro?.toolOrigin ?? "unknown";
        allToolCalls.push(`${origin}:${update.kind ?? "?"}:${update.title ?? update.toolCallId}`);
      }
      if (ev.type === "metadata" && Array.isArray(ev.data?.meteringUsage)) {
        credits += ev.data.meteringUsage.reduce((n: number, m: any) => n + (typeof m.value === "number" ? m.value : 0), 0);
        usageMetrics = { credits, turnDurationMs: ev.data.turnDurationMs ?? null, contextUsagePercentage: ev.data.contextUsagePercentage ?? null, tokens: "not reported by client" };
      }
      if (ev.type === "runFinished") finalStatus = `${ev.data?.status}/${ev.data?.stopReason}`;
    } catch {
      /* non-JSON line */
    }
  }

  // Hidden verification, copied in only now.
  const created = existsSync(join(repo, "src", `${task.id}.js`));
  mkdirSync(join(repo, "verify"), { recursive: true });
  writeFileSync(join(repo, "verify", "hidden.test.js"), task.hiddenTest.replace(/\.\.\/src\//g, "../src/"));
  const verify = spawnSync(NODE, ["--test", join("verify", "hidden.test.js")], { cwd: repo, encoding: "utf8", timeout: 60_000, env: cleanEnv() });
  const hiddenTestPassed = verify.status === 0 && created;

  let memoryAccessCounts: Record<string, number> | null = null;
  let hookInvocations: number | null = null;
  if (condition !== "none" && existsSync(dbPath)) {
    const db = new Database(dbPath, { readonly: true });
    memoryAccessCounts = {};
    for (const t of Object.values(TASKS)) {
      const row = db.prepare("SELECT access_count AS c FROM memories WHERE note = ?").get(t.memory) as { c: number } | undefined;
      memoryAccessCounts[t.id] = row?.c ?? -1;
    }
    db.close();
  }
  if (condition === "agentic" && existsSync(stateDir)) {
    const count = (dir: string): number => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? count(join(dir, e.name)) : e.name.endsWith(".json") ? 1 : 0), 0);
    hookInvocations = count(stateDir);
  }

  const result: RunResult = {
    task: task.id,
    condition,
    order,
    exitCode: proc.status,
    timedOut,
    durationMs,
    hiddenTestPassed,
    hiddenTestDetail: (verify.stdout + verify.stderr).split(/\r?\n/).filter((l) => /^# (pass|fail)|not ok|AssertionError|expected|actual/i.test(l.trim())).slice(0, 8).join(" | "),
    fileCreated: created,
    fossilToolCalls: allToolCalls.filter((n) => !/^default:/.test(n) || /fossel|get_context|search_memory/i.test(n)),
    deniedToolCalls: denied,
    finalStatus,
    allToolCalls,
    memoryAccessCounts,
    hookInvocations,
    usageMetrics,
  };
  // Keep the model's produced files for inspection, then drop the workspace.
  cpSync(join(repo, "src"), join(outDir, `${label}.src`), { recursive: true });
  cpSync(join(repo, "test"), join(outDir, `${label}.test`), { recursive: true });
  rmSync(root, { recursive: true, force: true });
  return result;
}

function main(): void {
  const outDir = resolve(process.argv[2] ?? "");
  if (!process.argv[2]) throw new Error("usage: tsx bench/live-matched-eval.ts <outDir> [task:condition ...]");
  mkdirSync(outDir, { recursive: true });
  const kiroBin = process.env.KIRO_BIN ?? join(process.env.LOCALAPPDATA ?? "", "Kiro-Cli", "kiro-cli.exe");
  if (!existsSync(kiroBin)) throw new Error("kiro-cli not found; set KIRO_BIN");
  if (!existsSync(FOSSEL_CLI)) throw new Error("run npm run build first");
  // Order is counterbalanced across the two tasks (latin-square style).
  const plan: Array<[TaskId, Condition]> = [
    ["price", "none"], ["price", "manual-mcp"], ["price", "agentic"],
    ["retry", "agentic"], ["retry", "none"], ["retry", "manual-mcp"],
  ];
  const only = process.argv.slice(3);
  const results: RunResult[] = [];
  plan.forEach(([task, condition], index) => {
    if (only.length && !only.includes(`${task}:${condition}`)) return;
    console.error(`run ${index + 1}/${plan.length}: ${task} / ${condition}`);
    const r = run(TASKS[task], condition, index + 1, outDir, kiroBin);
    results.push(r);
    console.error(`  exit=${r.exitCode} timedOut=${r.timedOut} pass=${r.hiddenTestPassed} tools=${r.allToolCalls.join(",")}`);
    writeFileSync(join(outDir, only.length ? "results.partial.json" : "results.json"), JSON.stringify({ model: MODEL, results }, null, 2));
  });
}

main();
