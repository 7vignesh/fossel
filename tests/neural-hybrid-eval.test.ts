import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  decideNeuralHybrid,
  evaluateRankings,
  selectWeight,
  splitQueries,
  validateNeuralHybridDataset,
  type NeuralHybridDataset,
  type NeuralHybridQuery,
  type WeightCalibrationSample,
} from "../bench/lib/neural-hybrid.js";
import { EMBEDDING_DIM } from "../src/lib/embeddings.js";
import { backfillRepoEmbeddings, vectorSearch } from "../src/lib/vector-index.js";
import { createTestDb, insertMemory } from "./helpers.js";

const BENCH = join(import.meta.dirname, "..", "bench");

function loadDataset(): NeuralHybridDataset {
  return JSON.parse(
    readFileSync(join(BENCH, "datasets", "neural-hybrid.json"), "utf8"),
  ) as NeuralHybridDataset;
}

test("neural-hybrid dataset has a fixed balanced split and labelled hard negatives", () => {
  const dataset = loadDataset();
  assert.deepEqual(validateNeuralHybridDataset(dataset), []);
  assert.equal(dataset.version, 1);
  assert.equal(dataset.memories.length, 72);
  assert.equal(dataset.queries.length, 32);
  assert.equal(splitQueries(dataset, "train").length, 8);
  assert.equal(splitQueries(dataset, "eval").length, 24);

  const categories = [...new Set(dataset.queries.map((query) => query.category))].sort();
  assert.deepEqual(categories, ["hard-negative", "identifier", "multilingual", "paraphrase"]);
  for (const category of categories) {
    const queries = dataset.queries.filter((query) => query.category === category);
    assert.equal(queries.length, 8, `${category} should have 8 queries`);
    assert.equal(queries.filter((query) => query.split === "train").length, 2);
    assert.equal(queries.filter((query) => query.split === "eval").length, 6);
  }

  // Exact identifier queries must point at their target and not at the decoy.
  const byKey = new Map(dataset.memories.map((memory) => [memory.key, memory.note]));
  for (const query of dataset.queries.filter((q) => q.category === "identifier")) {
    const target = byKey.get(query.relevant[0])!.toLowerCase();
    const decoy = byKey.get(query.hardNegatives[0])!.toLowerCase();
    assert.ok(target.includes(query.query.toLowerCase()), `${query.id} target mismatch`);
    assert.ok(!decoy.includes(query.query.toLowerCase()), `${query.id} decoy contains query`);
  }
});

test("neural-hybrid metrics score precision, recall and hard-negative separation", () => {
  const queries: NeuralHybridQuery[] = [
    {
      id: "q1",
      query: "first",
      relevant: ["target-a"],
      hardNegatives: ["decoy-a"],
      category: "test",
      split: "eval",
    },
    {
      id: "q2",
      query: "second",
      relevant: ["target-b"],
      hardNegatives: ["decoy-b"],
      category: "test",
      split: "eval",
    },
  ];
  const metrics = evaluateRankings(queries, [
    ["target-a", "decoy-a"],
    ["decoy-b", "other", "target-b"],
  ]);
  assert.equal(metrics.overall.mrr, 0.6667);
  assert.equal(metrics.overall.precision[3], 0.3333);
  assert.equal(metrics.overall.recall[3], 1);
  assert.equal(metrics.hardNegatives.decoyTop1Rate, 0.5);
  assert.equal(metrics.hardNegatives.decoyTop3Rate, 1);
  assert.equal(metrics.hardNegatives.targetAboveDecoyAt3, 0.5);
});

test("weight calibration selects on the supplied split and prefers 0.8 on ties", () => {
  const sample = (weight: number, mrr: number): WeightCalibrationSample => ({
    weight,
    metrics: {
      queries: 8,
      hitRate: { 1: 0.5, 3: 0.75, 10: 1 },
      recall: { 1: 0.5, 3: 0.75, 10: 1 },
      mrr,
      ndcg: { 1: 0.5, 3: 0.75, 10: 1 },
      precision: { 1: 0.5, 3: 0.25, 10: 0.1 },
    },
    hardNegatives: {
      queries: 8,
      decoyTop1Rate: 0,
      decoyTop3Rate: 0,
      targetAboveDecoyAt3: 0.75,
    },
  });
  assert.equal(selectWeight([sample(0.8, 0.6), sample(1.5, 0.6), sample(2, 0.6)]), 0.8);
  assert.equal(selectWeight([sample(0.8, 0.6), sample(1.5, 0.7), sample(2, 0.65)]), 1.5);
});

test("go/no-go requires a held-out MRR gain without more decoy top-1 mistakes", () => {
  const metrics = (mrr: number, decoyTop1Rate: number) => ({
    overall: {
      queries: 24,
      hitRate: { 1: 0, 3: 0, 10: 0 },
      recall: { 1: 0, 3: 0, 10: 0 },
      mrr,
      ndcg: { 1: 0, 3: 0, 10: 0 },
      precision: { 1: 0, 3: 0, 10: 0 },
    },
    byCategory: {},
    hardNegatives: {
      queries: 24,
      decoyTop1Rate,
      decoyTop3Rate: 0,
      targetAboveDecoyAt3: 0,
    },
  });
  const baseline = { id: "hashed-hybrid", eval: metrics(0.4, 0.04) };
  const go = decideNeuralHybrid([
    baseline,
    { id: "neural-hybrid-minilm", eval: metrics(0.6, 0.04) },
  ]);
  assert.equal(go.decision, "go-opt-in");
  assert.match(go.scope, /FOSSEL_EMBEDDER_CMD/);

  const noGo = decideNeuralHybrid([
    baseline,
    { id: "neural-hybrid-minilm", eval: metrics(0.6, 0.2) },
  ]);
  assert.equal(noGo.decision, "no-go");
  assert.match(noGo.scope, /no production/);
});

test("committed neural-hybrid results record evidence, costs and unchanged defaults", () => {
  const results = JSON.parse(
    readFileSync(join(BENCH, "results", "neural-hybrid.json"), "utf8"),
  ) as {
    generatedBy: string;
    dataset: { queries: number; trainQueries: number; evalQueries: number };
    method: {
      tokenSavingsEstimated: boolean;
      liveGenerativeModelCalled: boolean;
      defaultRetrievalChanged: boolean;
      baselineSnapshotsModified: boolean;
    };
    decision: { decision: string; rationale: string[] };
    results: Array<{
      id: string;
      embedder: { vectorWeight: number | null; calibratedOn: string | null; license: string | null };
      coldStartMs: number;
      indexBuildMs: number;
      storage: { dbSizeKb: number; modelCacheBytes: number; vectorRows: number };
      latencyMs: { retrieval: { p50: number; p95: number } };
      eval: { overall: { mrr: number; recall: Record<number, number>; precision: Record<number, number> } };
      trainCalibration: { splitSize: number; selectedWeight: number } | null;
    }>;
  };
  assert.equal(results.generatedBy, "npm run bench:neural-hybrid");
  assert.equal(results.dataset.queries, 32);
  assert.equal(results.dataset.trainQueries, 8);
  assert.equal(results.dataset.evalQueries, 24);
  assert.equal(results.method.tokenSavingsEstimated, false);
  assert.equal(results.method.liveGenerativeModelCalled, false);
  assert.equal(results.method.defaultRetrievalChanged, false);
  assert.equal(results.method.baselineSnapshotsModified, false);
  assert.ok(["go-opt-in", "no-go"].includes(results.decision.decision));
  assert.ok(results.decision.rationale.length > 0);

  assert.deepEqual(
    results.results.map((result) => result.id),
    [
      "lexical",
      "hashed-hybrid",
      "neural-hybrid-minilm",
      "neural-hybrid-multilingual",
    ],
  );
  for (const result of results.results) {
    assert.ok(result.coldStartMs > 0, `${result.id} cold start`);
    assert.ok(result.indexBuildMs > 0, `${result.id} index build`);
    assert.ok(result.storage.dbSizeKb > 0, `${result.id} database size`);
    assert.ok(result.latencyMs.retrieval.p50 > 0, `${result.id} p50`);
    assert.ok(result.latencyMs.retrieval.p95 >= result.latencyMs.retrieval.p50);
    assert.ok(result.eval.overall.mrr >= 0 && result.eval.overall.mrr <= 1);
    assert.equal(typeof result.eval.overall.precision[3], "number");
    assert.equal(typeof result.eval.overall.recall[3], "number");
    if (result.id === "hashed-hybrid") {
      assert.equal(result.embedder.vectorWeight, 0.8);
      assert.equal(result.storage.vectorRows, 72);
    }
    if (result.id.startsWith("neural-hybrid-")) {
      assert.ok(result.embedder.license, `${result.id} license`);
      assert.ok(result.storage.modelCacheBytes > 0, `${result.id} model cache`);
      assert.equal(result.storage.vectorRows, 72);
      assert.ok(result.trainCalibration);
      assert.equal(result.trainCalibration.splitSize, 8);
      assert.equal(result.trainCalibration.selectedWeight, result.embedder.vectorWeight);
      assert.equal(result.embedder.calibratedOn, "train");
    }
    if (result.id === "lexical") {
      assert.equal(result.storage.vectorRows, 0);
      assert.equal(result.embedder.vectorWeight, null);
    }
  }
});

test("vector search skips incompatible stored dimensions and reindexes them safely", () => {
  const originalFlag = process.env.FOSSEL_EMBEDDINGS;
  const ctx = createTestDb();
  try {
    process.env.FOSSEL_EMBEDDINGS = "1";
    insertMemory(ctx.db, "owner/repo", "alpha memory about routing requests");
    insertMemory(ctx.db, "owner/repo", "beta memory about caching responses");
    backfillRepoEmbeddings(ctx.db, "owner/repo");

    // Simulate a vector written by an embedder with an incompatible dimension.
    ctx.db
      .prepare(
        "UPDATE memory_embeddings SET dim = 384 WHERE memory_rowid = (SELECT MIN(memory_rowid) FROM memory_embeddings)",
      )
      .run();

    const withoutBackfill = vectorSearch(ctx.db, "owner/repo", "routing caching", 10, {
      backfill: false,
    });
    assert.equal(withoutBackfill.length, 1, "mismatched-dimension vector must be skipped");

    const backfilled = vectorSearch(ctx.db, "owner/repo", "routing caching", 10);
    assert.equal(backfilled.length, 2, "backfill must repair the stale vector");
    const dims = ctx.db
      .prepare("SELECT DISTINCT dim FROM memory_embeddings ORDER BY dim")
      .all() as Array<{ dim: number }>;
    assert.deepEqual(
      dims.map((row) => row.dim),
      [EMBEDDING_DIM],
    );
  } finally {
    if (originalFlag === undefined) {
      delete process.env.FOSSEL_EMBEDDINGS;
    } else {
      process.env.FOSSEL_EMBEDDINGS = originalFlag;
    }
    ctx.cleanup();
  }
});
