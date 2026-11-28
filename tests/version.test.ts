import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getVersion } from "../src/lib/version.js";

const ROOT = join(import.meta.dirname, "..");
const PKG_VERSION = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function cli(...args: string[]) {
  return spawnSync(process.execPath, [tsxCli, "src/cli.ts", ...args], { cwd: ROOT, encoding: "utf8" });
}

test("getVersion returns the package.json version", () => {
  assert.equal(getVersion(), PKG_VERSION);
  assert.match(PKG_VERSION, /^\d+\.\d+\.\d+/);
});

test("fossel --version and -v print the version and exit 0", () => {
  for (const flag of ["--version", "-v"]) {
    const result = cli(flag);
    assert.equal(result.status, 0, `${flag} should exit 0`);
    assert.equal(result.stdout.trim(), PKG_VERSION);
    assert.equal(result.stderr, "");
  }
});

test("--version does not open or create a database", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-version-"));
  try {
    const dbPath = join(dir, "should-not-exist", "memory.db");
    const result = spawnSync(process.execPath, [tsxCli, "src/cli.ts", "--version"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, FOSSEL_DB_PATH: dbPath },
    });
    assert.equal(result.status, 0);
    assert.equal(existsSync(dbPath), false);
    assert.equal(existsSync(join(dir, "should-not-exist")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the MCP server reports the package.json version in serverInfo (from src)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-version-srv-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, join(ROOT, "src", "index.ts")],
    cwd: dir,
    env: { ...process.env, FOSSEL_DB_PATH: join(dir, "m.db"), FOSSEL_WORKSPACE: dir },
  });
  const client = new Client({ name: "version-test", version: "0.0.0" });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, "fossel");
    assert.equal(client.getServerVersion()?.version, PKG_VERSION);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The lookup walks up from the running file. Prove it from a layout like an npm
// install, where the file sits one level below package.json (dist/), with an
// unrelated package.json higher up that must not be picked.
test("the version is found from a dist/-style layout and ignores other packages", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-version-layout-"));
  try {
    const pkg = join(dir, "node_modules", "fossel");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "someone-elses-app", version: "9.9.9" }));
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "fossel", version: "1.2.3" }));
    // The module as it appears once bundled: a single file in dist/.
    cpSync(join(ROOT, "src", "lib", "version.ts"), join(pkg, "dist", "version.mts"));
    writeFileSync(
      join(pkg, "dist", "run.mts"),
      'import { getVersion } from "./version.mts"; console.log(getVersion());',
    );
    const result = spawnSync(process.execPath, [tsxCli, join(pkg, "dist", "run.mts")], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.trim(), "1.2.3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing package.json gives 'unknown' instead of throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-version-none-"));
  try {
    cpSync(join(ROOT, "src", "lib", "version.ts"), join(dir, "version.mts"));
    writeFileSync(join(dir, "run.mts"), 'import { getVersion } from "./version.mts"; console.log(getVersion());');
    const result = spawnSync(process.execPath, [tsxCli, join(dir, "run.mts")], { cwd: dir, encoding: "utf8" });
    assert.equal(result.stderr, "");
    // tmpdir has no fossel package above it on a normal machine.
    assert.equal(result.stdout.trim(), "unknown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
