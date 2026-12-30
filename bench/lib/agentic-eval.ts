/**
 * Offline agentic end-to-end evaluation.
 *
 * Uses real CLI processes, real stdio MCP servers and real lifecycle-hook CLI
 * invocations against disposable repositories and database. No live model
 * requests are made; this is fixture evidence only, distinct from earlier
 * authenticated Codex acceptance runs.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { canonicalRepoName } from "../../src/lib/repo.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = join(import.meta.dirname, "..", "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const SERVER = join(ROOT, "src", "index.ts");

const A_NOTE = "Authentication tokens refresh in the session middleware before expiry zebraauth.";
const B_NOTE = "Production deployments follow the release checklist with blue-green rollout zebradeploy.";
const C_NOTE = "Billing invoices are archived monthly. zebraarchive runs the archive job.";
const CORRECTED_A = "Authentication tokens refresh in the gateway middleware before expiry zebracorrected.";
const ISOLATED_NOTE = "Isolated workspace note zebraisolatedunique.";
const HANDOFF_GOAL = "Finish the zebraunfinished migration";
const FILLERS = [
  "Lint rules forbid default exports in components fillerone.",
  "Storybook stories live beside components fillertwo.",
  "Localization strings live in locales directory fillerthree.",
  "Analytics events use snake_case names fillerfour.",
  "Feature flags are read from flags.json fillerfive.",
];
const TRACKED_MARKERS = [
  "zebraauth",
  "zebradeploy",
  "zebraarchive",
  "zebracorrected",
  "zebraisolatedunique",
  "fillerone",
  "fillertwo",
  "fillerthree",
  "fillerfour",
  "fillerfive",
];

type HookClient = "claude" | "codex";

function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith("FOSSEL_") &&
        !/^(GIT_|CLAUDE_)/i.test(key) &&
        !["CLAUDECODE", "USER_PROMPT", "PI_CODING_AGENT"].includes(key),
    ),
  );
}

interface Check {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface AgenticEvalReport {
  evidence: string;
  workflow: string[];
  metrics: {
    wantedMemoryInjections: number;
    unwantedMemoryInjections: number;
    duplicateDeliveryPrevented: number;
    repositoryIsolationChecks: number;
    repositoryIsolationViolations: number;
    pendingProposalRecallLeaks: number;
    correctionIntegrityFailures: number;
    handoffCaptured: boolean;
    handoffRecoveredByOtherClient: boolean;
    handoffClearedExplicitly: boolean;
    configurationChecks: number;
    configurationFailures: number;
    failureBehaviorChecks: number;
    failureBehaviorFailures: number;
    writePolicyChecks: number;
    writePolicyFailures: number;
  };
  checks: Check[];
  allPassed: boolean;
}

export async function runAgenticEvaluation(): Promise<AgenticEvalReport> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-agentic-eval-")));
  const home = join(dir, "home");
  const project = join(dir, "project");
  const isolated = join(dir, "isolated");
  const broken = join(dir, "broken");
  const policyReviewed = join(dir, "policy-reviewed");
  const policyReadOnly = join(dir, "policy-read-only");
  const policyInvalid = join(dir, "policy-invalid");
  for (const path of [home, project, isolated, broken, policyReviewed, policyReadOnly, policyInvalid]) mkdirSync(path, { recursive: true });
  for (const repo of [project, isolated, broken, policyReviewed, policyReadOnly, policyInvalid]) {
    const init = spawnSync("git", ["init", "-q"], { cwd: repo, env: cleanEnv() });
    assert.equal(init.status, 0, String(init.stderr));
  }
  // Repositories without a remote are keyed `name~<hash of the physical repository>` (#327).
  const projectKey = canonicalRepoName(project, { gitEnv: cleanEnv() }).canonical;
  const isolatedKey = canonicalRepoName(isolated, { gitEnv: cleanEnv() }).canonical;
  const policyKeys: Record<string, string> = Object.fromEntries(
    [policyReviewed, policyReadOnly, policyInvalid].map((path) => [
      path.split(/[\\/]/).at(-1) as string,
      canonicalRepoName(path, { gitEnv: cleanEnv() }).canonical,
    ]),
  );
  const dbPath = join(dir, "memory.db");
  const env = {
    ...cleanEnv(),
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: join(home, ".codex"),
    FOSSEL_DB_PATH: dbPath,
    FOSSEL_HOOK_STATE_DIR: join(dir, "state"),
    FOSSEL_NO_UPDATE_NOTICE: "1",
  };
  const checks: Check[] = [];
  const expect = (name: string, condition: boolean, detail?: string): void => {
    checks.push({ name, passed: condition, ...(detail ? { detail } : {}) });
    if (!condition) throw new Error(`Agentic eval check failed: ${name}${detail ? ` (${detail})` : ""}`);
  };
  const cli = (cwd: string, args: string[], input?: string, extraEnv: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [tsxCli, CLI, ...args], {
      cwd,
      input,
      encoding: "utf8",
      env: { ...env, ...extraEnv },
    });
    assert.equal(result.status, 0, `${args.join(" ")} failed: ${String(result.stderr)}`);
    assert.equal(result.stderr, "", `${args.join(" ")} wrote stderr: ${String(result.stderr)}`);
    return result.stdout;
  };
  const cliRaw = (cwd: string, args: string[], input?: string, extraEnv: Record<string, string> = {}) =>
    spawnSync(process.execPath, [tsxCli, CLI, ...args], {
      cwd,
      input,
      encoding: "utf8",
      env: { ...env, ...extraEnv },
    });
  const readDb = <T>(fn: (db: Database.Database) => T): T => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const hook = (
    client: HookClient,
    event: string,
    cwd: string,
    sessionId: string,
    extra: Record<string, unknown> = {},
  ): string => {
    const payload: Record<string, unknown> =
      client === "codex"
        ? {
            session_id: sessionId,
            cwd,
            hook_event_name: event,
            model: "synthetic-model",
            permission_mode: "default",
            transcript_path: null,
            ...(event === "SessionStart" ? { source: "startup" } : { turn_id: `turn-${Date.now()}` }),
            ...extra,
          }
        : {
            session_id: sessionId,
            cwd,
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
    const result = spawnSync(process.execPath, [tsxCli, CLI, "hook", `${client}:${event}`], {
      cwd,
      input: JSON.stringify(payload),
      encoding: "utf8",
      env,
    });
    assert.equal(result.status, 0, String(result.stderr));
    assert.equal(result.stderr, "");
    return result.stdout;
  };
  const codexContext = (raw: string): string => {
    if (!raw.trim() || raw.trim() === "{}") return "";
    const parsed = JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } };
    return parsed.hookSpecificOutput?.additionalContext ?? "";
  };
  type Mcp = { client: Client; close: () => Promise<void> };
  const connect = async (workspace: string, tools?: string): Promise<Mcp> => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, SERVER],
      cwd: workspace,
      stderr: "pipe",
      env: {
        ...env,
        FOSSEL_WORKSPACE: workspace,
        ...(tools ? { FOSSEL_TOOLS: tools } : {}),
      },
    });
    const client = new Client({ name: "fossel-agentic-eval", version: "1.0.0" });
    await client.connect(transport);
    return { client, close: () => client.close() };
  };
  const tool = async (
    mcp: Mcp,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ text: string; isError: boolean }> => {
    const result = await mcp.client.callTool({ name, arguments: args });
    const content = ((result as { content?: Array<{ type: string; text?: string }> }).content ?? []);
    const text = content.find((item) => item.type === "text")?.text ?? "";
    return { text, isError: Boolean((result as { isError?: boolean }).isError) };
  };
  const memoryByNote = (repo: string, note: string): { rowId: number; stableId: string; note: string } => {
    const row = readDb(
      (db) =>
        db
          .prepare("SELECT rowid AS row_id, id, note FROM memories WHERE repo = ? AND note = ? ORDER BY rowid DESC LIMIT 1")
          .get(repo, note) as { row_id: number; id: string; note: string } | undefined,
    );
    assert.ok(row, `memory not found for note: ${note}`);
    return { rowId: row.row_id, stableId: row.id, note: row.note };
  };
  const deliveredMarkers = (text: string): string[] =>
    TRACKED_MARKERS.filter((marker) => text.includes(marker));
  const metrics = {
    wantedMemoryInjections: 0,
    unwantedMemoryInjections: 0,
    duplicateDeliveryPrevented: 0,
    repositoryIsolationChecks: 0,
    repositoryIsolationViolations: 0,
    pendingProposalRecallLeaks: 0,
    correctionIntegrityFailures: 0,
    handoffCaptured: false,
    handoffRecoveredByOtherClient: false,
    handoffClearedExplicitly: false,
    configurationChecks: 0,
    configurationFailures: 0,
    failureBehaviorChecks: 0,
    failureBehaviorFailures: 0,
    writePolicyChecks: 0,
    writePolicyFailures: 0,
  };
  const configCheck = (name: string, condition: boolean, detail?: string): void => {
    metrics.configurationChecks += 1;
    if (!condition) metrics.configurationFailures += 1;
    expect(name, condition, detail);
  };
  const failureCheck = (name: string, condition: boolean, detail?: string): void => {
    metrics.failureBehaviorChecks += 1;
    if (!condition) metrics.failureBehaviorFailures += 1;
    expect(name, condition, detail);
  };
  const writePolicyCheck = (name: string, condition: boolean, detail?: string): void => {
    metrics.writePolicyChecks += 1;
    if (!condition) metrics.writePolicyFailures += 1;
    expect(name, condition, detail);
  };
  const isolationCheck = (name: string, condition: boolean, detail?: string): void => {
    metrics.repositoryIsolationChecks += 1;
    if (!condition) metrics.repositoryIsolationViolations += 1;
    expect(name, condition, detail);
  };

  try {
    // 1. Initialize an opted-in repository with a pre-existing freshness limit and unrelated key.
    mkdirSync(join(project, ".fossel"), { recursive: true });
    writeFileSync(
      join(project, ".fossel", "config.json"),
      JSON.stringify({ startupHandoffMaxAgeHours: 48, customKeep: { keep: true } }, null, 2),
    );
    const initOut = cli(project, ["init", "--agentic", "--no-dedupe", "--no-mcp"]);
    configCheck("init --agentic reports enabled", /Enabled agentic onboarding/.test(initOut), initOut.slice(0, 120));
    const config = JSON.parse(readFileSync(join(project, ".fossel", "config.json"), "utf8")) as Record<string, unknown>;
    configCheck(
      "init --agentic enables all four capabilities and preserves freshness/unrelated keys",
      config.captureProposals === true &&
        config.topicRecall === true &&
        config.startupHandoff === true &&
        config.captureHandoffs === true &&
        config.startupHandoffMaxAgeHours === 48 &&
        JSON.stringify(config.customKeep) === JSON.stringify({ keep: true }),
      JSON.stringify(config),
    );
    const configBytes = readFileSync(join(project, ".fossel", "config.json"));
    const initAgain = cli(project, ["init", "--agentic", "--no-dedupe", "--no-mcp"]);
    configCheck("init --agentic is idempotent", /already enabled/.test(initAgain) && Buffer.compare(configBytes, readFileSync(join(project, ".fossel", "config.json"))) === 0);
    const doctorOut = cli(project, ["doctor"]);
    configCheck(
      "doctor distinguishes repository configuration from hook trust/execution",
      /Topic recall: enabled \(repository configuration only/.test(doctorOut) &&
        /Proposal capture: enabled \(repository configuration only/.test(doctorOut) &&
        /Startup handoff: enabled \(repository configuration only\)/.test(doctorOut) &&
        /Startup handoff freshness: 48 hours/.test(doctorOut) &&
        /Handoff capture: enabled \(repository configuration only\)/.test(doctorOut),
      doctorOut.split("\n").filter((line) => /Topic recall|Proposal capture|Startup handoff|Handoff capture/.test(line)).join(" | "),
    );

    const defaultMcp = await connect(project);
    try {
      const listed = (await defaultMcp.client.listTools()).tools.map((entry) => entry.name).sort();
      configCheck(
        "agentic onboarding leaves the default five MCP tools unchanged",
        listed.length === 5 && !listed.includes("propose_memory"),
        listed.join(","),
      );
    } finally {
      await defaultMcp.close();
    }

    const mcp = await connect(project, "core,propose_memory");
    try {
      // 2. Agent discovers durable knowledge -> Stop hook captures a proposal -> human approves.
      hook("claude", "SessionStart", project, "proposal-session");
      const captured = hook("claude", "Stop", project, "proposal-session", {
        last_assistant_message: [
          "The billing job needs this durable convention.",
          "```fossel-memory",
          JSON.stringify({ note: C_NOTE, type: "convention", tags: ["billing"] }),
          "```",
        ].join("\n"),
      });
      expect("Stop hook proposal capture is silent", captured === "", captured);
      const proposalRow = readDb(
        (db) =>
          db
            .prepare("SELECT id, status FROM memory_proposals WHERE repo = ? ORDER BY rowid DESC LIMIT 1")
            .get(projectKey) as { id: string; status: string } | undefined,
      );
      expect("proposal captured as pending", proposalRow?.status === "pending", JSON.stringify(proposalRow));
      const pendingBeforeApproval = await tool(mcp, "search_memory", { query: "zebraarchive", repo: projectKey });
      if (pendingBeforeApproval.text.includes(C_NOTE)) metrics.pendingProposalRecallLeaks += 1;
      expect("pending proposal is excluded from MCP recall", !pendingBeforeApproval.text.includes(C_NOTE));
      const approvedProposal = cli(project, ["inspect"], `approve ${proposalRow!.id}\ny\nquit\n`);
      expect("human approves proposal in inspector", /Approved proposal; saved memory/.test(approvedProposal), approvedProposal.slice(0, 160));
      const recallC = await tool(mcp, "search_memory", { query: "zebraarchive", repo: projectKey });
      expect("approved knowledge is recalled by a fresh MCP session", recallC.text.includes(C_NOTE));

      // 3. Fresh hook session recalls the approved knowledge.
      const freshRecall = hook("claude", "SessionStart", project, "fresh-recall-session");
      expect("fresh hook session startup recalls approved knowledge", freshRecall.includes("zebraarchive"));
      metrics.wantedMemoryInjections += 1;

      // 4. Seed topic memories and recent fillers, then exercise topic changes and repeat silence.
      for (const [note, type] of [[A_NOTE, "convention"], [B_NOTE, "convention"]] as const) {
        const stored = await tool(mcp, "remember", { note, type });
        expect(`MCP remember seeds ${note.slice(0, 18)}`, !stored.isError, stored.text);
      }
      // Newer filler memories keep A/B/C out of the topic session's startup context.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      for (const note of FILLERS) {
        const stored = await tool(mcp, "remember", { note, type: "general" });
        expect(`MCP remember seeds ${note.slice(0, 18)}`, !stored.isError, stored.text);
      }
      const topicSession = "topic-recall-session";
      hook("claude", "SessionStart", project, topicSession);
      const topicSteps: Array<{ prompt: string; expected: string[]; banned: string[]; kind: "deliver" | "silent" }> = [
        {
          prompt: "How are authentication tokens refreshed by the session middleware?",
          expected: ["zebraauth"],
          banned: ["zebradeploy", "zebraarchive", "zebracorrected", "zebraisolatedunique"],
          kind: "deliver",
        },
        {
          prompt: "How are authentication tokens refreshed by the session middleware?",
          expected: [],
          banned: TRACKED_MARKERS,
          kind: "silent",
        },
        {
          prompt: "Update production deployment release checklist",
          expected: ["zebradeploy"],
          banned: ["zebraauth", "zebraarchive", "zebracorrected", "zebraisolatedunique"],
          kind: "deliver",
        },
        {
          prompt: "Update production deployment release checklist",
          expected: [],
          banned: TRACKED_MARKERS,
          kind: "silent",
        },
      ];
      for (const step of topicSteps) {
        const out = hook("claude", "UserPromptSubmit", project, topicSession, { prompt: step.prompt });
        const delivered = deliveredMarkers(out);
        if (step.kind === "deliver") {
          metrics.wantedMemoryInjections += delivered.filter((m) => step.expected.includes(m)).length;
          metrics.unwantedMemoryInjections += delivered.filter((m) => !step.expected.includes(m)).length;
          expect(
            `topic recall delivers exactly expected memory for "${step.prompt}"`,
            step.expected.every((m) => out.includes(m)) && step.banned.every((m) => !out.includes(m)),
            delivered.join(",") || "none",
          );
        } else {
          if (out.trim() === "" && delivered.length === 0) metrics.duplicateDeliveryPrevented += 1;
          expect(`repeated prompt stays silent: "${step.prompt}"`, out.trim() === "", out.slice(0, 120));
        }
      }

      // 5. Unfinished work becomes a handoff via a Claude Code Stop hook.
      hook("claude", "SessionStart", project, "handoff-session");
      const handoffStop = hook("claude", "Stop", project, "handoff-session", {
        last_assistant_message: [
          "Pausing here with work remaining.",
          "```fossel-handoff",
          JSON.stringify({ goal: HANDOFF_GOAL, state: "Schema staged", next: "Backfill rows" }),
          "```",
        ].join("\n"),
      });
      expect("Stop hook handoff capture is silent", handoffStop === "", handoffStop);
      const handoffShown = cli(project, ["handoff", "show"]);
      metrics.handoffCaptured = handoffShown.includes(HANDOFF_GOAL);
      expect("handoff is persisted and readable from the CLI", metrics.handoffCaptured, handoffShown.slice(0, 120));

      // 6. Another supported client (Codex) recovers the handoff at startup.
      const codexContextOut = codexContext(hook("codex", "SessionStart", project, "codex-recover-session"));
      metrics.handoffRecoveredByOtherClient = codexContextOut.includes(HANDOFF_GOAL) && /Active handoff for/.test(codexContextOut);
      expect("Codex startup recovers the handoff captured by Claude Code", metrics.handoffRecoveredByOtherClient);

      // 7. Repository isolation and default-off failure behavior for a separate repository.
      const isolatedMcp = await connect(isolated, "core,propose_memory");
      try {
        const isoRemember = await tool(isolatedMcp, "remember", { note: ISOLATED_NOTE, type: "general" });
        expect("isolated repository remembers its own note", !isoRemember.isError, isoRemember.text);
        const isoSearch = await tool(isolatedMcp, "search_memory", { query: "zebraisolatedunique", repo: isolatedKey });
        expect("isolated repository recalls its own note", isoSearch.text.includes(ISOLATED_NOTE));
      } finally {
        await isolatedMcp.close();
      }
      const crossRepoSearch = await tool(mcp, "search_memory", { query: "zebraisolatedunique", repo: projectKey });
      isolationCheck("main repository recall does not leak another repository's memory", !crossRepoSearch.text.includes(ISOLATED_NOTE));
      const isolatedShow = cli(isolated, ["handoff", "show"]);
      isolationCheck("handoffs stay scoped to their physical repository", !isolatedShow.includes(HANDOFF_GOAL) && /No active handoff/.test(isolatedShow), isolatedShow.slice(0, 120));
      const isolatedMaterialsBefore = readDb(
        (db) => (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(isolatedKey) as { n: number }).n,
      );
      hook("claude", "SessionStart", isolated, "isolated-session");
      const isolatedStop = hook("claude", "Stop", isolated, "isolated-session", {
        last_assistant_message: [
          "```fossel-memory",
          JSON.stringify({ note: "Disabled project proposal SHOULD_NOT_QUEUE." }),
          "```",
          "```fossel-handoff",
          JSON.stringify({ goal: "Disabled project handoff SHOULD_NOT_SAVE", state: "s", next: "n" }),
          "```",
        ].join("\n"),
      });
      isolationCheck("disabled repository Stop hook is silent", isolatedStop === "", isolatedStop);
      const isolatedProposals = readDb(
        (db) => (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE repo = ?").get(isolatedKey) as { n: number }).n,
      );
      failureCheck("disabled repository queues no proposal", isolatedProposals === 0, String(isolatedProposals));
      isolationCheck("disabled repository saves no handoff", /No active handoff/.test(cli(isolated, ["handoff", "show"])));
      expect(
        "disabled repository durable memories are unchanged by hooks",
        readDb((db) => (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(isolatedKey) as { n: number }).n) === isolatedMaterialsBefore,
      );

      // 8. Outdated knowledge receives a correction proposal; pending is excluded, approval replaces it.
      const a = memoryByNote(projectKey, A_NOTE);
      const correctionProposal = await tool(mcp, "propose_memory", {
        note: CORRECTED_A,
        type: "convention",
        tags: ["auth"],
        supersedes_id: a.stableId,
      });
      expect("MCP queues correction proposal with stable target", !correctionProposal.isError && /Queued correction proposal/.test(correctionProposal.text), correctionProposal.text);
      const correctionId = /proposal ([A-Za-z0-9_-]+) for project/.exec(correctionProposal.text)?.[1];
      expect("correction proposal id parsed", Boolean(correctionId), correctionProposal.text);
      const correctionPending = await tool(mcp, "search_memory", { query: "zebracorrected", repo: projectKey });
      if (correctionPending.text.includes(CORRECTED_A)) metrics.pendingProposalRecallLeaks += 1;
      expect("pending correction is excluded from recall", !correctionPending.text.includes(CORRECTED_A));
      const correctionPreview = cli(project, ["inspect"], `proposal ${correctionId}\nquit\n`);
      expect(
        "correction review shows complete original and replacement",
        correctionPreview.includes(A_NOTE) && correctionPreview.includes(CORRECTED_A),
      );
      const correctionApproved = cli(project, ["inspect"], `approve ${correctionId}\ny\nquit\n`);
      expect("human approves correction", /Approved correction proposal/.test(correctionApproved), correctionApproved.slice(0, 180));

      const rows = readDb((db) =>
        db
          .prepare("SELECT rowid AS row_id, id, note, valid_to, metadata_json FROM memories WHERE repo = ? ORDER BY rowid")
          .all(projectKey) as Array<{ row_id: number; id: string; note: string; valid_to: number | null; metadata_json: string }>,
      );
      const oldA = rows.find((row) => row.id === a.stableId);
      const newA = rows.find((row) => row.note === CORRECTED_A);
      const proposal = readDb(
        (db) => db.prepare("SELECT status, memory_id, memory_row_id FROM memory_proposals WHERE id = ?").get(correctionId!) as { status: string; memory_id: string | null; memory_row_id: number | null } | undefined,
      );
      const oldEntry = oldA ? (JSON.parse(oldA.metadata_json) as { changelog?: Array<Record<string, unknown>> }).changelog?.at(-1) : undefined;
      const integrityOk =
        Boolean(oldA && oldA.valid_to !== null) &&
        Boolean(newA && newA.valid_to === null) &&
        Boolean(newA && oldA && oldA.id !== newA.id) &&
        Boolean(oldEntry && oldEntry.action === "superseded" && oldEntry.superseded_by === newA?.row_id && oldEntry.superseded_by_id === newA?.id) &&
        proposal?.status === "approved" &&
        proposal.memory_id === newA?.id &&
        proposal.memory_row_id === newA?.row_id;
      if (!integrityOk) metrics.correctionIntegrityFailures += 1;
      expect("correction preserves historical record, stable replacement link and proposal provenance", integrityOk, JSON.stringify({ oldEntry, proposal, newId: newA?.id }));
      const correctedRecall = await tool(mcp, "search_memory", { query: "zebracorrected", repo: projectKey });
      const oldRecall = await tool(mcp, "search_memory", { query: "zebraauth", repo: projectKey });
      const recallIntegrityOk = correctedRecall.text.includes(CORRECTED_A) && !oldRecall.text.includes(A_NOTE);
      if (!recallIntegrityOk) metrics.correctionIntegrityFailures += 1;
      expect("corrected fact replaces historical fact in recall", recallIntegrityOk);
      const historyOut = cli(project, ["inspect"], `history ${a.rowId}\nquit\n`);
      expect(
        "history shows superseded status and verified stable replacement",
        /Status:\s+superseded/.test(historyOut) && historyOut.includes(`stable id ${newA!.id}`),
      );
      const showOut = cli(project, ["inspect"], `show ${newA!.row_id}\nquit\n`);
      expect("replacement retains approved-proposal provenance", showOut.includes(`Proposal: ${correctionId}`));

      // 9. Completed handoff is cleared explicitly and no longer delivered.
      const cleared = cli(project, ["handoff", "clear"]);
      metrics.handoffClearedExplicitly = /Cleared the handoff/.test(cleared);
      expect("handoff clear succeeds", metrics.handoffClearedExplicitly);
      const afterClearShow = cli(project, ["handoff", "show"]);
      expect("cleared handoff is gone", /No active handoff/.test(afterClearShow), afterClearShow.slice(0, 120));
      const codexAfterClear = codexContext(hook("codex", "SessionStart", project, "codex-after-clear-session"));
      const clearedOk = !codexAfterClear.includes(HANDOFF_GOAL) && !/Active handoff for/.test(codexAfterClear);
      expect("cleared handoff is no longer delivered at startup", clearedOk);
    } finally {
      await mcp.close();
    }

    // 10. Malformed configuration is refused and malformed hook input fails open.
    mkdirSync(join(broken, ".fossel"), { recursive: true });
    writeFileSync(join(broken, ".fossel", "config.json"), "{not json");
    const brokenInit = cliRaw(broken, ["init", "--agentic", "--no-dedupe", "--no-mcp"]);
    const brokenRefused =
      brokenInit.status === 0 &&
      /Warning: .*is not valid JSON; left unchanged\./.test(String(brokenInit.stdout)) &&
      readFileSync(join(broken, ".fossel", "config.json"), "utf8") === "{not json";
    failureCheck("malformed repository config is refused without changes", brokenRefused, String(brokenInit.stdout).slice(0, 160));
    const badHook = cliRaw(project, ["hook", "claude:Stop"], "{not json");
    failureCheck(
      "malformed hook payload fails open",
      badHook.status === 0 && String(badHook.stdout) === "" && String(badHook.stderr) === "",
      `${badHook.status}/${String(badHook.stdout)}/${String(badHook.stderr)}`,
    );
    expect(
      "init --agentic did not install or trust hooks",
      !readFileSync(join(project, ".fossel", "config.json"), "utf8").includes("hooks") &&
        !JSON.stringify(readFileSync(join(project, "AGENTS.md"), "utf8")).includes("FOSSEL_TOOLS"),
    );

    // 11. Repository write policies: reviewed, read-only and invalid fail closed.
    const writeRepoConfig = (repo: string, value: Record<string, unknown>) => {
      mkdirSync(join(repo, ".fossel"), { recursive: true });
      writeFileSync(join(repo, ".fossel", "config.json"), JSON.stringify(value, null, 2));
    };
    writeRepoConfig(policyReviewed, { writePolicy: "reviewed", captureProposals: true, captureHandoffs: true });
    const reviewedMcp = await connect(policyReviewed, "all");
    try {
      const refused = await tool(reviewedMcp, "remember", { note: "Reviewed direct write MUST_NOT_SAVE." });
      writePolicyCheck("reviewed policy refuses direct remember", refused.isError && /Write policy "reviewed"/i.test(refused.text), refused.text);
      const crossRepo = await tool(reviewedMcp, "remember", { repo: projectKey, note: "Reviewed cross-repo MUST_NOT_SAVE." });
      writePolicyCheck("reviewed policy refuses cross-repo direct remember", crossRepo.isError, crossRepo.text);
      const reviewedMemoryCount = () =>
        readDb((db) => (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(policyKeys["policy-reviewed"]) as { n: number }).n);
      writePolicyCheck("reviewed direct write stored nothing", reviewedMemoryCount() === 0, String(reviewedMemoryCount()));
      const proposed = await tool(reviewedMcp, "propose_memory", {
        note: "Reviewed pending convention zebrapending.",
        type: "convention",
      });
      const proposalId = /proposal ([A-Za-z0-9_-]+) for policy-reviewed/.exec(proposed.text)?.[1];
      writePolicyCheck(
        "reviewed policy queues proposals pending",
        !proposed.isError && Boolean(proposalId) && reviewedMemoryCount() === 0,
        proposed.text,
      );
      const pendingRow = readDb(
        (db) => db.prepare("SELECT status FROM memory_proposals WHERE id = ?").get(proposalId!) as { status: string } | undefined,
      );
      writePolicyCheck("reviewed proposal stays pending until approval", pendingRow?.status === "pending", JSON.stringify(pendingRow));
      const approved = cli(policyReviewed, ["inspect"], `approve ${proposalId}\ny\nquit\n`);
      writePolicyCheck(
        "human approval remains available under reviewed policy",
        /Approved proposal; saved memory/.test(approved) && reviewedMemoryCount() === 1,
        approved.slice(0, 160),
      );
      const handoffRefused = await tool(reviewedMcp, "save_handoff", { goal: "Reviewed handoff MUST_NOT_SAVE", state: "s", next: "n" });
      writePolicyCheck("reviewed policy refuses save_handoff", handoffRefused.isError, handoffRefused.text);
      const dedupeRefused = await tool(reviewedMcp, "dedupe_repo", { apply: true });
      writePolicyCheck("reviewed policy refuses dedupe apply", dedupeRefused.isError, dedupeRefused.text);
      const reviewedDoctor = cli(policyReviewed, ["doctor"]);
      writePolicyCheck("doctor reports reviewed write policy", /Write policy: reviewed \(repository configuration only/.test(reviewedDoctor));
      hook("claude", "SessionStart", policyReviewed, "policy-reviewed-hook");
      hook("claude", "Stop", policyReviewed, "policy-reviewed-hook", {
        last_assistant_message: [
          "```fossel-memory",
          '{"note":"Reviewed hook proposal zebrahookpending."}',
          "```",
          "```fossel-handoff",
          '{"goal":"Reviewed hook handoff MUST_NOT_SAVE","state":"s","next":"n"}',
          "```",
        ].join("\n"),
      });
      const reviewedHookProposal = readDb(
        (db) =>
          db
            .prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE repo = ? AND note = 'Reviewed hook proposal zebrahookpending.' AND status = 'pending'")
            .get(policyKeys["policy-reviewed"]) as { n: number },
      );
      const reviewedHandoffs = readDb(
        (db) => (db.prepare("SELECT COUNT(*) AS n FROM repo_handoffs WHERE repo = 'policy-reviewed'").get() as { n: number }).n,
      );
      writePolicyCheck(
        "reviewed policy allows pending hook proposal capture but blocks hook handoff capture",
        reviewedHookProposal.n === 1 && reviewedHandoffs === 0,
        JSON.stringify({ proposals: reviewedHookProposal.n, handoffs: reviewedHandoffs }),
      );
    } finally {
      await reviewedMcp.close();
    }

    writeRepoConfig(policyReadOnly, { writePolicy: "read-only", captureProposals: true, captureHandoffs: true });
    const readOnlyMcp = await connect(policyReadOnly, "all");
    try {
      const refusedWrites = await Promise.all([
        tool(readOnlyMcp, "remember", { note: "Read-only remember MUST_NOT_SAVE." }),
        tool(readOnlyMcp, "propose_memory", { note: "Read-only proposal MUST_NOT_QUEUE." }),
        tool(readOnlyMcp, "import_memories", { data: "{}" }),
        tool(readOnlyMcp, "save_handoff", { goal: "Read-only handoff MUST_NOT_SAVE", state: "s", next: "n" }),
      ]);
      writePolicyCheck(
        "read-only policy refuses direct writes, proposals, imports and handoffs",
        refusedWrites.every((entry) => entry.isError && /read-only/i.test(entry.text)),
        refusedWrites.map((entry) => entry.text).join(" | "),
      );
      const readOnlyStored = readDb((db) => ({
        memories: (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(policyKeys["policy-read-only"]) as { n: number }).n,
        proposals: (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE repo = ?").get(policyKeys["policy-read-only"]) as { n: number }).n,
        handoffs: (db.prepare("SELECT COUNT(*) AS n FROM repo_handoffs WHERE repo = 'policy-read-only'").get() as { n: number }).n,
      }));
      writePolicyCheck("read-only refusals wrote nothing", readOnlyStored.memories + readOnlyStored.proposals + readOnlyStored.handoffs === 0, JSON.stringify(readOnlyStored));
      const readOnlyRead = await tool(readOnlyMcp, "get_context", { query: "anything" });
      writePolicyCheck("read-only policy keeps read tools available", !readOnlyRead.isError, readOnlyRead.text);
      hook("claude", "SessionStart", policyReadOnly, "policy-readonly-hook");
      hook("claude", "Stop", policyReadOnly, "policy-readonly-hook", {
        last_assistant_message: [
          "```fossel-memory",
          '{"note":"Read-only hook proposal MUST_NOT_QUEUE."}',
          "```",
          "```fossel-handoff",
          '{"goal":"Read-only hook handoff MUST_NOT_SAVE","state":"s","next":"n"}',
          "```",
        ].join("\n"),
      });
      const readOnlyHookWrites = readDb((db) => ({
        proposals: (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE repo = ?").get(policyKeys["policy-read-only"]) as { n: number }).n,
        handoffs: (db.prepare("SELECT COUNT(*) AS n FROM repo_handoffs WHERE repo = 'policy-read-only'").get() as { n: number }).n,
      }));
      writePolicyCheck("read-only hooks write nothing", readOnlyHookWrites.proposals === 0 && readOnlyHookWrites.handoffs === 0, JSON.stringify(readOnlyHookWrites));
      const cliHandoff = cli(policyReadOnly, ["handoff", "save", "--goal", "Human override handoff", "--state", "Saved", "--next", "Continue"]);
      const cliHandoffShown = cli(policyReadOnly, ["handoff", "show"]);
      writePolicyCheck(
        "human CLI handoff override remains available under read-only policy",
        /Saved the handoff/.test(cliHandoff) && cliHandoffShown.includes("Human override handoff"),
        cliHandoff.slice(0, 120),
      );
    } finally {
      await readOnlyMcp.close();
    }

    writeRepoConfig(policyInvalid, { writePolicy: "safe" });
    const invalidMcp = await connect(policyInvalid, "all");
    try {
      const invalidRemember = await tool(invalidMcp, "remember", { note: "Invalid policy remember MUST_NOT_SAVE." });
      const invalidProposal = await tool(invalidMcp, "propose_memory", { note: "Invalid policy proposal MUST_NOT_QUEUE." });
      writePolicyCheck(
        "invalid writePolicy fails closed for writes and proposals",
        invalidRemember.isError && invalidProposal.isError && /configuration is invalid/i.test(invalidRemember.text),
        `${invalidRemember.text} | ${invalidProposal.text}`,
      );
      const invalidRead = await tool(invalidMcp, "get_context", { query: "anything" });
      writePolicyCheck("invalid writePolicy keeps read tools available", !invalidRead.isError, invalidRead.text);
      const invalidStored = readDb((db) => ({
        memories: (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ?").get(policyKeys["policy-invalid"]) as { n: number }).n,
        proposals: (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE repo = ?").get(policyKeys["policy-invalid"]) as { n: number }).n,
      }));
      writePolicyCheck("invalid writePolicy wrote nothing", invalidStored.memories === 0 && invalidStored.proposals === 0, JSON.stringify(invalidStored));
    } finally {
      await invalidMcp.close();
    }

    return {
      evidence:
        "Offline fixture evidence: real CLI processes, real stdio MCP servers and real lifecycle-hook CLI payloads. No live model requests or authenticated client sessions.",
      workflow: [
        "fossel init --agentic",
        "Stop-hook durable knowledge proposal -> human approval -> fresh-session recall",
        "topic change -> relevant memory delivery -> repeated prompt silence",
        "unfinished work Stop handoff -> Codex startup recovery",
        "correction proposal -> human approval -> corrected recall and historical integrity",
        "explicit handoff clear -> no further delivery",
        "repository isolation, default-off and malformed-config/hook failure checks",
        "write policies: reviewed pending proposals and approval, read-only refusals and CLI override, invalid config fail-closed",
      ],
      metrics,
      checks,
      allPassed: checks.every((entry) => entry.passed),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
