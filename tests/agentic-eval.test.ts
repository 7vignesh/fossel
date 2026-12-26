import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgenticEvaluation } from "../bench/lib/agentic-eval.js";

test("offline agentic end-to-end evaluation passes all workflow metrics", { timeout: 240_000 }, async () => {
  const report = await runAgenticEvaluation();
  assert.equal(report.allPassed, true);
  assert.equal(report.metrics.unwantedMemoryInjections, 0);
  assert.equal(report.metrics.wantedMemoryInjections >= 2, true);
  assert.equal(report.metrics.duplicateDeliveryPrevented, 2);
  assert.equal(report.metrics.pendingProposalRecallLeaks, 0);
  assert.equal(report.metrics.correctionIntegrityFailures, 0);
  assert.equal(report.metrics.repositoryIsolationViolations, 0);
  assert.equal(report.metrics.configurationFailures, 0);
  assert.equal(report.metrics.failureBehaviorFailures, 0);
  assert.equal(report.metrics.writePolicyFailures, 0);
  assert.equal(report.metrics.writePolicyChecks >= 12, true);
  assert.equal(report.metrics.handoffCaptured, true);
  assert.equal(report.metrics.handoffRecoveredByOtherClient, true);
  assert.equal(report.metrics.handoffClearedExplicitly, true);
});
