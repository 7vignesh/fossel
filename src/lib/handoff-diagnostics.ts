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
              : "Startup handoff eligibility: eligible for a fresh Codex SessionStart or Claude Code SessionStart (not proof of delivery). Resume/compact with saved session state do not inject again.");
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
      const platform = config.eventPlatforms?.Stop ?? "all";
      return (config.client === "claude" || config.client === "codex") && config.status !== "disabled" &&
        config.events?.includes("Stop") &&
        (platform === "all" || platform === (process.platform === "win32" ? "windows" : "non-windows"));
    });
    lines.push(stopHooks.length
      ? `Handoff capture: enabled (repository configuration only; Claude Code and Codex Stop hooks configured in ${[...new Set(stopHooks.map((config) => config.scope))].join(" and ")} scope; trust, execution and capture remain unverified).`
      : "Handoff capture: enabled (repository configuration only), but no usable Claude Code or Codex Stop hook was confirmed for this platform in inspected standalone files. From the repository root run `fossel init --hooks` (and `--codex` for Codex) if needed. Inline TOML, plugin and system hooks are not inventoried.");
  }

  for (const [client, label, missingNote] of [
    ["codex", "Codex", "Inline TOML, plugin and system hooks are not inventoried."],
    ["claude", "Claude Code", "`.claude/settings.local.json`, plugin, managed policy and system hooks are not inventoried."],
  ] as const) {
    const hooks = hookConfigs.filter((config) => {
      const platform = config.eventPlatforms?.SessionStart ?? "all";
      return config.client === client && config.status !== "disabled" &&
        config.events?.includes("SessionStart") &&
        (platform === "all" || platform === (process.platform === "win32" ? "windows" : "non-windows"));
    });
    lines.push(hooks.length
      ? `${label} SessionStart hook configured in ${[...new Set(hooks.map((config) => config.scope))].join(" and ")} standalone scope; trust, execution and delivery remain unverified. Check /hooks and client event output; doctor does not run handlers.`
      : `No usable ${label} SessionStart hook confirmed for this platform in inspected standalone files. From the repository root run \`fossel init --hooks --${client}\` if needed, then review and trust /hooks. ${missingNote}`);
  }
  return lines;
}
