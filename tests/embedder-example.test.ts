import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

// The reference embedder (examples/embedder-transformers.mjs) is the user's
// script, not part of Fossel. These tests cover only the paths that need no
// model: running it from a directory where transformers.js cannot be resolved,
// so they stay offline and fast.

const SOURCE = join(import.meta.dirname, "..", "examples", "embedder-transformers.mjs");

let dir: string;
let script: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-embedder-example-"));
  script = join(dir, "embedder-transformers.mjs");
  copyFileSync(SOURCE, script);
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(input: string) {
  return spawnSync(process.execPath, [script], { input, encoding: "utf8", cwd: dir });
}

test("empty input succeeds and prints nothing", () => {
  const result = run("");
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
});

test("a missing transformers.js exits non-zero with install instructions", () => {
  for (const input of ['"first"\n"second"\n', "a single raw text"]) {
    const result = run(input);
    assert.notEqual(result.status, 0, "Fossel relies on a non-zero exit to fall back");
    assert.equal(result.stdout, "", "no partial output on failure");
    assert.match(result.stderr, /npm i @huggingface\/transformers/);
  }
});
