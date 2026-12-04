import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const html = readFileSync(join(import.meta.dirname, "..", "index.html"), "utf8");

test("the landing page loads third-party scripts pinned, with an integrity hash", () => {
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="(https?:\/\/[^"]+)"[^>]*>/g)];
  assert.ok(scripts.length > 0, "expected the Lucide script tag");
  for (const [tag, src] of scripts) {
    assert.doesNotMatch(src, /@latest\b/, `${src} is not pinned to a version`);
    assert.match(src, /@\d+\.\d+\.\d+\//, `${src} has no exact version`);
    assert.match(tag, /integrity="sha(256|384|512)-[A-Za-z0-9+/=]+"/, `${src} has no integrity hash`);
    assert.match(tag, /crossorigin="anonymous"/, `${src} needs crossorigin for integrity to apply`);
  }
});

test("no icon is requested that the pinned Lucide release does not ship", () => {
  // Lucide removed brand icons, so `github` rendered as an empty box with a
  // console warning. The GitHub mark is inline SVG instead.
  assert.doesNotMatch(html, /data-lucide="github"/);
  assert.equal((html.match(/class="gh-mark"/g) ?? []).length, 2);
});

test("README examples use the neutral placeholder repo", () => {
  const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
  assert.doesNotMatch(readme, /RocketChat/);
});

test("the install and tools grids collapse to minmax(0, 1fr) so wide code cannot overflow on phones", () => {
  // A bare `1fr` track is minmax(auto, 1fr): it cannot shrink below its widest
  // unbreakable line. The <pre> blocks in these two grids pushed the page to
  // 498px wide at a 390px viewport.
  for (const selector of [".split", ".tool-detail"]) {
    const re = new RegExp(`@media \\(max-width: \\d+px\\) \\{ \\${selector} \\{ grid-template-columns: minmax\\(0, 1fr\\);`);
    assert.match(html, re, `${selector} must collapse to minmax(0, 1fr)`);
  }
});
