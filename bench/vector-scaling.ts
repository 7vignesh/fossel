/**
 * Vector scaling, index and bounded-rerank evaluation (#296).
 *
 *   npm run bench:vector-scaling
 *
 * Runs four offline systems across deterministic 1k / 10k / 50k memory
 * corpora (fixed seed; 15 exact-symbol and 15 paraphrase queries from
 * scale-1k):
 *
 *   fossel-fts                  current production FTS5 lexical baseline
 *   fossel-vector-scan          current production vectorSearch() over the
 *                               built-in 256-dim feature-hashed vectors
 *                               (includes query IDF weighting, full scan, sort)
 *   sqlite-vec-knn              the same stored vectors in a vec0 cosine table
 *                               queried by KNN (benchmark-only dev dependency)
 *   sqlite-vec-bounded-rerank   vec0 KNN top-20 fused with FTS5 top-20 through
 *                               the existing RRF weights (bounded rerank)
 *
 * Each corpus/system runs in a fresh Node process so RSS and heap measurements
 * are isolated and the query-side IDF cache starts cold. Results include index
 * build, cold-start, storage, memory, p50/p95 latency, retrieval quality by
 * query category and scan-vs-vec0 ranking parity. This benchmark is optional,
 * offline, and outside `npm run ci`; wall-clock fields vary and are not
 * snapshot-gated. No runtime retrieval behavior or baseline snapshot changes.
 */

import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  cpus,
  platform,
  release,
  arch,
  totalmem,
} from "node:os";
import {
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EMBEDDING_DIM,
  activeEmbeddingMeta,
  embedTextHashed,
  vectorToBuffer,
} from "../src/lib/embeddings.js";
import { clearIdfCache, computeRepoIdf } from "../src/lib/idf.js";
import { searchFts } from "../src/lib/fts.js";
import { DEFAULT_FUSION_WEIGHTS, fuseRrf } from "../src/lib/fusion.js";
import { backfillRepoEmbeddings, vectorSearch } from "../src/lib/vector-index.js";
import {
  buildVectorScalingDataset,
  VECTOR_SCALING_SEED,
  VECTOR_SCALING_SIZES,
} from "./datasets/vector-scaling.js";
import { ingest, withEmbeddings } from "./lib/harness.js";
import { summarizeLatency, type LatencyStats } from "./lib/latency.js";
import {
  summarize,
  summarizeByCategory,
  type QueryOutcome,
} from "./lib/metrics.js";
import {
  RERANK_POOL,
  SCALING_LIMIT,
  SCALING_SYSTEM_IDS,
  WARMUP_QUERIES,
  decideVectorScaling,
  validateVectorScalingDataset,
  type RankingParity,
  type ScalingMemory,
  type ScalingQuality,
  type ScalingStorage,
  type ScalingSystemId,
  type ScalingSystemResult,
  type ScalingTimings,
} from "./lib/vector-scaling.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const RESULTS_PATH = join(HERE, "results", "vector-scaling.json");

const SYSTEM_LABELS: Record<ScalingSystemId, string> = {
  "fossel-fts": "Fossel FTS5 lexical baseline",
  "fossel-vector-scan": "Fossel vector scan (built-in hashed, 256-dim)",
  "sqlite-vec-knn": "sqlite-vec vec0 KNN (same hashed vectors)",
  "sqlite-vec-bounded-rerank":
    "sqlite-vec KNN + bounded FTS5 rerank (pool 20)",
};

interface WorkerRanking {
  id: string;
  keys: string[];
}

interface WorkerOutput extends ScalingSystemResult {
  rankings: WorkerRanking[];
}

function now(): number {
  return performance.now();
}

function round(value: number, places = 1): number {
  return Number(value.toFixed(places));
}

function memMb(): { rss: number; heap: number } {
  const usage = process.memoryUsage();
  return {
    rss: usage.rss / 1024 / 1024,
    heap: usage.heapUsed / 1024 / 1024,
  };
}

function fileSizeKb(db: Database.Database): number {
  db.pragma("wal_checkpoint(TRUNCATE)");
  return round(statSync(db.name).size / 1024, 1);
}

function queryVector(
  db: Database.Database,
  repo: string,
  query: string,
): { vector: Float32Array; vectorMs: number } {
  const startedAt = now();
  const idf = computeRepoIdf(db, repo);
  const vector = embedTextHashed(query, { featureWeight: idf.weightFor });
  return { vector, vectorMs: now() - startedAt };
}

interface QueryRunResult {
  keys: string[];
  components: Record<string, number>;
}

function runWorker(size: number, system: ScalingSystemId, seed: number): WorkerOutput {
  if (process.env.FOSSEL_EMBEDDER_CMD?.trim()) {
    throw new Error(
      "FOSSEL_EMBEDDER_CMD is set; unset it so the benchmark exercises the built-in hashed embedder.",
    );
  }
  if (system === "fossel-fts") {
    delete process.env.FOSSEL_EMBEDDINGS;
  } else {
    process.env.FOSSEL_EMBEDDINGS = "1";
  }
  delete process.env.FOSSEL_EMBEDDER_CMD;

  const dataset = buildVectorScalingDataset(size, seed);
  const errors = validateVectorScalingDataset(dataset, size);
  if (errors.length > 0) {
    throw new Error(`invalid vector-scaling dataset:\n- ${errors.join("\n- ")}`);
  }
  const baselineMemory = memMb();
  const ingested = ingest(dataset);
  const { db, repo } = {
    db: ingested.db,
    repo: dataset.repo,
  };
  try {
    clearIdfCache();
    let embeddingBackfillMs = 0;
    if (system !== "fossel-fts") {
      const backfillStartedAt = now();
      withEmbeddings(true, () => backfillRepoEmbeddings(db, repo));
      embeddingBackfillMs = now() - backfillStartedAt;
    }

    let sqliteVecLoadMs = 0;
    let vecIndexBuildMs = 0;
    let vec0Rows = 0;
    const usesVec0 =
      system === "sqlite-vec-knn" || system === "sqlite-vec-bounded-rerank";
    if (usesVec0) {
      const loadStartedAt = now();
      sqliteVec.load(db);
      sqliteVecLoadMs = now() - loadStartedAt;
      const buildStartedAt = now();
      db.exec(
        `CREATE VIRTUAL TABLE vec_scale USING vec0(embedding float[${EMBEDDING_DIM}] distance_metric=cosine);`,
      );
      const { dim, version } = activeEmbeddingMeta();
      const rows = db
        .prepare(
          `
            SELECT e.memory_rowid AS row_id, e.vector AS vector
            FROM memory_embeddings AS e
            JOIN memories AS m ON m.rowid = e.memory_rowid
            WHERE m.repo = ? AND m.valid_to IS NULL AND e.dim = ? AND e.version = ?
          `,
        )
        .all(repo, dim, version) as Array<{ row_id: number; vector: Buffer }>;
      const insert = db.prepare(
        "INSERT INTO vec_scale(rowid, embedding) VALUES (?, ?)",
      );
      const tx = db.transaction(() => {
        for (const row of rows) {
          insert.run(BigInt(row.row_id), row.vector);
        }
      });
      tx();
      vec0Rows = rows.length;
      vecIndexBuildMs = now() - buildStartedAt;
    }

    const vectorCountRow = db
      .prepare(
        "SELECT COUNT(*) AS count FROM memory_embeddings WHERE dim = ? AND version = ?",
      )
      .get(EMBEDDING_DIM, activeEmbeddingMeta().version) as { count: number };
    const vectorRows = vectorCountRow.count;
    const storage: ScalingStorage = {
      dbSizeKb: fileSizeKb(db),
      vectorRows,
      vectorDim: EMBEDDING_DIM,
      rawVectorKb: round((vectorRows * EMBEDDING_DIM * 4) / 1024, 1),
      vec0Rows,
    };

    const knnStatement = usesVec0
      ? db.prepare(
          "SELECT rowid, distance FROM vec_scale WHERE embedding MATCH ? AND k = ? ORDER BY distance",
        )
      : null;

    const keysForRowIds = (rowIds: Array<number | bigint>): string[] =>
      rowIds.flatMap((rowId) => {
        const key = ingested.rowIdToKey.get(Number(rowId));
        return key === undefined ? [] : [key];
      });

    const runQuery = (query: string): QueryRunResult => {
      if (system === "fossel-fts") {
        const startedAt = now();
        const ftsRows = searchFts(db, query, {
          repo,
          limit: SCALING_LIMIT,
        }).rows;
        return {
          keys: keysForRowIds(ftsRows.map((row) => row.row_id)),
          components: { fts: now() - startedAt },
        };
      }
      if (system === "fossel-vector-scan") {
        const matches = withEmbeddings(true, () =>
          vectorSearch(db, repo, query, SCALING_LIMIT),
        );
        return {
          keys: keysForRowIds(matches.map((match) => match.row_id)),
          components: {},
        };
      }
      const prepStartedAt = now();
      const { vector, vectorMs } = queryVector(db, repo, query);
      const queryPrepMs = vectorMs;
      const blob = vectorToBuffer(vector);
      const knnStartedAt = now();
      const knnLimit = system === "sqlite-vec-bounded-rerank" ? RERANK_POOL : SCALING_LIMIT;
      const vecRows = knnStatement!.all(blob, knnLimit) as Array<{
        rowid: number | bigint;
      }>;
      const knnMs = now() - knnStartedAt;
      if (system === "sqlite-vec-knn") {
        return {
          keys: keysForRowIds(vecRows.map((row) => row.rowid)),
          components: {
            queryPrep: queryPrepMs,
            knn: knnMs,
          },
        };
      }
      const ftsStartedAt = now();
      const ftsRows = searchFts(db, query, { repo, limit: RERANK_POOL }).rows;
      const ftsMs = now() - ftsStartedAt;
      const fusionStartedAt = now();
      const fused = fuseRrf(
        [
          {
            items: ftsRows.map((row) => ({ row_id: row.row_id })),
            weight: DEFAULT_FUSION_WEIGHTS.fts,
          },
          {
            items: vecRows.map((row) => ({ row_id: Number(row.rowid) })),
            weight: DEFAULT_FUSION_WEIGHTS.vector,
          },
        ],
        (row) => row.row_id,
      );
      const fusedIds = fused
        .slice(0, SCALING_LIMIT)
        .map((entry) => entry.item.row_id);
      const fusionMs = now() - fusionStartedAt;
      return {
        keys: keysForRowIds(fusedIds),
        components: {
          queryPrep: queryPrepMs,
          knn: knnMs,
          fts: ftsMs,
          fusion: fusionMs,
        },
      };
    };

    const firstQuery = dataset.queries[0];
    const firstStartedAt = now();
    runQuery(firstQuery.query);
    const firstQueryMs = now() - firstStartedAt;
    for (const query of dataset.queries.slice(0, WARMUP_QUERIES)) {
      runQuery(query.query);
    }

    const timedResults: QueryRunResult[] = [];
    const totalTimes: number[] = [];
    const componentTimes = new Map<string, number[]>();
    const rankings: WorkerRanking[] = [];
    const afterBuildMemory = memMb();
    let rssPeak = afterBuildMemory.rss;
    let heapPeak = afterBuildMemory.heap;
    for (const query of dataset.queries) {
      const startedAt = now();
      const result = runQuery(query.query);
      totalTimes.push(now() - startedAt);
      timedResults.push(result);
      rankings.push({ id: query.id, keys: result.keys });
      for (const [name, value] of Object.entries(result.components)) {
        const samples = componentTimes.get(name) ?? [];
        samples.push(value);
        componentTimes.set(name, samples);
      }
      const memory = memMb();
      if (memory.rss > rssPeak) rssPeak = memory.rss;
      if (memory.heap > heapPeak) heapPeak = memory.heap;
    }
    const memory: ScalingMemory = {
      rssBaselineMb: round(baselineMemory.rss, 1),
      rssAfterBuildMb: round(afterBuildMemory.rss, 1),
      rssPeakQueryMb: round(rssPeak, 1),
      rssPeakDeltaMb: round(rssPeak - afterBuildMemory.rss, 1),
      heapPeakQueryMb: round(heapPeak, 1),
    };

    const outcomes: QueryOutcome[] = dataset.queries.map((query, index) => ({
      retrieved: timedResults[index].keys,
      relevant: query.relevant,
    }));
    const labelled = dataset.queries.map((query, index) => ({
      category: query.category,
      outcome: outcomes[index],
    }));
    const quality: ScalingQuality = {
      overall: summarize(outcomes),
      byCategory: summarizeByCategory(labelled),
    };

    const latencyMs: Record<string, LatencyStats> = {
      total: summarizeLatency(totalTimes),
    };
    for (const name of ["queryPrep", "knn", "fts", "fusion"]) {
      const samples = componentTimes.get(name);
      if (samples && samples.length > 0) {
        latencyMs[name] = summarizeLatency(samples);
      }
    }

    const { setupMs, insertMs } = ingested.timings;
    const timings: ScalingTimings = {
      openAndMigrateMs: round(setupMs),
      insertMemoriesMs: round(insertMs),
      embeddingBackfillMs: round(embeddingBackfillMs),
      sqliteVecLoadMs: round(sqliteVecLoadMs),
      vecIndexBuildMs: round(vecIndexBuildMs),
      totalBuildMs: round(
        setupMs + insertMs + embeddingBackfillMs + sqliteVecLoadMs + vecIndexBuildMs,
      ),
      coldStartMs: round(setupMs + sqliteVecLoadMs),
      indexBuildMs: round(insertMs + embeddingBackfillMs + vecIndexBuildMs),
      firstQueryMs: round(firstQueryMs),
    };

    const notes: string[] = [];
    if (system === "fossel-fts") {
      notes.push(
        "Production searchFts() (FSM three-tier lexical search) over FTS5 with embeddings disabled, matching the shipped default; no vector table is built.",
      );
    } else if (system === "fossel-vector-scan") {
      notes.push(
        "Production vectorSearch(): repo-scoped query IDF + feature-hashed 256-dim vector + brute-force cosine over all stored rows + sort. Includes per-query backfill check.",
      );
    } else if (system === "sqlite-vec-knn") {
      notes.push(
        "Same stored hashed vectors copied into a benchmark-only vec0 cosine table; query vector prepared with production computeRepoIdf + embedTextHashed. No runtime dependency added.",
      );
    } else {
      notes.push(
        `vec0 KNN top-${RERANK_POOL} fused with FTS5 top-${RERANK_POOL} via production fuseRrf weights (fts=${DEFAULT_FUSION_WEIGHTS.fts}, vector=${DEFAULT_FUSION_WEIGHTS.vector}); bounded candidate pools, returns top ${SCALING_LIMIT}.`,
      );
    }
    notes.push(
      "Each system/size runs in a fresh Node worker; timings are warm-cache wall clock and vary between runs.",
    );

    return {
      id: system,
      label: SYSTEM_LABELS[system],
      size,
      timings,
      storage,
      memory,
      latencyMs,
      quality,
      notes,
      rankings,
    };
  } finally {
    ingested.cleanup();
  }
}

function table(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map((_, index) => (index === 0 ? "---" : "---:")).join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;

function render(
  results: ScalingSystemResult[],
  decision: ReturnType<typeof decideVectorScaling>,
): string {
  const sizes = [...new Set(results.map((result) => result.size))].sort((a, b) => a - b);
  const qualityRows: string[][] = [];
  const latencyRows: string[][] = [];
  const buildRows: string[][] = [];
  for (const size of sizes) {
    for (const result of results.filter((item) => item.size === size)) {
      const symbol = result.quality.byCategory.symbol;
      const paraphrase = result.quality.byCategory.paraphrase;
      qualityRows.push([
        size.toLocaleString("en-US"),
        result.id,
        result.quality.overall.mrr.toFixed(3),
        symbol ? pct(symbol.hitRate[1]) : "-",
        symbol ? pct(symbol.hitRate[3]) : "-",
        paraphrase ? pct(paraphrase.hitRate[1]) : "-",
        paraphrase ? pct(paraphrase.hitRate[3]) : "-",
        result.rankingParity
          ? `${result.rankingParity.identicalQueries}/${result.rankingParity.queries} (${result.rankingParity.sameSetQueries}/${result.rankingParity.queries} set)`
          : "n/a",
      ]);
      latencyRows.push([
        size.toLocaleString("en-US"),
        result.id,
        result.timings.firstQueryMs.toFixed(1),
        result.latencyMs.total.p50.toFixed(2),
        result.latencyMs.total.p95.toFixed(2),
        result.memory.rssPeakQueryMb.toFixed(1),
        result.memory.rssPeakDeltaMb.toFixed(1),
        result.memory.heapPeakQueryMb.toFixed(1),
      ]);
      buildRows.push([
        size.toLocaleString("en-US"),
        result.id,
        result.timings.coldStartMs.toFixed(1),
        result.timings.indexBuildMs.toFixed(1),
        result.storage.dbSizeKb.toFixed(1),
        result.storage.rawVectorKb.toFixed(1),
      ]);
    }
  }
  return [
    "### Scale, startup and storage",
    table(
      ["Size", "System", "Cold start (ms)", "Index build (ms)", "DB (KB)", "Raw vectors (KB)"],
      buildRows,
    ),
    "",
    "### Warm query latency and memory (30 timed queries)",
    table(
      [
        "Size",
        "System",
        "First query (ms)",
        "p50 (ms)",
        "p95 (ms)",
        "Peak RSS (MB)",
        "RSS delta (MB)",
        "Peak heap (MB)",
      ],
      latencyRows,
    ),
    "",
    "### Retrieval quality",
    table(
      [
        "Size",
        "System",
        "MRR",
        "Symbol hit@1",
        "Symbol hit@3",
        "Paraphrase hit@1",
        "Paraphrase hit@3",
        "Scan parity (order / set)",
      ],
      qualityRows,
    ),
    "",
    `### Decision: ${decision.decision}`,
    `Scope: ${decision.scope}`,
    ...decision.rationale.map((line) => `- ${line}`),
  ].join("\n");
}

function environment(): Record<string, string | number> {
  const cpu = cpus();
  const probe = new Database(":memory:");
  sqliteVec.load(probe);
  const sqlite = (probe.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v;
  const sqliteVector = (
    probe.prepare("SELECT vec_version() AS v").get() as { v: string }
  ).v;
  probe.close();
  return {
    node: process.version,
    os: `${platform()} ${release()} ${arch()}`,
    cpu: cpu[0]?.model.trim() ?? "unknown",
    logicalCores: cpu.length,
    memoryGb: round(totalmem() / 1024 ** 3, 1),
    sqlite,
    sqliteVec: sqliteVector,
  };
}

function parseWorkerOutput(stdout: string): WorkerOutput {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("vector-scaling worker produced no output");
  }
  return JSON.parse(trimmed) as WorkerOutput;
}

function rankParity(scan: WorkerOutput, candidate: WorkerOutput): RankingParity {
  let identicalQueries = 0;
  let sameSetQueries = 0;
  const mismatches: RankingParity["mismatches"] = [];
  for (const item of scan.rankings) {
    const other = candidate.rankings.find((entry) => entry.id === item.id);
    const identical =
      other !== undefined &&
      item.keys.length === other.keys.length &&
      item.keys.every((key, index) => key === other.keys[index]);
    if (identical) {
      identicalQueries += 1;
    }
    if (other !== undefined) {
      const scanSet = [...item.keys].sort().join("\u0000");
      const vecSet = [...other.keys].sort().join("\u0000");
      if (scanSet === vecSet) {
        sameSetQueries += 1;
      }
      if (!identical) {
        mismatches.push({
          id: item.id,
          scanKeys: item.keys,
          vecKeys: other.keys,
        });
      }
    }
  }
  return {
    queries: scan.rankings.length,
    limit: SCALING_LIMIT,
    identicalQueries,
    sameSetQueries,
    mismatches,
  };
}

function main(): void {
  if (process.argv.includes("--worker")) {
    const index = process.argv.indexOf("--worker");
    const size = Number(process.argv[index + 1]);
    const system = process.argv[index + 2] as ScalingSystemId;
    const seed = Number(process.argv[index + 3] ?? VECTOR_SCALING_SEED);
    if (!Number.isInteger(size) || size <= 0) {
      throw new Error(`invalid worker size ${String(process.argv[index + 1])}`);
    }
    if (!SCALING_SYSTEM_IDS.includes(system)) {
      throw new Error(`invalid worker system ${String(system)}`);
    }
    const output = runWorker(size, system, seed);
    process.stdout.write(JSON.stringify(output));
    return;
  }

  if (process.env.FOSSEL_EMBEDDER_CMD?.trim()) {
    throw new Error(
      "FOSSEL_EMBEDDER_CMD is set; unset it so the benchmark controls the built-in embedder explicitly.",
    );
  }
  delete process.env.FOSSEL_EMBEDDINGS;
  if (!existsSync(join(HERE, "datasets", "scale-1k.ts"))) {
    throw new Error("missing scale-1k dataset module");
  }

  const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
  const workerEnv = { ...process.env };
  delete workerEnv.FOSSEL_EMBEDDER_CMD;
  delete workerEnv.FOSSEL_EMBEDDINGS;

  const spawnWorker = (size: number, system: ScalingSystemId): WorkerOutput => {
    const child = spawnSync(
      process.execPath,
      [
        tsxCli,
        SCRIPT_PATH,
        "--worker",
        String(size),
        system,
        String(VECTOR_SCALING_SEED),
      ],
      {
        encoding: "utf8",
        env: workerEnv,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    if (child.status !== 0) {
      throw new Error(
        `vector-scaling worker ${system}@${size} failed (exit ${String(child.status)}): ${child.stderr || child.stdout}`,
      );
    }
    if (child.stderr.trim()) {
      console.error(
        `[worker ${system}@${size}] ${child.stderr.trim()}`,
      );
    }
    return parseWorkerOutput(child.stdout);
  };

  const results: ScalingSystemResult[] = [];
  const datasetSummaries: Array<{
    size: number;
    memories: number;
    queries: number;
    seed: number;
  }> = [];
  for (const size of VECTOR_SCALING_SIZES) {
    const dataset = buildVectorScalingDataset(size, VECTOR_SCALING_SEED);
    const errors = validateVectorScalingDataset(dataset, size);
    if (errors.length > 0) {
      throw new Error(
        `invalid vector-scaling dataset ${size}:\n- ${errors.join("\n- ")}`,
      );
    }
    datasetSummaries.push({
      size,
      memories: dataset.memories.length,
      queries: dataset.queries.length,
      seed: VECTOR_SCALING_SEED,
    });
    console.log(`Running size ${size.toLocaleString("en-US")}...`);
    const workers = new Map<ScalingSystemId, WorkerOutput>();
    for (const system of SCALING_SYSTEM_IDS) {
      workers.set(system, spawnWorker(size, system));
    }
    const scan = workers.get("fossel-vector-scan")!;
    const vecKnn = workers.get("sqlite-vec-knn")!;
    for (const system of SCALING_SYSTEM_IDS) {
      const raw = workers.get(system)!;
      const { rankings: _rankings, ...withoutRankings } = raw;
      const result: ScalingSystemResult = withoutRankings;
      if (system === "sqlite-vec-knn") {
        result.rankingParity = rankParity(scan, vecKnn);
      }
      results.push(result);
    }
  }

  const decision = decideVectorScaling(results);
  console.log(`\n${render(results, decision)}\n`);
  for (const result of results) {
    for (const note of result.notes) {
      console.log(`- ${result.id}@${result.size}: ${note}`);
    }
  }

  const payload = {
    generatedBy: "npm run bench:vector-scaling",
    generatedAt: new Date().toISOString(),
    dataset: {
      name: "vector-scaling",
      generator: "bench/datasets/vector-scaling.ts",
      seed: VECTOR_SCALING_SEED,
      sizes: [...VECTOR_SCALING_SIZES],
      memoriesPerSize: datasetSummaries.map((item) => ({
        size: item.size,
        memories: item.memories,
      })),
      queries: 30,
      queryCategories: { symbol: 15, paraphrase: 15 },
      synthetic: true,
      reproducibility:
        "Template-generated fillers from a fixed vocabulary and seed; same inputs produce identical notes, keys and query labels on every platform.",
    },
    method: {
      limit: SCALING_LIMIT,
      warmupQueries: WARMUP_QUERIES,
      timedQueries: 30,
      rerankPool: RERANK_POOL,
      embedding: "built-in feature-hashed vectors (256 dim)",
      queryWeighting: "repo IDF (same as production vectorSearch)",
      vectorWeight: DEFAULT_FUSION_WEIGHTS.vector,
      ftsWeight: DEFAULT_FUSION_WEIGHTS.fts,
      workerIsolation: true,
      existingDefaultBenchmarksModified: false,
      defaultRetrievalChanged: false,
      runtimeDependencyAdded: false,
      liveGenerativeModelCalled: false,
      tokenSavingsEstimated: false,
    },
    environment: environment(),
    decision,
    results,
  };
  mkdirSync(dirname(RESULTS_PATH), { recursive: true });
  writeFileSync(RESULTS_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`\nResults written to ${RESULTS_PATH}`);
}

try {
  main();
} catch (error) {
  console.error(
    `bench:vector-scaling failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
}
