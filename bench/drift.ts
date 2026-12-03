/**
 * Git-drift benchmark runner (#31).
 *
 *   npm run bench:drift            # run and refresh the snapshot
 *   npm run bench:drift -- --check # fail on drift vs the committed snapshot
 *   npx tsx bench/drift.ts --sweep # sweep the drift ranking weight (#30)
 *
 * Reports two things for the committed git-drift fixtures:
 *
 *  1. Drift detection accuracy per state — does `findStaleFileRefs` correctly
 *     classify each memory's file as drifted or not.
 *  2. Retrieval metrics per drift category, with the drift ranking weight (#30)
 *     applied. `--sweep` shows the same metrics across weights, including 0
 *     (the pre-#30 baseline).
 *
 * Results go to bench/results/git-drift.json so a change shows up as a diff.
 * Skips cleanly when git is unavailable, so a git-less CI runner does not fail.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DRIFT_STATES,
  gitAvailable,
  ingestDrift,
  scoreDriftDetection,
  scoreDriftRetrieval,
  type DriftDataset,
} from "./lib/drift.js";
import { snapshotsMatch } from "./lib/snapshot.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(HERE, "results");
const SNAPSHOT_PATH = join(RESULTS_DIR, "git-drift.json");

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;

interface Snapshot {
  dataset: string;
  generatedBy: string;
  limit: number;
  detection: {
    accuracy: number;
    byState: Record<string, { total: number; correct: number }>;
  };
  retrieval: {
    search: ReturnType<typeof scoreDriftRetrieval>["search"];
    byCategory: ReturnType<typeof scoreDriftRetrieval>["byCategory"];
  };
}

function sweep(dataset: DriftDataset, limit: number): void {
  console.log(`Sweeping the drift weight on ${dataset.name}`);
  console.log("weight  overall MRR  contested MRR  contested hit@1  unchanged MRR  other MRR");
  for (const weight of [0, 0.01, 0.015, 0.0165, 0.017, 0.02, 0.03, 0.04, 0.05, 0.1, 0.5]) {
    const ingest = ingestDrift(dataset);
    try {
      const r = scoreDriftRetrieval(ingest, dataset, limit, weight);
      const c = r.byCategory.contested;
      const u = r.byCategory.unchanged;
      const others = Object.entries(r.byCategory).filter(
        ([name]) => name !== "contested" && name !== "unchanged",
      );
      const otherMrr = others.reduce((sum, [, m]) => sum + m.mrr * m.queries, 0) /
        others.reduce((sum, [, m]) => sum + m.queries, 0);
      console.log(
        `${String(weight).padEnd(6)}  ${r.search.mrr.toFixed(3).padEnd(11)}  ${c.mrr.toFixed(3).padEnd(13)}  ${c.hitRate[1].toFixed(2).padEnd(15)}  ${u.mrr.toFixed(3).padEnd(13)}  ${otherMrr.toFixed(3)}`,
      );
    } finally {
      ingest.cleanup();
    }
  }
}

function main(): void {
  const check = process.argv.includes("--check");

  if (!gitAvailable()) {
    console.log("git not available; skipping the git-drift benchmark.");
    return;
  }

  const dataset = JSON.parse(
    readFileSync(join(HERE, "datasets", "git-drift.json"), "utf8"),
  ) as DriftDataset;
  const limit = 10;

  if (process.argv.includes("--sweep")) {
    sweep(dataset, limit);
    return;
  }

  console.log(`Dataset: ${dataset.name}`);
  console.log(
    `  ${dataset.memories.length} memories, ${dataset.queries.length} queries, ${Object.keys(dataset.files).length} files, repo "${dataset.repo}"`,
  );

  const ingest = ingestDrift(dataset);
  let snapshot: Snapshot;
  try {
    const detection = scoreDriftDetection(ingest, dataset);
    const retrieval = scoreDriftRetrieval(ingest, dataset, limit);

    console.log("\nDrift detection (findStaleFileRefs vs the declared state)");
    for (const state of DRIFT_STATES) {
      const row = detection.byState[state];
      if (row.total === 0) continue;
      console.log(`  ${state.padEnd(20)} ${row.correct}/${row.total} correct`);
    }
    console.log(`  overall accuracy: ${pct(detection.accuracy)}`);
    if (detection.misclassified.length > 0) {
      console.log("  misclassified:");
      for (const miss of detection.misclassified) {
        console.log(
          `    ${miss.key} (${miss.expected}) -> detected drift: ${miss.detectedDrift}`,
        );
      }
    }

    console.log("\nRetrieval by drift category (search surface, default drift weight)");
    const cats = Object.keys(retrieval.byCategory).sort();
    for (const cat of cats) {
      const m = retrieval.byCategory[cat];
      console.log(`  ${cat.padEnd(20)} hit@5 ${pct(m.hitRate[5])}  MRR ${m.mrr.toFixed(3)}  (${m.queries} q)`);
    }
    console.log(
      `  overall: hit@5 ${pct(retrieval.search.hitRate[5])}  MRR ${retrieval.search.mrr.toFixed(3)}`,
    );

    snapshot = {
      dataset: dataset.name,
      generatedBy: "npm run bench:drift",
      limit,
      detection: { accuracy: detection.accuracy, byState: detection.byState },
      retrieval: { search: retrieval.search, byCategory: retrieval.byCategory },
    };
  } finally {
    ingest.cleanup();
  }

  const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;

  if (check) {
    if (!existsSync(SNAPSHOT_PATH)) {
      console.error(`\nNo snapshot at ${SNAPSHOT_PATH}; run \`npm run bench:drift\` first.`);
      process.exit(1);
    }
    if (!snapshotsMatch(readFileSync(SNAPSHOT_PATH, "utf8"), serialized)) {
      console.error(
        "\nDrift results differ from the committed snapshot. Re-run `npm run bench:drift` and commit the diff if intended.",
      );
      process.exit(1);
    }
    console.log("\nDrift results match the committed snapshot.");
    return;
  }

  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(SNAPSHOT_PATH, serialized, "utf8");
  console.log(`\nSnapshot written to ${SNAPSHOT_PATH}`);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`bench:drift failed: ${message}`);
  process.exit(1);
}
