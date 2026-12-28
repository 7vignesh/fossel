/**
 * Semantic-aware topic eligibility and abstention evaluation (#295).
 *
 *   npm run bench:semantic-topic
 *
 * Reuses the held-out neural-hybrid dataset (#294) for positive paraphrase,
 * identifier, multilingual and hard-negative queries plus a fixed train/eval
 * split of short, vague, off-topic and shared-vocabulary negatives. For each
 * vector path it compares:
 *
 *   shipped      current selectTopicRecallRows lexical overlap gate over the
 *                same fetchRepoContext candidates;
 *   candidate    selectSemanticTopicRows: exact-identifier branch OR vector
 *                cosine threshold (+ optional abstain margin), session dedupe,
 *                bounded 3 memories, no reranking.
 *
 * Threshold and margin are calibrated on the train split only; held-out eval
 * labels are never read while calibrating. The topic-recall scenarios are
 * replayed as an additional regression surface (rollback-followup scenarios are
 * excluded because that fallback path is separate and pinned by existing tests).
 *
 * This benchmark is optional and outside `npm run ci`. Like #294, external
 * neural systems use local files under the gitignored bench/.cache and spawn an
 * embedder process per query, so wall-clock latency varies and the output is not
 * snapshot-gated. No runtime or default retrieval behavior is changed.
 */

import Database from "better-sqlite3";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchRepoContext,
  formatBoundedContext,
  type ContextRow,
} from "../src/lib/context.js";
import {
  embedTextExternal,
  embeddingsEnabled,
  externalEmbedderConfigured,
} from "../src/lib/embeddings.js";
import { submitPendingProposal } from "../src/lib/proposals.js";
import {
  TOPIC_RECALL_CANDIDATES,
  TOPIC_RECALL_MAX_MEMORIES,
  TOPIC_RECALL_TEXT_LIMIT,
  selectTopicRecallRows,
} from "../src/lib/topic-recall.js";
import { backfillRepoEmbeddings, vectorSearch } from "../src/lib/vector-index.js";
import { ingest, withEmbeddings, type BenchDataset } from "./lib/harness.js";
import { summarizeLatency, type LatencyStats } from "./lib/latency.js";
import type { NeuralHybridDataset } from "./lib/neural-hybrid.js";
import {
  MARGIN_CANDIDATES,
  THRESHOLD_CANDIDATES,
  chooseCalibration,
  decideSemanticTopic,
  evaluatePolicy,
  scoreTrainSelections,
  selectSemanticTopicRows,
  validateSemanticTopicDataset,
  type CalibrationCandidate,
  type CalibrationSelection,
  type DecisionSystemInput,
  type EvalCase,
  type PolicyMetrics,
  type ReplayMetrics,
  type SelectionOutcome,
  type SemanticTopicDataset,
} from "./lib/semantic-topic.js";
import {
  evaluateTopicRecall,
  type TopicDataset,
  type TopicEvaluation,
} from "./lib/topic-recall.js";
import { snapshotsMatch } from "./lib/snapshot.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const POSITIVE_PATH = join(HERE, "datasets", "neural-hybrid.json");
const NEGATIVE_PATH = join(HERE, "datasets", "semantic-topic.json");
const TOPIC_PATH = join(HERE, "datasets", "topic-recall.json");
const TOPIC_SNAPSHOT_PATH = join(HERE, "results", "topic-recall.json");
const RESULTS_PATH = join(HERE, "results", "semantic-topic.json");
const EMBEDDER_SCRIPT = join(HERE, "..", "examples", "embedder-transformers.mjs");
const CACHE_DIR = join(HERE, ".cache");

const MODEL_DIM = 384;
const MINILM = "Xenova/all-MiniLM-L6-v2";
const MULTILINGUAL_MINILM = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const VECTOR_WEIGHT = 0.8;
const VECTOR_SCORE_LIMIT = 1000;

type SystemKind = "lexical" | "hashed" | "external";

interface SystemSpec {
  id: string;
  label: string;
  kind: SystemKind;
  model?: string;
  license?: string;
  licenseSource?: string;
  dim?: number;
}

const SYSTEMS: SystemSpec[] = [
  {
    id: "lexical",
    label: "Fossel lexical (no vectors, shipped gate baseline)",
    kind: "lexical",
  },
  {
    id: "hashed-hybrid",
    label: "Fossel hybrid (FTS5 + hashed vectors, weight 0.8)",
    kind: "hashed",
  },
  {
    id: "neural-hybrid-minilm",
    label: "Fossel hybrid + MiniLM (external embedder)",
    kind: "external",
    model: MINILM,
    license: "Apache-2.0",
    licenseSource: "https://huggingface.co/Xenova/all-MiniLM-L6-v2",
    dim: MODEL_DIM,
  },
  {
    id: "neural-hybrid-multilingual",
    label: "Fossel hybrid + multilingual MiniLM (external embedder)",
    kind: "external",
    model: MULTILINGUAL_MINILM,
    license: "Apache-2.0 (inherited from base sentence-transformers model; Xenova conversion card omits a license field)",
    licenseSource:
      "https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
    dim: MODEL_DIM,
  },
];

const ENV_KEYS = [
  "FOSSEL_EMBEDDINGS",
  "FOSSEL_EMBEDDER_CMD",
  "FOSSEL_EMBED_MODEL",
  "FOSSEL_EMBED_CACHE",
] as const;

function snapshotEnv(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
  }
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function resetEnv(): void {
  delete process.env.FOSSEL_EMBEDDINGS;
  delete process.env.FOSSEL_EMBEDDER_CMD;
  delete process.env.FOSSEL_EMBED_MODEL;
  delete process.env.FOSSEL_EMBED_CACHE;
}

function shellQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function configureEnv(spec: SystemSpec): void {
  resetEnv();
  if (spec.kind === "lexical") {
    return;
  }
  process.env.FOSSEL_EMBEDDINGS = "1";
  if (spec.kind === "hashed") {
    return;
  }
  process.env.FOSSEL_EMBEDDER_CMD = `${shellQuote(process.execPath)} ${shellQuote(EMBEDDER_SCRIPT)}`;
  process.env.FOSSEL_EMBED_MODEL = spec.model!;
  process.env.FOSSEL_EMBED_CACHE = CACHE_DIR;
}

function now(): number {
  return performance.now();
}

function round(value: number, places = 1): number {
  return Number(value.toFixed(places));
}

function dirSizeBytes(dir: string): number {
  if (!existsSync(dir)) {
    return 0;
  }
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? dirSizeBytes(path) : statSync(path).size;
  }
  return total;
}

interface QuerySample {
  item: EvalCase;
  rows: ContextRow[];
  rowById: Map<number, ContextRow>;
  scores: Map<number, number> | null;
  retrievalMs: number;
  scoreLookupMs: number;
}

interface ReplaySample {
  rows: ContextRow[];
  rowById: Map<number, ContextRow>;
  scores: Map<number, number> | null;
}

interface PolicyRun {
  metrics: PolicyMetrics;
  selections: Map<string, SelectionOutcome>;
  gateMs: number[];
}

interface SystemResult {
  id: string;
  label: string;
  embedder: {
    kind: SystemKind;
    model: string | null;
    license: string | null;
    licenseSource: string | null;
    vectorDim: number | null;
    vectorWeight: number | null;
  };
  storage: {
    vectorRows: number;
    vectorDim: number | null;
    modelCacheBytes: number;
    modelCacheMb: number;
  };
  calibration:
    | (CalibrationSelection & { calibratedOn: "train"; splitSize: number })
    | null;
  latencyMs: {
    evalQueries: number;
    retrieval: LatencyStats;
    scoreLookup: LatencyStats | null;
    shippedGate: LatencyStats;
    candidateGate: LatencyStats | null;
    shippedTotal: LatencyStats;
    candidateTotal: LatencyStats | null;
    replayCollectionMs: number;
  };
  eval: {
    shipped: PolicyMetrics;
    candidate: PolicyMetrics | null;
  };
  replay: {
    excludedCategories: string[];
    shipped: ReplayMetrics;
    candidate: ReplayMetrics | null;
  };
  evalCases: Array<{
    id: string;
    source: "positive" | "negative";
    category: string;
    query: string;
    expectedKeys: string[];
    hardNegativeKeys: string[];
    shippedSelectedKeys: string[];
    candidateSelectedKeys: string[] | null;
  }>;
  notes: string[];
}

interface SafeguardResult {
  sessionDedupe: boolean;
  maxMemoriesBounded: boolean;
  textLimitBounded: boolean;
  repositoryIsolation: boolean;
  pendingProposalIsolation: boolean;
  exactIdentifierDecoyRejection: boolean;
  staleRevisedDecoysEvaluated: boolean;
  details: Record<string, string>;
}

interface TopicReplayInput {
  dataset: TopicDataset;
  evaluation: TopicEvaluation;
  firstStepDelivered: Map<string, string[]>;
}

function assertVectorIndex(
  ingested: ReturnType<typeof ingest>,
  expectedCount: number,
  expectedDim: number,
  external: boolean,
): void {
  const row = ingested.db
    .prepare(
      `SELECT COUNT(*) AS count, MIN(dim) AS minDim, MAX(dim) AS maxDim,
              MIN(version) AS minVersion, MAX(version) AS maxVersion
       FROM memory_embeddings`,
    )
    .get() as {
    count: number;
    minDim: number | null;
    maxDim: number | null;
    minVersion: number | null;
    maxVersion: number | null;
  };
  if (row.count !== expectedCount) {
    throw new Error(`expected ${expectedCount} stored vectors, found ${row.count}`);
  }
  if (row.minDim !== expectedDim || row.maxDim !== expectedDim) {
    throw new Error(
      `expected stored vectors to have dim ${expectedDim}, got ${String(row.minDim)}..${String(row.maxDim)}`,
    );
  }
  if (external && (row.minVersion ?? 0) < 1000) {
    throw new Error(
      `external embedder vectors must use an external version, got ${String(row.minVersion)}`,
    );
  }
  if (!external && (row.minVersion ?? 0) !== 2) {
    throw new Error(
      `built-in hashed vectors must use version 2, got ${String(row.minVersion)}`,
    );
  }
}

function buildEvalCases(
  positives: NeuralHybridDataset,
  negatives: SemanticTopicDataset,
  ingested: ReturnType<typeof ingest>,
): EvalCase[] {
  const rowIdFor = (key: string, id: string): number => {
    const rowId = ingested.keyToRowId.get(key);
    if (rowId === undefined) {
      throw new Error(`${id}: unknown memory key ${key}`);
    }
    return rowId;
  };
  const cases: EvalCase[] = [];
  for (const query of positives.queries) {
    cases.push({
      id: query.id,
      source: "positive",
      split: query.split,
      category: query.category,
      query: query.query,
      relevantIds: query.relevant.map((key) => rowIdFor(key, query.id)),
      hardNegativeIds: query.hardNegatives.map((key) => rowIdFor(key, query.id)),
    });
  }
  for (const query of negatives.negatives) {
    cases.push({
      id: query.id,
      source: "negative",
      split: query.split,
      category: query.category,
      query: query.query,
      relevantIds: [],
      hardNegativeIds: [],
    });
  }
  return cases;
}

function collectSamples(
  ingested: ReturnType<typeof ingest>,
  cases: EvalCase[],
  repo: string,
  embeddingsOn: boolean,
): QuerySample[] {
  return cases.map((item) => {
    const started = now();
    const rows = fetchRepoContext(ingested.db, repo, TOPIC_RECALL_CANDIDATES, item.query, {
      searchOnly: true,
      recordAccess: false,
      backfillEmbeddings: false,
    });
    const retrievalDone = now();
    let scores: Map<number, number> | null = null;
    if (embeddingsOn) {
      const matches = vectorSearch(ingested.db, repo, item.query, VECTOR_SCORE_LIMIT, {
        backfill: false,
      });
      scores = new Map(matches.map((match) => [match.row_id, match.score]));
    }
    const scoreDone = now();
    return {
      item,
      rows,
      rowById: new Map(rows.map((row) => [row.row_id, row])),
      scores,
      retrievalMs: retrievalDone - started,
      scoreLookupMs: scores ? scoreDone - retrievalDone : 0,
    };
  });
}

function boundedSelection(
  rowIds: number[],
  rowById: Map<number, ContextRow>,
  prompt: string,
  repo: string,
): SelectionOutcome {
  const rows = rowIds
    .map((id) => rowById.get(id))
    .filter((row): row is ContextRow => row !== undefined);
  if (rows.length === 0) {
    return { rowIds: [], contextChars: 0, truncated: false };
  }
  const bounded = formatBoundedContext(
    rows,
    { repo, query: prompt, format: "markdown" },
    TOPIC_RECALL_TEXT_LIMIT,
  );
  return {
    rowIds: bounded.deliveredIds,
    contextChars: bounded.text.length,
    truncated: bounded.truncated,
  };
}

function runPolicy(
  samples: QuerySample[],
  cases: EvalCase[],
  repo: string,
  selector: (sample: QuerySample) => number[],
): PolicyRun {
  const selections = new Map<string, SelectionOutcome>();
  const gateMs: number[] = [];
  for (const sample of samples) {
    const started = now();
    const selectedIds = selector(sample);
    gateMs.push(now() - started);
    selections.set(
      sample.item.id,
      boundedSelection(selectedIds, sample.rowById, sample.item.query, repo),
    );
  }
  return {
    metrics: evaluatePolicy(cases, selections),
    selections,
    gateMs,
  };
}

function calibrate(samples: QuerySample[]): CalibrationSelection {
  const cases = samples.map((sample) => sample.item);
  const candidates: CalibrationCandidate[] = [];
  for (const threshold of THRESHOLD_CANDIDATES) {
    for (const margin of MARGIN_CANDIDATES) {
      const selections = new Map<string, SelectionOutcome>();
      for (const sample of samples) {
        const result = selectSemanticTopicRows(sample.item.query, sample.rows, [], {
          scores: sample.scores,
          threshold,
          margin,
          maxMemories: TOPIC_RECALL_MAX_MEMORIES,
        });
        selections.set(sample.item.id, {
          rowIds: result.rows.map((row) => row.row_id),
          contextChars: 0,
          truncated: false,
        });
      }
      candidates.push({
        threshold,
        margin,
        score: scoreTrainSelections(cases, selections),
      });
    }
  }
  return chooseCalibration(candidates);
}

function buildTopicReplayDataset(topic: TopicDataset): BenchDataset {
  return {
    name: topic.name,
    repo: "bench/topic-replay",
    memories: [
      ...topic.fillers.map((note, index) => ({
        key: `filler-${index + 1}`,
        note,
        type: "general" as const,
      })),
      ...Object.entries(topic.notes).map(([key, note]) => ({
        key,
        note,
        type: "convention" as const,
      })),
    ],
    queries: [],
  };
}

function collectReplayCache(
  ingested: ReturnType<typeof ingest>,
  topic: TopicDataset,
  repo: string,
  embeddingsOn: boolean,
): { cache: Map<string, ReplaySample>; ms: number } {
  const prompts = new Set<string>();
  for (const scenario of topic.scenarios) {
    if (scenario.category === "rollback-followup") {
      continue;
    }
    for (const step of scenario.steps.slice(1)) {
      prompts.add(step.prompt);
    }
  }
  const cache = new Map<string, ReplaySample>();
  let totalMs = 0;
  for (const prompt of [...prompts].sort()) {
    const started = now();
    const rows = fetchRepoContext(ingested.db, repo, TOPIC_RECALL_CANDIDATES, prompt, {
      searchOnly: true,
      recordAccess: false,
      backfillEmbeddings: false,
    });
    const scores = embeddingsOn
      ? new Map(
          vectorSearch(ingested.db, repo, prompt, VECTOR_SCORE_LIMIT, {
            backfill: false,
          }).map((match) => [match.row_id, match.score]),
        )
      : null;
    totalMs += now() - started;
    cache.set(prompt, {
      rows,
      rowById: new Map(rows.map((row) => [row.row_id, row])),
      scores,
    });
  }
  return { cache, ms: totalMs };
}

function replayTopicScenarios(
  topic: TopicDataset,
  firstStepDelivered: Map<string, string[]>,
  ingested: ReturnType<typeof ingest>,
  cache: Map<string, ReplaySample>,
  repo: string,
  selector: (prompt: string, sample: ReplaySample, shown: number[]) => number[],
): ReplayMetrics {
  const metrics: ReplayMetrics = {
    scenarios: 0,
    steps: 0,
    expectedNotes: 0,
    recalledNotes: 0,
    missedNotes: 0,
    alreadyShownNotes: 0,
    unwantedNotes: 0,
    silentSteps: 0,
    silentCorrect: 0,
    okSteps: 0,
  };
  for (const scenario of topic.scenarios) {
    if (scenario.category === "rollback-followup" || scenario.steps.length < 2) {
      continue;
    }
    metrics.scenarios += 1;
    const shown = new Set<number>();
    for (const key of firstStepDelivered.get(scenario.name) ?? []) {
      const rowId = ingested.keyToRowId.get(key);
      if (rowId !== undefined) {
        shown.add(rowId);
      }
    }
    for (let index = 1; index < scenario.steps.length; index += 1) {
      const step = scenario.steps[index];
      const sample = cache.get(step.prompt);
      if (!sample) {
        throw new Error(`missing replay candidates for "${step.prompt}"`);
      }
      const rawIds = selector(step.prompt, sample, [...shown]);
      const outcome = boundedSelection(rawIds, sample.rowById, step.prompt, repo);
      const deliveredKeys = outcome.rowIds
        .map((id) => ingested.rowIdToKey.get(id))
        .filter((key): key is string => key !== undefined);
      const earlier = new Set(
        [...shown]
          .map((id) => ingested.rowIdToKey.get(id))
          .filter((key): key is string => key !== undefined),
      );
      const allowed = step.allow ?? [];
      const notDelivered = step.expect.filter((key) => !deliveredKeys.includes(key));
      const alreadyShown = notDelivered.filter((key) => earlier.has(key));
      const missed = notDelivered.filter((key) => !earlier.has(key));
      const unwanted = deliveredKeys.filter(
        (key) => !step.expect.includes(key) && !allowed.includes(key),
      );
      metrics.steps += 1;
      metrics.expectedNotes += step.expect.length;
      metrics.missedNotes += missed.length;
      metrics.alreadyShownNotes += alreadyShown.length;
      metrics.unwantedNotes += unwanted.length;
      metrics.recalledNotes += step.expect.length - missed.length - alreadyShown.length;
      if (step.expect.length === 0 && allowed.length === 0) {
        metrics.silentSteps += 1;
        if (deliveredKeys.length === 0) {
          metrics.silentCorrect += 1;
        }
      }
      if (missed.length === 0 && unwanted.length === 0 && alreadyShown.length === 0) {
        metrics.okSteps += 1;
      }
      for (const id of outcome.rowIds) {
        shown.add(id);
      }
    }
  }
  return metrics;
}

type ReplayCache = Map<string, ReplaySample>;

function combineLatency(
  retrieval: number[],
  extra: number[] | null,
  gate: number[],
): number[] {
  return retrieval.map(
    (value, index) => value + (extra?.[index] ?? 0) + gate[index],
  );
}

function selectionKeys(
  ingested: ReturnType<typeof ingest>,
  outcome: SelectionOutcome | undefined,
): string[] {
  if (!outcome) {
    return [];
  }
  return outcome.rowIds
    .map((id) => ingested.rowIdToKey.get(id))
    .filter((key): key is string => key !== undefined);
}

function runSystem(
  dataset: NeuralHybridDataset,
  negativeDataset: SemanticTopicDataset,
  topic: TopicDataset,
  topicReplay: TopicReplayInput,
  spec: SystemSpec,
): SystemResult {
  configureEnv(spec);
  const external = spec.kind === "external";
  const embeddingsOn = spec.kind !== "lexical";
  const expectedDim = spec.kind === "lexical" ? null : spec.dim ?? 256;

  if (external && !process.env.FOSSEL_EMBEDDER_CMD) {
    throw new Error("external system is missing FOSSEL_EMBEDDER_CMD");
  }
  if (!external && process.env.FOSSEL_EMBEDDER_CMD) {
    throw new Error("FOSSEL_EMBEDDER_CMD leaked into non-external system");
  }

  const modelDir = spec.model ? join(CACHE_DIR, spec.model) : "";
  const modelColdStartMs = (() => {
    if (!external) {
      return 0;
    }
    if (!externalEmbedderConfigured()) {
      throw new Error("external embedder is not configured");
    }
    const startedAt = now();
    const probe = embedTextExternal("semantic-topic cold-start probe");
    const elapsed = now() - startedAt;
    if (!probe) {
      throw new Error(
        `external embedder probe failed for ${spec.model}; refusing to label fallback vectors as neural`,
      );
    }
    if (probe.length !== expectedDim) {
      throw new Error(
        `external embedder probe returned dim ${probe.length}, expected ${String(expectedDim)}`,
      );
    }
    return elapsed;
  })();

  const ingested = ingest(dataset);
  const topicIngested = ingest(buildTopicReplayDataset(topic));
  try {
    let indexBuildMs = 0;
    if (embeddingsOn) {
      const startedAt = now();
      withEmbeddings(true, () => backfillRepoEmbeddings(ingested.db, dataset.repo));
      withEmbeddings(true, () => backfillRepoEmbeddings(topicIngested.db, "bench/topic-replay"));
      indexBuildMs = now() - startedAt;
      assertVectorIndex(ingested, dataset.memories.length, expectedDim!, external);
      assertVectorIndex(topicIngested, Object.keys(topic.notes).length + topic.fillers.length, expectedDim!, external);
    }

    const cases = buildEvalCases(dataset, negativeDataset, ingested);
    const trainCases = cases.filter((item) => item.split === "train");
    const evalCases = cases.filter((item) => item.split === "eval");

    // Train collection happens first and warms the optional external embedder;
    // eval collection is timed afterward.
    const trainSamples = collectSamples(ingested, trainCases, dataset.repo, embeddingsOn);
    const evalSamples = collectSamples(ingested, evalCases, dataset.repo, embeddingsOn);

    const selectedCalibration = embeddingsOn ? calibrate(trainSamples) : null;
    const calibration = selectedCalibration
      ? {
          ...selectedCalibration,
          calibratedOn: "train" as const,
          splitSize: trainSamples.length,
        }
      : null;
    const shippedRun = runPolicy(evalSamples, evalCases, dataset.repo, (sample) =>
      selectTopicRecallRows(sample.item.query, sample.rows, []).map((row) => row.row_id),
    );
    const candidateRun = calibration
      ? runPolicy(evalSamples, evalCases, dataset.repo, (sample) =>
          selectSemanticTopicRows(sample.item.query, sample.rows, [], {
            scores: sample.scores,
            threshold: calibration.threshold,
            margin: calibration.margin,
            maxMemories: TOPIC_RECALL_MAX_MEMORIES,
          }).rows.map((row) => row.row_id),
        )
      : null;

    const { cache: replayCache, ms: replayCollectionMs } = collectReplayCache(
      topicIngested,
      topic,
      "bench/topic-replay",
      embeddingsOn,
    );
    const shippedReplay = replayTopicScenarios(
      topic,
      topicReplay.firstStepDelivered,
      topicIngested,
      replayCache,
      "bench/topic-replay",
      (prompt, sample, shown) =>
        selectTopicRecallRows(prompt, sample.rows, shown).map((row) => row.row_id),
    );
    const candidateReplay = calibration
      ? replayTopicScenarios(
          topic,
          topicReplay.firstStepDelivered,
          topicIngested,
          replayCache,
          "bench/topic-replay",
          (prompt, sample, shown) =>
            selectSemanticTopicRows(prompt, sample.rows, shown, {
              scores: sample.scores,
              threshold: calibration.threshold,
              margin: calibration.margin,
              maxMemories: TOPIC_RECALL_MAX_MEMORIES,
            }).rows.map((row) => row.row_id),
        )
      : null;

    const retrievalTimes = evalSamples.map((sample) => sample.retrievalMs);
    const scoreLookupTimes = evalSamples.map((sample) => sample.scoreLookupMs);
    const shippedTotal = combineLatency(
      retrievalTimes,
      null,
      shippedRun.gateMs,
    );
    const candidateTotal = candidateRun
      ? combineLatency(retrievalTimes, scoreLookupTimes, candidateRun.gateMs)
      : null;
    const modelCacheBytes = modelDir ? dirSizeBytes(modelDir) : 0;

    const notes: string[] = [];
    if (spec.kind === "lexical") {
      notes.push(
        "Baseline: shipped lexical overlap gate over fetchRepoContext with embeddings off; semantic candidate is not applicable without vectors.",
      );
    } else if (spec.kind === "hashed") {
      notes.push(
        "Built-in feature-hashed vectors (256 dim, shipped vector weight 0.8); threshold and margin calibrated on train split only.",
      );
    } else {
      notes.push(
        `Model ${spec.model}, q8 via examples/embedder-transformers.mjs; ${MODEL_DIM} dimensions; license ${spec.license}; vector weight fixed at ${VECTOR_WEIGHT}.`,
      );
      notes.push(
        "Score lookup calls production vectorSearch separately from fetchRepoContext, so external candidate latency includes two embedder process spawns per query and is an upper bound.",
      );
    }
    notes.push(
      "Topic-recall replay includes non-rollback scenarios; rollback-followup is a separate unchanged fallback path pinned by existing tests.",
    );
    if (modelDir && !existsSync(modelDir)) {
      notes.push(
        "Model cache was missing at start; cold start and index build include a one-time network download. Re-run for warm-cache numbers.",
      );
    }
    if (!embeddingsEnabled() && embeddingsOn) {
      throw new Error("embeddings flag unexpectedly disabled");
    }

    return {
      id: spec.id,
      label: spec.label,
      embedder: {
        kind: spec.kind,
        model: spec.model ?? null,
        license: spec.license ?? null,
        licenseSource: spec.licenseSource ?? null,
        vectorDim: expectedDim,
        vectorWeight: embeddingsOn ? VECTOR_WEIGHT : null,
      },
      storage: {
        vectorRows: embeddingsOn ? dataset.memories.length : 0,
        vectorDim: expectedDim,
        modelCacheBytes,
        modelCacheMb: round(modelCacheBytes / 1024 / 1024, 1),
      },
      calibration,
      latencyMs: {
        evalQueries: evalSamples.length,
        retrieval: summarizeLatency(retrievalTimes),
        scoreLookup: embeddingsOn ? summarizeLatency(scoreLookupTimes) : null,
        shippedGate: summarizeLatency(shippedRun.gateMs),
        candidateGate: candidateRun ? summarizeLatency(candidateRun.gateMs) : null,
        shippedTotal: summarizeLatency(shippedTotal),
        candidateTotal: candidateTotal ? summarizeLatency(candidateTotal) : null,
        replayCollectionMs: round(replayCollectionMs, 1),
      },
      eval: {
        shipped: shippedRun.metrics,
        candidate: candidateRun?.metrics ?? null,
      },
      replay: {
        excludedCategories: ["rollback-followup"],
        shipped: shippedReplay,
        candidate: candidateReplay,
      },
      evalCases: evalSamples.map((sample) => ({
        id: sample.item.id,
        source: sample.item.source,
        category: sample.item.category,
        query: sample.item.query,
        expectedKeys: sample.item.relevantIds
          .map((id) => ingested.rowIdToKey.get(id))
          .filter((key): key is string => key !== undefined),
        hardNegativeKeys: sample.item.hardNegativeIds
          .map((id) => ingested.rowIdToKey.get(id))
          .filter((key): key is string => key !== undefined),
        shippedSelectedKeys: selectionKeys(ingested, shippedRun.selections.get(sample.item.id)),
        candidateSelectedKeys: candidateRun
          ? selectionKeys(ingested, candidateRun.selections.get(sample.item.id))
          : null,
      })),
      notes: [
        ...notes,
        `coldStartMs=${round(modelColdStartMs + ingested.timings.setupMs)}; indexBuildMs=${round(indexBuildMs + ingested.timings.insertMs)}; dbSizeKb=${round(
          (() => {
            ingested.db.pragma("wal_checkpoint(TRUNCATE)");
            return statSync(ingested.db.name).size / 1024;
          })(),
          1,
        )}`,
      ],
    };
  } finally {
    ingested.cleanup();
    topicIngested.cleanup();
    resetEnv();
  }
}

function fakeContextRow(
  rowId: number,
  note: string,
  tags = "[]",
): ContextRow {
  return {
    row_id: rowId,
    id: `m${rowId}`,
    repo: "safeguard",
    type: "general",
    note,
    tags,
    created_at: 1,
    updated_at: 1,
    pinned: 0,
    source: "search",
  };
}

function runSafeguards(
  positiveDataset: NeuralHybridDataset,
): SafeguardResult {
  const rows = [
    fakeContextRow(1, "Cache entries expire after five minutes.", '["cache"]'),
    fakeContextRow(2, "Cache entries expire after ten minutes.", '["cache"]'),
    fakeContextRow(3, "Cache entries expire after fifteen minutes.", '["cache"]'),
    fakeContextRow(4, "Cache entries expire after twenty minutes.", '["cache"]'),
    fakeContextRow(5, "Cache entries expire after thirty minutes.", '["cache"]'),
  ];
  const scores = new Map([
    [1, 0.9],
    [2, 0.8],
    [3, 0.7],
    [4, 0.6],
    [5, 0.5],
  ]);
  const deduped = selectSemanticTopicRows("cache entries expire", rows, [1], {
    scores,
    threshold: 0.1,
    margin: 0,
    maxMemories: TOPIC_RECALL_MAX_MEMORIES,
  });
  const sessionDedupe =
    deduped.rows.length > 0 && deduped.rows.every((row) => row.row_id !== 1);

  const allSelected = selectSemanticTopicRows("cache entries expire", rows, [], {
    scores,
    threshold: 0.1,
    margin: 0,
    maxMemories: TOPIC_RECALL_MAX_MEMORIES,
  });
  const maxMemoriesBounded =
    allSelected.rows.length <= TOPIC_RECALL_MAX_MEMORIES;

  const longRows = [1, 2, 3].map((id) =>
    fakeContextRow(id, `long note ${id} ${"x".repeat(3000)}`),
  );
  const bounded = formatBoundedContext(
    longRows,
    { repo: "safeguard", format: "markdown" },
    TOPIC_RECALL_TEXT_LIMIT,
  );
  const textLimitBounded =
    bounded.text.length <= TOPIC_RECALL_TEXT_LIMIT && bounded.truncated;

  const identifierRows = [
    fakeContextRow(10, "INV_SYNC_409 is returned for duplicate idempotency keys."),
    fakeContextRow(11, "INV_SYNC_408 is returned when the batch is locked."),
  ];
  const exact = selectSemanticTopicRows("INV_SYNC_409", identifierRows, [], {
    scores: new Map([
      [10, 0.5],
      [11, 0.49],
    ]),
    threshold: 0.1,
    margin: 0,
    maxMemories: TOPIC_RECALL_MAX_MEMORIES,
  });
  const exactIdentifierDecoyRejection =
    exact.rows.length === 1 && exact.rows[0].row_id === 10 && exact.reason === "exact_identifier";

  const safeguardDataset: BenchDataset = {
    name: "semantic-topic-safeguards",
    repo: "repo-a",
    memories: [
      {
        key: "target-a",
        note: "The billing worker retries failed card charges with exponential backoff.",
        type: "convention",
        tags: ["billing", "retries"],
        repo: "repo-a",
      },
      {
        key: "target-b",
        note: "The billing worker retries failed card charges with exponential backoff.",
        type: "convention",
        tags: ["billing", "retries"],
        repo: "repo-b",
      },
    ],
    queries: [],
  };
  const ingested = ingest(safeguardDataset);
  let repositoryIsolation = false;
  let pendingProposalIsolation = false;
  try {
    withEmbeddings(true, () => {
      for (const repo of ingested.repos) {
        backfillRepoEmbeddings(ingested.db, repo);
      }
    });
    const query = "billing worker retries failed card charges";
    const rowsForRepo = withEmbeddings(true, () =>
      fetchRepoContext(ingested.db, "repo-a", TOPIC_RECALL_CANDIDATES, query, {
        searchOnly: true,
        recordAccess: false,
        backfillEmbeddings: false,
      }),
    );
    const keys = rowsForRepo
      .map((row) => ingested.rowIdToKey.get(row.row_id))
      .filter((key): key is string => key !== undefined);
    repositoryIsolation =
      rowsForRepo.length > 0 &&
      rowsForRepo.every((row) => row.repo === "repo-a") &&
      keys.includes("target-a") &&
      !keys.includes("target-b");

    const pending = submitPendingProposal(
      ingested.db,
      { note: "PENDING_SEMANTIC_TOPIC_MARKER billing worker retries failed card charges" },
      { repo: "repo-a", sourceClient: "codex" },
    );
    const rowsAfterPending = withEmbeddings(true, () =>
      fetchRepoContext(
        ingested.db,
        "repo-a",
        TOPIC_RECALL_CANDIDATES,
        `${query} PENDING_SEMANTIC_TOPIC_MARKER`,
        { searchOnly: true, recordAccess: false, backfillEmbeddings: false },
      ),
    );
    pendingProposalIsolation =
      pending.status === "stored" &&
      rowsAfterPending.every((row) => !row.note.includes("PENDING_SEMANTIC_TOPIC_MARKER"));
  } finally {
    ingested.cleanup();
  }

  return {
    sessionDedupe,
    maxMemoriesBounded,
    textLimitBounded,
    repositoryIsolation,
    pendingProposalIsolation,
    exactIdentifierDecoyRejection,
    staleRevisedDecoysEvaluated: positiveDataset.queries.every(
      (query) => query.hardNegatives.length > 0,
    ),
    details: {
      sessionDedupe: "shown row id excluded before semantic eligibility",
      maxMemoriesBounded: `selection capped at ${TOPIC_RECALL_MAX_MEMORIES} memories`,
      textLimitBounded: `formatted context capped at ${TOPIC_RECALL_TEXT_LIMIT} chars and marked truncated`,
      repositoryIsolation: "fetchRepoContext only returned rows from the requested repo",
      pendingProposalIsolation: "pending proposal marker never appeared in fetchRepoContext candidates",
      exactIdentifierDecoyRejection: "exact identifier branch selected the matching sibling, not the stale decoy",
      staleRevisedDecoysEvaluated: "every neural-hybrid positive query carries a labelled stale/revised hard-negative decoy; rejection is scored in hardNegativeRejectionRate",
    },
  };
}

function table(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map((_, index) => (index === 0 ? "---" : "---:")).join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

const pct = (value: number | undefined): string =>
  `${((value ?? 0) * 100).toFixed(1)}%`;

function render(
  results: SystemResult[],
  decision: ReturnType<typeof decideSemanticTopic>,
  safeguards: SafeguardResult,
): string {
  const setup = table(
    ["System", "Threshold", "Margin", "Model cache (MB)"],
    results.map((result) => [
      result.label,
      result.calibration ? String(result.calibration.threshold) : "n/a",
      result.calibration ? String(result.calibration.margin) : "n/a",
      result.storage.modelCacheMb.toFixed(1),
    ]),
  );
  const latency = table(
    ["System", "Eval queries", "Retrieval p50 (ms)", "Score lookup p50 (ms)", "Shipped total p50 (ms)", "Candidate total p50 (ms)"],
    results.map((result) => [
      result.label,
      String(result.latencyMs.evalQueries),
      result.latencyMs.retrieval.p50.toFixed(2),
      result.latencyMs.scoreLookup
        ? result.latencyMs.scoreLookup.p50.toFixed(2)
        : "n/a",
      result.latencyMs.shippedTotal.p50.toFixed(2),
      result.latencyMs.candidateTotal
        ? result.latencyMs.candidateTotal.p50.toFixed(2)
        : "n/a",
    ]),
  );
  const qualityRows: string[][] = [];
  for (const result of results) {
    for (const [policy, metrics] of [
      ["shipped", result.eval.shipped],
      ["candidate", result.eval.candidate],
    ] as const) {
      if (!metrics) {
        continue;
      }
      qualityRows.push([
        result.id,
        policy,
        pct(metrics.recall),
        pct(metrics.paraphraseRecall),
        pct(metrics.exactIdentifierRecall),
        pct(metrics.falsePositiveInjectionRate),
        pct(metrics.negativeAbstentionRate),
        pct(metrics.hardNegativeRejectionRate),
        String(metrics.contextSize.meanChars.toFixed(1)),
      ]);
    }
  }
  const quality = table(
    ["System", "Policy", "Recall", "Paraphrase", "Exact ID", "FP injection", "Neg. abstain", "Hard-neg. reject", "Mean context chars"],
    qualityRows,
  );
  const replayRows = results.flatMap((result) => {
    const rows: string[][] = [
      [
        result.id,
        "shipped",
        String(result.replay.shipped.recalledNotes),
        String(result.replay.shipped.missedNotes),
        String(result.replay.shipped.unwantedNotes),
        `${result.replay.shipped.silentCorrect}/${result.replay.shipped.silentSteps}`,
      ],
    ];
    if (result.replay.candidate) {
      rows.push([
        result.id,
        "candidate",
        String(result.replay.candidate.recalledNotes),
        String(result.replay.candidate.missedNotes),
        String(result.replay.candidate.unwantedNotes),
        `${result.replay.candidate.silentCorrect}/${result.replay.candidate.silentSteps}`,
      ]);
    }
    return rows;
  });
  const replay = table(
    ["System", "Policy", "Recalled", "Missed", "Unwanted", "Silent correct"],
    replayRows,
  );
  const safeguardLines = Object.entries(safeguards)
    .filter(([key]) => key !== "details")
    .map(([key, value]) => `- ${key}: ${String(value)}`);
  return [
    "### Setup and train-only calibration",
    setup,
    "",
    `### Held-out eval latency (${results[0].latencyMs.evalQueries} eval queries timed)`,
    latency,
    "",
    "### Held-out eval quality by query type and policy",
    quality,
    "",
    "### Topic-recall replay (non-rollback scenarios)",
    replay,
    "",
    "### Safeguards",
    ...safeguardLines,
    "",
    `### Go/no-go: ${decision.decision}`,
    `Scope: ${decision.scope}`,
    ...decision.rationale.map((line) => `- ${line}`),
  ].join("\n");
}

function environment(): Record<string, string | number> {
  const cpu = cpus();
  const probe = new Database(":memory:");
  const sqlite = (probe.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
  probe.close();
  return {
    node: process.version,
    os: `${platform()} ${release()} ${arch()}`,
    cpu: cpu[0]?.model.trim() ?? "unknown",
    logicalCores: cpu.length,
    memoryGb: round(totalmem() / 1024 ** 3, 1),
    sqlite,
  };
}

function main(): void {
  const positiveDataset = JSON.parse(
    readFileSync(POSITIVE_PATH, "utf8"),
  ) as NeuralHybridDataset;
  const negativeDataset = JSON.parse(
    readFileSync(NEGATIVE_PATH, "utf8"),
  ) as SemanticTopicDataset;
  const topicDataset = JSON.parse(
    readFileSync(TOPIC_PATH, "utf8"),
  ) as TopicDataset;
  const errors = validateSemanticTopicDataset(negativeDataset, positiveDataset);
  if (errors.length > 0) {
    throw new Error(`invalid semantic-topic dataset:\n- ${errors.join("\n- ")}`);
  }
  const savedEnv = snapshotEnv();
  try {
    if (process.env.FOSSEL_EMBEDDER_CMD?.trim()) {
      throw new Error(
        "FOSSEL_EMBEDDER_CMD is set externally; unset it so the benchmark controls embedders explicitly.",
      );
    }
    resetEnv();

    const topicEvaluation = evaluateTopicRecall(topicDataset);
    const firstStepDelivered = new Map<string, string[]>();
    for (const step of topicEvaluation.steps) {
      if (step.phase === "first") {
        firstStepDelivered.set(step.scenario, step.delivered);
      }
    }
    resetEnv();
    const committedTopicSnapshot = existsSync(TOPIC_SNAPSHOT_PATH)
      ? readFileSync(TOPIC_SNAPSHOT_PATH, "utf8")
      : "";
    const existingDefaultBenchmarkMatchesSnapshot = snapshotsMatch(
      committedTopicSnapshot,
      `${JSON.stringify(topicEvaluation, null, 2)}\n`,
    );

    const trainPositiveCount = positiveDataset.queries.filter(
      (query) => query.split === "train",
    ).length;
    const evalPositiveCount = positiveDataset.queries.filter(
      (query) => query.split === "eval",
    ).length;
    const trainNegativeCount = negativeDataset.negatives.filter(
      (query) => query.split === "train",
    ).length;
    const evalNegativeCount = negativeDataset.negatives.filter(
      (query) => query.split === "eval",
    ).length;
    console.log(`Dataset: ${negativeDataset.name} v${negativeDataset.version}`);
    console.log(
      `  positives ${positiveDataset.name}: ${positiveDataset.memories.length} memories, ${positiveDataset.queries.length} queries (${trainPositiveCount} train / ${evalPositiveCount} eval)`,
    );
    console.log(
      `  negatives: ${negativeDataset.negatives.length} queries (${trainNegativeCount} train / ${evalNegativeCount} eval) across ${[...new Set(negativeDataset.negatives.map((query) => query.category))].sort().join(", ")}`,
    );

    const topicReplay: TopicReplayInput = {
      dataset: topicDataset,
      evaluation: topicEvaluation,
      firstStepDelivered,
    };
    const results: SystemResult[] = [];
    for (const spec of SYSTEMS) {
      console.log(`Running ${spec.id}...`);
      results.push(
        runSystem(
          positiveDataset,
          negativeDataset,
          topicDataset,
          topicReplay,
          spec,
        ),
      );
    }

    const decisionInputs: DecisionSystemInput[] = results
      .filter(
        (result): result is SystemResult & { eval: { shipped: PolicyMetrics; candidate: PolicyMetrics }; replay: { excludedCategories: string[]; shipped: ReplayMetrics; candidate: ReplayMetrics } } =>
          result.eval.candidate !== null && result.replay.candidate !== null,
      )
      .map((result) => ({
        id: result.id,
        label: result.label,
        externalModel: result.embedder.kind === "external",
        shipped: result.eval.shipped,
        candidate: result.eval.candidate,
        replay: {
          shipped: result.replay.shipped,
          candidate: result.replay.candidate,
        },
      }));
    const decision = decideSemanticTopic(decisionInputs);
    const safeguards = runSafeguards(positiveDataset);
    console.log(`\n${render(results, decision, safeguards)}\n`);
    for (const result of results) {
      for (const note of result.notes) {
        console.log(`- ${result.label}: ${note}`);
      }
    }

    const payload = {
      generatedBy: "npm run bench:semantic-topic",
      generatedAt: new Date().toISOString(),
      dataset: {
        name: negativeDataset.name,
        version: negativeDataset.version,
        positiveDataset: {
          name: positiveDataset.name,
          version: positiveDataset.version,
          memories: positiveDataset.memories.length,
          queries: positiveDataset.queries.length,
          trainQueries: trainPositiveCount,
          evalQueries: evalPositiveCount,
          categories: [...new Set(positiveDataset.queries.map((query) => query.category))].sort(),
        },
        negatives: negativeDataset.negatives.length,
        trainNegatives: trainNegativeCount,
        evalNegatives: evalNegativeCount,
        negativeCategories: [...new Set(negativeDataset.negatives.map((query) => query.category))].sort(),
        synthetic: true,
        splitPolicy:
          "Fixed train/eval split in both datasets; threshold and margin are calibrated on train only and eval is never read during calibration.",
      },
      method: {
        candidatePolicy:
          "Exact identifier lexical branch OR cosine threshold with optional top1-top2 abstain margin; preserves candidate order, session dedupe, max 3 memories and 2500-char bounded context.",
        thresholdCandidates: [...THRESHOLD_CANDIDATES],
        marginCandidates: [...MARGIN_CANDIDATES],
        calibrationMetric:
          "train micro F1, then fewer false-positive rows, fewer false-positive queries, more negative abstentions, more decoy rejections, smaller margin, higher threshold",
        fusionWeight: VECTOR_WEIGHT,
        vectorScoreAccess:
          "fetchRepoContext candidates plus a separate production vectorSearch call to read cosine scores; external candidate latency therefore includes two embedder process spawns per query",
        replayExcludedCategories: ["rollback-followup"],
        existingDefaultBenchmarkMatchesSnapshot,
        defaultRetrievalChanged: false,
        baselineSnapshotsModified: false,
        liveGenerativeModelCalled: false,
        tokenSavingsEstimated: false,
      },
      existingDefaultBenchmark: {
        generatedBy: topicEvaluation.generatedBy,
        later: topicEvaluation.summary.later,
        matchesCommittedSnapshot: existingDefaultBenchmarkMatchesSnapshot,
      },
      environment: environment(),
      safeguards,
      decision,
      results,
    };
    mkdirSync(dirname(RESULTS_PATH), { recursive: true });
    writeFileSync(RESULTS_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    console.log(`\nResults written to ${RESULTS_PATH}`);
  } finally {
    restoreEnv(savedEnv);
  }
}

try {
  main();
} catch (error) {
  console.error(
    `bench:semantic-topic failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
