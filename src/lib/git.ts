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
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

const GIT_TIMEOUT_MS = 3000;

/** Above these, a working-tree snapshot is not attempted: silence beats a slow or partial read. */
export const MAX_GIT_SNAPSHOT_ENTRIES = 2000;
export const MAX_GIT_SNAPSHOT_BYTES = 32 * 1024 * 1024;

interface GitResult {
  ok: boolean;
  stdout: string;
}

/** Run a git command in `cwd`, swallowing every failure mode into ok:false. */
function git(
  cwd: string,
  args: string[],
  options: { timeout?: number; maxBuffer?: number; input?: string } = {},
): GitResult {
  const { timeout = GIT_TIMEOUT_MS, maxBuffer = 1024 * 1024, input } = options;
  if (timeout <= 0) {
    return { ok: false, stdout: "" };
  }
  try {
    const result = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: Math.ceil(timeout),
      maxBuffer,
      input,
      // Silence git's stderr; we only care about status + stdout.
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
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

function blobPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.?\//, "");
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
  const normalized = blobPath(path);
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

/** Resolve a set of repo-relative paths in one process, including deleted files. */
export function fileBlobShas(cwd: string, paths: string[]): Map<string, string> | null {
  const result = new Map<string, string>();
  // cat-file reads one object name per line and replies in input order.
  const unique = [...new Set(paths)];
  if (!unique.length) return result;
  const normalized = unique.map(blobPath);
  if (normalized.some((path) => !path || /[\r\n\0]/.test(path))) return null;
  const input = normalized.map((path) => `HEAD:${path}\n`).join("");
  // Repo stats can check every ref. The longest reply per path is a SHA or the echoed name plus " missing".
  const maxBuffer = Math.max(1024 * 1024, Buffer.byteLength(input) + 66 * unique.length);
  const batch = git(cwd, ["cat-file", "--batch-check=%(objectname)"], { input, maxBuffer });
  const lines = batch.stdout.split("\n");
  // A failed batch is not evidence that all referenced files were deleted.
  if (!batch.ok || lines.length !== unique.length + 1 || lines.at(-1) !== "") return null;
  for (const [i, path] of unique.entries()) {
    const line = lines[i].trimEnd();
    if (line === `HEAD:${normalized[i]} missing`) continue;
    if (!OBJECT_ID.test(line)) return null;
    result.set(path, line);
  }
  return result;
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
  const modeEnd = fieldCount === 8 ? 6 : 7;
  if (
    fieldCount === 0 || fields.length <= fieldCount ||
    !/^[.MADRCUT]{2}$/.test(fields[1]) || fields[2] !== "N..." ||
    !fields.slice(3, modeEnd).every((mode) => /^[0-7]{6}$/.test(mode)) ||
    !fields.slice(modeEnd, fieldCount).every((oid) => OBJECT_ID.test(oid))
  ) {
    return null;
  }
  const worktreeStatus = fields[1][1];
  return {
    path: fields.slice(fieldCount).join(" "),
    // "." means the working copy matches the index, whose blob id is already
    // in the record; a deleted file has nothing to read.
    hash: worktreeStatus !== "." && worktreeStatus !== "D",
  };
}

function fileFingerprint(path: string, budget: number, deadline: number): { hash: string; bytes: number } | null {
  const before = lstatSync(path);
  if (before.isSymbolicLink()) {
    const target = readlinkSync(path);
    const after = lstatSync(path);
    return after.isSymbolicLink() && after.ino === before.ino && after.mtimeMs === before.mtimeMs && Buffer.byteLength(target) <= budget
      ? { hash: `link:${target}`, bytes: Buffer.byteLength(target) }
      : null;
  }
  if (!before.isFile() || before.size > budget) {
    return null;
  }
  // Never follow a replacement symlink or block on a replacement FIFO.
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size !== before.size || opened.ino !== before.ino || opened.dev !== before.dev) {
      return null;
    }
    const digest = createHash("sha256");
    const chunk = Buffer.alloc(64 * 1024);
    let bytes = 0;
    while (bytes < before.size) {
      if (performance.now() >= deadline) return null;
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, before.size - bytes), bytes);
      if (n === 0) return null;
      digest.update(chunk.subarray(0, n));
      bytes += n;
    }
    const after = fstatSync(fd);
    const current = lstatSync(path);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
        current.ino !== before.ino || current.dev !== before.dev || current.mtimeMs !== before.mtimeMs) {
      return null;
    }
    return { hash: digest.digest("hex"), bytes };
  } finally {
    closeSync(fd);
  }
}

/** Null means the bounded observation failed or changed while being read. */
export function gitSnapshot(cwd: string, deadline = performance.now() + GIT_TIMEOUT_MS): GitSnapshot | null {
  // Porcelain paths are relative to the worktree root, not to cwd.
  const observe = (directory: string, args: string[]) => git(directory, args, { timeout: deadline - performance.now(), maxBuffer: 256 * 1024 });
  const top = observe(cwd, ["rev-parse", "--show-toplevel"]);
  const root = top.ok ? top.stdout.trim() : "";
  if (!root) {
    return null;
  }
  // --no-optional-locks: never take index.lock away from a concurrent agent.
  const statusArgs = [
    "--no-optional-locks",
    "-c", "core.fsmonitor=false",
    "status",
    "--porcelain=v2",
    "-z",
    "--branch",
    "--untracked-files=all",
    "--no-renames",
  ];
  const status = observe(root, statusArgs);
  if (!status.ok || !status.stdout.endsWith("\0") || status.stdout.includes("\uFFFD")) {
    return null;
  }
  try {
    let head: string | null | undefined;
    let branchSeen = false;
    const entries: string[] = [];
    let bytes = 0;
    for (const record of status.stdout.slice(0, -1).split("\0")) {
      if (record.startsWith("# ")) {
        if (record.startsWith("# branch.oid ")) {
          if (head !== undefined) return null;
          const oid = record.slice("# branch.oid ".length);
          if (oid !== "(initial)" && !OBJECT_ID.test(oid)) return null;
          head = oid === "(initial)" ? null : oid;
        } else if (record.startsWith("# branch.head ")) {
          if (branchSeen || !record.slice("# branch.head ".length)) return null;
          branchSeen = true;
        } else if (!/^# branch\.(?:upstream|ab) .+$/.test(record)) {
          return null;
        }
        continue;
      }
      const entry = statusEntry(record);
      if (!entry || !entry.path || isAbsolute(entry.path) || entries.length >= MAX_GIT_SNAPSHOT_ENTRIES || performance.now() >= deadline) {
        return null;
      }
      const path = join(root, entry.path);
      const local = relative(root, path);
      if (local === ".." || local.startsWith("../") || local.startsWith("..\\")) return null;
      let content = "";
      if (entry.hash) {
        const file = fileFingerprint(path, MAX_GIT_SNAPSHOT_BYTES - bytes, deadline);
        if (!file) return null;
        bytes += file.bytes;
        content = file.hash;
      }
      entries.push(`${record}\0${content}`);
    }
    if (head === undefined || !branchSeen) {
      return null;
    }
    // Catch index/HEAD changes during hashing instead of accepting a mixed snapshot.
    const confirmed = observe(root, statusArgs);
    if (!confirmed.ok || confirmed.stdout !== status.stdout || performance.now() >= deadline) return null;
    const digest = createHash("sha256");
    for (const entry of entries.sort()) {
      digest.update(entry).update("\0");
    }
    return { head, worktree: digest.digest("hex") };
  } catch {
    return null;
  }
}

type Observe = (args: string[]) => GitResult;

/** HEAD reflog entries read when HEAD moved: enough for a long session, never the whole history. */
const MAX_SESSION_REFLOG_ENTRIES = 50;
const COMMIT_ACTION = /^commit(?: \((?:initial|amend)\))?: /;
const EMPTY_TREE: Record<number, string> = {
  40: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  64: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

/** Tree ids of the SessionStart and current HEADs; an unborn start is the empty tree. */
function treeIds(observe: Observe, startHead: string | null, currentHead: string): { start: string; current: string } | null {
  const revisions = startHead ? [`${startHead}^{tree}`, `${currentHead}^{tree}`] : [`${currentHead}^{tree}`];
  const result = observe(["rev-parse", ...revisions]);
  const ids = result.ok ? result.stdout.split("\n").filter(Boolean) : [];
  if (ids.length !== revisions.length || !ids.every((id) => OBJECT_ID.test(id))) {
    return null;
  }
  const start = startHead ? ids[0] : EMPTY_TREE[currentHead.length];
  return start ? { start, current: ids[ids.length - 1] } : null;
}

/**
 * HEAD's tree differs from SessionStart's. Walk the HEAD reflog back to the
 * SessionStart revision: only commits made in this worktree after the last
 * checkout, reset, merge or rebase are this session's committed work; content
 * that such a move brought in is not, and cannot be told apart from later
 * uncommitted edits either, so that case is "unknown".
 */
function committedChange(observe: Observe, startHead: string | null, currentHead: string, currentTree: string, since: number): GitChange {
  // reflog show falls back to the branch log when this worktree's HEAD log is missing.
  if (!observe(["reflog", "exists", "HEAD"]).ok) return "unknown";
  const reflog = observe([
    "reflog", "show", `-n${MAX_SESSION_REFLOG_ENTRIES + 1}`, "--date=unix", "--format=%H%x00%T%x00%P%x00%gD%x00%gs", "HEAD",
  ]);
  if (!reflog.ok) return "unknown";
  const entries: Array<{ oid: string; tree: string; parent: string | null; at: number; action: string }> = [];
  for (const line of reflog.stdout.split("\n")) {
    if (!line) continue;
    const [oid, tree, parents, selector, action, ...rest] = line.split("\0");
    const at = /^HEAD@\{(\d+)\}$/.exec(selector ?? "")?.[1];
    const parentIds = parents ? parents.split(" ") : [];
    if (!OBJECT_ID.test(oid) || !OBJECT_ID.test(tree ?? "") || !parentIds.every((id) => OBJECT_ID.test(id)) ||
        !at || action === undefined || rest.length > 0) {
      return "unknown";
    }
    entries.push({ oid, tree, parent: parentIds[0] ?? null, at: Number(at), action });
  }
  if (entries.length === 0 || entries.length > MAX_SESSION_REFLOG_ENTRIES + 1 ||
      entries[0].oid !== currentHead || entries[0].tree !== currentTree) {
    return "unknown";
  }
  // Newest first: the first entry older than SessionStart is HEAD as the baseline saw it.
  const boundary = entries.findIndex((entry) => entry.at < since);
  if (boundary === -1) {
    // No pre-session entry survives (a new repository, or gc expired it), so
    // the oldest session entry must itself start from the baseline: a first
    // commit of an unborn repository, or a commit whose parent is the baseline.
    const oldest = entries[entries.length - 1];
    const startsAtBaseline = oldest.action.startsWith("commit (initial): ")
      ? startHead === null
      : oldest.action.startsWith("commit: ") && oldest.parent === startHead;
    if (entries.length > MAX_SESSION_REFLOG_ENTRIES || !startsAtBaseline) {
      return "unknown";
    }
  } else if (entries[boundary].oid !== startHead) {
    return "unknown";
  }
  const session = boundary === -1 ? entries : entries.slice(0, boundary);
  // A non-commit entry that moved HEAD (old and new differ) brought in content from elsewhere.
  const lastMove = session.findIndex((entry, i) => !COMMIT_ACTION.test(entry.action) && entries[i + 1]?.oid !== entry.oid);
  if (lastMove === -1) return "changed";
  return session[lastMove].tree === currentTree ? "unknown" : "changed";
}

/**
 * Compare the working tree containing `cwd` with `baseline`, taken at unix
 * time `since`. "unknown" means Git could not be read or the evidence is
 * ambiguous; callers stay silent on it.
 */
export function gitChangeSince(
  cwd: string,
  baseline: GitSnapshot,
  since: number,
): GitChange {
  if (!isGitSnapshot(baseline) || !Number.isSafeInteger(since) || since < 0) return "unknown";
  const deadline = performance.now() + GIT_TIMEOUT_MS;
  const current = gitSnapshot(cwd, deadline);
  if (!current) {
    return "unknown";
  }
  const worktreeChange = current.worktree === baseline.worktree ? "unchanged" : "changed";
  if (current.head === baseline.head) {
    return worktreeChange;
  }
  if (!current.head) return "unknown";
  const observe: Observe = (args) => git(cwd, args, { timeout: deadline - performance.now(), maxBuffer: 256 * 1024 });
  const trees = treeIds(observe, baseline.head, current.head);
  if (!trees) return "unknown";
  // An empty commit or message-only amend keeps the tree, so the status
  // records still describe the same content and the fingerprints compare.
  if (trees.start === trees.current) return worktreeChange;
  return committedChange(observe, baseline.head, current.head, trees.current, since);
}
