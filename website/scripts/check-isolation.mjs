/**
 * Fails if the website could reach people who install the `fossel` package:
 *   - the npm tarball may contain only dist/ and npm's standard files
 *   - the root manifest must not use workspaces or name a frontend package
 *   - the root lockfile must not resolve a frontend package
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..", "..");
const FRONTEND = /^(next|react|react-dom|scheduler|playwright|playwright-core|@next\/.+|@playwright\/.+|@types\/react(-dom)?)$/;
const readJson = (name) => JSON.parse(readFileSync(join(ROOT, name), "utf8"));
const problems = [];

const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run this through npm: npm run check:isolation");
const pack = spawnSync(process.execPath, [npm, "pack", "--dry-run", "--json", "--ignore-scripts"], {
  cwd: ROOT,
  encoding: "utf8",
});
if (pack.status !== 0) throw new Error(`npm pack failed: ${pack.stderr}`);
// npm 12 keys this output by package name. Earlier versions return an array.
const [tarball] = Object.values(JSON.parse(pack.stdout));
const files = tarball.files.map((file) => file.path);
for (const file of files) {
  if (!/^(LICENSE|README\.md|package\.json|dist\/.+)$/.test(file)) problems.push(`npm package contains ${file}`);
}

const manifest = readJson("package.json");
if (manifest.workspaces) problems.push("root package.json declares workspaces");
for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
  for (const name of Object.keys(manifest[field] ?? {})) {
    if (FRONTEND.test(name)) problems.push(`root ${field} contains ${name}`);
  }
}

for (const path of Object.keys(readJson("package-lock.json").packages)) {
  const name = path.split("node_modules/").pop();
  if (path.startsWith("website") || FRONTEND.test(name)) problems.push(`root lockfile contains ${path}`);
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`Isolated. npm package: ${files.length} files (${files.join(", ")})`);
console.log(`Runtime dependencies: ${Object.keys(manifest.dependencies).join(", ")}`);
