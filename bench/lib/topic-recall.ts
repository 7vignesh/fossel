/**
 * Deterministic evaluation of opt-in Claude Code and Codex topic-aware recall (#235).
 *
 * Each scenario is one fresh session against its own temporary database and
 * project directory with `.fossel/config.json` = {"topicRecall": true}:
 * SessionStart, a first substantive prompt (first-prompt recall), then later
 * prompts (topic recall). Steps go through the real `runHook` client path with a
 * fixed clock; delivered notes are read from the session's shownMemoryIds, so
 * the evaluation measures exactly what the hook would inject. No model, no
 * network, and no runtime behavior is changed.
 */

import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../../src/db/migrate.js";
import { normalizeText } from "../../src/lib/dedupe.js";
import { runHook } from "../../src/lib/hook.js";
import { loadHookState } from "../../src/lib/hook-state.js";
import { resolveRepo } from "../../src/lib/repo.js";
import {
  ROLLBACK_ANCHOR_TTL_SECONDS,
  TOPIC_RECALL_MAX_MEMORIES,
  TOPIC_RECALL_MIN_SHARED_TERMS,
  TOPIC_RECALL_PROMPT_COVERAGE,
  TOPIC_RECALL_TEXT_LIMIT,
} from "../../src/lib/topic-recall.js";

export interface TopicStep {
  prompt: string;
  expect: string[];
  allow?: string[];
  note?: string;
}

export interface TopicScenario {
  name: string;
  category: string;
  steps: TopicStep[];
}

export interface TopicDataset {
  name: string;
  description: string;
  fillers: string[];
  notes: Record<string, string>;
  scenarios: TopicScenario[];
}

export type TopicRecallClient = "claude" | "codex";

/** "already-shown": every expected note that was not delivered had been injected
 * earlier in the session, so session dedupe (not the gate) suppressed it. */
export type StepOutcome = "ok" | "already-shown" | "missed" | "unwanted" | "missed+unwanted";

export interface StepResult {
  scenario: string;
  category: string;
  step: number;
  phase: "first" | "later";
  prompt: string;
  expected: string[];
  allowed: string[];
  delivered: string[];
  missed: string[];
  alreadyShown: string[];
  unwanted: string[];
  outcome: StepOutcome;
  note?: string;
}

export interface TopicEvaluation {
  dataset: string;
  generatedBy: string;
  config: { minSharedTerms: number; promptCoverage: number; maxMemories: number; textLimit: number; rollbackAnchorTtlSeconds: number };
  startupDelivered: string[];
  steps: StepResult[];
  summary: {
    firstPrompt: { steps: number; ok: number; missedNotes: number; unwantedNotes: number };
    later: {
      steps: number;
      expectedNotes: number;
      recalledNotes: number;
      missedNotes: number;
      alreadyShownNotes: number;
      unwantedNotes: number;
      silentSteps: number;
      silentCorrect: number;
      ok: number;
    };
    byCategory: Record<string, { steps: number; ok: number; missed: number; alreadyShown: number; unwanted: number }>;
  };
}

const BASE = 1_800_000_000;
const SESSION = "topic-eval";

function seed(db: Database.Database, repo: string, dataset: TopicDataset): Map<number, string> {
  const insert = db.prepare(
    `INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized)
     VALUES (?, ?, 'convention', ?, '[]', ?, ?, 0, '{}', ?)`,
  );
  const labels = new Map<number, string>();
  Object.entries(dataset.notes).forEach(([key, note], i) => {
    const at = BASE - 1000 + i;
    labels.set(Number(insert.run(`note-${key}`, repo, note, at, at, normalizeText(note)).lastInsertRowid), key);
  });
  // Fillers are the newest rows, so SessionStart's recent context is exactly these.
  dataset.fillers.forEach((note, i) => {
    const at = BASE - 10 + i;
    labels.set(Number(insert.run(`filler-${i}`, repo, note, at, at, normalizeText(note)).lastInsertRowid), `filler-${i + 1}`);
  });
  return labels;
}

function runScenario(dataset: TopicDataset, scenario: TopicScenario, client: TopicRecallClient): { startup: string[]; steps: StepResult[] } {
  const dir = mkdtempSync(join(tmpdir(), "fossel-topic-eval-"));
  const project = join(dir, "topic-eval");
  const stateDir = join(dir, "state");
  mkdirSync(join(project, ".fossel"), { recursive: true });
  writeFileSync(join(project, ".fossel", "config.json"), '{"topicRecall": true}\n');
  const db = new Database(join(dir, "memory.db"));
  try {
    runMigrations(db);
    const repo = resolveRepo(project, db).canonical;
    const labels = seed(db, repo, dataset);
    const shown = (): number[] => loadHookState(SESSION, project, client === "codex" ? join(stateDir, "codex") : stateDir)?.shownMemoryIds ?? [];
    let turn = 0;
    const hook = (event: string, extra: Record<string, unknown>) => {
      turn += 1;
      const payload = client === "codex"
        ? { session_id: SESSION, cwd: project, hook_event_name: event, model: "eval", ...extra }
        : { session_id: SESSION, cwd: project, hook_event_name: event, ...(event === "SessionStart" ? { source: "startup" } : { prompt: extra.prompt }) };
      runHook({
        eventArg: `${client}:${event}`,
        payload,
        db,
        stateDir,
        now: BASE + turn,
        env: {},
        updateNotice: { statePath: join(dir, "version.json") },
      });
    };
    const label = (id: number): string => labels.get(id) ?? `#${id}`;
    const deliveredSince = (before: number[]): string[] =>
      shown().filter((id) => !before.includes(id)).map(label);

    hook("SessionStart", { source: "startup" });
    const startup = deliveredSince([]);
    const steps: StepResult[] = scenario.steps.map((step, index) => {
      const before = shown();
      hook("UserPromptSubmit", { ...(client === "codex" ? { turn_id: `turn-${turn + 1}` } : {}), prompt: step.prompt });
      const delivered = deliveredSince(before);
      const allowed = step.allow ?? [];
      const earlier = new Set(before.map(label));
      const notDelivered = step.expect.filter((key) => !delivered.includes(key));
      const alreadyShown = notDelivered.filter((key) => earlier.has(key));
      const missed = notDelivered.filter((key) => !earlier.has(key));
      const unwanted = delivered.filter((key) => !step.expect.includes(key) && !allowed.includes(key));
      const outcome: StepOutcome =
        missed.length && unwanted.length ? "missed+unwanted" : missed.length ? "missed" : unwanted.length ? "unwanted" : alreadyShown.length ? "already-shown" : "ok";
      return {
        scenario: scenario.name,
        category: scenario.category,
        step: index + 1,
        phase: index === 0 ? "first" : "later",
        prompt: step.prompt,
        expected: step.expect,
        allowed,
        delivered,
        missed,
        alreadyShown,
        unwanted,
        outcome,
        ...(step.note ? { note: step.note } : {}),
      };
    });
    return { startup, steps };
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export function evaluateTopicRecall(dataset: TopicDataset): TopicEvaluation {
  return evaluateTopicRecallForClient(dataset, "codex");
}

export function evaluateTopicRecallForClient(dataset: TopicDataset, client: TopicRecallClient): TopicEvaluation {
  // Keyword-only retrieval keeps results independent of the local machine.
  delete process.env.FOSSEL_EMBEDDINGS;
  delete process.env.FOSSEL_EMBEDDER_CMD;
  const steps: StepResult[] = [];
  let startupDelivered: string[] = [];
  for (const scenario of dataset.scenarios) {
    const result = runScenario(dataset, scenario, client);
    if (startupDelivered.length === 0) startupDelivered = result.startup;
    steps.push(...result.steps);
  }
  const first = steps.filter((s) => s.phase === "first");
  const later = steps.filter((s) => s.phase === "later");
  const silent = later.filter((s) => s.expected.length === 0 && s.allowed.length === 0);
  const byCategory: TopicEvaluation["summary"]["byCategory"] = {};
  for (const s of later) {
    const c = (byCategory[s.category] ??= { steps: 0, ok: 0, missed: 0, alreadyShown: 0, unwanted: 0 });
    c.steps += 1;
    if (s.outcome === "ok") c.ok += 1;
    c.missed += s.missed.length;
    c.alreadyShown += s.alreadyShown.length;
    c.unwanted += s.unwanted.length;
  }
  return {
    dataset: dataset.name,
    generatedBy: "npm run bench:topic",
    config: {
      minSharedTerms: TOPIC_RECALL_MIN_SHARED_TERMS,
      promptCoverage: TOPIC_RECALL_PROMPT_COVERAGE,
      maxMemories: TOPIC_RECALL_MAX_MEMORIES,
      textLimit: TOPIC_RECALL_TEXT_LIMIT,
      rollbackAnchorTtlSeconds: ROLLBACK_ANCHOR_TTL_SECONDS,
    },
    startupDelivered,
    steps,
    summary: {
      firstPrompt: {
        steps: first.length,
        ok: first.filter((s) => s.outcome === "ok").length,
        missedNotes: first.reduce((n, s) => n + s.missed.length, 0),
        unwantedNotes: first.reduce((n, s) => n + s.unwanted.length, 0),
      },
      later: {
        steps: later.length,
        expectedNotes: later.reduce((n, s) => n + s.expected.length, 0),
        recalledNotes: later.reduce((n, s) => n + s.expected.length - s.missed.length - s.alreadyShown.length, 0),
        missedNotes: later.reduce((n, s) => n + s.missed.length, 0),
        alreadyShownNotes: later.reduce((n, s) => n + s.alreadyShown.length, 0),
        unwantedNotes: later.reduce((n, s) => n + s.unwanted.length, 0),
        silentSteps: silent.length,
        silentCorrect: silent.filter((s) => s.delivered.length === 0).length,
        ok: later.filter((s) => s.outcome === "ok").length,
      },
      byCategory: Object.fromEntries(Object.entries(byCategory).sort(([a], [b]) => a.localeCompare(b))),
    },
  };
}
