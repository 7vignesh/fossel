import type Database from "better-sqlite3";
import {
  MEMORY_TYPES,
  type MemoryRecord,
  type MemoryType,
} from "../db/client.js";
import { recordAccess } from "./access.js";
import { normalizeText } from "./dedupe.js";
import { embeddingsEnabled } from "./embeddings.js";
import { extractEntities, findEntityMatches } from "./entities.js";
import { findEdgeNeighbors } from "./edges.js";
import { findStaleFileRefs, type StaleFileRef } from "./file-refs.js";
import { formatAge } from "./source-agent.js";
import { neutralizeDelimiters, wrapUntrusted } from "./untrusted.js";
import { searchFts } from "./fts.js";
import type { ContextTraceStats } from "./decision-traces.js";
import {
  DEFAULT_DRIFT_WEIGHT,
  DEFAULT_FUSION_WEIGHTS,
  DEFAULT_RECENCY_HALF_LIFE_DAYS,
  DEFAULT_VECTOR_SCORE_FLOOR,
  fuseRrf,
  recencyDecay,
  type FusionWeights,
} from "./fusion.js";
import { vectorSearch } from "./vector-index.js";

export interface ContextRow extends MemoryRecord {
  source: "pinned" | "recent" | "search";
  rank?: number;
}

/** How many of the top FTS hits seed the one-hop edge expansion. Kept small so
 * traversal expands from the strongest anchors rather than the whole result
 * set, which would blur the signal. */
export const EDGE_SEED_COUNT = 3;

/** Only the top fused candidates can receive the near-tie drift bonus. */
export const DRIFT_CANDIDATES = 16;

const SECTION_TITLES: Record<MemoryType, string> = {
  convention: "Conventions",
  bug_fix: "Bug Fixes",
  reviewer_pattern: "Reviewer Patterns",
  decision: "Decisions",
  issue: "Issues",
  general: "General",
};

export function parseTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

export interface FetchContextOptions {
  /** Override the RRF leg weights. Exists so the benchmark can sweep them;
   * production callers use the measured defaults. */
  weights?: Partial<FusionWeights>;
  /** Override the minimum cosine a vector hit needs to enter the fusion.
   * Sweepable for the same reason. */
  vectorScoreFloor?: number;
  /** Restrict results to memories carrying these tags. Empty/undefined means
   * no filter (default behaviour). Matching is case-insensitive. */
  tags?: string[];
  /** How a multi-tag filter combines: "or" (default) keeps a memory sharing
   * any listed tag; "and" requires every listed tag. */
  tagMatch?: "and" | "or";
  /** Half-life in days for an optional recency decay on fused scores. 0 (the
   * default) disables decay. Sweepable; see lib/fusion.ts for the measured
   * decision to keep this off. */
  recencyHalfLifeDays?: number;
  /** Bonus for memories whose referenced files changed since they were written
   * (fused score x (1 + weight)). Defaults to DEFAULT_DRIFT_WEIGHT. Applies
   * only when `cwd` is given and is a git workspace; otherwise ranking is
   * unchanged. */
  driftWeight?: number;
  /** Workspace to check drift against. Used for ranking and optional markers. */
  cwd?: string;
  /** Skip pinned and recent rows, returning only query matches. Used by the
   * first-prompt hook so it never pads a query with unrelated recent memory. */
  searchOnly?: boolean;
  /** Set false when a caller will record access only for rows it actually
   * displays (the hook filters candidates before injection). Defaults true. */
  recordAccess?: boolean;
  /** Set false under restricted write policies so semantic retrieval never
   * backfills or rewrites derived embedding rows. Defaults true. */
  backfillEmbeddings?: boolean;
  /** Optional local diagnostic collector. Populated only when tracing is
   * enabled; selection and ranking are identical with or without it. */
  trace?: ContextTraceStats;
}

/**
 * Predicate for the optional tag filter. Returns true (keep) when no filter is
 * active, so callers that pass no tags are unaffected. Matching is
 * case-insensitive and compares whole tags, not substrings, because the stored
 * tags are discrete labels.
 */
export function makeTagFilter(
  filterTags: string[] | undefined,
  tagMatch: "and" | "or",
): (memory: MemoryRecord) => boolean {
  const wanted = (filterTags ?? [])
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag.length > 0);
  if (wanted.length === 0) {
    return () => true;
  }
  return (memory) => {
    const have = new Set(parseTags(memory.tags).map((tag) => tag.toLowerCase()));
    return tagMatch === "and"
      ? wanted.every((tag) => have.has(tag))
      : wanted.some((tag) => have.has(tag));
  };
}

/**
 * Collect a unified ranked list of memories for a repo:
 *   1. pinned (most recently updated first)
 *   2. recent non-pinned
 *   3. FTS search hits when `query` is provided
 *
 * The returned rows are deduplicated both by row_id and by normalized note
 * text so the same idea never appears twice in a single context block, even
 * if the database still has lingering near-duplicates that haven't been
 * collapsed by `dedupe_repo`.
 */
export function fetchRepoContext(
  db: Database.Database,
  repo: string,
  limit: number,
  query?: string,
  options: FetchContextOptions = {},
): ContextRow[] {
  return fetchRepoContextWithRefs(db, repo, limit, query, options, false).rows;
}

/** get_context also needs drift markers for pins and backfill, even without a query. */
export function fetchRepoContextWithRefs(
  db: Database.Database,
  repo: string,
  limit: number,
  query?: string,
  options: FetchContextOptions = {},
  includeMarkers = true,
) {
  let staleRefs: Map<number, StaleFileRef[]> | undefined;
  const traceStarted = Date.now();
  let ftsCount = 0;
  let vectorCount = 0;
  let entityCount = 0;
  let edgeCount = 0;
  let fusedCount = 0;
  let selectionTrace:
    | {
        candidateCount: number;
        selectedIds: string[];
        rejectedIds: string[];
        rejectionReasons: Record<string, number>;
      }
    | undefined;
  const weights: FusionWeights = {
    ...DEFAULT_FUSION_WEIGHTS,
    ...options.weights,
  };
  const vectorScoreFloor =
    options.vectorScoreFloor ?? DEFAULT_VECTOR_SCORE_FLOOR;
  const recencyHalfLifeDays =
    options.recencyHalfLifeDays ?? DEFAULT_RECENCY_HALF_LIFE_DAYS;
  const driftWeight = options.driftWeight ?? DEFAULT_DRIFT_WEIGHT;
  const driftActive = driftWeight > 0 && options.cwd !== undefined;
  const tagFilter = makeTagFilter(options.tags, options.tagMatch ?? "or");
  const tagFilterActive =
    (options.tags ?? []).some((tag) => tag.trim().length > 0);
  // With a tag filter the post-filter rejects most of a `limit`-sized fetch, so
  // widen the candidate pool to avoid under-filling when matching rows rank
  // below the cut. Bounded because `limit` itself is capped at 50 upstream.
  const fetchLimit = tagFilterActive ? Math.max(limit * 4, 50) : limit;
  const pinned = options.searchOnly
    ? []
    : (db
        .prepare(
          `
            SELECT rowid AS row_id, id, repo, type, note, tags, created_at, updated_at, pinned
            FROM memories
            WHERE repo = ? AND pinned = 1 AND valid_to IS NULL
            ORDER BY updated_at DESC
            LIMIT ?
          `,
        )
        .all(repo, fetchLimit) as MemoryRecord[]);
  let recent: MemoryRecord[] | undefined;

  // A preview and the final selection must apply exactly the same tag and dedup rules.
  const select = (matches: Iterable<MemoryRecord & { rank?: number }>, backfill = true) => {
    const rows: ContextRow[] = [];
    const seen = new Set<number>();
    const seenNormalized = new Set<string>();
    const stats = options.trace
      ? {
          candidateCount: 0,
          rejectedIds: [] as string[],
          rejectionReasons: {} as Record<string, number>,
        }
      : undefined;

    const noteRejection = (memory: MemoryRecord, reason: string) => {
      if (!stats) return;
      stats.rejectionReasons[reason] = (stats.rejectionReasons[reason] ?? 0) + 1;
      stats.rejectedIds.push(memory.id);
    };

    const push = (memory: MemoryRecord, source: ContextRow["source"], rank?: number) => {
      if (stats) stats.candidateCount += 1;
      if (seen.has(memory.row_id)) {
        noteRejection(memory, "duplicate_row_id");
        return;
      }
      if (!tagFilter(memory)) {
        noteRejection(memory, "tag_filter");
        return;
      }
      const normalized = normalizeText(memory.note);
      // Pinned rows always win their normalized slot, so we record them first
      // and let recent/search rows skip when they collide. We never dedupe an
      // empty normalized form (could happen for purely punctuation notes) so
      // those rare rows still surface.
      if (normalized && seenNormalized.has(normalized)) {
        noteRejection(memory, "duplicate_note");
        return;
      }
      seen.add(memory.row_id);
      if (normalized) {
        seenNormalized.add(normalized);
      }
      rows.push({ ...memory, source, rank });
    };

    const finish = (selected: ContextRow[]): ContextRow[] => {
      const finalRows = selected.slice(0, limit);
      if (stats) {
        if (selected.length > finalRows.length) {
          for (const row of selected.slice(limit)) {
            noteRejection(row, "selection_limit");
          }
        }
        selectionTrace = {
          candidateCount: stats.candidateCount,
          selectedIds: finalRows.map((row) => row.id),
          rejectedIds: stats.rejectedIds,
          rejectionReasons: stats.rejectionReasons,
        };
      }
      return finalRows;
    };

    for (const row of pinned) {
      push(row, "pinned");
    }

    for (const row of matches) {
      if (rows.length >= limit) {
        if (!stats) break;
        stats.candidateCount += 1;
        noteRejection(row, "selection_limit");
        continue;
      }
      push(row, "search", row.rank);
    }
    if (!backfill || options.searchOnly || rows.length >= limit) {
      return finish(rows);
    }
    recent ??= db
      .prepare(
        `
          SELECT rowid AS row_id, id, repo, type, note, tags, created_at, updated_at, pinned
          FROM memories
          WHERE repo = ? AND pinned = 0 AND valid_to IS NULL
          ORDER BY updated_at DESC, last_accessed_at DESC, access_count DESC
          LIMIT ?
        `,
      )
      .all(repo, fetchLimit) as MemoryRecord[];
    for (const row of recent) {
      if (rows.length >= limit) {
        if (!stats) break;
        stats.candidateCount += 1;
        noteRejection(row, "selection_limit");
        continue;
      }
      push(row, "recent");
    }
    return finish(rows);
  };

  let rows = select([], !query);
  if (query && rows.length < limit) {
    const ftsRows = searchFts(db, query, { repo, limit: fetchLimit }).rows;
    ftsCount = ftsRows.length;

    // Hybrid retrieval: when embeddings are enabled, run a semantic vector
    // search alongside FTS and fuse the two ranked lists with weighted
    // Reciprocal Rank Fusion. RRF rewards rows that rank highly in either list
    // without needing the two score scales to be comparable. The vector leg is
    // down-weighted because it is measurably the weaker retriever — see
    // lib/fusion.ts for the numbers behind the default. When embeddings are
    // disabled this collapses to the original FTS-only behavior.
    const vectorRows = embeddingsEnabled()
      ? vectorSearch(db, repo, query, fetchLimit, {
          backfill: options.backfillEmbeddings,
        }).filter((row) => row.score >= vectorScoreFloor)
      : [];
    vectorCount = vectorRows.length;

    // Entity retrieval: extract named entities from the query and find
    // memories that share them. This is a high-precision signal — sharing a
    // file path, function name, or ticket reference is a strong relevance
    // indicator.
    const queryEntities = extractEntities(query);
    const entityRows: MemoryRecord[] =
      queryEntities.length > 0
        ? findEntityMatches(db, repo, queryEntities, fetchLimit)
        : [];
    entityCount = entityRows.length;

    // Edge traversal (#65): one hop out from the top keyword hits, pulling in
    // their live neighbours so the model sees related memories a query's own
    // terms missed. Seeded from the FTS hits because they are the most
    // reliable anchor. Off unless `weights.edge > 0`; the sweep decides whether
    // it earns its place. The neighbour query filters tombstoned edges and
    // memories, so a live hit's `supersedes` edge never drags the old fact
    // back in.
    const edgeWeight = weights.edge ?? 0;
    const edgeRows: MemoryRecord[] =
      edgeWeight > 0 && ftsRows.length > 0
        ? findEdgeNeighbors(
            db,
            repo,
            ftsRows.slice(0, EDGE_SEED_COUNT).map((row) => row.row_id),
            fetchLimit,
          )
        : [];
    edgeCount = edgeRows.length;

    if (
      vectorRows.length > 0 ||
      entityRows.length > 0 ||
      edgeRows.length > 0 ||
      driftActive
    ) {
      const FTS_LIST = 0;
      const fusionLegs: Array<{ items: MemoryRecord[]; weight: number }> = [
        { items: ftsRows, weight: weights.fts },
        { items: vectorRows, weight: weights.vector },
      ];
      if (entityRows.length > 0) {
        fusionLegs.push({ items: entityRows, weight: weights.entity ?? 0.6 });
      }
      if (edgeRows.length > 0) {
        fusionLegs.push({ items: edgeRows, weight: edgeWeight });
      }
      const fused = fuseRrf<MemoryRecord>(
        fusionLegs,
        (memory) => memory.row_id,
      );
      fusedCount = fused.length;

      // Optional recency decay (#61). Off by default (half-life 0). When on,
      // scale each fused score by an exponential decay on how much older the
      // memory is than the newest in the fused set, then re-sort. Corpus-
      // relative age keeps this a pure function of the stored data, not the
      // wall clock. Pinned rows are already in `rows` from before fusion, so
      // their ordering is untouched regardless of decay.
      if (recencyHalfLifeDays > 0 && fused.length > 0) {
        const newest = Math.max(...fused.map((e) => e.item.updated_at));
        for (const entry of fused) {
          entry.score *= recencyDecay(
            newest - entry.item.updated_at,
            recencyHalfLifeDays,
          );
        }
        fused.sort(
          (a, b) =>
            b.score - a.score ||
            Math.min(...a.positions.values()) -
              Math.min(...b.positions.values()),
        );
      }

      function* matches() {
        for (const entry of fused) {
          // Preserve the BM25 rank for hits from the keyword leg.
          const position = entry.positions.get(FTS_LIST);
          const rank = position === undefined ? undefined : ftsRows[position]?.rank;
          yield { ...entry.item, rank };
        }
      }

      if (driftActive && fused.length > 0) {
        const top = fused.slice(0, DRIFT_CANDIDATES);
        const ids = new Set(top.map((entry) => entry.item.row_id));
        // A positive bonus can only reorder the prefix. All displayed rows
        // outside it (including pins and backfill) are already in this preview.
        if (includeMarkers) {
          rows = select(matches());
          for (const row of rows) ids.add(row.row_id);
        }
        staleRefs = findStaleFileRefs(db, [...ids], options.cwd!);
        let boosted = false;
        for (const entry of top) {
          if (staleRefs.has(entry.item.row_id)) {
            entry.score *= 1 + driftWeight;
            boosted = true;
          }
        }
        if (boosted) {
          fused.sort(
            (a, b) =>
              b.score - a.score ||
              Math.min(...a.positions.values()) -
                Math.min(...b.positions.values()),
          );
        }
        if (!includeMarkers || boosted) rows = select(matches());
      } else {
        rows = select(matches());
      }
    } else {
      rows = select(ftsRows);
    }
  }

  const accessedIds = rows.map((r) => r.row_id);
  if (includeMarkers && !staleRefs && options.cwd !== undefined) {
    staleRefs = findStaleFileRefs(db, accessedIds, options.cwd);
  }
  if (options.recordAccess !== false) {
    recordAccess(db, accessedIds);
  }
  if (options.trace) {
    const selected = selectionTrace ?? {
      candidateCount: 0,
      selectedIds: rows.map((row) => row.id),
      rejectedIds: [],
      rejectionReasons: {},
    };
    options.trace.sourceCounts = {
      pinned: pinned.length,
      recent: recent?.length ?? 0,
      ...(query
        ? {
            fts: ftsCount,
            vector: vectorCount,
            entity: entityCount,
            edge: edgeCount,
            fused: fusedCount,
          }
        : {}),
    };
    options.trace.candidateCount = selected.candidateCount;
    options.trace.selectedIds = selected.selectedIds;
    options.trace.rejectedIds = selected.rejectedIds;
    options.trace.rejectionReasons = selected.rejectionReasons;
    options.trace.latencyMs = Date.now() - traceStarted;
    options.trace.query = Boolean(query);
    options.trace.searchOnly = Boolean(options.searchOnly);
    options.trace.tagFilter = tagFilterActive;
  }

  return { rows, staleRefs };
}

export interface FormatContextOptions {
  repo: string;
  query?: string;
  format?: "text" | "markdown";
  /** Per-memory staleness advisories: files a memory references whose content
   * has changed since the memory was written. Rendered as an advisory marker,
   * following the conflict-review pattern — Fossel flags, the client's model
   * judges. */
  staleRefs?: Map<number, StaleFileRef[]>;
  /** Paths a note named but git could not resolve. Reported separately from
   * `staleRefs` so "never checked" does not read as "checked and current". */
  unverifiedRefs?: Map<number, string[]>;
  /** Harness that wrote each memory. When given, rows are tagged with
   * `[agent · 8m ago]` and a one-line receipt follows the header. */
  sourceAgents?: Map<number, string>;
  /** Unix seconds used for ages. Defaults to the current time. */
  now?: number;
}

interface Provenance {
  sourceAgents: Map<number, string>;
  now: number;
}

function provenanceTag(row: ContextRow, provenance?: Provenance): string {
  const agent = provenance?.sourceAgents.get(row.row_id);
  if (!provenance || !agent) {
    return "";
  }
  return ` [${agent} · ${formatAge(row.updated_at, provenance.now)}]`;
}

/** "Loaded 5 memories (3 claude-code, 1 codex) · newest 8m ago". */
function receiptLine(rows: ContextRow[], provenance: Provenance): string {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const agent = provenance.sourceAgents.get(row.row_id);
    if (agent) counts.set(agent, (counts.get(agent) ?? 0) + 1);
  }
  const byAgent = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([agent, count]) => `${count} ${agent}`)
    .join(", ");
  const newest = Math.max(...rows.map((row) => row.updated_at));
  const noun = rows.length === 1 ? "memory" : "memories";
  return (
    `Loaded ${rows.length} ${noun}${byAgent ? ` (${byAgent})` : ""}` +
    ` · newest ${formatAge(newest, provenance.now)}`
  );
}

/**
 * Render a unified list of memories into either a compact text block or a
 * markdown brief grouped by memory type. Both formats are designed to drop
 * straight into an LLM system message.
 */
export function formatContext(
  rows: ContextRow[],
  options: FormatContextOptions,
): string {
  const { repo, query, format = "text", staleRefs, unverifiedRefs } = options;
  const provenance: Provenance | undefined = options.sourceAgents
    ? {
        sourceAgents: options.sourceAgents,
        now: options.now ?? Math.floor(Date.now() / 1000),
      }
    : undefined;

  if (rows.length === 0) {
    if (format === "markdown") {
      return `# Fossel context: ${repo}\n\nNo memories found${query ? ` for "${query}"` : ""}.`;
    }
    return `No memories found for ${repo}${query ? ` matching "${query}"` : ""}.`;
  }

  const body =
    format === "markdown"
      ? formatMarkdown(rows, repo, query, staleRefs, unverifiedRefs, provenance)
      : formatText(rows, repo, query, staleRefs, unverifiedRefs, provenance);

  // Notes are attacker-influenced input to the reading model: frame them.
  return wrapUntrusted(body);
}

/**
 * Build the staleness marker for a memory, or an empty string when nothing it
 * references has drifted. Advisory only: it names the changed files and leaves
 * the judgment to the reader, matching the conflict-review notice pattern.
 */
function staleMarker(
  rowId: number,
  staleRefs?: Map<number, StaleFileRef[]>,
): string {
  const refs = staleRefs?.get(rowId);
  if (!refs || refs.length === 0) {
    return "";
  }
  const names = refs.map((ref) => ref.path).join(", ");
  const anyDirty = refs.some((ref) => ref.changedInWorkingTree);
  const verb = anyDirty ? "has uncommitted changes" : "changed";
  return ` ⚠ may be stale: ${names} ${verb} since this was written`;
}

/**
 * Advisory for a path the note named but git could not resolve.
 *
 * Distinct from the staleness marker on purpose: "unverified" means nothing
 * was ever checked (untracked, gitignored, or a made-up path), while "may be
 * stale" means the file was checked and has since changed. Collapsing the two
 * lets an agent read the absence of a warning as confirmation.
 */
function unverifiedMarker(
  rowId: number,
  unverifiedRefs?: Map<number, string[]>,
): string {
  const paths = unverifiedRefs?.get(rowId);
  if (!paths || paths.length === 0) {
    return "";
  }
  return ` ⓘ unverified: ${paths.join(", ")} (untracked)`;
}

function formatMarkdown(
  rows: ContextRow[],
  repo: string,
  query?: string,
  staleRefs?: Map<number, StaleFileRef[]>,
  unverifiedRefs?: Map<number, string[]>,
  provenance?: Provenance,
): string {
  const sections: string[] = [`# Fossel context: ${repo}`];
  if (query) {
    sections.push(`Query: \`${query}\``);
  }
  if (provenance) {
    sections.push(receiptLine(rows, provenance));
  }

  const render = (row: ContextRow) =>
    renderMarkdownRow(row, staleRefs, unverifiedRefs, provenance);

  const pinned = rows.filter((row) => row.pinned === 1);
  if (pinned.length > 0) {
    sections.push(["## 📌 Pinned", ...pinned.map(render)].join("\n"));
  }

  for (const type of MEMORY_TYPES) {
    const entries = rows.filter((row) => row.pinned !== 1 && row.type === type);
    if (entries.length === 0) {
      continue;
    }
    sections.push(
      [`## ${SECTION_TITLES[type]}`, ...entries.map(render)].join("\n"),
    );
  }

  return sections.join("\n\n");
}

function renderMarkdownRow(
  row: ContextRow,
  staleRefs?: Map<number, StaleFileRef[]>,
  unverifiedRefs?: Map<number, string[]>,
  provenance?: Provenance,
): string {
  return markdownRowParts(row, staleRefs, unverifiedRefs, provenance).join("");
}

function markdownRowParts(
  row: ContextRow,
  staleRefs?: Map<number, StaleFileRef[]>,
  unverifiedRefs?: Map<number, string[]>,
  provenance?: Provenance,
): [string, string, string] {
  const tags = parseTags(row.tags);
  const tagSuffix = tags.length > 0 ? ` _(${tags.join(", ")})_` : "";
  return [
    `- (${row.row_id}) `,
    row.note,
    `${tagSuffix}${provenanceTag(row, provenance)}${staleMarker(row.row_id, staleRefs)}${unverifiedMarker(row.row_id, unverifiedRefs)}`,
  ];
}

export interface BoundedContext {
  text: string;
  deliveredIds: number[];
  truncated: boolean;
}

/** Bound Markdown structurally: a partial note counts as delivered; completely omitted rows do not. */
export function formatBoundedContext(rows: ContextRow[], options: FormatContextOptions, limit: number): BoundedContext {
  if (rows.length === 0) return { text: "", deliveredIds: [], truncated: false };
  const provenance = options.sourceAgents
    ? { sourceAgents: options.sourceAgents, now: options.now ?? Math.floor(Date.now() / 1000) }
    : undefined;
  const groups = [
    { title: "## 📌 Pinned", rows: rows.filter((row) => row.pinned === 1) },
    ...MEMORY_TYPES.map((type) => ({ title: `## ${SECTION_TITLES[type]}`, rows: rows.filter((row) => row.pinned !== 1 && row.type === type) })),
  ].filter((group) => group.rows.length > 0).map((group) => ({
    title: group.title,
    entries: group.rows.map((row) => ({ row, parts: markdownRowParts(row, options.staleRefs, options.unverifiedRefs, provenance).map(neutralizeDelimiters) })),
  }));
  const title = neutralizeDelimiters(`# Fossel context: ${options.repo}${options.query ? `\n\nQuery: \`${options.query}\`` : ""}`);
  const receipt = provenance ? neutralizeDelimiters(receiptLine(rows, provenance)) : "";
  const framingSize = wrapUntrusted("").length;
  const fullSize = framingSize + title.length + (receipt ? receipt.length + 2 : 0) +
    groups.reduce((sum, group) => sum + 2 + group.title.length + group.entries.reduce((n, entry) => n + 1 + entry.parts.reduce((len, part) => len + part.length, 0), 0), 0);
  const truncated = fullSize > limit;
  const tail = truncated ? "\n\n[Fossel context truncated]" : "";
  // Counts only shrink after trimming, but a delivered subset can have a longer newest-age label.
  const receiptSlack = provenance && truncated
    ? Math.max(...rows.map((row) => formatAge(row.updated_at, provenance.now).length)) - formatAge(Math.max(...rows.map((row) => row.updated_at)), provenance.now).length
    : 0;
  let budget = limit - framingSize - title.length - tail.length - (receipt ? receipt.length + 2 + receiptSlack : 0);
  const selected: ContextRow[] = [];
  const sections: string[] = [];
  let done = false;
  for (const group of groups) {
    const lines: string[] = [];
    for (const entry of group.entries) {
      const [prefix, note, suffix] = entry.parts;
      const overhead = (lines.length === 0 ? group.title.length + 2 : 0) + 1 + prefix.length + suffix.length;
      if (overhead + note.length <= budget) {
        lines.push(`${prefix}${note}${suffix}`);
        selected.push(entry.row);
        budget -= overhead + note.length;
      } else {
        const room = budget - overhead;
        if (room > 0) {
          let partial = note.slice(0, room);
          if (/[\uD800-\uDBFF]$/.test(partial)) partial = partial.slice(0, -1);
          if (partial) {
            lines.push(`${prefix}${partial}${suffix}`);
            selected.push(entry.row);
          }
        }
        done = true;
        break;
      }
    }
    if (lines.length) sections.push(`${group.title}\n${lines.join("\n")}`);
    if (done) break;
  }
  if (selected.length === 0) return { text: "", deliveredIds: [], truncated };
  const header = provenance ? `${title}\n\n${neutralizeDelimiters(receiptLine(selected, provenance))}` : title;
  return {
    text: wrapUntrusted([header, ...sections].join("\n\n") + tail),
    deliveredIds: selected.map((row) => row.row_id),
    truncated,
  };
}

function formatText(
  rows: ContextRow[],
  repo: string,
  query?: string,
  staleRefs?: Map<number, StaleFileRef[]>,
  unverifiedRefs?: Map<number, string[]>,
  provenance?: Provenance,
): string {
  const header = query
    ? `Repository context for ${repo} (query: "${query}")`
    : `Repository context for ${repo}`;

  const lines: string[] = [header, `Total: ${rows.length}`];
  if (provenance) {
    lines.push(receiptLine(rows, provenance));
  }
  lines.push("");

  for (const row of rows) {
    const tags = parseTags(row.tags);
    const tagSuffix = tags.length > 0 ? ` [tags: ${tags.join(", ")}]` : "";
    const pinPrefix = row.pinned ? "📌 " : "";
    const sourceLabel = row.source === "search" ? " [match]" : "";
    lines.push(
      `- (${row.row_id} | ${row.type})${sourceLabel} ${pinPrefix}${row.note}${tagSuffix}` +
        `${provenanceTag(row, provenance)}` +
        `${staleMarker(row.row_id, staleRefs)}` +
        `${unverifiedMarker(row.row_id, unverifiedRefs)}`,
    );
  }

  return lines.join("\n");
}
