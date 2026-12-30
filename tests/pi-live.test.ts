import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { runMigrations } from "../src/db/migrate.js";
import { installPiExtension } from "../src/lib/pi-extension.js";
import { insertMemory, repoKey } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");

function findPiLauncher(): string | undefined {
  const explicit = process.env.PI_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  const home = homedir();
  for (const candidate of [
    join(home, ".pi", "agent", "bin", "pi-launcher.js"),
    join(home, ".pi", "agent", "bin", "pi"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  const lookup = spawnSync(process.platform === "win32" ? "where" : "which", ["pi"], { encoding: "utf8" });
  const found = lookup.status === 0 ? lookup.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) : undefined;
  return found && existsSync(found) ? found : undefined;
}

const PI_LAUNCHER = findPiLauncher();

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(GIT_|FOSSEL_)/i.test(key) || ["CLAUDE_PROJECT_DIR", "CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT"].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Pi Live Fixture", "-c", "user.email=pi-live@fossel.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", env: { ...cleanEnv(), GIT_AUTHOR_DATE: "@1600000000 +0000", GIT_COMMITTER_DATE: "@1600000000 +0000" } },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

interface MockRequest { body: string; json: Record<string, any> }
interface MockServer {
  port: number;
  requests: MockRequest[];
  close: () => Promise<void>;
}

async function startMockModel(responses: string[]): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      let parsed: Record<string, any> = {};
      try { parsed = JSON.parse(body) as Record<string, any>; } catch { /* keep empty */ }
      requests.push({ body, json: parsed });
      const index = Math.min(requests.length - 1, responses.length - 1);
      const content = responses[index] ?? "Done.";
      const model = typeof parsed.model === "string" ? parsed.model : "mock-model";
      if (parsed.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "chatcmpl-fossel", object: "chat.completion", created: 1, model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: Math.max(1, content.length), total_tokens: 10 + content.length },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
        `data: ${JSON.stringify({ id: "chatcmpl-fossel", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
      res.write(chunk({ role: "assistant", content }));
      res.write(chunk({}, "stop", { usage: { prompt_tokens: 10, completion_tokens: Math.max(1, content.length), total_tokens: 10 + content.length } }));
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeAgent(agentDir: string, port: number): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      "fossel-mock": {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: "openai-completions",
        apiKey: "mock",
        models: [{ id: "mock-model" }],
      },
    },
  }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "fossel-mock",
    defaultModel: "mock-model",
    defaultThinkingLevel: "off",
    quietStartup: true,
  }));
}

function runPi(options: {
  agentDir: string;
  repo: string;
  extensionPath: string;
  prompt: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const launcher = PI_LAUNCHER!;
  const command = launcher.endsWith(".js") ? process.execPath : launcher;
  const prefixArgs = launcher.endsWith(".js") ? [launcher] : [];
  return new Promise((resolve) => {
    const child = spawn(command, [
      ...prefixArgs,
      "--agent-dir", options.agentDir,
      "--print", "--mode", "json",
      "--no-session",
      "--no-extensions",
      "--extension", options.extensionPath,
      "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files",
      "--approve", "--offline",
      "--provider", "fossel-mock", "--model", "mock-model", "--thinking", "off",
      options.prompt,
    ], {
      cwd: options.repo,
      env: { ...options.env, PI_OFFLINE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, 60_000);
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function stateText(stateDir: string): string {
  if (!existsSync(stateDir)) return "";
  const walk = (root: string): string[] =>
    readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      const path = join(root, entry.name);
      return entry.isDirectory() ? walk(path) : [readFileSync(path, "utf8")];
    });
  return walk(stateDir).join("\n");
}

test("live installed Pi runs the generated extension end to end with an isolated loopback model", { timeout: 240_000 }, async (t) => {
  if (!PI_LAUNCHER) {
    t.skip("Pi CLI is not installed on this machine");
    return;
  }
  const version = PI_LAUNCHER.endsWith(".js")
    ? spawnSync(process.execPath, [PI_LAUNCHER, "--version"], { encoding: "utf8", timeout: 20_000 })
    : spawnSync(PI_LAUNCHER, ["--version"], { encoding: "utf8", timeout: 20_000 });
  if (version.status !== 0) {
    t.skip(`Pi CLI launcher could not report a version: ${version.stderr || version.stdout}`);
    return;
  }
  assert.match(version.stdout, /^\d+\.\d+\.\d+/, "Pi reports a version");

  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-pi-live-")));
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const repo = join(root, "app");
  const dbPath = join(root, "memory.db");
  const stateDir = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git(repo, "add", "a.ts");
  git(repo, "commit", "-qm", "fixture");
  mkdirSync(join(repo, ".fossel"), { recursive: true });
  writeFileSync(join(repo, ".fossel", "config.json"), JSON.stringify({ topicRecall: true, captureProposals: true, captureHandoffs: true }));

  const key = repoKey(repo, cleanEnv());
  const realNow = Math.floor(Date.now() / 1000);
  const db = new Database(dbPath);
  runMigrations(db);
  insertMemory(db, key, "Quokka workers use the zephyr lattice runbook PI_LIVE_STARTUP.", { pinned: true, updatedAt: realNow - 1000 });
  insertMemory(db, key, "Authentication tokens refresh in the session middleware PI_LIVE_AUTH.", { tags: ["auth"], updatedAt: realNow - 900 });
  for (let i = 0; i < 5; i += 1) {
    insertMemory(db, key, `Live filler convention ${i} PI_LIVE_FILLER_${i}.`, { updatedAt: realNow - 500 + i });
  }
  insertMemory(db, "other/repo", "Other repository live marker PI_LIVE_OTHER_REPO.", { updatedAt: realNow - 400 });
  db.close();

  const extension = installPiExtension(`node "${tsxCli}" "${CLI}"`, { cwd: repo, homeDir: home, env: {} });
  assert.equal(extension.status, "written");

  const env: NodeJS.ProcessEnv = {
    ...cleanEnv(),
    HOME: home,
    USERPROFILE: home,
    FOSSEL_DB_PATH: dbPath,
    FOSSEL_HOOK_STATE_DIR: stateDir,
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  const finalMessage = [
    "I finished the fixture task.",
    "```fossel-memory",
    JSON.stringify({ note: "Pi live fixture durable convention PI_LIVE_PROPOSAL." }),
    "```",
    "```fossel-handoff",
    JSON.stringify({ goal: "Finish live Pi verification PI_LIVE_HANDOFF", state: "Lifecycle tested", next: "Record evidence" }),
    "```",
  ].join("\n");

  const mock = await startMockModel(["One-off answer without markers.", finalMessage]);
  try {
    writeAgent(agentDir, mock.port);
    const run = await runPi({
      agentDir,
      repo,
      extensionPath: extension.path,
      prompt: "Fix authentication token refresh in the session middleware",
      env,
    });
    assert.equal(run.code, 0, `Pi exited ${run.code}: ${run.stderr.slice(0, 1500)}\n${run.stdout.slice(0, 1500)}`);

    assert.equal(mock.requests.length, 2, "one initial model call plus one bounded reminder continuation");
    const firstRequest = mock.requests[0].body;
    assert.match(firstRequest, /PI_LIVE_STARTUP/, "startup recall reached the model");
    assert.match(firstRequest, /PI_LIVE_AUTH/, "first-prompt relevant recall reached the model");
    assert.doesNotMatch(firstRequest, /PI_LIVE_OTHER_REPO/, "another repository never leaks into context");
    const secondRequest = mock.requests[1].body;
    assert.match(secondRequest, /fossel-memory/, "the bounded reminder continuation reached the model");
    assert.match(secondRequest, /fossel-handoff/, "the continuation includes handoff guidance");

    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const proposals = verifyDb.prepare("SELECT note, status, source_client FROM memory_proposals WHERE repo = ?").all(key) as Array<{ note: string; status: string; source_client: string }>;
      assert.equal(proposals.length, 1);
      assert.equal(proposals[0].status, "pending");
      assert.equal(proposals[0].source_client, "pi");
      assert.match(proposals[0].note, /PI_LIVE_PROPOSAL/);
      assert.equal((verifyDb.prepare("SELECT COUNT(*) AS n FROM memories WHERE note LIKE '%PI_LIVE_PROPOSAL%'").get() as { n: number }).n, 0, "pending proposal is not live memory");
      const handoffs = verifyDb.prepare("SELECT goal, state, next_step FROM repo_handoffs").all() as Array<{ goal: string; state: string; next_step: string }>;
      assert.equal(handoffs.length, 1);
      assert.equal(handoffs[0].goal, "Finish live Pi verification PI_LIVE_HANDOFF");
      assert.equal(handoffs[0].state, "Lifecycle tested");
      assert.equal(handoffs[0].next_step, "Record evidence");
    } finally {
      verifyDb.close();
    }
    const persisted = stateText(stateDir);
    assert.doesNotMatch(persisted, /PI_LIVE_|Fix authentication|One-off answer|session middleware/i, "Fossel state stores no memory or prompt text");
    assert.match(persisted, /"proposalCaptureKeys":\["[0-9a-f]{64}"/);
    assert.match(persisted, /"handoffCaptureKeys":\["[0-9a-f]{64}"/);
  } finally {
    await mock.close();
  }

  // A fresh Pi process in the same repository recovers the saved handoff at startup via session_start.
  writeFileSync(join(repo, ".fossel", "config.json"), JSON.stringify({ startupHandoff: true }));
  const startupMock = await startMockModel(["Done."]);
  try {
    writeAgent(agentDir, startupMock.port);
    const run = await runPi({
      agentDir,
      repo,
      extensionPath: extension.path,
      prompt: "Continue the current work",
      env,
    });
    assert.equal(run.code, 0, `Pi exited ${run.code}: ${run.stderr.slice(0, 1500)}\n${run.stdout.slice(0, 1500)}`);
    assert.equal(startupMock.requests.length, 1);
    const body = startupMock.requests[0].body;
    assert.match(body, /PI_LIVE_STARTUP/, "startup recall reached the fresh session");
    assert.match(body, /PI_LIVE_HANDOFF/, "saved handoff recovered at startup");
    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const handoffs = verifyDb.prepare("SELECT COUNT(*) AS n FROM repo_handoffs").get() as { n: number };
      assert.equal(handoffs.n, 1, "startup delivery never mutates the handoff");
    } finally {
      verifyDb.close();
    }
  } finally {
    await startupMock.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
