import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CHANGELOG_URL, RELEASE_NOTES } from "./release-notes.js";
import { getVersion } from "./version.js";

/**
 * "Fossel was updated" notice, computed offline.
 *
 * `npx -y fossel` picks up new releases on its own, so users are upgraded
 * without being told. Fossel remembers the last version that showed the
 * notice in `~/.fossel/version.json` and, the first time a newer version
 * runs, appends one line to the agent's context (or the terminal).
 *
 * Shown once per upgrade, not once per session: the new version is written
 * before the notice is returned, so a second terminal pane opened a moment
 * later sees it as already announced. The write is an atomic rename and the
 * comparison is re-done right before it, which keeps two racing processes
 * from both announcing in all but a narrow window. Every failure is silent.
 */

interface VersionState {
  last_seen_version: string;
  updated_at: number;
}

export function defaultVersionStatePath(): string {
  // Next to the default database, unless the database was moved: then follow
  // it, so an isolated FOSSEL_DB_PATH (tests, a second profile) has its own.
  const db = process.env.FOSSEL_DB_PATH?.trim();
  return db ? join(dirname(db), "version.json") : join(homedir(), ".fossel", "version.json");
}

/** Parse "2.3.0" / "2.3.0-beta.1". Null for anything else. */
function parseVersion(value: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim());
  return match ? match.slice(1, 4).map(Number) : null;
}

/** Negative when a < b, 0 when equal, positive when a > b. Prerelease tags
 * are ignored: 2.4.0-beta.1 counts as 2.4.0. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function readState(path: string): VersionState | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<VersionState>;
    return typeof parsed.last_seen_version === "string"
      ? { last_seen_version: parsed.last_seen_version, updated_at: Number(parsed.updated_at) || 0 }
      : null;
  } catch {
    return null;
  }
}

function writeState(path: string, version: string, now: number): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ last_seen_version: version, updated_at: now })}\n`, "utf8");
    renameSync(temp, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * The line for an upgrade from `from` to `to`. Highlights and the refresh hint
 * cover every release in between, so skipping 2.3.0 still mentions it.
 */
export function formatUpdateNotice(from: string, to: string): string {
  const crossed = Object.keys(RELEASE_NOTES)
    .filter((v) => compareVersions(v, from) > 0 && compareVersions(v, to) <= 0)
    .sort(compareVersions);
  const highlights = crossed.map((v) => RELEASE_NOTES[v].highlight);
  const refresh = crossed.some((v) => RELEASE_NOTES[v].refreshConfigs);

  let line = `Fossel was updated to ${to} (from ${from}).`;
  if (highlights.length > 0) line += ` New: ${highlights.join("; ")}.`;
  if (refresh) line += " Run `npx -y fossel init --global` to refresh agent rules, hooks and MCP configs.";
  line += ` Notes: ${CHANGELOG_URL}`;
  return line;
}

export interface UpdateNoticeOptions {
  statePath?: string;
  /** Running version; defaults to package.json. */
  version?: string;
  now?: number;
  env?: NodeJS.ProcessEnv;
  /** Read the possible notice without claiming it, to reserve space before delivery state is saved. */
  preview?: boolean;
}

/**
 * Return the notice once per upgrade, or null. Claims the version first: if
 * the state cannot be written the notice is not shown, because an unwritable
 * state would otherwise repeat it in every session.
 *
 * A first run (no state file) records the version silently: a new user has
 * nothing to be told. A downgrade is recorded silently too, so a later
 * re-upgrade is announced again.
 */
export function takeUpdateNotice(options: UpdateNoticeOptions = {}): string | null {
  try {
    const disabled = options.env
      ? options.env.FOSSEL_NO_UPDATE_NOTICE
      : process.env.FOSSEL_NO_UPDATE_NOTICE;
    if (disabled === "1") return null;
    const version = options.version ?? getVersion();
    if (!parseVersion(version)) return null;
    const path = options.statePath ?? defaultVersionStatePath();
    const now = options.now ?? Math.floor(Date.now() / 1000);

    const seen = readState(path)?.last_seen_version;
    if (seen === version) return null;
    if (seen === undefined || compareVersions(version, seen) <= 0) {
      if (!options.preview) writeState(path, version, now);
      return null;
    }
    // Re-check just before claiming, to narrow the window in which two panes
    // starting at the same moment could both announce.
    if (readState(path)?.last_seen_version === version) return null;
    if (!options.preview && !writeState(path, version, now)) return null;
    return formatUpdateNotice(seen, version);
  } catch {
    return null;
  }
}
