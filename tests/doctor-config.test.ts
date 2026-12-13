import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createTestDb, insertMemory, type TestDb } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const EVENTS = ["SessionStart", "UserPromptSubmit", "Stop"];
let dir: string;
let cwd: string;
let home: string;
let codexHome: string;
let db: TestDb;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-doctor-config-"));
  cwd = join(dir, "app"); home = join(dir, "home"); codexHome = join(home, "custom codex ü");
  mkdirSync(cwd); mkdirSync(home); db = createTestDb();
});
afterEach(() => { db.cleanup(); rmSync(dir, { recursive: true, force: true }); });
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const hookFile = (scope = "project") => scope === "project" ? join(cwd, ".codex", "hooks.json") : join(codexHome, "hooks.json");
const hookJson = (events = EVENTS, command = "fossel") => JSON.stringify({ hooks: Object.fromEntries(events.map(event => [event, [{ hooks: [{ type: "command", command: `${command} hook codex:${event}` }] }]])) });
const options = () => ({ cwd, homeDir: home, env: { CODEX_HOME: codexHome } });
const run = (fix = false) => spawnSync(process.execPath, [tsx, join(ROOT, "src", "cli.ts"), "doctor", ...(fix ? ["--fix"] : [])], {
  cwd, encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, FOSSEL_DB_PATH: db.path, FOSSEL_HOOK_STATE_DIR: join(dir, "state"), FOSSEL_NO_UPDATE_NOTICE: "1" },
});

function inventory(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of readdirSync(root)) {
    const path = join(root, item); const stat = lstatSync(path);
    if (stat.isSymbolicLink()) out[path] = `link:${readlinkSync(path)}`;
    else if (stat.isDirectory()) { out[path] = "directory"; Object.assign(out, inventory(path)); }
    else out[path] = readFileSync(path, "utf8");
  }
  return out;
}

test("doctor recognizes healthy project-only Codex without recommending a global install", () => {
  put(join(cwd, ".codex", "config.toml"), '[mcp_servers.fossel]\ncommand="fossel"\nargs=[]\n');
  put(hookFile(), hookJson());
  const r = run(); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[project\] Codex CLI:.*fossel registered/);
  assert.match(r.stdout, /\[project\] Codex:.*complete.*3\/3/);
  assert.doesNotMatch(r.stdout, /Could not find a user-level|Run `npx -y fossel init --global`/);
  assert.match(r.stdout, /Status: OK/);
});

test("doctor reports partial project hooks and user events separately", () => {
  put(hookFile(), hookJson(["SessionStart", "UserPromptSubmit"]));
  put(hookFile("user"), hookJson(["Stop"]));
  const r = run(); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[project\] Codex:.*partial.*2\/3.*missing Stop/);
  assert.match(r.stdout, /\[user\] Codex:.*partial.*1\/3/);
  assert.doesNotMatch(r.stdout, /Potential duplicate/);
});

test("doctor identifies malformed client config without exposing its synthetic contents", () => {
  put(hookFile(), '{"SENSITIVE-CONFIG-MARKER": invalid');
  put(join(cwd, ".codex", "config.toml"), '[mcp_servers.fossel]\ncommand = "SENSITIVE-CONFIG-MARKER\n');
  const r = run(); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[project\] Codex:.*malformed/);
  assert.match(r.stdout, /\[project\] Codex CLI:.*malformed/);
  assert.doesNotMatch(r.stdout + r.stderr, /SENSITIVE-CONFIG-MARKER/);
});

test("doctor warns only about overlapping same-client events across distinct sources", () => {
  put(hookFile(), hookJson()); put(hookFile("user"), hookJson(["Stop"]));
  put(join(cwd, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "fossel hook claude:Stop" }] }] } }));
  const r = run(); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Potential duplicate Codex hook events: Stop/);
  assert.doesNotMatch(r.stdout, /Potential duplicate Claude/);
});

test("doctor inspection distinguishes missing, missing-entry, partial, disabled and malformed MCP", async () => {
  const { inspectMcpConfigs } = await import("../src/lib/mcp-config.js");
  put(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { other: {} } }));
  put(join(cwd, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { fossel: null } }));
  put(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { fossel: {} } }));
  put(join(codexHome, "config.toml"), '[mcp_servers.fossel]\ncommand="fossel"\nenabled=false\n');
  const results = inspectMcpConfigs(options());
  const at = (client: string, scope = "project") => results.find(r => r.client === client && r.scope === scope)!;
  assert.equal(at("claude").status, "missing-entry");
  assert.equal(at("cursor").status, "malformed");
  assert.equal(at("pi").status, "partial");
  assert.equal(at("codex").status, "missing");
  assert.equal(at("codex", "user").status, "partial");
  assert.match(at("codex", "user").reason ?? "", /disabled/);
});

test("doctor TOML inspection accepts supported quoted/dotted registrations, not comments or string examples", async () => {
  const { inspectMcpConfigs } = await import("../src/lib/mcp-config.js");
  const file = join(cwd, ".codex", "config.toml");
  const cases: Array<[string, string]> = [
    ['[mcp_servers.fossel]\ncommand="fossel"\nargs=["serve"]\n', "complete"],
    ['[mcp_servers."fossel"]\ncommand=\'fossel\'\n', "complete"],
    ['mcp_servers."fossel".command="fossel"\n', "complete"],
    ['[mcp_servers]\nfossel = { command = "fossel", args = [] }\n', "complete"],
    ['[mcp_servers.fossel]\n', "partial"],
    ['[mcp_servers.fossel.env]\nKEY="not-a-launch-command"\n', "partial"],
    ['# [mcp_servers.fossel]\n# command="fake"\n', "missing-entry"],
    ['example="""\n[mcp_servers.fossel]\ncommand="fake"\n"""\n', "missing-entry"],
    ['[mcp_servers.fossel]\ncommand=""\n', "partial"],
    ['[mcp_servers.fossel]\ncommand=42\n', "malformed"],
    ['[mcp_servers.fossel]\ncommand="unclosed\n', "malformed"],
    ['[mcp_servers.fossel}\ncommand="fossel"\n', "malformed"],
    ['[mcp_servers.fossel]\ncommand="fossel"\n[mcp_servers.fossel]\nargs=[]\n', "malformed"],
    ['[mcp_servers.fossel]\ncommand="""fossel"""\n', "uncertain"],
    ['[mcp_servers.fossel.]\ncommand="fossel"\n', "uncertain"],
    ['[[mcp_servers.fossel]]\ncommand="fossel"\n', "uncertain"],
    ['[mcp_servers.fossel]\ncommand="fossel"\nargs=[\n"serve",\n]\n', "complete"],
    [`[mcp_servers.fossel]\ncommand="fossel"\nargs=${"[".repeat(2000)}"nested"${"]".repeat(2000)}\n`, "malformed"],
  ];
  for (const [text, status] of cases) {
    put(file, text);
    const r = inspectMcpConfigs(options()).find(r => r.client === "codex" && r.scope === "project")!;
    assert.equal(r.status, status, text);
  }
});

test("doctor hook inspection respects quote/npx/prefix equivalence and flags restricted or ambiguous commands", async () => {
  const { inspectHookConfigs } = await import("../src/lib/hook-config.js");
  put(hookFile(), JSON.stringify({ hooks: {
    SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: 'fossel hook "Codex:SessionStart"' }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: 'npx -y fossel hook "codex:UserPromptSubmit"' }] }],
    Stop: [{ hooks: [{ type: "command", command: "custom-wrapper fossel hook codex:Stop" }] }],
  } }));
  const result = inspectHookConfigs(options()).find(r => r.client === "codex" && r.scope === "project")!;
  assert.equal(result.status, "uncertain");
  assert.deepEqual(result.events, ["UserPromptSubmit"]);
  assert.deepEqual(result.missingEvents, ["SessionStart", "Stop"]);
  assert.doesNotMatch(JSON.stringify(result), /custom-wrapper/);
});

test("doctor hook inspection preserves real client names and does not count disabled or wrong-event handlers", async () => {
  const { inspectHookConfigs } = await import("../src/lib/hook-config.js");
  put(join(cwd, ".cursor", "hooks.json"), JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: "fossel hook cursor:sessionStart" }], beforeSubmitPrompt: [{ command: "fossel hook cursor:beforeSubmitPrompt", enabled: false }], postToolUse: [{ command: "fossel hook cursor:sessionStart" }] } }));
  put(join(cwd, ".kiro", "hooks", "fossel.json"), JSON.stringify({ version: "v1", hooks: [{ name: "custom", trigger: "SessionStart", action: { type: "command", command: "fossel hook kiro:SessionStart" }, enabled: true }] }));
  const results = inspectHookConfigs(options());
  const cursor = results.find(r=>r.client === "cursor" && r.scope === "project")!;
  assert.notEqual(cursor.status, "complete"); assert.deepEqual(cursor.events, ["sessionStart"]);
  assert.deepEqual(cursor.missingEvents, ["beforeSubmitPrompt", "postToolUse"]);
  const kiro = results.find(r=>r.client === "kiro" && r.scope === "project")!;
  assert.deepEqual(kiro.events, ["SessionStart"]);
});

test("doctor never executes inert configured commands or leaks commands/environment values", () => {
  const sentinel = join(dir, "MUST-NOT-EXIST");
  const command = `node -e "require('fs').writeFileSync('${sentinel.replace(/\\/g, "/")}','SENSITIVE-CONFIG-MARKER')"`;
  put(hookFile(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }] }, metadata: "SENSITIVE-CONFIG-MARKER" }));
  put(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { fossel: { command, args: ["SENSITIVE-CONFIG-MARKER"], env: { SECRET: "SENSITIVE-CONFIG-MARKER" } } } }));
  const before = inventory(cwd);
  for (const fix of [false, true, false, true]) {
    const r = run(fix); assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /SENSITIVE-CONFIG-MARKER|writeFileSync|require\('fs'\)/);
    assert.equal(existsSync(sentinel), false);
    assert.deepEqual(inventory(cwd), before);
  }
});

test("doctor and --fix preserve client bytes, directory absence and unhealthy database exit behavior", () => {
  put(hookFile(), "{broken"); put(join(home, ".claude.json"), JSON.stringify({ mcpServers: { fossel: { command: "fossel" } } }));
  const beforeProject = inventory(cwd); const beforeHome = inventory(home);
  const a = insertMemory(db.db, "app", "Synthetic duplicate convention", { updatedAt: 1 });
  insertMemory(db.db, "app", "Synthetic duplicate convention", { updatedAt: 2 });
  const unhealthy = run(); assert.equal(unhealthy.status, 1); assert.match(unhealthy.stdout, /duplicate clusters/);
  const fixed = run(true); assert.equal(fixed.status, 0, fixed.stderr); assert.match(fixed.stdout, /removed exact duplicates: 1/);
  assert.equal((db.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n, 1);
  for (const fix of [false, true]) assert.equal(run(fix).status, 0);
  assert.deepEqual(inventory(cwd), beforeProject); assert.deepEqual(inventory(home), beforeHome);
  assert.equal(existsSync(join(cwd, ".cursor")), false); assert.equal(existsSync(join(home, ".kiro")), false);
});

test("doctor handles unreadable, oversized and nonregular configs while preserving other clients", async (t) => {
  const { inspectMcpConfigs } = await import("../src/lib/mcp-config.js");
  const { inspectHookConfigs } = await import("../src/lib/hook-config.js");
  put(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { fossel: { command: "fossel" } } }));
  mkdirSync(hookFile(), { recursive: true });
  put(join(cwd, ".cursor", "mcp.json"), " ".repeat(300000));
  let hook = inspectHookConfigs(options()).find(r => r.client === "codex" && r.scope === "project")!;
  assert.equal(hook.status, "unreadable");
  assert.equal(inspectMcpConfigs(options()).find(r=>r.client === "cursor" && r.scope === "project")!.status, "uncertain");
  const original = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]) === join(cwd, ".mcp.json")) throw Object.assign(new Error("SENSITIVE-CONFIG-MARKER"), { code: "EACCES" });
    return Reflect.apply(original, fs, args);
  }); syncBuiltinESMExports();
  try { assert.equal(inspectMcpConfigs(options()).find(r=>r.client === "claude" && r.scope === "project")!.status, "unreadable"); }
  finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(existsSync(join(home, ".codex")), false);
});

test("doctor does not flag one physical hook file found through two scopes", async () => {
  const { inspectHookConfigs } = await import("../src/lib/hook-config.js");
  const { potentialHookDuplicates } = await import("../src/lib/config-inspection.js");
  put(hookFile(), hookJson());
  const same = inspectHookConfigs({ ...options(), env: { CODEX_HOME: join(cwd, ".codex") } });
  assert.deepEqual(potentialHookDuplicates(same), []);
  put(hookFile("user"), hookJson(["Stop"]));
  const other = inspectHookConfigs(options());
  assert.deepEqual(potentialHookDuplicates(other).map(r=>r.events), [["Stop"]]);
});

test("doctor preserves dangling and directory symlinks and deduplicates linked aliases", async (t) => {
  const { inspectHookConfigs } = await import("../src/lib/hook-config.js");
  const { potentialHookDuplicates } = await import("../src/lib/config-inspection.js");
  mkdirSync(dirname(hookFile()), { recursive: true });
  const missing = join(dir, "missing-hooks.json");
  try { symlinkSync(missing, hookFile(), "file"); }
  catch (error) { if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) { t.skip("file symlinks not permitted"); return; } throw error; }
  const before = inventory(cwd);
  assert.equal(inspectHookConfigs(options()).find(r=>r.client === "codex" && r.scope === "project")!.status, "unreadable");
  assert.equal(run().status, 0); assert.equal(run(true).status, 0);
  assert.deepEqual(inventory(cwd), before); assert.equal(existsSync(missing), false);
  fs.unlinkSync(hookFile()); put(hookFile(), hookJson());
  mkdirSync(codexHome, { recursive: true }); symlinkSync(hookFile(), hookFile("user"), "file");
  const results = inspectHookConfigs(options()); assert.deepEqual(potentialHookDuplicates(results), []);
});

test("doctor reports user-only and mixed-client configuration with independent MCP and hooks", async () => {
  const { inspectMcpConfigs } = await import("../src/lib/mcp-config.js");
  const { inspectHookConfigs } = await import("../src/lib/hook-config.js");
  put(join(codexHome, "config.toml"), "[mcp_servers.'fossel']\ncommand='fossel'\n");
  put(hookFile("user"), hookJson());
  put(join(cwd, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { fossel: { command: "fossel", args: [] } } }));
  const desktop = join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  put(desktop, JSON.stringify({ mcpServers: { fossel: { command: "fossel" } } }));
  const mcp = inspectMcpConfigs(options()); const hooks = inspectHookConfigs(options());
  assert.equal(mcp.find(r=>r.client === "codex" && r.scope === "user")!.status, "complete");
  assert.equal(mcp.find(r=>r.client === "codex" && r.scope === "project")!.status, "missing");
  assert.equal(mcp.find(r=>r.client === "claude-desktop" && r.path === desktop)!.status, "complete");
  assert.equal(hooks.find(r=>r.client === "codex" && r.scope === "user")!.status, "complete");
  assert.equal(hooks.find(r=>r.client === "cursor" && r.scope === "project")!.status, "missing");
  const r = run(); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[user\] Codex CLI:.*fossel registered/);
  assert.match(r.stdout, /\[user\] Codex:.*complete.*3\/3/);
  assert.match(r.stdout, /\[project\] Cursor:.*fossel registered/);
  assert.equal(existsSync(join(home, ".codex")), false, "CODEX_HOME is authoritative");
});

test("doctor standalone inspection labels unsupported TOML and synchronous-hook requirements without changing installers", async () => {
  const { inspectMcpConfigs } = await import("../src/lib/mcp-config.js");
  const { inspectHookConfigs } = await import("../src/lib/hook-config.js");
  put(join(cwd, ".codex", "config.toml"), 'mcp_servers = { fossel = { command = "fossel" } }\n');
  assert.equal(inspectMcpConfigs(options()).find(r=>r.client === "codex" && r.scope === "project")!.status, "uncertain");
  for (const fields of [{ async: true }, { enabled: false }, { enabled: 42 }, { commandWindows: "custom-other" }]) {
    put(hookFile(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "fossel hook codex:Stop", ...fields }] }] } }));
    const result = inspectHookConfigs(options()).find(r=>r.client === "codex" && r.scope === "project")!;
    assert.notEqual(result.status, "complete"); assert.deepEqual(result.events, []);
  }
  put(hookFile(), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo fossel hook codex:Stop" }] }] } }));
  const result = inspectHookConfigs(options()).find(r=>r.client === "codex" && r.scope === "project")!;
  assert.deepEqual(result.events, [], "inert shell text is not recognized as a registered event");
});

test("doctor refuses FIFO configuration without opening it", { skip: process.platform === "win32", timeout: 10_000 }, async () => {
  const { inspectHookConfigs } = await import("../src/lib/hook-config.js");
  mkdirSync(dirname(hookFile()), { recursive: true });
  const r = spawnSync("mkfifo", [hookFile()], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const result = inspectHookConfigs(options()).find(r=>r.client === "codex" && r.scope === "project")!;
  assert.equal(result.status, "unreadable");
  assert.ok(lstatSync(hookFile()).isFIFO());
  assert.deepEqual(readdirSync(dirname(hookFile())), ["hooks.json"]);
});
