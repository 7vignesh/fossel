#!/usr/bin/env node

import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync, appendFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { nanoid } from "nanoid";
import { closeDb, getDb, initDb } from "./db/client.js";
import { compactMemories, dedupeExact, formatCompactReport } from "./lib/compact.js";
import { normalizeText } from "./lib/dedupe.js";
import { explainQuery, formatExplainReport } from "./lib/explain.js";
import {
  isStopHookActive,
  isSupportedHookEvent,
  parseHookPayload,
  runHook,
} from "./lib/hook.js";
import {
  findMemoriesMentioningAlias,
  mergeRepoKeys,
  resolveRepo,
} from "./lib/repo.js";
import { gatherHealthMetrics, gatherRepoStats } from "./lib/stats.js";
import {
  createInspectorState,
  finishInspector,
  inspectorBanner,
  runInspectorCommand,
} from "./lib/inspector.js";
import { getVersion } from "./lib/version.js";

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
      INSERT INTO memories (id, repo, type, note, tags, created_at, updated_at, pinned, metadata_json, note_normalized)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, '{}', ?)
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
 * Find existing repo keys that look like they refer to the same repository as
 * `canonical` so we can offer to merge them. Match on the trailing path
 * segment (e.g. canonical "7vignesh/fossel" matches legacy "fossel").
 */
function findMergeCandidates(canonical: string): SiblingRepo[] {
  const db = getDb();
  const tail = canonical.split("/").at(-1) ?? canonical;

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

  return rows.filter((row) => {
    if (!row.repo) return false;
    const otherTail = row.repo.split("/").at(-1) ?? row.repo;
    return otherTail === tail || otherTail === canonical || row.repo === tail;
  });
}

const HINT_MARKER = "<!-- fossel:get_context -->";
const HINT_LINE =
  "At the start of a session, call the Fossel `get_context` MCP tool to load " +
  "this repo's saved conventions, decisions and bug fixes.";

/**
 * Append a one-line get_context invocation hint to whichever agent rule files
 * the workspace already uses (AGENTS.md, CLAUDE.md, .cursor/rules*, .windsurfrules,
 * .clinerules, Zed's .rules). This is the
 * difference between Fossel being installed and being actually used — clients
 * read these files on session start.
 *
 * Rules:
 *  - **Idempotent.** A marker comment is written alongside the hint; if the
 *    marker is already present the file is left untouched, so re-running init
 *    never duplicates the line.
 *  - **Never clobbers.** The hint is *appended* as a marked block; existing
 *    content is never rewritten.
 *  - **Only touches files that already exist.** We do not create rule files a
 *    project has not opted into. If none exist, nothing is written.
 *
 * Returns a comma-separated list of the files written to, or null when there was
 * nothing to do.
 */
export function writeInvocationHint(cwd: string): string | null {
  const candidates = [
    join(cwd, "AGENTS.md"),
    join(cwd, "CLAUDE.md"),
    join(cwd, ".cursor", "rules"),
    join(cwd, ".cursor", "rules.md"),
    // Windsurf: single-file .windsurfrules, and the newer .windsurf/rules/ dir.
    join(cwd, ".windsurfrules"),
    join(cwd, ".windsurf", "rules.md"),
    // Cline: single-file .clinerules, and the v3 .clinerules/ dir.
    join(cwd, ".clinerules"),
    join(cwd, ".clinerules", "rules.md"),
    // Zed-native rule file (Zed also reads AGENTS.md/CLAUDE.md above).
    join(cwd, ".rules"),
  ];

  const block = `\n\n${HINT_MARKER}\n${HINT_LINE}\n`;
  const written: string[] = [];

  for (const path of candidates) {
    let isFile = false;
    try {
      isFile = statSync(path).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      continue;
    }

    let existing = "";
    try {
      existing = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    // Idempotent: skip if the marker is already there.
    if (existing.includes(HINT_MARKER)) {
      continue;
    }

    try {
      appendFileSync(path, block, "utf8");
      written.push(path);
    } catch {
      // A read-only or otherwise unwritable rule file is not fatal to init.
    }
  }

  return written.length > 0 ? written.join(", ") : null;
}

function runInit(options: { autoDedupe: boolean }): void {
  const dbPath = resolveDbPath();
  initDb(dbPath);
  const db = getDb();

  // CLI is always invoked from the user's project root. The MCP server uses
  // FOSSEL_WORKSPACE for the same purpose; the CLI doesn't need it.
  const resolved = resolveRepo(process.cwd(), db);
  const candidates = findMergeCandidates(resolved.canonical);

  let mergedAliases = 0;
  let mergedMemories = 0;
  let rewrittenNotes = 0;
  for (const candidate of candidates) {
    const result = mergeRepoKeys(db, candidate.repo, resolved.canonical);
    mergedAliases += result.movedAliases;
    mergedMemories += result.movedMemories;
    rewrittenNotes += result.rewrittenNotes;
  }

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

  if (mergedAliases > 0 || mergedMemories > 0 || rewrittenNotes > 0) {
    console.log(
      `Merged ${mergedMemories} memory row(s), ${mergedAliases} alias row(s), and rewrote ${rewrittenNotes} stale mention(s) into ${resolved.canonical}.`,
    );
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
  console.log("  remember           — natural-language save (no type/tags needed)");
  console.log("  get_context        — pinned + recent + matching memories");
  console.log("  resolve_repo       — show which repo key Fossel will use");
  console.log("  store_context      — explicit save (advanced)");
  console.log("  dedupe_repo        — merge near-duplicate memories");
  console.log("");
  console.log("Set FOSSEL_WORKSPACE in your MCP config to your project root if Fossel detects the wrong repo.");

  // 5c: write a get_context invocation hint into agent rule files so the agent
  // actually uses Fossel on session start rather than just having it installed.
  const hintResult = writeInvocationHint(process.cwd());
  if (hintResult) {
    console.log("");
    console.log(`Added get_context invocation hint to ${hintResult}.`);
  }

  closeDb();
}

interface DoctorReport {
  ok: boolean;
  lines: string[];
  duplicateClusters: number;
  staleMentions: Array<{ alias: string; row_id: number; note: string }>;
}

function gatherDoctorReport(): DoctorReport {
  const dbPath = resolveDbPath();
  const lines: string[] = [];
  let ok = true;

  initDb(dbPath);
  const db = getDb();

  lines.push(`DB path: ${dbPath}`);

  const resolved = resolveRepo(process.cwd(), db);
  lines.push(`Canonical repo key: ${resolved.canonical} (source: ${resolved.source})`);
  if (resolved.gitRemote) {
    lines.push(`Git remote: ${resolved.gitRemote}`);
  } else {
    lines.push("Git remote: not detected (using folder name).");
  }
  if (resolved.aliases.length > 0) {
    lines.push(`Aliases: ${resolved.aliases.join(", ")}`);
  }

  // Repo key sprawl: any sibling keys mapping to a non-canonical form?
  const siblings = findMergeCandidates(resolved.canonical);
  if (siblings.length > 0) {
    ok = false;
    const summary = siblings.map((row) => `${row.repo} (${row.count})`).join(", ");
    lines.push(`⚠ Sibling repo keys detected: ${summary}. Run \`npx fossel init\` to merge.`);
  } else {
    lines.push("No sibling repo keys.");
  }

  // Memories whose text still mentions any deprecated alias for this repo.
  const staleMentions: DoctorReport["staleMentions"] = [];
  for (const alias of resolved.aliases) {
    if (alias === resolved.canonical) continue;
    const found = findMemoriesMentioningAlias(db, alias, resolved.canonical);
    for (const row of found) {
      staleMentions.push({ alias, row_id: row.row_id, note: row.note });
    }
  }
  if (staleMentions.length > 0) {
    ok = false;
    lines.push(
      `⚠ ${staleMentions.length} memory note(s) still mention a deprecated repo key. Run \`fossel doctor --fix\` to rewrite them.`,
    );
  } else {
    lines.push("No memory notes reference deprecated repo keys.");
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
    lines.push(
      `⚠ ${duplicateRows.length} duplicate clusters covering ${total} extra row(s). Run \`fossel doctor --fix\` (or \`dedupe_repo\` with apply=true) to merge.`,
    );
  } else {
    lines.push("No exact-duplicate memory clusters.");
  }

  // MCP config: presence check (read-only).
  const mcpConfigCandidates = [
    join(homedir(), ".cursor", "mcp.json"),
    join(
      homedir(),
      "AppData",
      "Roaming",
      "Claude",
      "claude_desktop_config.json",
    ),
    join(
      homedir(),
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    ),
  ];
  const found = mcpConfigCandidates.filter((path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
  if (found.length === 0) {
    lines.push(
      "⚠ Could not find Cursor or Claude Desktop MCP config. Run `npx fossel init` and paste the snippet.",
    );
  } else {
    lines.push(`Detected MCP config(s): ${found.join(", ")}`);
  }

  const totalRow = db
    .prepare("SELECT COUNT(*) AS count FROM memories")
    .get() as { count: number };
  lines.push(`Total memories across all repos: ${totalRow.count}`);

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

  return { ok, lines, duplicateClusters: duplicateRows.length, staleMentions };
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
  const resolved = resolveRepo(process.cwd(), db);

  // 1. Merge any sibling repo keys (this also rewrites stale mentions).
  const candidates = findMergeCandidates(resolved.canonical);
  let movedMemories = 0;
  let rewrittenNotes = 0;
  for (const candidate of candidates) {
    const result = mergeRepoKeys(db, candidate.repo, resolved.canonical);
    movedMemories += result.movedMemories;
    rewrittenNotes += result.rewrittenNotes;
  }

  // 2. Auto-dedupe exact duplicates.
  const removed = dedupeExact(db, resolved.canonical);

  console.log("Applied fixes:");
  console.log(`  merged repo memory rows:  ${movedMemories}`);
  console.log(`  rewrote stale mentions:   ${rewrittenNotes}`);
  console.log(`  removed exact duplicates: ${removed}`);
  console.log("");
  console.log("Re-run `fossel doctor` to verify.");
  closeDb();
}

function parseFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

/** The options each subcommand accepts. `--help` and `-h` are accepted by all. */
const COMMAND_OPTIONS: Record<string, readonly string[]> = {
  init: ["--no-dedupe"],
  doctor: ["--fix"],
  stats: [],
  compact: ["--dry-run", "--purge-superseded"],
  explain: [],
  inspect: [],
  hook: [],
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
 * or Stop check, and print the client-specific response. Every failure path is
 * silent and exits 0 so a hook can never block the agent.
 */
async function runHookCommand(eventArg: string): Promise<void> {
  try {
    const raw = await readStdin();
    const payload = parseHookPayload(raw);
    // Claude sets stop_hook_active when a Stop hook already forced a turn.
    // Exit before opening the DB or touching state so the nudge cannot loop.
    if (isStopHookActive(payload)) {
      return;
    }
    initDb(resolveDbPath());
    const output = runHook({ eventArg, payload, db: getDb() });
    if (output) {
      process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
    }
  } catch {
    // Fail open: no stdout, no non-zero exit.
  }
}

/**
 * Interactive inspector. The same loop serves a terminal and piped input: the
 * prompt and colour appear only on a TTY, and every command is handled by
 * `runInspectorCommand`, which is tested without a terminal.
 */
async function runInspect(): Promise<void> {
  initDb(resolveDbPath());
  const db = getDb();
  const resolved = resolveRepo(process.cwd(), db);
  const known = db.prepare("SELECT 1 FROM memories WHERE repo = ? LIMIT 1").get(resolved.canonical);
  const state = createInspectorState(known ? resolved.canonical : null);

  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const color = interactive && !process.env.NO_COLOR;
  const print = (lines: string[]): void => {
    if (lines.length > 0) console.log(lines.join("\n"));
  };

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive });
  const prompt = (): void => {
    if (!interactive) return;
    rl.setPrompt(state.pendingDelete !== null ? "confirm [y/N]> " : "fossel> ");
    rl.prompt();
  };

  print(inspectorBanner(db, state));
  prompt();
  for await (const line of rl) {
    const result = runInspectorCommand(db, state, line, { color });
    print(result.lines);
    if (result.quit) break;
    prompt();
  }
  print(finishInspector(state));
  rl.close();
  closeDb();
}

const USAGE =
  'Usage: fossel [init [--no-dedupe] | doctor [--fix] | stats | compact [--dry-run] [--purge-superseded] | explain "<query>" | hook <event> | inspect]';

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
      console.error(check.message);
      console.error(USAGE);
      process.exit(1);
    }
    if (check.help) {
      console.log(USAGE);
      return;
    }

    if (command === "init") {
      // init auto-dedupes exact duplicates by default; pass --no-dedupe to skip.
      runInit({ autoDedupe: !parseFlag(args, "no-dedupe") });
    } else if (command === "doctor") {
      runDoctor({ fix: parseFlag(args, "fix") });
    } else if (command === "compact") {
      runCompact({
        dryRun: parseFlag(args, "dry-run"),
        purgeSuperseded: parseFlag(args, "purge-superseded"),
      });
    } else if (command === "inspect") {
      await runInspect();
    } else if (command === "explain") {
      runExplain(args.filter((arg) => arg !== "--help" && arg !== "-h").join(" "));
    } else if (command === "hook") {
      await runHookCommand(args[0]);
    } else {
      runStats();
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

export { runDoctor, runInit, runHookCommand };
