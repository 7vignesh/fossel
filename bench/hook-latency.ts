/**
 * Lifecycle hook latency (#332).
 *
 *   npm run build && npm run bench:hook-latency
 *   npm run bench:hook-latency -- --runs 15 --cli dist/cli.js --base path/to/other/cli.js
 *
 * Spawns the built CLI once per run, the way a client invokes a hook, against
 * a fixed fixture: a fresh Git repository with an `origin` remote and 200
 * memories in a temporary database. Reports wall-clock latency per event
 * (median, p90, min, max after one warmup), plus two references: a bare
 * `node -e 0` and loading the CLI module without running a command, which
 * isolates module-graph cost from hook work.
 *
 * `--base` compares a second build. Samples alternate between the two builds
 * (base, cli, base, cli, ...) so both see the same machine load; comparing two
 * separate runs is unreliable when other processes compete for the CPU.
 *
 * Wall-clock numbers depend on the machine (process start and antivirus
 * scanning dominate on Windows), so they are not snapshot-gated and the
 * benchmark is outside `npm run ci`.
 */

import Database from "better-sqlite3";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_KEY = "github.com/acme/hook-latency";
const MEMORIES = 200;

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const builds = [{ name: "cli", path: resolve(argValue("--cli") ?? "dist/cli.js") }];
const basePath = argValue("--base");
if (basePath) builds.unshift({ name: "base", path: resolve(basePath) });
const runs = Number(argValue("--runs") ?? 9);
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer");

const root = realpathSync(mkdtempSync(join(tmpdir(), "fossel-hook-latency-")));
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
let session = 0;

/** One fixture per build, so hook state and the database never carry over between builds. */
function fixture(cli: string, dir: string) {
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", repo], { env: gitEnv });
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/acme/hook-latency.git"], { env: gitEnv });
  writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "."], { env: gitEnv });
  execFileSync("git", ["-C", repo, "-c", "user.email=bench@example.com", "-c", "user.name=bench", "commit", "-qm", "fixture"], { env: gitEnv });
  const env = {
    ...gitEnv,
    FOSSEL_DB_PATH: join(dir, "memory.db"),
    FOSSEL_HOOK_STATE_DIR: join(dir, "hook-state"),
    FOSSEL_NO_UPDATE_CHECK: "1",
  };
  const hook = (event: string, sessionId = `bench-${session++}`) =>
    spawnSync(process.execPath, [cli, "hook", `claude:${event}`], {
      input: JSON.stringify({
        session_id: sessionId,
        cwd: repo,
        hook_event_name: event,
        source: "startup",
        prompt: `how do we handle retries and lint before commit ${session}`,
        stop_hook_active: false,
      }),
      env,
      cwd: repo,
      encoding: "utf8",
    });
  // The first hook creates and migrates the database; then seed the fixture.
  const first = hook("SessionStart");
  if (first.status !== 0 || !existsSync(env.FOSSEL_DB_PATH)) throw new Error(`SessionStart created no database: ${first.stderr}`);
  const db = new Database(env.FOSSEL_DB_PATH, { fileMustExist: true });
  try {
    const insert = db.prepare("INSERT INTO memories (repo, type, note, tags, created_at, updated_at) VALUES (?, 'convention', ?, '', ?, ?)");
    const now = Date.now();
    db.transaction(() => {
      for (let i = 0; i < MEMORIES; i++) {
        const at = now - i * 1000;
        insert.run(REPO_KEY, `Package ${i} uses pnpm workspaces; run lint before commit and retry flaky network calls with exponential backoff.`, at, at);
      }
    })();
  } finally {
    db.close();
  }
  // A hook that fails exits 0 with no output by design, so a broken build
  // would look fast. Check, untimed, that each event does its real work
  // before any sample is taken.
  const started = hook("SessionStart", "bench-check");
  if (!started.stdout.includes("Fossel memory notes follow")) throw new Error(`SessionStart recalled nothing: ${started.stderr}`);
  if (!existsSync(env.FOSSEL_HOOK_STATE_DIR) || readdirSync(env.FOSSEL_HOOK_STATE_DIR).length === 0) {
    throw new Error("SessionStart saved no session state");
  }
  const prompted = hook("UserPromptSubmit", "bench-check");
  if (!prompted.stdout.includes("Fossel memory notes follow")) throw new Error(`UserPromptSubmit recalled nothing: ${prompted.stderr}`);

  const moduleUrl = pathToFileURL(cli).href;
  const cases: Record<string, Case> = {
    "node -e 0": { run: () => spawnSync(process.execPath, ["-e", "0"], { env, encoding: "utf8" }) },
    // argv[1] is not the CLI, so its entry guard skips main(): module graph only.
    // Dynamic import: the CLI path is chosen at run time by --cli/--base.
    "load CLI module": {
      run: () =>
        spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(moduleUrl)})`], { env, cwd: repo, encoding: "utf8" }),
    },
    SessionStart: { run: () => hook("SessionStart") },
    UserPromptSubmit: { run: () => hook("UserPromptSubmit") },
    // Stop does its Git checks only for a session that SessionStart started;
    // a fresh session id returns before them. Start the session untimed, then
    // time Stop on that same id.
    Stop: {
      setup: () => {
        const id = `bench-${session++}`;
        if (hook("SessionStart", id).status !== 0) throw new Error("Stop setup: SessionStart failed");
        return id;
      },
      run: (id) => hook("Stop", id),
    },
  };
  return cases;
}

interface Case {
  /** Untimed preparation; its result is passed to `run`. */
  setup?: () => string;
  run: (prepared?: string) => SpawnSyncReturns<string>;
}

function summary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);
  return { median: at(0.5), p90: at(0.9), min: Math.round(sorted[0]), max: Math.round(sorted[sorted.length - 1]) };
}

try {
  const fixtures = builds.map((build, index) => ({ ...build, cases: fixture(build.path, join(root, String(index))) }));
  const rows: Record<string, string | number>[] = [];
  for (const label of Object.keys(fixtures[0].cases)) {
    const samples = new Map<string, number[]>(fixtures.map((f) => [f.name, []]));
    for (let i = 0; i <= runs; i++) {
      for (const f of fixtures) {
        const testCase = f.cases[label];
        const prepared = testCase.setup?.();
        const started = process.hrtime.bigint();
        const result = testCase.run(prepared);
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        if (result.status !== 0) throw new Error(`${f.name} ${label} exited ${result.status}: ${result.stderr}`);
        if (i > 0) samples.get(f.name)!.push(ms); // the first round is a warmup
      }
    }
    for (const f of fixtures) rows.push({ build: f.name, case: label, ...summary(samples.get(f.name)!) });
  }
  console.log(`Hook latency, ms (${runs} runs after one warmup; ${MEMORIES} memories; ${process.platform} ${process.arch}, Node ${process.versions.node})`);
  for (const f of fixtures) console.log(`${f.name}: ${f.path}`);
  console.table(rows);
} finally {
  rmSync(root, { recursive: true, force: true });
}
