// Runs the test suite as `tsx --test <files>` with the file list built here.
//
// `tsx --test tests/*.test.ts` in package.json relied on the shell to expand the
// glob. cmd.exe (npm's script shell on Windows) does not, and Node 20's test
// runner does not expand globs itself (Node 22's does), so Windows + Node 20
// looked for a file literally named `*.test.ts`. Listing the files here works
// the same on every platform and Node version.
//
// Two phases (#333). By default the runner starts one process per file, up to
// availableParallelism() - 1 at once. The evaluation files below replay whole
// datasets: the agentic and capture evaluations start `tsx src/cli.ts` child
// processes (about 1 s each, against about 0.1 s for bare node), and the topic
// and outcome evaluations replay their datasets through in-process hooks. Run among
// every other file, they compete for the same cores; in one local full run they
// reached 90% and 117% of their time limits. They run after the other files,
// two at a time: on the same machine every evaluation then stayed under 60% of
// its limit, and the phase took 230 s against 375 s one at a time. Every file
// still runs, and any failure in either phase still fails `npm test`.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const EVALUATION_FILES = [
  "agentic-eval.test.ts",
  "capture-coverage.test.ts",
  "claude-parity.test.ts",
  "memory-outcomes-eval.test.ts",
  "topic-recall-eval.test.ts",
];

for (const name of EVALUATION_FILES) {
  if (!existsSync(join("tests", name))) {
    console.error(`scripts/test.mjs: evaluation file tests/${name} no longer exists; update EVALUATION_FILES.`);
    process.exit(1);
  }
}

const all = readdirSync("tests").filter((name) => name.endsWith(".test.ts")).sort();
const evaluations = new Set(EVALUATION_FILES);
const phases = [
  { files: all.filter((name) => !evaluations.has(name)), args: [] },
  { files: all.filter((name) => evaluations.has(name)), args: ["--test-concurrency=2"] },
];

const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
let status = 0;
for (const phase of phases) {
  const result = spawnSync(process.execPath, [tsxCli, "--test", ...phase.args, ...phase.files.map((name) => join("tests", name))], {
    stdio: "inherit",
  });
  // Run the second phase even after a failure, so one run reports every failure.
  if (result.status !== 0) status = result.status ?? 1;
}

process.exit(status);
