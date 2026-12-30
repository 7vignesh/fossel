import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDb, initDb } from "../src/db/client.js";

const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");

function runWriter(dbPath: string, label: string, count: number) {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, [tsxCli, "tests/fixtures/concurrent-writer.ts", dbPath, label, String(count)], {
      env: { ...process.env, FOSSEL_EMBEDDINGS: process.env.FOSSEL_EMBEDDINGS },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("concurrent processes writing the same database never fail with SQLITE_BUSY", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-concurrency-"));
  const dbPath = join(dir, "memory.db");
  try {
    // Migrate once up front, as an installed server would have done already.
    initDb(dbPath);
    closeDb();

    const writers = 6;
    const perWriter = 30;
    const results = await Promise.all(
      Array.from({ length: writers }, (_, i) => runWriter(dbPath, `w${i}`, perWriter)),
    );
    for (const r of results) {
      assert.equal(r.code, 0, r.err);
      assert.deepEqual(JSON.parse(r.out), { failures: 0 }, r.err);
    }

    const db = initDb(dbPath);
    const count = (db.prepare("SELECT COUNT(*) AS c FROM memories WHERE repo = 'github.com/acme/concurrency'").get() as { c: number }).c;
    assert.equal(count, writers * perWriter);
    assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
    assert.ok((db.pragma("busy_timeout", { simple: true }) as number) >= 5000);
    closeDb();
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
