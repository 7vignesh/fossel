import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildVectorScalingDataset,
  VECTOR_SCALING_SEED,
  VECTOR_SCALING_SIZES,
} from "../bench/datasets/vector-scaling.js";
import {
  decideVectorScaling,
  validateVectorScalingDataset,
  type ScalingSystemId,
  type ScalingSystemResult,
} from "../bench/lib/vector-scaling.js";
import type { MetricSummary } from "../bench/lib/metrics.js";

const BENCH = join(import.meta.dirname, "..", "bench");

function metric(
  mrr: number,
  hitRate: Record<number, number> = { 1: mrr > 0 ? 1 : 0, 3: mrr > 0 ? 1 : 0, 5: mrr > 0 ? 1 : 0, 10: mrr > 0 ? 1 : 0 },
): MetricSummary {
  return {
    queries: 30,
    hitRate,
    recall: { ...hitRate },
    mrr,
    ndcg: { 1: mrr, 3: mrr, 5: mrr, 10: mrr },
  };
}

function quality(mrr: number, byCategory: Record<string, MetricSummary> = {}) {
  return {
    overall: metric(mrr),
    byCategory: {
      symbol: metric(mrr),
      paraphrase: metric(mrr),
      ...byCategory,
    },
  };
}

function result(
  id: ScalingSystemId,
  size: number,
  options: {
    mrr?: number;
    p95Ms?: number;
    parity?: ScalingSystemResult["rankingParity"];
    qualityOverride?: ScalingSystemResult["quality"];
  } = {},
): ScalingSystemResult {
  const mrr = options.mrr ?? 0.5;
  const p95Ms = options.p95Ms ?? 10;
  return {
    id,
    label: id,
    size,
    timings: {
      openAndMigrateMs: 1,
      insertMemoriesMs: 1,
      embeddingBackfillMs: 1,
      sqliteVecLoadMs: id.startsWith("sqlite-vec") ? 1 : 0,
      vecIndexBuildMs: id.startsWith("sqlite-vec") ? 1 : 0,
      totalBuildMs: 3,
      coldStartMs: 2,
      indexBuildMs: 2,
      firstQueryMs: 5,
    },
    storage: {
      dbSizeKb: 100,
      vectorRows: size,
      vectorDim: 256,
      rawVectorKb: 1,
      vec0Rows: id.startsWith("sqlite-vec") ? size : 0,
    },
    memory: {
      rssBaselineMb: 50,
      rssAfterBuildMb: 60,
      rssPeakQueryMb: 65,
      rssPeakDeltaMb: 5,
      heapPeakQueryMb: 20,
    },
    latencyMs: {
      total: { n: 30, p50: p95Ms, p95: p95Ms, mean: p95Ms, min: p95Ms, max: p95Ms },
    },
    quality: options.qualityOverride ?? quality(mrr),
    rankingParity: options.parity,
    notes: [],
  };
}

function parity(
  identicalQueries: number,
  sameSetQueries: number,
): NonNullable<ScalingSystemResult["rankingParity"]> {
  return {
    queries: 30,
    limit: 10,
    identicalQueries,
    sameSetQueries,
    mismatches:
      identicalQueries === 30
        ? []
        : [
            {
              id: "s01",
              scanKeys: ["a", "b"],
              vecKeys: ["b", "a"],
            },
          ],
  };
}

test("vector-scaling corpora are deterministic, labelled 15/15 and unique at 1k/10k/50k", () => {
  assert.deepEqual([...VECTOR_SCALING_SIZES], [1000, 10000, 50000]);
  for (const size of VECTOR_SCALING_SIZES) {
    const dataset = buildVectorScalingDataset(size, VECTOR_SCALING_SEED);
    assert.equal(dataset.memories.length, size);
    assert.equal(dataset.queries.length, 30);
    assert.deepEqual(validateVectorScalingDataset(dataset, size), []);
    assert.equal(dataset.queries.filter((query) => query.category === "symbol").length, 15);
    assert.equal(
      dataset.queries.filter((query) => query.category === "paraphrase").length,
      15,
    );
    assert.equal(
      new Set(dataset.memories.map((memory) => memory.key)).size,
      size,
    );
    assert.equal(
      new Set(dataset.memories.map((memory) => memory.note)).size,
      size,
    );
  }
  const first = buildVectorScalingDataset(1000, VECTOR_SCALING_SEED);
  const second = buildVectorScalingDataset(1000, VECTOR_SCALING_SEED);
  assert.deepEqual(first, second);
  const otherSeed = buildVectorScalingDataset(1000, VECTOR_SCALING_SEED + 1);
  assert.notDeepEqual(first.memories, otherSeed.memories);
});

test("vector-scaling validation rejects broken labels, duplicates and symbol leakage", () => {
  const dataset = buildVectorScalingDataset(1000, VECTOR_SCALING_SEED);
  assert.deepEqual(validateVectorScalingDataset(dataset, 1000), []);

  const wrongSize = JSON.parse(JSON.stringify(dataset));
  wrongSize.memories.pop();
  assert.ok(
    validateVectorScalingDataset(wrongSize, 1000).some((error) =>
      error.includes("expected 1000 memories"),
    ),
  );

  const duplicateKey = JSON.parse(JSON.stringify(dataset));
  duplicateKey.memories[1].key = duplicateKey.memories[0].key;
  assert.ok(
    validateVectorScalingDataset(duplicateKey, 1000).some((error) =>
      error.includes("duplicate memory key"),
    ),
  );

  const unknownRelevant = JSON.parse(JSON.stringify(dataset));
  unknownRelevant.queries[0].relevant = ["missing-key"];
  assert.ok(
    validateVectorScalingDataset(unknownRelevant, 1000).some((error) =>
      error.includes("unknown relevant key"),
    ),
  );

  const symbolQuery = dataset.queries.find((query) => query.category === "symbol")!;
  const leaked = JSON.parse(JSON.stringify(dataset));
  const filler = leaked.memories.find((memory: { key: string }) => memory.key.startsWith("f-x-"))!;
  filler.note = `${filler.note} ${symbolQuery.query}`;
  assert.ok(
    validateVectorScalingDataset(leaked, 1000).some((error) =>
      error.includes("must occur only in target"),
    ),
  );

  const missingQuery = JSON.parse(JSON.stringify(dataset));
  missingQuery.queries.pop();
  assert.ok(
    validateVectorScalingDataset(missingQuery, 1000).some((error) =>
      error.includes("expected 30 queries"),
    ),
  );
});

test("vector-scaling decision requires parity, latency speedup and a 0.05 MRR gain over FTS", () => {
  const size = 50_000;
  const build = (
    overrides: {
      ftsMrr?: number;
      rerankMrr?: number;
      scanP95Ms?: number;
      vecP95Ms?: number;
      vecParity?: ScalingSystemResult["rankingParity"];
      vecQuality?: ScalingSystemResult["quality"];
    } = {},
  ): ScalingSystemResult[] => [
    result("fossel-fts", size, { mrr: overrides.ftsMrr ?? 0.5, p95Ms: 5 }),
    result("fossel-vector-scan", size, {
      mrr: 0.3,
      p95Ms: overrides.scanP95Ms ?? 600,
    }),
    result("sqlite-vec-knn", size, {
      mrr: 0.3,
      p95Ms: overrides.vecP95Ms ?? 30,
      parity: overrides.vecParity ?? parity(30, 30),
      qualityOverride: overrides.vecQuality,
    }),
    result("sqlite-vec-bounded-rerank", size, {
      mrr: overrides.rerankMrr ?? 0.6,
      p95Ms: 40,
    }),
  ];

  const go = decideVectorScaling(build());
  assert.equal(go.decision, "go-follow-up");
  assert.equal(go.evidence?.paritySameSetComplete, true);
  assert.equal(go.evidence?.qualityMatches, true);
  assert.ok(go.criteria.rerank_mrr_gain_at_least_0_05_over_fts);
  assert.match(go.scope, /optional|no default retrieval change/i);

  const nearTie = decideVectorScaling(build({ vecParity: parity(29, 30) }));
  assert.equal(nearTie.decision, "go-follow-up");
  assert.equal(nearTie.evidence?.paritySameSetComplete, true);
  assert.equal(nearTie.evidence?.parityExactOrderComplete, false);

  const smallGain = decideVectorScaling(build({ ftsMrr: 0.5, rerankMrr: 0.53 }));
  assert.equal(smallGain.decision, "no-go");
  assert.equal(smallGain.criteria.rerank_mrr_gain_at_least_0_05_over_fts, false);

  const noSpeedup = decideVectorScaling(build({ scanP95Ms: 31, vecP95Ms: 30 }));
  assert.equal(noSpeedup.decision, "no-go");
  assert.equal(noSpeedup.criteria.p95_speedup_at_least_2x, false);

  const parityGap = decideVectorScaling(build({ vecParity: parity(29, 29) }));
  assert.equal(parityGap.decision, "no-go");
  assert.equal(parityGap.criteria.vec_knn_same_set_parity, false);

  const qualityDiff = decideVectorScaling(
    build({
      vecQuality: quality(0.3, { symbol: metric(0.1) }),
    }),
  );
  assert.equal(qualityDiff.decision, "no-go");
  assert.equal(qualityDiff.criteria.vec_knn_quality_matches_scan, false);

  const missing = decideVectorScaling(build().filter((item) => item.id !== "fossel-fts"));
  assert.equal(missing.decision, "no-go");
  assert.equal(missing.evidence, null);
});

test("committed vector-scaling results record parity, storage, memory, latency and quality", () => {
  const payload = JSON.parse(
    readFileSync(join(BENCH, "results", "vector-scaling.json"), "utf8"),
  ) as {
    generatedBy: string;
    dataset: {
      seed: number;
      sizes: number[];
      queries: number;
      queryCategories: Record<string, number>;
      synthetic: boolean;
    };
    method: {
      limit: number;
      warmupQueries: number;
      timedQueries: number;
      rerankPool: number;
      embedding: string;
      defaultRetrievalChanged: boolean;
      runtimeDependencyAdded: boolean;
      existingDefaultBenchmarksModified: boolean;
      liveGenerativeModelCalled: boolean;
      tokenSavingsEstimated: boolean;
    };
    environment: { sqliteVec: string; node: string };
    decision: {
      decision: string;
      scope: string;
      rationale: string[];
      criteria: Record<string, boolean>;
      evidence: Record<string, unknown> | null;
    };
    results: ScalingSystemResult[];
  };
  assert.equal(payload.generatedBy, "npm run bench:vector-scaling");
  assert.equal(payload.dataset.seed, VECTOR_SCALING_SEED);
  assert.deepEqual(payload.dataset.sizes, [...VECTOR_SCALING_SIZES]);
  assert.equal(payload.dataset.queries, 30);
  assert.deepEqual(payload.dataset.queryCategories, { symbol: 15, paraphrase: 15 });
  assert.equal(payload.dataset.synthetic, true);
  assert.equal(payload.method.limit, 10);
  assert.equal(payload.method.warmupQueries, 5);
  assert.equal(payload.method.timedQueries, 30);
  assert.equal(payload.method.rerankPool, 20);
  assert.equal(payload.method.defaultRetrievalChanged, false);
  assert.equal(payload.method.runtimeDependencyAdded, false);
  assert.equal(payload.method.existingDefaultBenchmarksModified, false);
  assert.equal(payload.method.liveGenerativeModelCalled, false);
  assert.equal(payload.method.tokenSavingsEstimated, false);
  assert.ok(payload.environment.node.length > 0);
  assert.ok(payload.environment.sqliteVec.length > 0);

  assert.equal(payload.results.length, VECTOR_SCALING_SIZES.length * 4);
  for (const size of VECTOR_SCALING_SIZES) {
    const atSize = payload.results.filter((item) => item.size === size);
    assert.deepEqual(
      atSize.map((item) => item.id),
      [
        "fossel-fts",
        "fossel-vector-scan",
        "sqlite-vec-knn",
        "sqlite-vec-bounded-rerank",
      ],
    );
    for (const item of atSize) {
      assert.equal(item.quality.overall.queries, 30);
      assert.ok(item.quality.overall.mrr >= 0 && item.quality.overall.mrr <= 1);
      assert.ok(item.quality.byCategory.symbol);
      assert.ok(item.quality.byCategory.paraphrase);
      assert.equal(item.storage.vectorDim, 256);
      assert.ok(item.storage.dbSizeKb > 0);
      assert.ok(item.memory.rssPeakQueryMb > 0);
      assert.ok(item.latencyMs.total.p50 > 0);
      assert.ok(item.latencyMs.total.p95 >= item.latencyMs.total.p50);
      assert.ok(item.timings.coldStartMs >= 0);
      assert.ok(item.timings.firstQueryMs > 0);
      if (item.id === "fossel-fts") {
        assert.equal(item.storage.vectorRows, 0);
        assert.equal(item.storage.rawVectorKb, 0);
        assert.equal(item.storage.vec0Rows, 0);
        assert.equal(item.timings.embeddingBackfillMs, 0);
      } else {
        assert.equal(item.storage.vectorRows, size);
        assert.ok(item.storage.rawVectorKb > 0);
      }
      if (item.id === "sqlite-vec-knn") {
        assert.ok(item.rankingParity);
        assert.equal(item.rankingParity.queries, 30);
        assert.equal(item.rankingParity.limit, 10);
        assert.equal(
          item.rankingParity.mismatches.length,
          30 - item.rankingParity.identicalQueries,
        );
      } else {
        assert.equal(item.rankingParity, undefined);
      }
    }
  }

  const byKey = new Map(
    payload.results.map((item) => [`${item.id}@${item.size}`, item]),
  );
  for (const size of VECTOR_SCALING_SIZES) {
    const scan = byKey.get(`fossel-vector-scan@${size}`)!;
    const vec = byKey.get(`sqlite-vec-knn@${size}`)!;
    assert.deepEqual(vec.quality, scan.quality);
    assert.equal(vec.rankingParity!.sameSetQueries, vec.rankingParity!.queries);
    assert.equal(byKey.get(`fossel-fts@${size}`)!.storage.vec0Rows, 0);
    assert.equal(vec.storage.vec0Rows, size);
  }

  assert.ok(["no-go", "go-follow-up"].includes(payload.decision.decision));
  assert.ok(payload.decision.rationale.length > 0);
  assert.ok(payload.decision.evidence);
  assert.equal(payload.decision.evidence.largestSize, 50_000);
  assert.deepEqual(
    decideVectorScaling(payload.results).criteria,
    payload.decision.criteria,
  );
});
