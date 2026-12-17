import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { snapshotsMatch } from "../bench/lib/snapshot.js";
import { evaluateTopicRecall, type TopicDataset } from "../bench/lib/topic-recall.js";

const BENCH = join(import.meta.dirname, "..", "bench");

test("topic-recall evaluation matches the committed baseline snapshot", { timeout: 120_000 }, () => {
  const dataset = JSON.parse(readFileSync(join(BENCH, "datasets", "topic-recall.json"), "utf8")) as TopicDataset;
  const result = evaluateTopicRecall(dataset);
  assert.deepEqual(
    result.startupDelivered.slice().sort(),
    dataset.fillers.map((_, i) => `filler-${i + 1}`).sort(),
    "startup context is exactly the fillers, so it never pre-consumes evaluated notes",
  );
  const committed = readFileSync(join(BENCH, "results", "topic-recall.json"), "utf8");
  assert.ok(
    snapshotsMatch(committed, `${JSON.stringify(result, null, 2)}\n`),
    "bench/results/topic-recall.json is stale; run `npm run bench:topic` and commit the diff if intended",
  );
});
