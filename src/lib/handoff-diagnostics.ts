import type Database from "better-sqlite3";
import { join } from "node:path";
import { readConfigFile } from "./config-inspection.js";
import { inspectHookConfigs } from "./hook-config.js";
import {
  getHandoff,
  handoffScope,
  isHandoffStale,
  scopeLabel,
  startupHandoffAgeLimit,
  startupHandoffEnabled,
  STARTUP_HANDOFF_CONFIG_KEY,
} from "./handoff.js";
import { CAPTURE_HANDOFFS_CONFIG_KEY, handoffCaptureEnabled } from "./handoff-capture.js";
import { PROPOSAL_CAPTURE_CONFIG_RELATIVE_PATH, repositoryRoot } from "./proposal-capture.js";
import { formatAge } from "./source-agent.js";
import {
  policyAllowsHandoffWrites,
  resolveWritePolicy,
} from "./write-policy.js";

export function gatherHandoffDiagnostics(
  db: Database.Database,
  cwd: string,
  now: number = Math.floor(Date.now() / 1000),
): string[] {
  const root = repositoryRoot(cwd);
  const file = readConfigFile(join(root, PROPOSAL_CAPTURE_CONFIG_RELATIVE_PATH));
  let configProblem: string | undefined;
  let captureProblem: string | undefined;
  if (file.status !== "read" && file.status !== "missing") {
    configProblem = "repository config is unreadable or exceeds the inspection limit";
    captureProblem = configProblem;
  } else if (file.status === "read") {
    try {
      const value: unknown = JSON.parse(file.text!);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        configProblem = "repository config must be a JSON object";
        captureProblem = configProblem;
      } else {
        const config = value as Record<string, unknown>;
        if (Object.hasOwn(config, STARTUP_HANDOFF_CONFIG_KEY) &&
          typeof config[STARTUP_HANDOFF_CONFIG_KEY] !== "boolean") {
          configProblem = "startupHandoff must be the literal boolean true to enable delivery";
        }
        if (Object.hasOwn(config, CAPTURE_HANDOFFS_CONFIG_KEY) &&
          typeof config[CAPTURE_HANDOFFS_CONFIG_KEY] !== "boolean") {
          captureProblem = "captureHandoffs must be the literal boolean true to enable capture";
        }
      }
    } catch {
      configProblem = "repository config is invalid JSON";
      captureProblem = configProblem;
    }
  }
  const enabled = startupHandoffEnabled(cwd);
  const limit = startupHandoffAgeLimit(cwd);
  const lines = [configProblem
    ? `Startup handoff: unavailable (${configProblem}; automatic delivery is off). Check the repository-root .fossel/config.json.`
    : enabled
      ? "Startup handoff: enabled (repository configuration only)."
      : "Startup handoff: disabled (default off; set startupHandoff: true in the repository-root .fossel/config.json)."];
  lines.push(limit.status === "valid"
    ? `Startup handoff freshness: ${limit.hours} hours (inclusive cutoff, using saved update time).`
    : limit.status === "invalid"
      ? `Startup handoff freshness: invalid setting. ${limit.warning}`
      : "Startup handoff freshness: no age limit configured.");

  const located = handoffScope(cwd);
  if (!located.ok) {
    lines.push("Handoff in current scope: unavailable (physical repository identity could not be verified). Check Git availability and repository ownership from this directory; no scope is guessed.");
    lines.push("Startup handoff eligibility: unavailable (unverifiable physical scope).");
  } else {
    lines.push(`Handoff scope: ${scopeLabel(located.scope)}`);
    try {
      const handoff = getHandoff(db, located.scope.key);
      lines.push(handoff
        ? `Handoff in current scope: saved (updated ${new Date(handoff.updatedAt * 1000).toISOString()}, ${formatAge(handoff.updatedAt, now)}). Full text: \`fossel handoff show\`.`
        : 'Handoff in current scope: missing. Save with `fossel handoff save --goal "<text>" --state "<text>" --next "<text>"` from this repository.');
      lines.push(configProblem || (enabled && limit.status === "invalid")
        ? "Startup handoff eligibility: unavailable (invalid or unreadable setting; automatic delivery suppressed)."
        : !enabled
          ? "Startup handoff eligibility: disabled (saved handoffs remain explicitly readable)."
          : !handoff
            ? "Startup handoff eligibility: missing (no handoff for this physical scope)."
            : limit.status === "valid" && isHandoffStale(handoff, limit.hours, now)
              ? "Startup handoff eligibility: stale (not delivered automatically; inspect with `fossel handoff show`, then save --replace if the task is still current)."
              : "Startup handoff eligibility: eligible for a fresh Codex SessionStart, Claude Code SessionStart, Pi session_start, Kiro SessionStart or Cursor sessionStart (not proof of delivery). Resume/compact/reload with saved session state do not inject again; Kiro resume does not fire SessionStart in verified CLI 3.14.");
    } catch {
      lines.push("Handoff in current scope: unavailable (saved handoff could not be inspected). Check `fossel handoff show` and the DB path above.");
      lines.push("Startup handoff eligibility: unavailable (saved handoff lookup failed).");
    }
  }

  const hookConfigs = inspectHookConfigs({ cwd: root });
  const writePolicy = resolveWritePolicy(cwd);
  if (captureProblem) {
    lines.push(`Handoff capture: unavailable (${captureProblem}; automatic capture is off).`);
  } else if (!handoffCaptureEnabled(cwd)) {
    lines.push(`Handoff capture: disabled (default off; set ${CAPTURE_HANDOFFS_CONFIG_KEY}: true in the repository-root .fossel/config.json).`);
  } else if (!policyAllowsHandoffWrites(writePolicy)) {
    const policyProblem = writePolicy.status === "invalid"
      ? `invalid repository writePolicy: ${writePolicy.reason}`
      : `writePolicy is "${writePolicy.policy}"`;
    lines.push(`Handoff capture: blocked by write policy (${policyProblem}; hook handoff writes require writePolicy "direct"). Local \`fossel handoff\` CLI commands remain available.`);
  } else {
    const stopHooks = hookConfigs.filter((config) => {
      const event = config.client === "pi" ? "agent_before_settle" : config.client === "cursor" ? "afterAgentResponse" : "Stop";
      const platform = config.eventPlatforms?.[event] ?? "all";
      return (config.client === "claude" || config.client === "codex" || config.client === "pi" || config.client === "cursor") &&
        config.status !== "disabled" && config.events?.includes(event) &&
        (platform === "all" || platform === (process.platform === "win32" ? "windows" : "non-windows"));
    });
    lines.push(stopHooks.length
      ? `Handoff capture: enabled (repository configuration only; Claude Code and Codex Stop hooks${stopHooks.some((config) => config.client === "cursor") ? ", the Cursor afterAgentResponse hook" : ""}${stopHooks.some((config) => config.client === "pi") ? " and the Pi agent_before_settle extension handler" : ""} configured in ${[...new Set(stopHooks.map((config) => config.scope))].join(" and ")} scope; trust, execution and capture remain unverified).`
      : "Handoff capture: enabled (repository configuration only), but no usable Claude Code or Codex Stop hook, Cursor afterAgentResponse hook or Pi agent_before_settle extension handler was confirmed for this platform in inspected standalone files. From the repository root run `fossel init --hooks` (and `--cursor` for Cursor, `--codex` for Codex or `--pi` for Pi) if needed. Inline TOML, plugin and system hooks are not inventoried.");
  }

  for (const [client, label, event, missingNote] of [
    ["codex", "Codex", "SessionStart", "Inline TOML, plugin and system hooks are not inventoried."],
    ["claude", "Claude Code", "SessionStart", "`.claude/settings.local.json`, plugin, managed policy and system hooks are not inventoried."],
    ["pi", "Pi", "session_start", "Project `.pi/extensions` load only after Pi project trust (/trust or --approve)."],
    ["kiro", "Kiro", "SessionStart", "Kiro CLI V3 loads workspace `.kiro/hooks/*.json` after workspace trust or global `~/.kiro/hooks/`."],
    ["cursor", "Cursor", "sessionStart", "Project `.cursor/hooks.json`; Cursor hook trust and event output are not verified by doctor."],
  ] as const) {
    const hooks = hookConfigs.filter((config) => {
      const platform = config.eventPlatforms?.[event] ?? "all";
      return config.client === client && config.status !== "disabled" &&
        config.events?.includes(event) &&
        (platform === "all" || platform === (process.platform === "win32" ? "windows" : "non-windows"));
    });
    const handlerLabel = client === "pi"
      ? "Pi session_start extension handler"
      : client === "cursor"
        ? "Cursor sessionStart hook"
        : `${label} SessionStart hook`;
    lines.push(hooks.length
      ? `${handlerLabel} configured in ${[...new Set(hooks.map((config) => config.scope))].join(" and ")} standalone scope; trust, execution and delivery remain unverified. Check ${client === "pi" ? "the generated extension and Pi project trust" : client === "kiro" ? "Kiro /hooks and workspace trust" : "/hooks and client event output"}; doctor does not run handlers.`
      : `No usable ${handlerLabel} confirmed for this platform in inspected standalone files. From the repository root run \`fossel init --hooks --${client}\` if needed, then review and trust ${client === "pi" ? "the generated extension and Pi project trust" : client === "kiro" ? "the handlers in /hooks and Kiro workspace trust" : "/hooks"}. ${missingNote}`);
  }
  return lines;
}
