import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { gitDiscoveryEnv, insideGitCheckout } from "./git-discovery.js";

export interface ResolvedRepo {
  canonical: string;
  /** Human-readable name: `owner/repo` for remote keys, the folder name for local ones. */
  label: string;
  /** Unsanitized display name (see CanonicalRepoName); the key itself for explicit inputs. */
  displayName: string;
  /** Basename of the working directory, when the key was resolved from one. */
  folder?: string;
  cwd: string;
  gitRemote: string | null;
  source: "git-remote" | "local-git" | "directory" | "alias" | "input";
  aliases: string[];
}

/** The identity of a checkout could not be established, so no key is guessed. */
export class RepoIdentityError extends Error {}

/** An explicit repository argument named a legacy folder key. */
export class LegacyRepoKeyError extends Error {}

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

export interface ParsedGitRemote {
  /** Lower-cased host. */
  host: string;
  /** `owner/repo`, `group/sub/repo`, or a single segment for host-root remotes. */
  path: string;
}

/** Parse a git remote URL into host and path. Returns null when it cannot be parsed. */
export function parseGitRemote(remoteUrl: string): ParsedGitRemote | null {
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

    return { host: (match[1] ?? "").toLowerCase(), path };
  }

  return null;
}

/**
 * Normalize a git remote URL to "owner/repo" (or "group/sub/repo" for nested
 * GitLab paths). Returns null when the URL cannot be parsed.
 */
export function normalizeGitRemote(remoteUrl: string): string | null {
  return parseGitRemote(remoteUrl)?.path ?? null;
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

export interface RepoScope {
  /** Storage key: `git:<common dir>` or `dir:<directory>`, the exact native physical path. */
  key: string;
  kind: "git" | "directory";
  /** Physical path shown to the user; display formatting never feeds the key. */
  path: string;
}

export type RepoScopeResult = { ok: true; scope: RepoScope } | { ok: false; message: string };

// realpath.native returns the on-disk spelling, so one directory reached through
// differently-cased paths on a case-insensitive filesystem yields one key, while
// case-sensitive directories and literal characters such as `\` stay distinct.
function physicalScope(kind: RepoScope["kind"], path: string): RepoScope {
  const physical = realpathSync.native(path);
  return { key: `${kind === "git" ? "git" : "dir"}:${physical}`, kind, path: physical };
}

/**
 * The local repository a directory belongs to, resolved from `cwd` alone.
 * Inside Git: the physical Git common directory, shared by every subdirectory
 * and linked worktree of one clone. Outside Git: the exact physical directory.
 * If Git cannot answer for a directory that sits inside a checkout (Git
 * missing, unsafe ownership), the identity is unverified and the caller must
 * not guess. Handoffs and memories both use this identity.
 */
export function physicalRepoScope(cwd: string, env: NodeJS.ProcessEnv = process.env): RepoScopeResult {
  const unverified = {
    ok: false as const,
    message: "Could not verify the repository identity: Git did not report the repository for this directory.",
  };
  try {
    const result = spawnSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      env: gitDiscoveryEnv(env),
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const commonDir = !result.error && result.status === 0 ? result.stdout.trim() : "";
    // Git reports a relative common dir against its physical working directory,
    // so resolve it from the real path: through a symlink or junction the link
    // path would point somewhere else.
    if (commonDir) {
      return { ok: true, scope: physicalScope("git", resolve(realpathSync.native(cwd), commonDir)) };
    }
    if (insideGitCheckout(cwd)) return unverified;
    return { ok: true, scope: physicalScope("directory", cwd) };
  } catch {
    return unverified;
  }
}

function sanitizeLabel(name: string): string {
  const cleaned = name.replace(/[~\s/\\\x00-\x1f]+/g, "-").slice(0, 64);
  return cleaned.length > 0 ? cleaned : "repo";
}

/** Raw folder name of the main checkout (or of the directory outside Git), for display. */
function scopeName(scope: RepoScope): string {
  return scope.kind === "directory"
    ? basename(scope.path)
    : basename(scope.path) === ".git"
      ? basename(dirname(scope.path))
      : basename(scope.path).replace(/\.git$/i, "");
}

function shortHash(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 12);
}

/**
 * True for keys the old folder-name fallback could have produced: no `/` (so
 * not `owner/repo`) and no `~` (so not a hashed local key). Rows under such a
 * key cannot be attributed to a checkout.
 */
export function isLegacyRepoKey(key: string): boolean {
  return !key.includes("/") && !key.includes("~");
}

/** Readable part of a key: the text before `~<hash>`, or the last `/` segment. */
export function repoKeyLabel(key: string): string {
  const tilde = key.lastIndexOf("~");
  if (tilde > 0) return key.slice(0, tilde);
  return key.split("/").at(-1) ?? key;
}

function fetchAliases(db: Database.Database, canonical: string): string[] {
  const rows = db
    .prepare("SELECT alias FROM repo_aliases WHERE canonical = ? ORDER BY alias")
    .all(canonical) as Array<{ alias: string }>;

  // Bare names are legacy folder aliases: they no longer resolve, so they are not listed.
  return rows
    .map((row) => row.alias)
    .filter((alias) => alias === canonical || alias.includes("/") || alias.includes("~"));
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
  /** Key-safe readable part of `canonical`. */
  label: string;
  /**
   * Unsanitized display name: `owner/repo` for remote keys, else the main
   * checkout's (or directory's) folder name exactly as on disk. Handoffs show
   * this, as they did before physical repository keys.
   */
  displayName: string;
  source: "git-remote" | "local-git" | "directory";
  gitRemote: string | null;
  folder: string;
}

/**
 * The canonical repo key for a working directory, computed without touching
 * the database. Order of precedence:
 *   1. git remote with a multi-segment path -> `owner/repo`, unchanged from
 *      earlier releases. Linked worktrees share the main checkout's remote.
 *   2. git remote with a single-segment path -> `name~<12 hex of host/path>`.
 *      The bare `name` is indistinguishable from a legacy folder key, so it
 *      is never used.
 *   3. no usable remote -> `folder~<12 hex of the physical scope>`: the Git
 *      common directory (shared by worktrees and subdirectories) or, outside
 *      Git, the directory itself.
 * Throws RepoIdentityError when the checkout cannot be verified.
 *
 * `gitEnv` overrides the environment Git runs with; by default it is inherited.
 */
export function canonicalRepoName(
  cwd: string,
  options: { gitEnv?: NodeJS.ProcessEnv } = {},
): CanonicalRepoName {
  const gitRemote = readGitRemote(cwd, options.gitEnv);
  const parsed = gitRemote ? parseGitRemote(gitRemote) : null;
  const folder = detectFolderName(cwd);
  if (parsed) {
    if (parsed.path.includes("/")) {
      return { canonical: parsed.path, label: parsed.path, displayName: parsed.path, source: "git-remote", gitRemote, folder };
    }
    const label = sanitizeLabel(parsed.path);
    return {
      canonical: `${label}~${shortHash(`remote:${parsed.host}/${parsed.path}`)}`,
      label,
      displayName: parsed.path,
      source: "git-remote",
      gitRemote,
      folder,
    };
  }
  const located = physicalRepoScope(cwd, options.gitEnv);
  if (!located.ok) throw new RepoIdentityError(located.message);
  const name = scopeName(located.scope);
  const label = sanitizeLabel(name);
  return {
    canonical: `${label}~${shortHash(located.scope.key)}`,
    label,
    displayName: name.length > 0 ? name : folder,
    source: located.scope.kind === "git" ? "local-git" : "directory",
    gitRemote,
    folder,
  };
}

/**
 * Resolve the canonical repo key for a working directory (see
 * `canonicalRepoName`) and record its self-alias.
 */
export function resolveRepo(
  cwd: string,
  db: Database.Database,
  options: { gitEnv?: NodeJS.ProcessEnv; persistAliases?: boolean } = {},
): ResolvedRepo {
  const { canonical, label, displayName, source, gitRemote, folder } = canonicalRepoName(cwd, options);

  if (options.persistAliases !== false) {
    upsertAlias(db, canonical, canonical);
  }

  return {
    canonical,
    label,
    displayName,
    folder,
    cwd,
    gitRemote,
    source,
    aliases: fetchAliases(db, canonical),
  };
}

function hasStoredRows(db: Database.Database, key: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM memories WHERE repo = ? UNION ALL SELECT 1 FROM memory_proposals WHERE repo = ? LIMIT 1")
      .get(key, key),
  );
}

function safeKey(key: string): string {
  return key.slice(0, 80).replace(/[^\w.~/-]/g, "?");
}

function legacyKeyMessage(key: string): string {
  return `Repository key "${safeKey(key)}" is a legacy folder key. Its memories are not available to agents. Ask the user to review them with \`fossel inspect legacy\`.`;
}

/**
 * Resolve a caller-supplied repo string to its canonical form. When the input
 * is empty, fall back to the workspace-derived canonical key.
 *
 * - A bare name (no `/` or `~`) resolves only to the workspace itself, when it
 *   equals the workspace's folder or repository name. Any other bare name that
 *   holds stored rows is a legacy folder key and is refused, so an agent cannot
 *   reach legacy rows by naming them. Bare aliases are ignored.
 * - `owner/repo` and `name~hash` inputs resolve through an exact alias, or are
 *   their own key, as before. Tightening unknown explicit keys is tracked in
 *   #331 and is deliberately not part of the identity change.
 * - Nothing is aliased by name similarity.
 *
 * `trusted` is for callers that already hold a stored key (proposal approval):
 * it skips the legacy refusal.
 */
export function resolveRepoArg(
  input: string | undefined,
  cwd: string,
  db: Database.Database,
  options: { persistAliases?: boolean; trusted?: boolean } = {},
): ResolvedRepo {
  const trimmed = input?.trim();
  const persistAliases = options.persistAliases !== false;

  if (!trimmed) {
    return resolveRepo(cwd, db, { persistAliases });
  }

  if (isLegacyRepoKey(trimmed)) {
    // Bare names are never resolved through aliases. One that names the
    // workspace's own folder or repository means the workspace; one that holds
    // stored rows is legacy data and is refused. An unused bare name stays its
    // own key, as before; tightening that is tracked in #331.
    if (!options.trusted) {
      const workspace = resolveRepo(cwd, db, { persistAliases });
      // The cwd folder name was an alias of the workspace in earlier releases,
      // even when it differs from the remote's repository name.
      if (
        trimmed === workspace.label ||
        trimmed === workspace.folder ||
        trimmed === repoKeyLabel(workspace.canonical)
      ) {
        return { ...workspace, source: "alias" };
      }
      if (hasStoredRows(db, trimmed)) throw new LegacyRepoKeyError(legacyKeyMessage(trimmed));
    }
  } else {
    const aliasRow = lookupAlias(db, trimmed);
    if (aliasRow && !isLegacyRepoKey(aliasRow.canonical)) {
      return {
        canonical: aliasRow.canonical,
        label: repoKeyLabel(aliasRow.canonical),
        displayName: aliasRow.canonical,
        cwd,
        gitRemote: null,
        source: "alias",
        aliases: fetchAliases(db, aliasRow.canonical),
      };
    }
  }

  // Treat the input as its own canonical and record a self-alias.
  if (persistAliases) upsertAlias(db, trimmed, trimmed);
  return {
    canonical: trimmed,
    label: repoKeyLabel(trimmed),
    displayName: trimmed,
    cwd,
    gitRemote: null,
    source: "input",
    aliases: fetchAliases(db, trimmed),
  };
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
