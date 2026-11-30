/**
 * Memory compaction.
 *
 * `compactMemories` is the library behind `fossel compact`. It is deterministic
 * and idempotent: a second run over the same data removes nothing. Steps, in
 * order:
 *
 *  1. Collapse exact duplicates (same repo, type and normalized note) among
 *     live memories. The survivor is the pinned row, then the newest, then the
 *     highest rowid. Edges are repointed and a `deduped` entry is recorded in
 *     the survivor's history, the same as `fossel init` and `doctor --fix`.
 *  2. Optionally delete superseded (tombstoned) rows. Off by default because
 *     tombstones are the history `supersede_memory` promises to keep.
 *  3. Run FTS5 `optimize`, checkpoint the WAL and VACUUM to return space to
 *     the filesystem.
 *
 * A dry run reports what steps 1 and 2 would remove and touches nothing.
 */

import type Database from "better-sqlite3";
import { statSync } from "node:fs";
import { repointEdges } from "./edges.js";
import { parseMetadata } from "./merge.js";

export interface CompactOptions {
  /** Report only; change nothing, including the database file. */
  dryRun?: boolean;
  /** Also delete superseded (valid_to IS NOT NULL) memories. */
  purgeSuperseded?: boolean;
}

export interface CompactReport {
  dryRun: boolean;
  /** Exact duplicates removed (or that would be, on a dry run), per repo. */
  duplicatesByRepo: Array<{ repo: string; removed: number }>;
  duplicatesRemoved: number;
  /** Superseded rows deleted (or that would be). Always 0 without the option. */
  supersededPurged: number;
  /** Rows in `memories`, live and superseded, before and after. */
  entriesBefore: number;
  entriesAfter: number;
  /** Database file plus WAL, in bytes. Equal on a dry run. */
  bytesBefore: number;
  bytesAfter: number;
  bytesReclaimed: number;
}

interface DuplicateGroup {
  note_normalized: string;
  type: string;
  count: number;
}

function duplicateGroups(db: Database.Database, repo: string): DuplicateGroup[] {
  return db
    .prepare(
      `
        SELECT note_normalized, type, COUNT(*) AS count
        FROM memories
        WHERE repo = ? AND note_normalized != '' AND valid_to IS NULL
        GROUP BY note_normalized, type
        HAVING COUNT(*) > 1
      `,
    )
    .all(repo) as DuplicateGroup[];
}

/**
 * Collapse exact-text duplicate memories under `repo`. Returns the number of
 * rows removed. Runs inside a single transaction so an interruption can't
 * leave the DB half-merged.
 *
 * "Exact" here means same `note_normalized` and same `memory_type`. Near
 * duplicates remain available via `dedupe_repo` with a similarity threshold.
 */
export function dedupeExact(db: Database.Database, repo: string): number {
  const groups = duplicateGroups(db, repo);

  if (groups.length === 0) {
    return 0;
  }

  let removed = 0;
  const tx = db.transaction(() => {
    for (const group of groups) {
      const rows = db
        .prepare(
          `
            SELECT rowid AS row_id, id, note, pinned, updated_at, metadata_json
            FROM memories
            WHERE repo = ? AND note_normalized = ? AND type = ? AND valid_to IS NULL
            ORDER BY pinned DESC, updated_at DESC, rowid DESC
          `,
        )
        .all(repo, group.note_normalized, group.type) as Array<{
        row_id: number;
        id: string;
        note: string;
        pinned: number;
        updated_at: number;
        metadata_json: string;
      }>;

      // Keep the first row (pinned wins, then most recent), drop the rest.
      const [keep, ...rest] = rows;
      if (!keep) continue;

      const drop = db.prepare("DELETE FROM memories WHERE rowid = ?");
      const saveHistory = db.prepare(
        "UPDATE memories SET metadata_json = ? WHERE rowid = ?",
      );
      const now = Math.floor(Date.now() / 1000);
      const metadata = parseMetadata(keep.metadata_json);
      const changelog = metadata.changelog ?? [];
      for (const row of rest) {
        // Keep the duplicate's relationships on the surviving row.
        repointEdges(db, row.id, keep.id);
        // Record what was removed, the way `dedupe_repo` does, so a wrong merge
        // is recoverable from the surviving memory's history.
        changelog.push({
          at: now,
          action: "deduped",
          similarity: 1,
          merged_from: row.row_id,
          previous_note: row.note,
        });
        drop.run(row.row_id);
        removed += 1;
      }
      metadata.changelog = changelog;
      saveHistory.run(JSON.stringify(metadata), keep.row_id);
    }
  });
  tx();
  return removed;
}

function countRows(db: Database.Database, where = "1 = 1"): number {
  return (
    db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE ${where}`).get() as {
      n: number;
    }
  ).n;
}

/** Size of the database file plus its WAL; a missing -wal file counts as 0. */
function databaseBytes(db: Database.Database): number {
  let bytes = 0;
  for (const path of [db.name, `${db.name}-wal`]) {
    try {
      bytes += statSync(path).size;
    } catch {
      // No -wal file after a checkpoint is normal.
    }
  }
  return bytes;
}

export function compactMemories(
  db: Database.Database,
  options: CompactOptions = {},
): CompactReport {
  const dryRun = options.dryRun ?? false;
  const purge = options.purgeSuperseded ?? false;

  const entriesBefore = countRows(db);
  const bytesBefore = databaseBytes(db);

  const repos = (
    db.prepare("SELECT DISTINCT repo FROM memories ORDER BY repo").all() as Array<{
      repo: string;
    }>
  ).map((row) => row.repo);

  const duplicatesByRepo: CompactReport["duplicatesByRepo"] = [];
  for (const repo of repos) {
    const removed = dryRun
      ? duplicateGroups(db, repo).reduce((sum, g) => sum + g.count - 1, 0)
      : dedupeExact(db, repo);
    if (removed > 0) {
      duplicatesByRepo.push({ repo, removed });
    }
  }
  const duplicatesRemoved = duplicatesByRepo.reduce((sum, r) => sum + r.removed, 0);

  let supersededPurged = 0;
  if (purge) {
    supersededPurged = countRows(db, "valid_to IS NOT NULL");
    if (!dryRun && supersededPurged > 0) {
      // The delete triggers keep FTS, embeddings, entities and file refs in
      // step, and tombstone the edges.
      db.prepare("DELETE FROM memories WHERE valid_to IS NOT NULL").run();
    }
  }

  if (dryRun) {
    return {
      dryRun,
      duplicatesByRepo,
      duplicatesRemoved,
      supersededPurged,
      entriesBefore,
      entriesAfter: entriesBefore - duplicatesRemoved - supersededPurged,
      bytesBefore,
      bytesAfter: bytesBefore,
      bytesReclaimed: 0,
    };
  }

  db.prepare("INSERT INTO memories_fts(memories_fts) VALUES ('optimize')").run();
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.exec("VACUUM");
  db.pragma("wal_checkpoint(TRUNCATE)");

  const bytesAfter = databaseBytes(db);
  return {
    dryRun,
    duplicatesByRepo,
    duplicatesRemoved,
    supersededPurged,
    entriesBefore,
    entriesAfter: countRows(db),
    bytesBefore,
    bytesAfter,
    bytesReclaimed: Math.max(0, bytesBefore - bytesAfter),
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatCompactReport(report: CompactReport): string[] {
  const lines = [
    report.dryRun ? "Dry run: nothing was changed." : "Compaction complete.",
    "",
    `Exact duplicates ${report.dryRun ? "that would be removed" : "removed"}: ${report.duplicatesRemoved}`,
  ];
  for (const { repo, removed } of report.duplicatesByRepo) {
    lines.push(`  ${repo}: ${removed}`);
  }
  lines.push(
    `Superseded memories ${report.dryRun ? "that would be purged" : "purged"}: ${report.supersededPurged}`,
    `Entries: ${report.entriesBefore} -> ${report.entriesAfter}`,
  );
  if (report.dryRun) {
    lines.push(`Database size: ${formatBytes(report.bytesBefore)} (unchanged on a dry run)`);
  } else {
    lines.push(
      `Database size: ${formatBytes(report.bytesBefore)} -> ${formatBytes(report.bytesAfter)} (reclaimed ${formatBytes(report.bytesReclaimed)})`,
    );
  }
  return lines;
}
