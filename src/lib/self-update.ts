import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `fossel update`: run the package manager command that fetches the latest
 * release. Fossel itself still makes no network request; npm does, because
 * the user asked it to.
 *
 * How the running copy was installed decides the command:
 *   - global npm install -> npm install -g fossel@latest
 *   - npx cache (_npx)   -> npx -y fossel@latest --version, which refreshes
 *                           the cache that `npx -y fossel` in MCP configs runs
 *   - anything else (a project dependency, a source checkout) -> print the
 *     commands and change nothing, since the right one depends on that setup.
 */

export type InstallKind = "global" | "npx" | "other";

export interface UpdatePlan {
  kind: InstallKind;
  /** argv to run, or null when Fossel should only print advice. */
  command: string[] | null;
  display: string;
}

function packageRoot(): string {
  try {
    return realpathSync(dirname(fileURLToPath(import.meta.url)));
  } catch {
    return dirname(fileURLToPath(import.meta.url));
  }
}

/** Classify an install from the path of the running file. */
export function detectInstallKind(
  filePath: string,
  globalRoot: string | null,
): InstallKind {
  const norm = (p: string) => p.replace(/[\\/]+/g, "/").toLowerCase();
  const path = norm(filePath);
  if (/\/_npx\/[^/]+\/node_modules\/fossel\//.test(path)) return "npx";
  if (globalRoot && path.startsWith(`${norm(globalRoot).replace(/\/$/, "")}/fossel/`)) {
    return "global";
  }
  return "other";
}

function npmGlobalRoot(): string | null {
  try {
    const r = spawnSync("npm", ["root", "-g"], {
      encoding: "utf8",
      shell: process.platform === "win32",
      timeout: 15_000,
    });
    const out = r.status === 0 ? r.stdout.trim() : "";
    return out || null;
  } catch {
    return null;
  }
}

export function planUpdate(kind: InstallKind): UpdatePlan {
  if (kind === "global") {
    return { kind, command: ["npm", "install", "-g", "fossel@latest"], display: "npm install -g fossel@latest" };
  }
  if (kind === "npx") {
    return { kind, command: ["npx", "-y", "fossel@latest", "--version"], display: "npx -y fossel@latest --version" };
  }
  return { kind, command: null, display: "" };
}

export interface RunUpdateOptions {
  /** Path of the running file; defaults to this module's location. */
  filePath?: string;
  globalRoot?: string | null;
  /** Replaces spawning (tests). Returns the exit status. */
  exec?: (argv: string[]) => number;
  log?: (line: string) => void;
}

export function runUpdate(options: RunUpdateOptions = {}): number {
  const log = options.log ?? ((line: string) => console.log(line));
  const filePath = options.filePath ?? `${packageRoot()}${sep}`;
  const globalRoot = options.globalRoot !== undefined ? options.globalRoot : npmGlobalRoot();
  const plan = planUpdate(detectInstallKind(filePath, globalRoot));

  if (!plan.command) {
    log("This copy of Fossel is not a global npm install or an npx install, so it was not changed.");
    log("Update it the way it was installed:");
    log("  global install:      npm install -g fossel@latest");
    log("  npx (MCP configs):   npx -y fossel@latest --version");
    log("  project dependency:  npm install fossel@latest");
    return 0;
  }

  log(`Running: ${plan.display}`);
  const exec =
    options.exec ??
    ((argv: string[]) =>
      spawnSync(argv[0], argv.slice(1), {
        stdio: "inherit",
        // npm and npx are .cmd shims on Windows.
        shell: process.platform === "win32",
      }).status ?? 1);
  const status = exec(plan.command);
  if (status !== 0) {
    log(`Update failed (exit ${status}). Run it yourself: ${plan.display}`);
    return status;
  }
  log("Done. Restart your agent (Claude Code, Codex, Cursor, Pi) so it starts the new version.");
  return 0;
}
