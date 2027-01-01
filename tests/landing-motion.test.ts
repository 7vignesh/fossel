import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
// @ts-expect-error plain .mjs with no type declarations
import { createRecallController, copyCommand, initLanding } from "../site/static/landing.mjs";
// @ts-expect-error plain .mjs build script, no type declarations
import { buildSite } from "../scripts/build-site.mjs";

test("the memory demo plays a finite three-stage sequence and ends at recall", () => {
  const stages: number[] = [];
  const pending = new Map<number, () => void>();
  let next = 0;
  const controller = createRecallController({
    render: (stage: number) => stages.push(stage),
    schedule: (callback: () => void) => { pending.set(++next, callback); return next; },
    cancel: (id: number) => pending.delete(id),
  });
  controller.replay();
  assert.deepEqual(stages, [0]);
  for (const id of [1, 2]) {
    const callback = pending.get(id)!;
    pending.delete(id);
    callback();
  }
  assert.deepEqual(stages, [0, 1, 2]);
  assert.equal(pending.size, 0);
});

test("manual stage selection, cancellation and replay cannot be overwritten by stale timers", () => {
  const stages: number[] = [];
  let queued: (() => void) | undefined;
  const controller = createRecallController({
    render: (stage: number) => stages.push(stage),
    schedule: (callback: () => void) => { queued = callback; return 1; },
    cancel: () => {},
  });
  controller.replay();
  const stale = queued!;
  controller.select(2);
  stale();
  assert.deepEqual(stages, [0, 2]);
  controller.select(99);
  assert.deepEqual(stages, [0, 2]);
  controller.replay();
  const stopped = queued!;
  controller.stop();
  stopped();
  assert.deepEqual(stages, [0, 2, 0]);
});

test("reduced motion never schedules animation and clipboard errors are reported accurately", async () => {
  const stages: number[] = [];
  const controller = createRecallController({
    render: (stage: number) => stages.push(stage),
    schedule: () => { throw new Error("unexpected timer"); },
    reducedMotion: () => true,
  });
  controller.replay();
  assert.deepEqual(stages, [2]);
  controller.select(1);
  assert.deepEqual(stages, [2, 1]);
  const values: string[] = [];
  assert.equal(await copyCommand("npx -y fossel init", { writeText: async (text: string) => { values.push(text); } }), true);
  assert.deepEqual(values, ["npx -y fossel init"]);
  assert.equal(await copyCommand("x", undefined), false);
  assert.equal(await copyCommand("x", { writeText: async () => { throw new Error("denied"); } }), false);
});

test("landing ships its local motion assets, working internal links and a static recall fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-landing-"));
  try {
    buildSite({ outDir: dir });
    const html = readFileSync(join(dir, "index.html"), "utf8");
    for (const [, url] of html.matchAll(/(?:href|src)="(\/[^"#]*)"/g)) {
      const file = url.endsWith("/") ? join(dir, url, "index.html") : join(dir, url);
      assert.ok(existsSync(file), "missing asset: " + url);
    }
    for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(html.includes('id="' + id + '"'), "missing anchor: " + id);
    }
    assert.match(html, /data-demo-stage="2"/);
    assert.match(html, /Illustrative memory flow, not a live agent session/);
    assert.match(html, /data-stage="2" aria-pressed="true" disabled/);
    assert.match(html, /A fresh session gets the relevant convention back/);
    assert.match(readFileSync(join(dir, "landing.css"), "utf8"), /prefers-reduced-motion: reduce/);
    assert.match(html, /<link rel="stylesheet" href="\/landing.css">/);
    assert.match(html, /<script type="module" src="\/landing.mjs"><\/script>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("landing first paint, module initialization and docs agree on the saved or system theme", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-theme-"));
  try {
    buildSite({ outDir: dir });
    const landing = readFileSync(join(dir, "index.html"), "utf8");
    const docs = readFileSync(join(dir, "docs", "index.html"), "utf8");
    const themeScript = (html: string) => {
      // Both trusted build fixtures emit the first-paint theme script as an
      // exact, bare inline <script> block. Check that contract rather than
      // attempting to parse or filter arbitrary HTML with a regular expression.
      const opening = "<script>";
      const start = html.indexOf(opening);
      assert.notEqual(start, -1, "missing first-paint theme script");
      const bodyStart = start + opening.length;
      const end = html.indexOf("</script>", bodyStart);
      assert.notEqual(end, -1, "missing first-paint theme script terminator");
      const script = html.slice(bodyStart, end);
      assert.ok(script.includes("fossel-theme"), "unexpected first inline script");
      return script;
    };
    assert.throws(() => themeScript("<head></head>"), /missing first-paint/);
    assert.throws(() => themeScript("<script>unexpected</script>"), /unexpected first inline script/);
    for (const saved of [null, "invalid", "light", "dark", "unavailable"]) {
      for (const light of [true, false]) {
        const expected = saved === "light" || saved === "dark" ? saved : light ? "light" : "dark";
        const root = {
          dataset: { theme: "dark" },
          setAttribute(name: string, value: string) {
            assert.equal(name, "data-theme");
            this.dataset.theme = value;
          },
        };
        const writes: string[] = [];
        const localStorage = {
          getItem(key: string) {
            assert.equal(key, "fossel-theme");
            if (saved === "unavailable") throw new Error("blocked");
            return saved;
          },
          setItem(key: string, value: string) {
            assert.equal(key, "fossel-theme");
            if (saved === "unavailable") throw new Error("blocked");
            writes.push(value);
          },
        };
        const matchMedia = (query: string) => {
          assert.equal(query, "(prefers-color-scheme: light)");
          return { matches: light };
        };
        let click: (() => void) | undefined;
        const button = {
          textContent: "",
          hidden: true,
          label: "",
          setAttribute(name: string, value: string) {
            assert.equal(name, "aria-label");
            this.label = value;
          },
          addEventListener(event: string, callback: () => void) {
            assert.equal(event, "click");
            click = callback;
          },
        };
        const document = {
          documentElement: root,
          querySelector: (selector: string) => selector === "[data-theme-toggle]" ? button : null,
          querySelectorAll: () => [],
        };
        for (const html of [landing, docs]) {
          root.dataset.theme = "dark";
          runInNewContext(themeScript(html), { document, localStorage, matchMedia });
          assert.equal(root.dataset.theme, expected, `first paint: ${saved}/${light}`);
        }
        // Simulate the module without the inline script (e.g. a strict CSP).
        root.dataset.theme = "dark";
        initLanding(document, { localStorage, matchMedia, location: { hash: "" }, addEventListener() {} });
        assert.equal(root.dataset.theme, expected, `module: ${saved}/${light}`);
        assert.equal(button.hidden, false);
        const next = expected === "light" ? "dark" : "light";
        assert.equal(button.label, `Switch to ${next} theme`);
        assert.deepEqual(writes, [], "initialization must not save a preference");
        assert.ok(click);
        click();
        assert.equal(root.dataset.theme, next);
        assert.equal(button.label, `Switch to ${expected} theme`);
        assert.deepEqual(writes, saved === "unavailable" ? [] : [next]);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
