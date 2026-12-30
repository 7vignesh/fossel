/**
 * The repository boundary for agent (MCP) mutations.
 *
 * Every MCP tool that writes memories acts on the workspace repository only:
 * an explicit `repo` argument must name the workspace itself, and an id-based
 * lookup only finds memories stored under the workspace key. Reads keep their
 * own scoping rules, and the human CLI (`fossel inspect`) is not affected.
 */

import type Database from "better-sqlite3";
import { resolveRepo, resolveRepoArg, type ResolvedRepo } from "./repo.js";

/** An MCP write named a repository other than the workspace's. */
export class CrossRepoWriteError extends Error {}

function shownKey(key: string): string {
  return key.slice(0, 120).replace(/[^\w.~/@:-]/g, "?");
}

/**
 * The repository an MCP write acts on. With no `repo` argument this is the
 * workspace repository. An explicit argument is accepted only when it resolves
 * to that same repository; anything else throws CrossRepoWriteError naming both
 * repositories, before any alias or row is written.
 */
export function resolveWriteRepo(
  db: Database.Database,
  workspace: string,
  input: string | undefined,
  options: { persistAliases?: boolean } = {},
): ResolvedRepo {
  const own = resolveRepo(workspace, db, { persistAliases: false });
  if (input !== undefined && input.trim().length > 0) {
    const target = resolveRepoArg(input, workspace, db, { persistAliases: false }).canonical;
    if (target !== own.canonical) {
      throw new CrossRepoWriteError(
        `Repository "${shownKey(target)}" is not this workspace's repository (${shownKey(own.canonical)}). ` +
          "Agents can only change memories of the workspace repository; nothing was changed.",
      );
    }
  }
  return options.persistAliases === false ? own : resolveRepo(workspace, db, options);
}

/** The workspace repository key that id-based mutations are limited to. */
export function workspaceRepoKey(db: Database.Database, workspace: string): string {
  return resolveRepo(workspace, db, { persistAliases: false }).canonical;
}

/** Not-found text for an id-based mutation, naming the repository searched. */
export function notFoundInRepo(id: string | number, repo: string): string {
  return `Memory ${id} not found in repository ${shownKey(repo)}.`;
}
