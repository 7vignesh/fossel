import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { claimStopReminder } from "../src/lib/hook.js";
import {
  advanceTaskOnPrompt,
  createHookState,
  loadHookState,
  markCapturedTask,
  readCapturedTaskSeq,
  readLastReminderTaskSeq,
  readReminderCount,
  readTaskSeq,
  readTaskStartedAt,
  recordSubstantiveTask,
  saveHookState,
  taskOriginOf,
  updateHookState,
  type HookSessionState,
} from "../src/lib/hook-state.js";

const dirs: string[] = [];
function makeStateDir(): { dir: string; stateDir: string; repo: string } {
  const dir = mkdtempSync(join(tmpdir(), "fossel-hook-state-"));
  dirs.push(dir);
  return { dir, stateDir: join(dir, "state"), repo: join(dir, "repo") };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const KEY_C = "c".repeat(64);
const KEY_H = "d".repeat(64);

function saveFresh(sessionId: string, repo: string, stateDir: string, now = 100): HookSessionState {
  const state = createHookState(sessionId, repo, now);
  assert.equal(saveHookState(state, stateDir), true);
  return loadHookState(sessionId, repo, stateDir)!;
}

test("a stale snapshot cannot erase newer task progress, reminder claims or captured tasks", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "stale-progress";
  saveFresh(session, repo, stateDir);
  const stale = loadHookState(session, repo, stateDir)!;

  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 110), 1);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 120), 2);
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => ({
      state: {
        ...current,
        stopNudgeFired: true,
        reminderCount: 2,
        lastReminderTaskSeq: 2,
        capturedTaskSeq: 2,
      },
      result: true,
    })),
  );

  // The old snapshot has no task/reminder fields and stopNudgeFired false.
  assert.equal(stale.stopNudgeFired, false);
  assert.ok(saveHookState(stale, stateDir));
  const after = loadHookState(session, repo, stateDir)!;
  assert.equal(readTaskSeq(after), 2);
  assert.equal(readTaskStartedAt(after), 120);
  assert.equal(after.stopNudgeFired, true);
  assert.equal(readReminderCount(after), 2);
  assert.equal(readLastReminderTaskSeq(after), 2);
  assert.equal(readCapturedTaskSeq(after), 2);
});

test("stale prompt writer preserves a concurrent reminder claim while advancing to the next task", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "prompt-vs-reminder";
  saveFresh(session, repo, stateDir);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 110), 1);

  // Prompt writer loads task 1 and locally advances to task 2 before saving.
  const promptSnapshot = loadHookState(session, repo, stateDir)!;
  assert.equal(recordSubstantiveTask(promptSnapshot, 120), 2);

  // Concurrent Stop claims the task-1 reminder on disk.
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => ({
      state: {
        ...current,
        stopNudgeFired: true,
        reminderCount: 1,
        lastReminderTaskSeq: 1,
      },
      result: true,
    })),
  );

  assert.ok(saveHookState(promptSnapshot, stateDir));
  const after = loadHookState(session, repo, stateDir)!;
  assert.equal(readTaskSeq(after), 2, "task advancement survives");
  assert.equal(readTaskStartedAt(after), 120);
  assert.equal(after.stopNudgeFired, true, "reminder claim survives");
  assert.equal(readReminderCount(after), 1);
  assert.equal(readLastReminderTaskSeq(after), 1, "task 1 remains claimed; task 2 is eligible");
});

test("stale beforeSubmitPrompt snapshot cannot undo a concurrent postToolUse claim", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "prompt-vs-tool";
  saveFresh(session, repo, stateDir, 100);
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => ({
      state: {
        ...current,
        pendingPrompt: "first prompt",
        pendingPromptAt: 110,
        shownMemoryIds: [1],
      },
      result: true,
    })),
  );
  const stalePrompt = loadHookState(session, repo, stateDir)!;

  // Concurrent postToolUse claims the first prompt and records its delivery.
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => {
      const next: HookSessionState = {
        ...current,
        promptRecallDone: true,
        shownMemoryIds: [...current.shownMemoryIds, 2],
      };
      delete next.pendingPrompt;
      delete next.pendingPromptAt;
      return { state: next, result: true };
    }),
  );

  stalePrompt.pendingPrompt = "second prompt";
  stalePrompt.pendingPromptAt = 120;
  assert.ok(saveHookState(stalePrompt, stateDir));
  const after = loadHookState(session, repo, stateDir)!;
  assert.equal(after.promptRecallDone, true, "first-prompt delivery survives");
  assert.deepEqual(after.shownMemoryIds, [1, 2], "delivered memory ids stay merged");
  assert.equal(after.pendingPrompt, "second prompt");
  assert.equal(after.pendingPromptAt, 120);
});

test("a settled cursor follow-up marker cannot be resurrected by a stale snapshot", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "followup-marker";
  saveFresh(session, repo, stateDir, 100);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 110), 1);
  const origin = taskOriginOf(loadHookState(session, repo, stateDir)!);
  assert.equal(claimStopReminder(session, repo, stateDir, origin, true, true, 0), true);
  const pending = loadHookState(session, repo, stateDir)!;
  assert.equal(pending.cursorFollowupPending, true);
  assert.equal(pending.cursorFollowupLoopCount, 0);

  assert.ok(
    updateHookState(session, repo, stateDir, (current) => {
      const next: HookSessionState = { ...current };
      delete next.cursorFollowupPending;
      return { state: next, result: true };
    }),
  );
  assert.ok(saveHookState(pending, stateDir));
  const after = loadHookState(session, repo, stateDir)!;
  assert.equal("cursorFollowupPending" in after, false);
});

test("concurrent prompt advances are locked and stale saves cannot lose either advance", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "concurrent-prompts";
  saveFresh(session, repo, stateDir);
  const writerA = loadHookState(session, repo, stateDir)!;
  const writerB = loadHookState(session, repo, stateDir)!;

  // Two concurrent substantive prompts each take the state lock in turn.
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 110), 1);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 120), 2);

  // Their subsequent state saves carry old task snapshots and must not roll back.
  assert.ok(saveHookState(writerA, stateDir));
  assert.ok(saveHookState(writerB, stateDir));
  const after = loadHookState(session, repo, stateDir)!;
  assert.equal(readTaskSeq(after), 2);
  assert.equal(readTaskStartedAt(after), 120);
});

test("intentional reset clears task/reminder progress, keeps replay keys, and resists stale old-generation writes", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "reset-session";
  const initial = saveFresh(session, repo, stateDir, 100);
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => ({
      state: {
        ...current,
        promptRecallDone: true,
        shownMemoryIds: [1, 2],
        taskSeq: 5,
        taskStartedAt: 150,
        reminderCount: 3,
        lastReminderTaskSeq: 5,
        capturedTaskSeq: 5,
        stopNudgeFired: true,
        proposalCaptureKeys: [KEY_B],
        handoffCaptureKeys: [KEY_H],
      },
      result: true,
    })),
  );
  const oldSnapshot = loadHookState(session, repo, stateDir)!;
  assert.equal(oldSnapshot.generation, initial.generation);

  // Same timestamp but a fresh createHookState is still an intentional reset.
  const reset = createHookState(session, repo, 100);
  assert.notEqual(reset.generation, initial.generation);
  assert.ok(saveHookState(reset, stateDir));
  const afterReset = loadHookState(session, repo, stateDir)!;
  assert.equal(afterReset.generation, reset.generation);
  assert.equal(afterReset.promptRecallDone, false);
  assert.deepEqual(afterReset.shownMemoryIds, []);
  assert.equal(afterReset.stopNudgeFired, false);
  assert.equal(readTaskSeq(afterReset), 0);
  assert.equal(afterReset.reminderCount, undefined);
  assert.equal(afterReset.lastReminderTaskSeq, undefined);
  assert.equal(afterReset.capturedTaskSeq, undefined);
  assert.deepEqual(afterReset.proposalCaptureKeys, [KEY_B], "replay keys survive reset");
  assert.deepEqual(afterReset.handoffCaptureKeys, [KEY_H], "handoff keys survive reset");

  // A delayed writer from the old generation cannot restore old progress.
  assert.ok(saveHookState(oldSnapshot, stateDir));
  const afterStale = loadHookState(session, repo, stateDir)!;
  assert.equal(afterStale.generation, reset.generation);
  assert.equal(afterStale.promptRecallDone, false);
  assert.equal(afterStale.stopNudgeFired, false);
  assert.equal(readTaskSeq(afterStale), 0);
  assert.equal(afterStale.reminderCount, undefined);
  assert.equal(afterStale.lastReminderTaskSeq, undefined);
  assert.equal(afterStale.capturedTaskSeq, undefined);
  assert.deepEqual(afterStale.proposalCaptureKeys, [KEY_B]);
});

test("delayed capture bookkeeping cannot mark a newer task or reset session as captured", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "delayed-capture";
  saveFresh(session, repo, stateDir, 100);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 110), 1);
  const taskOne = loadHookState(session, repo, stateDir)!;
  const oldOrigin = taskOriginOf(taskOne);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 120), 2);

  assert.equal(markCapturedTask(session, repo, stateDir, oldOrigin), false);
  const afterDelayed = loadHookState(session, repo, stateDir)!;
  assert.equal(readTaskSeq(afterDelayed), 2);
  assert.equal(readCapturedTaskSeq(afterDelayed), undefined, "task 2 must not be marked captured by task 1's delayed completion");

  const taskTwo = taskOriginOf(afterDelayed);
  assert.equal(markCapturedTask(session, repo, stateDir, taskTwo), true);
  assert.equal(readCapturedTaskSeq(loadHookState(session, repo, stateDir)!), 2);
  assert.equal(markCapturedTask(session, repo, stateDir, taskTwo), true, "idempotent for same task");

  // Reset to a new generation with the same task sequence/startedAt shape.
  const reset = createHookState(session, repo, 100);
  assert.ok(saveHookState(reset, stateDir));
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 110), 1);
  assert.equal(markCapturedTask(session, repo, stateDir, oldOrigin), false);
  const afterResetDelayed = loadHookState(session, repo, stateDir)!;
  assert.equal(readCapturedTaskSeq(afterResetDelayed), undefined);
});

test("stale writers cannot resurrect a rolled-back proposal claim or drop a concurrent claim", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "proposal-rollback";
  saveFresh(session, repo, stateDir);

  // Writer A claims KEY_A; a stale snapshot is taken after that claim.
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => ({
      state: { ...current, proposalCaptureKeys: [KEY_A] },
      result: true,
    })),
  );
  const staleWithA = loadHookState(session, repo, stateDir)!;

  // Concurrent writer B claims KEY_B, then A's failed capture rolls back KEY_A.
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => ({
      state: { ...current, proposalCaptureKeys: [...(current.proposalCaptureKeys ?? []), KEY_B] },
      result: true,
    })),
  );
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => ({
      state: {
        ...current,
        proposalCaptureKeys: (current.proposalCaptureKeys ?? []).filter((key) => key !== KEY_A),
      },
      result: true,
    })),
  );
  const afterRollback = loadHookState(session, repo, stateDir)!;
  assert.deepEqual(afterRollback.proposalCaptureKeys, [KEY_B]);

  // A's stale snapshot still contains KEY_A; saving it must not resurrect it or drop B.
  assert.ok(saveHookState(staleWithA, stateDir));
  const afterStale = loadHookState(session, repo, stateDir)!;
  assert.deepEqual(afterStale.proposalCaptureKeys, [KEY_B]);

  // A later stale snapshot also cannot drop another concurrent claim.
  const staleBeforeC = loadHookState(session, repo, stateDir)!;
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => ({
      state: { ...current, proposalCaptureKeys: [...(current.proposalCaptureKeys ?? []), KEY_C] },
      result: true,
    })),
  );
  assert.ok(saveHookState(staleBeforeC, stateDir));
  assert.deepEqual(loadHookState(session, repo, stateDir)!.proposalCaptureKeys, [KEY_B, KEY_C]);
});

test("task and reminder counters remain bounded across saturated writes", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "bounded";
  saveFresh(session, repo, stateDir);
  assert.ok(
    updateHookState(session, repo, stateDir, (current) => ({
      state: { ...current, taskSeq: 9999, taskStartedAt: 100, reminderCount: 9, capturedTaskSeq: 9999 },
      result: true,
    })),
  );
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 200), 10000);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 201), 10000);
  const afterAdvance = loadHookState(session, repo, stateDir)!;
  assert.equal(readTaskSeq(afterAdvance), 10000);
  const stale = { ...afterAdvance, taskSeq: 1, taskStartedAt: 100, reminderCount: 0, capturedTaskSeq: 1 };
  assert.ok(saveHookState(stale, stateDir));
  const bounded = loadHookState(session, repo, stateDir)!;
  assert.equal(readTaskSeq(bounded), 10000);
  assert.equal(readReminderCount(bounded), 3);
  assert.equal(bounded.reminderCount, 3);
  assert.equal(readCapturedTaskSeq(bounded), 9999);
});

test("a delayed reminder claim cannot enter a same-timestamp reset session", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "delayed-reminder-reset";
  saveFresh(session, repo, stateDir, 100);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 110), 1);
  const oldOrigin = taskOriginOf(loadHookState(session, repo, stateDir)!);

  // Reset at the same timestamp and reproduce the same task sequence.
  const reset = createHookState(session, repo, 100);
  assert.ok(saveHookState(reset, stateDir));
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 110), 1);

  assert.equal(claimStopReminder(session, repo, stateDir, oldOrigin, true), false);
  const afterOld = loadHookState(session, repo, stateDir)!;
  assert.equal(afterOld.reminderCount, undefined, "old-generation claim must not increment reset count");
  assert.equal(afterOld.lastReminderTaskSeq, undefined);
  assert.equal(afterOld.stopNudgeFired, false);

  const newOrigin = taskOriginOf(afterOld);
  assert.equal(claimStopReminder(session, repo, stateDir, newOrigin, true), true);
  const afterNew = loadHookState(session, repo, stateDir)!;
  assert.equal(afterNew.reminderCount, 1);
  assert.equal(afterNew.lastReminderTaskSeq, 1);
  assert.equal(afterNew.stopNudgeFired, true);

  // Default-off one-shot claims are also bound to full identity.
  const defaultSession = "delayed-reminder-reset-default";
  saveFresh(defaultSession, repo, stateDir, 100);
  const oldDefaultOrigin = taskOriginOf(loadHookState(defaultSession, repo, stateDir)!);
  const defaultReset = createHookState(defaultSession, repo, 100);
  assert.ok(saveHookState(defaultReset, stateDir));
  assert.equal(claimStopReminder(defaultSession, repo, stateDir, oldDefaultOrigin, false), false);
  assert.equal(loadHookState(defaultSession, repo, stateDir)!.stopNudgeFired, false);
  const defaultOrigin = taskOriginOf(loadHookState(defaultSession, repo, stateDir)!);
  assert.equal(claimStopReminder(defaultSession, repo, stateDir, defaultOrigin, false), true);
  assert.equal(claimStopReminder(defaultSession, repo, stateDir, defaultOrigin, false), false, "default session stays one-shot");
});

test("reminder claims bind to full task identity and preserve per-task and session caps", () => {
  const { stateDir, repo } = makeStateDir();
  const session = "delayed-reminder-task";
  saveFresh(session, repo, stateDir, 100);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 110), 1);
  const taskOne = taskOriginOf(loadHookState(session, repo, stateDir)!);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 120), 2);

  // The delayed Stop for task 1 cannot claim task 2's reminder.
  assert.equal(claimStopReminder(session, repo, stateDir, taskOne, true), false);
  const unchanged = loadHookState(session, repo, stateDir)!;
  assert.equal(unchanged.reminderCount, undefined);
  assert.equal(unchanged.lastReminderTaskSeq, undefined);

  const taskTwo = taskOriginOf(unchanged);
  assert.equal(claimStopReminder(session, repo, stateDir, { ...taskTwo, startedAt: 999 }, true), false, "start time is part of identity");
  assert.equal(claimStopReminder(session, repo, stateDir, taskTwo, true), true);
  assert.equal(claimStopReminder(session, repo, stateDir, taskTwo, true), false, "at most one reminder per task");

  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 130), 3);
  assert.equal(claimStopReminder(session, repo, stateDir, taskOriginOf(loadHookState(session, repo, stateDir)!), true), true);
  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 140), 4);
  assert.equal(claimStopReminder(session, repo, stateDir, taskOriginOf(loadHookState(session, repo, stateDir)!), true), true);
  const capped = loadHookState(session, repo, stateDir)!;
  assert.equal(readReminderCount(capped), 3);
  assert.equal(readLastReminderTaskSeq(capped), 4);

  assert.equal(advanceTaskOnPrompt(session, repo, stateDir, 150), 5);
  assert.equal(claimStopReminder(session, repo, stateDir, taskOriginOf(loadHookState(session, repo, stateDir)!), true), false);
  const afterCap = loadHookState(session, repo, stateDir)!;
  assert.equal(readReminderCount(afterCap), 3);
  assert.equal(readLastReminderTaskSeq(afterCap), 4);
});
