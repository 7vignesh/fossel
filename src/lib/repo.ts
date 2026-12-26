import type Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { normalizeText } from "./dedupe.js";

export interface ResolvedRepo {
  canonical: string;
  cwd: string;
  gitRemote: string | null;
  source: "git-remote" | "folder" | "alias" | "input";
  aliases: string[];
}

interface AliasRow {
  alias: string;
  canonical: string;
}

const REMOTE_PATTERNS: Array<RegExp> = [
  // git@github.com:owner/repo.git, git@gitlab.com:group/sub/repo.git
  /^[^@\s]+@([^:]+):([^\s]+?)(?:\.git)?$/,
  // ssh://git@github.com/owner/repo.git
  /^ssh:\/\/[^@/]+@([^/]+)\/([^\s]+?)(?:\.git)?$/,
  // https://github.com/owner/repo.git, http://gitlab.com/group/sub/repo
  /^https?:\/\/(?:[^@/]+@)?([^/]+)\/([^\s]+?)(?:\.git)?$/,
  // git://github.com/owner/repo.git
  /^git:\/\/([^/]+)\/([^\s]+?)(?:\.git)?$/,
];

/**
 * Normalize a git remote URL to "owner/repo" (or "group/sub/repo" for nested
 * GitLab paths). Returns null when the URL cannot be parsed.
 */
export function normalizeGitRemote(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    return null;
  }

  for (const pattern of REMOTE_PATTERNS) {
    const match = pattern.exec(trimmed);
    if (!match) {
      continue;
    }

    const path = match[2]
      ?.replace(/^\/+/, "")
      .replace(/\\/g, "/")
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "");

    if (!path) {
      continue;
    }

    return path;
  }

  return null;
}

function readGitRemote(cwd: string, env?: NodeJS.ProcessEnv): string | null {
  const result = spawnSync("git", ["remote", "get-url", "origin"], {
    cwd,
    env,
    encoding: "utf8",
  });

  if (result.status !== 0) {
    return null;
  }

  const value = result.stdout.trim();
  return value.length > 0 ? value : null;
}

function detectFolderName(cwd: string): string {
  const name = basename(cwd);
  return name.length > 0 ? name : cwd;
}

/**
 * Folder name of the main checkout, shared by every linked worktree and
 * subdirectory of the same repository. `--git-common-dir` points at the main
 * `.git` directory (or a bare `name.git`) from any worktree. Null outside git.
 */
export function detectMainCheckoutName(cwd: string, env?: NodeJS.ProcessEnv): string | null {
  try {
    const result = spawnSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const out = result.status === 0 ? result.stdout.trim() : "";
    if (!out) {
      return null;
    }
    const commonDir = resolve(cwd, out);
    const name =
      basename(commonDir) === ".git"
        ? basename(dirname(commonDir))
        : basename(commonDir).replace(/\.git$/i, "");
    return name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

function fetchAliases(db: Database.Database, canonical: string): string[] {
  const rows = db
    .prepare("SELECT alias FROM repo_aliases WHERE canonical = ? ORDER BY alias")
    .all(canonical) as Array<{ alias: string }>;

  return rows.map((row) => row.alias);
}

/**
 * Insert an alias → canonical row when we have not seen it before.
 * Self-aliases (alias === canonical) are stored too so resolution is a single
 * indexed lookup regardless of which key the caller passes in.
 */
export function upsertAlias(
  db: Database.Database,
  alias: string,
  canonical: string,
): void {
  const trimmed = alias.trim();
  const target = canonical.trim();
  if (!trimmed || !target) {
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `
      INSERT INTO repo_aliases (alias, canonical, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(alias) DO UPDATE SET canonical = excluded.canonical
    `,
  ).run(trimmed, target, now);
}

function lookupAlias(db: Database.Database, alias: string): AliasRow | null {
  const row = db
    .prepare("SELECT alias, canonical FROM repo_aliases WHERE alias = ?")
    .get(alias) as AliasRow | undefined;

  return row ?? null;
}

export interface CanonicalRepoName {
  canonical: string;
  source: "git-remote" | "folder";
  gitRemote: string | null;
  folder: string;
}

/**
 * The canonical repo key for a working directory, computed without touching
 * the database. Order of precedence:
 *   1. git remote → owner/repo (if mappable). Linked worktrees share the main
 *      checkout's remote, so they resolve to the same key.
 *   2. without a remote, the main checkout's folder name, so worktrees and
 *      subdirectories still share one key
 *   3. folder basename outside git
 *
 * `gitEnv` overrides the environment Git runs with; by default it is inherited.
 */
export function canonicalRepoName(
  cwd: string,
  options: { gitEnv?: NodeJS.ProcessEnv } = {},
): CanonicalRepoName {
  const gitRemote = readGitRemote(cwd, options.gitEnv);
  const fromRemote = gitRemote ? normalizeGitRemote(gitRemote) : null;
  const folder = detectFolderName(cwd);
  if (fromRemote) {
    return { canonical: fromRemote, source: "git-remote", gitRemote, folder };
  }
  return {
    canonical: detectMainCheckoutName(cwd, options.gitEnv) ?? folder,
    source: "folder",
    gitRemote,
    folder,
  };
}

/**
 * Resolve the canonical repo key for a working directory (see
 * `canonicalRepoName`) and record it as an alias entry, so future lookups by
 * either form (folder name or owner/repo) collapse to the same canonical key.
 */
export function resolveRepo(
  cwd: string,
  db: Database.Database,
  options: { gitEnv?: NodeJS.ProcessEnv; persistAliases?: boolean } = {},
): ResolvedRepo {
  const { canonical, source, gitRemote, folder } = canonicalRepoName(cwd, options);

  // Persist self-alias and folder-name alias so subsequent lookups by either
  // form resolve to the same canonical id without re-shelling to git.
  if (options.persistAliases !== false) {
    upsertAlias(db, canonical, canonical);
    if (folder && folder !== canonical) {
      const existing = lookupAlias(db, folder);
      // Avoid clobbering a folder alias that was already mapped elsewhere by the
      // user (defensive — same folder name across different canonicals is rare
      // but possible when working in monorepos).
      if (!existing) {
        upsertAlias(db, folder, canonical);
      }
    }
  }

  return {
    canonical,
    cwd,
    gitRemote,
    source,
    aliases: fetchAliases(db, canonical),
  };
}

/**
 * Resolve a caller-supplied repo string to its canonical form. When the input
 * is empty or unknown, fall back to the workspace-derived canonical key.
 *
 * The first time we see an input string that does not yet have an alias entry,
 * we record it pointing to the resolved canonical so future lookups are O(1).
 */
export function resolveRepoArg(
  input: string | undefined,
  cwd: string,
  db: Database.Database,
  options: { persistAliases?: boolean } = {},
): ResolvedRepo {
  const trimmed = input?.trim();
  const persistAliases = options.persistAliases !== false;

  if (!trimmed) {
    return resolveRepo(cwd, db, { persistAliases });
  }

  const aliasRow = lookupAlias(db, trimmed);
  if (aliasRow) {
    return {
      canonical: aliasRow.canonical,
      cwd,
      gitRemote: null,
      source: "alias",
      aliases: fetchAliases(db, aliasRow.canonical),
    };
  }

  // No alias yet. If we can derive a canonical from the workspace, treat the
  // input as an alias of that canonical so memories stored under the input
  // key remain reachable from the workspace key.
  const workspace = resolveRepo(cwd, db, { persistAliases });
  if (workspace.canonical && workspace.canonical !== trimmed) {
    // Only auto-link when the input clearly refers to the same repo: either
    // the canonical contains the input as its tail segment (e.g. "my-repo"
    // alias for "owner/my-repo") or vice versa.
    const tail = workspace.canonical.split("/").at(-1) ?? workspace.canonical;
    const inputTail = trimmed.split("/").at(-1) ?? trimmed;
    if (tail === inputTail || tail === trimmed || inputTail === workspace.canonical) {
      if (persistAliases) upsertAlias(db, trimmed, workspace.canonical);
      return {
        ...workspace,
        source: "alias",
        aliases: fetchAliases(db, workspace.canonical),
      };
    }
  }

  // Treat the input as its own canonical and record a self-alias.
  if (persistAliases) upsertAlias(db, trimmed, trimmed);
  return {
    canonical: trimmed,
    cwd,
    gitRemote: null,
    source: "input",
    aliases: fetchAliases(db, trimmed),
  };
}

/**
 * Re-point every alias currently mapping to `from` so it now resolves to `to`,
 * and migrate every memory row stored under `from` (or any of its aliases) to
 * `to`. Used by `fossel init` when it discovers that the canonical repo key
 * has shifted (e.g. user moved from a folder-name key to "owner/repo").
 *
 * Also rewrites any note text that mentions the deprecated key as a
 * standalone token so future retrievals don't surface stale guidance.
 */
export function mergeRepoKeys(
  db: Database.Database,
  from: string,
  to: string,
): { movedAliases: number; movedMemories: number; rewrittenNotes: number } {
  if (from === to) {
    return { movedAliases: 0, movedMemories: 0, rewrittenNotes: 0 };
  }

  const tx = db.transaction(() => {
    const aliasResult = db
      .prepare("UPDATE repo_aliases SET canonical = ? WHERE canonical = ?")
      .run(to, from);

    const aliasesToReassign = db
      .prepare("SELECT alias FROM repo_aliases WHERE canonical = ?")
      .all(to) as Array<{ alias: string }>;

    let movedMemories = 0;
    const updateMemories = db.prepare(
      "UPDATE memories SET repo = ? WHERE repo = ?",
    );
    for (const { alias } of aliasesToReassign) {
      if (alias === to) {
        continue;
      }
      const result = updateMemories.run(to, alias);
      movedMemories += result.changes;
    }
    // Catch any memories still stored directly under `from`.
    movedMemories += updateMemories.run(to, from).changes;

    // Rewrite stale references to the deprecated key inside note text. We
    // match `from` only as a whole token (word-boundary or surrounding quotes)
    // to avoid butchering unrelated substrings. The original wording is kept
    // in metadata_json so the audit trail isn't lost.
    const rewrittenNotes = rewriteStaleRepoMentions(db, from, to);

    upsertAlias(db, from, to);
    upsertAlias(db, to, to);

    return {
      movedAliases: aliasResult.changes,
      movedMemories,
      rewrittenNotes,
    };
  });

  return tx();
}

interface MemoryRowForRewrite {
  row_id: number;
  note: string;
  metadata_json: string;
}

interface RewriteMetadata {
  changelog?: Array<{
    at: number;
    action: string;
    previous_note?: string;
    rewrote_alias?: string;
  }>;
  [key: string]: unknown;
}

function tokenBoundaryReplace(text: string, from: string, to: string): string {
  // Build a regex that matches `from` only when surrounded by non-word
  // characters or string boundaries. Escape regex metacharacters in `from`.
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(^|[^\\w/-])(${escaped})(?=$|[^\\w/-])`, "g");
  return text.replace(pattern, (_match, prefix: string) => `${prefix}${to}`);
}

function rewriteStaleRepoMentions(
  db: Database.Database,
  from: string,
  to: string,
): number {
  const candidates = db
    .prepare(
      `
        SELECT rowid AS row_id, note, metadata_json
        FROM memories
        WHERE note LIKE ?
      `,
    )
    .all(`%${from}%`) as MemoryRowForRewrite[];

  if (candidates.length === 0) {
    return 0;
  }

  const update = db.prepare(
    `
      UPDATE memories
      SET note = ?, note_normalized = ?, metadata_json = ?, updated_at = ?
      WHERE rowid = ?
    `,
  );
  const now = Math.floor(Date.now() / 1000);
  let rewritten = 0;

  for (const row of candidates) {
    const next = tokenBoundaryReplace(row.note, from, to);
    if (next === row.note) {
      continue;
    }

    const normalized = normalizeText(next);

    let metadata: RewriteMetadata;
    try {
      const parsed = JSON.parse(row.metadata_json);
      metadata =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as RewriteMetadata)
          : {};
    } catch {
      metadata = {};
    }

    metadata.changelog = metadata.changelog ?? [];
    metadata.changelog.push({
      at: now,
      action: "alias_rewrite",
      previous_note: row.note,
      rewrote_alias: from,
    });

    update.run(next, normalized, JSON.stringify(metadata), now, row.row_id);
    rewritten += 1;
  }

  return rewritten;
}

/**
 * Find memories whose text still references a deprecated repo key. Used by
 * `fossel doctor` to flag stale guidance after an alias merge.
 */
export function findMemoriesMentioningAlias(
  db: Database.Database,
  alias: string,
  canonical: string,
): Array<{ row_id: number; repo: string; note: string }> {
  const rows = db
    .prepare(
      `
        SELECT rowid AS row_id, repo, note
        FROM memories
        WHERE repo = ? AND note LIKE ?
      `,
    )
    .all(canonical, `%${alias}%`) as Array<{
    row_id: number;
    repo: string;
    note: string;
  }>;

  // Only return rows where the alias appears as a standalone token, not as a
  // substring of an unrelated word.
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(^|[^\\w/-])${escaped}(?=$|[^\\w/-])`);
  return rows.filter((row) => pattern.test(row.note));
}

export interface RepoStats {
  repo: string;
  live: number;
  superseded: number;
  pinned: number;
  lastUpdated: number | null;
}

/**
 * List every repo that has stored memories, with per-repo counts. Memories are
 * always written under their canonical repo key (aliases are resolved on write
 * and merged by `mergeRepoKeys`), so grouping by `repo` yields canonical keys.
 *
 * `live` counts memories still surfacing (valid_to IS NULL); `superseded`
 * counts tombstoned ones. Repos are ordered by live count descending, then by
 * key for a stable tie-break.
 */
export function listRepos(db: Database.Database): RepoStats[] {
  return db
    .prepare(
      `
        SELECT
          repo,
          SUM(CASE WHEN valid_to IS NULL THEN 1 ELSE 0 END) AS live,
          SUM(CASE WHEN valid_to IS NOT NULL THEN 1 ELSE 0 END) AS superseded,
          SUM(CASE WHEN pinned = 1 AND valid_to IS NULL THEN 1 ELSE 0 END) AS pinned,
          MAX(updated_at) AS lastUpdated
        FROM memories
        GROUP BY repo
        ORDER BY live DESC, repo ASC
      `,
    )
    .all() as RepoStats[];
}
