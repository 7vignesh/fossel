/**
 * Measures the current site and the Next.js build under the same conditions.
 *
 *   npm run measure                write measurements/*.json
 *   npm run measure -- --runs 5    fewer page loads per case
 *
 * Writes:
 *   measurements/baseline.json     the current site (phase 0)
 *   measurements/foundation.json   the Next.js build and its overhead (phase 1)
 *
 * Conditions are described in MEASUREMENTS.md. Close other programs first: page
 * timings depend on the machine. Sizes do not.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { buildSite, pageUrl } from "../../scripts/build-site.mjs";
import { GROUPS } from "../../site/nav.mjs";
import { resolveFile, serve, sizes } from "./serve.mjs";

const WEBSITE = resolve(import.meta.dirname, "..");
const LEGACY = join(WEBSITE, ".generated", "legacy");
const OUT = join(WEBSITE, "out");
const runsFlag = process.argv.indexOf("--runs");
const RUNS = runsFlag === -1 ? 15 : Number(process.argv[runsFlag + 1]);
const BUILD_RUNS = 3;

const KBPS = 1000 / 8;
const PROFILES = {
  mobile: { viewport: { width: 390, height: 844 }, scale: 2, cpu: 4, latency: 150, down: 1600 * KBPS, up: 750 * KBPS },
  desktop: { viewport: { width: 1440, height: 900 }, scale: 1, cpu: 1, latency: 40, down: 10_000 * KBPS, up: 10_000 * KBPS },
};

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const round = (value, digits = 0) => Number(value.toFixed(digits));
const add = (a, b) => ({ raw: a.raw + b.raw, gzip: a.gzip + b.gzip, brotli: a.brotli + b.brotli });
const ZERO = { raw: 0, gzip: 0, brotli: 0 };

// --- build time -------------------------------------------------------------

function timed(action) {
  const start = performance.now();
  action();
  return performance.now() - start;
}

function legacyBuild() {
  const dir = mkdtempSync(join(tmpdir(), "fossel-measure-"));
  try {
    return timed(() => buildSite({ outDir: dir }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A cold production build: no .next cache. */
function nextBuild(script = "build") {
  rmSync(join(WEBSITE, ".next"), { recursive: true, force: true });
  rmSync(OUT, { recursive: true, force: true });
  return timed(() => {
    const npm = process.env.npm_execpath;
    if (!npm) throw new Error("Run this through npm: npm run measure");
    const result = spawnSync(process.execPath, [npm, "run", script], {
      cwd: WEBSITE,
      encoding: "utf8",
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
    });
    if (result.status !== 0) throw new Error(result.stdout + result.stderr);
  });
}

const buildTimes = (build) => round(median(Array.from({ length: BUILD_RUNS }, () => build())));

// --- pages ------------------------------------------------------------------

async function newPage(browser, profile) {
  const context = await browser.newContext({
    viewport: profile.viewport,
    deviceScaleFactor: profile.scale,
    colorScheme: "dark",
  });
  // Fonts and badges come from third parties and are the same for both builds.
  // Blocking them keeps an outside network out of the numbers.
  await context.route(/^https:\/\//, (route) => route.abort());
  return { context, page: await context.newPage() };
}

/** Bytes a first visit loads, from the requests the browser really makes. */
async function measureSize(browser, base, root, path) {
  const { context, page } = await newPage(browser, PROFILES.desktop);
  const loaded = { document: ZERO, stylesheet: ZERO, script: ZERO };
  const requests = { document: 0, stylesheet: 0, script: 0 };
  page.on("response", (response) => {
    const type = response.request().resourceType();
    if (!(type in loaded) || !response.url().startsWith(base)) return;
    const file = resolveFile(root, new URL(response.url()).pathname);
    loaded[type] = add(loaded[type], sizes(readFileSync(file)));
    requests[type] += 1;
  });
  await page.goto(base + path, { waitUntil: "networkidle" });
  const inline = await page.evaluate(() =>
    [...document.querySelectorAll("script:not([src])")].map((script) => script.textContent).join("\n"),
  );
  await context.close();
  return {
    html: loaded.document,
    css: loaded.stylesheet,
    js: loaded.script,
    total: add(add(loaded.document, loaded.stylesheet), loaded.script),
    inlineScriptRaw: Buffer.byteLength(inline),
    scriptRequests: requests.script,
  };
}

function observe() {
  window.__metrics = { lcp: 0, cls: 0, longTasks: [] };
  const watch = (type, callback) =>
    new PerformanceObserver((list) => list.getEntries().forEach(callback)).observe({ type, buffered: true });
  watch("largest-contentful-paint", (entry) => (window.__metrics.lcp = entry.startTime));
  watch("layout-shift", (entry) => {
    if (!entry.hadRecentInput) window.__metrics.cls += entry.value;
  });
  watch("longtask", (entry) => window.__metrics.longTasks.push([entry.startTime, entry.duration]));
}

async function loadOnce(browser, url, profile) {
  const { context, page } = await newPage(browser, profile);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: profile.latency,
    downloadThroughput: profile.down,
    uploadThroughput: profile.up,
  });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: profile.cpu });
  await page.addInitScript(observe);
  await page.goto(url, { waitUntil: "networkidle" });
  // Paint entries are delivered asynchronously. Poll on a timer, not on frames,
  // so that waiting does not itself cause the paint.
  await page.waitForFunction(
    () => performance.getEntriesByName("first-contentful-paint").length > 0 && window.__metrics.lcp > 0,
    undefined,
    { polling: 50 },
  );
  await page.waitForTimeout(300);
  const result = await page.evaluate(() => {
    const fcp = performance.getEntriesByName("first-contentful-paint")[0].startTime;
    const { lcp, cls, longTasks } = window.__metrics;
    // Main-thread time beyond 50 ms per task, after first paint.
    const blocking = longTasks
      .filter(([start, duration]) => start + duration > fcp)
      .reduce((sum, [start, duration]) => sum + Math.max(0, start + duration - Math.max(start, fcp) - 50), 0);
    return { fcp, lcp, cls, blocking };
  });
  const { metrics } = await cdp.send("Performance.getMetrics");
  result.script = metrics.find((metric) => metric.name === "ScriptDuration").value * 1000;
  await context.close();
  return result;
}

const summarise = (samples) => ({
  fcpMs: round(median(samples.map((s) => s.fcp))),
  fcpRangeMs: [round(Math.min(...samples.map((s) => s.fcp))), round(Math.max(...samples.map((s) => s.fcp)))],
  lcpMs: round(median(samples.map((s) => s.lcp))),
  lcpRangeMs: [round(Math.min(...samples.map((s) => s.lcp))), round(Math.max(...samples.map((s) => s.lcp)))],
  cls: round(Math.max(...samples.map((s) => s.cls)), 4),
  blockingMs: round(median(samples.map((s) => s.blocking))),
  scriptMs: round(median(samples.map((s) => s.script)), 1),
});

/** Interleave cases, so machine drift affects every case equally. */
async function measureTimings(browser, cases) {
  const samples = new Map(cases.map(({ key }) => [key, []]));
  for (let run = -1; run < RUNS; run += 1) {
    for (const { key, url, profile } of cases) {
      const sample = await loadOnce(browser, url, PROFILES[profile]);
      if (run >= 0) samples.get(key).push(sample); // the first round is a warm-up
    }
  }
  return (key) => summarise(samples.get(key));
}

// --- dependencies -----------------------------------------------------------

function directorySize(path) {
  return readdirSync(path, { withFileTypes: true }).reduce((sum, entry) => {
    const child = join(path, entry.name);
    if (entry.isDirectory()) return sum + directorySize(child);
    return entry.isFile() ? sum + statSync(child).size : sum;
  }, 0);
}

function dependencies() {
  const lock = JSON.parse(readFileSync(join(WEBSITE, "package-lock.json"), "utf8"));
  const installed = Object.entries(lock.packages).filter(([path]) => path);
  return {
    direct: { runtime: Object.keys(lock.packages[""].dependencies).length, development: Object.keys(lock.packages[""].devDependencies).length },
    lockedRuntimePackages: installed.filter(([, entry]) => !entry.dev && !entry.devOptional && !entry.optional).length,
    lockedPackages: installed.length,
    installedMb: round(directorySize(join(WEBSITE, "node_modules")) / 1e6),
  };
}

// --- main -------------------------------------------------------------------

const LEGACY_ROUTES = ["/", ...GROUPS.flatMap((group) => group.pages).map((page) => pageUrl(page.slug))];
const PORTED = ["/docs/cli/", "/docs/gemini-cli/"];
const LEGACY_TIMED = ["/", ...PORTED];
const NEXT_ROUTES = ["/framework-floor/", ...PORTED];

const browser = await chromium.launch();
async function measureNextSizes() {
  const site = await serve(OUT);
  const result = {};
  for (const path of NEXT_ROUTES) result[path] = await measureSize(browser, site.url, OUT, path);
  site.close();
  return result;
}

const legacyBuildMs = buildTimes(legacyBuild);
// The default bundler, for comparison only. The webpack build below is the one
// that stays on disk and is used for page timings.
const turbopack = { coldBuildMs: buildTimes(() => nextBuild("build:turbopack")), sizes: await measureNextSizes() };
const nextBuildMs = buildTimes(nextBuild);
const nextSizes = await measureNextSizes();

const legacy = await serve(LEGACY);
const next = await serve(OUT);

const legacySizes = {};
for (const path of LEGACY_ROUTES) legacySizes[path] = await measureSize(browser, legacy.url, LEGACY, path);

const cases = Object.keys(PROFILES).flatMap((profile) => [
  ...LEGACY_TIMED.map((path) => ({ key: `legacy ${profile} ${path}`, url: legacy.url + path, profile })),
  ...NEXT_ROUTES.map((path) => ({ key: `next ${profile} ${path}`, url: next.url + path, profile })),
]);
const timing = await measureTimings(browser, cases);
const timings = (site, paths) =>
  Object.fromEntries(
    Object.keys(PROFILES).map((profile) => [
      profile,
      Object.fromEntries(paths.map((path) => [path, timing(`${site} ${profile} ${path}`)])),
    ]),
  );

const conditions = {
  cpu: cpus()[0].model.trim(),
  os: `${platform()} ${release()}`,
  node: process.version,
  chromium: browser.version(),
  pageLoadsPerCase: RUNS,
  buildRuns: BUILD_RUNS,
};
await browser.close();
legacy.close();
next.close();

const write = (name, value) => writeFileSync(join(WEBSITE, "measurements", name), `${JSON.stringify(value, null, 2)}\n`);
mkdirSync(join(WEBSITE, "measurements"), { recursive: true });
write("baseline.json", {
  conditions,
  buildMs: legacyBuildMs,
  sizes: legacySizes,
  timings: timings("legacy", LEGACY_TIMED),
});
write("foundation.json", {
  conditions,
  versions: JSON.parse(readFileSync(join(WEBSITE, "package.json"), "utf8")).dependencies,
  bundler: "webpack",
  coldBuildMs: nextBuildMs,
  dependencies: dependencies(),
  sizes: nextSizes,
  timings: timings("next", NEXT_ROUTES),
  turbopack,
});
console.log("Wrote measurements/baseline.json and measurements/foundation.json");
