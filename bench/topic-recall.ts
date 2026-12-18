/**
 * Codex topic-aware recall evaluation (#235).
 *
 *   npm run bench:topic            # run and refresh bench/results/topic-recall.json
 *   npm run bench:topic -- --check # fail if results drift from the committed snapshot
 *
 * Deterministic and offline: synthetic notes, scripted prompt sequences, the real
 * Codex hook path, no model calls. Missed recall and unwanted injections are
 * reported separately. See bench/lib/topic-recall.ts.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshotsMatch } from "./lib/snapshot.js";
import { evaluateTopicRecall, type TopicDataset } from "./lib/topic-recall.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_PATH = join(HERE, "results", "topic-recall.json");

const list = (keys: string[]): string => (keys.length ? keys.join(", ") : "-");

function main(): void {
  const dataset = JSON.parse(readFileSync(join(HERE, "datasets", "topic-recall.json"), "utf8")) as TopicDataset;
  const result = evaluateTopicRecall(dataset);
  const { later, firstPrompt } = result.summary;

  console.log(`Dataset: ${dataset.name}`);
  console.log(
    `  ${Object.keys(dataset.notes).length} notes + ${dataset.fillers.length} startup fillers, ${dataset.scenarios.length} sessions, ${result.steps.length} prompts`,
  );
  console.log(
    `  later gate: >= ${result.config.minSharedTerms} shared terms and >= 1/${result.config.promptCoverage} of prompt terms; budget: ${result.config.maxMemories} memories / ${result.config.textLimit} chars`,
  );
  console.log(`  startup delivered: ${list(result.startupDelivered)}`);
  console.log("\nscenario / step  phase  outcome          expected -> delivered");
  for (const s of result.steps) {
    console.log(
      `  ${`${s.scenario} #${s.step}`.padEnd(32)} ${s.phase.padEnd(6)} ${s.outcome.padEnd(16)} ${list(s.expected)} -> ${list(s.delivered)}`,
    );
  }

  const laterSteps = result.steps.filter((s) => s.phase === "later");
  const firstSteps = result.steps.filter((s) => s.phase === "first");
  const why = (note?: string) => (note ? ` -- ${note}` : "");

  console.log(
    `\nLater-prompt topic recall: ${later.ok}/${later.steps} steps ok; recalled ${later.recalledNotes}/${later.expectedNotes} expected notes; silent ${later.silentCorrect}/${later.silentSteps} when expected`,
  );
  console.log(`  Missed recall (${later.missedNotes} notes):`);
  for (const s of laterSteps.filter((x) => x.missed.length)) {
    console.log(`    ${s.scenario} #${s.step} "${s.prompt}" missed ${list(s.missed)}${why(s.note)}`);
  }
  console.log(`  Unwanted injections (${later.unwantedNotes} notes):`);
  for (const s of laterSteps.filter((x) => x.unwanted.length)) {
    console.log(`    ${s.scenario} #${s.step} "${s.prompt}" injected ${list(s.unwanted)}${why(s.note)}`);
  }
  console.log(`  Suppressed as already shown earlier in the session (${later.alreadyShownNotes} notes):`);
  for (const s of laterSteps.filter((x) => x.alreadyShown.length)) {
    console.log(`    ${s.scenario} #${s.step} "${s.prompt}" ${list(s.alreadyShown)}`);
  }

  console.log(
    `\nFirst-prompt recall (gated in topicRecall projects since #237): ${firstPrompt.ok}/${firstPrompt.steps} steps without extras; ${firstPrompt.missedNotes} missed, ${firstPrompt.unwantedNotes} unwanted notes`,
  );
  for (const s of firstSteps.filter((x) => x.unwanted.length || x.missed.length)) {
    console.log(
      `    ${s.scenario} #1 "${s.prompt}"${s.missed.length ? ` missed ${list(s.missed)}` : ""}${s.unwanted.length ? ` extra ${list(s.unwanted)}` : ""}`,
    );
  }

  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (process.argv.includes("--check")) {
    if (!existsSync(SNAPSHOT_PATH) || !snapshotsMatch(readFileSync(SNAPSHOT_PATH, "utf8"), serialized)) {
      console.error("\nTopic-recall results differ from the committed snapshot. Re-run `npm run bench:topic` and commit the diff if intended.");
      process.exit(1);
    }
    console.log("\nTopic-recall results match the committed snapshot.");
    return;
  }
  mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
  writeFileSync(SNAPSHOT_PATH, serialized, "utf8");
  console.log(`\nWrote ${SNAPSHOT_PATH}`);
}

main();
