/**
 * Shared types and pure validation helpers for the vector scaling benchmark
 * (#296).
 */

import type { MetricSummary } from "./metrics.js";
import type { LatencyStats } from "./latency.js";
import type { BenchDataset } from "./harness.js";

export const SCALING_LIMIT = 10;
export const WARMUP_QUERIES = 5;
export const RERANK_POOL = 20;

export const SCALING_SYSTEM_IDS = [
  "fossel-fts",
  "fossel-vector-scan",
  "sqlite-vec-knn",
  "sqlite-vec-bounded-rerank",
] as const;
export type ScalingSystemId = (typeof SCALING_SYSTEM_IDS)[number];

export interface ScalingTimings {
  openAndMigrateMs: number;
  insertMemoriesMs: number;
  embeddingBackfillMs: number;
  sqliteVecLoadMs: number;
  vecIndexBuildMs: number;
  totalBuildMs: number;
  coldStartMs: number;
  indexBuildMs: number;
  firstQueryMs: number;
}

export interface ScalingStorage {
  dbSizeKb: number;
  vectorRows: number;
  vectorDim: number;
  rawVectorKb: number;
  vec0Rows: number;
}

export interface ScalingMemory {
  rssBaselineMb: number;
  rssAfterBuildMb: number;
  rssPeakQueryMb: number;
  rssPeakDeltaMb: number;
  heapPeakQueryMb: number;
}

export interface ScalingQuality {
  overall: MetricSummary;
  byCategory: Record<string, MetricSummary>;
}

export interface RankingParityMismatch {
  id: string;
  scanKeys: string[];
  vecKeys: string[];
}

export interface RankingParity {
  queries: number;
  limit: number;
  identicalQueries: number;
  sameSetQueries: number;
  mismatches: RankingParityMismatch[];
}

export interface ScalingSystemResult {
  id: ScalingSystemId;
  label: string;
  size: number;
  timings: ScalingTimings;
  storage: ScalingStorage;
  memory: ScalingMemory;
  latencyMs: Record<string, LatencyStats>;
  quality: ScalingQuality;
  rankingParity?: RankingParity;
  notes: string[];
}

export interface ScalingDatasetValidation {
  errors: string[];
  memories: number;
  queries: number;
}

function normalizeForMatch(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * Validate the deterministic scaling corpus before it is ingested: exact size,
 * unique keys/notes, the fixed 15/15 symbol/paraphrase query split, labelled
 * targets that exist, exact-symbol queries appearing only in their target, and
 * no exact-symbol query string appearing in a generated filler.
 */
export function validateVectorScalingDataset(
  dataset: BenchDataset,
  expectedSize: number,
): string[] {
  const errors: string[] = [];
  if (dataset.memories.length !== expectedSize) {
    errors.push(
      `expected ${expectedSize} memories, got ${dataset.memories.length}`,
    );
  }
  const keys = new Set<string>();
  const notes = new Set<string>();
  for (const memory of dataset.memories) {
    if (keys.has(memory.key)) {
      errors.push(`duplicate memory key ${memory.key}`);
    }
    keys.add(memory.key);
    if (notes.has(memory.note)) {
      errors.push(`duplicate memory note for ${memory.key}`);
    }
    notes.add(memory.note);
  }
  if (dataset.queries.length !== 30) {
    errors.push(`expected 30 queries, got ${dataset.queries.length}`);
  }
  const symbolQueries = dataset.queries.filter((query) => query.category === "symbol");
  const paraphraseQueries = dataset.queries.filter(
    (query) => query.category === "paraphrase",
  );
  if (symbolQueries.length !== 15) {
    errors.push(`expected 15 symbol queries, got ${symbolQueries.length}`);
  }
  if (paraphraseQueries.length !== 15) {
    errors.push(`expected 15 paraphrase queries, got ${paraphraseQueries.length}`);
  }
  for (const query of dataset.queries) {
    if (query.relevant.length !== 1) {
      errors.push(`${query.id}: expected exactly one relevant key`);
    }
    for (const key of query.relevant) {
      if (!keys.has(key)) {
        errors.push(`${query.id}: unknown relevant key ${key}`);
      }
    }
  }
  for (const query of symbolQueries) {
    const needle = normalizeForMatch(query.query);
    const hits = dataset.memories
      .filter((memory) => memory.note.toLowerCase().includes(needle))
      .map((memory) => memory.key);
    if (
      hits.length !== 1 ||
      hits[0] !== query.relevant[0] ||
      !query.relevant.every((key) => hits.includes(key))
    ) {
      errors.push(
        `${query.id}: exact query "${query.query}" must occur only in target ${query.relevant.join(",")}; found ${hits.join(",") || "none"}`,
      );
    }
  }
  return errors;
}

export function validateVectorScalingDatasetDetailed(
  dataset: BenchDataset,
  expectedSize: number,
): ScalingDatasetValidation {
  return {
    errors: validateVectorScalingDataset(dataset, expectedSize),
    memories: dataset.memories.length,
    queries: dataset.queries.length,
  };
}

export const MIN_P95_SPEEDUP = 2;
export const MIN_RERANK_MRR_GAIN = 0.05;
export const MAX_CATEGORY_MRR_REGRESSION = 0.02;

export interface VectorScalingDecisionEvidence {
  largestSize: number;
  scanP95Ms: number;
  vecKnnP95Ms: number;
  p95Speedup: number;
  scanMrr: number;
  ftsMrr: number;
  rerankMrr: number;
  rerankFtsGain: number;
  worstFtsCategoryMrrDelta: number;
  paritySameSetComplete: boolean;
  parityExactOrderComplete: boolean;
  qualityMatches: boolean;
}

export interface VectorScalingDecision {
  decision: "go-follow-up" | "no-go";
  scope: string;
  rationale: string[];
  criteria: Record<string, boolean>;
  evidence: VectorScalingDecisionEvidence | null;
}

/**
 * Go/no-go rule for #296. Default retrieval is left unchanged. A follow-up is
 * justified only when, at the largest corpus:
 *
 *   1. sqlite-vec KNN returns quality metrics identical to production
 *      vectorSearch and the same top-10 result set for every query at every
 *      size (exact ordering can differ on near-ties; recorded separately),
 *   2. vec0 p95 query latency is at least 2x faster than the production scan
 *      (and saves at least 2 ms),
 *   3. bounded vec0+FTS rerank improves overall MRR by at least 0.05 over the
 *      shipped lexical FTS baseline without regressing any query category by
 *      more than 0.02.
 *
 * A passing result is only a scoped follow-up signal: the default stays
 * unchanged and sqlite-vec remains a benchmark-only native extension that
 * would need cross-platform verification and maintainer review.
 */
export function decideVectorScaling(
  results: ScalingSystemResult[],
): VectorScalingDecision {
  const sizes = [...new Set(results.map((result) => result.size))].sort(
    (a, b) => a - b,
  );
  const largestSize = sizes[sizes.length - 1];
  const atLargest = results.filter((result) => result.size === largestSize);
  const fts = atLargest.find((result) => result.id === "fossel-fts");
  const scan = atLargest.find((result) => result.id === "fossel-vector-scan");
  const vecKnn = atLargest.find((result) => result.id === "sqlite-vec-knn");
  const rerank = atLargest.find(
    (result) => result.id === "sqlite-vec-bounded-rerank",
  );
  if (!fts || !scan || !vecKnn || !rerank) {
    return {
      decision: "no-go",
      scope: "no production retrieval or default change",
      rationale: ["missing FTS, scan, vec0 KNN or bounded rerank result"],
      criteria: {},
      evidence: null,
    };
  }

  const parityResults = results.filter(
    (result) => result.id === "sqlite-vec-knn" && result.rankingParity,
  );
  const paritySameSetComplete =
    parityResults.length > 0 &&
    parityResults.every(
      (result) =>
        result.rankingParity!.sameSetQueries === result.rankingParity!.queries,
    );
  const parityExactOrderComplete =
    parityResults.length > 0 &&
    parityResults.every(
      (result) =>
        result.rankingParity!.identicalQueries === result.rankingParity!.queries,
    );
  const qualityMatches = results
    .filter((result) => result.id === "fossel-vector-scan")
    .every((scanResult) => {
      const vecResult = results.find(
        (result) =>
          result.id === "sqlite-vec-knn" && result.size === scanResult.size,
      );
      if (!vecResult) {
        return false;
      }
      return (
        JSON.stringify(vecResult.quality) ===
        JSON.stringify(scanResult.quality)
      );
    });

  const scanP95Ms = scan.latencyMs.total.p95;
  const vecKnnP95Ms = vecKnn.latencyMs.total.p95;
  const p95Speedup = vecKnnP95Ms > 0 ? scanP95Ms / vecKnnP95Ms : 0;
  const scanMrr = scan.quality.overall.mrr;
  const ftsMrr = fts.quality.overall.mrr;
  const rerankMrr = rerank.quality.overall.mrr;
  const rerankFtsGain = rerankMrr - ftsMrr;
  const categoryIds = new Set([
    ...Object.keys(fts.quality.byCategory),
    ...Object.keys(rerank.quality.byCategory),
  ]);
  let worstFtsCategoryMrrDelta = 0;
  for (const category of categoryIds) {
    const before = fts.quality.byCategory[category]?.mrr ?? 0;
    const after = rerank.quality.byCategory[category]?.mrr ?? 0;
    worstFtsCategoryMrrDelta = Math.min(
      worstFtsCategoryMrrDelta,
      after - before,
    );
  }

  const criteria: Record<string, boolean> = {
    vec_knn_same_set_parity: paritySameSetComplete,
    vec_knn_quality_matches_scan: qualityMatches,
    p95_speedup_at_least_2x: p95Speedup >= MIN_P95_SPEEDUP,
    p95_saves_at_least_2ms: scanP95Ms - vecKnnP95Ms >= 2,
    rerank_mrr_gain_at_least_0_05_over_fts:
      rerankFtsGain >= MIN_RERANK_MRR_GAIN,
    rerank_no_category_regression_vs_fts:
      worstFtsCategoryMrrDelta >= -MAX_CATEGORY_MRR_REGRESSION,
  };
  const passed = Object.values(criteria).every(Boolean);

  const rationale = [
    `largest corpus ${largestSize.toLocaleString("en-US")}: production scan p95 ${scanP95Ms.toFixed(2)} ms vs vec0 KNN p95 ${vecKnnP95Ms.toFixed(2)} ms (${p95Speedup.toFixed(2)}x speedup)`,
    `scan-vs-vec0 top-10 parity: same-set ${paritySameSetComplete ? "complete at every size" : "incomplete"}; exact order ${parityExactOrderComplete ? "complete at every size" : "differs on near-ties"}; quality ${qualityMatches ? "identical" : "differs"}`,
    `bounded rerank MRR ${rerankMrr.toFixed(4)} vs shipped FTS ${ftsMrr.toFixed(4)} (delta ${rerankFtsGain >= 0 ? "+" : ""}${rerankFtsGain.toFixed(4)}) and vs vector scan ${scanMrr.toFixed(4)}; worst category delta vs FTS ${worstFtsCategoryMrrDelta.toFixed(4)}`,
    "default retrieval remains unchanged; sqlite-vec stays a benchmark-only devDependency (native extension) and no runtime dependency is added",
  ];
  const evidence: VectorScalingDecisionEvidence = {
    largestSize,
    scanP95Ms,
    vecKnnP95Ms,
    p95Speedup,
    scanMrr,
    ftsMrr,
    rerankMrr,
    rerankFtsGain,
    worstFtsCategoryMrrDelta,
    paritySameSetComplete,
    parityExactOrderComplete,
    qualityMatches,
  };
  if (passed) {
    rationale.push(
      "criteria passed as a follow-up signal only: cross-platform native-extension availability, packaging and maintainer review are still required before any optional production path",
    );
    return {
      decision: "go-follow-up",
      scope:
        "optional opt-in follow-up evaluation only; no default retrieval change in this PR",
      rationale,
      criteria,
      evidence,
    };
  }
  return {
    decision: "no-go",
    scope: "no production retrieval or default change",
    rationale,
    criteria,
    evidence,
  };
}
