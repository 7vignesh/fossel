import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let cached: string | undefined;

/**
 * The version in this package's `package.json`, which is the one place it is
 * written down.
 *
 * Found by walking up from the running file to the nearest `package.json` whose
 * name is `fossel`. A fixed relative path would be wrong in one of the layouts:
 * `src/lib/version.ts` is two levels below the package root, but `tsup` bundles
 * this module into `dist/index.js` and `dist/cli.js`, one level below it. The
 * walk also covers an npm install (`node_modules/fossel/dist/...`) and the
 * Docker runtime image. `package.json` is always part of the published package.
 *
 * Returns `"unknown"` rather than throwing: a missing version string must not
 * stop the server from starting.
 */
export function getVersion(): string {
  if (cached !== undefined) {
    return cached;
  }
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as {
          name?: unknown;
          version?: unknown;
        };
        if (parsed.name === "fossel" && typeof parsed.version === "string") {
          cached = parsed.version;
          return cached;
        }
      } catch {
        // An unreadable package.json is not ours; keep walking.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  cached = "unknown";
  return cached;
}
