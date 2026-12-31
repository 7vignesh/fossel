import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
// @ts-expect-error plain .mjs build script, no type declarations
import { buildSite } from "../scripts/build-site.mjs";
// @ts-expect-error plain .mjs script, no type declarations
import * as links from "../scripts/install-links.mjs";
import { ALL_TOOL_NAMES, CORE_TOOL_NAMES } from "../src/lib/tool-surface.js";

const ROOT = join(import.meta.dirname, "..");
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), "utf8");
const README = read("README.md");
const LANDING = read("index.html");
const LLMS = read("site", "static", "llms.txt");

test("the Cursor deep link decodes to the server entry init prints", () => {
  const url = new URL(links.cursorDeepLink());
  assert.equal(url.protocol, "cursor:");
  assert.equal(url.host, "anysphere.cursor-deeplink");
  assert.equal(url.pathname, "/mcp/install");
  assert.equal(url.searchParams.get("name"), "fossel");
  const config = JSON.parse(Buffer.from(url.searchParams.get("config")!, "base64").toString("utf8"));
  assert.deepEqual(config, { command: "npx", args: ["-y", "fossel"], env: { FOSSEL_WORKSPACE: "${workspaceFolder}" } });

  const web = new URL(links.cursorWebLink());
  assert.equal(web.origin + web.pathname, "https://cursor.com/install-mcp");
  assert.equal(web.search, url.search);
});

test("the VS Code deep link decodes to a named stdio entry, and the redirect wraps it", () => {
  const deep = links.vscodeDeepLink();
  assert.ok(deep.startsWith("vscode:mcp/install?"));
  assert.deepEqual(JSON.parse(decodeURIComponent(deep.slice("vscode:mcp/install?".length))), {
    name: "fossel",
    command: "npx",
    args: ["-y", "fossel"],
  });
  const web = new URL(links.vscodeWebLink());
  assert.equal(web.origin + web.pathname, "https://vscode.dev/redirect");
  assert.equal(web.searchParams.get("url"), deep);
});

test("Ask links carry the llms.txt prompt", () => {
  for (const [link, origin] of [
    [links.askClaudeLink(), "https://claude.ai"],
    [links.askChatGptLink(), "https://chatgpt.com"],
  ]) {
    const url = new URL(link);
    assert.equal(url.origin, origin);
    assert.match(url.searchParams.get("q")!, /https:\/\/fossel\.app\/llms\.txt/);
  }
});

test("README embeds every generated link and the setup prompt verbatim", () => {
  for (const url of [links.cursorWebLink(), links.vscodeWebLink(), links.askClaudeLink(), links.askChatGptLink()]) {
    assert.ok(README.includes(`](${url})`), `README is missing ${url.slice(0, 60)}`);
  }
  assert.ok(README.includes(links.SETUP_PROMPT));
  // GitHub strips non-http hrefs, so README must not link to app schemes directly.
  assert.doesNotMatch(README, /\]\((?:cursor|vscode):/);
});

test("the landing page embeds the app deep links and Ask links, HTML-escaped", () => {
  const esc = (u: string) => u.replace(/&/g, "&amp;");
  for (const url of [links.cursorDeepLink(), links.vscodeDeepLink(), links.askClaudeLink(), links.askChatGptLink()]) {
    assert.ok(LANDING.includes(`href="${esc(url)}"`), `index.html is missing ${url.slice(0, 60)}`);
  }
  assert.match(LANDING, /href="\/llms\.txt"/);
});

test("llms.txt follows the llmstxt.org shape and matches the code", () => {
  const lines = LLMS.split(/\r?\n/);
  assert.match(lines[0], /^# Fossel$/);
  assert.match(lines.find((l) => l.startsWith(">")) ?? "", /^> .*local-first MCP memory/i);
  for (const name of ALL_TOOL_NAMES) assert.match(LLMS, new RegExp(`\`${name}\``), name);
  for (const name of CORE_TOOL_NAMES) assert.match(LLMS, new RegExp(`- \`${name}\`:`), name);
  // Every variable llms.txt names is read somewhere in src/.
  const src = execSync("git grep -h process.env.FOSSEL_ -- src", { cwd: ROOT, encoding: "utf8" });
  for (const [env] of LLMS.matchAll(/FOSSEL_[A-Z_]+/g)) {
    assert.ok(src.includes(`process.env.${env}`), `${env} is in llms.txt but never read in src/`);
  }
  // Every CLI subcommand the usage line lists is described.
  const usage = /Usage: fossel \[(.*)\]/.exec(read("src", "cli.ts"))![1];
  for (const [, cmd] of usage.matchAll(/(?:^|\| )([a-z]+)/g)) assert.match(LLMS, new RegExp(`\`fossel ${cmd}\\b`), cmd);
  // Links point at real docs pages.
  const slugs = [...read("site", "nav.mjs").matchAll(/slug: "([a-z-]+)"/g)].map((m) => m[1]);
  for (const [, slug] of LLMS.matchAll(/https:\/\/fossel\.app\/docs\/([a-z-]+)\//g)) assert.ok(slugs.includes(slug), slug);
});

test("build:site publishes llms.txt at the site root byte for byte", () => {
  const dir = mkdtempSync(join(tmpdir(), "fossel-llms-"));
  try {
    buildSite({ outDir: dir });
    assert.equal(readFileSync(join(dir, "llms.txt"), "utf8"), LLMS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("governance files exist and the copyright holder is consistent", () => {
  for (const f of ["ARCHITECTURE.md", "CONTRIBUTING.md", "SECURITY.md", "LICENSE", ".github/pull_request_template.md", ".github/ISSUE_TEMPLATE/config.yml"]) {
    assert.ok(existsSync(join(ROOT, f)), f);
  }
  assert.match(read("LICENSE"), /^Copyright \(c\) 2026 Vignesh Gopikrishnan$/m);
  assert.match(LANDING, /MIT · © 2026 Vignesh Gopikrishnan/);
  assert.match(read("scripts", "build-site.mjs"), /MIT · © 2026 Vignesh Gopikrishnan/);
  assert.equal(existsSync(join(ROOT, "docs", "ARCHITECTURE.md")), false, "ARCHITECTURE.md lives at the root only");
  // Relative markdown links in the governance docs resolve.
  for (const f of ["README.md", "CONTRIBUTING.md", "SECURITY.md", "ARCHITECTURE.md", "docs/cli.md", "docs/mcp-tools.md", "docs/clients.md", "docs/upgrading-to-4.0.md", "docs/troubleshooting.md", "bench/README.md"]) {
    const base = dirname(join(ROOT, f));
    for (const [, target] of read(f).matchAll(/\]\((?!https?:|#|mailto:)([^)#\s]+)/g)) {
      assert.ok(existsSync(join(base, target)), `${f} links to missing ${target}`);
    }
  }
});

test("llms.txt documents MCP auto-wiring with the paths init actually writes", async () => {
  const { MCP_CLIENTS, mcpConfigPath } = await import("../src/lib/mcp-config.js");
  const home = "/HOME";
  const cwd = "/PROJ";
  for (const client of MCP_CLIENTS) {
    for (const global of [true, false]) {
      const path = mcpConfigPath(client, { cwd, home, global, env: {} }).replace(/\\/g, "/");
      const shown = global ? path.replace(home, "~") : path.replace(`${cwd}/`, "");
      assert.ok(LLMS.includes(`\`${shown}\``), `llms.txt is missing ${client} ${global ? "global" : "project"} path ${shown}`);
    }
  }
  assert.match(LLMS, /`npx -y fossel init --global`/);
  assert.match(LLMS, /--no-mcp/);
});

test("llms.txt shows the provenance tag and receipt formats get_context emits", async () => {
  const { formatContext } = await import("../src/lib/context.js");
  const now = 10_000;
  const row = (id: number, agent: string, ago: number) => ({
    row_id: id, id: `m${id}`, repo: "a/b", type: "convention" as const, note: "n", tags: "[]",
    created_at: now - ago, updated_at: now - ago, pinned: 0, source: "recent" as const, agent,
  });
  const rows = [row(1, "claude-code", 480), row(2, "claude-code", 600), row(3, "claude-code", 900), row(4, "codex", 700), row(5, "codex", 800)];
  const text = formatContext(rows, { repo: "a/b", now, sourceAgents: new Map(rows.map((r) => [r.row_id, r.agent])) });
  const tag = /\[claude-code · 8m ago\]/.exec(text)?.[0];
  const receipt = /^Loaded 5 memories \(3 claude-code, 2 codex\) · newest 8m ago$/m.exec(text)?.[0];
  assert.ok(tag && receipt, text);
  assert.ok(LLMS.includes(`\`${tag}\``), "llms.txt tag example drifted from formatContext");
  assert.ok(LLMS.includes(`\`${receipt}\``), "llms.txt receipt example drifted from formatContext");
  assert.match(LLMS, /`FOSSEL_AGENT`/);
});
