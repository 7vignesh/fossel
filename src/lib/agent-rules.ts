import {
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_RULE_BLOCK_BODY, agentRuleBlockBodyFor } from "./agent-guidance.js";
import { resolveWritePolicy, type WritePolicyResolution } from "./write-policy.js";

export const FOSSEL_BLOCK_START = "<!-- fossel:start -->";
export const FOSSEL_BLOCK_END = "<!-- fossel:end -->";

const LEGACY_MARKER = "<!-- fossel:get_context -->";
const LEGACY_HINT_LINE =
  "At the start of a session, call the Fossel `get_context` MCP tool to load " +
  "this repo's saved conventions, decisions and bug fixes.";

/** The exact marked block written by `fossel init`. */
export function renderAgentRuleBlock(resolution?: WritePolicyResolution): string {
  const body = resolution ? agentRuleBlockBodyFor(resolution) : AGENT_RULE_BLOCK_BODY;
  return `${FOSSEL_BLOCK_START}\n${body}\n${FOSSEL_BLOCK_END}`;
}

/** Claude Code import of AGENTS.md, so the rules live in one file. */
export function renderClaudePointerBlock(): string {
  return `${FOSSEL_BLOCK_START}\n@AGENTS.md\n${FOSSEL_BLOCK_END}`;
}

/** True when the user already imports AGENTS.md outside Fossel's block. */
function importsAgentsMd(text: string): boolean {
  const start = text.indexOf(FOSSEL_BLOCK_START);
  const end = text.indexOf(FOSSEL_BLOCK_END);
  const outside =
    start !== -1 && end > start
      ? text.slice(0, start) + text.slice(end + FOSSEL_BLOCK_END.length)
      : text;
  return /^\s*@(?:\.\/)?AGENTS\.md\s*$/m.test(outside);
}

/** Remove Fossel's marked block (and the blank line before it), if present. */
export function removeMarkedBlock(existing: string): string {
  const start = existing.indexOf(FOSSEL_BLOCK_START);
  const end = existing.indexOf(FOSSEL_BLOCK_END);
  if (start === -1 || end === -1 || end < start) {
    return existing;
  }
  const before = existing.slice(0, start).replace(/\n\n$/, "\n");
  const after = existing.slice(end + FOSSEL_BLOCK_END.length).replace(/^\n/, "");
  return before + after;
}

/**
 * CLAUDE.md gets a one-line `@AGENTS.md` import instead of a second copy of
 * the rules. An older copied block is replaced; when the user already imports
 * AGENTS.md themselves, Fossel's block is removed instead.
 */
export function upsertClaudePointer(existing: string): string {
  const base = stripLegacyHint(existing);
  if (importsAgentsMd(base)) {
    const next = removeMarkedBlock(base);
    return next === base ? existing : next;
  }
  return upsertMarkedBlock(existing, renderClaudePointerBlock());
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Remove the pre-block one-line hint so init migrates it instead of duplicating. */
function stripLegacyHint(existing: string): string {
  return existing
    .split("\n")
    .filter(
      (line) =>
        line.trim() !== LEGACY_MARKER && line.trim() !== LEGACY_HINT_LINE,
    )
    .join("\n");
}

/**
 * Insert or replace the Fossel block while preserving everything outside the
 * markers. Re-running with the same generated block is byte-for-byte stable.
 */
export function upsertMarkedBlock(
  existing: string,
  block: string = renderAgentRuleBlock(),
): string {
  const base = stripLegacyHint(existing);
  const start = base.indexOf(FOSSEL_BLOCK_START);
  const end = base.indexOf(FOSSEL_BLOCK_END);

  if (start !== -1 && end !== -1 && end > start) {
    const before = base.slice(0, start);
    const after = base.slice(end + FOSSEL_BLOCK_END.length);
    // Keep the user's bytes outside the markers exactly as they were. Only add
    // a separator newline when the marker was not already on its own line.
    const beforeSep = before && !before.endsWith("\n") ? "\n" : "";
    const afterSep = after && !after.startsWith("\n") ? "\n" : "";
    return `${before}${beforeSep}${block}${afterSep}${after}`;
  }

  // A lone marker is malformed user content; leave it alone rather than
  // guessing where the block should end.
  if (start !== -1 || end !== -1) {
    return existing;
  }

  if (!base) {
    return `${block}\n`;
  }
  const separator = base.endsWith("\n\n")
    ? ""
    : base.endsWith("\n")
      ? "\n"
      : "\n\n";
  return `${base}${separator}${block}\n`;
}

function addIfFile(targets: string[], path: string): void {
  if (isFile(path)) {
    targets.push(path);
  }
}

/**
 * Write the Fossel agent-guidance block to AGENTS.md (created when absent) and
 * every detected client rule location. Existing content is preserved and only
 * the marked block is replaced, so re-running init is idempotent.
 *
 * Returns a comma-separated list of files created/updated, or null when there
 * was nothing to change.
 */
export function writeInvocationHint(cwd: string): string | null {
  const targets: string[] = [join(cwd, "AGENTS.md")];

  // Claude Code's project memory file, when the project has opted into it.
  // It receives an @AGENTS.md pointer, not a copy (see upsertClaudePointer).
  const claudePath = join(cwd, "CLAUDE.md");
  addIfFile(targets, claudePath);

  // Cursor: prefer the .cursor/rules/ directory, but keep supporting the older
  // single-file .cursor/rules and .cursor/rules.md forms.
  const cursorDir = join(cwd, ".cursor");
  const cursorRules = join(cursorDir, "rules");
  if (isDirectory(cursorRules)) {
    targets.push(join(cursorRules, "fossel.md"));
  } else if (isFile(cursorRules)) {
    targets.push(cursorRules);
  } else if (isDirectory(cursorDir)) {
    mkdirSync(cursorRules, { recursive: true });
    targets.push(join(cursorRules, "fossel.md"));
  }
  addIfFile(targets, join(cursorDir, "rules.md"));

  // Kiro: .kiro/steering/*.md, created when the .kiro directory is present.
  const kiroDir = join(cwd, ".kiro");
  const kiroSteering = join(kiroDir, "steering");
  if (isDirectory(kiroSteering)) {
    targets.push(join(kiroSteering, "fossel.md"));
  } else if (isDirectory(kiroDir)) {
    mkdirSync(kiroSteering, { recursive: true });
    targets.push(join(kiroSteering, "fossel.md"));
  }

  // Legacy/client rule files Fossel has supported since Phase 5c.
  addIfFile(targets, join(cwd, ".windsurfrules"));
  addIfFile(targets, join(cwd, ".windsurf", "rules.md"));
  addIfFile(targets, join(cwd, ".clinerules"));
  addIfFile(targets, join(cwd, ".clinerules", "rules.md"));
  addIfFile(targets, join(cwd, ".rules"));

  const written: string[] = [];
  const block = renderAgentRuleBlock(resolveWritePolicy(cwd));
  for (const path of [...new Set(targets)]) {
    let existing = "";
    try {
      existing = readFileSync(path, "utf8");
    } catch {
      // Missing files are created only for targets that allow it (AGENTS.md,
      // and rule dirs under an existing client directory).
    }

    const next =
      path === claudePath
        ? upsertClaudePointer(existing)
        : upsertMarkedBlock(existing, block);
    if (next === existing) {
      continue;
    }

    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, next, "utf8");
      written.push(path);
    } catch {
      // A read-only or otherwise unwritable rule file is not fatal to init.
    }
  }

  return written.length > 0 ? written.join(", ") : null;
}