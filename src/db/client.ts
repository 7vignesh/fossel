import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { runMigrations } from "./migrate.js";

export const MEMORY_TYPES = [
  "convention",
  "bug_fix",
  "reviewer_pattern",
  "decision",
  "issue",
  "general",
] as const;

export type MemoryType = (typeof MEMORY_TYPES)[number];

export interface MemoryRecord {
  row_id: number;
  id: string;
  repo: string;
  type: MemoryType;
  note: string;
  tags: string;
  created_at: number;
  updated_at: number;
  pinned: number;
}

export interface MemoryRecordWithMetadata extends MemoryRecord {
  metadata_json: string;
  note_normalized: string;
}

/** How long a connection waits for a competing writer before SQLITE_BUSY. */
export const BUSY_TIMEOUT_MS = 10_000;

let dbInstance: Database.Database | null = null;

/**
 * Restrict the database directory to its owner (0700) and the database plus its
 * WAL/SHM sidecars to 0600. Memory text is private to the user and may hold
 * code details. POSIX only: Windows ACLs ignore mode bits. Best effort, since a
 * read-only mount or foreign owner must not stop the server from starting.
 */
export function restrictDbPermissions(dbPath: string, includeDir: boolean): void {
  if (process.platform === "win32" || dbPath === ":memory:") {
    return;
  }
  try {
    if (includeDir) {
      chmodSync(dirname(dbPath), 0o700);
    }
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(dbPath + suffix)) {
        chmodSync(dbPath + suffix, 0o600);
      }
    }
  } catch {
    /* best effort */
  }
}

export function initDb(dbPath: string): Database.Database {
  if (dbInstance) {
    return dbInstance;
  }

  const dir = dirname(dbPath);
  // Tighten a directory this call creates, and Fossel's own ~/.fossel (which
  // older versions created 0755). Any other existing parent (a project folder
  // via FOSSEL_DB_PATH) is the user's to manage.
  const ownDir = !existsSync(dir) || basename(dir) === ".fossel";
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);

  db.pragma("journal_mode = WAL");
  // Several agents in separate terminals share one database. Wait for a
  // competing writer instead of failing with SQLITE_BUSY.
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  restrictDbPermissions(dbPath, ownDir);

  dbInstance = db;
  return db;
}

export function getDb(): Database.Database {
  if (!dbInstance) {
    throw new Error("Database has not been initialized. Call initDb() first.");
  }

  return dbInstance;
}

export function closeDb(): void {
  if (!dbInstance) {
    return;
  }

  dbInstance.close();
  dbInstance = null;
}
