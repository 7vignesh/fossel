import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { closeDb, initDb } from "../src/db/client.js";
import { registerGetContextTool } from "../src/tools/get-context.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DRIFT_CANDIDATES, fetchRepoContext, fetchRepoContextWithRefs } from "../src/lib/context.js";
import { DEFAULT_DRIFT_WEIGHT } from "../src/lib/fusion.js";
import {
  DRIFT_STATES,
  gitAvailable,
  ingestDrift,
  scoreDriftDetection,
  scoreDriftRetrieval,
  type DriftDataset,
} from "../bench/lib/drift.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATASET = JSON.parse(
  readFileSync(join(HERE, "..", "bench", "datasets", "git-drift.json"), "utf8"),
) as DriftDataset;

const GIT = gitAvailable();

test("git-drift dataset is internally consistent", () => {
  // Every memory points at a declared file and a known drift state; every
  // query points at a memory key. Guards against a typo silently making a case
  // untestable.
  const keys = new Set(DATASET.memories.map((m) => m.key));
  for (const memory of DATASET.memories) {
    assert.ok(DATASET.files[memory.file], `${memory.key} references undeclared file ${memory.file}`);
    assert.ok(DRIFT_STATES.includes(memory.drift), `${memory.key} has unknown drift ${memory.drift}`);
  }
  for (const query of DATASET.queries) {
    assert.ok(query.relevant.length > 0, `${query.id} has no relevant keys`);
    for (const key of query.relevant) {
      assert.ok(keys.has(key), `${query.id} references unknown memory ${key}`);
    }
  }
  // All four states must be represented, or the fixture does not exercise the
  // feature it exists for.
  const states = new Set(DATASET.memories.map((m) => m.drift));
  for (const state of DRIFT_STATES) {
    assert.ok(states.has(state), `no fixture memory in drift state "${state}"`);
  }
});

test("findStaleFileRefs classifies every drift state correctly", { skip: !GIT }, () => {
  const ingest = ingestDrift(DATASET);
  try {
    const result = scoreDriftDetection(ingest, DATASET);
    assert.equal(
      result.accuracy,
      1,
      `expected perfect drift classification, misclassified: ${result.misclassified
        .map((m) => `${m.key}(${m.expected})`)
        .join(", ")}`,
    );
    // The drifted states must each be detected as drifted; unchanged must not.
    for (const state of DRIFT_STATES) {
      const row = result.byState[state];
      assert.equal(row.correct, row.total, `state ${state} had a misclassification`);
    }
  } finally {
    ingest.cleanup();
  }
});

test("the harness is deterministic across repeated runs", { skip: !GIT }, () => {
  const run = () => {
    const ingest = ingestDrift(DATASET);
    try {
      return {
        detection: scoreDriftDetection(ingest, DATASET),
        retrieval: scoreDriftRetrieval(ingest, DATASET),
      };
    } finally {
      ingest.cleanup();
    }
  };
  const a = run();
  const b = run();
  assert.deepEqual(a.detection.byState, b.detection.byState);
  assert.deepEqual(a.retrieval.byCategory, b.retrieval.byCategory);
  assert.deepEqual(a.retrieval.search, b.retrieval.search);
});

test("every drift query retrieves its target memory", { skip: !GIT }, () => {
  const ingest = ingestDrift(DATASET);
  try {
    const retrieval = scoreDriftRetrieval(ingest, DATASET);
    // Plain FTS already finds every target; drift ranking (#30) must not lose any.
    assert.equal(retrieval.search.hitRate[5], 1, "every query should hit@5 before ranking changes");
  } finally {
    ingest.cleanup();
  }
});

test("a working-tree-dirty file reverts to clean when the edit is undone", { skip: !GIT }, () => {
  // Proves the dirty state is really an uncommitted edit, not a committed one:
  // restoring the file from HEAD must clear the drift for that memory.
  const ingest = ingestDrift(DATASET);
  try {
    const dirty = DATASET.memories.find((m) => m.drift === "working-tree-dirty")!;
    const before = scoreDriftDetection(ingest, DATASET);
    assert.ok(before.byState["working-tree-dirty"].correct > 0);

    // Restore the dirty file to its committed content.
    spawnSync("git", ["checkout", "--", dirty.file], { cwd: ingest.dir });
    const stale = scoreDriftDetection(ingest, DATASET);
    // After restoring, that one memory's file is no longer dirty, so the
    // detector must stop flagging it. It is now unchanged, and was expected to
    // be dirty, so it becomes a misclassification.
    assert.ok(
      stale.misclassified.some((m) => m.key === dirty.key && m.detectedDrift === false),
      "restoring the file should clear its working-tree drift",
    );
  } finally {
    ingest.cleanup();
  }
});

// --- drift-aware ranking (#30) ------------------------------------------------

function firstSearchKey(ingest: ReturnType<typeof ingestDrift>, query: string, weight: number, cwd?: string): string | undefined {
  const rows = fetchRepoContext(ingest.db, DATASET.repo, 10, query, { driftWeight: weight, cwd });
  const top = rows.find((row) => row.source === "search");
  return top ? ingest.rowIdToKey.get(top.row_id) : undefined;
}

test("drift weight lifts a drifted near-tie to rank 1, and weight 0 does not", { skip: !GIT }, () => {
  const ingest = ingestDrift(DATASET);
  try {
    for (const id of ["q-contested-worker", "q-contested-ratelimit"]) {
      const q = DATASET.queries.find((x) => x.id === id)!;
      assert.notEqual(firstSearchKey(ingest, q.query, 0, ingest.dir), q.relevant[0], `${id}: baseline`);
      assert.equal(firstSearchKey(ingest, q.query, DEFAULT_DRIFT_WEIGHT, ingest.dir), q.relevant[0], `${id}: default weight`);
    }
  } finally {
    ingest.cleanup();
  }
});

test("drift ranking fails safe: no cwd, or a non-git cwd, leaves ranking unchanged", { skip: !GIT }, () => {
  const ingest = ingestDrift(DATASET);
  const plain = mkdtempSync(join(tmpdir(), "fossel-nogit-"));
  try {
    const q = DATASET.queries.find((x) => x.id === "q-contested-worker")!;
    const baseline = firstSearchKey(ingest, q.query, 0);
    assert.equal(firstSearchKey(ingest, q.query, DEFAULT_DRIFT_WEIGHT), baseline, "no cwd");
    assert.equal(firstSearchKey(ingest, q.query, DEFAULT_DRIFT_WEIGHT, plain), baseline, "non-git cwd");
  } finally {
    rmSync(plain, { recursive: true, force: true });
    ingest.cleanup();
  }
});

test("drift ranking does not move non-contested categories", { skip: !GIT }, () => {
  const ingest = ingestDrift(DATASET);
  try {
    const off = scoreDriftRetrieval(ingest, DATASET, 10, 0).byCategory;
    const on = scoreDriftRetrieval(ingest, DATASET, 10).byCategory;
    for (const category of Object.keys(off).filter((name) => name !== "contested")) {
      assert.equal(on[category].mrr, off[category].mrr, `${category} MRR must not change`);
    }
    assert.equal(on.contested.mrr, 1);
  } finally {
    ingest.cleanup();
  }
});

test("get_context shares one drift check for ranking, pinned and recent markers", { skip: !GIT }, async (t) => {
  const ingest = ingestDrift(DATASET);
  const previous = process.env.FOSSEL_WORKSPACE;
  try {
    process.env.FOSSEL_WORKSPACE = ingest.dir;
    const db = initDb(join(ingest.dir, "memory.db"));
    const pinned = DATASET.memories.find((m) => m.drift === "deleted")!;
    db.prepare("UPDATE memories SET pinned = 1 WHERE rowid = ?").run(ingest.keyToRowId.get(pinned.key));
    type Handler = (args: object) => Promise<{ content: { text: string }[] }>;
    let run: Handler | undefined;
    registerGetContextTool({
      registerTool: (_name: string, _config: object, handler: Handler) => { run = handler; },
    } as unknown as McpServer);
    assert.ok(run);

    const spawn = t.mock.method(childProcess, "spawnSync");
    syncBuiltinESMExports();
    const query = DATASET.queries.find((q) => q.id === "q-contested-worker")!.query;
    const result = await run({ repo: DATASET.repo, query, limit: 50, format: "text" });
    const text = result.content[0].text;
    for (const memory of DATASET.memories.filter((m) => m.drift !== "unchanged")) {
      assert.ok(text.includes(`may be stale: ${memory.file}`), memory.key);
    }
    const git = spawn.mock.calls.filter(({ arguments: args }) => args[0] === "git");
    assert.equal(git.filter(({ arguments: args }) => args[1]?.[0] === "status").length, 1);
    // Repo identity may be resolved separately on the first call.
    const blobs = git.filter(({ arguments: [, args] }) =>
      args?.[0] === "cat-file" || (args?.[0] === "rev-parse" && args[1]?.startsWith("HEAD:")),
    );
    assert.equal(blobs.length, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.FOSSEL_WORKSPACE;
    else process.env.FOSSEL_WORKSPACE = previous;
    closeDb();
    ingest.cleanup();
  }
});

test("drift outside the ranking window gets a marker but no bonus", { skip: !GIT }, () => {
  const limit = DRIFT_CANDIDATES + 1;
  const ingest = ingestDrift({
    name: "ranking window",
    repo: DATASET.repo,
    files: { "shared.ts": "initial" },
    memories: Array.from({ length: limit }, (_, i) => ({
      key: String(i), file: "shared.ts", note: `scheduler ${i} shared.ts`, drift: "unchanged" as const,
    })),
    queries: [],
  });
  try {
    const { db, dir: cwd } = ingest;
    const options = { cwd, recordAccess: false };
    const before = fetchRepoContext(db, DATASET.repo, limit, "scheduler", options);
    assert.equal(before.length, limit);
    const last = before[limit - 1].row_id;
    db.prepare("UPDATE memory_file_refs SET blob_sha = ? WHERE memory_rowid = ?").run("0".repeat(40), last);
    const { rows, staleRefs } = fetchRepoContextWithRefs(db, DATASET.repo, limit, "scheduler", {
      ...options, driftWeight: 1,
    });
    assert.ok(staleRefs?.has(last));
    assert.deepEqual(rows, before);
  } finally {
    ingest.cleanup();
  }
});
