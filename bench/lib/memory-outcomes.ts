/**
 * Deterministic offline memory-outcome evaluation (#292).
 *
 * Compares three retrieval conditions on the same versioned held-out coding
 * tasks, each in its own disposable workspace and database:
 *
 *   - `noFossel`: no memory or handoff retrieval.
 *   - `manualMcp`: explicit MCP-style get_handoff at startup and a
 *     fetchRepoContextWithRefs + formatContext query per prompt.
 *   - `agenticFossel`: the real Codex SessionStart/UserPromptSubmit hook path
 *     with `topicRecall` and `startupHandoff` enabled.
 *
 * A deterministic scripted solver chooses a baseline or grounded artifact
 * based only on whether required OUTCOME_ markers were injected. That makes
 * task success, convention violations and repeated mistakes objective and
 * repeatable without a model. It measures retrieval-to-action plumbing and
 * synthetic fixture outcomes only: never live model performance, token usage
 * or cost savings.
 */

import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { runMigrations } from "../../src/db/migrate.js";
import { fetchRepoContextWithRefs, formatContext } from "../../src/lib/context.js";
import { normalizeText } from "../../src/lib/dedupe.js";
import {
  formatHandoffForAgent,
  getHandoff,
  handoffScope,
  saveHandoff,
} from "../../src/lib/handoff.js";
import { runHook } from "../../src/lib/hook.js";
import { resolveRepo } from "../../src/lib/repo.js";

export type OutcomeMemoryType =
  | "convention"
  | "bug_fix"
  | "reviewer_pattern"
  | "decision"
  | "issue"
  | "general";

export interface OutcomeMemory {
  key: string;
  type: OutcomeMemoryType;
  marker: string;
  note: string;
  superseded?: boolean;
}

export interface OutcomePrompt {
  prompt: string;
  expect: string[];
}

export interface OutcomeViolation {
  kind: "convention" | "repeated-mistake";
  name: string;
  pattern: string;
}

export interface OutcomeCase {
  args: unknown[];
  expect: unknown;
}

export interface OutcomeArtifact {
  file: string;
  export: string;
  requiredMarkers: string[];
  baseline: string;
  grounded: string;
  cases: OutcomeCase[];
  violations: OutcomeViolation[];
}

export interface OutcomeHandoff {
  marker: string;
  goal: string;
  state: string;
  next: string;
}

export interface OutcomeTask {
  id: string;
  category: string;
  fillers?: boolean;
  prompts: OutcomePrompt[];
  memories: OutcomeMemory[];
  forbidden?: string[];
  handoff?: OutcomeHandoff;
  artifact: OutcomeArtifact;
}

export interface OutcomeDataset {
  name: string;
  version: number;
  description: string;
  repo: string;
  baseTimestamp: number;
  fillers: string[];
  tasks: OutcomeTask[];
}

export type OutcomeCondition = "noFossel" | "manualMcp" | "agenticFossel";

export const OUTCOME_CONDITIONS: readonly OutcomeCondition[] = [
  "noFossel",
  "manualMcp",
  "agenticFossel",
];

export interface OutcomeStepResult {
  prompt: string;
  expected: string[];
  delivered: string[];
  missing: string[];
  unexpected: string[];
}

export interface OutcomeTaskResult {
  id: string;
  category: string;
  success: boolean;
  passedCases: number;
  totalCases: number;
  groundedArtifact: boolean;
  conventionViolations: number;
  repeatedMistakes: number;
  violationNames: string[];
  steps: OutcomeStepResult[];
  handoffExpected: boolean;
  handoffDelivered: boolean;
  forbiddenDeliveries: string[];
  injectedChars: number;
}

export interface OutcomeConditionSummary {
  tasks: number;
  taskSuccess: number;
  taskSuccessRate: number | null;
  conventionViolations: number;
  repeatedMistakes: number;
  retrieval: {
    expected: number;
    delivered: number;
    truePositives: number;
    falsePositives: number;
    falseNegatives: number;
    precision: number | null;
    recall: number | null;
  };
  context: {
    injectedChars: number;
    deliveredTrackedMemories: number;
    handoffTasks: number;
    handoffDelivered: number;
  };
  negativeControls: {
    tasks: number;
    unexpectedInjections: number;
  };
  forbiddenDeliveries: number;
}

export interface OutcomeConditionResult {
  summary: OutcomeConditionSummary;
  tasks: OutcomeTaskResult[];
}

export interface OutcomeEvaluation {
  dataset: {
    name: string;
    version: number;
    tasks: number;
    categories: string[];
  };
  generatedBy: string;
  evidence: {
    kind: string;
    liveModelEvaluated: boolean;
    tokenSavingsEstimated: boolean;
    notes: string[];
  };
  conditions: Record<OutcomeCondition, OutcomeConditionResult>;
}

interface TrackedMemory {
  key: string;
  marker: string;
}

const MANUAL_CONTEXT_LIMIT = 8;
const HANDOFF_UPDATED_OFFSET = 60;

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function discoveryEnv(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "" };
}

function hookEnv(): NodeJS.ProcessEnv {
  return { ...discoveryEnv(), FOSSEL_NO_UPDATE_NOTICE: "1" };
}

function seed(
  db: Database.Database,
  repo: string,
  dataset: OutcomeDataset,
  task: OutcomeTask,
): void {
  const insert = db.prepare(
    `INSERT INTO memories
      (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized, valid_to)
     VALUES (?, ?, ?, ?, '[]', ?, ?, 0, '{}', ?, ?)`,
  );
  const base = dataset.baseTimestamp;
  task.memories.forEach((memory, index) => {
    const at = base - 1000 + index;
    const validTo = memory.superseded ? base - 500 + index : null;
    insert.run(
      `outcome-${memory.key}`,
      repo,
      memory.type,
      memory.note,
      at,
      at,
      normalizeText(memory.note),
      validTo,
    );
  });
  if (task.fillers !== false) {
    dataset.fillers.forEach((note, index) => {
      const at = base - 10 + index;
      insert.run(
        `outcome-filler-${index}`,
        repo,
        "convention",
        note,
        at,
        at,
        normalizeText(note),
        null,
      );
    });
  }
}

function extractCodexContext(raw: string | null): string {
  if (!raw || !raw.trim() || raw.trim() === "{}") return "";
  const parsed = JSON.parse(raw) as {
    hookSpecificOutput?: { additionalContext?: unknown };
  };
  const context = parsed.hookSpecificOutput?.additionalContext;
  return typeof context === "string" ? context : "";
}

async function verifyArtifact(
  workspace: string,
  task: OutcomeTask,
  source: string,
  condition: OutcomeCondition,
): Promise<{ passedCases: number; totalCases: number; success: boolean }> {
  const artifact = task.artifact;
  const file = join(workspace, artifact.file);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source, "utf8");
  let passedCases = 0;
  try {
    const module = (await import(
      `${pathToFileURL(file).href}?outcome=${task.id}-${condition}`
    )) as Record<string, unknown>;
    const fn = module[artifact.export];
    if (typeof fn === "function") {
      for (const testCase of artifact.cases) {
        try {
          const actual = await (fn as (...args: unknown[]) => unknown)(...testCase.args);
          if (isDeepStrictEqual(actual, testCase.expect)) passedCases += 1;
        } catch {
          // A failing case simply does not count as passed.
        }
      }
    }
  } catch {
    // Import or syntax failure leaves passedCases at zero.
  }
  return {
    passedCases,
    totalCases: artifact.cases.length,
    success: passedCases === artifact.cases.length,
  };
}

interface ScenarioResult {
  groundedArtifact: boolean;
  passedCases: number;
  totalCases: number;
  success: boolean;
  violationNames: string[];
  conventionViolations: number;
  repeatedMistakes: number;
  steps: OutcomeStepResult[];
  handoffDelivered: boolean;
  forbiddenDeliveries: string[];
  injectedChars: number;
}

async function runScenario(
  dataset: OutcomeDataset,
  task: OutcomeTask,
  condition: OutcomeCondition,
): Promise<ScenarioResult> {
  const root = mkdtempSync(join(tmpdir(), "fossel-memory-outcomes-"));
  const workspace = join(root, dataset.repo);
  const stateDir = join(root, "state");
  const dbPath = join(root, "memory.db");
  mkdirSync(workspace, { recursive: true });
  if (condition === "agenticFossel") {
    mkdirSync(join(workspace, ".fossel"), { recursive: true });
    writeFileSync(
      join(workspace, ".fossel", "config.json"),
      '{"topicRecall": true, "startupHandoff": true}\n',
      "utf8",
    );
  }
  const db = new Database(dbPath);
  try {
    runMigrations(db);
    const repo = resolveRepo(workspace, db, {
      gitEnv: discoveryEnv(),
      persistAliases: false,
    }).canonical;
    seed(db, repo, dataset, task);
    const base = dataset.baseTimestamp;
    if (task.handoff) {
      const located = handoffScope(workspace, discoveryEnv());
      if (!located.ok) throw new Error(`handoff scope failed: ${located.message}`);
      saveHandoff(
        db,
        located.scope.key,
        repo,
        {
          goal: task.handoff.goal,
          state: task.handoff.state,
          next: task.handoff.next,
        },
        { replace: true, now: base - HANDOFF_UPDATED_OFFSET },
      );
    }

    const startupNow = base + 1;
    const stepNow = (index: number): number => base + 2 + index;
    let startupText = "";
    let stepTexts: string[] = task.prompts.map(() => "");

    if (condition === "manualMcp") {
      const located = handoffScope(workspace, discoveryEnv());
      const handoff = located.ok ? getHandoff(db, located.scope.key) : null;
      startupText = formatHandoffForAgent(handoff, repo, startupNow);
      stepTexts = task.prompts.map((step, index) => {
        const { rows } = fetchRepoContextWithRefs(
          db,
          repo,
          MANUAL_CONTEXT_LIMIT,
          step.prompt,
          { recordAccess: false, backfillEmbeddings: false },
        );
        return formatContext(rows, {
          repo,
          query: step.prompt,
          format: "markdown",
          now: stepNow(index),
        });
      });
    } else if (condition === "agenticFossel") {
      const env = hookEnv();
      const sessionId = `outcome-${task.id}`;
      const basePayload = {
        session_id: sessionId,
        cwd: workspace,
        model: "synthetic",
        permission_mode: "default",
        transcript_path: null,
      };
      const hookOutput = (event: "SessionStart" | "UserPromptSubmit", now: number, extra: Record<string, unknown>) =>
        extractCodexContext(
          runHook({
            eventArg: `codex:${event}`,
            payload: { ...basePayload, hook_event_name: event, ...extra },
            db,
            stateDir,
            now,
            env,
            updateNotice: { statePath: join(root, "version.json"), env },
          }),
        );
      startupText = hookOutput("SessionStart", startupNow, { source: "startup" });
      stepTexts = task.prompts.map((step, index) =>
        hookOutput("UserPromptSubmit", stepNow(index), {
          turn_id: `turn-${index + 1}`,
          prompt: step.prompt,
        }),
      );
    }

    const tracked: TrackedMemory[] = task.memories.map((memory) => ({
      key: memory.key,
      marker: memory.marker,
    }));
    const deliveredIn = (text: string): string[] =>
      tracked.filter((entry) => text.includes(entry.marker)).map((entry) => entry.key);
    const combinedContext = [startupText, ...stepTexts]
      .filter((text) => text.length > 0)
      .join("\n\n");
    const steps: OutcomeStepResult[] = task.prompts.map((step, index) => {
      const text =
        index === 0
          ? [startupText, stepTexts[0]].filter(Boolean).join("\n\n")
          : stepTexts[index];
      const delivered = deliveredIn(text);
      const missing = step.expect.filter((key) => !delivered.includes(key));
      const unexpected = delivered.filter((key) => !step.expect.includes(key));
      return {
        prompt: step.prompt,
        expected: [...step.expect],
        delivered,
        missing,
        unexpected,
      };
    });
    const forbiddenSet = new Set(task.forbidden ?? []);
    const forbiddenDeliveries = steps
      .flatMap((step) => step.delivered)
      .filter((key, index, all) => forbiddenSet.has(key) && all.indexOf(key) === index);
    const handoffDelivered = task.handoff
      ? combinedContext.includes(task.handoff.marker)
      : false;

    const artifact = task.artifact;
    const groundedArtifact =
      artifact.requiredMarkers.length > 0 &&
      artifact.requiredMarkers.every((marker) => combinedContext.includes(marker));
    const source = groundedArtifact ? artifact.grounded : artifact.baseline;
    const verified = await verifyArtifact(workspace, task, source, condition);
    const violationNames: string[] = [];
    let conventionViolations = 0;
    let repeatedMistakes = 0;
    for (const violation of artifact.violations) {
      const matched = new RegExp(violation.pattern).test(source);
      if (!matched) continue;
      violationNames.push(`${violation.kind}:${violation.name}`);
      if (violation.kind === "convention") conventionViolations += 1;
      else repeatedMistakes += 1;
    }
    const injectedChars =
      startupText.length + stepTexts.reduce((sum, text) => sum + text.length, 0);

    return {
      groundedArtifact,
      passedCases: verified.passedCases,
      totalCases: verified.totalCases,
      success: verified.success,
      violationNames,
      conventionViolations,
      repeatedMistakes,
      steps,
      handoffDelivered,
      forbiddenDeliveries,
      injectedChars,
    };
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function summarize(tasks: OutcomeTaskResult[]): OutcomeConditionSummary {
  let success = 0;
  let conventionViolations = 0;
  let repeatedMistakes = 0;
  let expected = 0;
  let delivered = 0;
  let truePositives = 0;
  let falsePositives = 0;
  let falseNegatives = 0;
  let injectedChars = 0;
  let deliveredTrackedMemories = 0;
  let handoffTasks = 0;
  let handoffDelivered = 0;
  let negativeControlTasks = 0;
  let negativeUnexpected = 0;
  let forbiddenDeliveries = 0;
  for (const task of tasks) {
    if (task.success) success += 1;
    conventionViolations += task.conventionViolations;
    repeatedMistakes += task.repeatedMistakes;
    injectedChars += task.injectedChars;
    if (task.handoffExpected) {
      handoffTasks += 1;
      if (task.handoffDelivered) handoffDelivered += 1;
    }
    forbiddenDeliveries += task.forbiddenDeliveries.length;
    const negative = task.category === "negative-control";
    if (negative) negativeControlTasks += 1;
    for (const step of task.steps) {
      const expectedSet = new Set(step.expected);
      const deliveredSet = new Set(step.delivered);
      expected += step.expected.length;
      delivered += step.delivered.length;
      deliveredTrackedMemories += step.delivered.length;
      for (const key of step.expected) {
        if (deliveredSet.has(key)) truePositives += 1;
        else falseNegatives += 1;
      }
      for (const key of step.delivered) {
        if (expectedSet.has(key)) continue;
        falsePositives += 1;
        if (negative) negativeUnexpected += 1;
      }
    }
  }
  const precision =
    truePositives + falsePositives === 0
      ? null
      : round4(truePositives / (truePositives + falsePositives));
  const recall =
    truePositives + falseNegatives === 0
      ? null
      : round4(truePositives / (truePositives + falseNegatives));
  return {
    tasks: tasks.length,
    taskSuccess: success,
    taskSuccessRate: tasks.length === 0 ? null : round4(success / tasks.length),
    conventionViolations,
    repeatedMistakes,
    retrieval: {
      expected,
      delivered,
      truePositives,
      falsePositives,
      falseNegatives,
      precision,
      recall,
    },
    context: {
      injectedChars,
      deliveredTrackedMemories,
      handoffTasks,
      handoffDelivered,
    },
    negativeControls: {
      tasks: negativeControlTasks,
      unexpectedInjections: negativeUnexpected,
    },
    forbiddenDeliveries,
  };
}

export async function evaluateMemoryOutcomes(
  dataset: OutcomeDataset,
): Promise<OutcomeEvaluation> {
  // Keyword-only retrieval keeps results independent of the local machine.
  delete process.env.FOSSEL_EMBEDDINGS;
  delete process.env.FOSSEL_EMBEDDER_CMD;

  const conditions = {} as Record<OutcomeCondition, OutcomeConditionResult>;
  for (const condition of OUTCOME_CONDITIONS) {
    const taskResults: OutcomeTaskResult[] = [];
    for (const task of dataset.tasks) {
      const scenario = await runScenario(dataset, task, condition);
      taskResults.push({
        id: task.id,
        category: task.category,
        success: scenario.success,
        passedCases: scenario.passedCases,
        totalCases: scenario.totalCases,
        groundedArtifact: scenario.groundedArtifact,
        conventionViolations: scenario.conventionViolations,
        repeatedMistakes: scenario.repeatedMistakes,
        violationNames: scenario.violationNames,
        steps: scenario.steps,
        handoffExpected: task.handoff !== undefined,
        handoffDelivered: scenario.handoffDelivered,
        forbiddenDeliveries: scenario.forbiddenDeliveries,
        injectedChars: scenario.injectedChars,
      });
    }
    conditions[condition] = {
      summary: summarize(taskResults),
      tasks: taskResults,
    };
  }

  return {
    dataset: {
      name: dataset.name,
      version: dataset.version,
      tasks: dataset.tasks.length,
      categories: [...new Set(dataset.tasks.map((task) => task.category))],
    },
    generatedBy: "npm run eval:outcomes",
    evidence: {
      kind: "synthetic-offline-scripted-solver",
      liveModelEvaluated: false,
      tokenSavingsEstimated: false,
      notes: [
        "Task outcomes are produced by a deterministic scripted solver, not a live coding model.",
        "Injected context size is measured in characters and tracked memory deliveries; no token or cost savings are estimated.",
        "Optional live-model evaluation is separate and is not run by this offline benchmark.",
      ],
    },
    conditions,
  };
}
