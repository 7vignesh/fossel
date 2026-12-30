#!/usr/bin/env node

import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, statSync } from "node:fs";
import Database from "better-sqlite3";
import { createInterface } from "node:readline";
import { nanoid } from "nanoid";
import { closeDb, getDb, initDb } from "./db/client.js";
import { writeInvocationHint } from "./lib/agent-rules.js";
import { inspectMcpConfigs, installMcpConfigs } from "./lib/mcp-config.js";
import { renderClientConfigs } from "./lib/config-inspection.js";
import { runUpdate } from "./lib/self-update.js";
import { takeUpdateNotice } from "./lib/update-notice.js";
import { compactMemories, dedupeExact, formatCompactReport } from "./lib/compact.js";
import { normalizeText } from "./lib/dedupe.js";
import { explainQuery, formatExplainReport, formatTopicRecallPreview, previewTopicRecall } from "./lib/explain.js";
import { inspectHookConfigs, installHookConfigs, type HookClient } from "./lib/hook-config.js";
import { PI_CAPABILITY_LINES } from "./lib/pi-extension.js";
import { KIRO_CAPABILITY_LINES } from "./lib/kiro-capabilities.js";
import { CURSOR_CAPABILITY_LINES } from "./lib/cursor-capabilities.js";
import {
  clearHandoff,
  formatHandoff,
  getHandoff,
  gitDiscoveryEnv,
  handoffScope,
  parseHandoffArgs,
  saveHandoff,
  scopeLabel,
  startupHandoffAgeLimit,
  validateHandoffFields,
} from "./lib/handoff.js";
import { formatAge } from "./lib/source-agent.js";
import { gatherHandoffDiagnostics } from "./lib/handoff-diagnostics.js";
import {
  AGENTIC_REPOSITORY_OPT_INS,
  installRepositoryConfig,
  repositoryConfigFlag,
  repositoryRoot,
  type RepositoryConfigOptIns,
} from "./lib/proposal-capture.js";
import { topicRecallEnabled } from "./lib/topic-recall.js";
import {
  clearDecisionTraces,
  decisionTracesEnabled,
  DECISION_TRACE_DEFAULT_LIMIT,
  DECISION_TRACE_MAX_LIMIT,
  formatDecisionTraces,
  readDecisionTraces,
  traceRepoId,
} from "./lib/decision-traces.js";
import { isCodexHookArg, validCodexHookPayload } from "./lib/codex-hook.js";
import {
  hasCapturableAssistantResponse,
  hasCapturableStopHandoff,
  hasCapturableStopProposal,
  hasCursorStopCapture,
  isCursorAssistantResponseHook,
  isCursorStopHook,
  isStopHookActive,
  isSupportedHookEvent,
  parseHookPayload,
  runHook,
} from "./lib/hook.js";
import { repoKeyLabel, resolveRepo, type ResolvedRepo } from "./lib/repo.js";
import { earlierKeysFor, keyKind } from "./lib/legacy.js";
import { gatherHealthMetrics, gatherRepoStats } from "./lib/stats.js";
import {
  createInspectorState,
  finishInspector,
  inspectorBanner,
  runInspectorCommand,
  terminalSafe,
} from "./lib/inspector.js";
import { getVersion } from "./lib/version.js";
import {
  describeWritePolicy,
  policyAllowsDirectWrites,
  policyAllowsProposals,
  resolveWritePolicy,
  writePolicyState,
} from "./lib/write-policy.js";

const DEFAULT_DB_PATH = join(homedir(), ".fossel", "memory.db");
// New starter memory: points users at the ambient tools (`remember`,
// `get_context`) instead of the lower-level ones so the seed text matches the
// rest of the docs.
const INIT_MEMORY_TEXT =
  "Fossel is active for this repo. Say 'remember this' or call get_context to retrieve repo memories.";

function resolveDbPath(): string {
  return process.env.FOSSEL_DB_PATH?.trim() || DEFAULT_DB_PATH;
}

function ensureSampleMemoryIfEmpty(repo: string): boolean {
  const db = getDb();
  const totalRow = db
    .prepare("SELECT COUNT(*) AS count FROM memories")
    .get() as { count: number };

  if (totalRow.count > 0) {
    return false;
  }

  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `
      INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized, source_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}', ?, 'cli')
    `,
  ).run(
    nanoid(),
    repo,
    "convention",
    INIT_MEMORY_TEXT,
    "[]",
    now,
    now,
    normalizeText(INIT_MEMORY_TEXT),
  );
  return true;
}

const MCP_CONFIG_SNIPPET = JSON.stringify(
  {
    mcpServers: {
      fossel: {
        command: "npx",
        args: ["-y", "fossel"],
        // FOSSEL_WORKSPACE pins the workspace root so the server detects the
        // right repo even when the IDE launches MCP servers from another cwd.
        env: {
          FOSSEL_WORKSPACE: "${workspaceFolder}",
        },
      },
    },
  },
  null,
  2,
);

interface SiblingRepo {
  repo: string;
  count: number;
}

/**
 * Stored keys that share this repository's name but are not its key: legacy
 * keys (folder names, host-less remote paths from before host-qualified keys)
 * and same-named repositories on other hosts or checkouts. They are only ever
 * suggested for review. Nothing merges them: a shared name does not mean a
 * shared project.
 */
function findSameNameKeys(resolved: ResolvedRepo): SiblingRepo[] {
  const db = getDb();
  const canonical = resolved.canonical;
  const label = repoKeyLabel(canonical);
  // The repository's earlier key (`acme/app` for `github.com/acme/app`) shares
  // its whole path, not only the last segment.
  const earlier = new Set(
    resolved.legacyKey === undefined
      ? []
      : earlierKeysFor(db, { canonical, legacyKey: resolved.legacyKey, folder: resolved.folder }),
  );
  const rows = db
    .prepare(
      `
        SELECT repo, COUNT(*) AS count
        FROM memories
        WHERE repo != ? AND valid_to IS NULL
        GROUP BY repo
      `,
    )
    .all(canonical) as Array<{ repo: string; count: number }>;

  return rows.filter((row) => row.repo && (earlier.has(row.repo) || repoKeyLabel(row.repo) === label));
}

function sameNameNotice(siblings: SiblingRepo[]): string {
  const db = getDb();
  const summary = siblings
    .map((row) => {
      const kind = keyKind(db, row.repo);
      return `${terminalSafe(row.repo)} (${row.count}${kind.startsWith("legacy") ? `, ${kind}` : ""})`;
    })
    .join(", ");
  return `Other stored keys share this repository's name and are not shown here: ${summary}. If they belong to this repository, review and adopt them explicitly with \`fossel inspect legacy\`. Nothing is merged automatically.`;
}

function runInit(options: {
  autoDedupe: boolean;
  mcp?: boolean;
  hooks?: boolean;
  global?: boolean;
  clients?: HookClient[];
  captureProposals?: boolean;
  topicRecall?: boolean;
  decisionTraces?: boolean;
  agentic?: boolean;
  uninstall?: boolean;
}): void {
  if (options.uninstall) {
    const result = installHookConfigs({
      cwd: process.cwd(),
      global: options.global,
      clients: options.clients,
      uninstall: true,
    });
    if (result.removed.length > 0) {
      console.log(`Removed the Fossel Pi extension: ${result.removed.join(", ")}.`);
    } else if (result.warnings.length === 0) {
      console.log("No Fossel-generated Pi extension found; nothing to remove.");
    }
    for (const warning of result.warnings) {
      console.log(`Warning: ${warning}`);
    }
    return;
  }
  const dbPath = resolveDbPath();
  initDb(dbPath);
  const db = getDb();

  // CLI is always invoked from the user's project root. The MCP server uses
  // FOSSEL_WORKSPACE for the same purpose; the CLI doesn't need it.
  const resolved = resolveRepo(process.cwd(), db);
  const writePolicy = resolveWritePolicy(process.cwd());
  const sameName = findSameNameKeys(resolved);

  const sampleAdded = ensureSampleMemoryIfEmpty(resolved.canonical);

  let autoMerged = 0;
  if (options.autoDedupe) {
    autoMerged = dedupeExact(db, resolved.canonical);
  }

  const countRow = db
    .prepare("SELECT COUNT(*) AS count FROM memories WHERE repo = ?")
    .get(resolved.canonical) as { count: number };

  console.log("Fossel — local-first MCP memory for your repos.\n");
  console.log(`Canonical repo key: ${resolved.canonical}`);
  console.log(`  source: ${resolved.source}`);
  if (resolved.gitRemote) {
    console.log(`  git remote: ${resolved.gitRemote}`);
  }
  if (resolved.aliases.length > 0) {
    console.log(`  aliases: ${resolved.aliases.join(", ")}`);
  }
  console.log("");

  if (sameName.length > 0) {
    console.log(sameNameNotice(sameName));
    console.log("");
  }

  if (autoMerged > 0) {
    console.log(`Auto-deduped ${autoMerged} exact duplicate row(s).`);
    console.log("");
  }

  console.log("MCP config (Cursor: ~/.cursor/mcp.json, Claude Desktop: settings):");
  console.log(MCP_CONFIG_SNIPPET);
  console.log("");

  console.log(`DB path: ${dbPath}`);
  console.log(`Memories for ${resolved.canonical}: ${countRow.count}`);
  if (sampleAdded) {
    console.log("Inserted one starter memory because the database was empty.");
  }
  console.log("");

  console.log("Quick usage in chat:");
  console.log("  get_context        — pinned + recent + matching memories");
  console.log("  search_memory      — full-text search in this repository (allRepos for all)");
  console.log("  remember           — natural-language save, one note or a batch");
  console.log("  supersede_memory   — retire an outdated memory, keep its history");
  console.log("  delete_memory      — remove a memory saved by mistake");
  console.log("  (FOSSEL_TOOLS=all exposes the maintenance tools)");
  console.log("");
  console.log("Set FOSSEL_WORKSPACE in your MCP config to your project root if Fossel detects the wrong repo.");

  // Register the MCP server with detected harnesses. Project configs by
  // default, user-level with --global. Existing fossel entries are kept.
  if (options.mcp !== false) {
    const mcpResult = installMcpConfigs({
      cwd: process.cwd(),
      global: options.global,
      // An explicit --kiro is Kiro setup even before the project has a .kiro
      // directory (hooks create it after this step).
      explicitClients: options.clients?.includes("kiro") ? ["kiro"] : undefined,
    });
    if (mcpResult.registered.length > 0) {
      console.log("");
      console.log(`Registered the Fossel MCP server in ${mcpResult.registered.join(", ")}.`);
    }
    for (const warning of mcpResult.warnings) {
      console.log(`Warning: ${warning}`);
    }
  }

  let installedHookFiles: string[] = [];
  if (options.hooks) {
    const hookResult = installHookConfigs({
      cwd: process.cwd(),
      global: options.global,
      clients: options.clients,
    });
    installedHookFiles = hookResult.written;
    if (hookResult.usedNpx) {
      console.log("");
      console.log(
        "Warning: fossel was not found on PATH; hooks use `npx -y fossel hook ...`.",
      );
    }
    if (hookResult.written.length > 0) {
      console.log(
        `Installed Fossel hooks in ${hookResult.written.join(", ")}.`,
      );
    }
    for (const warning of hookResult.warnings) {
      console.log(`Warning: ${warning}`);
    }
    if (options.clients?.includes("codex")) {
      console.log("Codex configuration is not trust or execution: open Codex, use /hooks to review the Fossel handlers, trust them only if desired, and restart or reload as needed.");
      console.log("Check project, user and inline TOML hook scopes: duplicate registrations can execute twice. Other scopes and trust settings were not changed.");
    }
    if (options.clients?.includes("pi")) {
      console.log("Pi configuration is not trust or execution: project `.pi/extensions` load only after Pi project trust is granted (/trust or --approve); global extensions load from the Pi agent extensions directory. Review the generated extension, then remove it cleanly with `fossel init --hooks --pi --uninstall`. Normal init MCP registration is separate and may also write Pi mcp.json unless --no-mcp is supplied; this installer itself only writes the extension file.");
    }
  }

  const hookInstallStatus = (): string => {
    if (!options.hooks) {
      return "No hooks were installed or trusted by this command; run `fossel init --hooks --claude`, `fossel init --hooks --codex` or `fossel init --hooks --pi` from the repository root, then review and trust the handlers in the client.";
    }
    if (installedHookFiles.length > 0) {
      const trustNote = options.clients?.includes("codex")
        ? " Review and trust them in the client (Codex: /hooks)."
        : " Codex hooks are opt-in; add `--hooks --codex` if you want them, then review and trust them in /hooks.";
      return `Hooks were installed in this command in ${installedHookFiles.join(", ")}. Installation is not trust or execution.${trustNote}`;
    }
    return "No new hook files were written by this command; existing hook configuration is not verified or trusted. Review and trust the handlers in the client.";
  };

  if (options.agentic || options.captureProposals || options.topicRecall || options.decisionTraces) {
    const optIns: RepositoryConfigOptIns = {};
    if (options.agentic) Object.assign(optIns, AGENTIC_REPOSITORY_OPT_INS);
    if (options.captureProposals) optIns.captureProposals = true;
    if (options.topicRecall) optIns.topicRecall = true;
    if (options.decisionTraces) optIns.decisionTraces = true;
    const config = installRepositoryConfig(process.cwd(), optIns);
    console.log("");
    if (config.status === "skipped") {
      console.log(`Warning: ${config.message}`);
      if (options.agentic) {
        console.log("Agentic onboarding was not changed; fix the repository configuration or path issue above and re-run.");
      }
      if (options.decisionTraces && !options.agentic) {
        console.log("Decision traces were not changed; fix the repository configuration or path issue above and re-run.");
      }
    } else if (options.agentic) {
      console.log(config.status === "written"
        ? `Enabled agentic onboarding in ${config.path}.`
        : `Agentic onboarding is already enabled in ${config.path}.`);
      console.log("Repository settings enabled (unrelated keys and existing freshness limits are preserved):");
      console.log("- captureProposals: Claude Code, Codex and Pi Stop hooks and Cursor afterAgentResponse hooks can queue durable knowledge or explicit correction proposals for review in `fossel inspect`; Kiro Stop hooks lack assistant text and receive bounded MCP-fallback reminders only.");
      console.log("- captureHandoffs: Claude Code, Codex and Pi Stop hooks and Cursor afterAgentResponse hooks can save create-only handoffs for unfinished work (never replacing or clearing an existing handoff); Kiro uses the explicit MCP save_handoff or CLI fallback.");
      console.log("- topicRecall: Claude Code, Codex, Pi, Kiro and Cursor later substantive prompts can recall relevant memories (UserPromptSubmit/before_agent_start hooks; Cursor queues later prompts on beforeSubmitPrompt and recalls on the next postToolUse/postToolUseFailure).");
      console.log("- startupHandoff: a fresh Claude Code/Codex SessionStart, Pi session_start, Kiro SessionStart or Cursor sessionStart can deliver the saved handoff (existing startupHandoffMaxAgeHours is preserved).");
      console.log("- decisionTraces is not enabled by --agentic; enable it explicitly with `fossel init --decision-traces` for bounded local structured diagnostics (no network, client delivery not observed).");
      if (writePolicy.status === "ok" && writePolicy.policy !== "direct") {
        console.log(`Repository write policy is "${writePolicy.policy}": direct MCP writes are refused${writePolicy.policy === "read-only" ? ", so proposals and hook capture are blocked" : ", while Stop proposal capture still queues pending proposals for review and hook handoff capture is blocked"}.`);
      }
      console.log("Configuration opt-ins do not install or trust hooks by themselves.");
      console.log(`Hook status: ${hookInstallStatus()} Pi uses its native opt-in extension (--hooks --pi); Kiro uses standalone hooks for startup/topic recall, startup handoff and bounded MCP-fallback reminders, without automatic Stop fence capture; Cursor uses documented .cursor/hooks.json events for startup/topic recall, startup handoff, afterAgentResponse capture and bounded capture reminders, while beforeSubmitPrompt cannot inject context.`);
      console.log("The `--agentic` flag does not trust hooks, change the MCP tool surface or add MCP permissions, or enable direct autonomous memory changes. Normal init MCP configuration is separate: detected clients receive the normal Fossel server entry unless `--no-mcp` is given, and the five core tools remain the default. To let an agent propose knowledge or corrections over MCP, opt into `FOSSEL_TOOLS=core,propose_memory` separately. Existing Stop-reminder and startup guidance teach when to propose durable facts (including corrections with `supersedes_id`), when to save a fossel-handoff, and when to skip; `fossel doctor` reports configuration separately from hook trust and execution.");
      if (options.decisionTraces) {
        console.log(`Decision traces: enabled in ${config.path} (explicit opt-in; not enabled by --agentic).`);
        console.log("Decision traces write bounded local structured metadata only (stage, reason codes, counts, latency, safe ids and selection/emission status) to the local JSONL file under ~/.fossel/traces (override with FOSSEL_TRACE_DIR); nothing is sent over the network and client delivery is not observed. No hooks are required. View with `fossel traces show`; clear with `fossel traces clear`.");
      }
    } else {
      if (options.captureProposals) {
        console.log(config.status === "written"
          ? `Enabled proposal capture in ${config.path}.`
          : `Proposal capture is already enabled in ${config.path}.`);
        console.log(`Capture works with Claude Code, Codex and Pi Stop hooks and Cursor afterAgentResponse hooks; Kiro receives bounded MCP-fallback reminders; review pending proposals with \`fossel inspect\`. ${hookInstallStatus()}`);
      }
      if (options.topicRecall) {
        console.log(config.status === "written"
          ? `Enabled topic recall in ${config.path}.`
          : `Topic recall is already enabled in ${config.path}.`);
        console.log(`Topic recall works with Claude Code and Codex UserPromptSubmit hooks, the Pi before_agent_start extension event, the Kiro UserPromptSubmit hook and Cursor's beforeSubmitPrompt/postToolUse/postToolUseFailure sequence. ${hookInstallStatus()} Configuration does not verify execution or delivery; check it with \`fossel doctor\`.`);
      }
      if (options.decisionTraces) {
        console.log(config.status === "written"
          ? `Enabled decision traces in ${config.path}.`
          : `Decision traces are already enabled in ${config.path}.`);
        console.log("Decision traces write bounded local structured metadata only (stage, reason codes, counts, latency, safe ids and selection/emission status) to the local JSONL file under ~/.fossel/traces (override with FOSSEL_TRACE_DIR); nothing is sent over the network and client delivery is not observed. No hooks are required. View with `fossel traces show`; clear with `fossel traces clear`.");
      }
    }
  }

  // Write the marked agent-guidance block to AGENTS.md (created if absent) and
  // any detected client rule files. Idempotent: re-running init changes nothing.
  // Runs last so client directories created above (.cursor/, .kiro/) get
  // their rule files in the same run.
  const rulesResult = writeInvocationHint(process.cwd());
  if (writePolicy.status === "invalid") {
    console.log("");
    console.log(`Warning: repository write policy configuration is invalid (${writePolicy.reason}); MCP writes will be refused until .fossel/config.json is fixed.`);
  }
  if (rulesResult) {
    console.log("");
    console.log(`Updated Fossel agent guidance in ${rulesResult}.`);
  }

  closeDb();
}

interface DoctorReport {
  ok: boolean;
  lines: string[];
  duplicateClusters: number;
}

function gatherDoctorReport(): DoctorReport {
  const dbPath = resolveDbPath();
  const lines: string[] = [];
  let ok = true;

  initDb(dbPath);
  const db = getDb();

  lines.push(`DB path: ${dbPath}`);

  const writePolicy = resolveWritePolicy(process.cwd());
  let duplicateClusters = 0;
  let resolved: ReturnType<typeof resolveRepo> | null = null;
  try {
    resolved = resolveRepo(process.cwd(), db);
  } catch (error) {
    // An unverifiable checkout has no memory key; the remaining checks still run.
    // Informational, like the handoff diagnostics for the same condition.
    lines.push(`Repository identity: ${error instanceof Error ? error.message : String(error)} Memory checks were skipped.`);
  }
  if (resolved) {
    lines.push(`Canonical repo key: ${resolved.canonical} (source: ${resolved.source})`);
    if (resolved.gitRemote) {
      lines.push(`Git remote: ${resolved.gitRemote}`);
    } else {
      lines.push("Git remote: not detected (identity comes from the local checkout).");
    }
    if (resolved.aliases.length > 0) {
      lines.push(`Aliases: ${resolved.aliases.join(", ")}`);
    }

    // Same-name keys are information, not a fault: nothing is merged for them.
    const sameName = findSameNameKeys(resolved);
    if (sameName.length > 0) {
      lines.push(sameNameNotice(sameName));
    } else {
      lines.push("No same-name repo keys.");
    }

    // Duplicate memories under the canonical repo (cheap exact-text count).
    const duplicateRows = db
      .prepare(
        `
          SELECT note_normalized, COUNT(*) AS count
          FROM memories
          WHERE repo = ? AND note_normalized != '' AND valid_to IS NULL
          GROUP BY note_normalized
          HAVING COUNT(*) > 1
        `,
      )
      .all(resolved.canonical) as Array<{ note_normalized: string; count: number }>;
    if (duplicateRows.length > 0) {
      ok = false;
      const total = duplicateRows.reduce((sum, row) => sum + row.count - 1, 0);
      const dedupeHint = policyAllowsDirectWrites(writePolicy)
        ? " (or `dedupe_repo` with apply=true)"
        : "";
      lines.push(
        `⚠ ${duplicateRows.length} duplicate clusters covering ${total} extra row(s). Run \`fossel doctor --fix\`${dedupeHint} to merge.`,
      );
    } else {
      lines.push("No exact-duplicate memory clusters.");
    }
    duplicateClusters = duplicateRows.length;
  }

  const configOptions = { cwd: process.cwd() };
  const hookConfigs = inspectHookConfigs(configOptions);
  lines.push(...renderClientConfigs(inspectMcpConfigs(configOptions), hookConfigs));
  const enabled = topicRecallEnabled(process.cwd());
  lines.push(enabled
    ? "Topic recall: enabled (repository configuration only; Claude Code, Codex, Pi, Kiro and Cursor hook execution and delivery are not verified)."
    : "Topic recall: disabled (default off; enable with `fossel init --topic-recall` or `fossel init --agentic`).");
  const proposalCapture = repositoryConfigFlag(process.cwd(), "captureProposals");
  const proposalPolicyDenied = !policyAllowsProposals(writePolicy);
  const proposalPolicyNote = proposalPolicyDenied
    ? ` Blocked by write policy (${writePolicyState(writePolicy)}): the Stop hook will not queue proposals.`
    : "";
  lines.push((proposalCapture
    ? "Proposal capture: enabled (repository configuration only; Claude Code, Codex and Pi Stop hook and Cursor afterAgentResponse hook trust, execution and capture are not verified; Kiro receives bounded MCP-fallback reminders; review pending proposals in `fossel inspect`)."
    : "Proposal capture: disabled (default off; enable with `fossel init --capture-proposals` or `fossel init --agentic`).") + proposalPolicyNote);
  const decisionTraces = decisionTracesEnabled(process.cwd());
  lines.push(decisionTraces
    ? "Decision traces: enabled (repository configuration only; bounded local JSONL, no network; selection and emission are recorded, client delivery is not observed; view with `fossel traces show` and clear with `fossel traces clear`)."
    : "Decision traces: disabled (default off; enable with `fossel init --decision-traces`; bounded local JSONL only, no network, client delivery is not observed).");
  lines.push(describeWritePolicy(writePolicy));
  if (enabled) {
    const root = repositoryRoot(process.cwd());
    const repoHooks = root === process.cwd() ? hookConfigs : inspectHookConfigs({ cwd: root });
    for (const [client, label, event, missingNote] of [
      ["codex", "Codex", "UserPromptSubmit", "Inline TOML, plugin and system hooks are not inventoried."],
      ["claude", "Claude Code", "UserPromptSubmit", "`.claude/settings.local.json`, plugin, managed policy and system hooks are not inventoried."],
      ["pi", "Pi", "before_agent_start", "Project `.pi/extensions` load only after Pi project trust (/trust or --approve)."],
      ["kiro", "Kiro", "UserPromptSubmit", "Kiro CLI V3 loads workspace `.kiro/hooks/*.json` after workspace trust or global `~/.kiro/hooks/`."],
      ["cursor", "Cursor", "beforeSubmitPrompt", "Cursor beforeSubmitPrompt cannot inject context; recall is delivered on the next postToolUse/postToolUseFailure, and `.cursor/rules` or MCP tools remain explicit fallbacks."],
    ] as const) {
      const promptHooks = repoHooks.filter((config) => {
        const platform = config.eventPlatforms?.[event] ?? "all";
        return config.client === client && config.status !== "disabled" &&
          config.events?.includes(event) &&
          (platform === "all" || platform === (process.platform === "win32" ? "windows" : "non-windows"));
      });
      const hookLabel = client === "pi" ? "Pi before_agent_start extension handler" : `${label} ${event === "beforeSubmitPrompt" ? "beforeSubmitPrompt (queued recall)" : "UserPromptSubmit"} hook`;
      lines.push(promptHooks.length
        ? `${hookLabel} configured in ${[...new Set(promptHooks.map((config) => config.scope))].join(" and ")} standalone scope; trust, execution and delivery remain unverified.`
        : `No usable ${hookLabel} confirmed for this platform in inspected standalone files. From the repository root run \`fossel init --hooks --${client}\` if needed, then review and trust ${client === "pi" ? "the generated extension and Pi project trust" : client === "kiro" ? "the handlers in /hooks and Kiro workspace trust" : "/hooks"}. ${missingNote}`);
    }
  }

  lines.push(...PI_CAPABILITY_LINES);
  lines.push(...KIRO_CAPABILITY_LINES);
  lines.push(...CURSOR_CAPABILITY_LINES);
  lines.push(...gatherHandoffDiagnostics(db, process.cwd()));

  const totalRow = db
    .prepare("SELECT COUNT(*) AS count FROM memories")
    .get() as { count: number };
  lines.push(`Total memories across all repos: ${totalRow.count}`);

  if (resolved) {
    // Per-repo health metrics (read-only; each optional metric fails soft).
    const metrics = gatherHealthMetrics(db, resolved.canonical);
    lines.push(
      `Memories for ${resolved.canonical}: ${metrics.live} live, ${metrics.superseded} superseded.`,
    );
    if (metrics.stale !== null && metrics.live > 0) {
      const pct = Math.round((metrics.stale / metrics.live) * 100);
      lines.push(
        `Stale (never accessed, older than ${metrics.staleDays}d): ${metrics.stale}/${metrics.live} (${pct}%).`,
      );
    }
    const coverage: string[] = [];
    if (metrics.withEmbeddings !== null) coverage.push(`embeddings ${metrics.withEmbeddings}`);
    if (metrics.withEntities !== null) coverage.push(`entities ${metrics.withEntities}`);
    if (metrics.withFileRefs !== null) coverage.push(`file refs ${metrics.withFileRefs}`);
    if (coverage.length > 0 && metrics.live > 0) {
      lines.push(`Coverage of ${metrics.live} live: ${coverage.join(", ")}.`);
    }
  }

  return { ok, lines, duplicateClusters };
}

function runDoctor(options: { fix: boolean }): void {
  const report = gatherDoctorReport();
  console.log(report.lines.join("\n"));
  console.log("");

  if (!options.fix) {
    console.log(report.ok ? "Status: OK" : "Status: needs attention (see ⚠ lines above)");
    if (!report.ok) {
      process.exitCode = 1;
    }
    closeDb();
    return;
  }

  // Apply fixes.
  const db = getDb();
  let resolved: ReturnType<typeof resolveRepo>;
  try {
    resolved = resolveRepo(process.cwd(), db);
  } catch (error) {
    console.log(`Nothing was fixed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    closeDb();
    return;
  }

  // Auto-dedupe exact duplicates.
  const removed = dedupeExact(db, resolved.canonical);

  console.log("Applied fixes:");
  console.log(`  removed exact duplicates: ${removed}`);
  console.log("");
  console.log("Re-run `fossel doctor` to verify.");
  closeDb();
}

function parseFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function parseHookClients(args: string[]): HookClient[] | undefined {
  const clients: HookClient[] = [];
  if (args.includes("--claude")) clients.push("claude");
  if (args.includes("--cursor")) clients.push("cursor");
  if (args.includes("--kiro")) clients.push("kiro");
  if (args.includes("--codex")) clients.push("codex");
  if (args.includes("--pi")) clients.push("pi");
  return clients.length > 0 ? clients : undefined;
}

/** The options each subcommand accepts. `--help` and `-h` are accepted by all. */
const COMMAND_OPTIONS: Record<string, readonly string[]> = {
  init: [
    "--no-dedupe",
    "--no-mcp",
    "--hooks",
    "--global",
    "--claude",
    "--cursor",
    "--kiro",
    "--codex",
    "--pi",
    "--uninstall",
    "--capture-proposals",
    "--topic-recall",
    "--decision-traces",
    "--agentic",
  ],
  doctor: ["--fix"],
  stats: [],
  compact: ["--dry-run", "--purge-superseded"],
  explain: ["--topic-recall"],
  handoff: ["--goal", "--state", "--next", "--replace"],
  traces: [],
  inspect: [],
  hook: [],
  update: [],
};

/** Commands whose positional arguments are the query text, not mistakes. */
const QUERY_COMMANDS: readonly string[] = ["explain"];

/** Commands that take one positional argument (a query or hook event). */
const POSITIONAL_COMMANDS: readonly string[] = ["explain", "hook"];

/** Edit distance, used only to suggest a fix for a mistyped option. */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return row[b.length];
}

interface ParsedTracesArgs {
  action: "show" | "clear";
  all: boolean;
  limit: number;
  correlationId?: string;
  help: boolean;
}

type ParseTracesResult =
  | { ok: true; value: ParsedTracesArgs }
  | { ok: false; message: string };

function parseTracesArgs(args: string[]): ParseTracesResult {
  let action: "show" | "clear" | undefined;
  let all = false;
  let limit: number | undefined;
  let correlationId: string | undefined;
  let help = false;
  const usage =
    "traces accepts `show` or `clear` with --all; show also accepts --limit N and --correlation ID.";
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--all") {
      all = true;
      continue;
    }
    const valueOption =
      arg === "--limit" || arg.startsWith("--limit=")
        ? "limit"
        : arg === "--correlation" || arg.startsWith("--correlation=")
          ? "correlation"
          : null;
    if (valueOption) {
      const raw = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
      if (valueOption === "limit") {
        if (raw === undefined || !/^\d+$/.test(raw)) {
          return {
            ok: false,
            message: `--limit needs a positive integer (max ${DECISION_TRACE_MAX_LIMIT}).`,
          };
        }
        const value = Number(raw);
        if (!Number.isSafeInteger(value) || value < 1 || value > DECISION_TRACE_MAX_LIMIT) {
          return {
            ok: false,
            message: `--limit must be between 1 and ${DECISION_TRACE_MAX_LIMIT}.`,
          };
        }
        limit = value;
      } else {
        if (raw === undefined || !/^[0-9a-f]{12}$/.test(raw)) {
          return {
            ok: false,
            message: "--correlation needs a 12-character lowercase hex correlation id.",
          };
        }
        correlationId = raw;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, message: `Unknown option for traces: ${arg}. ${usage}` };
    }
    if (!action) {
      if (arg === "show" || arg === "clear") {
        action = arg;
        continue;
      }
      return {
        ok: false,
        message: `Unknown traces action: ${arg}. Use \`fossel traces show\` or \`fossel traces clear\`.`,
      };
    }
    return { ok: false, message: `Unexpected argument for traces: ${arg}` };
  }
  const resolved = action ?? "show";
  if (resolved === "clear" && (limit !== undefined || correlationId !== undefined)) {
    return { ok: false, message: "--limit and --correlation apply to `traces show` only." };
  }
  return {
    ok: true,
    value: {
      action: resolved,
      all,
      limit: limit ?? DECISION_TRACE_DEFAULT_LIMIT,
      ...(correlationId ? { correlationId } : {}),
      help,
    },
  };
}

export type ArgCheck =
  | { ok: true; help: boolean }
  | { ok: false; message: string };

/**
 * Check a subcommand's arguments against the options it accepts.
 *
 * Every argument must be a known option. A misspelled one used to be ignored
 * silently, which is dangerous for `init --no-dedupe`: the typo `--no-dedup`
 * ran the deduplication the flag exists to prevent. `--help` / `-h` are
 * recognized so that `fossel init --help` prints usage instead of running init.
 */
export function checkCommandArgs(command: string, args: string[]): ArgCheck {
  if (command === "handoff") {
    // Option values are free text, so the generic positional check does not apply.
    const parsed = parseHandoffArgs(args);
    return parsed.ok ? { ok: true, help: parsed.help } : { ok: false, message: parsed.message };
  }
  if (command === "traces") {
    // show/clear option values are validated before any local trace storage is touched.
    const parsed = parseTracesArgs(args);
    return parsed.ok ? { ok: true, help: parsed.value.help } : { ok: false, message: parsed.message };
  }
  if (command === "inspect" && args[0] === "legacy") {
    // The inspector parses and validates the rest of a `legacy` command itself.
    return { ok: true, help: false };
  }
  const allowed = Object.hasOwn(COMMAND_OPTIONS, command) ? COMMAND_OPTIONS[command] : [];
  let help = false;
  let words = 0;
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (allowed.includes(arg)) {
      continue;
    }
    if (!arg.startsWith("-")) {
      if (POSITIONAL_COMMANDS.includes(command)) {
        words += 1;
        continue;
      }
      return { ok: false, message: `Unexpected argument for ${command}: ${arg}` };
    }
    const close = allowed
      .filter((option) => editDistance(arg, option) <= 2)
      .sort((a, b) => editDistance(arg, a) - editDistance(arg, b))[0];
    const hint = close ? ` (did you mean ${close}?)` : "";
    const accepts =
      allowed.length === 0 ? `${command} takes no options` : `${command} accepts ${allowed.join(", ")}`;
    return { ok: false, message: `Unknown option for ${command}: ${arg}${hint}. ${accepts}.` };
  }
  if (command === "hook") {
    if (words === 0 && !help) {
      return {
        ok: false,
        message: "hook needs an event, e.g. fossel hook SessionStart",
      };
    }
    if (words > 1) {
      return { ok: false, message: "hook takes exactly one event." };
    }
    if (words === 1 && !help) {
      const event = args.find((arg) => !arg.startsWith("-"));
      if (event !== undefined && !isSupportedHookEvent(event)) {
        return { ok: false, message: `Unknown hook event: ${event}` };
      }
    }
  }
  if (command === "init") {
    const has = (flag: string) => args.includes(flag);
    if (has("--global") && has("--no-mcp") && !has("--hooks")) {
      return { ok: false, message: "--global with --no-mcp requires --hooks." };
    }
    if (has("--codex") && !has("--hooks")) {
      return { ok: false, message: "--codex requires --hooks." };
    }
    if (has("--pi") && !has("--hooks")) {
      return { ok: false, message: "--pi requires --hooks." };
    }
    if (has("--uninstall")) {
      if (!has("--hooks") || !has("--pi")) {
        return { ok: false, message: "--uninstall requires --hooks --pi." };
      }
      const otherClients = ["--claude", "--cursor", "--kiro", "--codex"].filter(has);
      if (otherClients.length > 0) {
        return { ok: false, message: "--uninstall currently supports --pi only." };
      }
    }
    const clientFlags = ["--claude", "--cursor", "--kiro", "--pi"];
    if (clientFlags.some(has) && !has("--hooks")) {
      return {
        ok: false,
        message: "--claude, --cursor, --kiro and --pi require --hooks.",
      };
    }
  }
  if (QUERY_COMMANDS.includes(command) && words === 0 && !help) {
    return { ok: false, message: `${command} needs a query, e.g. fossel ${command} "how do we deploy"` };
  }
  return { ok: true, help };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Read-only summary of what Fossel holds for the current repo. Never writes to
 * memories; opening the db only runs pending migrations, the same as every
 * other command.
 */
export function gatherStatsLines(cwd: string): string[] {
  const dbPath = resolveDbPath();
  initDb(dbPath);
  const db = getDb();
  const resolved = resolveRepo(cwd, db);
  const metrics = gatherHealthMetrics(db, resolved.canonical);
  const stats = gatherRepoStats(db, resolved.canonical, cwd);

  // WAL mode keeps recent writes in the -wal file, so count it too.
  let dbBytes = 0;
  for (const path of [dbPath, `${dbPath}-wal`]) {
    try {
      dbBytes += statSync(path).size;
    } catch {
      // A missing -wal file is normal after a checkpoint.
    }
  }

  const lines = [
    `Repo: ${resolved.canonical}`,
    `DB: ${dbPath} (${formatBytes(dbBytes)})`,
    "",
    `Memories: ${metrics.live} live, ${metrics.superseded} superseded, ${stats.pinned} pinned`,
  ];

  const types = Object.entries(stats.byType).filter(([, count]) => count > 0);
  if (types.length > 0) {
    lines.push(`By type: ${types.map(([type, count]) => `${type} ${count}`).join(", ")}`);
  }

  if (metrics.stale !== null) {
    lines.push(
      `Stale (never accessed, older than ${metrics.staleDays}d): ${metrics.stale}`,
    );
  }
  lines.push(`Code drift (referenced file changed since written): ${stats.drifted}`);

  if (stats.topTags.length > 0) {
    lines.push(
      `Top tags: ${stats.topTags.map((row) => `${row.tag} (${row.count})`).join(", ")}`,
    );
  }
  if (stats.topEntities && stats.topEntities.length > 0) {
    lines.push(
      `Top entities: ${stats.topEntities
        .map((row) => `${row.entity} [${row.kind}] (${row.count})`)
        .join(", ")}`,
    );
  }

  return lines;
}

function runStats(): void {
  console.log(gatherStatsLines(process.cwd()).join("\n"));
  closeDb();
}

function runCompact(options: { dryRun: boolean; purgeSuperseded: boolean }): void {
  initDb(resolveDbPath());
  console.log(formatCompactReport(compactMemories(getDb(), options)).join("\n"));
  closeDb();
}

function runExplain(query: string): void {
  initDb(resolveDbPath());
  const db = getDb();
  const resolved = resolveRepo(process.cwd(), db);
  console.log(formatExplainReport(explainQuery(db, resolved.canonical, query)).join("\n"));
  closeDb();
}

function runTopicRecallExplain(prompt: string): void {
  const path = resolveDbPath();
  const source = existsSync(path) ? new Database(path, { readonly: true, fileMustExist: true }) : undefined;
  try {
    console.log(formatTopicRecallPreview(previewTopicRecall(source, process.cwd(), prompt)).join("\n"));
  } finally {
    source?.close();
  }
}

/** `fossel handoff save|show|clear`: one working-state handoff per local repository. */
function runHandoff(args: string[]): void {
  const parsed = parseHandoffArgs(args);
  if (!parsed.ok || !parsed.action) return;
  const fail = (message: string): void => {
    console.error(message);
    process.exitCode = 1;
  };
  // Validate and resolve the identity before opening storage.
  const fields = parsed.action === "save" ? validateHandoffFields(parsed.fields) : null;
  if (fields && !fields.ok) return fail(fields.message);
  // Identity and label come from the actual cwd: inherited GIT_DIR-style
  // overrides must not point show, replace or clear at another checkout.
  const gitEnv = gitDiscoveryEnv();
  const located = handoffScope(process.cwd(), gitEnv);
  if (!located.ok) return fail(located.message);
  const { scope } = located;

  initDb(resolveDbPath());
  try {
    const db = getDb();
    const label = terminalSafe(resolveRepo(process.cwd(), db, { gitEnv }).displayName);
    const now = Math.floor(Date.now() / 1000);
    if (parsed.action === "show") {
      const handoff = getHandoff(db, scope.key);
      const ageLimit = startupHandoffAgeLimit(process.cwd());
      const staleHours = ageLimit.status === "valid" ? ageLimit.hours : undefined;
      console.log(handoff
        ? formatHandoff(handoff, label, scope, now, { staleHours }).join("\n")
        : `No active handoff for ${label}.\nScope: ${scopeLabel(scope)}`);
    } else if (parsed.action === "clear") {
      const removed = clearHandoff(db, scope.key);
      console.log(removed
        ? `Cleared the handoff for ${label} (updated ${formatAge(removed.updatedAt, now)}).`
        : `No active handoff for ${label}.`);
    } else if (fields?.ok) {
      const result = saveHandoff(db, scope.key, label, fields.fields, { replace: parsed.replace, now });
      if (result.status === "exists") {
        return fail(
          `A handoff already exists for ${label} (updated ${formatAge(result.existing.updatedAt, now)}). ` +
            "Re-run with --replace to overwrite it, or run `fossel handoff clear`. Nothing was changed.",
        );
      }
      console.log(result.status === "replaced"
        ? `Replaced the handoff for ${label} (previous one updated ${formatAge(result.previous.updatedAt, now)}).`
        : `Saved the handoff for ${label}.`);
      console.log(formatHandoff(result.handoff, label, scope, now).join("\n"));
    }
  } finally {
    closeDb();
  }
}

/** `fossel traces show|clear`: bounded local decision traces, repository-scoped by default. */
function runTraces(args: string[]): void {
  const parsed = parseTracesArgs(args);
  if (!parsed.ok || parsed.value.help) return;
  const { action, all, limit, correlationId } = parsed.value;
  const repoId = all ? undefined : traceRepoId(process.cwd());
  if (action === "show") {
    const events = readDecisionTraces({
      ...(repoId ? { repoId } : {}),
      ...(correlationId ? { correlationId } : {}),
      limit,
    });
    console.log(formatDecisionTraces(events, { repoScoped: Boolean(repoId) }).join("\n"));
    return;
  }
  const result = clearDecisionTraces({ ...(repoId ? { repoId } : {}), all });
  if (!result.ok) {
    console.error(
      "Failed to clear decision traces: trace storage is unavailable or not safely writable.",
    );
    process.exitCode = 1;
    return;
  }
  const noun = result.removed === 1 ? "event" : "events";
  console.log(all
    ? `Cleared ${result.removed} decision trace ${noun} (${result.remaining} remaining).`
    : `Cleared ${result.removed} decision trace ${noun} for this repository (${result.remaining} remaining for other repositories).`);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    return "";
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * `fossel hook <event>`: read the client's JSON payload, run the gated recall
 * or Stop check, and print the client-specific response. Failures exit 0 with
 * no action; Codex receives JSON {} while other clients receive no output.
 */
async function runHookCommand(eventArg: string): Promise<void> {
  const codex = isCodexHookArg(eventArg);
  let output: string | null = codex ? "{}" : null;
  try {
    const raw = await readStdin();
    const payload = parseHookPayload(raw);
    // Reject unusable input before opening the DB. Active Stop exits before
    // storage unless an opt-in Stop proposal or handoff candidate is present.
    if (!payload || (codex && !validCodexHookPayload(eventArg, payload))) {
      return;
    }
    // Cursor afterAgentResponse fires on every assistant message; without an
    // opt-in capture candidate it must not open storage or write state.
    if (
      isCursorAssistantResponseHook(eventArg, payload) &&
      !hasCapturableAssistantResponse(eventArg, payload)
    ) {
      return;
    }
    if (
      isStopHookActive(payload) &&
      !hasCapturableStopProposal(eventArg, payload) &&
      !hasCapturableStopHandoff(eventArg, payload)
    ) {
      return;
    }
    if (isCursorStopHook(eventArg, payload) && !hasCursorStopCapture(eventArg, payload)) {
      // Default-off and non-reminder Cursor Stops may still settle a pending
      // follow-up marker, but never need the database.
      output = runHook({ eventArg, payload });
      return;
    }
    initDb(resolveDbPath());
    output = runHook({ eventArg, payload, db: getDb() });
  } catch {
    // Fail open; Codex Stop requires JSON even on a no-action path.
  } finally {
    if (output) process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
  }
}

/**
 * Interactive inspector. The same loop serves a terminal and piped input: the
 * prompt and colour appear only on a TTY, and every command is handled by
 * `runInspectorCommand`, which is tested without a terminal.
 */
async function runInspect(args: string[] = []): Promise<void> {
  initDb(resolveDbPath());
  const db = getDb();
  let scope: string | null = null;
  try {
    const resolved = resolveRepo(process.cwd(), db);
    const known = db
      .prepare(
        "SELECT 1 FROM memories WHERE repo = ? UNION ALL SELECT 1 FROM memory_proposals WHERE repo = ? LIMIT 1",
      )
      .get(resolved.canonical, resolved.canonical);
    scope = known ? resolved.canonical : null;
  } catch {
    // Identity unverified: the inspector still opens, across all repositories.
  }
  const state = createInspectorState(scope);

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const color = interactive && !process.env.NO_COLOR;
  const print = (lines: string[]): void => {
    if (lines.length > 0) console.log(lines.join("\n"));
  };

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive });
  const prompt = (): void => {
    if (!interactive) return;
    rl.setPrompt(
      state.pendingDelete !== null || state.pendingProposal !== null ||
      state.pendingSupersede !== null || state.pendingRetire !== null ||
      state.pendingAdopt !== null
        ? "confirm [y/N]> "
        : "fossel> ",
    );
    rl.prompt();
  };

  print(inspectorBanner(db, state));
  // `fossel inspect legacy ...` runs that command first, then keeps reading
  // lines, so a confirmation can follow on the terminal or on piped input.
  if (args.length > 0) {
    // Keep shell argument boundaries: a key such as "My Project" stays one word.
    // Quote any word the inspector's splitter would change (whitespace, quote,
    // backslash), escaping backslashes first so the round trip is exact.
    const line = args
      .map((arg) => (/[\s"\\]/.test(arg) ? `"${arg.replace(/[\\"]/g, "\\$&")}"` : arg))
      .join(" ");
    print(runInspectorCommand(db, state, line, { color, workspace: process.cwd() }).lines);
  }
  prompt();
  for await (const line of rl) {
    const result = runInspectorCommand(db, state, line, {
      color,
      workspace: process.cwd(),
    });
    print(result.lines);
    if (result.quit) break;
    prompt();
  }
  print(finishInspector(state));
  rl.close();
  closeDb();
}

const USAGE =
  'Usage: fossel [init [--no-dedupe] [--no-mcp] [--hooks] [--global] [--claude] [--cursor] [--kiro] [--codex] [--pi] [--uninstall] [--capture-proposals] [--topic-recall] [--decision-traces] [--agentic] | doctor [--fix] | stats | compact [--dry-run] [--purge-superseded] | explain [--topic-recall] "<query>" | handoff save --goal "<text>" --state "<text>" --next "<text>" [--replace] | handoff show | handoff clear | traces show [--all] [--limit N] [--correlation ID] | traces clear [--all] | hook <event> | inspect [legacy [show|adopt] <key> [--ids 1,4] [--dry-run]] | update]';

async function main(): Promise<void> {
  const command = process.argv[2];

  if (command === "--help" || command === "-h") {
    console.log(USAGE);
    return;
  }

  if (command === "--version" || command === "-v") {
    console.log(getVersion());
    return;
  }

  if (!command) {
    const { startServer } = await import("./index.js");
    await startServer();
    return;
  }

  // Own-property check: `in` would also match "constructor" and "toString".
  if (Object.hasOwn(COMMAND_OPTIONS, command)) {
    const args = process.argv.slice(3);
    // Validate before anything runs, so a typo cannot reach the database.
    const check = checkCommandArgs(command, args);
    if (!check.ok) {
      console.error(command === "explain" && parseFlag(args, "topic-recall")
        ? "Invalid topic-recall explain arguments. Provide a prompt and use only --topic-recall or --help."
        : check.message);
      console.error(USAGE);
      process.exit(1);
    }
    if (check.help) {
      console.log(USAGE);
      return;
    }

    if (command === "init") {
      // init auto-dedupes exact duplicates by default; pass --no-dedupe to skip.
      runInit({
        autoDedupe: !parseFlag(args, "no-dedupe"),
        mcp: !parseFlag(args, "no-mcp"),
        hooks: parseFlag(args, "hooks"),
        global: parseFlag(args, "global"),
        clients: parseHookClients(args),
        captureProposals: parseFlag(args, "capture-proposals"),
        topicRecall: parseFlag(args, "topic-recall"),
        decisionTraces: parseFlag(args, "decision-traces"),
        agentic: parseFlag(args, "agentic"),
        uninstall: parseFlag(args, "uninstall"),
      });
    } else if (command === "doctor") {
      runDoctor({ fix: parseFlag(args, "fix") });
    } else if (command === "compact") {
      runCompact({
        dryRun: parseFlag(args, "dry-run"),
        purgeSuperseded: parseFlag(args, "purge-superseded"),
      });
    } else if (command === "inspect") {
      await runInspect(args);
    } else if (command === "explain") {
      if (parseFlag(args, "topic-recall")) {
        runTopicRecallExplain(args.filter((arg) => arg !== "--topic-recall" && arg !== "--help" && arg !== "-h").join(" "));
        return;
      }
      runExplain(args.filter((arg) => arg !== "--help" && arg !== "-h").join(" "));
    } else if (command === "handoff") {
      runHandoff(args);
    } else if (command === "traces") {
      runTraces(args);
    } else if (command === "hook") {
      // Hook output is the client's context; the SessionStart hook adds the
      // notice there itself, so it must not be printed here as well.
      await runHookCommand(args[0]);
      return;
    } else if (command === "update") {
      process.exitCode = runUpdate();
      return;
    } else {
      runStats();
    }
    // Commands a person runs in a terminal end with the once-per-upgrade
    // notice. stderr keeps scripted stdout (and doctor's exit code) unchanged.
    const notice = takeUpdateNotice();
    if (notice) {
      console.error(`\n${notice}`);
    }
    return;
  }

  console.error(`Unknown command: ${command}`);
  console.error(USAGE);
  process.exit(1);
}

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const __filename = fileURLToPath(import.meta.url);
const isDirectEntry =
  process.argv[1] && resolve(process.argv[1]) === __filename;

if (isDirectEntry) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Fossel command failed: ${message}`);
    process.exit(1);
  });
}

export { runDoctor, runInit, runHookCommand, writeInvocationHint, installHookConfigs };
