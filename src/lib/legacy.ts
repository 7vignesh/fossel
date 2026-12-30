/**
 * Legacy repository keys and their explicit, user-controlled adoption.
 *
 * Before physical repository identity, a repository without a usable remote was
 * keyed by its folder name (`proj`). Rows under such a key cannot be attributed
 * to one checkout, so they are never resolved from a workspace and never shown
 * to agents. A person can review them and adopt them into the current
 * repository with `fossel inspect legacy`.
 */

import type Database from "better-sqlite3";
import { clearIdfCache } from "./idf.js";
import {
  getMemoryLifecycleRecord,
  getMemoryLifecycleRecordByStableId,
  memoryLifecycleFingerprint,
} from "./memory.js";
import { safeMultiline, terminalSafe } from "./inspector.js";
import { isLegacyRepoKey, repoKeyLabel } from "./repo.js";

export interface RepoKeyCount {
  repo: string;
  live: number;
  superseded: number;
  proposals: number;
}

export interface AdoptPreview {
  from: string;
  to: string;
  /** Memory rows that would move (live and superseded). */
  memories: number;
  live: number;
  superseded: number;
  /** Pending and decided proposals that move with a whole-key adoption. */
  proposals: number;
  /** Live relationships that would be tombstoned because only one end moves. */
  splitEdges: number;
  /** Superseded memories whose replacement stays behind (selective adoption only). */
  splitSupersessions: number;
  rows: Array<{ row_id: number; id: string; type: string; note: string; valid_to: number | null }>;
}

export type AdoptResult =
  | { status: "adopted"; preview: AdoptPreview; proposalsMoved: number; edgesTombstoned: number }
  | { status: "error"; message: string };

/** Stored keys other than `exclude` that hold memories or proposals, legacy ones first. */
export function listAdoptableKeys(db: Database.Database, exclude?: string): RepoKeyCount[] {
  const rows = db
    .prepare(
      `
        SELECT repo,
          SUM(CASE WHEN src = 'm' AND valid_to IS NULL THEN 1 ELSE 0 END) AS live,
          SUM(CASE WHEN src = 'm' AND valid_to IS NOT NULL THEN 1 ELSE 0 END) AS superseded,
          SUM(CASE WHEN src = 'p' THEN 1 ELSE 0 END) AS proposals
        FROM (
          SELECT repo, valid_to, 'm' AS src FROM memories
          UNION ALL
          SELECT repo, NULL AS valid_to, 'p' FROM memory_proposals
        )
        GROUP BY repo
        ORDER BY repo
      `,
    )
    .all() as RepoKeyCount[];
  return rows
    .filter((row) => row.repo !== exclude)
    .sort((a, b) => Number(isLegacyRepoKey(b.repo)) - Number(isLegacyRepoKey(a.repo)) || a.repo.localeCompare(b.repo));
}

/** Legacy keys only. */
export function listLegacyKeys(db: Database.Database): RepoKeyCount[] {
  return listAdoptableKeys(db).filter((row) => isLegacyRepoKey(row.repo));
}

/**
 * Count-only notice for agents: a legacy key whose name equals this
 * repository's folder or repository name holds rows this repository cannot
 * see. Returns null when there is nothing to report. Never includes note text.
 */
export function legacyNoticeFor(db: Database.Database, canonical: string): string | null {
  const label = repoKeyLabel(canonical);
  if (!isLegacyRepoKey(label)) return null;
  // One indexed lookup on the matching key; no database-wide scan.
  const live = (db.prepare("SELECT COUNT(*) AS n FROM memories WHERE repo = ? AND valid_to IS NULL").get(label) as { n: number }).n;
  if (live === 0) return null;
  return `Fossel: ${live} older memor${live === 1 ? "y" : "ies"} saved under the folder name "${terminalSafe(label)}" ${live === 1 ? "is" : "are"} not shown for this repository. Ask the user to review them with \`fossel inspect legacy\`.`;
}

function parseIds(ids: number[] | undefined): number[] | undefined {
  return ids && ids.length > 0 ? [...new Set(ids)] : undefined;
}

/** What adopting `from` (or only `ids`) into `to` would change. Read-only. */
export function previewAdopt(
  db: Database.Database,
  from: string,
  to: string,
  ids?: number[],
): AdoptPreview | string {
  if (!from || !to) return "A source key and a destination repository are required.";
  if (from === to) return "The source key is the current repository; nothing to adopt.";
  const selected = parseIds(ids);

  let rows = db
    .prepare("SELECT rowid AS row_id, id, type, note, valid_to FROM memories WHERE repo = ? ORDER BY rowid")
    .all(from) as Array<{ row_id: number; id: string; type: string; note: string; valid_to: number | null }>;
  if (selected) {
    const known = new Set(rows.map((row) => row.row_id));
    const missing = selected.filter((id) => !known.has(id));
    if (missing.length > 0) {
      return `Memory id(s) ${missing.join(", ")} are not stored under "${terminalSafe(from)}". Nothing was changed.`;
    }
    const wanted = new Set(selected);
    rows = rows.filter((row) => wanted.has(row.row_id));
  }
  const proposals = selected
    ? 0
    : (db.prepare("SELECT COUNT(*) AS n FROM memory_proposals WHERE repo = ?").get(from) as { n: number }).n;
  if (rows.length === 0 && proposals === 0) {
    return `No memories or proposals are stored under "${terminalSafe(from)}".`;
  }

  // Relationships and supersession that would be split by moving only some rows.
  let splitEdges = 0;
  let splitSupersessions = 0;
  if (selected) {
    const moving = new Set(rows.map((row) => row.id));
    const edges = db
      .prepare("SELECT src_id, dst_id FROM memory_edges WHERE valid_to IS NULL AND (src_id IN (SELECT id FROM memories WHERE repo = ?) OR dst_id IN (SELECT id FROM memories WHERE repo = ?))")
      .all(from, from) as Array<{ src_id: string; dst_id: string }>;
    splitEdges = edges.filter((edge) => moving.has(edge.src_id) !== moving.has(edge.dst_id)).length;
    for (const row of rows) {
      if (row.valid_to === null) continue;
      const meta = db.prepare("SELECT metadata_json FROM memories WHERE rowid = ?").get(row.row_id) as { metadata_json: string };
      try {
        const changelog = (JSON.parse(meta.metadata_json) as { changelog?: Array<{ action?: string; superseded_by_id?: string }> }).changelog ?? [];
        const by = changelog.filter((entry) => entry.action === "superseded").at(-1)?.superseded_by_id;
        if (by && !moving.has(by)) splitSupersessions += 1;
      } catch {
        /* unreadable metadata is reported as no link */
      }
    }
  }

  return {
    from,
    to,
    memories: rows.length,
    live: rows.filter((row) => row.valid_to === null).length,
    superseded: rows.filter((row) => row.valid_to !== null).length,
    proposals,
    splitEdges,
    splitSupersessions,
    rows,
  };
}

/**
 * Move the rows into `to` in one transaction. Everything keyed by the memory
 * (FTS through the update trigger, embeddings, file references and entities by
 * rowid, edges and changelog by stable id) follows the row without being
 * rewritten. Note text is never edited. A failure at any step rolls back every
 * change.
 */
export function adoptLegacy(
  db: Database.Database,
  from: string,
  to: string,
  ids?: number[],
): AdoptResult {
  const selected = parseIds(ids);

  // The selection is read inside the write transaction: another writer cannot
  // delete a chosen row and reuse its rowid for another repository in between.
  const tx = db.transaction((): AdoptResult => {
    const preview = previewAdopt(db, from, to, selected);
    if (typeof preview === "string") return { status: "error", message: preview };
    const now = Math.floor(Date.now() / 1000);
    const moving = preview.rows.map((row) => row.row_id);
    const movingIds = new Set(preview.rows.map((row) => row.id));
    const fingerprintsBefore = new Map<string, string>();
    for (const rowId of moving) {
      const record = getMemoryLifecycleRecord(db, rowId);
      if (record) fingerprintsBefore.set(record.id, memoryLifecycleFingerprint(record));
    }

    // Live relationships that would join two repositories are tombstoned first,
    // the same way deleting an endpoint tombstones them.
    let edgesTombstoned = 0;
    if (selected) {
      const edges = db
        .prepare("SELECT src_id, dst_id, type FROM memory_edges WHERE valid_to IS NULL AND (src_id IN (SELECT id FROM memories WHERE repo = ?) OR dst_id IN (SELECT id FROM memories WHERE repo = ?))")
        .all(from, from) as Array<{ src_id: string; dst_id: string; type: string }>;
      const tombstone = db.prepare("UPDATE memory_edges SET valid_to = ? WHERE src_id = ? AND dst_id = ? AND type = ? AND valid_to IS NULL");
      for (const edge of edges) {
        if (movingIds.has(edge.src_id) !== movingIds.has(edge.dst_id)) {
          edgesTombstoned += tombstone.run(now, edge.src_id, edge.dst_id, edge.type).changes;
        }
      }
    }

    const select = db.prepare("SELECT metadata_json FROM memories WHERE rowid = ? AND repo = ?");
    const update = db.prepare("UPDATE memories SET repo = ?, metadata_json = ? WHERE rowid = ? AND repo = ?");
    for (const rowId of moving) {
      const raw = (select.get(rowId, from) as { metadata_json: string }).metadata_json;
      let metadata: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
      } catch {
        /* keep empty metadata */
      }
      const changelog = Array.isArray(metadata.changelog) ? (metadata.changelog as unknown[]) : [];
      changelog.push({ at: now, action: "adopted", from });
      metadata.changelog = changelog;
      update.run(to, JSON.stringify(metadata), rowId, from);
    }

    let proposalsMoved = 0;
    if (!selected) {
      // Pending proposals are unique per (repo, dedupe_key); a clash keeps that proposal under the old key.
      proposalsMoved = db.prepare("UPDATE OR IGNORE memory_proposals SET repo = ? WHERE repo = ?").run(to, from).changes;
      rebindCorrections(db, from, to, fingerprintsBefore);
    }
    db.prepare("INSERT OR IGNORE INTO repo_aliases (alias, canonical, created_at) VALUES (?, ?, ?)").run(to, to, now);
    return { status: "adopted", preview, proposalsMoved, edgesTombstoned };
  });

  try {
    const result = tx.immediate();
    if (result.status === "adopted") clearIdfCache();
    return result;
  } catch (error) {
    return {
      status: "error",
      message: `Adoption failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Pending corrections moved with their key still name the old repository and
 * the target's pre-adoption fingerprint, so approval would always call them
 * stale. A binding that was valid just before adoption is moved to the new
 * repository and fingerprint; one that was already stale is left untouched,
 * so it still fails approval for its real reason.
 */
function rebindCorrections(
  db: Database.Database,
  from: string,
  to: string,
  fingerprintsBefore: Map<string, string>,
): void {
  const pending = db
    .prepare("SELECT id, correction_target_json FROM memory_proposals WHERE repo = ? AND status = 'pending' AND correction_target_json IS NOT NULL")
    .all(to) as Array<{ id: string; correction_target_json: string }>;
  const write = db.prepare("UPDATE memory_proposals SET correction_target_json = ? WHERE id = ? AND repo = ?");
  for (const row of pending) {
    let binding: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.correction_target_json);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      binding = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const memoryId = typeof binding.memoryId === "string" ? binding.memoryId : "";
    if (binding.repo !== from || binding.fingerprint !== fingerprintsBefore.get(memoryId)) continue;
    const target = getMemoryLifecycleRecordByStableId(db, memoryId);
    if (!target || target.repo !== to) continue;
    binding.repo = to;
    binding.fingerprint = memoryLifecycleFingerprint(target);
    write.run(JSON.stringify(binding), row.id, to);
  }
}

export function formatKeyTable(rows: RepoKeyCount[], current: string): string[] {
  if (rows.length === 0) return ["No other repository keys hold memories."];
  const lines = ["key | kind | live | superseded | proposals"];
  for (const row of rows) {
    const kind = isLegacyRepoKey(row.repo) ? "legacy folder key" : row.repo.includes("~") ? "local checkout key" : "remote key";
    lines.push(`${terminalSafe(row.repo)} | ${kind} | ${row.live} | ${row.superseded} | ${row.proposals}`);
  }
  lines.push(`Current repository: ${terminalSafe(current)}`);
  return lines;
}

export function formatPreview(preview: AdoptPreview, showRows = 10): string[] {
  const lines = [
    `Adopt ${preview.memories} memor${preview.memories === 1 ? "y" : "ies"} (${preview.live} live, ${preview.superseded} superseded) from "${terminalSafe(preview.from)}" into "${terminalSafe(preview.to)}".`,
  ];
  if (preview.proposals > 0) lines.push(`${preview.proposals} proposal(s) under that key move with it.`);
  if (preview.splitEdges > 0) lines.push(`${preview.splitEdges} live relationship(s) between moved and unmoved memories would be tombstoned.`);
  if (preview.splitSupersessions > 0) lines.push(`${preview.splitSupersessions} superseded memor${preview.splitSupersessions === 1 ? "y has its" : "ies have their"} replacement left behind.`);
  for (const row of preview.rows.slice(0, showRows)) {
    const first = safeMultiline(row.note)[0] ?? "";
    lines.push(`  #${row.row_id} ${row.type}${row.valid_to === null ? "" : " (superseded)"}: ${first.length > 100 ? `${first.slice(0, 100)}...` : first}`);
  }
  if (preview.rows.length > showRows) lines.push(`  ... and ${preview.rows.length - showRows} more`);
  lines.push("Note text is not changed. Each moved memory records an `adopted` entry in its history.");
  return lines;
}
