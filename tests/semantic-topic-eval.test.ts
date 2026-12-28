import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { NeuralHybridDataset } from "../bench/lib/neural-hybrid.js";
import {
  chooseCalibration,
  containsExactToken,
  decideSemanticTopic,
  evaluatePolicy,
  extractExactIdentifiers,
  scoreTrainSelections,
  selectSemanticTopicRows,
  validateSemanticTopicDataset,
  type EvalCase,
  type PolicyMetrics,
  type SelectionOutcome,
  type SemanticTopicDataset,
} from "../bench/lib/semantic-topic.js";
import { TOPIC_RECALL_MAX_MEMORIES } from "../src/lib/topic-recall.js";

const BENCH = join(import.meta.dirname, "..", "bench");

function loadDatasets(): {
  positives: NeuralHybridDataset;
  negatives: SemanticTopicDataset;
} {
  return {
    positives: JSON.parse(
      readFileSync(join(BENCH, "datasets", "neural-hybrid.json"), "utf8"),
    ) as NeuralHybridDataset,
    negatives: JSON.parse(
      readFileSync(join(BENCH, "datasets", "semantic-topic.json"), "utf8"),
    ) as SemanticTopicDataset,
  };
}

const row = (row_id: number, note: string, tags = "[]") => ({
  row_id,
  note,
  tags,
});

const outcome = (rowIds: number[], contextChars = 10): SelectionOutcome => ({
  rowIds,
  contextChars,
  truncated: false,
});

test("semantic-topic dataset reuses the held-out positive split and balances negative categories", () => {
  const { positives, negatives } = loadDatasets();
  assert.deepEqual(validateSemanticTopicDataset(negatives, positives), []);
  assert.equal(negatives.version, 1);
  assert.equal(negatives.positiveDataset, "neural-hybrid.json");
  assert.equal(positives.queries.length, 32);
  assert.equal(positives.queries.filter((query) => query.split === "train").length, 8);
  assert.equal(positives.queries.filter((query) => query.split === "eval").length, 24);
  assert.equal(negatives.negatives.length, 12);
  assert.equal(negatives.negatives.filter((query) => query.split === "train").length, 4);
  assert.equal(negatives.negatives.filter((query) => query.split === "eval").length, 8);
  assert.deepEqual(
    [...new Set(negatives.negatives.map((query) => query.category))].sort(),
    ["off-topic", "shared-vocabulary", "short", "vague"],
  );
  for (const category of ["off-topic", "shared-vocabulary", "short", "vague"]) {
    const queries = negatives.negatives.filter((query) => query.category === category);
    assert.equal(queries.length, 3, `${category} should have 3 negatives`);
    assert.equal(queries.filter((query) => query.split === "train").length, 1);
    assert.equal(queries.filter((query) => query.split === "eval").length, 2);
  }
});

test("exact identifier extraction covers identifiers without treating plain numbers as exact matches", () => {
  assert.deepEqual(extractExactIdentifiers("INV_SYNC_409"), ["INV_SYNC_409"]);
  assert.deepEqual(extractExactIdentifiers("PAY_WEBHOOK_SIG_V2"), ["PAY_WEBHOOK_SIG_V2"]);
  assert.deepEqual(extractExactIdentifiers("--settlement-batch-size"), [
    "settlement-batch-size",
  ]);
  assert.deepEqual(extractExactIdentifiers("buildInvoiceManifest()"), [
    "buildInvoiceManifest",
  ]);
  assert.deepEqual(extractExactIdentifiers("docs/onboarding.md"), [
    "docs/onboarding.md",
  ]);
  assert.deepEqual(extractExactIdentifiers("ledgerReconcilePending"), [
    "ledgerReconcilePending",
  ]);
  assert.deepEqual(extractExactIdentifiers("blue-green"), ["blue-green"]);
  assert.deepEqual(extractExactIdentifiers("HTTP 401"), []);
  assert.deepEqual(extractExactIdentifiers("Why does it take that long?"), []);
  assert.equal(
    containsExactToken("INV_SYNC_409 is returned when a batch is locked.", "INV_SYNC_409"),
    true,
  );
  assert.equal(
    containsExactToken("INV_SYNC_408 is returned when a batch is locked.", "INV_SYNC_409"),
    false,
  );
});

test("semantic eligibility preserves exact identifiers, dedupe, bounds and abstains under uncertainty", () => {
  const rows = [
    row(1, "Cache entries expire after five minutes.", '["cache"]'),
    row(2, "Cache entries expire after ten minutes.", '["cache"]'),
    row(3, "Cache entries expire after fifteen minutes.", '["cache"]'),
    row(4, "Cache entries expire after twenty minutes.", '["cache"]'),
  ];
  const scores = new Map([
    [1, 0.9],
    [2, 0.85],
    [3, 0.8],
    [4, 0.7],
  ]);
  const selected = selectSemanticTopicRows("cache entries expire", rows, [1], {
    scores,
    threshold: 0.5,
    margin: 0,
  });
  assert.equal(selected.reason, "semantic");
  assert.deepEqual(selected.rows.map((item) => item.row_id), [2, 3, 4]);
  assert.ok(selected.rows.length <= TOPIC_RECALL_MAX_MEMORIES);

  const capped = selectSemanticTopicRows(
    "cache entries expire",
    [...rows, row(5, "Cache entries expire after thirty minutes.", '["cache"]')],
    [],
    {
      scores: new Map([...scores, [5, 0.6]]),
      threshold: 0.5,
      margin: 0,
    },
  );
  assert.equal(capped.rows.length, TOPIC_RECALL_MAX_MEMORIES);
  assert.deepEqual(capped.rows.map((item) => item.row_id), [1, 2, 3]);

  const allShown = selectSemanticTopicRows("cache entries expire", rows, [1, 2, 3, 4], {
    scores,
    threshold: 0.5,
    margin: 0,
  });
  assert.equal(allShown.reason, "all_shown");
  assert.deepEqual(allShown.rows, []);

  const belowThreshold = selectSemanticTopicRows("unrelated prompt", rows, [], {
    scores: new Map([
      [1, 0.2],
      [2, 0.1],
    ]),
    threshold: 0.5,
    margin: 0,
  });
  assert.equal(belowThreshold.reason, "abstained_threshold");
  assert.deepEqual(belowThreshold.rows, []);

  const ambiguous = selectSemanticTopicRows("cache entries expire", rows, [], {
    scores: new Map([
      [1, 0.7],
      [2, 0.65],
    ]),
    threshold: 0.5,
    margin: 0.1,
  });
  assert.equal(ambiguous.reason, "abstained_margin");
  assert.deepEqual(ambiguous.rows, []);

  const noVectors = selectSemanticTopicRows("cache entries expire", rows, [], {
    scores: null,
    threshold: 0.5,
    margin: 0,
  });
  assert.equal(noVectors.reason, "no_vectors");
  assert.deepEqual(noVectors.rows, []);

  const identifierRows = [
    row(10, "INV_SYNC_409 is returned for duplicate idempotency keys."),
    row(11, "INV_SYNC_408 is returned when the batch is locked."),
  ];
  const exact = selectSemanticTopicRows("INV_SYNC_409", identifierRows, [], {
    scores: new Map([
      [10, 0.2],
      [11, 0.9],
    ]),
    threshold: 0.8,
    margin: 0,
  });
  assert.equal(exact.reason, "exact_identifier");
  assert.deepEqual(exact.rows.map((item) => item.row_id), [10]);

  const missedIdentifier = selectSemanticTopicRows("INV_SYNC_999", identifierRows, [], {
    scores: new Map([
      [10, 0.9],
      [11, 0.9],
    ]),
    threshold: 0.1,
    margin: 0,
  });
  assert.equal(missedIdentifier.reason, "exact_identifier_miss");
  assert.deepEqual(missedIdentifier.rows, []);

  // A revised/stale decoy with a lower cosine can be rejected by the threshold
  // while the current note remains eligible.
  const revisedRows = [
    row(20, "Refunds are allowed within fourteen days of capture."),
    row(21, "Refunds are allowed within forty-five days of capture."),
  ];
  const staleRejected = selectSemanticTopicRows("refund window after capture", revisedRows, [], {
    scores: new Map([
      [20, 0.72],
      [21, 0.3],
    ]),
    threshold: 0.5,
    margin: 0,
  });
  assert.deepEqual(staleRejected.rows.map((item) => item.row_id), [20]);
});

test("policy metrics and train calibration separate false injections, abstention and decoys", () => {
  const cases: EvalCase[] = [
    {
      id: "pos-hit",
      source: "positive",
      split: "eval",
      category: "paraphrase",
      query: "q1",
      relevantIds: [1],
      hardNegativeIds: [9],
    },
    {
      id: "pos-decoy",
      source: "positive",
      split: "eval",
      category: "identifier",
      query: "q2",
      relevantIds: [2],
      hardNegativeIds: [8],
    },
    {
      id: "neg-silent",
      source: "negative",
      split: "eval",
      category: "vague",
      query: "q3",
      relevantIds: [],
      hardNegativeIds: [],
    },
    {
      id: "neg-injected",
      source: "negative",
      split: "eval",
      category: "short",
      query: "q4",
      relevantIds: [],
      hardNegativeIds: [],
    },
  ];
  const selections = new Map<string, SelectionOutcome>([
    ["pos-hit", outcome([1], 120)],
    ["pos-decoy", outcome([8], 130)],
    ["neg-silent", outcome([], 0)],
    ["neg-injected", outcome([3, 4], 200)],
  ]);
  const metrics = evaluatePolicy(cases, selections);
  assert.equal(metrics.queries, 4);
  assert.equal(metrics.positiveQueries, 2);
  assert.equal(metrics.negativeQueries, 2);
  assert.equal(metrics.targetHits, 1);
  assert.equal(metrics.recall, 0.5);
  assert.equal(metrics.relevantSelected, 1);
  assert.equal(metrics.selectedRows, 4);
  assert.equal(metrics.precision, 0.25);
  assert.equal(metrics.falsePositiveInjectionCount, 2);
  assert.equal(metrics.falsePositiveInjectionRate, 0.5);
  assert.equal(metrics.falsePositiveRows, 3);
  assert.equal(metrics.hardNegativeRejectionRate, 0.5);
  assert.equal(metrics.decoySelectedQueries, 1);
  assert.equal(metrics.negativeAbstentionRate, 0.5);
  assert.equal(metrics.exactIdentifierRecall, 0);
  assert.equal(metrics.paraphraseRecall, 1);
  assert.equal(metrics.contextSize.meanChars, 112.5);
  assert.equal(metrics.contextSize.maxChars, 200);
  assert.equal(metrics.byPositiveCategory.paraphrase.recall, 1);
  assert.equal(metrics.byNegativeCategory.short.falsePositiveInjectionRate, 1);

  const trainCases = cases.map((item) => ({ ...item, split: "train" as const }));
  const score = scoreTrainSelections(trainCases, selections);
  assert.equal(score.tp, 1);
  assert.equal(score.fp, 3);
  assert.equal(score.fn, 1);
  assert.equal(score.f1, 0.3333);
  assert.equal(score.falsePositiveQueries, 2);
  assert.equal(score.negativeAbstentions, 1);
  assert.equal(score.decoyRejections, 1);

  const chosen = chooseCalibration([
    {
      threshold: 0.2,
      margin: 0,
      score: { ...score, f1: 0.5, fp: 2, falsePositiveQueries: 2 },
    },
    {
      threshold: 0.4,
      margin: 0.05,
      score: { ...score, f1: 0.5, fp: 2, falsePositiveQueries: 2 },
    },
    {
      threshold: 0.5,
      margin: 0,
      score: { ...score, f1: 0.6, fp: 3, falsePositiveQueries: 3 },
    },
  ]);
  assert.equal(chosen.threshold, 0.5);
  assert.equal(chosen.margin, 0);
  assert.equal(chosen.gridSize, 3);
});

function metrics(overrides: Partial<PolicyMetrics> = {}): PolicyMetrics {
  const base: PolicyMetrics = {
    queries: 32,
    positiveQueries: 24,
    negativeQueries: 8,
    targetHits: 5,
    recall: 0.2083,
    relevantSelected: 5,
    selectedRows: 14,
    precision: 0.3571,
    falsePositiveInjectionCount: 6,
    falsePositiveInjectionRate: 0.1875,
    falsePositiveRows: 9,
    hardNegativeQueries: 24,
    decoySelectedQueries: 4,
    hardNegativeRejectionRate: 0.8333,
    negativeAbstentionRate: 0.875,
    positiveAbstentionRate: 0.75,
    exactIdentifierRecall: 0.8333,
    paraphraseRecall: 0,
    multilingualRecall: 0,
    contextSize: { meanChars: 100, p50Chars: 100, maxChars: 200, truncatedQueries: 0 },
    byPositiveCategory: {},
    byNegativeCategory: {},
  };
  return { ...base, ...overrides };
}

test("semantic topic go/no-go requires held-out false-positive reduction, paraphrase gain and replay safety", () => {
  const shipped = metrics();
  const candidate = metrics({
    targetHits: 11,
    recall: 0.4583,
    relevantSelected: 11,
    selectedRows: 18,
    precision: 0.6111,
    falsePositiveInjectionCount: 5,
    falsePositiveInjectionRate: 0.1562,
    falsePositiveRows: 7,
    decoySelectedQueries: 3,
    hardNegativeRejectionRate: 0.875,
    negativeAbstentionRate: 1,
    exactIdentifierRecall: 1,
    paraphraseRecall: 0.1667,
    multilingualRecall: 0,
  });
  const replay = {
    shipped: {
      scenarios: 25,
      steps: 40,
      expectedNotes: 30,
      recalledNotes: 26,
      missedNotes: 1,
      alreadyShownNotes: 3,
      unwantedNotes: 3,
      silentSteps: 15,
      silentCorrect: 13,
      okSteps: 36,
    },
    candidate: {
      scenarios: 25,
      steps: 40,
      expectedNotes: 30,
      recalledNotes: 26,
      missedNotes: 1,
      alreadyShownNotes: 3,
      unwantedNotes: 3,
      silentSteps: 15,
      silentCorrect: 13,
      okSteps: 36,
    },
  };
  const noGo = decideSemanticTopic([
    {
      id: "neural-hybrid-minilm",
      label: "MiniLM",
      externalModel: true,
      shipped,
      candidate,
      replay: {
        shipped: replay.shipped,
        candidate: { ...replay.candidate, unwantedNotes: replay.shipped.unwantedNotes + 1 },
      },
    },
  ]);
  assert.equal(noGo.decision, "no-go");
  assert.equal(noGo.systems[0].checks.false_positive_reduced_at_least_5pp, false);
  assert.equal(noGo.systems[0].checks.replay_no_degradation, false);

  const goCandidate = metrics({
    ...candidate,
    falsePositiveInjectionCount: 4,
    falsePositiveInjectionRate: 0.125,
    falsePositiveRows: 5,
  });
  const go = decideSemanticTopic([
    {
      id: "neural-hybrid-minilm",
      label: "MiniLM",
      externalModel: true,
      shipped,
      candidate: goCandidate,
      replay,
    },
  ]);
  assert.equal(go.decision, "go-opt-in");
  assert.equal(go.systems[0].passes, true);
});

test("committed semantic-topic results record evidence, safeguards and unchanged defaults", () => {
  const results = JSON.parse(
    readFileSync(join(BENCH, "results", "semantic-topic.json"), "utf8"),
  ) as {
    generatedBy: string;
    dataset: {
      positiveDataset: { queries: number; trainQueries: number; evalQueries: number };
      negatives: number;
      trainNegatives: number;
      evalNegatives: number;
    };
    method: {
      existingDefaultBenchmarkMatchesSnapshot: boolean;
      defaultRetrievalChanged: boolean;
      baselineSnapshotsModified: boolean;
      liveGenerativeModelCalled: boolean;
      tokenSavingsEstimated: boolean;
    };
    existingDefaultBenchmark: { matchesCommittedSnapshot: boolean };
    safeguards: Record<string, boolean | Record<string, string>>;
    decision: { decision: string; scope: string; rationale: string[]; systems: unknown[] };
    results: Array<{
      id: string;
      storage: { vectorRows: number };
      calibration: {
        threshold: number;
        margin: number;
        calibratedOn: string;
        splitSize: number;
      } | null;
      latencyMs: {
        evalQueries: number;
        retrieval: { p50: number; p95: number };
        candidateTotal: { p50: number } | null;
        shippedTotal: { p50: number };
      };
      eval: {
        shipped: PolicyMetrics;
        candidate: PolicyMetrics | null;
      };
      replay: {
        excludedCategories: string[];
        shipped: { steps: number };
        candidate: { steps: number } | null;
      };
      evalCases: Array<{
        id: string;
        source: string;
        category: string;
        shippedSelectedKeys: string[];
        candidateSelectedKeys: string[] | null;
      }>;
    }>;
  };
  assert.equal(results.generatedBy, "npm run bench:semantic-topic");
  assert.equal(results.dataset.positiveDataset.queries, 32);
  assert.equal(results.dataset.positiveDataset.trainQueries, 8);
  assert.equal(results.dataset.positiveDataset.evalQueries, 24);
  assert.equal(results.dataset.negatives, 12);
  assert.equal(results.dataset.trainNegatives, 4);
  assert.equal(results.dataset.evalNegatives, 8);
  assert.equal(results.method.existingDefaultBenchmarkMatchesSnapshot, true);
  assert.equal(results.existingDefaultBenchmark.matchesCommittedSnapshot, true);
  assert.equal(results.method.defaultRetrievalChanged, false);
  assert.equal(results.method.baselineSnapshotsModified, false);
  assert.equal(results.method.liveGenerativeModelCalled, false);
  assert.equal(results.method.tokenSavingsEstimated, false);
  for (const key of [
    "sessionDedupe",
    "maxMemoriesBounded",
    "textLimitBounded",
    "repositoryIsolation",
    "pendingProposalIsolation",
    "exactIdentifierDecoyRejection",
    "staleRevisedDecoysEvaluated",
  ]) {
    assert.equal(results.safeguards[key], true, `safeguard ${key}`);
  }
  assert.ok(["go-opt-in", "no-go"].includes(results.decision.decision));
  assert.ok(results.decision.rationale.length > 0);
  assert.ok(results.decision.systems.length === 3);

  assert.deepEqual(
    results.results.map((result) => result.id),
    ["lexical", "hashed-hybrid", "neural-hybrid-minilm", "neural-hybrid-multilingual"],
  );
  for (const result of results.results) {
    assert.equal(result.latencyMs.evalQueries, 32);
    assert.ok(result.latencyMs.retrieval.p50 > 0);
    assert.ok(result.latencyMs.retrieval.p95 >= result.latencyMs.retrieval.p50);
    assert.equal(result.evalCases.length, 32);
    assert.deepEqual(result.replay.excludedCategories, ["rollback-followup"]);
    assert.ok(result.replay.shipped.steps > 0);
    for (const item of result.evalCases) {
      assert.ok(item.shippedSelectedKeys.length <= TOPIC_RECALL_MAX_MEMORIES);
      if (result.eval.candidate === null) {
        assert.equal(item.candidateSelectedKeys, null);
      } else {
        assert.ok((item.candidateSelectedKeys ?? []).length <= TOPIC_RECALL_MAX_MEMORIES);
      }
    }
    for (const metrics of [result.eval.shipped, result.eval.candidate]) {
      if (!metrics) {
        continue;
      }
      assert.ok(metrics.contextSize.maxChars <= 2500);
      assert.ok(metrics.recall >= 0 && metrics.recall <= 1);
      assert.ok(
        metrics.falsePositiveInjectionRate >= 0 &&
          metrics.falsePositiveInjectionRate <= 1,
      );
    }
    if (result.id === "lexical") {
      assert.equal(result.storage.vectorRows, 0);
      assert.equal(result.calibration, null);
      assert.equal(result.eval.candidate, null);
      assert.equal(result.latencyMs.candidateTotal, null);
      assert.equal(result.replay.candidate, null);
    } else {
      assert.ok(result.calibration, `${result.id} calibration`);
      assert.equal(result.calibration.calibratedOn, "train");
      assert.equal(result.calibration.splitSize, 12);
      assert.ok(result.calibration.threshold > 0);
      assert.ok(result.calibration.margin >= 0);
      assert.ok(result.eval.candidate, `${result.id} candidate`);
      assert.ok(result.latencyMs.candidateTotal, `${result.id} candidate latency`);
      assert.ok(result.replay.candidate, `${result.id} replay candidate`);
      assert.equal(result.replay.candidate.steps, result.replay.shipped.steps);
      assert.equal(result.storage.vectorRows, 72);
    }
  }
});
