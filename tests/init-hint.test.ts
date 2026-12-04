import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { writeInvocationHint } from "../src/cli.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-hint-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("creates AGENTS.md with a marked block when no rule files exist", () => {
  const result = writeInvocationHint(dir);
  const agentsPath = join(dir, "AGENTS.md");
  assert.ok(result?.includes("AGENTS.md"));

  const content = readFileSync(agentsPath, "utf8");
  assert.match(content, /<!-- fossel:start -->/);
  assert.match(content, /<!-- fossel:end -->/);
  assert.match(content, /get_context/);
  assert.doesNotMatch(content, /fossel:get_context/);
});

test("is idempotent — a second call does not change the file", () => {
  const agentsPath = join(dir, "AGENTS.md");
  writeFileSync(agentsPath, "# My Agents\n", "utf8");

  writeInvocationHint(dir);
  const firstContent = readFileSync(agentsPath, "utf8");
  writeInvocationHint(dir);
  const secondContent = readFileSync(agentsPath, "utf8");

  assert.equal(firstContent, secondContent, "second call must not change the file");
  assert.match(secondContent, /# My Agents/);
});

test("replaces only the marked block and preserves surrounding content", () => {
  const agentsPath = join(dir, "AGENTS.md");
  writeFileSync(
    agentsPath,
    "# My Agents\n\n<!-- fossel:start -->\nold\n<!-- fossel:end -->\n\nKeep me\n",
    "utf8",
  );

  writeInvocationHint(dir);
  const content = readFileSync(agentsPath, "utf8");

  assert.match(content, /# My Agents/);
  assert.match(content, /Keep me/);
  assert.doesNotMatch(content, /\nold\n/);
  assert.equal((content.match(/<!-- fossel:start -->/g) ?? []).length, 1);
  assert.equal((content.match(/<!-- fossel:end -->/g) ?? []).length, 1);
});

test("adds an @AGENTS.md pointer to an existing CLAUDE.md, not a copy of the rules", () => {
  writeFileSync(join(dir, "CLAUDE.md"), "# Claude\n", "utf8");

  const result = writeInvocationHint(dir);
  assert.ok(result?.includes("CLAUDE.md"));
  assert.equal(
    readFileSync(join(dir, "CLAUDE.md"), "utf8"),
    "# Claude\n\n<!-- fossel:start -->\n@AGENTS.md\n<!-- fossel:end -->\n",
  );
  assert.equal(writeInvocationHint(dir), null, "second run changes nothing");
});

test("does not create CLAUDE.md when it is absent", () => {
  writeInvocationHint(dir);
  assert.equal(existsSync(join(dir, "CLAUDE.md")), false);
});

test("replaces a previously copied rule block in CLAUDE.md with the pointer", () => {
  const path = join(dir, "CLAUDE.md");
  writeFileSync(path, "# Claude\n\n<!-- fossel:start -->\n## Fossel memory\nold copy\n<!-- fossel:end -->\n\nKeep me\n", "utf8");
  writeInvocationHint(dir);
  assert.equal(
    readFileSync(path, "utf8"),
    "# Claude\n\n<!-- fossel:start -->\n@AGENTS.md\n<!-- fossel:end -->\n\nKeep me\n",
  );
});

test("leaves CLAUDE.md alone when it already imports AGENTS.md, and drops Fossel's block", () => {
  const path = join(dir, "CLAUDE.md");
  writeFileSync(path, "@AGENTS.md\n\n# Claude\n", "utf8");
  writeInvocationHint(dir);
  assert.equal(readFileSync(path, "utf8"), "@AGENTS.md\n\n# Claude\n");

  writeFileSync(path, "@AGENTS.md\n\n<!-- fossel:start -->\nold copy\n<!-- fossel:end -->\n", "utf8");
  writeInvocationHint(dir);
  assert.equal(readFileSync(path, "utf8"), "@AGENTS.md\n");
});

test("the managed block in AGENTS.md is under 15 lines including its markers", () => {
  writeInvocationHint(dir);
  const content = readFileSync(join(dir, "AGENTS.md"), "utf8");
  const block = content.slice(content.indexOf("<!-- fossel:start -->"), content.indexOf("<!-- fossel:end -->") + 20);
  const lines = block.split("\n").length;
  assert.ok(lines < 15, `block has ${lines} lines`);
  for (const tool of ["get_context", "search_memory", "remember", "supersede_memory", "delete_memory"]) {
    assert.match(block, new RegExp(`\`${tool}\``));
  }
});

test("writes .cursor/rules/fossel.md when .cursor exists", () => {
  mkdirSync(join(dir, ".cursor"));

  const result = writeInvocationHint(dir);
  assert.ok(result?.includes("fossel.md"));

  const content = readFileSync(join(dir, ".cursor", "rules", "fossel.md"), "utf8");
  assert.match(content, /get_context/);
});

test("writes .kiro/steering/fossel.md when .kiro exists", () => {
  mkdirSync(join(dir, ".kiro"));

  const result = writeInvocationHint(dir);
  assert.ok(result?.includes("fossel.md"));

  const content = readFileSync(join(dir, ".kiro", "steering", "fossel.md"), "utf8");
  assert.match(content, /get_context/);
});

test("still supports the legacy single-file rule targets", () => {
  mkdirSync(join(dir, ".cursor"));
  writeFileSync(join(dir, ".cursor", "rules"), "existing rules\n", "utf8");
  writeFileSync(join(dir, ".windsurfrules"), "windsurf rules\n", "utf8");
  writeFileSync(join(dir, ".clinerules"), "cline rules\n", "utf8");
  writeFileSync(join(dir, ".rules"), "zed rules\n", "utf8");

  const result = writeInvocationHint(dir);
  assert.ok(result?.includes("rules"));
  assert.ok(result?.includes(".windsurfrules"));
  assert.ok(result?.includes(".clinerules"));
  assert.ok(result?.includes(".rules"));

  for (const path of [
    join(dir, ".cursor", "rules"),
    join(dir, ".windsurfrules"),
    join(dir, ".clinerules"),
    join(dir, ".rules"),
  ]) {
    const content = readFileSync(path, "utf8");
    assert.match(content, /fossel:start/);
    assert.match(content, /get_context/);
  }
});

test("the legacy rule files are idempotent too", () => {
  const path = join(dir, ".windsurfrules");
  writeFileSync(path, "rules\n", "utf8");

  writeInvocationHint(dir);
  const first = readFileSync(path, "utf8");
  writeInvocationHint(dir);
  const second = readFileSync(path, "utf8");

  assert.equal(first, second, "second call must not duplicate the block");
});