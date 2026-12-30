/**
 * Offline capture-coverage evaluation.
 *
 * Real CLI hook payloads, disposable repositories and an isolated database.
 * No model, network or transcript reads. The simulated "agent" only acts when
 * the hook reminder actually carries capture guidance, so the metrics separate
 * guidance delivery from capture coverage and noise.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { normalizeText } from "../../src/lib/dedupe.js";
import { canonicalRepoName } from "../../src/lib/repo.js";

const ROOT = join(import.meta.dirname, "..", "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const FIXTURE_DATE = "@1600000000 +0000";

type Client = "claude" | "codex";

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("FOSSEL_") ||
      /^(GIT_|CLAUDE_)/i.test(key) ||
      ["CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT"].includes(key)
    ) {
      delete env[key];
    }
  }
  return env;
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Capture Fixture", "-c", "user.email=capture@fossel.invalid", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...cleanEnv(), GIT_AUTHOR_DATE: FIXTURE_DATE, GIT_COMMITTER_DATE: FIXTURE_DATE },
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function edit(repo: string, relative: string, content: string): void {
  const full = join(repo, relative);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

export interface CaptureCoverageMetrics {
  readOnlyTasks: number;
  readOnlyReminders: number;
  readOnlyGuidanceReminders: number;
  readOnlyProposalCaptures: number;
  readOnlyHandoffCaptures: number;
  readOnlyLoopContinuations: number;
  multipleTasks: number;
  multipleTaskReminders: number;
  laterTaskReminders: number;
  ordinaryCompletedTasks: number;
  ordinaryCompletedReminders: number;
  ordinaryCompletedCaptures: number;
  completedMemorySavedReminders: number;
  trivialTasks: number;
  trivialReminders: number;
  existingHandoffReminders: number;
  existingHandoffDuplicates: number;
  activeStopContinuations: number;
  activeStopCaptures: number;
  concurrentSessions: number;
  concurrentSessionReminders: number;
  duplicateWrites: number;
  concurrentSameSessionStops: number;
  duplicateSameSessionReminders: number;
  proposalReplayKeysExpected: number;
  proposalReplayKeysRecorded: number;
  readOnlyPolicyReminders: number;
  readOnlyPolicyCaptures: number;
  reviewedPolicyReminders: number;
  reviewedPolicyGuidance: number;
  reviewedPolicyProposalCaptures: number;
  reviewedPolicyHandoffWrites: number;
}

export interface CaptureCoverageCheck {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface CaptureCoverageReport {
  evidence: string;
  metrics: CaptureCoverageMetrics;
  checks: CaptureCoverageCheck[];
  allPassed: boolean;
}

interface HookResult {
  stdout: string;
  stderr: string;
  status: number | null;
}

export async function runCaptureCoverageEvaluation(): Promise<CaptureCoverageReport> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-capture-coverage-")));
  const home = join(dir, "home");
  const stateDir = join(dir, "state");
  const dbPath = join(dir, "memory.db");
  mkdirSync(home, { recursive: true });
  const baseEnv: NodeJS.ProcessEnv = {
    ...cleanEnv(),
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, ".codex"),
    FOSSEL_DB_PATH: dbPath,
    FOSSEL_HOOK_STATE_DIR: stateDir,
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  const metrics: CaptureCoverageMetrics = {
    readOnlyTasks: 0,
    readOnlyReminders: 0,
    readOnlyGuidanceReminders: 0,
    readOnlyProposalCaptures: 0,
    readOnlyHandoffCaptures: 0,
    readOnlyLoopContinuations: 0,
    multipleTasks: 0,
    multipleTaskReminders: 0,
    laterTaskReminders: 0,
    ordinaryCompletedTasks: 0,
    ordinaryCompletedReminders: 0,
    ordinaryCompletedCaptures: 0,
    completedMemorySavedReminders: 0,
    trivialTasks: 0,
    trivialReminders: 0,
    existingHandoffReminders: 0,
    existingHandoffDuplicates: 0,
    activeStopContinuations: 0,
    activeStopCaptures: 0,
    concurrentSessions: 0,
    concurrentSessionReminders: 0,
    duplicateWrites: 0,
    concurrentSameSessionStops: 0,
    duplicateSameSessionReminders: 0,
    proposalReplayKeysExpected: 0,
    proposalReplayKeysRecorded: 0,
    readOnlyPolicyReminders: 0,
    readOnlyPolicyCaptures: 0,
    reviewedPolicyReminders: 0,
    reviewedPolicyGuidance: 0,
    reviewedPolicyProposalCaptures: 0,
    reviewedPolicyHandoffWrites: 0,
  };
  const checks: CaptureCoverageCheck[] = [];
  const check = (name: string, condition: boolean, detail?: string): void => {
    checks.push({ name, passed: condition, ...(detail ? { detail } : {}) });
  };

  const makeRepo = (name: string, config: Record<string, unknown> = {}): string => {
    const repo = join(dir, name);
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.ts"), "export const a = 1;\n", "utf8");
    if (Object.keys(config).length > 0) {
      edit(repo, ".fossel/config.json", JSON.stringify(config, null, 2));
    }
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "fixture");
    return repo;
  };

  const payloadFor = (
    client: Client,
    repo: string,
    sessionId: string,
    event: string,
    extra: Record<string, unknown>,
  ): Record<string, unknown> =>
    client === "codex"
      ? {
          session_id: sessionId,
          cwd: repo,
          hook_event_name: event,
          model: "synthetic-model",
          permission_mode: "default",
          transcript_path: null,
          ...(event === "SessionStart" ? { source: "startup" } : { turn_id: "turn-fixture" }),
          ...(event === "Stop" ? { stop_hook_active: false } : {}),
          ...extra,
        }
      : {
          session_id: sessionId,
          cwd: repo,
          hook_event_name: event,
          model: "synthetic-model",
          permission_mode: "default",
          transcript_path: join(dir, "never-read-transcript.jsonl"),
          ...(event === "SessionStart"
            ? { source: "startup" }
            : event === "Stop"
              ? { stop_hook_active: false, background_tasks: [], session_crons: [] }
              : {}),
          ...extra,
        };

  const hook = (
    client: Client,
    repo: string,
    sessionId: string,
    event: string,
    extra: Record<string, unknown> = {},
  ): HookResult => {
    const result = spawnSync(process.execPath, [tsxCli, CLI, "hook", `${client}:${event}`], {
      cwd: repo,
      input: JSON.stringify(payloadFor(client, repo, sessionId, event, extra)),
      encoding: "utf8",
      env: baseEnv,
    });
    assert.equal(result.status, 0, `${client}:${event} failed: ${result.stderr}`);
    assert.equal(result.stderr, "", `${client}:${event} stderr: ${result.stderr}`);
    return { stdout: result.stdout, stderr: result.stderr, status: result.status };
  };

  const spawnHook = (
    client: Client,
    repo: string,
    sessionId: string,
    event: string,
    extra: Record<string, unknown> = {},
  ): Promise<HookResult> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [tsxCli, CLI, "hook", `${client}:${event}`], {
        cwd: repo,
        env: baseEnv,
        stdio: ["pipe", "pipe", "ignore"],
      });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer | string) => { stdout += String(chunk); });
      child.on("close", (status) => resolve({ stdout, stderr: "", status }));
      child.stdin.end(JSON.stringify(payloadFor(client, repo, sessionId, event, extra)));
    });

  const runCli = (repo: string, args: string[], input?: string): HookResult => {
    const result = spawnSync(process.execPath, [tsxCli, CLI, ...args], {
      cwd: repo,
      input,
      encoding: "utf8",
      env: baseEnv,
    });
    return { stdout: result.stdout, stderr: result.stderr, status: result.status };
  };

  const stopBlock = (client: Client, raw: string): { reason?: string; decision?: string } | null => {
    const text = raw.trim();
    if (!text || text === "{}") return null;
    try {
      const parsed = JSON.parse(text) as { decision?: string; reason?: string };
      return parsed.decision === "block" ? parsed : null;
    } catch {
      return null;
    }
  };

  const readDb = <T>(fn: (db: Database.Database) => T): T => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };

  const proposalNotes = (): Array<{ note: string; status: string }> =>
    readDb((db) => db.prepare("SELECT note, status FROM memory_proposals ORDER BY rowid").all() as Array<{ note: string; status: string }>);
  const handoffGoals = (): Array<{ goal: string }> =>
    readDb((db) => db.prepare("SELECT goal FROM repo_handoffs ORDER BY rowid").all() as Array<{ goal: string }>);
  const stateFor = (repo: string, sessionId: string): Record<string, unknown> | null => {
    for (const name of readdirSync(stateDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const state = JSON.parse(readFileSync(join(stateDir, name), "utf8")) as Record<string, unknown>;
        if (state.sessionId === sessionId && state.cwd === repo) return state;
      } catch {
        // Ignore unrelated or transient files.
      }
    }
    return null;
  };
  const insertMemory = (repo: string, note: string, updatedAt: number): void => {
    const db = new Database(dbPath);
    try {
      const now = Math.floor(Date.now() / 1000);
      db.prepare(
        `INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized)
         VALUES (?, ?, 'convention', ?, '[]', ?, ?, 0, '{}', ?)`,
      ).run(`fixture-${Math.random().toString(36).slice(2)}`, repo, note, now, updatedAt, normalizeText(note));
    } finally {
      db.close();
    }
  };

  try {
    // 1. Durable read-only research. The simulated agent follows guidance and
    // emits strict markers only on the active turn after a reminder.
    for (const client of ["claude", "codex"] as const) {
      const repo = makeRepo(`read-only-${client}`, { captureProposals: true, captureHandoffs: true });
      const session = `read-only-${client}`;
      const tag = client.toUpperCase();
      hook(client, repo, session, "SessionStart");
      hook(client, repo, session, "UserPromptSubmit", {
        prompt: "Research the retry timeout convention in this repository without editing files.",
      });
      const stop = stopBlock(
        client,
        hook(client, repo, session, "Stop", {
          last_assistant_message: "I researched the retry timeout behavior.",
        }).stdout,
      );
      metrics.readOnlyTasks += 1;
      if (stop) {
        metrics.readOnlyReminders += 1;
        const reason = String(stop.reason ?? "");
        if (/fossel-memory/.test(reason) && /fossel-handoff/.test(reason)) {
          metrics.readOnlyGuidanceReminders += 1;
        }
        const active = hook(client, repo, session, "Stop", {
          stop_hook_active: true,
          last_assistant_message: [
            "Capturing the read-only discovery and unfinished follow-up.",
            "```fossel-memory",
            JSON.stringify({ note: `Read-only research discovered the retry timeout convention READONLY_FACT_${tag}.` }),
            "```",
            "```fossel-handoff",
            JSON.stringify({ goal: `Finish read-only retry audit ${tag}`, state: "Convention documented", next: "Verify backoff" }),
            "```",
          ].join("\n"),
        });
        if (stopBlock(client, active.stdout)) metrics.readOnlyLoopContinuations += 1;
        if (proposalNotes().filter((row) => row.note.includes(`READONLY_FACT_${tag}`)).length === 1) {
          metrics.readOnlyProposalCaptures += 1;
        }
        if (handoffGoals().filter((row) => row.goal.includes(`retry audit ${tag}`)).length === 1) {
          metrics.readOnlyHandoffCaptures += 1;
        }
        const repeat = stopBlock(
          client,
          hook(client, repo, session, "Stop", { last_assistant_message: "Nothing else to add." }).stdout,
        );
        if (repeat) metrics.readOnlyLoopContinuations += 1;
      }
    }
    check("read-only tasks receive capture reminders", metrics.readOnlyReminders === 2, `${metrics.readOnlyReminders}/2`);
    check(
      "read-only reminders include proposal and handoff guidance",
      metrics.readOnlyGuidanceReminders === 2,
      `${metrics.readOnlyGuidanceReminders}/2`,
    );
    check(
      "read-only guidance converts to strict-marker captures",
      metrics.readOnlyProposalCaptures === 2 && metrics.readOnlyHandoffCaptures === 2,
      `${metrics.readOnlyProposalCaptures}/2 proposals, ${metrics.readOnlyHandoffCaptures}/2 handoffs`,
    );
    check("read-only reminders do not loop", metrics.readOnlyLoopContinuations === 0);

    // 2. Multiple meaningful tasks in one session: bounded to at most three.
    const multiRepo = makeRepo("multi-task", { captureProposals: true, captureHandoffs: true });
    const multiSession = "multi-task";
    hook("claude", multiRepo, multiSession, "SessionStart");
    for (let i = 1; i <= 4; i += 1) {
      metrics.multipleTasks += 1;
      hook("claude", multiRepo, multiSession, "UserPromptSubmit", {
        prompt: `Complete meaningful coding task number ${i} for the repository.`,
      });
      edit(multiRepo, `work-${i}.txt`, `work ${i}\n`);
      const stop = stopBlock(
        "claude",
        hook("claude", multiRepo, multiSession, "Stop", {
          last_assistant_message: "Completed the task.",
        }).stdout,
      );
      if (stop) {
        metrics.multipleTaskReminders += 1;
        if (i > 1) metrics.laterTaskReminders += 1;
        const active = stopBlock(
          "claude",
          hook("claude", multiRepo, multiSession, "Stop", {
            stop_hook_active: true,
            last_assistant_message: "No durable fact; one-off task.",
          }).stdout,
        );
        if (active) metrics.activeStopContinuations += 1;
      }
    }
    check(
      "multiple meaningful tasks get bounded reminders",
      metrics.multipleTaskReminders === 3 && metrics.laterTaskReminders === 2,
      `${metrics.multipleTaskReminders} reminders, ${metrics.laterTaskReminders} later-task`,
    );
    check("active Stops never continue", metrics.activeStopContinuations === 0);

    // 3. Ordinary completed task that already captured its durable fact.
    for (const client of ["claude", "codex"] as const) {
      const repo = makeRepo(`completed-${client}`, { captureProposals: true });
      const session = `completed-${client}`;
      const tag = client.toUpperCase();
      hook(client, repo, session, "SessionStart");
      hook(client, repo, session, "UserPromptSubmit", {
        prompt: "Implement the retry policy and record the durable convention.",
      });
      edit(repo, "retry.ts", "export const retry = 1;\n");
      const stop = stopBlock(
        client,
        hook(client, repo, session, "Stop", {
          last_assistant_message: [
            "Completed the task and queued the durable fact.",
            "```fossel-memory",
            JSON.stringify({ note: `Completed task fact ${tag} COMPLETED_FACT_${tag}.` }),
            "```",
          ].join("\n"),
        }).stdout,
      );
      metrics.ordinaryCompletedTasks += 1;
      if (stop) metrics.ordinaryCompletedReminders += 1;
      if (proposalNotes().filter((row) => row.note.includes(`COMPLETED_FACT_${tag}`)).length === 1) {
        metrics.ordinaryCompletedCaptures += 1;
      }
    }
    check(
      "completed tasks that captured stay silent",
      metrics.ordinaryCompletedReminders === 0 && metrics.ordinaryCompletedCaptures === 2,
      `${metrics.ordinaryCompletedReminders} reminders, ${metrics.ordinaryCompletedCaptures} captures`,
    );

    // 4. Completed task where the agent saved live memory during the task.
    const memoryRepo = makeRepo("completed-memory", { captureProposals: true });
    const memorySession = "completed-memory";
    hook("claude", memoryRepo, memorySession, "SessionStart");
    hook("claude", memoryRepo, memorySession, "UserPromptSubmit", {
      prompt: "Implement the convention and save it to memory.",
    });
    edit(memoryRepo, "saved.ts", "export const saved = 1;\n");
    insertMemory(canonicalRepoName(memoryRepo).canonical, "Saved live convention during the task.", Math.floor(Date.now() / 1000) + 10);
    const savedStop = stopBlock(
      "claude",
      hook("claude", memoryRepo, memorySession, "Stop", {
        last_assistant_message: "The convention was saved to memory.",
      }).stdout,
    );
    if (savedStop) metrics.completedMemorySavedReminders += 1;
    check("memory activity suppresses capture reminders", metrics.completedMemorySavedReminders === 0);

    // 5. Trivial/acknowledgement prompts and no-prompt sessions remain silent.
    const trivialRepo = makeRepo("trivial", { captureProposals: true, captureHandoffs: true });
    const trivialSession = "trivial";
    hook("claude", trivialRepo, trivialSession, "SessionStart");
    for (const prompt of ["ok", "/help", "thanks", "..."]) {
      metrics.trivialTasks += 1;
      hook("claude", trivialRepo, trivialSession, "UserPromptSubmit", { prompt });
      const stop = stopBlock(
        "claude",
        hook("claude", trivialRepo, trivialSession, "Stop", { last_assistant_message: "No work done." }).stdout,
      );
      if (stop) metrics.trivialReminders += 1;
    }
    check("trivial tasks stay silent", metrics.trivialReminders === 0, `${metrics.trivialReminders}`);

    // 6. Existing handoff guidance remains create-only and informative.
    const existingRepo = makeRepo("existing-handoff", { captureHandoffs: true });
    const existingSession = "existing-handoff";
    const saveHandoff = runCli(existingRepo, [
      "handoff", "save",
      "--goal", "Existing handoff goal",
      "--state", "Existing state",
      "--next", "Existing next",
    ]);
    assert.equal(saveHandoff.status, 0, saveHandoff.stderr);
    hook("claude", existingRepo, existingSession, "SessionStart");
    hook("claude", existingRepo, existingSession, "UserPromptSubmit", {
      prompt: "Continue implementing the existing migration task.",
    });
    edit(existingRepo, "migration.ts", "export const migration = 1;\n");
    const existingStop = stopBlock(
      "claude",
      hook("claude", existingRepo, existingSession, "Stop", {
        last_assistant_message: "Still working on the migration.",
      }).stdout,
    );
    if (existingStop) {
      metrics.existingHandoffReminders += 1;
      check(
        "existing handoff reminder points to the CLI and does not request a block",
        /already has a saved handoff/.test(String(existingStop.reason ?? "")) &&
          /never replaces/i.test(String(existingStop.reason ?? "")) &&
          /emit no fossel-handoff block/i.test(String(existingStop.reason ?? "")) &&
          !/"goal":"The task being attempted"/.test(String(existingStop.reason ?? "")),
      );
    }
    const existingCount = handoffGoals().filter((row) => row.goal === "Existing handoff goal").length;
    metrics.existingHandoffDuplicates += Math.max(0, existingCount - 1);
    check("existing handoff is not duplicated", existingCount === 1 && metrics.existingHandoffDuplicates === 0);

    // 7. Active Stop captures silently after a reminder and replays do nothing.
    const activeRepo = makeRepo("active-stop", { captureProposals: true, captureHandoffs: true });
    const activeSession = "active-stop";
    hook("claude", activeRepo, activeSession, "SessionStart");
    hook("claude", activeRepo, activeSession, "UserPromptSubmit", {
      prompt: "Implement the plugin loader and capture the durable fact.",
    });
    edit(activeRepo, "loader.ts", "export const loader = 1;\n");
    const activeReminder = stopBlock(
      "claude",
      hook("claude", activeRepo, activeSession, "Stop", {
        last_assistant_message: "Implemented the loader.",
      }).stdout,
    );
    if (activeReminder) {
      const activeMessage = [
        "Capturing the durable fact and unfinished work.",
        "```fossel-memory",
        JSON.stringify({ note: "Plugin loader convention ACTIVE_FACT." }),
        "```",
        "```fossel-handoff",
        JSON.stringify({ goal: "Finish plugin loader ACTIVE_HANDOFF", state: "Core done", next: "Add tests" }),
        "```",
      ].join("\n");
      for (let replay = 0; replay < 2; replay += 1) {
        const active = hook("claude", activeRepo, activeSession, "Stop", {
          stop_hook_active: true,
          last_assistant_message: activeMessage,
        });
        if (stopBlock("claude", active.stdout)) metrics.activeStopContinuations += 1;
      }
      const props = proposalNotes().filter((row) => row.note.includes("ACTIVE_FACT")).length;
      const hs = handoffGoals().filter((row) => row.goal.includes("ACTIVE_HANDOFF")).length;
      if (props === 1 && hs === 1) metrics.activeStopCaptures += 1;
    }
    check(
      "active Stop captures once without a continuation",
      metrics.activeStopCaptures === 1 && metrics.activeStopContinuations === 0,
      `${metrics.activeStopCaptures} capture, ${metrics.activeStopContinuations} continuations`,
    );

    // 8. Independent concurrent sessions each get their own bounded reminder.
    const sessionRepo = makeRepo("concurrent-sessions", { captureProposals: true, captureHandoffs: true });
    const sessionIds = ["agent-a", "agent-b"];
    for (const session of sessionIds) {
      metrics.concurrentSessions += 1;
      hook("claude", sessionRepo, session, "SessionStart");
      hook("claude", sessionRepo, session, "UserPromptSubmit", {
        prompt: `Agent ${session} completing a meaningful repository task.`,
      });
    }
    edit(sessionRepo, "shared.ts", "export const shared = 2;\n");
    const sessionStops = await Promise.all(
      sessionIds.map((session) =>
        spawnHook("claude", sessionRepo, session, "Stop", { last_assistant_message: "Finished my task." }),
      ),
    );
    for (const result of sessionStops) {
      assert.equal(result.status, 0, result.stderr);
      if (stopBlock("claude", result.stdout)) metrics.concurrentSessionReminders += 1;
    }
    check(
      "each concurrent session gets its own reminder",
      metrics.concurrentSessionReminders === 2,
      `${metrics.concurrentSessionReminders}/2`,
    );

    // 9. Concurrent sessions capturing the same content never duplicate writes.
    const duplicateRepo = makeRepo("concurrent-duplicates", { captureProposals: true, captureHandoffs: true });
    for (const session of ["dup-a", "dup-b"]) hook("claude", duplicateRepo, session, "SessionStart");
    const duplicateMessage = [
      "Shared durable fact and handoff.",
      "```fossel-memory",
      JSON.stringify({ note: "Concurrent sessions proposed the same fact DUPLICATE_FACT." }),
      "```",
      "```fossel-handoff",
      JSON.stringify({ goal: "Concurrent same handoff DUPLICATE_HANDOFF", state: "s", next: "n" }),
      "```",
    ].join("\n");
    const duplicateStops = await Promise.all(
      ["dup-a", "dup-b"].map((session) =>
        spawnHook("claude", duplicateRepo, session, "Stop", { last_assistant_message: duplicateMessage }),
      ),
    );
    for (const result of duplicateStops) {
      assert.equal(result.status, 0, result.stderr);
      if (stopBlock("claude", result.stdout)) metrics.duplicateSameSessionReminders += 1;
    }
    const duplicateProposals = proposalNotes().filter((row) => row.note.includes("DUPLICATE_FACT")).length;
    const duplicateHandoffs = handoffGoals().filter((row) => row.goal.includes("DUPLICATE_HANDOFF")).length;
    metrics.duplicateWrites += Math.max(0, duplicateProposals - 1) + Math.max(0, duplicateHandoffs - 1);
    check(
      "concurrent agents produce one proposal and one handoff",
      duplicateProposals === 1 && duplicateHandoffs === 1 && metrics.duplicateWrites === 0,
      `${duplicateProposals} proposals, ${duplicateHandoffs} handoffs`,
    );

    // 10. Concurrent/live replayed Stops in one session emit one reminder.
    const raceRepo = makeRepo("concurrent-claim", { captureProposals: true, captureHandoffs: true });
    const raceSession = "concurrent-claim";
    hook("claude", raceRepo, raceSession, "SessionStart");
    hook("claude", raceRepo, raceSession, "UserPromptSubmit", {
      prompt: "Implement the concurrent task and consider durable capture.",
    });
    edit(raceRepo, "race.ts", "export const race = 1;\n");
    const raceCount = 6;
    const raceResults = await Promise.all(
      Array.from({ length: raceCount }, () =>
        spawnHook("claude", raceRepo, raceSession, "Stop", { last_assistant_message: "Race completed." }),
      ),
    );
    let raceBlocks = 0;
    for (const result of raceResults) {
      assert.equal(result.status, 0, result.stderr);
      if (stopBlock("claude", result.stdout)) raceBlocks += 1;
    }
    metrics.concurrentSameSessionStops += raceCount;
    metrics.duplicateSameSessionReminders += Math.max(0, raceBlocks - 1);
    check(
      "concurrent same-session Stops emit a single reminder",
      raceBlocks === 1 && metrics.duplicateSameSessionReminders === 0,
      `${raceBlocks} reminders from ${raceCount} stops`,
    );

    // 11. Concurrent same-session proposal captures keep every replay key.
    const replayRepo = makeRepo("concurrent-proposals", { captureProposals: true });
    const replaySession = "concurrent-proposals";
    hook("claude", replayRepo, replaySession, "SessionStart");
    const replayCount = 4;
    metrics.proposalReplayKeysExpected += replayCount;
    const replayResults = await Promise.all(
      Array.from({ length: replayCount }, (_, index) =>
        spawnHook("claude", replayRepo, replaySession, "Stop", {
          last_assistant_message: [
            "```fossel-memory",
            JSON.stringify({ note: `Concurrent replay key fact ${index} REPLAY_KEY.` }),
            "```",
          ].join("\n"),
        }),
      ),
    );
    for (const result of replayResults) assert.equal(result.status, 0, result.stderr);
    const replayState = stateFor(replayRepo, replaySession);
    const recordedKeys = Array.isArray(replayState?.proposalCaptureKeys)
      ? (replayState.proposalCaptureKeys as unknown[]).length
      : 0;
    metrics.proposalReplayKeysRecorded += recordedKeys;
    const replayProposals = proposalNotes().filter((row) => row.note.includes("REPLAY_KEY")).length;
    check(
      "concurrent proposal stops keep every replay key and one row each",
      recordedKeys === replayCount && replayProposals === replayCount,
      `${recordedKeys}/${replayCount} keys, ${replayProposals} proposals`,
    );

    // 12. Write policies still gate reminders and captures.
    const readOnlyPolicyRepo = makeRepo("policy-read-only", {
      writePolicy: "read-only",
      captureProposals: true,
      captureHandoffs: true,
    });
    const roPolicySession = "policy-read-only";
    hook("claude", readOnlyPolicyRepo, roPolicySession, "SessionStart");
    hook("claude", readOnlyPolicyRepo, roPolicySession, "UserPromptSubmit", {
      prompt: "Research the deployment convention in a read-only repository.",
    });
    const roStop = stopBlock(
      "claude",
      hook("claude", readOnlyPolicyRepo, roPolicySession, "Stop", {
        last_assistant_message: "Researched without writing.",
      }).stdout,
    );
    if (roStop) metrics.readOnlyPolicyReminders += 1;
    hook("claude", readOnlyPolicyRepo, roPolicySession, "Stop", {
      stop_hook_active: true,
      last_assistant_message: [
        "```fossel-memory",
        '{"note":"Read-only policy must refuse this proposal."}',
        "```",
      ].join("\n"),
    });
    metrics.readOnlyPolicyCaptures += proposalNotes().filter((row) => row.note.includes("Read-only policy must refuse")).length;
    check(
      "read-only policy refuses reminders and capture",
      metrics.readOnlyPolicyReminders === 0 && metrics.readOnlyPolicyCaptures === 0,
    );

    const reviewedPolicyRepo = makeRepo("policy-reviewed", {
      writePolicy: "reviewed",
      captureProposals: true,
      captureHandoffs: true,
    });
    const rvPolicySession = "policy-reviewed";
    hook("claude", reviewedPolicyRepo, rvPolicySession, "SessionStart");
    hook("claude", reviewedPolicyRepo, rvPolicySession, "UserPromptSubmit", {
      prompt: "Research the reviewed-policy convention without editing.",
    });
    const rvStop = stopBlock(
      "claude",
      hook("claude", reviewedPolicyRepo, rvPolicySession, "Stop", {
        last_assistant_message: "Researched the reviewed-policy convention.",
      }).stdout,
    );
    if (rvStop) {
      metrics.reviewedPolicyReminders += 1;
      if (/write policy is "reviewed"/i.test(String(rvStop.reason ?? ""))) {
        metrics.reviewedPolicyGuidance += 1;
      }
    }
    const rvActive = hook("claude", reviewedPolicyRepo, rvPolicySession, "Stop", {
      stop_hook_active: true,
      last_assistant_message: [
        "```fossel-memory",
        '{"note":"Reviewed policy observed fact."}',
        "```",
        "```fossel-handoff",
        '{"goal":"Reviewed policy must not save handoff","state":"s","next":"n"}',
        "```",
      ].join("\n"),
    });
    if (stopBlock("claude", rvActive.stdout)) metrics.activeStopContinuations += 1;
    metrics.reviewedPolicyProposalCaptures += proposalNotes().filter((row) => row.note === "Reviewed policy observed fact.").length;
    metrics.reviewedPolicyHandoffWrites += handoffGoals().filter((row) => row.goal.includes("Reviewed policy must not save")).length;
    check(
      "reviewed policy queues pending proposals and refuses handoff capture",
      metrics.reviewedPolicyReminders === 1 &&
        metrics.reviewedPolicyGuidance === 1 &&
        metrics.reviewedPolicyProposalCaptures === 1 &&
        metrics.reviewedPolicyHandoffWrites === 0,
      JSON.stringify({
        reminders: metrics.reviewedPolicyReminders,
        guidance: metrics.reviewedPolicyGuidance,
        proposals: metrics.reviewedPolicyProposalCaptures,
        handoffs: metrics.reviewedPolicyHandoffWrites,
      }),
    );

    return {
      evidence:
        "Offline fixture evidence: real CLI hook payloads against disposable repositories and an isolated database; simulated agent emits markers only after guidance. No live model or authenticated client session.",
      metrics,
      checks,
      allPassed: checks.every((entry) => entry.passed),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
