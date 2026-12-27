/**
 * Live query explanation, the library behind `fossel explain "<query>"`.
 *
 * Runs the same retrieval legs `get_context` runs for a query (BM25 keyword
 * search, the optional vector leg, entity matches, one-hop edge neighbours),
 * fuses them with the same weights, and reports for every hit which FTS tier
 * found it, its raw BM25 score, its fused RRF score and its position in each
 * leg. That is enough to see why a memory ranked where it did, or why it did
 * not appear at all.
 *
 * Read-only apart from the vector leg's lazy embedding backfill, which
 * `get_context` also performs. It does not record access, so explaining a
 * query never changes the stale-memory counts.
 */

import Database from "better-sqlite3";
import { runMigrations } from "../db/migrate.js";
import type { MemoryRecord } from "../db/client.js";
import { EDGE_SEED_COUNT, fetchRepoContext, type ContextRow } from "./context.js";
import { isSubstantivePrompt } from "./hook.js";
import { resolveRepo } from "./repo.js";
import { selectTopicRecallRows, TOPIC_RECALL_CANDIDATES, TOPIC_RECALL_MAX_MEMORIES, topicRecallEnabled } from "./topic-recall.js";
import { findEdgeNeighbors } from "./edges.js";
import { embeddingsEnabled } from "./embeddings.js";
import { extractEntities, findEntityMatches } from "./entities.js";
import { searchFts, tokenizeQuery, type FtsTier } from "./fts.js";
import { DEFAULT_FUSION_WEIGHTS, fuseRrf } from "./fusion.js";
import { vectorSearch } from "./vector-index.js";
import { wrapUntrusted } from "./untrusted.js";

/** Same default as the `get_context` tool, so the output matches what an agent sees. */
export const DEFAULT_EXPLAIN_LIMIT = 8;

export type TierLabel = "exact" | "OR" | "stemmed-prefix";

const TIER_LABELS: Record<FtsTier, TierLabel> = {
  AND: "exact",
  OR: "OR",
  prefix: "stemmed-prefix",
};

export interface ExplainHit {
  /** 1-based position after fusion. */
  position: number;
  row_id: number;
  id: string;
  type: string;
  note: string;
  /** FTS tier that found the row; null when only a non-keyword leg found it. */
  tier: TierLabel | null;
  /** Raw SQLite bm25() value (lower, i.e. more negative, is a better match). */
  bm25: number | null;
  /** Fused weighted-RRF score. */
  rrf: number;
  /** 1-based position in each leg that returned the row. */
  legs: { fts?: number; vector?: number; entity?: number; edge?: number };
  /** Cosine similarity from the vector leg, when it returned the row. */
  vectorScore: number | null;
}

export interface ExplainReport {
  query: string;
  repo: string;
  /** Terms the FTS tiers searched for, after tokenizing. */
  tokens: string[];
  /** Tier of the best keyword hit; null when the keyword search found nothing. */
  leadTier: TierLabel | null;
  /** Rows returned by each tier, before fusion adds other legs. */
  tierCounts: Record<TierLabel, number>;
  vectorEnabled: boolean;
  hits: ExplainHit[];
  /** Wall time for retrieval and fusion, in microseconds. */
  latencyMicros: number;
}

export function explainQuery(
  db: Database.Database,
  repo: string,
  query: string,
  limit: number = DEFAULT_EXPLAIN_LIMIT,
): ExplainReport {
  const started = process.hrtime.bigint();
  const weights = DEFAULT_FUSION_WEIGHTS;

  const fts = searchFts(db, query, { repo, limit });
  const vectorEnabled = embeddingsEnabled();
  const vectorRows = vectorEnabled ? vectorSearch(db, repo, query, limit) : [];

  const queryEntities = extractEntities(query);
  const entityRows: MemoryRecord[] =
    queryEntities.length > 0 ? findEntityMatches(db, repo, queryEntities, limit) : [];

  const edgeWeight = weights.edge ?? 0;
  const edgeRows: MemoryRecord[] =
    edgeWeight > 0 && fts.rows.length > 0
      ? findEdgeNeighbors(
          db,
          repo,
          fts.rows.slice(0, EDGE_SEED_COUNT).map((row) => row.row_id),
          limit,
        )
      : [];

  // Leg order is fixed so a leg's index identifies it after fusion.
  const legNames = ["fts", "vector", "entity", "edge"] as const;
  const legs: Array<{ items: MemoryRecord[]; weight: number }> = [
    { items: fts.rows, weight: weights.fts },
    { items: vectorRows, weight: weights.vector },
    { items: entityRows, weight: weights.entity ?? 0.6 },
    { items: edgeRows, weight: edgeWeight },
  ];
  const fused = fuseRrf<MemoryRecord>(legs, (memory) => memory.row_id);

  const bm25ByRow = new Map(fts.rows.map((row) => [row.row_id, row.rank]));
  const vectorScoreByRow = new Map(vectorRows.map((row) => [row.row_id, row.score]));

  const hits: ExplainHit[] = fused.slice(0, limit).map((entry, index) => {
    const legPositions: ExplainHit["legs"] = {};
    for (const [legIndex, position] of entry.positions) {
      legPositions[legNames[legIndex]] = position + 1;
    }
    const tier = fts.tiers.get(entry.item.row_id);
    return {
      position: index + 1,
      row_id: entry.item.row_id,
      id: entry.item.id,
      type: entry.item.type,
      note: entry.item.note,
      tier: tier ? TIER_LABELS[tier] : null,
      bm25: bm25ByRow.get(entry.item.row_id) ?? null,
      rrf: entry.score,
      legs: legPositions,
      vectorScore: vectorScoreByRow.get(entry.item.row_id) ?? null,
    };
  });

  const tierCounts: Record<TierLabel, number> = { exact: 0, OR: 0, "stemmed-prefix": 0 };
  for (const tier of fts.tiers.values()) {
    tierCounts[TIER_LABELS[tier]] += 1;
  }

  const elapsedNanos = process.hrtime.bigint() - started;
  return {
    query,
    repo,
    tokens: tokenizeQuery(query),
    // Not `fts.matched`: that reports "OR" for a prefix-only result.
    leadTier: fts.rows[0] ? TIER_LABELS[fts.tiers.get(fts.rows[0].row_id)!] : null,
    tierCounts,
    vectorEnabled,
    hits,
    latencyMicros: Number(elapsedNanos / 1000n),
  };
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function legSummary(hit: ExplainHit): string {
  const parts = Object.entries(hit.legs).map(([name, position]) => `${name}#${position}`);
  return parts.length > 0 ? parts.join(" ") : "-";
}

/** Render a report as plain text lines (no colour, safe to pipe). */
export function formatExplainReport(report: ExplainReport): string[] {
  const lines = [
    `Query: "${report.query}"`,
    `Repo: ${report.repo}`,
    `Tokens: ${report.tokens.length > 0 ? report.tokens.join(", ") : "(none)"}`,
    `Lead tier: ${report.leadTier ?? "none"}`,
    `Rows by tier: exact ${report.tierCounts.exact}, OR ${report.tierCounts.OR}, stemmed-prefix ${report.tierCounts["stemmed-prefix"]}`,
    `Vector leg: ${report.vectorEnabled ? "on" : "off (set FOSSEL_EMBEDDINGS=1)"}`,
    `Latency: ${report.latencyMicros} us`,
    "",
  ];

  if (report.tokens.length === 0) {
    lines.push("No searchable tokens: terms shorter than 2 characters and punctuation are dropped.");
  }
  if (report.hits.length === 0) {
    if (report.tokens.length > 0) {
      lines.push("No memory matched in any tier, and no entity, vector or edge leg found one.");
    }
    return lines;
  }

  const rows = report.hits.map((hit) => [
    String(hit.position),
    String(hit.row_id),
    hit.tier ?? "-",
    hit.bm25 === null ? "-" : hit.bm25.toPrecision(4),
    hit.rrf.toFixed(5),
    legSummary(hit),
    oneLine(hit.note, 60),
  ]);
  const header = ["#", "id", "tier", "bm25", "rrf", "legs", "note"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column].length)),
  );
  const render = (cells: string[]): string =>
    cells
      .map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column])))
      .join("  ");

  lines.push(render(header));
  for (const row of rows) {
    lines.push(render(row));
  }
  return lines;
}

export const MAX_TOPIC_EXPLAIN_SNAPSHOT_BYTES = 32 * 1024 * 1024;
export type TopicRecallPreviewStatus = "disabled" | "non-substantive" | "snapshot-too-large" | "no-candidates" | "below-gate" | "eligible";
export interface TopicRecallPreview {
  repo: string;
  enabled: boolean;
  status: TopicRecallPreviewStatus;
  sourceLogicalBytes: number | null;
  candidateCount: number;
  eligible: ContextRow[];
}

function topicSnapshot(source: Database.Database | undefined): { logicalBytes: number; image?: Buffer } {
  if (!source) return { logicalBytes: 0 };
  return source.transaction(() => {
    const pages = source.pragma("main.page_count", { simple: true }) as number;
    const pageSize = source.pragma("main.page_size", { simple: true }) as number;
    const logicalBytes = pages * pageSize;
    if (logicalBytes === 0 || logicalBytes > MAX_TOPIC_EXPLAIN_SNAPSHOT_BYTES) return { logicalBytes };
    return { logicalBytes, image: source.serialize() };
  }).deferred();
}

export function previewTopicRecall(
  source: Database.Database | undefined,
  cwd: string,
  prompt: string,
): TopicRecallPreview {
  const scope = new Database(":memory:");
  try {
    runMigrations(scope);
    const repo = resolveRepo(cwd, scope).canonical;
    const enabled = topicRecallEnabled(cwd);
    const base = { repo, enabled, sourceLogicalBytes: null, candidateCount: 0, eligible: [] };
    if (!enabled) return { ...base, status: "disabled" };
    if (!isSubstantivePrompt(prompt)) return { ...base, status: "non-substantive" };
    const snapshot = topicSnapshot(source);
    if (snapshot.logicalBytes > MAX_TOPIC_EXPLAIN_SNAPSHOT_BYTES) {
      return { ...base, status: "snapshot-too-large", sourceLogicalBytes: snapshot.logicalBytes };
    }
    if (!snapshot.image) return { ...base, status: "no-candidates", sourceLogicalBytes: 0 };
    // sqlite3_deserialize requires rollback-format headers even for a serialized WAL snapshot.
    snapshot.image[18] = 1;
    snapshot.image[19] = 1;
    const db = new Database(snapshot.image);
    try {
      runMigrations(db);
      const candidates = fetchRepoContext(db, repo, TOPIC_RECALL_CANDIDATES, prompt, { cwd, searchOnly: true, recordAccess: false });
      const eligible = selectTopicRecallRows(prompt, candidates, []);
      return {
        repo, enabled, sourceLogicalBytes: snapshot.logicalBytes, candidateCount: candidates.length, eligible,
        status: candidates.length === 0 ? "no-candidates" : eligible.length === 0 ? "below-gate" : "eligible",
      };
    } finally {
      db.close();
    }
  } finally {
    scope.close();
  }
}

function safeTopicLine(text: string, max: number): string {
  return oneLine(text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "?"), max);
}

export function formatTopicRecallPreview(report: TopicRecallPreview): string[] {
  const labels: Record<TopicRecallPreviewStatus, string> = {
    disabled: "disabled; enable with `fossel init --topic-recall`",
    "non-substantive": "prompt is not substantive; hook recall would skip it",
    "snapshot-too-large": "snapshot too large; not evaluated (no serialization or live-DB fallback)",
    "no-candidates": "no retrieval candidates",
    "below-gate": "candidates below the later-prompt relevance gate",
    eligible: "eligible matches",
  };
  const lines = [
    "Topic-recall preview for Claude Code, Codex, Pi, Kiro and Cursor (fresh session state)",
    `Repo: ${safeTopicLine(report.repo, 120)}`,
    `topicRecall: ${report.enabled ? "enabled" : "disabled"}`,
    `Result: ${labels[report.status]}`,
    "Snapshot limit: 32 MiB logical database size (includes WAL)",
  ];
  if (report.sourceLogicalBytes !== null) lines.push(`Source logical size: ${(report.sourceLogicalBytes / (1024 * 1024)).toFixed(2)} MiB`);
  if (["no-candidates", "below-gate", "eligible"].includes(report.status)) {
    lines.push(`Candidates: ${report.candidateCount} (limit ${TOPIC_RECALL_CANDIDATES})`);
    lines.push(`Eligible matches: ${report.eligible.length} (limit ${TOPIC_RECALL_MAX_MEMORIES})`);
    if (report.eligible.length) {
      const notes = report.eligible.map((row) => `  #${row.row_id} "${safeTopicLine(row.note, 80)}"`).join("\n");
      lines.push(...wrapUntrusted(notes).split("\n"));
    }
  }
  lines.push(
    "",
    "Preview only: no previously shown memories, existing session dedupe or rollback anchor. Previewed with the production later-prompt relevance gate; the first-prompt gate still applies first-substantive-prompt recall.",
    "Strict deployment rollback-anchor fallback is Codex-only: Claude Code UserPromptSubmit can also fire on automatic turns and its documented payload does not establish a human turn; Pi uses before_agent_start, Kiro uses its shared first-prompt/later-prompt topic gate, and Cursor delivers the queued prompt on the next postToolUse/postToolUseFailure, all with no rollback anchor.",
    "This does not prove hook delivery.",
  );
  return lines;
}
