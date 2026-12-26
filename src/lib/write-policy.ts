import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readConfigFile } from "./config-inspection.js";

export const WRITE_POLICY_CONFIG_KEY = "writePolicy";
export const WRITE_POLICY_CONFIG_RELATIVE_PATH = ".fossel/config.json";
export const WRITE_POLICIES = ["direct", "reviewed", "read-only"] as const;

export type WritePolicy = (typeof WRITE_POLICIES)[number];
export type WritePolicyState = WritePolicy | "invalid";

export type WritePolicyResolution =
  | { status: "ok"; policy: WritePolicy; configured: boolean; path: string }
  | { status: "invalid"; reason: string; path: string };

/** direct: current behavior. reviewed: only pending proposals. read-only: no writes. */
export function resolveWritePolicy(cwd: string): WritePolicyResolution {
  const path = join(repositoryConfigRoot(cwd), WRITE_POLICY_CONFIG_RELATIVE_PATH);
  const file = readConfigFile(path);
  if (file.status === "missing") {
    return { status: "ok", policy: "direct", configured: false, path };
  }
  if (file.status !== "read" || file.text === undefined) {
    return {
      status: "invalid",
      reason: file.reason ?? "repository config could not be read",
      path,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(file.text);
  } catch {
    return { status: "invalid", reason: "repository config is not valid JSON", path };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", reason: "repository config must be a JSON object", path };
  }
  if (!Object.hasOwn(parsed, WRITE_POLICY_CONFIG_KEY)) {
    return { status: "ok", policy: "direct", configured: false, path };
  }
  const raw = (parsed as Record<string, unknown>)[WRITE_POLICY_CONFIG_KEY];
  if (typeof raw === "string" && (WRITE_POLICIES as readonly string[]).includes(raw)) {
    return { status: "ok", policy: raw as WritePolicy, configured: true, path };
  }
  return {
    status: "invalid",
    reason: `${WRITE_POLICY_CONFIG_KEY} must be one of ${WRITE_POLICIES.map((value) => `"${value}"`).join(", ")}`,
    path,
  };
}

/** Same root discovery as the repository config opt-ins: Git top-level, else the directory. */
function repositoryConfigRoot(cwd: string): string {
  try {
    lstatSync(join(cwd, ".git"));
    return cwd;
  } catch {
    try {
      const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const root = result.status === 0 ? result.stdout.trim() : "";
      if (root) return root;
    } catch {
      // Fall through to the validated directory for non-Git workspaces.
    }
    return cwd;
  }
}

export function writePolicyState(resolution: WritePolicyResolution): WritePolicyState {
  return resolution.status === "ok" ? resolution.policy : "invalid";
}

export function policyAllowsDirectWrites(resolution: WritePolicyResolution): boolean {
  return resolution.status === "ok" && resolution.policy === "direct";
}

export function policyAllowsProposals(resolution: WritePolicyResolution): boolean {
  return (
    resolution.status === "ok" &&
    (resolution.policy === "direct" || resolution.policy === "reviewed")
  );
}

export function policyAllowsHandoffWrites(resolution: WritePolicyResolution): boolean {
  return policyAllowsDirectWrites(resolution);
}

/** Automatic alias and access-count bookkeeping is suppressed outside direct policy. */
export function policyAllowsBookkeeping(resolution: WritePolicyResolution): boolean {
  return policyAllowsDirectWrites(resolution);
}

export type WriteAction = "direct" | "proposal" | "handoff" | "maintenance";

function invalidDenial(resolution: Extract<WritePolicyResolution, { status: "invalid" }>): string {
  return `Repository write policy configuration is invalid (${resolution.reason}); all MCP writes are refused until the user fixes .fossel/config.json.`;
}

export function writePolicyDenial(
  resolution: WritePolicyResolution,
  action: WriteAction,
  tool?: string,
): string | null {
  const subject = tool ? `\`${tool}\` ` : "";
  if (action === "proposal") {
    if (policyAllowsProposals(resolution)) return null;
    if (resolution.status === "invalid") return invalidDenial(resolution);
    return `Write policy "read-only" is active for this repository; ${subject}proposal writes are refused. Only read tools are available; the user can change state with the local \`fossel\` CLI.`;
  }
  if (action === "handoff") {
    if (policyAllowsDirectWrites(resolution)) return null;
    if (resolution.status === "invalid") return invalidDenial(resolution);
    if (resolution.policy === "reviewed") {
      return `Write policy "reviewed" is active for this repository; ${subject}direct handoff writes are refused. Handoffs are managed with the user's local \`fossel handoff\` CLI.`;
    }
    return `Write policy "read-only" is active for this repository; ${subject}writes are refused. Only read tools are available; the user can change state with the local \`fossel\` CLI.`;
  }
  if (policyAllowsDirectWrites(resolution)) return null;
  if (resolution.status === "invalid") return invalidDenial(resolution);
  if (resolution.policy === "reviewed") {
    return `Write policy "reviewed" is active for this repository; ${subject}direct writes are refused. Queue durable knowledge or corrections for explicit review with \`propose_memory\` (when available); proposals stay pending until the user approves them in \`fossel inspect\`.`;
  }
  return `Write policy "read-only" is active for this repository; ${subject}write operations are refused. Only read tools are available; the user can change state with the local \`fossel\` CLI.`;
}

/** Short, truthful note for tool descriptions and guidance; empty in direct mode. */
export function writePolicyToolNote(
  resolution: WritePolicyResolution,
  action: WriteAction,
): string {
  if (action === "proposal") {
    if (policyAllowsProposals(resolution)) return "";
    return resolution.status === "invalid"
      ? "This repository's writePolicy configuration is invalid, so this tool refuses all writes until it is fixed."
      : 'This repository\'s writePolicy is "read-only", so this tool refuses proposal writes.';
  }
  if (action === "handoff") {
    if (policyAllowsDirectWrites(resolution)) return "";
    return resolution.status === "invalid"
      ? "This repository's writePolicy configuration is invalid, so this tool refuses all writes until it is fixed."
      : `This repository's writePolicy is "${resolution.policy}", so this tool refuses handoff writes; the user's \`fossel handoff\` CLI remains available.`;
  }
  if (policyAllowsDirectWrites(resolution)) return "";
  if (resolution.status === "invalid") {
    return "This repository's writePolicy configuration is invalid, so this tool refuses all writes until it is fixed.";
  }
  if (action === "maintenance") {
    return `This repository's writePolicy is "${resolution.policy}", so apply=true is refused (dry-run analysis remains available).`;
  }
  return resolution.policy === "reviewed"
    ? 'This repository\'s writePolicy is "reviewed", so this tool refuses direct writes; use `propose_memory` for pending review when available.'
    : 'This repository\'s writePolicy is "read-only", so this tool refuses all writes.';
}

/** Doctor line for the repository write policy; configuration is not proof of execution. */
export function describeWritePolicy(resolution: WritePolicyResolution): string {
  if (resolution.status === "invalid") {
    return `Write policy: unavailable (repository writePolicy is invalid: ${resolution.reason}; all MCP writes are refused until .fossel/config.json is fixed; local CLI commands remain available).`;
  }
  if (resolution.policy === "direct") {
    return resolution.configured
      ? "Write policy: direct (repository configuration; MCP writes allowed; local CLI commands remain available)."
      : 'Write policy: direct (default; MCP writes allowed; set writePolicy to "reviewed" or "read-only" in the repository-root .fossel/config.json to restrict agent writes).';
  }
  if (resolution.policy === "reviewed") {
    return "Write policy: reviewed (repository configuration only; direct MCP writes are refused; proposals stay pending until approved in `fossel inspect`; local CLI commands remain available).";
  }
  return "Write policy: read-only (repository configuration only; all MCP writes and proposals are refused; local CLI commands remain available).";
}
