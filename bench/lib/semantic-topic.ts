/**
 * Shared types and pure helpers for the semantic-aware topic eligibility
 * evaluation (#295).
 *
 * The benchmark itself is optional and can use the same local neural embedders
 * as #294; this module holds dataset validation, candidate eligibility,
 * threshold/margin calibration and metric aggregation so they can be unit
 * tested without downloading a model or spawning an embedder.
 */

import type { NeuralHybridDataset, Split } from "./neural-hybrid.js";

export const SEMANTIC_TOPIC_MAX_MEMORIES = 3;
export const MIN_FALSE_POSITIVE_RATE_REDUCTION = 0.05;
export const THRESHOLD_CANDIDATES = [
  0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7,
  0.75, 0.8,
] as const;
export const MARGIN_CANDIDATES = [0, 0.02, 0.05, 0.1, 0.2] as const;

export interface NegativeQuery {
  id: string;
  split: Split;
  category: string;
  query: string;
  rationale: string;
}

export interface SemanticTopicDataset {
  version: number;
  name: string;
  description: string;
  positiveDataset: string;
  negatives: NegativeQuery[];
}

export interface CandidateRow {
  row_id: number;
  note: string;
  tags: string;
}

function round(value: number, places = 4): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

export function validateSemanticTopicDataset(
  dataset: SemanticTopicDataset,
  positives?: NeuralHybridDataset,
): string[] {
  const errors: string[] = [];
  if (dataset.version !== 1) {
    errors.push(`unexpected dataset version ${String(dataset.version)}`);
  }
  if (dataset.positiveDataset !== "neural-hybrid.json") {
    errors.push(`positiveDataset must be neural-hybrid.json`);
  }
  if (!Array.isArray(dataset.negatives) || dataset.negatives.length === 0) {
    errors.push("negatives must be a non-empty array");
    return errors;
  }
  const ids = new Set<string>();
  const positiveIds = new Set(positives?.queries.map((query) => query.id) ?? []);
  const positiveQueries = new Set(
    positives?.queries.map((query) => query.query.trim().toLowerCase()) ?? [],
  );
  const categories = new Map<string, Set<Split>>();
  for (const negative of dataset.negatives) {
    if (ids.has(negative.id)) {
      errors.push(`duplicate negative query id ${negative.id}`);
    }
    ids.add(negative.id);
    if (positiveIds.has(negative.id)) {
      errors.push(`${negative.id}: id collides with a positive query id`);
    }
    if (negative.split !== "train" && negative.split !== "eval") {
      errors.push(`${negative.id}: split must be train or eval`);
    }
    if (!negative.category.trim()) {
      errors.push(`${negative.id}: missing category`);
    }
    if (!negative.query.trim()) {
      errors.push(`${negative.id}: missing query text`);
    }
    if (positiveQueries.has(negative.query.trim().toLowerCase())) {
      errors.push(`${negative.id}: duplicates a positive query`);
    }
    const splits = categories.get(negative.category) ?? new Set<Split>();
    splits.add(negative.split);
    categories.set(negative.category, splits);
  }
  for (const [category, splits] of categories) {
    if (!splits.has("train") || !splits.has("eval")) {
      errors.push(`negative category ${category} must have both train and eval queries`);
    }
  }
  if (positives && !positives.queries.some((query) => query.split === "train")) {
    errors.push("positive dataset has no train queries");
  }
  if (positives && !positives.queries.some((query) => query.split === "eval")) {
    errors.push("positive dataset has no eval queries");
  }
  return errors;
}

export function splitNegativeQueries(
  dataset: SemanticTopicDataset,
  split: Split,
): NegativeQuery[] {
  return dataset.negatives.filter((query) => query.split === split);
}

const IDENTIFIER_PATTERNS = [
  /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/,
  /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+$/,
  /^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/,
  /^(?:\.{0,2}\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.[A-Za-z0-9]+$/,
];

function normalizeIdentifierToken(raw: string): string {
  let token = raw.trim().replace(/^[`"'([{<]+/, "");
  if (token.endsWith("()")) {
    token = token.slice(0, -2);
  }
  token = token.replace(/[`"')\]}>.,;:!?]+$/, "");
  if (/^--?[A-Za-z0-9]/.test(token)) {
    token = token.replace(/^--?/, "");
  }
  return token;
}

/**
 * Extract identifier-shaped tokens that deserve exact lexical handling.
 * Deliberately conservative: snake_case, hyphenated/CLI tokens, camelCase,
 * function calls, and filenames/paths with an extension. Plain words and
 * numbers are left to semantic eligibility.
 */
export function extractExactIdentifiers(prompt: string): string[] {
  const found = new Set<string>();
  for (const raw of prompt.split(/\s+/)) {
    for (const piece of raw.split(/[,;:!?]+/)) {
      const token = normalizeIdentifierToken(piece);
      if (token.length < 4) {
        continue;
      }
      if (IDENTIFIER_PATTERNS.some((pattern) => pattern.test(token))) {
        found.add(token);
      }
    }
  }
  return [...found];
}

function isWordChar(char: string | undefined): boolean {
  return Boolean(char && /[A-Za-z0-9_]/.test(char));
}

export function containsExactToken(text: string, token: string): boolean {
  const haystack = text.toLowerCase();
  const needle = token.toLowerCase();
  if (!needle) {
    return false;
  }
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    const before = index === 0 ? undefined : haystack[index - 1];
    const after = haystack[index + needle.length];
    if (!isWordChar(before) && !isWordChar(after)) {
      return true;
    }
    index = haystack.indexOf(needle, index + 1);
  }
  return false;
}

function rowText(row: CandidateRow): string {
  let tags = "";
  try {
    const parsed = JSON.parse(row.tags);
    if (Array.isArray(parsed)) {
      tags = parsed.filter((value): value is string => typeof value === "string").join(" ");
    }
  } catch {
    tags = "";
  }
  return `${row.note} ${tags}`;
}

export type SemanticGateReason =
  | "exact_identifier"
  | "exact_identifier_miss"
  | "semantic"
  | "abstained_threshold"
  | "abstained_margin"
  | "no_vectors"
  | "no_candidates"
  | "all_shown";

export interface SemanticGateOptions {
  scores: ReadonlyMap<number, number> | null;
  threshold: number;
  margin: number;
  maxMemories?: number;
}

export interface SemanticGateResult<T extends CandidateRow> {
  rows: T[];
  reason: SemanticGateReason;
  topScore: number | null;
  secondScore: number | null;
  identifierTokens: string[];
}

/**
 * Confidence-aware later-prompt eligibility, evaluated separately from ranking.
 *
 * Order of operations:
 *  1. Drop session-shown rows (dedupe).
 *  2. If the prompt contains identifier-shaped tokens, return candidates whose
 *     note/tags contain the exact token, and abstain on a miss instead of
 *     guessing semantically.
 *  3. Otherwise accept vector candidates at or above the calibrated cosine
 *     threshold, or abstain when the top candidate is below it or too close to
 *     the runner-up for a non-zero margin. Candidate order is preserved; this
 *     gate never reranks and never exceeds `maxMemories`.
 */
export function selectSemanticTopicRows<T extends CandidateRow>(
  prompt: string,
  rows: T[],
  shownMemoryIds: readonly number[],
  options: SemanticGateOptions,
): SemanticGateResult<T> {
  const maxMemories = Math.max(1, options.maxMemories ?? SEMANTIC_TOPIC_MAX_MEMORIES);
  const shown = new Set(shownMemoryIds);
  const fresh = rows.filter((row) => !shown.has(row.row_id));
  const identifierTokens = extractExactIdentifiers(prompt);
  if (fresh.length === 0) {
    return {
      rows: [],
      reason: rows.length === 0 ? "no_candidates" : "all_shown",
      topScore: null,
      secondScore: null,
      identifierTokens,
    };
  }
  if (identifierTokens.length > 0) {
    const matched = fresh.filter((row) =>
      identifierTokens.some((token) => containsExactToken(rowText(row), token)),
    );
    if (matched.length > 0) {
      const selected = matched.slice(0, maxMemories);
      return {
        rows: selected,
        reason: "exact_identifier",
        topScore: options.scores?.get(selected[0].row_id) ?? null,
        secondScore: null,
        identifierTokens,
      };
    }
    return {
      rows: [],
      reason: "exact_identifier_miss",
      topScore: null,
      secondScore: null,
      identifierTokens,
    };
  }
  if (!options.scores) {
    return {
      rows: [],
      reason: "no_vectors",
      topScore: null,
      secondScore: null,
      identifierTokens,
    };
  }
  const scored = fresh.map((row) => ({
    row,
    score: options.scores?.get(row.row_id) ?? 0,
  }));
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  const topScore = ranked[0]?.score ?? null;
  const secondScore = ranked[1]?.score ?? null;
  if (topScore === null || topScore < options.threshold) {
    return {
      rows: [],
      reason: "abstained_threshold",
      topScore,
      secondScore,
      identifierTokens,
    };
  }
  if (
    options.margin > 0 &&
    secondScore !== null &&
    topScore - secondScore < options.margin
  ) {
    return {
      rows: [],
      reason: "abstained_margin",
      topScore,
      secondScore,
      identifierTokens,
    };
  }
  const selected = scored
    .filter((item) => item.score >= options.threshold)
    .slice(0, maxMemories)
    .map((item) => item.row);
  return {
    rows: selected,
    reason: "semantic",
    topScore,
    secondScore,
    identifierTokens,
  };
}

export interface EvalCase {
  id: string;
  source: "positive" | "negative";
  split: Split;
  category: string;
  query: string;
  relevantIds: number[];
  hardNegativeIds: number[];
}

export interface SelectionOutcome {
  rowIds: number[];
  contextChars: number;
  truncated: boolean;
}

export interface CategoryMetrics {
  queries: number;
  positiveQueries: number;
  negativeQueries: number;
  targetHits: number;
  recall: number;
  relevantSelected: number;
  selectedRows: number;
  precision: number;
  falsePositiveInjectionCount: number;
  falsePositiveInjectionRate: number;
  falsePositiveRows: number;
  hardNegativeQueries: number;
  decoySelectedQueries: number;
  hardNegativeRejectionRate: number;
  negativeAbstentionRate: number;
  positiveAbstentionRate: number;
}

export interface PolicyMetrics extends CategoryMetrics {
  exactIdentifierRecall: number;
  paraphraseRecall: number;
  multilingualRecall: number;
  contextSize: {
    meanChars: number;
    p50Chars: number;
    maxChars: number;
    truncatedQueries: number;
  };
  byPositiveCategory: Record<string, CategoryMetrics>;
  byNegativeCategory: Record<string, CategoryMetrics>;
}

interface Bucket {
  queries: number;
  positiveQueries: number;
  negativeQueries: number;
  targetHits: number;
  relevantSelected: number;
  selectedRows: number;
  falsePositiveQueries: number;
  falsePositiveRows: number;
  hardNegativeQueries: number;
  decoySelectedQueries: number;
  negativeAbstentions: number;
  positiveAbstentions: number;
}

function emptyBucket(): Bucket {
  return {
    queries: 0,
    positiveQueries: 0,
    negativeQueries: 0,
    targetHits: 0,
    relevantSelected: 0,
    selectedRows: 0,
    falsePositiveQueries: 0,
    falsePositiveRows: 0,
    hardNegativeQueries: 0,
    decoySelectedQueries: 0,
    negativeAbstentions: 0,
    positiveAbstentions: 0,
  };
}

function addCase(
  bucket: Bucket,
  item: EvalCase,
  selected: number[],
  relevant: Set<number>,
  decoys: Set<number>,
): void {
  bucket.queries += 1;
  const relevantSelected = selected.filter((id) => relevant.has(id)).length;
  const falseRows = selected.length - relevantSelected;
  bucket.relevantSelected += relevantSelected;
  bucket.selectedRows += selected.length;
  bucket.falsePositiveRows += falseRows;
  if (falseRows > 0) {
    bucket.falsePositiveQueries += 1;
  }
  if (item.source === "positive") {
    bucket.positiveQueries += 1;
    if (relevantSelected > 0) {
      bucket.targetHits += 1;
    }
    if (selected.length === 0) {
      bucket.positiveAbstentions += 1;
    }
    if (item.hardNegativeIds.length > 0) {
      bucket.hardNegativeQueries += 1;
      if (selected.some((id) => decoys.has(id))) {
        bucket.decoySelectedQueries += 1;
      }
    }
  } else {
    bucket.negativeQueries += 1;
    if (selected.length === 0) {
      bucket.negativeAbstentions += 1;
    }
  }
}

function bucketMetrics(bucket: Bucket): CategoryMetrics {
  return {
    queries: bucket.queries,
    positiveQueries: bucket.positiveQueries,
    negativeQueries: bucket.negativeQueries,
    targetHits: bucket.targetHits,
    recall:
      bucket.positiveQueries === 0
        ? 0
        : round(bucket.targetHits / bucket.positiveQueries),
    relevantSelected: bucket.relevantSelected,
    selectedRows: bucket.selectedRows,
    precision:
      bucket.selectedRows === 0
        ? 0
        : round(bucket.relevantSelected / bucket.selectedRows),
    falsePositiveInjectionCount: bucket.falsePositiveQueries,
    falsePositiveInjectionRate:
      bucket.queries === 0
        ? 0
        : round(bucket.falsePositiveQueries / bucket.queries),
    falsePositiveRows: bucket.falsePositiveRows,
    hardNegativeQueries: bucket.hardNegativeQueries,
    decoySelectedQueries: bucket.decoySelectedQueries,
    hardNegativeRejectionRate:
      bucket.hardNegativeQueries === 0
        ? 0
        : round(
            (bucket.hardNegativeQueries - bucket.decoySelectedQueries) /
              bucket.hardNegativeQueries,
          ),
    negativeAbstentionRate:
      bucket.negativeQueries === 0
        ? 0
        : round(bucket.negativeAbstentions / bucket.negativeQueries),
    positiveAbstentionRate:
      bucket.positiveQueries === 0
        ? 0
        : round(bucket.positiveAbstentions / bucket.positiveQueries),
  };
}

function percentile(samples: number[], p: number): number {
  if (samples.length === 0) {
    return 0;
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.max(1, Math.min(sorted.length, rank)) - 1];
}

export function evaluatePolicy(
  cases: EvalCase[],
  selections: ReadonlyMap<string, SelectionOutcome>,
): PolicyMetrics {
  const overall = emptyBucket();
  const positiveBuckets = new Map<string, Bucket>();
  const negativeBuckets = new Map<string, Bucket>();
  const contextChars: number[] = [];
  let truncatedQueries = 0;
  for (const item of cases) {
    const selection = selections.get(item.id) ?? {
      rowIds: [],
      contextChars: 0,
      truncated: false,
    };
    const relevant = new Set(item.relevantIds);
    const decoys = new Set(item.hardNegativeIds);
    addCase(overall, item, selection.rowIds, relevant, decoys);
    const bucketMap =
      item.source === "positive" ? positiveBuckets : negativeBuckets;
    const bucket = bucketMap.get(item.category) ?? emptyBucket();
    addCase(bucket, item, selection.rowIds, relevant, decoys);
    bucketMap.set(item.category, bucket);
    contextChars.push(selection.contextChars);
    if (selection.truncated) {
      truncatedQueries += 1;
    }
  }
  const categoryRecall = (category: string): number => {
    const bucket = positiveBuckets.get(category);
    if (!bucket || bucket.positiveQueries === 0) {
      return 0;
    }
    return round(bucket.targetHits / bucket.positiveQueries);
  };
  const base = bucketMetrics(overall);
  return {
    ...base,
    exactIdentifierRecall: categoryRecall("identifier"),
    paraphraseRecall: categoryRecall("paraphrase"),
    multilingualRecall: categoryRecall("multilingual"),
    contextSize: {
      meanChars:
        contextChars.length === 0
          ? 0
          : round(
              contextChars.reduce((sum, value) => sum + value, 0) /
                contextChars.length,
              2,
            ),
      p50Chars: percentile(contextChars, 50),
      maxChars: contextChars.length === 0 ? 0 : Math.max(...contextChars),
      truncatedQueries,
    },
    byPositiveCategory: Object.fromEntries(
      [...positiveBuckets.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([category, bucket]) => [category, bucketMetrics(bucket)]),
    ),
    byNegativeCategory: Object.fromEntries(
      [...negativeBuckets.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([category, bucket]) => [category, bucketMetrics(bucket)]),
    ),
  };
}

export interface TrainScore {
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
  falsePositiveQueries: number;
  negativeAbstentions: number;
  decoyRejections: number;
}

export function scoreTrainSelections(
  cases: EvalCase[],
  selections: ReadonlyMap<string, SelectionOutcome>,
): TrainScore {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let falsePositiveQueries = 0;
  let negativeAbstentions = 0;
  let decoyRejections = 0;
  for (const item of cases) {
    const selected = selections.get(item.id)?.rowIds ?? [];
    const relevant = new Set(item.relevantIds);
    const decoys = new Set(item.hardNegativeIds);
    const relevantSelected = selected.filter((id) => relevant.has(id)).length;
    tp += relevantSelected;
    fp += selected.length - relevantSelected;
    if (item.source === "positive") {
      fn += Math.max(0, item.relevantIds.length - relevantSelected);
      if (item.hardNegativeIds.length > 0 && !selected.some((id) => decoys.has(id))) {
        decoyRejections += 1;
      }
    } else {
      if (selected.length === 0) {
        negativeAbstentions += 1;
      }
    }
    if (selected.length - relevantSelected > 0) {
      falsePositiveQueries += 1;
    }
  }
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const f1 =
    tp + fp + fn === 0 ? 0 : (2 * tp) / (2 * tp + fp + fn);
  return {
    tp,
    fp,
    fn,
    precision: round(precision),
    recall: round(recall),
    f1: round(f1),
    falsePositiveQueries,
    negativeAbstentions,
    decoyRejections,
  };
}

export interface CalibrationCandidate {
  threshold: number;
  margin: number;
  score: TrainScore;
}

export interface CalibrationSelection {
  threshold: number;
  margin: number;
  score: TrainScore;
  gridSize: number;
}

export function chooseCalibration(
  candidates: CalibrationCandidate[],
): CalibrationSelection {
  if (candidates.length === 0) {
    throw new Error("no semantic gate calibration candidates");
  }
  const ranked = [...candidates].sort((a, b) => {
    const f1 = b.score.f1 - a.score.f1;
    if (f1 !== 0) return f1;
    const fp = a.score.fp - b.score.fp;
    if (fp !== 0) return fp;
    const fpQueries = a.score.falsePositiveQueries - b.score.falsePositiveQueries;
    if (fpQueries !== 0) return fpQueries;
    const abstentions = b.score.negativeAbstentions - a.score.negativeAbstentions;
    if (abstentions !== 0) return abstentions;
    const decoys = b.score.decoyRejections - a.score.decoyRejections;
    if (decoys !== 0) return decoys;
    const margin = a.margin - b.margin;
    if (margin !== 0) return margin;
    return b.threshold - a.threshold;
  });
  const best = ranked[0];
  return {
    threshold: best.threshold,
    margin: best.margin,
    score: best.score,
    gridSize: candidates.length,
  };
}

export interface ReplayMetrics {
  scenarios: number;
  steps: number;
  expectedNotes: number;
  recalledNotes: number;
  missedNotes: number;
  alreadyShownNotes: number;
  unwantedNotes: number;
  silentSteps: number;
  silentCorrect: number;
  okSteps: number;
}

export interface DecisionSystemInput {
  id: string;
  label: string;
  externalModel: boolean;
  shipped: PolicyMetrics;
  candidate: PolicyMetrics;
  replay: { shipped: ReplayMetrics; candidate: ReplayMetrics } | null;
}

export interface SystemDecision {
  id: string;
  label: string;
  passes: boolean;
  checks: Record<string, boolean>;
  notes: string[];
}

export interface SemanticDecision {
  decision: "go-opt-in" | "no-go";
  scope: string;
  rationale: string[];
  systems: SystemDecision[];
}

const pctText = (value: number): string => `${(value * 100).toFixed(1)}%`;

/**
 * Go/no-go rule for #295. A runtime option is justified only when the
 * held-out candidate improves false-positive injection by at least five
 * percentage points, does not lose target recall, exact identifiers, negative
 * abstention or hard-negative rejection, recovers at least one extra
 * paraphrase target, and does not degrade the topic-recall replay.
 */
export function decideSemanticTopic(systems: DecisionSystemInput[]): SemanticDecision {
  if (systems.length === 0) {
    return {
      decision: "no-go",
      scope: "no runtime or default retrieval change",
      rationale: ["missing candidate system results"],
      systems: [],
    };
  }
  const evaluated: SystemDecision[] = systems.map((system) => {
    const checks: Record<string, boolean> = {
      recall_no_regression: system.candidate.recall + 1e-9 >= system.shipped.recall,
      exact_identifier_preserved:
        system.candidate.exactIdentifierRecall + 1e-9 >=
        system.shipped.exactIdentifierRecall,
      paraphrase_gain:
        system.candidate.paraphraseRecall >
        system.shipped.paraphraseRecall + 1e-9,
      false_positive_reduced_at_least_5pp:
        system.candidate.falsePositiveInjectionRate <=
        system.shipped.falsePositiveInjectionRate -
          MIN_FALSE_POSITIVE_RATE_REDUCTION +
          1e-9,
      hard_negative_preserved:
        system.candidate.hardNegativeRejectionRate + 1e-9 >=
        system.shipped.hardNegativeRejectionRate,
      negative_abstention_preserved:
        system.candidate.negativeAbstentionRate + 1e-9 >=
        system.shipped.negativeAbstentionRate,
      replay_no_degradation:
        system.replay !== null &&
        system.replay.candidate.recalledNotes >= system.replay.shipped.recalledNotes &&
        system.replay.candidate.unwantedNotes <= system.replay.shipped.unwantedNotes &&
        system.replay.candidate.silentCorrect >= system.replay.shipped.silentCorrect,
    };
    const checksList = Object.entries(checks);
    const failed = checksList.filter(([, ok]) => !ok).map(([name]) => name);
    const notes = [
      `held-out recall ${pctText(system.shipped.recall)} -> ${pctText(system.candidate.recall)}; paraphrase ${pctText(system.shipped.paraphraseRecall)} -> ${pctText(system.candidate.paraphraseRecall)}`,
      `held-out false-positive injection ${pctText(system.shipped.falsePositiveInjectionRate)} -> ${pctText(system.candidate.falsePositiveInjectionRate)}; negative abstention ${pctText(system.shipped.negativeAbstentionRate)} -> ${pctText(system.candidate.negativeAbstentionRate)}`,
      `held-out exact identifier ${pctText(system.shipped.exactIdentifierRecall)} -> ${pctText(system.candidate.exactIdentifierRecall)}; hard-negative rejection ${pctText(system.shipped.hardNegativeRejectionRate)} -> ${pctText(system.candidate.hardNegativeRejectionRate)}`,
    ];
    if (system.replay) {
      notes.push(
        `topic-recall replay recalled ${system.replay.shipped.recalledNotes} -> ${system.replay.candidate.recalledNotes}, unwanted ${system.replay.shipped.unwantedNotes} -> ${system.replay.candidate.unwantedNotes}, silent correct ${system.replay.shipped.silentCorrect} -> ${system.replay.candidate.silentCorrect}`,
      );
    } else {
      notes.push("topic-recall replay missing");
    }
    if (system.externalModel) {
      notes.push("candidate requires the optional external embedder path and local model cache");
    }
    if (failed.length > 0) {
      notes.push(`failed checks: ${failed.join(", ")}`);
    }
    return {
      id: system.id,
      label: system.label,
      passes: checksList.every(([, ok]) => ok),
      checks,
      notes,
    };
  });

  const passing = evaluated.filter((system) => system.passes);
  const rationale = evaluated.flatMap((system) =>
    system.notes.map((note) => `${system.id}: ${note}`),
  );
  if (passing.length > 0) {
    return {
      decision: "go-opt-in",
      scope: "explicit topicRecall semantic option behind the existing embedding opt-in",
      rationale: [
        `held-out candidate passed all checks for: ${passing.map((system) => system.id).join(", ")}`,
        ...rationale,
      ],
      systems: evaluated,
    };
  }
  return {
    decision: "no-go",
    scope: "no runtime or default retrieval change",
    rationale: [
      "no candidate system met the held-out false-positive, paraphrase, safety and replay bar",
      ...rationale,
    ],
    systems: evaluated,
  };
}
