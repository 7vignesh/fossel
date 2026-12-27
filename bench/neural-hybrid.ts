/**
 * Held-out neural hybrid retrieval evaluation (#294).
 *
 *   npm run bench:neural-hybrid
 *
 * Compares four retrieval paths on the fixed train/eval dataset in
 * bench/datasets/neural-hybrid.json:
 *
 *   lexical                  fetchRepoContext with embeddings disabled
 *                            (FTS5 + entity/edge fusion; no vectors).
 *   hashed-hybrid            The built-in feature-hashed embedder at the
 *                            shipped vector weight (0.8); no model, no network.
 *   neural-hybrid-minilm     Optional external embedder using
 *                            examples/embedder-transformers.mjs with
 *                            Xenova/all-MiniLM-L6-v2 (q8, 384 dims).
 *   neural-hybrid-multilingual
 *                            The same external path with
 *                            Xenova/paraphrase-multilingual-MiniLM-L12-v2
 *                            (q8, 384 dims).
 *
 * Fusion weights for neural systems are calibrated on the `train` split only,
 * then the held-out `eval` split is timed and scored. Train calibration never
 * reads eval labels.
 *
 * This benchmark is optional and outside `npm run ci`: the external models are
 * local files downloaded once into the gitignored bench/.cache (~153 MB total)
 * and query latency includes one embedder process spawn per query. Wall-clock
 * timings vary between runs, so the output is written for reading, not as a
 * snapshot for `--check`. Committed baseline snapshots are not modified.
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
import { fetchRepoContext } from "../src/lib/context.js";
import {
  embedTextExternal,
  embeddingsEnabled,
  externalEmbedderConfigured,
} from "../src/lib/embeddings.js";
import { backfillRepoEmbeddings } from "../src/lib/vector-index.js";
import {
  EVAL_LIMIT,
  WEIGHT_CANDIDATES,
  decideNeuralHybrid,
  evaluateRankings,
  selectWeight,
  splitQueries,
  validateNeuralHybridDataset,
  type EvalMetrics,
  type NeuralHybridDataset,
  type NeuralHybridQuery,
  type RetrievalMetrics,
  type WeightCalibrationSample,
} from "./lib/neural-hybrid.js";
import { ingest, withEmbeddings, type IngestedDb } from "./lib/harness.js";
import { summarizeLatency, type LatencyStats } from "./lib/latency.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATASET_PATH = join(HERE, "datasets", "neural-hybrid.json");
const RESULTS_PATH = join(HERE, "results", "neural-hybrid.json");
const EMBEDDER_SCRIPT = join(HERE, "..", "examples", "embedder-transformers.mjs");
const CACHE_DIR = join(HERE, ".cache");

const MODEL_DIM = 384;
const MINILM = "Xenova/all-MiniLM-L6-v2";
const MULTILINGUAL_MINILM = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const WARMUP = 2;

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
    label: "Fossel lexical (FTS5 + entity/edge, no vectors)",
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
    calibratedOn: string | null;
  };
  coldStartMs: number;
  indexBuildMs: number;
  storage: {
    dbSizeKb: number;
    modelCacheBytes: number;
    modelCacheMb: number;
    vectorRows: number;
    vectorDim: number | null;
  };
  latencyMs: Record<string, LatencyStats>;
  eval: EvalMetrics;
  trainCalibration: {
    splitSize: number;
    candidates: WeightCalibrationSample[];
    selectedWeight: number;
  } | null;
  failures: Array<{
    id: string;
    query: string;
    category: string;
    expected: string[];
    got: string[];
  }>;
  ranks: Array<{
    id: string;
    category: string;
    rank: number | null;
    top1: string | null;
  }>;
  detailMs: Record<string, number>;
  notes: string[];
}

function fileSizeKb(db: Database.Database): number {
  db.pragma("wal_checkpoint(TRUNCATE)");
  return round(statSync(db.name).size / 1024, 1);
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

function searchKeys(
  ingested: IngestedDb,
  dataset: NeuralHybridDataset,
  query: NeuralHybridQuery,
  weight: number | null,
): string[] {
  const { db, rowIdToKey } = ingested;
  const tuning =
    weight === null ? {} : { weights: { vector: weight } };
  const rows = fetchRepoContext(
    db,
    query.repo ?? dataset.repo,
    EVAL_LIMIT,
    query.query,
    tuning,
  );
  return rows
    .filter((row) => row.source === "search")
    .map((row) => rowIdToKey.get(row.row_id))
    .filter((key): key is string => key !== undefined);
}

function runQueries(
  ingested: IngestedDb,
  dataset: NeuralHybridDataset,
  queries: NeuralHybridQuery[],
  weight: number | null,
): string[][] {
  return queries.map((query) => searchKeys(ingested, dataset, query, weight));
}

function assertVectorIndex(
  ingested: IngestedDb,
  expectedCount: number,
  expectedDim: number,
  external: boolean,
): { dim: number; version: number } {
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
    throw new Error(
      `expected ${expectedCount} stored vectors, found ${row.count}`,
    );
  }
  if (row.minDim !== expectedDim || row.maxDim !== expectedDim) {
    throw new Error(
      `expected all stored vectors to have dim ${expectedDim}, got ${String(row.minDim)}..${String(row.maxDim)}`,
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
  return { dim: row.maxDim ?? expectedDim, version: row.maxVersion ?? 0 };
}

function runSystem(
  dataset: NeuralHybridDataset,
  spec: SystemSpec,
  trainQueries: NeuralHybridQuery[],
  evalQueries: NeuralHybridQuery[],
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
  const cacheWarm = spec.model ? existsSync(modelDir) : true;

  let modelColdStartMs = 0;
  if (external) {
    if (!externalEmbedderConfigured()) {
      throw new Error("external embedder is not configured");
    }
    const startedAt = now();
    const probe = embedTextExternal("neural-hybrid cold-start probe");
    modelColdStartMs = now() - startedAt;
    if (!probe) {
      throw new Error(
        `external embedder probe failed for ${spec.model}; refusing to label fallback vectors as neural`,
      );
    }
    if (probe.length !== expectedDim) {
      throw new Error(
        `external embedder probe returned dim ${probe.length}, expected ${expectedDim}`,
      );
    }
  }

  const ingested = ingest(dataset);
  try {
    const { db } = ingested;
    let backfillMs = 0;
    if (embeddingsOn) {
      const startedAt = now();
      withEmbeddings(true, () => backfillRepoEmbeddings(db, dataset.repo));
      backfillMs = now() - startedAt;
      const stored = assertVectorIndex(
        ingested,
        dataset.memories.length,
        expectedDim!,
        external,
      );
      if (external && stored.dim !== (spec.dim ?? MODEL_DIM)) {
        throw new Error(`unexpected external vector dim ${stored.dim}`);
      }
    }

    const fixedWeight = spec.kind === "hashed" ? 0.8 : null;
    let selectedWeight = fixedWeight;
    let trainCalibration: SystemResult["trainCalibration"] = null;

    if (external) {
      const candidates: WeightCalibrationSample[] = [];
      for (const weight of WEIGHT_CANDIDATES) {
        const ranked = withEmbeddings(true, () =>
          runQueries(ingested, dataset, trainQueries, weight),
        );
        const metrics = evaluateRankings(trainQueries, ranked);
        candidates.push({
          weight,
          metrics: metrics.overall,
          hardNegatives: metrics.hardNegatives,
        });
      }
      selectedWeight = selectWeight(candidates);
      trainCalibration = {
        splitSize: trainQueries.length,
        candidates,
        selectedWeight,
      };
    }

    const evalWeight = selectedWeight ?? 0.8;

    // Warmup queries are not timed and not included in metrics.
    for (const query of trainQueries.slice(0, WARMUP)) {
      if (embeddingsOn) {
        withEmbeddings(true, () => searchKeys(ingested, dataset, query, evalWeight));
      } else {
        searchKeys(ingested, dataset, query, null);
      }
    }

    const latencySamples: number[] = [];
    const ranked: string[][] = [];
    for (const query of evalQueries) {
      const startedAt = now();
      const keys = embeddingsOn
        ? withEmbeddings(true, () => searchKeys(ingested, dataset, query, evalWeight))
        : searchKeys(ingested, dataset, query, null);
      latencySamples.push(now() - startedAt);
      ranked.push(keys);
    }

    const metrics = evaluateRankings(evalQueries, ranked);
    const failures: SystemResult["failures"] = [];
    const ranks: SystemResult["ranks"] = [];
    evalQueries.forEach((query, index) => {
      const list = ranked[index];
      const rankIndex = list.findIndex((key) => query.relevant.includes(key));
      ranks.push({
        id: query.id,
        category: query.category,
        rank: rankIndex === -1 ? null : rankIndex + 1,
        top1: list[0] ?? null,
      });
      if (rankIndex === -1) {
        failures.push({
          id: query.id,
          query: query.query,
          category: query.category,
          expected: query.relevant,
          got: list.slice(0, 5),
        });
      }
    });

    const modelCacheBytes = modelDir ? dirSizeBytes(modelDir) : 0;
    const { setupMs, insertMs } = ingested.timings;
    const notes: string[] = [];
    if (spec.kind === "lexical") {
      notes.push(
        "Baseline: fetchRepoContext with FOSSEL_EMBEDDINGS off (FTS5 + entity/edge fusion, no vectors).",
      );
    } else if (spec.kind === "hashed") {
      notes.push(
        "Built-in feature-hashed embedder, 256 dimensions, shipped default vector weight 0.8. No model, network or extra dependency.",
      );
    } else {
      notes.push(
        `Model ${spec.model}, q8 via examples/embedder-transformers.mjs; ${MODEL_DIM} dimensions; license ${spec.license}.`,
      );
      notes.push(
        "Query latency includes one external embedder process spawn per query (Node start + model load + inference), matching the production FOSSEL_EMBEDDER_CMD path.",
      );
      notes.push(
        "Cold start measures one fresh embedder process probe plus database open/migrate; it is not the neural index build.",
      );
      notes.push(
        "The external version marker is derived from the command string, so changing the model inside the same script requires a manual re-index; each system here uses a fresh database.",
      );
    }
    if (spec.model && !cacheWarm) {
      notes.push(
        "Model cache was missing at start, so cold start and index build include the one-time network download. Re-run for a warm-cache number.",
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
        vectorWeight: embeddingsOn ? evalWeight : null,
        calibratedOn: trainCalibration ? "train" : null,
      },
      coldStartMs: round(setupMs + modelColdStartMs),
      indexBuildMs: round(insertMs + backfillMs),
      storage: {
        dbSizeKb: fileSizeKb(db),
        modelCacheBytes,
        modelCacheMb: round(modelCacheBytes / 1024 / 1024, 1),
        vectorRows: embeddingsOn ? dataset.memories.length : 0,
        vectorDim: expectedDim,
      },
      latencyMs: {
        retrieval: summarizeLatency(latencySamples),
      },
      eval: metrics,
      trainCalibration,
      failures,
      ranks,
      detailMs: {
        dbOpenAndMigrate: round(setupMs),
        insertAndFtsTriggers: round(insertMs),
        embeddingBackfill: round(backfillMs),
        modelColdStart: round(modelColdStartMs),
      },
      notes,
    };
  } finally {
    ingested.cleanup();
    resetEnv();
  }
}

function table(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map((_, i) => (i === 0 ? "---" : "---:")).join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

const pct = (value: number | undefined): string =>
  `${((value ?? 0) * 100).toFixed(1)}%`;

function render(results: SystemResult[], decision: ReturnType<typeof decideNeuralHybrid>): string {
  const setup = table(
    ["System", "Weight", "Cold start (ms)", "Index build (ms)", "DB (KB)", "Model cache (MB)"],
    results.map((r) => [
      r.label,
      r.embedder.vectorWeight === null ? "n/a" : String(r.embedder.vectorWeight),
      r.coldStartMs.toFixed(1),
      r.indexBuildMs.toFixed(1),
      r.storage.dbSizeKb.toFixed(1),
      r.storage.modelCacheMb.toFixed(1),
    ]),
  );
  const latency = table(
    ["System", "Eval retrieval p50 (ms)", "p95 (ms)", "mean (ms)"],
    results.map((r) => [
      r.label,
      r.latencyMs.retrieval.p50.toFixed(2),
      r.latencyMs.retrieval.p95.toFixed(2),
      r.latencyMs.retrieval.mean.toFixed(2),
    ]),
  );
  const quality = table(
    ["System", "MRR", "Hit@1", "Hit@3", "Precision@3", "Recall@3", "Decoy top-1", "Target > decoy @3"],
    results.map((r) => [
      r.label,
      r.eval.overall.mrr.toFixed(3),
      pct(r.eval.overall.hitRate[1]),
      pct(r.eval.overall.hitRate[3]),
      pct(r.eval.overall.precision[3]),
      pct(r.eval.overall.recall[3]),
      pct(r.eval.hardNegatives.decoyTop1Rate),
      pct(r.eval.hardNegatives.targetAboveDecoyAt3),
    ]),
  );
  const categoryRows: string[][] = [];
  const categories = [...new Set(results.flatMap((r) => Object.keys(r.eval.byCategory)))].sort();
  for (const category of categories) {
    for (const r of results) {
      const m: RetrievalMetrics | undefined = r.eval.byCategory[category];
      if (!m) continue;
      categoryRows.push([
        category,
        r.label,
        m.mrr.toFixed(3),
        pct(m.hitRate[1]),
        pct(m.hitRate[3]),
        pct(m.precision[3]),
        pct(m.recall[3]),
      ]);
    }
  }
  const categoryTable = table(
    ["Category", "System", "MRR", "Hit@1", "Hit@3", "Precision@3", "Recall@3"],
    categoryRows,
  );
  return [
    "### Setup, index build and storage",
    setup,
    "",
    `### Held-out eval retrieval latency (${WARMUP} untimed warmups, then ${results[0].ranks.length} queries)`,
    latency,
    "",
    "### Held-out eval quality (24 queries across 4 categories; one target each)",
    quality,
    "",
    "### Held-out eval by category",
    categoryTable,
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
  const dataset = JSON.parse(
    readFileSync(DATASET_PATH, "utf8"),
  ) as NeuralHybridDataset;
  const errors = validateNeuralHybridDataset(dataset);
  if (errors.length > 0) {
    throw new Error(`invalid dataset:\n- ${errors.join("\n- ")}`);
  }
  const savedEnv = snapshotEnv();
  try {
    if (process.env.FOSSEL_EMBEDDER_CMD?.trim()) {
      throw new Error(
        "FOSSEL_EMBEDDER_CMD is set externally; unset it so the benchmark controls embedders explicitly.",
      );
    }
    resetEnv();

    const trainQueries = splitQueries(dataset, "train");
    const evalQueries = splitQueries(dataset, "eval");
    console.log(`Dataset: ${dataset.name} v${dataset.version}`);
    console.log(
      `  ${dataset.memories.length} memories, ${dataset.queries.length} queries (${trainQueries.length} train / ${evalQueries.length} held-out eval), limit ${EVAL_LIMIT}\n`,
    );

    const results: SystemResult[] = [];
    for (const spec of SYSTEMS) {
      console.log(`Running ${spec.id}...`);
      results.push(runSystem(dataset, spec, trainQueries, evalQueries));
    }

    const decision = decideNeuralHybrid(
      results.map((result) => ({ id: result.id, eval: result.eval })),
    );
    console.log(`\n${render(results, decision)}\n`);
    for (const r of results) {
      for (const note of r.notes) {
        console.log(`- ${r.label}: ${note}`);
      }
    }

    const payload = {
      generatedBy: "npm run bench:neural-hybrid",
      generatedAt: new Date().toISOString(),
      dataset: {
        name: dataset.name,
        version: dataset.version,
        synthetic: true,
        memories: dataset.memories.length,
        queries: dataset.queries.length,
        trainQueries: trainQueries.length,
        evalQueries: evalQueries.length,
        categories: [...new Set(dataset.queries.map((query) => query.category))].sort(),
        splitPolicy:
          "Fixed train/eval split in the dataset; weights are selected on train only and eval is never read during calibration.",
      },
      method: {
        limit: EVAL_LIMIT,
        warmupQueries: WARMUP,
        timedQueries: evalQueries.length,
        weightCandidates: [...WEIGHT_CANDIDATES],
        calibrationMetric: "train MRR, then top-1 hit rate, precision@3, decoy top-1, closeness to 0.8",
        externalEmbedder: "examples/embedder-transformers.mjs",
        dtype: "q8",
        modelDim: MODEL_DIM,
        tokenSavingsEstimated: false,
        liveGenerativeModelCalled: false,
        defaultRetrievalChanged: false,
        baselineSnapshotsModified: false,
      },
      environment: environment(),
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
    `bench:neural-hybrid failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
