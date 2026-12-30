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
import { findDuplicate, findRelatedCandidates } from "./dedupe.js";
import { analyzeRepo } from "./consolidate.js";
import {
  findMemoryByAnyId,
  getMemoryLifecycleRecord,
  getMemoryLifecycleRecordByStableId,
  memoryLifecycleFingerprint,
  supersedeMemory,
  wouldCreateSupersedeCycle,
  type MemoryLifecycleRecord,
} from "./memory.js";
import { explainQuery, formatExplainReport } from "./explain.js";
import { parseMetadata } from "./merge.js";
import {
  approvePendingProposal,
  findApprovedProposalForMemory,
  findPendingProposalConflict,
  getProposal,
  getProposalMemoryReferenceStatus,
  listPendingProposals,
  listProposalHistory,
  rejectPendingProposal,
  proposalDedupeKey,
  revisePendingProposal,
  validateProposalNote,
  type PendingProposal,
  type ProposalCorrectionTarget,
  type ProposalDecisionResult,
  type ProposalHistoryStatus,
  type ProposalRevisionResult,
} from "./proposals.js";
import { adoptLegacy, formatKeyTable, formatPreview, listAdoptableKeys, previewAdopt } from "./legacy.js";
import { canonicalRepoName, listRepos } from "./repo.js";
import { parseTags } from "./context.js";
import { scrubSecrets } from "./secrets.js";
import { groundTemporalReferences } from "./temporal.js";

export type PendingProposalDecision =
  | {
      action: "approve" | "reject";
      id: string;
      repo: string;
      expectedNote: string;
      /** Exact extra confirmation required (pinned correction targets). */
      requiredPhrase?: string;
    }
  | {
      action: "revise";
      id: string;
      repo: string;
      expectedNote: string;
      newNote: string;
    };

export interface PendingSupersedeDecision {
  oldRowId: number;
  newRowId: number;
  repo: string;
  /** Fingerprints of both previewed records; the write refuses if either changes. */
  oldFingerprint: string;
  newFingerprint: string;
}

export interface PendingRetireDecision {
  rowId: number;
  repo: string;
  fingerprint: string;
  pinned: boolean;
}

export interface InspectorState {
  /** Repo key the commands are limited to; null means every repo. */
  scope: string | null;
  /** row_id waiting for a `y` on the next line, or null. */
  pendingDelete: number | null;
  /** Proposal decision waiting for a `y` on the next line, or null. */
  pendingProposal: PendingProposalDecision | null;
  /** Supersession waiting for a `y` on the next line, or null. */
  pendingSupersede: PendingSupersedeDecision | null;
  /** Retirement waiting for a confirmation on the next line, or null. */
  pendingRetire: PendingRetireDecision | null;
  /** Legacy adoption waiting for a `y` on the next line, or null. */
  pendingAdopt: { from: string; to: string; ids?: number[] } | null;
}

export interface InspectorOptions {
  /** Emit ANSI colour. Callers turn this on only for a TTY without NO_COLOR. */
  color?: boolean;
  /** Workspace path used for approved memory file references. */
  workspace?: string;
}

export interface InspectorResult {
  lines: string[];
  quit: boolean;
}

export function createInspectorState(scope: string | null): InspectorState {
  return { scope, pendingDelete: null, pendingProposal: null, pendingSupersede: null, pendingRetire: null, pendingAdopt: null };
}

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 200;
const DEFAULT_STALE_DAYS = 90;
const DEFAULT_CONSOLIDATE_LIMIT = 20;

export const INSPECTOR_HELP = [
  "Commands:",
  "  repos               list repos with live / superseded / pinned counts",
  "  repo <key|all>      limit the other commands to one repo, or to all",
  `  list [n]            newest memories in scope, pinned first (default ${DEFAULT_LIST_LIMIT})`,
  "  show <id>           print one memory in full",
  "  search <query>      run a live query and show how it was matched (like `fossel explain`)",
  `  stale [days]        memories never returned by a query and older than N days (default ${DEFAULT_STALE_DAYS})`,
  "  delete <id>         delete a memory after a y/N confirmation",
  `  consolidate [n]     read-only stale, redundant and possibly contradicted findings in scope (default ${DEFAULT_CONSOLIDATE_LIMIT})`,
  "  supersede <old> <new> tombstone an outdated memory with its replacement after a y/N confirmation",
  "  history <id>        lifecycle status, timestamps, full note and recorded changelog of a live or superseded memory in scope",
  "  retire <id>         retire a memory without a replacement after a y/N confirmation (pinned needs an extra acknowledgement)",
  "  legacy              list stored keys that are not this repository (legacy folder keys first)",
  "  legacy show <key>   read-only list of the notes stored under a key",
  "  legacy adopt <key> [--ids 1,4] [--dry-run]  move a key's memories (or only the listed ids) into this repository after a y/N confirmation",
  "  proposals           list pending memory proposals in scope",
  "  proposal <id>       show one proposal in full",
  "  proposal-next       open the oldest pending proposal and its next commands",
  `  proposal-history [n] recent decided proposals; --status approved|rejected|duplicate (default ${DEFAULT_LIST_LIMIT})`,
  "  revise <id> <note>  revise a pending proposal after a y/N confirmation",
  "  approve <id>        approve a pending proposal after a y/N confirmation",
  "  reject <id>         reject a pending proposal after a y/N confirmation",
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

const TERMINAL_UNSAFE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** Strip terminal control sequences from untrusted proposal fields. */
export function terminalSafe(text: string): string {
  return text.replace(TERMINAL_UNSAFE, "?");
}

function safeOneLine(text: string, max: number): string {
  return oneLine(terminalSafe(text), max);
}

export function safeMultiline(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n").map((line) =>
    terminalSafe(line).replace(/\t/g, "  "),
  );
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
  const pending = (
    state.scope
      ? db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE status = 'pending' AND repo = ?").get(state.scope)
      : db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE status = 'pending'").get()
  ) as { n: number };
  const pendingHint = state.scope
    ? 'run "proposals"'
    : 'choose a repo with "repo <key>"';
  const pendingPart =
    pending.n > 0
      ? `, ${pending.n} pending proposal${pending.n === 1 ? "" : "s"}; ${pendingHint}`
      : "";
  return [`Fossel inspector - ${scopeLabel(state)} (${live.n} live${pendingPart}). Type "help" for commands.`];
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
    const pendingRepo = db
      .prepare("SELECT 1 FROM memory_proposals WHERE repo = ? LIMIT 1")
      .get(arg);
    if (pendingRepo) {
      state.scope = arg;
      return [`Scope: ${safeOneLine(arg, 120)} (0 live).`];
    }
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

function memoryProvenanceLines(
  db: Database.Database,
  row: { id: string; repo: string },
): string[] {
  const proposal = findApprovedProposalForMemory(db, row.repo, row.id);
  if (!proposal) return [];
  return [
    `Proposal: ${safeOneLine(proposal.id, 120)}`,
    `Proposer: ${safeOneLine(proposal.sourceClient, 120)}`,
    `Approved: ${proposal.decidedAt !== null ? isoDate(proposal.decidedAt) : "-"}`,
  ];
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
    ...memoryProvenanceLines(db, row),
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

const PROPOSAL_SCOPE_MESSAGE =
  "Proposal review needs one repo. Run `repo <key>` first (see `repos`).";
const PROPOSAL_HISTORY_SCOPE_MESSAGE =
  "Proposal history needs one repo. Run `repo <key>` first (see `repos`).";
const PROPOSAL_HISTORY_FOOTER =
  "Memory IDs are historical references; a memory may have since been deleted or superseded. Use `proposal <id>` for full details.";

function cmdProposals(
  db: Database.Database,
  state: InspectorState,
  paint: Painter,
): string[] {
  if (!state.scope) return [PROPOSAL_SCOPE_MESSAGE];
  const proposals = listPendingProposals(db, state.scope);
  if (proposals.length === 0) {
    return [`No pending proposals in ${safeOneLine(state.scope, 120)}.`];
  }
  return table(
    ["id", "type", "source", "created", "tags", "note"],
    proposals.map((proposal) => [
      safeOneLine(proposal.id, 80),
      proposal.type ? safeOneLine(proposal.type, 40) : "-",
      safeOneLine(proposal.sourceClient, 40),
      isoDate(proposal.createdAt),
      proposal.tags.length > 0 ? safeOneLine(proposal.tags.join(", "), 60) : "-",
      safeOneLine(proposal.note, 60),
    ]),
    paint,
  );
}

const MAX_PROPOSAL_LIVE_MATCHES = 3;
const PROPOSAL_MATCH_SNIPPET_LENGTH = 80;

function proposalLiveMatchLines(
  db: Database.Database,
  proposal: { status: string; repo: string; note: string },
): string[] {
  if (proposal.status !== "pending") return [];
  const prepared = groundTemporalReferences(scrubSecrets(proposal.note).text);
  const duplicate = findDuplicate(db, proposal.repo, prepared);
  const related = findRelatedCandidates(db, proposal.repo, prepared, {
    max: MAX_PROPOSAL_LIVE_MATCHES,
  }).filter((candidate) => candidate.memory.row_id !== duplicate?.memory.row_id);
  if (!duplicate && related.length === 0) {
    return ["", "Live matches: none."];
  }
  const lines = ["", "Live matches:"];
  if (duplicate) {
    lines.push(
      `  Duplicate: #${duplicate.memory.row_id} (similarity ${duplicate.similarity.toFixed(2)}) ` +
        `"${safeOneLine(duplicate.memory.note, PROPOSAL_MATCH_SNIPPET_LENGTH)}"`,
    );
  }
  for (const candidate of related) {
    lines.push(
      `  Related: #${candidate.memory.row_id} (similarity ${candidate.similarity.toFixed(2)}) ` +
        `"${safeOneLine(candidate.memory.note, PROPOSAL_MATCH_SNIPPET_LENGTH)}"`,
    );
  }
  return lines;
}

function proposalMemoryLine(
  db: Database.Database,
  state: InspectorState,
  proposal: PendingProposal,
): string {
  const recorded =
    proposal.memoryRowId !== null
      ? `${proposal.memoryRowId}${
          proposal.memoryId ? ` (legacy: ${safeOneLine(proposal.memoryId, 120)})` : ""
        }`
      : "-";
  if (proposal.status !== "approved" && proposal.status !== "duplicate") {
    return recorded;
  }
  const reference = getProposalMemoryReferenceStatus(
    db,
    proposal.repo,
    proposal.memoryId,
  );
  const canShow =
    reference.status === "live" &&
    reference.rowId !== null &&
    state.scope === proposal.repo;
  const suffix = `${reference.status}${
    canShow ? `; open with \`show ${reference.rowId}\`` : ""
  }`;
  return recorded === "-" ? `- (${suffix})` : `${recorded} - ${suffix}`;
}

interface CorrectionReviewState {
  label: string;
  snapshot: ProposalCorrectionTarget | null;
  record: MemoryLifecycleRecord | null;
}

function correctionReviewState(
  db: Database.Database,
  proposal: PendingProposal,
): CorrectionReviewState {
  if (proposal.correctionInvalid) {
    return { label: "unreadable correction metadata", snapshot: null, record: null };
  }
  const snapshot = proposal.correction;
  if (!snapshot) return { label: "not a correction", snapshot: null, record: null };
  const record = getMemoryLifecycleRecordByStableId(db, snapshot.memoryId);
  if (!record) {
    return {
      label: "missing (stable id no longer exists; it may have been deleted)",
      snapshot,
      record: null,
    };
  }
  if (record.repo !== proposal.repo || record.repo !== snapshot.repo) {
    return { label: "in another repository (not shown)", snapshot, record: null };
  }
  if (record.valid_to !== null) {
    return {
      label: `superseded ${isoDate(record.valid_to)} (historical)`,
      snapshot,
      record,
    };
  }
  if (memoryLifecycleFingerprint(record) !== snapshot.fingerprint) {
    return { label: "changed since the proposal was reviewed", snapshot, record };
  }
  return {
    label: `live (reviewed content matches, updated ${isoDate(record.updated_at)})`,
    snapshot,
    record,
  };
}

function correctionTargetLine(proposal: PendingProposal, review: CorrectionReviewState): string {
  if (!review.snapshot) {
    return "Target:   unavailable (stored correction metadata is unreadable)";
  }
  return (
    `Target:   #${review.snapshot.rowId} (stable id: ${safeOneLine(review.snapshot.memoryId, 120)}) - ` +
    `${review.label}${review.record?.pinned ? " [pinned]" : ""}`
  );
}

function correctionReviewLines(
  proposal: PendingProposal,
  review: CorrectionReviewState,
): string[] {
  const lines: string[] = [];
  if (review.snapshot) {
    lines.push("Original memory (reviewed when proposed):");
    for (const line of safeMultiline(review.snapshot.note)) lines.push(`  ${line}`);
  } else {
    lines.push("Original memory: unavailable (stored correction metadata is unreadable)");
  }
  lines.push("Proposed replacement:");
  for (const line of safeMultiline(proposal.note)) lines.push(`  ${line}`);
  return lines;
}

function renderProposalDetail(
  db: Database.Database,
  state: InspectorState,
  proposal: PendingProposal,
  paint: Painter,
): string[] {
  const memory = proposalMemoryLine(db, state, proposal);
  const lines = [
    paint.bold(`Proposal ${safeOneLine(proposal.id, 120)}`),
    `Status:   ${safeOneLine(proposal.status, 40)}`,
    `Repo:     ${safeOneLine(proposal.repo, 120)}`,
    `Type:     ${proposal.type ? safeOneLine(proposal.type, 40) : "-"}`,
    `Tags:     ${
      proposal.tags.length > 0
        ? proposal.tags.map((tag) => safeOneLine(tag, 120)).join(", ")
        : "-"
    }`,
    `Source:   ${safeOneLine(proposal.sourceClient, 120)}`,
    `Created:  ${isoDate(proposal.createdAt)}`,
    `Decided:  ${proposal.decidedAt !== null ? isoDate(proposal.decidedAt) : "-"}`,
    `Memory:   ${memory}`,
    paint.dim("-".repeat(40)),
  ];
  if (proposal.correction || proposal.correctionInvalid) {
    const review = correctionReviewState(db, proposal);
    lines.push(correctionTargetLine(proposal, review), ...correctionReviewLines(proposal, review));
    return lines;
  }
  lines.push(...safeMultiline(proposal.note), ...proposalLiveMatchLines(db, proposal));
  return lines;
}

function cmdProposal(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  if (!state.scope) return [PROPOSAL_SCOPE_MESSAGE];
  if (!arg) return ["Missing proposal id. Use the id column of `proposals`."];
  const proposal = getProposal(db, state.scope, arg);
  if (!proposal) return ["Proposal not found."];
  return renderProposalDetail(db, state, proposal, paint);
}

function cmdProposalNext(
  db: Database.Database,
  state: InspectorState,
  paint: Painter,
): string[] {
  if (!state.scope) return [PROPOSAL_SCOPE_MESSAGE];
  const proposal = listPendingProposals(db, state.scope)[0];
  if (!proposal) {
    return [`No pending proposals in ${safeOneLine(state.scope, 120)}.`];
  }
  const id = safeOneLine(proposal.id, 120);
  return [
    ...renderProposalDetail(db, state, proposal, paint),
    "",
    "Commands:",
    `  approve ${id}`,
    `  reject ${id}`,
    `  revise ${id} <new note>`,
  ];
}

function proposalHistoryMemory(proposal: PendingProposal): string {
  if (proposal.memoryRowId === null) return "-";
  return proposal.memoryId
    ? memoryReference(proposal.memoryRowId, proposal.memoryId)
    : String(proposal.memoryRowId);
}

const PROPOSAL_HISTORY_USAGE =
  "Usage: proposal-history [n] or proposal-history --status approved|rejected|duplicate [n].";
const PROPOSAL_HISTORY_STATUS_VALUES: readonly ProposalHistoryStatus[] = [
  "approved",
  "rejected",
  "duplicate",
];

function parseProposalHistoryArg(
  arg: string,
): { limitRaw: string; status?: ProposalHistoryStatus } | string {
  if (!arg) return { limitRaw: "" };
  const tokens = arg.split(/\s+/);
  if (!tokens[0].startsWith("--")) {
    if (tokens.length !== 1) return PROPOSAL_HISTORY_USAGE;
    return { limitRaw: tokens[0] };
  }

  let statusToken: string;
  let nextIndex: number;
  if (tokens[0] === "--status") {
    if (tokens.length < 2) {
      return "Missing value for --status. Use --status approved, rejected or duplicate.";
    }
    statusToken = tokens[1];
    nextIndex = 2;
  } else if (tokens[0].startsWith("--status=")) {
    statusToken = tokens[0].slice("--status=".length);
    if (!statusToken) {
      return "Missing value for --status. Use --status approved, rejected or duplicate.";
    }
    nextIndex = 1;
  } else {
    return PROPOSAL_HISTORY_USAGE;
  }

  const normalized = statusToken.toLowerCase();
  if (!PROPOSAL_HISTORY_STATUS_VALUES.includes(normalized as ProposalHistoryStatus)) {
    return `Expected --status approved, rejected or duplicate, got "${safeOneLine(statusToken, 40)}".`;
  }
  if (tokens.length > nextIndex + 1) return PROPOSAL_HISTORY_USAGE;
  return {
    status: normalized as ProposalHistoryStatus,
    limitRaw: tokens[nextIndex] ?? "",
  };
}

function cmdProposalHistory(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  if (!state.scope) return [PROPOSAL_HISTORY_SCOPE_MESSAGE];
  const parsed = parseProposalHistoryArg(arg);
  if (typeof parsed === "string") return [parsed];
  const requested = positiveInt(parsed.limitRaw, DEFAULT_LIST_LIMIT);
  if (typeof requested === "string") return [requested];
  const limit = Math.min(requested, MAX_LIST_LIMIT);
  const proposals = listProposalHistory(db, state.scope, limit, parsed.status);
  if (proposals.length === 0) {
    return [
      parsed.status
        ? `No ${parsed.status} proposals in ${safeOneLine(state.scope, 120)}.`
        : `No proposal history in ${safeOneLine(state.scope, 120)}.`,
    ];
  }
  return [
    ...table(
      ["status", "decided", "id", "memory", "note"],
      proposals.map((proposal) => [
        safeOneLine(proposal.status, 20),
        proposal.decidedAt !== null ? isoDate(proposal.decidedAt) : "-",
        safeOneLine(proposal.id, 80),
        proposalHistoryMemory(proposal),
        safeOneLine(proposal.note, 60),
      ]),
      paint,
    ),
    PROPOSAL_HISTORY_FOOTER,
  ];
}

function cmdProposalDecision(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  action: "approve" | "reject",
  paint: Painter,
): string[] {
  if (!state.scope) return [PROPOSAL_SCOPE_MESSAGE];
  if (!arg) return ["Missing proposal id. Use the id column of `proposals`."];
  const proposal = getProposal(db, state.scope, arg);
  if (!proposal) return ["Proposal not found."];
  const review =
    proposal.correction || proposal.correctionInvalid
      ? correctionReviewState(db, proposal)
      : null;
  const requiredPhrase =
    action === "approve" && review?.record && review.record.pinned !== 0
      ? `approve pinned ${proposal.id}`
      : undefined;
  state.pendingProposal = {
    action,
    id: proposal.id,
    repo: proposal.repo,
    expectedNote: proposal.note,
    ...(requiredPhrase ? { requiredPhrase } : {}),
  };
  const verb = action === "approve" ? "Approve" : "Reject";
  if (review) {
    const lines = [
      paint.bold(
        `${verb} correction proposal ${safeOneLine(proposal.id, 80)} in ${safeOneLine(proposal.repo, 120)}?`,
      ),
      correctionTargetLine(proposal, review),
      ...correctionReviewLines(proposal, review),
    ];
    if (action === "approve") {
      lines.push(
        "Effect: approval atomically saves the proposed replacement, marks the reviewed target historical (superseded by the replacement), and records this decision. Nothing is overwritten automatically.",
      );
      if (requiredPhrase) {
        lines.push(
          "This target memory is pinned. Approving a correction to a pinned memory requires explicit additional confirmation.",
          `Type \`${requiredPhrase}\` exactly to approve, anything else to cancel:`,
        );
      } else {
        lines.push("Type y to approve, anything else to cancel:");
      }
    } else {
      lines.push("Rejecting leaves memories unchanged. Type y to reject, anything else to cancel:");
    }
    return lines;
  }
  return [
    paint.bold(
      `${verb} proposal ${safeOneLine(proposal.id, 80)} in ${safeOneLine(proposal.repo, 120)}?`,
    ) + ` "${safeOneLine(proposal.note, 80)}"`,
    `Type y to ${action}, anything else to cancel:`,
  ];
}

const CONSOLIDATE_SCOPE_MESSAGE = "Consolidate needs one repo. Run `repo <key>` first (see `repos`).";
const MAX_CONSOLIDATE_LIMIT = 100;

function cmdConsolidate(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  if (!state.scope) return [CONSOLIDATE_SCOPE_MESSAGE];
  const requested = positiveInt(arg, DEFAULT_CONSOLIDATE_LIMIT);
  if (typeof requested === "string") return [requested];
  const maxCandidates = Math.min(requested, MAX_CONSOLIDATE_LIMIT);
  let report;
  try {
    report = analyzeRepo(db, state.scope, { maxCandidates });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`Could not analyze ${safeOneLine(state.scope, 120)}: ${safeOneLine(message, 160)}`];
  }
  const repo = safeOneLine(state.scope, 120);
  const lines = [
    paint.bold(`Consolidation report: ${repo}`),
    `Analyzed ${report.totalMemories} live memor${report.totalMemories === 1 ? "y" : "ies"}. Read-only; nothing was changed.`,
  ];
  if (report.candidates.length === 0) {
    lines.push("No stale, redundant or possibly contradicted findings.");
    return lines;
  }
  const count = (issue: string) => report.candidates.filter((c) => c.issue === issue).length;
  const parts = [
    count("stale") > 0 ? `${count("stale")} stale` : "",
    count("redundant") > 0 ? `${count("redundant")} redundant` : "",
    count("contradicted") > 0 ? `${count("contradicted")} possibly contradicted` : "",
  ].filter(Boolean);
  lines.push(
    `Found ${report.candidates.length} finding${report.candidates.length === 1 ? "" : "s"} (up to ${maxCandidates}): ${parts.join(", ")}.`,
    "",
  );
  for (const candidate of report.candidates) {
    const label =
      candidate.issue === "stale"
        ? "stale"
        : candidate.issue === "redundant"
          ? "redundant, heuristic"
          : "possibly contradicted, heuristic";
    const related = candidate.relatedIds && candidate.relatedIds.length > 0
      ? ` (related: ${candidate.relatedIds.map((id) => `#${id}`).join(", ")})`
      : "";
    lines.push(
      `[${label}] #${candidate.memory.row_id}${related}  ${safeOneLine(candidate.memory.note, 90)}`,
      `  Why: ${safeOneLine(candidate.details, 160)}`,
    );
  }
  lines.push(
    "",
    "Redundant and possibly contradicted findings are heuristic text-similarity guesses, not confirmed contradictions; review each with `show <id>`.",
    "To retire an outdated memory with its replacement: `supersede <old-id> <new-id>` (asks first). Nothing is changed automatically.",
  );
  return lines;
}

const SUPERSEDE_USAGE = "Usage: supersede <old-id> <new-id>";

function parseSupersedeArgs(arg: string): { oldId: string; newId: string } | string {
  const parts = arg.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 2) return SUPERSEDE_USAGE;
  return { oldId: parts[0], newId: parts[1] };
}

function supersedeTarget(
  db: Database.Database,
  state: InspectorState,
  rawId: string,
): MemoryLifecycleRecord | string {
  const record = getMemoryLifecycleRecord(db, rawId);
  if (!record) return `Memory ${safeOneLine(rawId, 80)} not found. Nothing was changed.`;
  if (state.scope && record.repo !== state.scope) {
    return (
      `Memory ${record.row_id} belongs to ${safeOneLine(record.repo, 120)}, not ${safeOneLine(state.scope, 120)}. ` +
      `Run \`repo ${safeOneLine(record.repo, 120)}\` or \`repo all\` first. Nothing was changed.`
    );
  }
  return record;
}

function describeLifecycleRecord(
  record: MemoryLifecycleRecord,
  role: string,
  paint: Painter,
): string[] {
  const state = record.valid_to === null ? "live" : `superseded ${isoDate(record.valid_to)}`;
  return [
    paint.bold(
      `${role}: #${record.row_id} [${safeOneLine(record.type, 30)}] (${state}, updated ${isoDate(record.updated_at)})`,
    ),
    ...safeMultiline(record.note).map((line) => `  ${line}`),
  ];
}

function cmdSupersedePreview(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  if (!state.scope) {
    return ["Supersede needs one repo. Run `repo <key>` first (see `repos`)."];
  }
  const parsed = parseSupersedeArgs(arg);
  if (typeof parsed === "string") return [parsed];
  const oldTarget = supersedeTarget(db, state, parsed.oldId);
  if (typeof oldTarget === "string") return [oldTarget];
  if (oldTarget.valid_to !== null) {
    return [`Memory ${oldTarget.row_id} is already superseded; nothing was changed.`];
  }
  const newTarget = supersedeTarget(db, state, parsed.newId);
  if (typeof newTarget === "string") return [newTarget];
  if (newTarget.valid_to !== null) {
    return [
      `Memory ${newTarget.row_id} is already superseded and cannot replace memory ${oldTarget.row_id}. Nothing was changed.`,
    ];
  }
  if (oldTarget.row_id === newTarget.row_id) {
    return [`Memory ${oldTarget.row_id} cannot supersede itself. Nothing was changed.`];
  }
  if (oldTarget.repo !== newTarget.repo) {
    return [
      `Memory ${oldTarget.row_id} (${safeOneLine(oldTarget.repo, 120)}) and memory ${newTarget.row_id} ` +
        `(${safeOneLine(newTarget.repo, 120)}) are in different repositories; supersession must stay within one repository. Nothing was changed.`,
    ];
  }
  if (wouldCreateSupersedeCycle(db, oldTarget.row_id, newTarget.row_id)) {
    return [
      `Superseding memory ${oldTarget.row_id} with memory ${newTarget.row_id} would create a supersession cycle. Nothing was changed.`,
    ];
  }
  state.pendingSupersede = {
    oldRowId: oldTarget.row_id,
    newRowId: newTarget.row_id,
    repo: oldTarget.repo,
    oldFingerprint: memoryLifecycleFingerprint(oldTarget),
    newFingerprint: memoryLifecycleFingerprint(newTarget),
  };
  return [
    paint.bold(
      `Supersede memory ${oldTarget.row_id} with memory ${newTarget.row_id} in ${safeOneLine(oldTarget.repo, 120)}?`,
    ),
    ...describeLifecycleRecord(oldTarget, "Old (becomes historical)", paint),
    ...describeLifecycleRecord(newTarget, "Replacement (stays live)", paint),
    "Effect: the old memory stops appearing in recall, search and context output; its row, changelog and a supersedes link are kept. Nothing is deleted. If either memory changes before you confirm, nothing is written.",
    "Type y to supersede, anything else to cancel:",
  ];
}

function confirmSupersede(db: Database.Database, state: InspectorState, answer: string): string[] {
  const pending = state.pendingSupersede;
  state.pendingSupersede = null;
  if (!pending) return [];
  if (!/^(y|yes)$/i.test(answer.trim())) {
    return ["Cancelled. Nothing was superseded."];
  }
  let result;
  try {
    result = supersedeMemory(db, {
      id: pending.oldRowId,
      supersededBy: pending.newRowId,
      expected: {
        oldFingerprint: pending.oldFingerprint,
        replacementFingerprint: pending.newFingerprint,
        repo: pending.repo,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`Error: ${terminalSafe(message)} Nothing was superseded.`];
  }
  switch (result.status) {
    case "superseded":
      return [
        `Superseded memory ${pending.oldRowId} with memory ${pending.newRowId}. Recall, search and context no longer return the old memory; its row and history are preserved.`,
      ];
    case "already_superseded":
      return [`Memory ${pending.oldRowId} is already superseded; nothing changed.`];
    case "stale":
      return [
        `Memory ${pending.oldRowId} or memory ${pending.newRowId} changed after the preview. Nothing was superseded. ` +
          `Run \`supersede ${pending.oldRowId} ${pending.newRowId}\` again to review and reconfirm.`,
      ];
    case "not_found":
    case "replacement_not_found":
      return [`${terminalSafe(result.message)} Nothing was superseded.`];
    case "invalid_scope":
    case "cycle":
      return [terminalSafe(result.message)];
  }
}

const HISTORY_USAGE = "Usage: history <id>";
const RETIRE_USAGE = "Usage: retire <id>";

function lifecycleTarget(
  db: Database.Database,
  state: InspectorState,
  rawId: string,
): MemoryLifecycleRecord | string {
  if (!rawId) return "Missing id. Use the number in the id column of `list`.";
  const record = getMemoryLifecycleRecord(db, rawId);
  if (!record) return `Memory ${safeOneLine(rawId, 80)} not found.`;
  if (state.scope && record.repo !== state.scope) {
    return (
      `Memory ${record.row_id} belongs to ${safeOneLine(record.repo, 120)}, not ${safeOneLine(state.scope, 120)}. ` +
      `Run \`repo ${safeOneLine(record.repo, 120)}\` or \`repo all\` first.`
    );
  }
  return record;
}

interface ParsedChangelog {
  entries: unknown[];
  problem?: string;
}

function readChangelog(record: MemoryLifecycleRecord): ParsedChangelog {
  let parsed: unknown;
  try {
    parsed = record.metadata_json.trim() === "" ? {} : JSON.parse(record.metadata_json);
  } catch {
    return { entries: [], problem: "recorded metadata is not valid JSON; changelog unavailable" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { entries: [], problem: "recorded metadata is not an object; changelog unavailable" };
  }
  const changelog = (parsed as Record<string, unknown>).changelog;
  if (changelog === undefined) return { entries: [] };
  if (!Array.isArray(changelog)) {
    return { entries: [], problem: "recorded changelog is not a list; unavailable" };
  }
  return { entries: changelog };
}

function latestSupersededEntry(
  entries: unknown[],
): { found: false } | { found: true; entry: Record<string, unknown> } {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (row.action !== "superseded") continue;
    return { found: true, entry: row };
  }
  return { found: false };
}

type ReplacementReference =
  | { kind: "none" }
  | { kind: "malformed"; reason: string }
  | { kind: "unverifiable_legacy"; numeric: number }
  | {
      kind: "verified";
      stableId: string;
      source: "changelog" | "edge";
      record: MemoryLifecycleRecord | null;
    };

function supersedesEdgeStableId(
  db: Database.Database,
  oldStableId: string,
): { status: "found"; stableId: string } | { status: "none" } | { status: "ambiguous" } {
  try {
    const rows = db
      .prepare("SELECT src_id FROM memory_edges WHERE type = 'supersedes' AND dst_id = ?")
      .all(oldStableId) as Array<{ src_id: unknown }>;
    if (rows.length === 0) return { status: "none" };
    if (rows.length > 1) return { status: "ambiguous" };
    const source = rows[0]?.src_id;
    if (typeof source !== "string" || source.trim() === "") return { status: "ambiguous" };
    return { status: "found", stableId: source.trim() };
  } catch {
    return { status: "ambiguous" };
  }
}

function replacementReference(
  db: Database.Database,
  record: MemoryLifecycleRecord,
  entry: Record<string, unknown>,
): ReplacementReference {
  const hasNumeric = Object.hasOwn(entry, "superseded_by");
  const hasStable = Object.hasOwn(entry, "superseded_by_id");
  if (!hasNumeric && !hasStable) return { kind: "none" };
  let numeric: number | undefined;
  if (hasNumeric) {
    const value = entry.superseded_by;
    if (typeof value === "number" && Number.isInteger(value) && value > 0) numeric = value;
    else return { kind: "malformed", reason: "malformed numeric replacement reference" };
  }
  let stableFromEntry: string | undefined;
  if (hasStable) {
    const value = entry.superseded_by_id;
    if (typeof value === "string" && value.trim() !== "") stableFromEntry = value.trim();
    else return { kind: "malformed", reason: "malformed stable replacement reference" };
  }
  if (stableFromEntry !== undefined) {
    return {
      kind: "verified",
      stableId: stableFromEntry,
      source: "changelog",
      record: getMemoryLifecycleRecordByStableId(db, stableFromEntry),
    };
  }
  // Legacy numeric-only entries: reuse recorded edge provenance when it is unambiguous.
  const edge = supersedesEdgeStableId(db, record.id);
  if (edge.status === "found") {
    return {
      kind: "verified",
      stableId: edge.stableId,
      source: "edge",
      record: getMemoryLifecycleRecordByStableId(db, edge.stableId),
    };
  }
  if (edge.status === "ambiguous") {
    return { kind: "malformed", reason: "ambiguous supersession provenance" };
  }
  return { kind: "unverifiable_legacy", numeric: numeric as number };
}

function replacementStatusLine(
  record: MemoryLifecycleRecord,
  reference: ReplacementReference,
): string {
  switch (reference.kind) {
    case "none":
      return "Replacement: none (retired without a replacement)";
    case "malformed":
      return `Replacement: unverifiable (${reference.reason})`;
    case "unverifiable_legacy":
      return `Replacement: legacy reference #${reference.numeric} (unverifiable: no stable replacement reference is recorded; the row id may have been reused)`;
    case "verified": {
      const stable = safeOneLine(reference.stableId, 120);
      const provenance = reference.source === "edge" ? ", from recorded edge provenance" : "";
      const replacement = reference.record;
      if (!replacement) {
        return `Replacement: missing (stable id ${stable} no longer exists; it may have been deleted)`;
      }
      if (replacement.repo !== record.repo) {
        return `Replacement: in another repository (stable id ${stable}; not shown in ${safeOneLine(record.repo, 120)})`;
      }
      const state =
        replacement.valid_to === null
          ? `live (updated ${isoDate(replacement.updated_at)})`
          : `superseded ${isoDate(replacement.valid_to)} (historical)`;
      return `Replacement: #${replacement.row_id} - ${state} (stable id ${stable}${provenance})`;
    }
  }
}

function formatChangelogEntry(
  db: Database.Database,
  record: MemoryLifecycleRecord,
  entry: unknown,
): string {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return "  - (malformed history entry)";
  }
  const row = entry as Record<string, unknown>;
  const at =
    typeof row.at === "number" && Number.isFinite(row.at) && row.at > 0
      ? isoDate(row.at)
      : "unknown date";
  if (row.action === "superseded") {
    const reference = (() => {
      try {
        return replacementReference(db, record, row);
      } catch {
        return { kind: "malformed", reason: "replacement reference could not be read" } as ReplacementReference;
      }
    })();
    let by: string;
    switch (reference.kind) {
      case "none":
        by = "without a replacement";
        break;
      case "malformed":
        by = `with an unreadable replacement reference (${reference.reason})`;
        break;
      case "unverifiable_legacy":
        by = `with legacy reference #${reference.numeric} (unverifiable)`;
        break;
      case "verified": {
        const stable = safeOneLine(reference.stableId, 120);
        const replacement = reference.record;
        if (!replacement) by = `with missing replacement (stable id ${stable})`;
        else if (replacement.repo !== record.repo) by = `with a replacement in another repository (stable id ${stable})`;
        else by = `by #${replacement.row_id} (stable id ${stable})`;
        break;
      }
    }
    const reason =
      typeof row.reason === "string" && row.reason.trim()
        ? `; reason: ${safeOneLine(row.reason, 160)}`
        : "";
    return `  - ${at} superseded ${by}${reason}`;
  }
  const action =
    typeof row.action === "string" && row.action.trim()
      ? safeOneLine(row.action, 40)
      : "recorded";
  const extras: string[] = [];
  if (typeof row.similarity === "number" && Number.isFinite(row.similarity)) {
    extras.push(`similarity ${row.similarity.toFixed(3)}`);
  }
  if (typeof row.merged_from === "number" && Number.isInteger(row.merged_from)) {
    extras.push(`merged from #${row.merged_from}`);
  }
  if (typeof row.previous_note === "string") {
    extras.push(`previous note: "${safeOneLine(row.previous_note, 160)}"`);
  }
  if (typeof row.reason === "string" && row.reason.trim()) {
    extras.push(`reason: ${safeOneLine(row.reason, 160)}`);
  }
  return `  - ${at} ${action}${extras.length > 0 ? ` (${extras.join(", ")})` : ""}`;
}

function cmdHistory(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  const parts = arg.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 1) return [HISTORY_USAGE];
  const target = lifecycleTarget(db, state, parts[0]);
  if (typeof target === "string") return [target];
  const changelog = readChangelog(target);
  const historical = target.valid_to !== null;
  const lines = [
    paint.bold(`Memory ${target.row_id}`) + paint.dim(`  (legacy id: ${safeOneLine(target.id, 120)})`),
    `Repo:     ${safeOneLine(target.repo, 120)}`,
    `Type:     ${safeOneLine(target.type, 30)}`,
    historical
      ? `Status:   superseded (historical; excluded from live recall and search)`
      : "Status:   live (active recall)",
    `Pinned:   ${target.pinned ? "yes" : "no"}`,
    `Created:  ${isoDate(target.created_at)}`,
    `Updated:  ${isoDate(target.updated_at)}`,
  ];
  if (target.valid_to !== null) {
    lines.push(`Superseded: ${isoDate(target.valid_to)}`);
    if (changelog.problem !== undefined) {
      lines.push("Replacement: unrecorded (recorded history is unavailable; no replacement can be verified)");
    } else {
      const latest = latestSupersededEntry(changelog.entries);
      if (!latest.found) {
        lines.push("Replacement: unrecorded (no supersession entry in recorded history)");
      } else {
        lines.push(replacementStatusLine(target, replacementReference(db, target, latest.entry)));
      }
    }
  }
  lines.push("Note:");
  for (const line of safeMultiline(target.note)) lines.push(`  ${line}`);
  lines.push("History:");
  if (changelog.problem !== undefined) {
    lines.push(`  (${changelog.problem})`);
  } else if (changelog.entries.length === 0) {
    lines.push("  no recorded changelog entries");
  } else {
    for (const entry of changelog.entries) {
      lines.push(formatChangelogEntry(db, target, entry));
    }
  }
  return lines;
}

function cmdRetirePreview(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  if (!state.scope) {
    return ["Retire needs one repo. Run `repo <key>` first (see `repos`)."];
  }
  const parts = arg.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 1) return [RETIRE_USAGE];
  const target = lifecycleTarget(db, state, parts[0]);
  if (typeof target === "string") return [`${target} Nothing was changed.`];
  if (target.valid_to !== null) {
    return [`Memory ${target.row_id} is already superseded (retired); nothing was changed.`];
  }
  const pinned = target.pinned !== 0;
  state.pendingRetire = {
    rowId: target.row_id,
    repo: target.repo,
    fingerprint: memoryLifecycleFingerprint(target),
    pinned,
  };
  const lines = [
    paint.bold(`Retire memory ${target.row_id} in ${safeOneLine(target.repo, 120)}?`),
    ...describeLifecycleRecord(target, "Memory (becomes historical)", paint),
    "Effect: the memory stops appearing in recall, search and context output; its row, changelog and history are preserved as historical. Nothing is deleted. Retirement does not name a replacement and is not undone from the inspector.",
  ];
  if (pinned) {
    lines.push(
      "This memory is pinned. Pinned memories are protected: retiring one removes it from active recall.",
      `Type \`retire pinned ${target.row_id}\` exactly to retire this pinned memory, anything else to cancel:`,
    );
  } else {
    lines.push("Type y to retire, anything else to cancel:");
  }
  return lines;
}

function confirmRetire(db: Database.Database, state: InspectorState, answer: string): string[] {
  const pending = state.pendingRetire;
  state.pendingRetire = null;
  if (!pending) return [];
  const cancelled = (): string[] => ["Cancelled. Nothing was retired."];
  const trimmed = answer.trim();
  if (pending.pinned) {
    if (trimmed !== `retire pinned ${pending.rowId}`) return cancelled();
  } else if (!/^(y|yes)$/i.test(trimmed)) {
    return cancelled();
  }
  let result;
  try {
    result = supersedeMemory(db, {
      id: pending.rowId,
      expected: { oldFingerprint: pending.fingerprint, repo: pending.repo },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`Error: ${terminalSafe(message)} Nothing was retired.`];
  }
  switch (result.status) {
    case "superseded":
      return [
        `Retired memory ${pending.rowId}. Active recall, search and context no longer return it; its row and history are preserved as historical.`,
      ];
    case "already_superseded":
      return [`Memory ${pending.rowId} is already superseded (retired); nothing was changed.`];
    case "stale":
      return [
        `Memory ${pending.rowId} changed after the preview. Nothing was retired. ` +
          `Run \`retire ${pending.rowId}\` again to review and reconfirm.`,
      ];
    case "not_found":
      return [`Memory ${pending.rowId} not found. Nothing was retired.`];
    case "invalid_scope":
      return [`Memory ${pending.rowId} is no longer in the previewed repository. Nothing was retired.`];
    case "replacement_not_found":
    case "cycle":
      return [`${terminalSafe(result.message)} Nothing was retired.`];
  }
}

const REVISE_USAGE = "Usage: revise <id> <new note>";

function parseRevisionArg(arg: string): { id: string; note: string } | string {
  if (!arg) return REVISE_USAGE;
  const space = arg.search(/\s/);
  if (space === -1) return REVISE_USAGE;
  const id = arg.slice(0, space);
  const note = arg.slice(space + 1).trim();
  if (!id || !note) return REVISE_USAGE;
  return { id, note };
}

function revisionConflictMessage(proposalId: string, conflictId: string, repo: string): string {
  return (
    `Cannot revise proposal ${safeOneLine(proposalId, 80)}: new note matches pending proposal ` +
    `${safeOneLine(conflictId, 80)} in ${safeOneLine(repo, 120)}. Both proposals were left unchanged.`
  );
}

function cmdProposalRevision(
  db: Database.Database,
  state: InspectorState,
  arg: string,
  paint: Painter,
): string[] {
  if (!state.scope) return [PROPOSAL_SCOPE_MESSAGE];
  const parsed = parseRevisionArg(arg);
  if (typeof parsed === "string") return [parsed];
  const proposal = getProposal(db, state.scope, parsed.id);
  if (!proposal) return ["Proposal not found."];
  if (proposal.status !== "pending") {
    return [
      `Proposal ${safeOneLine(proposal.id, 80)} is no longer pending ` +
        `(${safeOneLine(proposal.status, 40)}). Reload it with ` +
        `\`proposal ${safeOneLine(proposal.id, 80)}\` and try again.`,
    ];
  }
  const validated = validateProposalNote(parsed.note);
  if (!validated.ok) {
    return [
      `Revision rejected: ${validated.message} ` +
        `Proposal ${safeOneLine(proposal.id, 80)} is unchanged.`,
    ];
  }
  const conflictId = findPendingProposalConflict(
    db,
    proposal.repo,
    proposalDedupeKey(validated.note, proposal.correction?.memoryId),
    proposal.id,
  );
  if (conflictId) {
    return [revisionConflictMessage(proposal.id, conflictId, proposal.repo)];
  }
  state.pendingProposal = {
    action: "revise",
    id: proposal.id,
    repo: proposal.repo,
    expectedNote: proposal.note,
    newNote: validated.note,
  };
  if (proposal.correction || proposal.correctionInvalid) {
    const review = correctionReviewState(db, proposal);
    return [
      paint.bold(
        `Revise correction proposal ${safeOneLine(proposal.id, 80)} in ${safeOneLine(proposal.repo, 120)}?`,
      ),
      correctionTargetLine(proposal, review),
      ...correctionReviewLines(proposal, review),
      "New proposed replacement:",
      ...safeMultiline(validated.note).map((line) => `  ${line}`),
      "Type y to revise, anything else to cancel:",
    ];
  }
  return [
    paint.bold(
      `Revise proposal ${safeOneLine(proposal.id, 80)} in ${safeOneLine(proposal.repo, 120)}?`,
    ),
    `Current note: "${safeOneLine(proposal.note, 80)}"`,
    `New note:     "${safeOneLine(validated.note, 80)}"`,
    "Type y to revise, anything else to cancel:",
  ];
}

function memoryReference(rowId: number, memoryId: string): string {
  return `${rowId} (legacy: ${safeOneLine(memoryId, 120)})`;
}

function formatProposalDecision(
  action: "approve" | "reject",
  result: ProposalDecisionResult,
): string[] {
  switch (result.status) {
    case "approved": {
      const correction = result.proposal.correction;
      if (correction && !result.repeated) {
        return [
          `Approved correction proposal; saved replacement memory ${memoryReference(result.memoryRowId, result.memoryId)}; ` +
            `target memory #${correction.rowId} (stable id ${safeOneLine(correction.memoryId, 120)}) is now historical.`,
        ];
      }
      return [
        result.repeated
          ? `Proposal was already approved; memory ${memoryReference(result.memoryRowId, result.memoryId)} is unchanged.`
          : `Approved proposal; saved memory ${memoryReference(result.memoryRowId, result.memoryId)}.`,
      ];
    }
    case "duplicate": {
      const correction = result.proposal.correction;
      if (result.repeated) {
        return [
          `Proposal was already marked duplicate; existing memory ${memoryReference(result.memoryRowId, result.memoryId)} is unchanged.`,
        ];
      }
      if (correction) {
        return [
          `Correction proposal matches existing live memory ${memoryReference(result.memoryRowId, result.memoryId)}; ` +
            `existing memory and target memory #${correction.rowId} (stable id ${safeOneLine(correction.memoryId, 120)}) were left unchanged. Proposal marked duplicate.`,
        ];
      }
      return [
        `Proposal matches existing live memory ${memoryReference(result.memoryRowId, result.memoryId)}; existing memory was left unchanged. Proposal marked duplicate.`,
      ];
    }
    case "rejected":
      if (action === "reject") {
        return [
          result.repeated
            ? "Proposal was already rejected; nothing changed."
            : "Rejected proposal; no memory was created.",
        ];
      }
      return ["Proposal was already rejected; nothing was approved."];
    case "stale": {
      const safeId = safeOneLine(result.proposal.id, 80);
      const past = action === "approve" ? "approved" : "rejected";
      switch (result.staleReason) {
        case "correction_invalid":
          return [`Correction proposal metadata is unreadable. Nothing was ${past}; proposal ${safeId} remains pending.`];
        case "correction_target_missing":
          return [`Correction target memory is missing (it may have been deleted). Nothing was ${past}; proposal ${safeId} remains pending.`];
        case "correction_target_repository":
          return [`Correction target memory is no longer in ${safeOneLine(result.proposal.repo, 120)}. Nothing was ${past}; proposal ${safeId} remains pending.`];
        case "correction_target_retired":
          return [`Correction target memory is already superseded. Nothing was ${past}; proposal ${safeId} remains pending.`];
        case "correction_target_changed":
          return [
            `Correction target memory changed after the proposal was reviewed. Nothing was ${past}; ` +
              `reload it with \`proposal ${safeId}\` and reconfirm.`,
          ];
        case "correction_target_pinned":
          return [
            `Correction target memory is pinned; explicit pinned confirmation is required. Nothing was ${past}; ` +
              `run \`approve ${safeId}\` to review the pinned confirmation.`,
          ];
        default:
          return [
            `Proposal ${safeId} changed after the preview. Nothing was ${past}; ` +
              `reload it with \`proposal ${safeId}\` and reconfirm.`,
          ];
      }
    }
    case "not_found":
    case "failed":
      return [result.message];
  }
}

function proposalActionPast(action: PendingProposalDecision["action"]): string {
  switch (action) {
    case "approve":
      return "approved";
    case "reject":
      return "rejected";
    case "revise":
      return "revised";
  }
}

function formatProposalRevision(
  id: string,
  repo: string,
  result: ProposalRevisionResult,
): string[] {
  switch (result.status) {
    case "revised":
      return [
        `Revised proposal ${safeOneLine(result.proposal.id, 80)} in ` +
          `${safeOneLine(result.proposal.repo, 120)}; it remains pending. Approval is a separate action.`,
      ];
    case "rejected":
      return [
        `Revision rejected: ${result.message} Proposal ${safeOneLine(id, 80)} is unchanged.`,
      ];
    case "conflict":
      return [revisionConflictMessage(id, result.conflictId, repo)];
    case "stale": {
      const safeId = safeOneLine(id, 80);
      if (result.reason === "changed") {
        return [
          `Proposal ${safeId} changed after the preview. Reload it with ` +
            `\`proposal ${safeId}\` and try again.`,
        ];
      }
      if (result.reason === "decided") {
        const status = result.currentStatus
          ? ` (${safeOneLine(result.currentStatus, 40)})`
          : "";
        return [
          `Proposal ${safeId} is no longer pending${status}. Reload it with ` +
            `\`proposal ${safeId}\` and try again.`,
        ];
      }
      return [
        `Proposal ${safeId} is no longer available. Reload it with ` +
          `\`proposal ${safeId}\` and try again.`,
      ];
    }
    case "failed":
      return [result.message];
  }
}

function confirmProposalDecision(
  db: Database.Database,
  state: InspectorState,
  answer: string,
  options: InspectorOptions,
): string[] {
  const pending = state.pendingProposal;
  state.pendingProposal = null;
  if (!pending) return [];
  const trimmed = answer.trim();
  const requiredPhrase = pending.action === "revise" ? undefined : pending.requiredPhrase;
  const accepted =
    requiredPhrase !== undefined
      ? trimmed === requiredPhrase
      : /^(y|yes)$/i.test(trimmed);
  if (!accepted) {
    return [`Cancelled. Nothing was ${proposalActionPast(pending.action)}.`];
  }
  if (pending.action === "revise") {
    const result = revisePendingProposal(
      db,
      pending.repo,
      pending.id,
      pending.newNote,
      pending.expectedNote,
    );
    return formatProposalRevision(pending.id, pending.repo, result);
  }
  const result =
    pending.action === "approve"
      ? approvePendingProposal(
          db,
          pending.repo,
          pending.id,
          options.workspace ?? process.cwd(),
          pending.expectedNote,
          { acknowledgePinnedTarget: pending.requiredPhrase !== undefined },
        )
      : rejectPendingProposal(
          db,
          pending.repo,
          pending.id,
          pending.expectedNote,
        );
  return formatProposalDecision(pending.action, result);
}

const LEGACY_SHOW_LIMIT = 50;

/**
 * Split on whitespace, keeping "double-quoted" runs (with \" escapes) as one
 * word, so keys that contain spaces can be named. Null for an unclosed quote.
 */
function splitWords(arg: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  for (let i = 0; i < arg.length; i += 1) {
    const ch = arg[i];
    if (quoted) {
      if (ch === "\\" && i + 1 < arg.length) word += arg[++i];
      else if (ch === '"') quoted = false;
      else word += ch;
    } else if (ch === '"') {
      quoted = true;
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (quoted) return null;
  if (inWord) words.push(word);
  return words;
}

function parseAdoptArgs(arg: string): { key: string; ids?: number[]; dryRun: boolean } | string {
  const words = splitWords(arg);
  if (words === null) return "Unclosed quote. Quote a key that contains spaces: legacy adopt \"My Project\"";
  let key = "";
  let ids: number[] | undefined;
  let dryRun = false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    if (word === "--dry-run") {
      dryRun = true;
    } else if (word === "--ids" || word.startsWith("--ids=")) {
      const raw = word.includes("=") ? word.slice(word.indexOf("=") + 1) : words[++i] ?? "";
      const parts = raw.split(",").filter(Boolean);
      const parsed = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : NaN));
      if (parts.length === 0 || parsed.some((n) => !Number.isSafeInteger(n) || n < 1)) {
        return "--ids needs a comma-separated list of memory ids, for example --ids 1,4,9.";
      }
      ids = parsed;
    } else if (word.startsWith("-")) {
      return `Unknown option ${word}. Usage: legacy adopt <key> [--ids 1,4] [--dry-run]`;
    } else if (!key) {
      key = word;
    } else {
      return "Give one key. Usage: legacy adopt <key> [--ids 1,4] [--dry-run]";
    }
  }
  if (!key) return "Missing key. Usage: legacy adopt <key> [--ids 1,4] [--dry-run]";
  return { key, ids, dryRun };
}

function currentRepoKey(options: InspectorOptions): string | { error: string } {
  try {
    return canonicalRepoName(options.workspace ?? process.cwd()).canonical;
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Could not verify the repository identity." };
  }
}

/** `legacy`, `legacy show <key>`, `legacy adopt <key> [--ids ...] [--dry-run]`. */
function cmdLegacy(db: Database.Database, state: InspectorState, arg: string, options: InspectorOptions): string[] {
  const current = currentRepoKey(options);
  if (typeof current !== "string") return [current.error];
  const space = arg.search(/\s/);
  const sub = (space === -1 ? arg : arg.slice(0, space)).toLowerCase();
  const rest = space === -1 ? "" : arg.slice(space + 1).trim();

  if (sub === "") {
    return [
      ...formatKeyTable(db, listAdoptableKeys(db, current), current),
      "Review a key with `legacy show <key>`; adopt it into this repository with `legacy adopt <key>`.",
    ];
  }
  if (sub === "show") {
    const words = splitWords(rest);
    if (words === null) return ['Unclosed quote. Quote a key that contains spaces: legacy show "My Project"'];
    if (words.length !== 1) return ['Missing key. Usage: legacy show <key> (quote a key that contains spaces)'];
    const key = words[0];
    const rows = db
      .prepare("SELECT rowid AS row_id, type, note, valid_to FROM memories WHERE repo = ? ORDER BY rowid LIMIT ?")
      .all(key, LEGACY_SHOW_LIMIT + 1) as Array<{ row_id: number; type: string; note: string; valid_to: number | null }>;
    if (rows.length === 0) return [`No memories are stored under "${safeOneLine(key, 120)}".`];
    const lines = [`Memories stored under "${safeOneLine(key, 120)}" (read-only):`];
    for (const row of rows.slice(0, LEGACY_SHOW_LIMIT)) {
      lines.push(`  #${row.row_id} ${row.type}${row.valid_to === null ? "" : " (superseded)"}: ${safeOneLine(row.note, 100)}`);
    }
    if (rows.length > LEGACY_SHOW_LIMIT) lines.push(`  ... more than ${LEGACY_SHOW_LIMIT}; use \`legacy adopt ${safeOneLine(key, 60)} --dry-run\` for totals.`);
    return lines;
  }
  if (sub === "adopt") {
    const parsed = parseAdoptArgs(rest);
    if (typeof parsed === "string") return [parsed];
    const preview = previewAdopt(db, parsed.key, current, parsed.ids);
    if (typeof preview === "string") return [preview];
    const lines = formatPreview(preview);
    if (parsed.dryRun) return [...lines, "Dry run: nothing was changed."];
    state.pendingAdopt = { from: parsed.key, to: current, ids: parsed.ids };
    return [...lines, "Type y to adopt, anything else to cancel:"];
  }
  return [`Unknown legacy command: ${safeOneLine(sub, 40)}. Use \`legacy\`, \`legacy show <key>\` or \`legacy adopt <key>\`.`];
}

function confirmAdopt(db: Database.Database, state: InspectorState, answer: string): string[] {
  const pending = state.pendingAdopt;
  state.pendingAdopt = null;
  if (pending === null) return [];
  if (!/^(y|yes)$/i.test(answer.trim())) return ["Cancelled. Nothing was adopted."];
  const result = adoptLegacy(db, pending.from, pending.to, pending.ids);
  if (result.status === "error") return [result.message];
  const lines = [`Adopted ${result.preview.memories} memor${result.preview.memories === 1 ? "y" : "ies"} from "${safeOneLine(pending.from, 120)}" into "${safeOneLine(pending.to, 120)}".`];
  if (result.proposalsMoved > 0) lines.push(`Moved ${result.proposalsMoved} proposal(s).`);
  if (result.edgesTombstoned > 0) lines.push(`Tombstoned ${result.edgesTombstoned} relationship(s) that joined moved and unmoved memories.`);
  lines.push("Run `fossel compact` or `dedupe_repo` later if duplicates now exist; nothing was merged.");
  return lines;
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
  if (state.pendingProposal !== null) {
    return { lines: confirmProposalDecision(db, state, line, options), quit: false };
  }
  if (state.pendingSupersede !== null) {
    return { lines: confirmSupersede(db, state, line), quit: false };
  }
  if (state.pendingRetire !== null) {
    return { lines: confirmRetire(db, state, line), quit: false };
  }
  if (state.pendingAdopt !== null) {
    return { lines: confirmAdopt(db, state, line), quit: false };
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
      case "consolidate":
        return { lines: cmdConsolidate(db, state, arg, paint), quit: false };
      case "supersede":
        return { lines: cmdSupersedePreview(db, state, arg, paint), quit: false };
      case "history":
        return { lines: cmdHistory(db, state, arg, paint), quit: false };
      case "retire":
        return { lines: cmdRetirePreview(db, state, arg, paint), quit: false };
      case "legacy":
        return { lines: cmdLegacy(db, state, arg, options), quit: false };
      case "proposals":
      case "pending":
        return { lines: cmdProposals(db, state, paint), quit: false };
      case "proposal":
        return { lines: cmdProposal(db, state, arg, paint), quit: false };
      case "proposal-next":
        return { lines: cmdProposalNext(db, state, paint), quit: false };
      case "proposal-history":
        return { lines: cmdProposalHistory(db, state, arg, paint), quit: false };
      case "revise":
        return { lines: cmdProposalRevision(db, state, arg, paint), quit: false };
      case "approve":
        return { lines: cmdProposalDecision(db, state, arg, "approve", paint), quit: false };
      case "reject":
        return { lines: cmdProposalDecision(db, state, arg, "reject", paint), quit: false };
      default:
        return { lines: [`Unknown command: ${command}. Type "help".`], quit: false };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { lines: [`Error: ${message}`], quit: false };
  }
}

/** Call when input ends. Reports a decision that was still waiting for an answer. */
export function finishInspector(state: InspectorState): string[] {
  if (state.pendingDelete !== null) {
    state.pendingDelete = null;
    return ["Input ended before confirmation. Nothing was deleted."];
  }
  if (state.pendingProposal !== null) {
    const verb = proposalActionPast(state.pendingProposal.action);
    state.pendingProposal = null;
    return [`Input ended before confirmation. Nothing was ${verb}.`];
  }
  if (state.pendingSupersede !== null) {
    state.pendingSupersede = null;
    return ["Input ended before confirmation. Nothing was superseded."];
  }
  if (state.pendingRetire !== null) {
    state.pendingRetire = null;
    return ["Input ended before confirmation. Nothing was retired."];
  }
  if (state.pendingAdopt !== null) {
    state.pendingAdopt = null;
    return ["Input ended before confirmation. Nothing was adopted."];
  }
  return [];
}
