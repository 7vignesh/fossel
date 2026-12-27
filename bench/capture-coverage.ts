import { runCaptureCoverageEvaluation } from "./lib/capture-coverage.js";

runCaptureCoverageEvaluation()
  .then((report) => {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (!report.allPassed) process.exitCode = 1;
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
