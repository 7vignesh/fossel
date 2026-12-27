/**
 * Shared types and pure helpers for the held-out neural hybrid evaluation (#294).
 *
 * The benchmark itself is optional and model-backed; this module holds the
 * dataset shape, metric helpers, weight calibration and go/no-go rules so they
 * can be unit tested without downloading a model or spawning an embedder.
 */

import type { BenchDataset, BenchQuery } from "./harness.js";
import {
  summarize,
  summarizeByCategory,
  type MetricSummary,
  type QueryOutcome,
} from "./metrics.js";

export type Split = "train" | "eval";

export interface NeuralHybridQuery extends BenchQuery {
  /** Fixed split declared in the dataset. `train` is used only to calibrate
   * fusion weights; `eval` is the held-out report surface. */
  split: Split;
  /** Decoys that are deliberately near the target; the target should outrank
   * its hard negatives, not merely appear in the top list. */
  hardNegatives: string[];
  /** Optional query language for multilingual cases. */
  language?: string;
}

export interface NeuralHybridDataset extends Omit<BenchDataset, "queries"> {
  version: number;
  queries: NeuralHybridQuery[];
}

export interface RetrievalMetrics extends MetricSummary {
  /** Mean precision@k = |relevant in top k| / k, averaged over queries. */
  precision: Record<number, number>;
}

export interface HardNegativeSummary {
  queries: number;
  /** Fraction of queries whose top-1 result is a labelled hard negative. */
  decoyTop1Rate: number;
  /** Fraction of queries with any hard negative in the top 3. */
  decoyTop3Rate: number;
  /** Fraction of queries whose target is in the top 3 and ranks above every
   * hard negative. */
  targetAboveDecoyAt3: number;
}

export interface EvalMetrics {
  overall: RetrievalMetrics;
  byCategory: Record<string, RetrievalMetrics>;
  hardNegatives: HardNegativeSummary;
}

export interface WeightCalibrationSample {
  weight: number;
  metrics: RetrievalMetrics;
  hardNegatives: HardNegativeSummary;
}

/** Weight candidates include the shipped default (0.8) and #150's suggested
 * per-external-embedder weight (2), plus a midpoint to expose plateaus. */
export const WEIGHT_CANDIDATES = [0.8, 1.5, 2] as const;
export const DEFAULT_VECTOR_WEIGHT = 0.8;
export const EVAL_LIMIT = 10;
export const CALIBRATION_KS = [1, 3, 10];

const round = (value: number): number => Number(value.toFixed(4));

function mean(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function precisionAtK(outcome: QueryOutcome, k: number): number {
  const relevant = new Set(outcome.relevant);
  let hits = 0;
  for (const id of outcome.retrieved.slice(0, k)) {
    if (relevant.has(id)) {
      hits += 1;
    }
  }
  return hits / k;
}

export function summarizeRetrieval(outcomes: QueryOutcome[]): RetrievalMetrics {
  const base = summarize(outcomes);
  const precision: Record<number, number> = {};
  for (const k of CALIBRATION_KS) {
    precision[k] = round(mean(outcomes.map((outcome) => precisionAtK(outcome, k))));
  }
  return { ...base, precision };
}

export function summarizeRetrievalByCategory(
  labelled: Array<{ category: string; outcome: QueryOutcome }>,
): Record<string, RetrievalMetrics> {
  const out: Record<string, RetrievalMetrics> = {};
  const base = summarizeByCategory(labelled);
  for (const category of Object.keys(base)) {
    const outcomes = labelled
      .filter((item) => item.category === category)
      .map((item) => item.outcome);
    out[category] = summarizeRetrieval(outcomes);
  }
  return out;
}

export function summarizeHardNegatives(
  queries: NeuralHybridQuery[],
  ranked: string[][],
): HardNegativeSummary {
  let decoyTop1 = 0;
  let decoyTop3 = 0;
  let targetAboveDecoyAt3 = 0;
  queries.forEach((query, index) => {
    const list = ranked[index] ?? [];
    const relevant = new Set(query.relevant);
    const decoys = new Set(query.hardNegatives);
    if (list[0] && decoys.has(list[0])) {
      decoyTop1 += 1;
    }
    if (list.slice(0, 3).some((key) => decoys.has(key))) {
      decoyTop3 += 1;
    }
    const targetRank = list.findIndex((key) => relevant.has(key));
    const decoyRank = list.findIndex((key) => decoys.has(key));
    if (
      targetRank !== -1 &&
      targetRank < 3 &&
      (decoyRank === -1 || targetRank < decoyRank)
    ) {
      targetAboveDecoyAt3 += 1;
    }
  });
  const total = queries.length;
  return {
    queries: total,
    decoyTop1Rate: total === 0 ? 0 : round(decoyTop1 / total),
    decoyTop3Rate: total === 0 ? 0 : round(decoyTop3 / total),
    targetAboveDecoyAt3: total === 0 ? 0 : round(targetAboveDecoyAt3 / total),
  };
}

export function evaluateRankings(
  queries: NeuralHybridQuery[],
  ranked: string[][],
): EvalMetrics {
  const labelled = queries.map((query, index) => ({
    category: query.category,
    outcome: {
      retrieved: ranked[index] ?? [],
      relevant: query.relevant,
    } satisfies QueryOutcome,
  }));
  return {
    overall: summarizeRetrieval(labelled.map((item) => item.outcome)),
    byCategory: summarizeRetrievalByCategory(labelled),
    hardNegatives: summarizeHardNegatives(queries, ranked),
  };
}

/**
 * Pick a fusion weight using only train-split evidence. MRR is primary because
 * #150 calibrated against MRR; ties prefer higher top-1 hit rate, precision@3,
 * fewer decoy top-1 mistakes, and finally the shipped default weight.
 */
export function selectWeight(samples: WeightCalibrationSample[]): number {
  if (samples.length === 0) {
    throw new Error("no weight calibration samples");
  }
  const ranked = [...samples].sort((a, b) => {
    const mrr = b.metrics.mrr - a.metrics.mrr;
    if (mrr !== 0) return mrr;
    const top1 = (b.metrics.hitRate[1] ?? 0) - (a.metrics.hitRate[1] ?? 0);
    if (top1 !== 0) return top1;
    const precision = (b.metrics.precision[3] ?? 0) - (a.metrics.precision[3] ?? 0);
    if (precision !== 0) return precision;
    const decoy = a.hardNegatives.decoyTop1Rate - b.hardNegatives.decoyTop1Rate;
    if (decoy !== 0) return decoy;
    const defaultDistance =
      Math.abs(a.weight - DEFAULT_VECTOR_WEIGHT) -
      Math.abs(b.weight - DEFAULT_VECTOR_WEIGHT);
    if (defaultDistance !== 0) return defaultDistance;
    return a.weight - b.weight;
  });
  return ranked[0].weight;
}

export function validateNeuralHybridDataset(dataset: NeuralHybridDataset): string[] {
  const errors: string[] = [];
  if (dataset.version !== 1) {
    errors.push(`unexpected dataset version ${String(dataset.version)}`);
  }
  const memoryKeys = new Set<string>();
  for (const memory of dataset.memories) {
    if (memoryKeys.has(memory.key)) {
      errors.push(`duplicate memory key ${memory.key}`);
    }
    memoryKeys.add(memory.key);
  }
  const memoryNotes = new Set(dataset.memories.map((memory) => memory.note));
  if (memoryNotes.size !== dataset.memories.length) {
    errors.push("memory notes must be unique so labels are unambiguous");
  }
  const queryIds = new Set<string>();
  const categories = new Map<string, Set<Split>>();
  for (const query of dataset.queries) {
    if (queryIds.has(query.id)) {
      errors.push(`duplicate query id ${query.id}`);
    }
    queryIds.add(query.id);
    if (query.split !== "train" && query.split !== "eval") {
      errors.push(`${query.id}: split must be train or eval`);
    }
    const splits = categories.get(query.category) ?? new Set<Split>();
    splits.add(query.split);
    categories.set(query.category, splits);
    if (query.relevant.length === 0) {
      errors.push(`${query.id}: no relevant memories`);
    }
    for (const key of [...query.relevant, ...query.hardNegatives]) {
      if (!memoryKeys.has(key)) {
        errors.push(`${query.id}: unknown memory key ${key}`);
      }
    }
    if (query.hardNegatives.length === 0) {
      errors.push(`${query.id}: missing hard negative`);
    }
    for (const key of query.relevant) {
      if (query.hardNegatives.includes(key)) {
        errors.push(`${query.id}: ${key} is both target and hard negative`);
      }
    }
  }
  for (const [category, splits] of categories) {
    if (!splits.has("train") || !splits.has("eval")) {
      errors.push(`category ${category} must have both train and eval queries`);
    }
  }
  return errors;
}

/** Trivial helper kept here so tests and runner share the split filter. */
export function splitQueries(
  dataset: NeuralHybridDataset,
  split: Split,
): NeuralHybridQuery[] {
  return dataset.queries.filter((query) => query.split === split);
}

/**
 * Go/no-go rule for #294. A neural model is worth keeping as an opt-in path
 * when it beats the better of lexical and hashed hybrid on held-out MRR by at
 * least 0.15 without increasing hard-negative top-1 mistakes. Nothing here
 * changes the default retrieval path; the decision only scopes optional UX.
 */
export interface GoNoGoDecision {
  decision: "go-opt-in" | "no-go";
  scope: string;
  rationale: string[];
}

export function decideNeuralHybrid(
  systems: Array<{
    id: string;
    eval: EvalMetrics;
  }>,
): GoNoGoDecision {
  const baseline = systems.filter(
    (system) => system.id === "lexical" || system.id === "hashed-hybrid",
  );
  const neural = systems.filter((system) => system.id.startsWith("neural-hybrid-"));
  if (baseline.length === 0 || neural.length === 0) {
    return {
      decision: "no-go",
      scope: "no change",
      rationale: ["missing baseline or neural system result"],
    };
  }
  const bestBaselineMrr = Math.max(...baseline.map((s) => s.eval.overall.mrr));
  const bestBaselineDecoyTop1 = Math.min(
    ...baseline.map((s) => s.eval.hardNegatives.decoyTop1Rate),
  );
  const bestNeural = [...neural].sort(
    (a, b) => b.eval.overall.mrr - a.eval.overall.mrr,
  )[0];
  const gains = bestNeural.eval.overall.mrr - bestBaselineMrr;
  const decoyDelta =
    bestNeural.eval.hardNegatives.decoyTop1Rate - bestBaselineDecoyTop1;
  const rationale = [
    `best held-out MRR baseline ${bestBaselineMrr.toFixed(4)}; best neural ${bestNeural.eval.overall.mrr.toFixed(4)} (${bestNeural.id}, delta ${gains.toFixed(4)})`,
    `neural hard-negative top-1 rate ${bestNeural.eval.hardNegatives.decoyTop1Rate.toFixed(4)} vs best baseline ${bestBaselineDecoyTop1.toFixed(4)}`,
    "default retrieval remains dependency-free and unchanged; no mandatory model download",
  ];
  if (gains >= 0.15 && decoyDelta <= 0) {
    return {
      decision: "go-opt-in",
      scope: "existing FOSSEL_EMBEDDER_CMD opt-in path only",
      rationale,
    };
  }
  return {
    decision: "no-go",
    scope: "no production retrieval or UX change",
    rationale,
  };
}
