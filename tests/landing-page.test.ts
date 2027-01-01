import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const html = readFileSync(join(root, "index.html"), "utf8");
const css = readFileSync(join(root, "site", "static", "landing.css"), "utf8");

test("the landing page loads only its own local script asset", () => {
  // No third-party script dependency remains after removing Lucide.
  // Reject external, protocol-relative and unexpected script sources.
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi)];
  assert.deepEqual(scripts.map(([, double, single, bare]) => double ?? single ?? bare), ["/landing.mjs"]);
  assert.match(scripts[0][0], /\btype="module"/);
});

test("GitHub links remain text-labelled without relying on an icon library", () => {
  assert.doesNotMatch(html, /data-lucide/);
  const links = [...html.matchAll(/<a\b[^>]*\bhref="https:\/\/github\.com\/7vignesh\/fossel"[^>]*>([^<]+)<\/a>/g)];
  assert.deepEqual(links.map(([, label]) => label.trim().replace(/ ↗$/, "")), ["GitHub", "Star on GitHub", "GitHub"]);
});

test("README examples use the neutral placeholder repo", () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  assert.doesNotMatch(readme, /RocketChat/);
});

test("the responsive memory, feature and tool grids shrink and long command text wraps", () => {
  // A bare 1fr track cannot shrink below its widest unbreakable line.
  // Check the actual replacement stylesheet, including the mobile breakpoint.
  const mobile = css.match(/@media \(max-width: 760px\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(mobile, "missing mobile breakpoint");
  for (const selector of ["memory-track", "features", "tool-catalogue"]) {
    const re = new RegExp("\\." + selector + "\\s*\\{[^}]*grid-template-columns:\\s*minmax\\(0, 1fr\\);");
    assert.match(mobile, re, selector + " must collapse to a shrinkable column");
  }
  assert.match(css, /\.hero-command code, \.install-command code\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/);
  assert.match(css, /\.tool-catalogue code\s*\{[^}]*overflow-wrap:\s*anywhere;[^}]*min-width:\s*0;/);
});
