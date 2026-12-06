import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (...p: string[]): string => readFileSync(join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n");

const repoMemory = JSON.parse(read("bench", "results", "repo-memory.json"));
const neural = JSON.parse(read("bench", "results", "neural-compare.json"));
const readme = read("README.md");
const landing = read("index.html");

const pct = (n: number): string => (n * 100).toFixed(1);
const fts = repoMemory.modes.fts.search;
const ftsScale = neural.results.find((r: { id: string }) => r.id === "fossel-fts");

test("README retrieval table matches bench/results/repo-memory.json", () => {
  for (const mode of ["fts", "vector", "hybrid"] as const) {
    const s = repoMemory.modes[mode].search;
    const cells = [1, 3, 5, 10].map((k) => pct(s.hitRate[k]));
    const row = readme.split("\n").find((l) => l.startsWith(`| \`${mode}\` | `) && l.includes("%"));
    assert.ok(row, `no README row for ${mode}`);
    const plain = row.replace(/\*\*/g, "");
    for (const cell of cells) assert.ok(plain.includes(`${cell}%`), `${mode}: ${cell}% missing in ${plain}`);
    assert.ok(plain.includes(s.mrr.toFixed(3)), `${mode} MRR`);
  }
});

test("README headline table and landing stats quote the committed numbers", () => {
  const p50 = ftsScale.latencyMs.search.p50.toFixed(2);
  const p95 = ftsScale.latencyMs.search.p95.toFixed(2);
  const build = Math.round(ftsScale.indexBuildMs);
  assert.ok(readme.includes(`**${p50} ms** p50, ${p95} ms p95`), "README latency");
  assert.ok(readme.includes(`**${build} ms**`), "README index build");
  assert.ok(readme.includes(`hit@5 **${pct(fts.hitRate[5])}%**`), "README hit@5");
  assert.ok(readme.includes(`MRR ${fts.mrr.toFixed(3)}`), "README MRR");

  assert.ok(landing.includes(`<em>${p50}ms</em>`), "landing latency");
  assert.ok(landing.includes(`<em>${pct(fts.hitRate[5])}%</em>`), "landing hit@5");
  assert.doesNotMatch(landing, /&lt;100ms/);
});

test("README and landing show trust badges", () => {
  for (const text of [readme, landing]) {
    for (const needle of ["img.shields.io/npm/v/fossel", "img.shields.io/npm/dm/fossel", "workflows/ci.yml", "img.shields.io/github/license/7vignesh/fossel"]) {
      assert.ok(text.includes(needle), `missing badge ${needle}`);
    }
    assert.ok(text.includes("MCP_clients-Claude_Code"));
  }
});

test("the server never fetches the badges: they are static links on pages only", () => {
  const src = read("src", "index.ts") + read("src", "cli.ts");
  assert.doesNotMatch(src, /shields\.io/);
});

test("landing page test count equals the number of tests in the suite", () => {
  // Every test is a top-level `test(` call (no loop-generated or nested tests),
  // so counting them equals the `# tests` total of `npm test`. Skipped tests are
  // included: they are registered, and run on the platforms that support them.
  const dir = join(ROOT, "tests");
  let total = 0;
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".test.ts"))) {
    total += (readFileSync(join(dir, name), "utf8").match(/^test\(/gm) ?? []).length;
  }
  const stat = landing.match(/<em>(\d+)<\/em><\/div>\s*<div class="stat-lbl">tests · CI gated/);
  assert.ok(stat, "landing page has no tests stat");
  assert.equal(Number(stat[1]), total, `index.html says ${stat[1]} tests, the suite has ${total}`);
});

test("the test counter sees every test (no describe/it/nested or generated tests)", () => {
  const dir = join(ROOT, "tests");
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".test.ts"))) {
    const text = readFileSync(join(dir, name), "utf8");
    assert.doesNotMatch(text, /^[ \t]*(describe|it|suite)\(/m, `${name} uses describe/it`);
    assert.doesNotMatch(text, /^[ \t]+test\(/m, `${name} has an indented test( call`);
  }
});
