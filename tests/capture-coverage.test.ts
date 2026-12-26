import assert from "node:assert/strict";
import { test } from "node:test";
import { runCaptureCoverageEvaluation } from "../bench/lib/capture-coverage.js";

test("offline capture coverage fixtures cover read-only, multi-task, silence and concurrency", { timeout: 300_000 }, async () => {
  const report = await runCaptureCoverageEvaluation();
  assert.equal(
    report.allPassed,
    true,
    JSON.stringify(report.checks.filter((entry) => !entry.passed)),
  );
  assert.equal(report.metrics.readOnlyTasks, 2);
  assert.equal(report.metrics.readOnlyReminders, 2);
  assert.equal(report.metrics.readOnlyGuidanceReminders, 2);
  assert.equal(report.metrics.readOnlyProposalCaptures, 2);
  assert.equal(report.metrics.readOnlyHandoffCaptures, 2);
  assert.equal(report.metrics.readOnlyLoopContinuations, 0);
  assert.equal(report.metrics.multipleTasks, 4);
  assert.equal(report.metrics.multipleTaskReminders, 3);
  assert.equal(report.metrics.laterTaskReminders, 2);
  assert.equal(report.metrics.ordinaryCompletedTasks, 2);
  assert.equal(report.metrics.ordinaryCompletedReminders, 0);
  assert.equal(report.metrics.ordinaryCompletedCaptures, 2);
  assert.equal(report.metrics.completedMemorySavedReminders, 0);
  assert.equal(report.metrics.trivialTasks, 4);
  assert.equal(report.metrics.trivialReminders, 0);
  assert.equal(report.metrics.existingHandoffDuplicates, 0);
  assert.equal(report.metrics.activeStopContinuations, 0);
  assert.equal(report.metrics.activeStopCaptures, 1);
  assert.equal(report.metrics.concurrentSessions, 2);
  assert.equal(report.metrics.concurrentSessionReminders, 2);
  assert.equal(report.metrics.duplicateWrites, 0);
  assert.equal(report.metrics.duplicateSameSessionReminders, 0);
  assert.equal(report.metrics.proposalReplayKeysExpected, 4);
  assert.equal(report.metrics.proposalReplayKeysRecorded, 4);
  assert.equal(report.metrics.readOnlyPolicyReminders, 0);
  assert.equal(report.metrics.readOnlyPolicyCaptures, 0);
  assert.equal(report.metrics.reviewedPolicyReminders, 1);
  assert.equal(report.metrics.reviewedPolicyGuidance, 1);
  assert.equal(report.metrics.reviewedPolicyProposalCaptures, 1);
  assert.equal(report.metrics.reviewedPolicyHandoffWrites, 0);
});
