/**
 * Terminal memory inspector, the library behind `fossel inspect`.
 *
 * The inspector is a small line-oriented command language. `runInspectorCommand`
 * takes the database, the session state and one line of input and returns the
 * lines to print. It does no I/O of its own, so the same code serves an
 * interactive terminal, piped input (`printf 'list\nquit\n' | fossel inspect`)
 * and tests. `src/cli.ts` owns the `readline` loop.
 *
 * Deleting is two steps. `delete <id>` only records a pending delete and asks
 * for confirmation; the next line deletes when it is `y` or `yes` and cancels
 * on anything else, including an empty line. When input ends with a delete
 * pending, `finishInspector` reports it as cancelled. Piped input therefore
 * cannot delete by accident: it has to say `y` explicitly.
 *
 * Every id lookup is limited to the current repo scope, so a stale id typed
 * after switching repos cannot delete something in another repo.
 */

import type Database from "better-sqlite3";
import { findMemoryByAnyId } from "./memory.js";
import { explainQuery, formatExplainReport } from "./explain.js";
import { parseMetadata } from "./merge.js";
import { listRepos } from "./repo.js";
import { parseTags } from "./context.js";

export interface InspectorState {
  /** Repo key the commands are limited to; null means every repo. */
  scope: string | null;
  /** row_id waiting for a `y` on the next line, or null. */
  pendingDelete: number | null;
}

export interface InspectorOptions {
  /** Emit ANSI colour. Callers turn this on only for a TTY without NO_COLOR. */
  color?: boolean;
}

export interface InspectorResult {
  lines: string[];
  quit: boolean;
}

export function createInspectorState(scope: string | null): InspectorState {
  return { scope, pendingDelete: null };
}

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 200;
const DEFAULT_STALE_DAYS = 90;

export const INSPECTOR_HELP = [
  "Commands:",
  "  repos               list repos with live / superseded / pinned counts",
  "  repo <key|all>      limit the other commands to one repo, or to all",
  `  list [n]            newest memories in scope, pinned first (default ${DEFAULT_LIST_LIMIT})`,
  "  show <id>           print one memory in full",
  "  search <query>      run a live query and show how it was matched (like `fossel explain`)",
  `  stale [days]        memories never returned by a query and older than N days (default ${DEFAULT_STALE_DAYS})`,
  "  delete <id>         delete a memory after a y/N confirmation",
  "  help                show this list",
  "  quit                leave (also: exit, q, Ctrl-D)",
];

interface Painter {
  bold(text: string): string;
  dim(text: string): string;
  red(text: string): string;
  cyan(text: string): string;
}

function painter(color: boolean): Painter {
  const wrap = (code: string) => (text: string) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
  return { bold: wrap("1"), dim: wrap("2"), red: wrap("31"), cyan: wrap("36") };
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function isoDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10);
}

interface Row {
  row_id: number;
  repo: string;
  type: string;
  note: string;
  pinned: number;
  updated_at: number;
}

function table(header: string[], rows: string[][], paint: Painter): string[] {
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column].length)),
  );
  const render = (cells: string[]): string =>
    cells
      .map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column])))
      .join("  ");
  return [paint.dim(render(header)), ...rows.map(render)];
}

function memoryRows(rows: Row[], showRepo: boolean, paint: Painter): string[] {
  const header = showRepo
    ? ["id", "repo", "type", "pin", "updated", "note"]
    : ["id", "type", "pin", "updated", "note"];
  const body = rows.map((row) => {
    const cells = [
      String(row.row_id),
      ...(showRepo ? [row.repo] : []),
      row.type,
      row.pinned ? "*" : "",
      isoDate(row.updated_at),
      oneLine(row.note, 60),
    ];
    return cells;
  });
  return table(header, body, paint);
}

function scopeLabel(state: InspectorState): string {
  return state.scope ?? "all repos";
}

/** The header printed when the inspector starts. */
export function inspectorBanner(db: Database.Database, state: InspectorState): string[] {
  const live = (
    state.scope
      ? db.prepare("SELECT COUNT(*) AS n FROM memories WHERE valid_to IS NULL AND repo = ?").get(state.scope)
      : db.prepare("SELECT COUNT(*) AS n FROM memories WHERE valid_to IS NULL").get()
  ) as { n: number };
  return [`Fossel inspector - ${scopeLabel(state)} (${live.n} live). Type "help" for commands.`];
}

/**
 * Resolve an id argument to a live memory inside the current scope. Returns an
 * error message instead of a record when it cannot.
 */
function lookup(
  db: Database.Database,
  state: InspectorState,
  arg: string,
): { row_id: number; repo: string } | string {
  if (!arg) {
    return "Missing id. Use the number in the id column of `list`.";
  }
  const found = findMemoryByAnyId(db, arg);
  if (!found) {
    return `Memory ${arg} not found (superseded memories are not listed).`;
  }
  if (state.scope && found.repo !== state.scope) {
    return `Memory ${found.row_id} belongs to ${found.repo}, not ${state.scope}. Run \`repo ${found.repo}\` or \`repo all\` first.`;
  }
  return { row_id: found.row_id, repo: found.repo };
}

function positiveInt(raw: string, fallback: number): number | string {
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    return `Expected a positive whole number, got "${raw}".`;
  }
  return value;
}

function cmdRepos(db: Database.Database, state: InspectorState, paint: Painter): string[] {
  const repos = listRepos(db);
  if (repos.length === 0) {
    return ["No memories stored yet."];
  }
  return table(
    ["repo", "live", "superseded", "pinned", "updated"],
    repos.map((repo) => [
      state.scope === repo.repo ? `${repo.repo} (current)` : repo.repo,
      String(repo.live),
      String(repo.superseded),
      String(repo.pinned),
      repo.lastUpdated === null ? "-" : isoDate(repo.lastUpdated),
    ]),
    paint,
  );
}

function cmdRepo(db: Database.Database, state: InspectorState, arg: string): string[] {
  if (!arg) {
    return [`Current scope: ${scopeLabel(state)}. Use \`repo <key>\` or \`repo all\`.`];
  }
  if (arg.toLowerCase() === "all") {
    state.scope = null;
    return ["Scope: all repos."];
  }
  const match = listRepos(db).find((repo) => repo.repo === arg);
  if (!match) {
    return [`No repo "${arg}". Run \`repos\` to see the keys.`];
  }
  state.scope = match.repo;
  return [`Scope: ${match.repo} (${match.live} live).`];
}

function cmdList(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  const requested = positiveInt(arg, DEFAULT_LIST_LIMIT);
  if (typeof requested === "string") return [requested];
  const limit = Math.min(requested, MAX_LIST_LIMIT);
  const where = state.scope ? "AND repo = ?" : "";
  const params: Array<string | number> = state.scope ? [state.scope, limit] : [limit];
  const rows = db
    .prepare(
      `
        SELECT rowid AS row_id, repo, type, note, pinned, updated_at
        FROM memories
        WHERE valid_to IS NULL ${where}
        ORDER BY pinned DESC, updated_at DESC, rowid DESC
        LIMIT ?
      `,
    )
    .all(...params) as Row[];
  if (rows.length === 0) {
    return [`No live memories in ${scopeLabel(state)}.`];
  }
  return memoryRows(rows, state.scope === null, paint);
}

function cmdShow(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  const target = lookup(db, state, arg);
  if (typeof target === "string") return [target];
  const row = db
    .prepare(
      `
        SELECT rowid AS row_id, id, repo, type, note, tags, created_at, updated_at, pinned,
               metadata_json, access_count, last_accessed_at
        FROM memories WHERE rowid = ?
      `,
    )
    .get(target.row_id) as
    | {
        row_id: number;
        id: string;
        repo: string;
        type: string;
        note: string;
        tags: string;
        created_at: number;
        updated_at: number;
        pinned: number;
        metadata_json: string;
        access_count: number | null;
        last_accessed_at: number | null;
      }
    | undefined;
  if (!row) return [`Memory ${arg} not found.`];

  const tags = parseTags(row.tags);
  const history = parseMetadata(row.metadata_json).changelog?.length ?? 0;
  const accessed = row.access_count
    ? `${row.access_count} time(s), last ${row.last_accessed_at ? isoDate(row.last_accessed_at) : "unknown"}`
    : "never";
  return [
    paint.bold(`Memory ${row.row_id}`) + paint.dim(`  (legacy id: ${row.id})`),
    `Repo:     ${row.repo}`,
    `Type:     ${row.type}`,
    `Pinned:   ${row.pinned ? "yes" : "no"}`,
    `Created:  ${isoDate(row.created_at)}`,
    `Updated:  ${isoDate(row.updated_at)}`,
    `Accessed: ${accessed}`,
    `Tags:     ${tags.length > 0 ? tags.join(", ") : "-"}`,
    `History:  ${history} change(s)`,
    paint.dim("-".repeat(40)),
    ...row.note.split(/\r?\n/),
  ];
}

function cmdSearch(db: Database.Database, state: InspectorState, query: string): string[] {
  if (!query) return ["Usage: search <query>"];
  if (!state.scope) {
    return ["Searching needs one repo. Run `repo <key>` first (see `repos`)."];
  }
  return formatExplainReport(explainQuery(db, state.scope, query));
}

function cmdStale(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  const days = positiveInt(arg, DEFAULT_STALE_DAYS);
  if (typeof days === "string") return [days];
  const threshold = Math.floor(Date.now() / 1000) - days * 86_400;
  const where = state.scope ? "AND repo = ?" : "";
  const params: Array<string | number> = state.scope ? [threshold, state.scope] : [threshold];
  const rows = db
    .prepare(
      `
        SELECT rowid AS row_id, repo, type, note, pinned, updated_at
        FROM memories
        WHERE valid_to IS NULL AND pinned = 0
          AND COALESCE(access_count, 0) = 0 AND updated_at < ? ${where}
        ORDER BY updated_at ASC, rowid ASC
        LIMIT ${MAX_LIST_LIMIT}
      `,
    )
    .all(...params) as Row[];
  if (rows.length === 0) {
    return [`No stale memories in ${scopeLabel(state)} (never returned, older than ${days} days, not pinned).`];
  }
  return [
    `${rows.length} stale memor${rows.length === 1 ? "y" : "ies"} (never returned, older than ${days} days, not pinned):`,
    ...memoryRows(rows, state.scope === null, paint),
    "Remove one with `delete <id>`.",
  ];
}

function cmdDelete(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  const target = lookup(db, state, arg);
  if (typeof target === "string") return [target];
  const row = db.prepare("SELECT note FROM memories WHERE rowid = ?").get(target.row_id) as { note: string };
  state.pendingDelete = target.row_id;
  return [
    paint.red(`Delete memory ${target.row_id} from ${target.repo}?`) + ` "${oneLine(row.note, 80)}"`,
    "Type y to delete, anything else to cancel:",
  ];
}

function confirmDelete(db: Database.Database, state: InspectorState, answer: string): string[] {
  const rowId = state.pendingDelete;
  state.pendingDelete = null;
  if (rowId === null) return [];
  if (!/^(y|yes)$/i.test(answer.trim())) {
    return ["Cancelled. Nothing was deleted."];
  }
  const result = db.transaction(() => db.prepare("DELETE FROM memories WHERE rowid = ?").run(rowId))();
  return result.changes > 0 ? [`Deleted memory ${rowId}.`] : [`Memory ${rowId} was already gone.`];
}

/** Handle one line of input. Never throws on bad input; errors come back as text. */
export function runInspectorCommand(
  db: Database.Database,
  state: InspectorState,
  line: string,
  options: InspectorOptions = {},
): InspectorResult {
  const paint = painter(options.color ?? false);

  if (state.pendingDelete !== null) {
    return { lines: confirmDelete(db, state, line), quit: false };
  }

  const trimmed = line.trim();
  if (!trimmed) return { lines: [], quit: false };

  const space = trimmed.search(/\s/);
  const command = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase();
  const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();

  try {
    switch (command) {
      case "quit":
      case "exit":
      case "q":
        return { lines: [], quit: true };
      case "help":
      case "?":
        return { lines: INSPECTOR_HELP, quit: false };
      case "repos":
        return { lines: cmdRepos(db, state, paint), quit: false };
      case "repo":
        return { lines: cmdRepo(db, state, arg), quit: false };
      case "list":
      case "ls":
        return { lines: cmdList(db, state, arg, paint), quit: false };
      case "show":
        return { lines: cmdShow(db, state, arg, paint), quit: false };
      case "search":
        return { lines: cmdSearch(db, state, arg), quit: false };
      case "stale":
        return { lines: cmdStale(db, state, arg, paint), quit: false };
      case "delete":
      case "rm":
        return { lines: cmdDelete(db, state, arg, paint), quit: false };
      default:
        return { lines: [`Unknown command: ${command}. Type "help".`], quit: false };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { lines: [`Error: ${message}`], quit: false };
  }
}

/** Call when input ends. Reports a delete that was still waiting for an answer. */
export function finishInspector(state: InspectorState): string[] {
  if (state.pendingDelete === null) return [];
  state.pendingDelete = null;
  return ["Input ended before confirmation. Nothing was deleted."];
}
