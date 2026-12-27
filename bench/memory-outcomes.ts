/**
 * Reproducible memory-outcome evaluation (#292).
 *
 *   npm run eval:outcomes            # run and refresh bench/results/memory-outcomes.json
 *   npm run eval:outcomes -- --check # fail if results drift from the committed snapshot
 *
 * Deterministic and offline: versioned synthetic tasks, isolated workspaces and
 * databases, real Codex hook path for the agentic condition, and a scripted
 * solver. No model calls, network access or token-savings estimates. See
 * bench/lib/memory-outcomes.ts and the benchmark docs for the protocol.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateMemoryOutcomes,
  OUTCOME_CONDITIONS,
  type OutcomeConditionSummary,
  type OutcomeDataset,
} from "./lib/memory-outcomes.js";
import { snapshotsMatch } from "./lib/snapshot.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATASET_PATH = join(HERE, "datasets", "memory-outcomes.json");
const SNAPSHOT_PATH = join(HERE, "results", "memory-outcomes.json");

const ratio = (value: number | null): string =>
  value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;

function printCondition(name: string, summary: OutcomeConditionSummary): void {
  const retrieval = summary.retrieval;
  const context = summary.context;
  console.log(
    `  ${name.padEnd(14)} success ${summary.taskSuccess}/${summary.tasks} (${ratio(summary.taskSuccessRate)}); ` +
      `convention violations ${summary.conventionViolations}; repeated mistakes ${summary.repeatedMistakes}`,
  );
  console.log(
    `    retrieval TP ${retrieval.truePositives} FP ${retrieval.falsePositives} FN ${retrieval.falseNegatives} ` +
      `precision ${ratio(retrieval.precision)} recall ${ratio(retrieval.recall)}; ` +
      `context ${context.injectedChars} chars / ${context.deliveredTrackedMemories} tracked memories; ` +
      `handoff ${context.handoffDelivered}/${context.handoffTasks}; ` +
      `negative-control unexpected ${summary.negativeControls.unexpectedInjections}; ` +
      `forbidden deliveries ${summary.forbiddenDeliveries}`,
  );
}

async function main(): Promise<void> {
  const dataset = JSON.parse(readFileSync(DATASET_PATH, "utf8")) as OutcomeDataset;
  const result = await evaluateMemoryOutcomes(dataset);
  const categories = [...new Set(dataset.tasks.map((task) => task.category))];

  console.log(`Dataset: ${dataset.name} v${dataset.version}`);
  console.log(
    `  ${dataset.tasks.length} held-out synthetic tasks across ${categories.length} categories: ${categories.join(", ")}`,
  );
  console.log(
    `  evidence: ${result.evidence.kind}; live model evaluated: ${result.evidence.liveModelEvaluated}; token savings estimated: ${result.evidence.tokenSavingsEstimated}`,
  );
  for (const condition of OUTCOME_CONDITIONS) {
    printCondition(condition, result.conditions[condition].summary);
  }

  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (process.argv.includes("--check")) {
    if (
      !existsSync(SNAPSHOT_PATH) ||
      !snapshotsMatch(readFileSync(SNAPSHOT_PATH, "utf8"), serialized)
    ) {
      console.error(
        "\nMemory-outcome results differ from the committed snapshot. Re-run `npm run eval:outcomes` and commit the diff if intended.",
      );
      process.exit(1);
    }
    console.log("\nMemory-outcome results match the committed snapshot.");
    return;
  }
  mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
  writeFileSync(SNAPSHOT_PATH, serialized, "utf8");
  console.log(`\nWrote ${SNAPSHOT_PATH}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
