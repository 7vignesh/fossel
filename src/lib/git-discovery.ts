import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// `git rev-parse --local-env-vars`: the variables Git itself clears before
// entering another repository. Inherited, they would point discovery at a
// different checkout than the command's working directory.
const REPOSITORY_SELECTION_VARS = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY", "GIT_DIR", "GIT_WORK_TREE", "GIT_IMPLICIT_WORK_TREE", "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_PREFIX",
  "GIT_SHALLOW_FILE", "GIT_COMMON_DIR",
]);

/** The environment for Git discovery: the caller's, minus repository-selection overrides. */
export function gitDiscoveryEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !REPOSITORY_SELECTION_VARS.has(key.toUpperCase())),
  );
}

/** True when `path` is an existing absolute directory readable by this process. */
export function validCheckoutDirectory(path: string): boolean {
  if (!path || path.includes("\0") || !isAbsolute(path)) return false;
  try {
    if (!statSync(path).isDirectory()) return false;
    accessSync(path, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when the directory or one of its ancestors contains a `.git` entry. */
export function insideGitCheckout(cwd: string): boolean {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export interface GitCommandResult {
  error?: unknown;
  status?: number | null;
  stdout?: string | null;
}

export interface GitCommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  encoding: "utf8";
  timeout: number;
  stdio: ["ignore", "pipe", "ignore"];
}

export type GitRunner = (args: string[], options: GitCommandOptions) => GitCommandResult;

export interface RepositoryRootOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Injectable runner for deterministic discovery failure tests. */
  runGit?: GitRunner;
}

export type RepositoryRootResult =
  | { ok: true; root: string; source: "git" | "directory" }
  | { ok: false; reason: string };

/**
 * Resolve the repository root that owns `cwd` without ever guessing when a
 * checkout is present but unverifiable:
 * - Resolve the workspace to its physical path first so symlinks/junctions
 *   cannot hide an ancestor `.git` directory or escape into another checkout.
 * - `cwd` itself has `.git`: use it directly (works without Git installed).
 * - No ancestor has `.git`: genuinely non-Git, use the physical directory.
 * - Ancestor has `.git`: ask Git for `--show-toplevel` with repository-selection
 *   environment variables stripped and validate that the physical reported
 *   root contains the physical workspace; missing Git, timeouts, non-zero
 *   exits, invalid output or unverifiable identity fail closed instead of
 *   falling back to `cwd` (which could miss a repository-root config file).
 */
export function resolveRepositoryRoot(
  cwd: string,
  options: RepositoryRootOptions = {},
): RepositoryRootResult {
  if (!cwd || !cwd.trim() || cwd.includes("\0")) {
    return { ok: false, reason: "repository root could not be verified: invalid workspace path" };
  }
  const target = resolve(cwd);
  if (!validCheckoutDirectory(target)) {
    return { ok: false, reason: "repository root could not be verified: workspace is not a readable directory" };
  }
  let workspace: string;
  try {
    workspace = realpathSync.native(target);
  } catch {
    return { ok: false, reason: "repository root could not be verified: workspace physical path could not be resolved" };
  }
  if (!validCheckoutDirectory(workspace)) {
    return { ok: false, reason: "repository root could not be verified: physical workspace is not a readable directory" };
  }
  if (existsSync(join(workspace, ".git"))) {
    return { ok: true, root: workspace, source: "git" };
  }
  if (!insideGitCheckout(workspace)) {
    return { ok: true, root: workspace, source: "directory" };
  }

  const timeout = options.timeoutMs ?? 3000;
  if (timeout <= 0) {
    return { ok: false, reason: "repository root could not be verified: Git timeout setting is invalid" };
  }
  const runGit: GitRunner =
    options.runGit ??
    ((args, opts) => spawnSync("git", args, opts) as GitCommandResult);
  let result: GitCommandResult;
  try {
    result = runGit(["rev-parse", "--show-toplevel"], {
      cwd: workspace,
      env: gitDiscoveryEnv(options.env ?? process.env),
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return { ok: false, reason: "repository root could not be verified: Git discovery failed" };
  }
  if (result?.error) {
    const code = (result.error as { code?: unknown }).code;
    const detail =
      code === "ETIMEDOUT"
        ? "Git discovery timed out"
        : code === "ENOENT"
          ? "Git was not found"
          : "Git discovery failed";
    return { ok: false, reason: `repository root could not be verified: ${detail}` };
  }
  if (result?.status !== 0 || typeof result.stdout !== "string") {
    return { ok: false, reason: "repository root could not be verified: Git did not report a repository root" };
  }
  const reported = result.stdout.trim();
  if (!reported || !isAbsolute(reported)) {
    return { ok: false, reason: "repository root could not be verified: Git reported an invalid root" };
  }
  let root: string;
  try {
    root = realpathSync.native(resolve(reported));
  } catch {
    return { ok: false, reason: "repository root could not be verified: Git reported an unverifiable root" };
  }
  if (!validCheckoutDirectory(root) || !existsSync(join(root, ".git"))) {
    return { ok: false, reason: "repository root could not be verified: Git reported an unusable root" };
  }
  const within = relative(root, workspace);
  if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    return { ok: false, reason: "repository root could not be verified: Git root does not contain the physical workspace" };
  }
  return { ok: true, root, source: "git" };
}
