/**
 * Git introspection helpers.
 *
 * These let Fossel tie a memory to the state of the code it describes: record
 * the blob sha of a file when a memory about it is written, then notice later
 * that the file has changed. This is the temporal-grounding idea (already
 * shipped for relative dates) applied to code.
 *
 * **Everything here fails safe.** Fossel runs in workspaces that are not git
 * repos, on machines where git is not installed, and against paths that do not
 * exist at HEAD. None of that is exceptional, so none of it throws — every
 * function returns null or an empty result and the caller carries on. A
 * non-git workspace simply records no file references and produces no staleness
 * advisories, exactly as if the feature were off.
 *
 * All git calls use `spawnSync` with a short timeout, mirroring `repo.ts`, so a
 * hung git process cannot stall an MCP request.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

const GIT_TIMEOUT_MS = 3000;

/** Above these, a working-tree snapshot is not attempted: silence beats a slow or partial read. */
export const MAX_GIT_SNAPSHOT_ENTRIES = 2000;
export const MAX_GIT_SNAPSHOT_BYTES = 32 * 1024 * 1024;

interface GitResult {
  ok: boolean;
  stdout: string;
}

/** Run a git command in `cwd`, swallowing every failure mode into ok:false. */
function git(cwd: string, args: string[]): GitResult {
  try {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      // Silence git's stderr; we only care about status + stdout.
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status !== 0 || typeof result.stdout !== "string") {
      return { ok: false, stdout: "" };
    }
    return { ok: true, stdout: result.stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

/**
 * True when `cwd` is inside a git working tree. Cheap gate so callers can skip
 * the rest of the git work in a non-git workspace.
 */
export function isGitRepo(cwd: string): boolean {
  const result = git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return result.ok && result.stdout.trim() === "true";
}

/** Current HEAD commit sha, or null when there is no HEAD (empty repo, not a
 * repo, git absent). */
export function headSha(cwd: string): string | null {
  const result = git(cwd, ["rev-parse", "HEAD"]);
  if (!result.ok) {
    return null;
  }
  const sha = result.stdout.trim();
  return sha.length > 0 ? sha : null;
}

/**
 * Blob sha of `path` at HEAD — the content hash of the committed file, which
 * changes exactly when the file's committed content changes. Returns null when
 * the path is untracked, absent at HEAD, or git is unavailable.
 *
 * `path` is repo-relative and forward-slashed; `git rev-parse HEAD:<path>`
 * expects that form on every platform, so callers must not pass a Windows
 * backslash path.
 */
export function fileBlobSha(cwd: string, path: string): string | null {
  const normalized = path.replace(/\\/g, "/").replace(/^\.?\//, "");
  if (!normalized) {
    return null;
  }
  const result = git(cwd, ["rev-parse", `HEAD:${normalized}`]);
  if (!result.ok) {
    return null;
  }
  const sha = result.stdout.trim();
  // rev-parse echoes the input back on failure in some git versions; a real
  // blob sha is 40 hex chars (or 64 under sha256 repos).
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

/**
 * Files that differ from HEAD — staged, unstaged, or untracked — as
 * repo-relative forward-slashed paths. Empty when the tree is clean, not a repo,
 * or git is unavailable.
 *
 * Uses `git status --porcelain`, whose first two columns are the status code and
 * whose remainder is the path. Renames (`R  old -> new`) are reduced to the new
 * path. Quoted paths (those with unusual characters) are left as git emits them
 * rather than half-unquoted, since they are rare and only used for membership
 * checks.
 */
export function changedFiles(cwd: string): Set<string> {
  const result = git(cwd, ["status", "--porcelain"]);
  const changed = new Set<string>();
  if (!result.ok) {
    return changed;
  }
  for (const line of result.stdout.split("\n")) {
    if (line.length < 4) {
      continue;
    }
    // Columns 0-1 are the status, column 2 is a space, the path starts at 3.
    let path = line.slice(3).trim();
    const renameArrow = path.indexOf(" -> ");
    if (renameArrow !== -1) {
      path = path.slice(renameArrow + 4);
    }
    // Strip surrounding quotes git adds for paths with special characters.
    if (path.startsWith('"') && path.endsWith('"')) {
      path = path.slice(1, -1);
    }
    if (path) {
      changed.add(path.replace(/\\/g, "/"));
    }
  }
  return changed;
}

/**
 * Bounded record of a working tree at one moment, for "did anything change
 * since then?" questions. Holds no paths, contents or diffs: `worktree` is a
 * sha256 over the status records and the content of every file whose working
 * copy differs from the index.
 */
export interface GitSnapshot {
  /** HEAD commit, or null on an unborn branch. */
  head: string | null;
  worktree: string;
}

/** "unknown" covers both a failed read and evidence too ambiguous to call. */
export type GitChange = "changed" | "unchanged" | "unknown";

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export function isGitSnapshot(value: unknown): value is GitSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const { head, worktree } = value as Record<string, unknown>;
  return (
    (head === null || (typeof head === "string" && OBJECT_ID.test(head))) &&
    typeof worktree === "string" &&
    /^[0-9a-f]{64}$/.test(worktree)
  );
}

/** Path of a porcelain v2 entry, and whether its working copy must be hashed. */
function statusEntry(record: string): { path: string; hash: boolean } | null {
  if (record.startsWith("? ")) {
    return { path: record.slice(2), hash: true };
  }
  // `1 XY sub mH mI mW hH hI path` and `u XY sub m1 m2 m3 mW h1 h2 h3 path`.
  const fieldCount = record.startsWith("1 ") ? 8 : record.startsWith("u ") ? 10 : 0;
  const fields = record.split(" ");
  if (fieldCount === 0 || fields.length <= fieldCount) {
    return null;
  }
  const worktreeStatus = fields[1][1];
  const submodule = fields[2].startsWith("S");
  return {
    path: fields.slice(fieldCount).join(" "),
    // "." means the working copy matches the index, whose blob id is already
    // in the record; a deleted file has nothing to read.
    hash: !submodule && worktreeStatus !== "." && worktreeStatus !== "D",
  };
}

/**
 * Snapshot the working tree containing `cwd`, or null when it cannot be read
 * reliably: no git, not a repo, a timeout, unparseable or truncated output, a
 * file vanishing mid-read, or more than the entry/byte limits.
 */
export function gitSnapshot(cwd: string): GitSnapshot | null {
  // Porcelain paths are relative to the worktree root, not to cwd.
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  const root = top.ok ? top.stdout.trim() : "";
  if (!root) {
    return null;
  }
  // --no-optional-locks: never take index.lock away from a concurrent agent.
  const status = git(root, [
    "--no-optional-locks",
    "status",
    "--porcelain=v2",
    "-z",
    "--branch",
    "--untracked-files=all",
    "--no-renames",
  ]);
  if (!status.ok || !status.stdout.endsWith("\0")) {
    return null;
  }
  try {
    let head: string | null | undefined;
    const entries: string[] = [];
    let bytes = 0;
    for (const record of status.stdout.slice(0, -1).split("\0")) {
      if (record.startsWith("# ")) {
        if (record.startsWith("# branch.oid ")) {
          const oid = record.slice("# branch.oid ".length);
          head = oid === "(initial)" ? null : OBJECT_ID.test(oid) ? oid : undefined;
        }
        continue;
      }
      const entry = statusEntry(record);
      if (!entry || entries.length >= MAX_GIT_SNAPSHOT_ENTRIES) {
        return null;
      }
      let content = "";
      if (entry.hash) {
        const path = join(root, entry.path);
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) {
          content = `link:${readlinkSync(path)}`;
        } else if (stat.isDirectory()) {
          // An untracked nested repository: its contents are not ours to read.
          content = "dir";
        } else {
          bytes += stat.size;
          if (!stat.isFile() || bytes > MAX_GIT_SNAPSHOT_BYTES) {
            return null;
          }
          content = createHash("sha256").update(readFileSync(path)).digest("hex");
        }
      }
      entries.push(`${record}\0${content}`);
    }
    if (head === undefined) {
      return null;
    }
    const digest = createHash("sha256");
    for (const entry of entries.sort()) {
      digest.update(entry).update("\0");
    }
    return { head, worktree: digest.digest("hex") };
  } catch {
    return null;
  }
}

/**
 * Compare the working tree containing `cwd` with `baseline`, taken at unix
 * time `since`.
 *
 * With HEAD unchanged, any difference in the snapshot is a change. When HEAD
 * moved, only commits created since `since` and not reachable from the
 * baseline count: a checkout, reset or fast-forward onto existing commits
 * proves nothing about work done here, so it is "unknown" rather than a change.
 */
export function gitChangeSince(
  cwd: string,
  baseline: GitSnapshot,
  since: number,
): GitChange {
  const current = gitSnapshot(cwd);
  if (!current) {
    return "unknown";
  }
  if (current.head === baseline.head) {
    return current.worktree === baseline.worktree ? "unchanged" : "changed";
  }
  if (!current.head || !Number.isInteger(since)) {
    return "unknown";
  }
  const args = ["rev-list", "--count", `--max-age=${since}`, current.head];
  if (baseline.head) {
    args.push(`^${baseline.head}`);
  }
  const result = git(cwd, args);
  const count = result.ok ? result.stdout.trim() : "";
  return /^[1-9]\d*$/.test(count) ? "changed" : "unknown";
}
