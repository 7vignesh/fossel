import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  detectMcpClients,
  installMcpConfigs,
  renderCodexTable,
  serverCommand,
  tomlHasFosselServer,
} from "../src/lib/mcp-config.js";

let dir: string;
let home: string;
let cwd: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-mcp-"));
  home = join(dir, "home");
  cwd = join(dir, "proj");
  mkdirSync(home);
  mkdirSync(cwd);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const read = (path: string) => readFileSync(path, "utf8");
const json = (path: string) => JSON.parse(read(path));

test("detects harnesses from their home and project footprints", () => {
  assert.deepEqual(detectMcpClients(cwd, home, {}), []);
  writeFileSync(join(home, ".claude.json"), "{}");
  mkdirSync(join(home, ".codex"));
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  mkdirSync(join(cwd, ".cursor"));
  mkdirSync(join(cwd, ".kiro"));
  assert.deepEqual(detectMcpClients(cwd, home, {}), ["claude", "codex", "pi", "cursor", "kiro"]);
});

// Kiro: a user-level ~/.kiro must not create project config in every repo where
// plain init runs. Project registration needs a project .kiro or an explicit
// --kiro; --global still registers from the user-level footprint.
test("a user-level ~/.kiro alone does not register Kiro MCP in a project", () => {
  mkdirSync(join(home, ".kiro"));
  assert.deepEqual(detectMcpClients(cwd, home, {}), []);
  const result = installMcpConfigs({ cwd, homeDir: home, platform: "linux" });
  assert.deepEqual(result.registered, []);
  assert.equal(existsSync(join(cwd, ".kiro")), false, "no project .kiro directory is created");
});

test("a project .kiro directory registers project-level Kiro MCP", () => {
  mkdirSync(join(home, ".kiro"));
  mkdirSync(join(cwd, ".kiro"));
  assert.deepEqual(detectMcpClients(cwd, home, {}), ["kiro"]);
  installMcpConfigs({ cwd, homeDir: home, platform: "linux" });
  assert.deepEqual(json(join(cwd, ".kiro", "settings", "mcp.json")), { mcpServers: { fossel: { command: "npx", args: ["-y", "fossel"] } } });
  assert.equal(existsSync(join(home, ".kiro", "settings", "mcp.json")), false, "project install leaves the user config alone");
});

test("--global registers user-level Kiro MCP from ~/.kiro without touching the project", () => {
  mkdirSync(join(home, ".kiro"));
  assert.deepEqual(detectMcpClients(cwd, home, {}, { global: true }), ["kiro"]);
  installMcpConfigs({ cwd, homeDir: home, global: true, platform: "linux" });
  assert.ok(json(join(home, ".kiro", "settings", "mcp.json")).mcpServers.fossel);
  assert.equal(existsSync(join(cwd, ".kiro")), false);
});

test("an explicitly requested Kiro client registers project MCP without a project .kiro", () => {
  const result = installMcpConfigs({ cwd, homeDir: home, platform: "linux", explicitClients: ["kiro"] });
  assert.equal(result.registered.length, 1);
  assert.ok(json(join(cwd, ".kiro", "settings", "mcp.json")).mcpServers.fossel);
});

test("an existing project Kiro config is preserved byte for byte", () => {
  mkdirSync(join(cwd, ".kiro", "settings"), { recursive: true });
  const path = join(cwd, ".kiro", "settings", "mcp.json");
  const original = JSON.stringify({ mcpServers: { fossel: { command: "custom", args: [] }, other: { command: "x" } } }, null, 2);
  writeFileSync(path, original);
  const result = installMcpConfigs({ cwd, homeDir: home, platform: "linux" });
  assert.deepEqual(result.registered, []);
  assert.equal(result.present.length, 1);
  assert.equal(read(path), original);
});

test("CODEX_HOME moves Codex detection and its global config", () => {
  const codexHome = join(dir, "codex-home");
  mkdirSync(codexHome);
  const env = { CODEX_HOME: codexHome };
  assert.deepEqual(detectMcpClients(cwd, home, env), ["codex"]);
  installMcpConfigs({ cwd, homeDir: home, global: true, env, platform: "linux" });
  assert.match(read(join(codexHome, "config.toml")), /\[mcp_servers\.fossel\]/);
});

test("workspace install writes project configs for every client, and a rerun is byte-identical", () => {
  const clients = ["claude", "codex", "pi", "cursor", "kiro"] as const;
  const first = installMcpConfigs({ cwd, homeDir: home, clients: [...clients], platform: "linux" });
  assert.equal(first.registered.length, 5);
  assert.deepEqual(first.warnings, []);

  assert.deepEqual(json(join(cwd, ".mcp.json")), {
    mcpServers: { fossel: { type: "stdio", command: "npx", args: ["-y", "fossel"] } },
  });
  assert.deepEqual(json(join(cwd, ".cursor", "mcp.json")).mcpServers.fossel, {
    command: "npx",
    args: ["-y", "fossel"],
    env: { FOSSEL_WORKSPACE: "${workspaceFolder}" },
  });
  assert.deepEqual(json(join(cwd, ".pi", "mcp.json")).mcpServers.fossel, { command: "npx", args: ["-y", "fossel"] });
  assert.deepEqual(json(join(cwd, ".kiro", "settings", "mcp.json")).mcpServers.fossel, { command: "npx", args: ["-y", "fossel"] });
  assert.equal(read(join(cwd, ".codex", "config.toml")), `${renderCodexTable("linux")}\n`);
  assert.equal(readdirSync(home).length, 0, "a workspace install never writes to home");

  const snapshot = () => ["/.mcp.json", "/.cursor/mcp.json", "/.pi/mcp.json", "/.kiro/settings/mcp.json", "/.codex/config.toml"].map((p) => read(cwd + p));
  const before = snapshot();
  const second = installMcpConfigs({ cwd, homeDir: home, clients: [...clients], platform: "linux" });
  assert.deepEqual(second.registered, []);
  assert.equal(second.present.length, 5);
  assert.deepEqual(snapshot(), before);
});

test("global install targets the user-level files and keeps unrelated settings", () => {
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({ numStartups: 7, projects: { "/x": { allowedTools: [] } }, mcpServers: { other: { command: "o" } } }),
  );
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "mcp.json"), '{"$schema":"https://pi.dev/schemas/mcp.schema.json"}');
  const result = installMcpConfigs({ cwd, homeDir: home, global: true, clients: ["claude", "pi"], platform: "linux" });
  assert.equal(result.registered.length, 2);
  const claude = json(join(home, ".claude.json"));
  assert.equal(claude.numStartups, 7);
  assert.deepEqual(claude.projects, { "/x": { allowedTools: [] } });
  assert.deepEqual(Object.keys(claude.mcpServers), ["other", "fossel"]);
  assert.equal(json(join(home, ".pi", "agent", "mcp.json")).$schema, "https://pi.dev/schemas/mcp.schema.json");
  assert.equal(existsSync(join(cwd, ".mcp.json")), false);
});

test("an existing fossel entry is never rewritten, even when it differs", () => {
  const path = join(cwd, ".mcp.json");
  const custom = '{\n  "mcpServers": { "fossel": { "command": "node", "args": ["/src/fossel/dist/index.js"] } }\n}\n';
  writeFileSync(path, custom);
  const result = installMcpConfigs({ cwd, homeDir: home, clients: ["claude"], platform: "linux" });
  assert.equal(result.present.length, 1);
  assert.equal(read(path), custom);
});

test("malformed JSON is skipped with a warning and left untouched", () => {
  const cases: Record<string, string> = {
    "invalid JSON": "{ nope",
    "not an object": "[1, 2]",
    '"mcpServers" is not an object': '{"mcpServers": []}',
  };
  for (const [reason, text] of Object.entries(cases)) {
    writeFileSync(join(cwd, ".mcp.json"), text);
    const result = installMcpConfigs({ cwd, homeDir: home, clients: ["claude"], platform: "linux" });
    assert.equal(result.registered.length, 0);
    assert.ok(result.warnings.some((w) => w.includes(reason)), `${reason}: ${result.warnings}`);
    assert.equal(read(join(cwd, ".mcp.json")), text);
  }
});

test("an empty JSON file is treated as an empty config", () => {
  writeFileSync(join(cwd, ".mcp.json"), "");
  installMcpConfigs({ cwd, homeDir: home, clients: ["claude"], platform: "linux" });
  assert.ok(json(join(cwd, ".mcp.json")).mcpServers.fossel);
});

test("Codex TOML: appends a table, preserves existing text exactly, and is idempotent", () => {
  const path = join(cwd, ".codex", "config.toml");
  mkdirSync(join(cwd, ".codex"));
  const existing = 'model = "gpt-5"\r\n\r\n[mcp_servers.docs]\r\ncommand = "npx"\r\nargs = ["-y", "docs"]';
  writeFileSync(path, existing);
  installMcpConfigs({ cwd, homeDir: home, clients: ["codex"], platform: "linux" });
  const after = read(path);
  assert.ok(after.startsWith(existing), "existing bytes untouched");
  assert.equal(after, `${existing}\n\n${renderCodexTable("linux")}\n`);
  installMcpConfigs({ cwd, homeDir: home, clients: ["codex"], platform: "linux" });
  assert.equal(read(path), after);
});

test("tomlHasFosselServer recognizes every way TOML can define the entry", () => {
  const present = [
    "[mcp_servers.fossel]\ncommand = 'x'",
    '[ mcp_servers . "fossel" ]',
    "[mcp_servers.fossel.env]\nA = '1'",
    "[mcp_servers]\nfossel = { command = 'x' }",
    "[mcp_servers]\nfossel.command = 'x'",
    "mcp_servers.fossel.command = 'x'",
    "mcp_servers.'fossel' = { command = 'x' }",
  ];
  for (const text of present) assert.equal(tomlHasFosselServer(text), true, text);
  const absent = [
    "",
    "[mcp_servers.fossel-dev]\ncommand = 'x'",
    "[mcp_servers.fosselx]",
    "# [mcp_servers.fossel]",
    "[profiles.work]\nfossel = 'not a server'",
    "[mcp_servers.docs]\nargs = ['fossel']",
  ];
  for (const text of absent) assert.equal(tomlHasFosselServer(text), false, text);
});

test("the Codex table parses as the intended TOML shape", () => {
  assert.equal(renderCodexTable("linux"), '[mcp_servers.fossel]\ncommand = "npx"\nargs = ["-y", "fossel"]');
  assert.equal(renderCodexTable("win32"), '[mcp_servers.fossel]\ncommand = "cmd"\nargs = ["/c", "npx", "-y", "fossel"]');
});

test("Windows wraps npx in cmd /c for clients that spawn without a shell", () => {
  assert.deepEqual(serverCommand("claude", "win32"), { command: "cmd", args: ["/c", "npx", "-y", "fossel"] });
  assert.deepEqual(serverCommand("codex", "win32"), { command: "cmd", args: ["/c", "npx", "-y", "fossel"] });
  assert.deepEqual(serverCommand("cursor", "win32"), { command: "npx", args: ["-y", "fossel"] });
  assert.deepEqual(serverCommand("pi", "win32"), { command: "npx", args: ["-y", "fossel"] });
  assert.deepEqual(serverCommand("claude", "darwin"), { command: "npx", args: ["-y", "fossel"] });
});

test("property: merging into any valid config adds only the fossel key and is idempotent", () => {
  let seed = 7;
  const next = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
  const value = (depth: number): unknown => {
    const r = next();
    if (depth > 2 || r < 0.3) return Math.floor(next() * 100);
    if (r < 0.5) return `s${Math.floor(next() * 1000)}`;
    if (r < 0.7) return [value(depth + 1), value(depth + 1)];
    return { [`k${Math.floor(next() * 50)}`]: value(depth + 1) };
  };
  for (let i = 0; i < 100; i += 1) {
    const root: Record<string, unknown> = { [`top${i}`]: value(0) };
    if (next() < 0.5) root.mcpServers = { [`srv${i}`]: { command: "x" } };
    const path = join(cwd, ".mcp.json");
    writeFileSync(path, JSON.stringify(root));
    installMcpConfigs({ cwd, homeDir: home, clients: ["claude"], platform: "linux" });
    const merged = json(path);
    const { fossel, ...otherServers } = merged.mcpServers;
    assert.ok(fossel);
    assert.deepEqual({ ...merged, mcpServers: otherServers }, { ...root, mcpServers: root.mcpServers ?? {} });
    const once = read(path);
    installMcpConfigs({ cwd, homeDir: home, clients: ["claude"], platform: "linux" });
    assert.equal(read(path), once);
  }
});

const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function runInitCli(args: string[]) {
  return spawnSync(process.execPath, [tsxCli, join(process.cwd(), "src", "cli.ts"), "init", ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: "",
      FOSSEL_DB_PATH: join(dir, "memory.db"),
    },
    encoding: "utf8",
  });
}

test("fossel init end to end: detects harnesses, wires MCP + rules, and a second run changes nothing", { timeout: 60_000 }, () => {
  mkdirSync(join(home, ".cursor"));
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(cwd, "CLAUDE.md"), "# Team rules\n");
  writeFileSync(join(home, ".claude.json"), "{}");

  const first = runInitCli([]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Registered the Fossel MCP server in Claude Code .*Codex CLI .*Cursor /);
  assert.ok(existsSync(join(cwd, ".cursor", "rules", "fossel.md")));
  assert.match(read(join(cwd, "CLAUDE.md")), /^@AGENTS\.md$/m);

  const files = () =>
    [".mcp.json", ".codex/config.toml", ".cursor/mcp.json", ".cursor/rules/fossel.md", "AGENTS.md", "CLAUDE.md"].map((p) => read(join(cwd, p)));
  const before = files();
  const second = runInitCli([]);
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stdout, /Registered the Fossel MCP server|Updated Fossel agent guidance/);
  assert.deepEqual(files(), before);

  // --hooks adds hook files (and Kiro steering for the new .kiro/), then is stable too.
  assert.equal(runInitCli(["--hooks"]).status, 0);
  const third = runInitCli(["--hooks"]);
  assert.match(third.stdout, /Registered the Fossel MCP server in Kiro /, "Kiro is detected once .kiro exists and gets its MCP config");
  assert.doesNotMatch(third.stdout, /Updated Fossel agent guidance|Installed Fossel hooks/);
  assert.deepEqual(files(), before);
  assert.ok(existsSync(join(cwd, ".kiro", "settings", "mcp.json")));
  const fourth = runInitCli(["--hooks"]);
  assert.doesNotMatch(fourth.stdout, /Registered|Updated Fossel agent guidance|Installed Fossel hooks/);
  assert.equal(readFileSync(join(home, ".claude.json"), "utf8"), "{}", "home untouched without --global");
});

test("fossel init --no-mcp writes no MCP config", { timeout: 60_000 }, () => {
  mkdirSync(join(home, ".cursor"));
  const result = runInitCli(["--no-mcp"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(cwd, ".cursor", "mcp.json")), false);
});

test("plain fossel init with only a user-level ~/.kiro creates no project Kiro config", { timeout: 60_000 }, () => {
  mkdirSync(join(home, ".kiro"));
  const out = runInitCli(["--no-dedupe"]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(existsSync(join(cwd, ".kiro")), false);
  assert.doesNotMatch(out.stdout, /Kiro \(/);
});

test("fossel init --hooks --kiro still registers project Kiro MCP; --no-mcp still skips it", { timeout: 60_000 }, () => {
  mkdirSync(join(home, ".kiro"));
  const skipped = runInitCli(["--no-dedupe", "--no-mcp", "--hooks", "--kiro"]);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(existsSync(join(cwd, ".kiro", "settings", "mcp.json")), false, "--no-mcp writes no MCP config");
  assert.equal(existsSync(join(cwd, ".kiro", "hooks", "fossel.json")), true, "hooks are still installed");
  rmSync(join(cwd, ".kiro"), { recursive: true, force: true });

  const explicit = runInitCli(["--no-dedupe", "--hooks", "--kiro"]);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.ok(json(join(cwd, ".kiro", "settings", "mcp.json")).mcpServers.fossel);
  assert.equal(existsSync(join(home, ".kiro", "settings", "mcp.json")), false);
});
