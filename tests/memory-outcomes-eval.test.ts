import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { evaluateMemoryOutcomes, type OutcomeDataset } from "../bench/lib/memory-outcomes.js";
import { snapshotsMatch } from "../bench/lib/snapshot.js";

const BENCH = join(import.meta.dirname, "..", "bench");
const REQUIRED_CATEGORIES = [
  "repo-convention",
  "previously-encountered-bug",
  "stale-corrected-memory",
  "unfinished-task-handoff",
  "topic-switch",
  "negative-control",
];

test("memory-outcomes evaluation matches the committed baseline snapshot", { timeout: 180_000 }, async () => {
  const dataset = JSON.parse(
    readFileSync(join(BENCH, "datasets", "memory-outcomes.json"), "utf8"),
  ) as OutcomeDataset;
  assert.equal(dataset.version, 1, "dataset must stay versioned");
  const categories = new Set(dataset.tasks.map((task) => task.category));
  for (const category of REQUIRED_CATEGORIES) {
    assert.ok(categories.has(category), `dataset is missing category ${category}`);
  }

  const result = await evaluateMemoryOutcomes(dataset);
  assert.equal(result.evidence.kind, "synthetic-offline-scripted-solver");
  assert.equal(result.evidence.liveModelEvaluated, false);
  assert.equal(result.evidence.tokenSavingsEstimated, false);
  assert.equal(result.conditions.agenticFossel.summary.forbiddenDeliveries, 0);
  assert.equal(result.conditions.agenticFossel.summary.negativeControls.unexpectedInjections, 0);
  assert.equal(
    result.conditions.agenticFossel.summary.context.handoffDelivered,
    result.conditions.agenticFossel.summary.context.handoffTasks,
  );
  assert.equal(result.conditions.agenticFossel.summary.taskSuccess, dataset.tasks.length);
  assert.ok(result.conditions.noFossel.summary.taskSuccess < dataset.tasks.length);

  const committed = readFileSync(join(BENCH, "results", "memory-outcomes.json"), "utf8");
  assert.ok(
    snapshotsMatch(committed, `${JSON.stringify(result, null, 2)}\n`),
    "bench/results/memory-outcomes.json is stale; run `npm run eval:outcomes` and commit the diff if intended",
  );
});
