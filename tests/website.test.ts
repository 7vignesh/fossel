import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), "utf8").replace(/\r\n/g, "\n");
const landing = read("index.html");

test("landing benchmark snapshot matches the committed result files", () => {
  const match = landing.match(/<script type="application\/json" id="bench-data">([\s\S]*?)<\/script>/);
  assert.ok(match, "landing page has no inline bench-data JSON");
  const embedded = JSON.parse(match[1]) as {
    repoMemory: { queries: number; modes: Record<string, { hitRate: Record<string, number>; mrr: number }> };
    scale: { dataset: { documents: number; queries: number }; systems: Record<string, Record<string, number>> };
  };
  const repo = JSON.parse(read("bench", "results", "repo-memory.json"));
  const neural = JSON.parse(read("bench", "results", "neural-compare.json"));

  assert.equal(embedded.repoMemory.queries, repo.modes.fts.search.queries);
  for (const mode of ["fts", "hybrid", "vector"]) {
    assert.deepEqual(embedded.repoMemory.modes[mode].hitRate, repo.modes[mode].search.hitRate, `${mode} hitRate`);
    assert.equal(embedded.repoMemory.modes[mode].mrr, repo.modes[mode].search.mrr, `${mode} mrr`);
  }

  assert.equal(embedded.scale.dataset.documents, neural.dataset.documents);
  assert.equal(embedded.scale.dataset.queries, neural.dataset.queries);
  const ids: Record<string, string> = { fts: "fossel-fts", hybrid: "fossel-hybrid", neural: "sqlite-vec-minilm" };
  const p50: Record<string, string> = {
    fts: "latencyMs.search.p50",
    hybrid: "latencyMs.retrieval.p50",
    neural: "latencyMs.embeddingPlusKnn.p50",
  };
  const at = (obj: Record<string, unknown>, path: string): number =>
    path.split(".").reduce((value: unknown, key) => (value as Record<string, unknown>)[key], obj) as number;
  for (const [key, id] of Object.entries(ids)) {
    const result = neural.results.find((entry: { id: string }) => entry.id === id);
    assert.ok(result, `missing ${id}`);
    assert.equal(embedded.scale.systems[key].symbolTop1, result.recall.symbol.top1, `${key} symbol top1`);
    assert.equal(embedded.scale.systems[key].paraphraseTop3, result.recall.paraphrase.top3, `${key} paraphrase top3`);
    assert.equal(embedded.scale.systems[key].queryP50Ms, at(result, p50[key]), `${key} query p50`);
    assert.equal(embedded.scale.systems[key].indexBuildMs, result.indexBuildMs, `${key} index build`);
  }
});

test("landing page has the Website 2.0 interactive sections and controls", () => {
  for (const id of ["lifecycle-demo", "inspector-demo", "arch-panel", "benchmarks", "hl-memory-stage"]) {
    assert.ok(landing.includes(`id="${id}"`), `missing #${id}`);
  }
  for (const agent of ["claude-code", "codex", "cursor", "pi"]) {
    assert.ok(landing.includes(`data-agent="${agent}"`), `missing agent ${agent}`);
  }
  for (const stage of ["write", "recall", "merge", "correct", "drift"]) {
    assert.ok(landing.includes(`data-stage="${stage}"`), `missing lifecycle stage ${stage}`);
  }
  assert.match(landing, /<label for="inspector-search">/);
  assert.match(landing, /<label for="inspector-type">/);
  assert.match(landing, /data-inspector-retire/);
  assert.match(landing, /data-bench-k="5"/);
  assert.match(landing, /data-scale="queryP50Ms"/);
  assert.match(landing, /<label for="hl-memory-slider">/);
  assert.match(landing, /aria-live="polite"/);
});

test("Hairline illustration ships locally and matches the skill kernel", () => {
  const asset = read("site", "static", "hairline-memory.js");
  const kernelHash = read("site", "static", "hairline-memory.js").match(/hairline kernel sha256:([a-f0-9]{64})/);
  assert.ok(kernelHash, "Hairline kernel hash missing from site asset");
  assert.match(asset, /name: "memory-cabinet"/);
  assert.match(asset, /data-hairline/);
  assert.match(landing, /<script src="\/hairline-memory\.js" defer><\/script>/);
  assert.doesNotMatch(asset, /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource/, "Hairline asset must not reach outside resources");
});

test("docs keep shared tokens, reduced motion, and accessible focus states", () => {
  const docs = read("site", "docs.css");
  assert.match(docs, /--nav-h: 69px/);
  assert.match(docs, /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(docs, /transition:\s*all/);
  assert.doesNotMatch(docs, /text-transform:\s*uppercase/);
});

test("site distinguishes published 3.3.0 features from unreleased main features", () => {
  assert.match(landing, /class="release-strip"/);
  assert.match(landing, /<span class="release-tag published">3\.3\.0<\/span> published on npm/);
  assert.match(landing, /<span class="release-tag unreleased">Unreleased<\/span> items are on main for the next release/);
  assert.match(landing, /Published 3\.3\.0 behavior/);
  assert.match(landing, /Simulated preview of the upcoming <code>retire<\/code> action/);
  assert.match(landing, /exposes 18 tools/);
  assert.match(landing, /data-tool="get_handoff" data-release="unreleased"/);
  assert.match(landing, /data-tool="save_handoff" data-release="unreleased"/);
  assert.match(landing, /In published 3\.3\.0/);
  assert.match(landing, /Unreleased on main/);
  assert.match(landing, /Agentic onboarding with <code>fossel init --agentic<\/code>/);
});

test("docs pages carry release status and mark unreleased capabilities", () => {
  const mcpTools = read("site", "pages", "mcp-tools.html");
  const lifecycle = read("site", "pages", "memory-lifecycle.html");
  const docsCli = read("site", "pages", "cli.html");
  const llms = read("site", "static", "llms.txt");
  const build = read("scripts", "build-site.mjs");
  assert.match(mcpTools, /publishes 18 tools/);
  assert.match(mcpTools, /Working state \(read-only\) <span class="release-tag unreleased">Unreleased<\/span>/);
  assert.match(lifecycle, /Correction proposals|explicit replacement[\s\S]*release-tag unreleased/);
  assert.match(build, /release-strip docs-release/);
  assert.match(build, /Unreleased<\/span> items are on main for the next release/);
  assert.match(docsCli, /<code>fossel init --agentic<\/code> <span class="release-tag unreleased">Unreleased<\/span>/);
  assert.match(docsCli, /18 are published in 3\.3\.0/);
  assert.match(llms, /Release status: published npm release is Fossel 3\.3\.0/);
});
