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
  /** The key an earlier release used, when the key was resolved from a working directory. */
  legacyKey?: string;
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

/**
 * A host as it may appear in a key: a DNS name or SSH config alias (letters,
 * digits, `.`, `-`, `_`) or a bracketed IPv6 literal. Anything else is not a
 * usable identity.
 */
const HOST_PATTERN = /^(?:\[[0-9a-f:.]+\]|[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?)$/i;

/** Default port per URL scheme; a remote on its scheme's default port omits it. */
const DEFAULT_PORTS: Record<string, string> = { ssh: "22", git: "9418", http: "80", https: "443" };
const SCHEME_ALIASES: Record<string, string> = { "git+ssh": "ssh", "ssh+git": "ssh" };

export interface ParsedGitRemote {
  /** Lower-cased host, IPv6 literals in brackets. */
  host: string;
  /** Non-default port, or null. */
  port: string | null;
  /** `owner/repo`, `group/sub/repo`, or one segment; case and spelling kept. */
  path: string;
}

/**
 * The repository path of a remote, or null when it is not a usable identity.
 * Leading and trailing slashes and one `.git` suffix are dropped. Empty,
 * `.`/`..`, backslash and control-character segments are refused. `~` is
 * reserved for local keys, so it is stored percent-encoded; `%` is encoded
 * first, so a literal `a%7Eb` and `a~b` stay two keys.
 */
function remotePath(raw: string): string | null {
  const path = raw.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!path) return null;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".." || /[\\\x00-\x1f\x7f]/.test(segment))) {
    return null;
  }
  return segments.map((segment) => segment.replace(/%/g, "%25").replace(/~/g, "%7E")).join("/");
}

/**
 * Parse a git remote into host, port and path. Recognized forms: `scheme://`
 * URLs for ssh (also `git+ssh`, `ssh+git`), git, http and https, and the
 * scp-like `[user@]host:path`. User names and credentials are discarded.
 * Local paths, `file://` remotes and anything malformed return null, so the
 * caller falls back to the physical repository identity.
 */
export function parseGitRemote(remoteUrl: string): ParsedGitRemote | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme) {
    const kind = SCHEME_ALIASES[scheme] ?? scheme;
    if (!(kind in DEFAULT_PORTS)) return null;
    const rest = trimmed.slice(scheme.length + 3);
    let url: URL;
    try {
      // Parsed as https so every scheme gets the same host and port rules.
      url = new URL(`https://${rest}`);
    } catch {
      return null;
    }
    if (!HOST_PATTERN.test(url.hostname) || url.search || url.hash) return null;
    // The path is read from the original text: `new URL` would resolve `..`
    // and collapse it into a different repository.
    const slash = rest.indexOf("/");
    if (slash === -1) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rest.slice(slash));
    } catch {
      return null;
    }
    const path = remotePath(decoded);
    if (!path) return null;
    // `new URL` drops 443 for https; read the port from the original text.
    const port = /^[^/]*?:(\d+)(?:\/|$)/.exec(rest.replace(/^[^@/]*@/, ""))?.[1] ?? null;
    const significant = port && String(Number(port)) !== DEFAULT_PORTS[kind] ? String(Number(port)) : null;
    return { host: url.hostname.toLowerCase(), port: significant, path };
  }

  // scp-like: `[user@]host:path`. A one-letter "host" is a Windows drive
  // (`C:\repo`, `C:/repo`), and a `/` before the colon makes it a local path.
  const scp = /^(?:[^@/:]+@)?(\[[0-9a-f:.]+\]|[^@/:[\]]+):(.+)$/i.exec(trimmed);
  if (!scp || scp[1].length < 2 || !HOST_PATTERN.test(scp[1])) return null;
  const path = remotePath(scp[2]);
  if (!path) return null;
  return { host: scp[1].toLowerCase(), port: null, path };
}

/**
 * The host-qualified repository key for a git remote: `host[:port]/path`, for
 * example `github.com/acme/app`. SSH, HTTPS and git:// spellings of one
 * repository give one key; hosts, non-default ports and path case stay
 * distinct. Returns null when the remote is not a usable identity.
 */
export function normalizeGitRemote(remoteUrl: string): string | null {
  const parsed = parseGitRemote(remoteUrl);
  return parsed ? `${parsed.host}${parsed.port ? `:${parsed.port}` : ""}/${parsed.path}` : null;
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
 * True when the text before the first `/` reads as a host: it contains a `.`
 * or a `:port`, is a bracketed IPv6 literal, or is `localhost`. Hosts without
 * a dot (SSH config aliases such as `github-work`) are spelled like the first
 * segment of an older key, so they are not recognized here; see isLegacyRepoKey.
 */
function hasHostSegment(key: string): boolean {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return false;
  const host = key.slice(0, slash);
  return host.startsWith("[") || host.includes(".") || /:\d+$/.test(host) || host.toLowerCase() === "localhost";
}

/**
 * True for keys that cannot be attributed to one repository: keys an earlier
 * release wrote (bare folder names such as `proj`, host-less remote paths such
 * as `acme/app`) and any key of that shape written since.
 *
 * - `name~hash` local keys are never legacy.
 * - A key without a host-shaped first segment is legacy by shape.
 * - A host-shaped key is legacy when it was stored before host-qualified keys
 *   (recorded by migration 021, or imported from an older export), because an
 *   older key such as `my.group/app` looks like a host. Everything else is a
 *   current host-qualified key.
 *
 * A key on a dot-less host (an SSH alias such as `github-work/acme/app`) reads
 * as legacy here, so another workspace naming it explicitly is refused rather
 * than guessed; the workspace's own key always resolves.
 */
export function isLegacyRepoKey(db: Database.Database, key: string): boolean {
  if (key.includes("~")) return false;
  if (!hasHostSegment(key)) return true;
  return Boolean(db.prepare("SELECT 1 FROM legacy_repo_keys WHERE key = ?").get(key));
}

/** Readable part of a key: the text before `~<hash>`, or the last `/` segment. */
export function repoKeyLabel(key: string): string {
  const tilde = key.lastIndexOf("~");
  if (tilde > 0) return key.slice(0, tilde);
  return key.split("/").at(-1) ?? key;
}

export function fetchAliases(db: Database.Database, canonical: string): string[] {
  const rows = db
    .prepare("SELECT alias FROM repo_aliases WHERE canonical = ? ORDER BY alias")
    .all(canonical) as Array<{ alias: string }>;

  // Bare names are legacy folder aliases: they no longer resolve, so they are not listed.
  return rows
    .map((row) => row.alias)
    .filter((alias) => alias === canonical || !isLegacyRepoKey(db, alias));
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
   * Unsanitized display name: the remote's repository path (`acme/app`) for
   * remote keys, else the main checkout's (or directory's) folder name exactly
   * as on disk. Handoffs show this, as they did before host-qualified keys.
   */
  displayName: string;
  /**
   * The key an earlier release stored this repository's memories under: the
   * host-less remote path (`acme/app`, or `app` for a one-segment path) or the
   * bare folder name. Used only for count-only notices; never resolved.
   */
  legacyKey: string;
  source: "git-remote" | "local-git" | "directory";
  gitRemote: string | null;
  folder: string;
}

/**
 * The canonical repo key for a working directory, computed without touching
 * the database. Order of precedence:
 *   1. a usable `origin` remote -> `host[:port]/path` (normalizeGitRemote),
 *      for example `github.com/acme/app`. Linked worktrees share the main
 *      checkout's remote. Earlier releases dropped the host (`acme/app`);
 *      rows under that key are legacy and are never resolved from here.
 *   2. no usable remote (none, a local path, `file://`, malformed) ->
 *      `folder~<12 hex of the physical scope>`: the Git common directory
 *      (shared by worktrees and subdirectories) or, outside Git, the
 *      directory itself.
 * Throws RepoIdentityError when the checkout cannot be verified.
 *
 * `gitEnv` overrides the environment Git runs with; by default it is inherited.
 */
export function canonicalRepoName(
  cwd: string,
  options: { gitEnv?: NodeJS.ProcessEnv } = {},
): CanonicalRepoName {
  const gitRemote = readGitRemote(cwd, options.gitEnv);
  const remoteKey = gitRemote ? normalizeGitRemote(gitRemote) : null;
  const folder = detectFolderName(cwd);
  if (remoteKey) {
    const path = remoteKey.slice(remoteKey.indexOf("/") + 1);
    return { canonical: remoteKey, label: path, displayName: path, legacyKey: path, source: "git-remote", gitRemote, folder };
  }
  const located = physicalRepoScope(cwd, options.gitEnv);
  if (!located.ok) throw new RepoIdentityError(located.message);
  const name = scopeName(located.scope);
  const label = sanitizeLabel(name);
  return {
    canonical: `${label}~${shortHash(located.scope.key)}`,
    label,
    displayName: name.length > 0 ? name : folder,
    legacyKey: label,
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
  const { canonical, label, displayName, legacyKey, source, gitRemote, folder } = canonicalRepoName(cwd, options);

  // An older release could have stored another repository's rows under this
  // exact string (`gitlab.com/github.com/acme/app` was keyed
  // `github.com/acme/app`). While such rows remain, the key is not this
  // repository's alone, so nothing is read or written under it until a person
  // reviews them with `fossel inspect legacy`: moving them out from their own
  // checkout, or `legacy adopt <this key>` to claim them, clears the mark.
  if (db.prepare("SELECT 1 FROM legacy_repo_keys WHERE key = ?").get(canonical)) {
    // When every older row is gone (deleted or moved by hand) the mark no
    // longer protects anything; it is cleared before this repository writes
    // here, or its own first memory would lock the key again. The emptiness
    // check and the clear are one statement, which SQLite runs atomically, so
    // rows another process imports at the same moment keep their mark and
    // this resolution is refused.
    const cleared = db
      .prepare(
        `DELETE FROM legacy_repo_keys WHERE key = ?
           AND NOT EXISTS (SELECT 1 FROM memories WHERE repo = ?)
           AND NOT EXISTS (SELECT 1 FROM memory_proposals WHERE repo = ?)`,
      )
      .run(canonical, canonical, canonical).changes;
    // Nothing deleted: either rows are present (refuse), or another process
    // removed the mark first (an adoption), which leaves the key free.
    if (cleared === 0 && db.prepare("SELECT 1 FROM legacy_repo_keys WHERE key = ?").get(canonical)) {
      throw new RepoIdentityError(
        `Repository key "${safeKey(canonical)}" holds memories saved by an earlier Fossel release that may belong to another repository, so it is not used until they are reviewed. Ask the user to run \`fossel inspect legacy show ${safeKey(canonical)}\`, then claim them with \`fossel inspect legacy adopt ${safeKey(canonical)}\` or move them from the checkout they belong to.`,
      );
    }
  }

  if (options.persistAliases !== false) {
    upsertAlias(db, canonical, canonical);
  }

  return {
    canonical,
    label,
    displayName,
    folder,
    legacyKey,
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
  return `Repository key "${safeKey(key)}" is a legacy key from an earlier Fossel release (a folder name or a remote path without its Git host). Its memories are not available to agents. Ask the user to review them with \`fossel inspect legacy\`.`;
}

/**
 * Resolve a caller-supplied repo string to its canonical form. When the input
 * is empty, fall back to the workspace-derived canonical key.
 *
 * - A legacy-shaped name (a bare `proj` or a host-less `acme/app`, see
 *   isLegacyRepoKey) resolves only to the workspace itself, when it equals the
 *   workspace's folder name, repository name or repository path. Any other
 *   such name that holds stored rows is refused, so an agent cannot reach
 *   legacy rows by naming them. Aliases of these names are ignored.
 * - Host-qualified (`github.com/acme/app`) and `name~hash` inputs resolve
 *   through an exact alias, or are their own key.
 * - Nothing is aliased by name similarity, and no legacy key is ever mapped to
 *   a host.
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

  if (isLegacyRepoKey(db, trimmed)) {
    // Legacy-shaped names are never resolved through aliases. One that names
    // the workspace (its folder name, repository name or host-less repository
    // path, as earlier releases spelled it) means the workspace; one that holds
    // stored rows is legacy data and is refused. An unused one stays its own
    // key, as before; the #331 write boundary refuses writes to it.
    if (!options.trusted) {
      const workspace = resolveRepo(cwd, db, { persistAliases });
      if (
        trimmed === workspace.canonical ||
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
    if (aliasRow && !isLegacyRepoKey(db, aliasRow.canonical)) {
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
