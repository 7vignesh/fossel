import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalSnapshot, snapshotsMatch } from "../bench/lib/snapshot.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

test("the same content matches whatever the line endings", () => {
  const lf = '{\n  "a": 1,\n  "b": [2, 3]\n}';
  assert.ok(snapshotsMatch(lf, lf));
  assert.ok(snapshotsMatch(lf.replace(/\n/g, "\r\n"), lf));
  assert.ok(snapshotsMatch(lf, `${lf}\n`));
  assert.ok(snapshotsMatch(`${lf.replace(/\n/g, "\r\n")}\r\n`, lf));
});

test("a changed value is still a difference", () => {
  const a = '{\n  "mrr": 0.8636\n}';
  const b = '{\n  "mrr": 0.8637\n}';
  assert.equal(snapshotsMatch(a, b), false);
  assert.equal(snapshotsMatch(a.replace(/\n/g, "\r\n"), b), false);
});

test("whitespace inside a line is not forgiven", () => {
  assert.equal(snapshotsMatch('{"a": 1}', '{"a":  1}'), false);
});

test("a lone carriage return is left alone", () => {
  // Only CRLF pairs are line endings here. A bare CR would be content.
  assert.equal(canonicalSnapshot("a\rb"), "a\rb");
});

// --- the real command, on a CRLF copy of the committed snapshot ---------------

function benchCheck(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [tsxCli, join(ROOT, "bench", "run.ts"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("bench --check passes against a CRLF copy and fails against a changed one", { timeout: 120_000 }, () => {
  const snapshotPath = join(ROOT, "bench", "results", "repo-memory.json");
  const original = readFileSync(snapshotPath, "utf8");
  const backup = mkdtempSync(join(tmpdir(), "fossel-bench-snap-"));
  copyFileSync(snapshotPath, join(backup, "repo-memory.json"));
  try {
    const lf = original.replace(/\r\n/g, "\n");

    writeFileSync(snapshotPath, lf.replace(/\n/g, "\r\n"), "utf8");
    const crlf = benchCheck(["--check"]);
    assert.equal(crlf.status, 0, `CRLF snapshot should match:\n${crlf.stdout}\n${crlf.stderr}`);
    assert.match(crlf.stdout, /Results match the committed snapshot/);

    writeFileSync(snapshotPath, lf.replace(/"mrr": ([0-9.]+)/, (_m, v) => `"mrr": ${(Number(v) + 0.001).toFixed(4)}`).replace(/\n/g, "\r\n"), "utf8");
    const changed = benchCheck(["--check"]);
    assert.equal(changed.status, 1, "a changed metric must still fail the check");
    assert.match(changed.stderr, /Results differ from the committed snapshot/);
  } finally {
    // Restore exactly what was on disk, line endings included.
    writeFileSync(snapshotPath, original, "utf8");
    rmSync(backup, { recursive: true, force: true });
  }
});
