import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  inspectUserMcpConfigs,
  MCP_CLIENTS,
  renderCodexTable,
} from "../src/lib/mcp-config.js";
import { ALL_TOOL_NAMES, CORE_TOOL_NAMES } from "../src/lib/tool-surface.js";

const ROOT = join(import.meta.dirname, "..");
const read = (...parts: string[]): string =>
  readFileSync(join(ROOT, ...parts), "utf8").replace(/\r\n/g, "\n");

const pkg = JSON.parse(read("package.json")) as { engines?: { node?: string } };
const landing = read("index.html");
const readme = read("README.md");
// The CLI reference (doctor scope, live Codex verification scripts) moved from the README to docs/cli.md in 4.0.
const cliRef = read("docs", "cli.md");
const docsHome = read("site", "pages", "index.html");
const docsCli = read("site", "pages", "cli.html");
const docsTools = read("site", "pages", "mcp-tools.html");
const llms = read("site", "static", "llms.txt");

const cliRefBlock = (start: string, end: string): string => {
  const from = cliRef.indexOf(start);
  const to = cliRef.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `docs/cli.md is missing ${start} ... ${end}`);
  return cliRef.slice(from + start.length, to).trim();
};

const CLIENT_NAMES = ["Claude Code", "Codex CLI", "Pi", "Cursor"] as const;

// --- Node version -----------------------------------------------------------

test("package.json declares the Node minimum the docs state", () => {
  assert.equal(pkg.engines?.node, ">=20");
});

test("no page states a Node minimum other than 20", () => {
  const files: Array<[string, string]> = [
    ["index.html", landing],
    ["README.md", readme],
    ["docs/index", docsHome],
    ["llms.txt", llms],
    ["CONTRIBUTING.md", read("CONTRIBUTING.md")],
  ];
  for (const [name, text] of files) {
    for (const m of text.matchAll(/Node(?:\.js)?\s+(\d+)(\+|\s+or\s+newer)/g)) {
      assert.equal(m[1], "20", `${name} says "${m[0]}"`);
    }
  }
  assert.match(landing, /Node\.js 20\+/);
  assert.match(docsHome, /Node\.js 20 or newer/);
  assert.match(readme, /Node\.js 20 or newer/);
});

// --- tool counts ------------------------------------------------------------

test("tool counts in the source are what the copy says (5 core, 20 total)", () => {
  assert.equal(CORE_TOOL_NAMES.length, 5);
  assert.equal(ALL_TOOL_NAMES.length, 20);
});

test("landing page renders one pill per tool and labels exactly the core ones", () => {
  const pills = [
    ...landing.matchAll(
      /data-tool="([a-z_]+)"[^>]*>.*?<span class="tool-status[^"]*">([a-z]+)<\/span>/g,
    ),
  ].map((m) => ({ name: m[1], status: m[2] }));
  assert.deepEqual(pills.map((p) => p.name).sort(), [...ALL_TOOL_NAMES].sort());
  assert.deepEqual(
    pills.filter((p) => p.status === "core").map((p) => p.name).sort(),
    [...CORE_TOOL_NAMES].sort(),
  );
  assert.ok(pills.every((p) => p.status === "core" || p.status === "all"));
});

test("every page explains 5 core by default and 20 with FOSSEL_TOOLS=all", () => {
  assert.match(landing, /<em>5<\/em><\/div>\s*<div class="stat-lbl">core MCP tools · 20 in all/);
  assert.doesNotMatch(landing, /<em>12<\/em>/);
  assert.match(landing, /five core tools by default/);
  assert.match(landing, /FOSSEL_TOOLS=all/);
  assert.match(readme, /five core tools[^\n]*FOSSEL_TOOLS=all[^\n]*all 20/);
  assert.match(docsTools, /five core tools by default[^\n]*all 20 with <code>FOSSEL_TOOLS=all/);
  assert.match(docsCli, /FOSSEL_TOOLS[^\n]*all 20 tools/);
  assert.match(llms, /five tools; set `FOSSEL_TOOLS=all` for all 20/);
  for (const name of CORE_TOOL_NAMES) {
    assert.ok(readme.includes(`\`${name}\``), `README is missing ${name}`);
  }
});

// --- embeddings copy --------------------------------------------------------

test("copy separates built-in FOSSEL_EMBEDDINGS from optional FOSSEL_EMBEDDER_CMD", () => {
  assert.doesNotMatch(landing, /Opt in with <code>FOSSEL_EMBEDDINGS=1<\/code>\.<\/p>/);
  assert.match(landing, /FOSSEL_EMBEDDINGS=1<\/code> fuses in built-in local vectors: no model, no network/);
  assert.match(landing, /point <code>FOSSEL_EMBEDDER_CMD<\/code> at your own embedding command/);
  assert.match(docsHome, /FOSSEL_EMBEDDINGS<\/code><\/td><td>[^\n]*built-in local vector search[^\n]*No model, no network/);
  assert.match(docsHome, /FOSSEL_EMBEDDER_CMD<\/code><\/td><td>[^\n]*Optional[^\n]*only used when <code>FOSSEL_EMBEDDINGS<\/code> is on/);
  assert.match(docsCli, /only used when <code>FOSSEL_EMBEDDINGS<\/code> is on/);
  assert.match(llms, /FOSSEL_EMBEDDINGS`: `1` adds the built-in local vector search/);
  assert.match(llms, /FOSSEL_EMBEDDER_CMD`: optional external embedder/);
  assert.match(readme, /`FOSSEL_EMBEDDINGS=1` adds the built-in\s+local vector search/);
});

// --- doctor client scope ----------------------------------------------------

test("doctor reports every user-level config init --global writes, plus Claude Desktop", () => {
  const home = mkdtempSync(join(tmpdir(), "fossel-doctor-home-"));
  try {
    const write = (rel: string[], text: string) => {
      const path = join(home, ...rel);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, text, "utf8");
    };
    write([".claude.json"], JSON.stringify({ mcpServers: { fossel: { command: "npx" } } }));
    write([".codex", "config.toml"], `${renderCodexTable()}\n`);
    write([".pi", "agent", "mcp.json"], JSON.stringify({ mcpServers: { other: {} } }));
    write([".cursor", "mcp.json"], "{ not json");
    write(["AppData", "Roaming", "Claude", "claude_desktop_config.json"], JSON.stringify({ mcpServers: { fossel: {} } }));

    const found = inspectUserMcpConfigs(home, {});
    assert.deepEqual(
      found.map((c) => [c.label, c.registered]),
      [
        ["Claude Code", true],
        ["Codex CLI", true],
        ["Pi", false],
        ["Cursor", false],
        ["Claude Desktop", true],
      ],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("doctor honours CODEX_HOME like init --global", () => {
  const home = mkdtempSync(join(tmpdir(), "fossel-doctor-home-"));
  const codex = join(home, "elsewhere");
  try {
    mkdirSync(codex, { recursive: true });
    writeFileSync(join(codex, "config.toml"), renderCodexTable(), "utf8");
    const found = inspectUserMcpConfigs(home, { CODEX_HOME: codex });
    assert.deepEqual(found.map((c) => [c.label, c.path, c.registered]), [
      ["Codex CLI", join(codex, "config.toml"), true],
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("`fossel doctor` prints each detected client and its registration state", () => {
  const home = mkdtempSync(join(tmpdir(), "fossel-doctor-cli-"));
  try {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "mcp.json"), "{}\n", "utf8");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi", "agent", "mcp.json"),
      JSON.stringify({ mcpServers: { fossel: { command: "fossel" } } }),
      "utf8",
    );
    const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
    const env = { ...process.env, HOME: home, USERPROFILE: home, FOSSEL_DB_PATH: join(home, "m.db") };
    delete env.CODEX_HOME;
    const r = spawnSync(process.execPath, [tsxCli, join(ROOT, "src", "cli.ts"), "doctor"], {
      cwd: home,
      env,
      encoding: "utf8",
    });
    assert.match(r.stdout, /Detected MCP config\(s\):/);
    assert.match(r.stdout, /Cursor: .*mcp\.json \(no fossel entry\)/);
    assert.match(r.stdout, /Pi: .*mcp\.json \(fossel registered\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI reference live-check instructions print a source command and clear optional overrides", () => {
  assert.match(cliRef, /printf 'source %q\\n' "\$VERIFY_ROOT\/environment\.sh"/);
  assert.match(cliRef, /unset FOSSEL_EMBEDDER_CMD FOSSEL_EMBEDDINGS FOSSEL_TOOLS/);
  assert.match(cliRef, /\$VERIFY_ROOT\/environment\.sh/);
});

test("CLI reference live-check separates POSIX PATH values from Windows-native paths", () => {
  assert.match(cliRef, /^### Manual live Codex verification\n/m);
  assert.doesNotMatch(cliRef, /Manual live Codex verification \(pending\)|manual-live-codex-verification-pending/);
  assert.match(cliRef, /VERIFY_BIN_POSIX="\$\(cygpath -u "\$VERIFY_BIN"\)"/);
  assert.match(cliRef, /VERIFY_ROOT="\$\(cygpath -m "\$VERIFY_ROOT_POSIX"\)"/);
  assert.match(cliRef, /mktemp -d "\$REAL_HOME\/fossel-verify\.XXXXXX"/);
  assert.match(cliRef, /VERIFY_ROOT_POSIX="\$\(mktemp -d "\$\{TMPDIR:-\/tmp\}\/fossel-verify\.XXXXXX"\)"/);
  assert.match(cliRef, /NODE_EXE NODE_EXE_WIN VERIFY_ROOT VERIFY_ROOT_POSIX/);
  assert.match(cliRef, /printf 'source %q\\n' "\$VERIFY_ROOT\/environment\.sh"/);
  assert.match(cliRef, /printf 'source %q\\n' "\$VERIFY_ROOT\/remember_fixture\.sh"/);
  assert.match(cliRef, /VERIFY_ROOT\/\.fossel-verify-root/);
  assert.match(cliRef, /enter_verify_project/);
  assert.match(cliRef, /verify_project_repo/);
  assert.match(cliRef, /cleanup_fossel_verify/);
  assert.match(docsCli, /#manual-live-codex-verification"/);
  assert.doesNotMatch(docsCli, /manual-live-codex-verification-pending/);
});

test("CLI reference live-check invokes the resolved Node directly and stops on failed insertion", () => {
  const direct = cliRef.match(/"\$NODE_EXE" --input-type=module -/g) ?? [];
  assert.ok(direct.length >= 2, "launcher generation and the MCP helper must call NODE_EXE directly");
  assert.doesNotMatch(cliRef, /\bnode --input-type=module/);
  assert.match(cliRef, /fossel stdin preflight ok/);
  assert.match(cliRef, /Stored memory/);
  assert.match(cliRef, /failed insert followed by a substantive question consumes the session's single prompt recall/);
  assert.match(cliRef, /Never reset state flags/);
  assert.match(cliRef, /NODE_EXE_WIN/);
});

test("CLI reference launcher, preflight and handoff snippets run in a directory with spaces", (t) => {
  if (spawnSync("bash", ["--version"], { encoding: "utf8" }).status !== 0) {
    t.skip("bash unavailable");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "fossel docs verify "));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const cli = join(root, "cli.js");
    writeFileSync(cli, 'console.log("local-cli-ok");\n');
    const cygpathScript = join(root, "cygpath.sh");
    writeFileSync(cygpathScript, '#!/usr/bin/env bash\ncygpath -u "$1"\n');
    let nodePosix = process.execPath;
    if (process.platform === "win32") {
      const converted = spawnSync("bash", [cygpathScript, process.execPath], { encoding: "utf8" });
      assert.equal(converted.status, 0, converted.stderr);
      nodePosix = converted.stdout.trim();
    }
    assert.ok(nodePosix);
    const script = [
      "set -eu",
      'NODE_EXE="$1"; VERIFY_BIN="$2"; FOSSEL_CLI="$3"; NODE_EXE_WIN="$4"',
      "export NODE_EXE VERIFY_BIN FOSSEL_CLI NODE_EXE_WIN",
      'if [ "${OS:-}" = Windows_NT ]; then BIN_POSIX="$(cygpath -u "$VERIFY_BIN")"; else BIN_POSIX="$VERIFY_BIN"; fi',
      'PATH="$BIN_POSIX:$PATH"',
      `printf 'console.log("stdin preflight ok")\\n' | "$NODE_EXE" --input-type=module - | grep -qx 'stdin preflight ok'`,
      `"$NODE_EXE" --input-type=module - <<'JS'`,
      "import { writeFileSync, chmodSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "const shim = join(process.env.VERIFY_BIN, 'fossel');",
      `writeFileSync(shim, '#!/bin/sh\\nexec "' + process.env.NODE_EXE + '" "' + process.env.FOSSEL_CLI + '" "$@"\\n');`,
      "chmodSync(shim, 0o700);",
      "if (process.platform === 'win32') {",
      `  writeFileSync(join(process.env.VERIFY_BIN, 'fossel.cmd'), '@"' + process.env.NODE_EXE_WIN + '" "' + process.env.FOSSEL_CLI + '" %*\\r\\n');`,
      "}",
      "JS",
      "command -v fossel >/dev/null",
      'out="$("$BIN_POSIX/fossel")"',
      '[ "$out" = "local-cli-ok" ]',
      'if [ -f "$VERIFY_BIN/fossel.cmd" ]; then',
      '  ( cd "$VERIFY_BIN" && cmd //c "fossel.cmd" ) | tr -d "\\r" | grep -qx "local-cli-ok"',
      "fi",
      `printf 'export VERIFY_PROJECT=%q\\nexport NODE_EXE=%q\\n' "$VERIFY_BIN/project with space" "$NODE_EXE" > "$VERIFY_BIN/handoff.sh"`,
      "cat > \"$VERIFY_BIN/source-check.sh\" <<'SH'",
      'source "$1"',
      '[ "$VERIFY_PROJECT" = "$2" ] && [ "$NODE_EXE" = "$3" ]',
      "SH",
      'bash "$VERIFY_BIN/source-check.sh" "$VERIFY_BIN/handoff.sh" "$VERIFY_BIN/project with space" "$NODE_EXE"',
    ].join("\n");
    const scriptPath = join(root, "run.sh");
    writeFileSync(scriptPath, `${script}\n`);
    const result = spawnSync("bash", [scriptPath, nodePosix, bin, cli, process.execPath], { encoding: "utf8" });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI reference verification guards keep an unrelated checkout unchanged when the project is missing", (t) => {
  if (spawnSync("bash", ["--version"], { encoding: "utf8" }).status !== 0) {
    t.skip("bash unavailable");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "fossel guard test "));
  try {
    const original = join(root, "original checkout");
    mkdirSync(original);
    writeFileSync(join(original, "keep.txt"), "keep\n");
    const git = (args: string[]) => spawnSync("git", args, { cwd: original, encoding: "utf8" });
    assert.equal(git(["init", "-q"]).status, 0);
    assert.equal(git(["add", "keep.txt"]).status, 0);
    assert.equal(git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base"]).status, 0);
    writeFileSync(join(original, "unrelated.txt"), "staged\n");
    assert.equal(git(["add", "unrelated.txt"]).status, 0);
    const beforeStatus = git(["status", "--porcelain"]).stdout;
    const beforeHead = git(["rev-parse", "HEAD"]).stdout;
    assert.match(beforeStatus, /A  unrelated\.txt/);

    const guardsPath = join(root, "guards.sh");
    writeFileSync(guardsPath, `${cliRefBlock("# BEGIN verification guards", "# END verification guards")}\n`);

    const markedRoot = join(root, "fossel-verify.missing");
    mkdirSync(markedRoot);
    writeFileSync(join(markedRoot, ".fossel-verify-root"), "fossel-live-verification");
    const missingProject = join(markedRoot, "project");
    const failScript = join(root, "missing-project.sh");
    writeFileSync(failScript, [
      'source "$1"',
      'VERIFY_ROOT="$2"; VERIFY_PROJECT="$3"',
      "if enter_verify_project; then",
      "  printf 'should-not-run\\n' > fixture.txt",
      "  git init -q",
      "  exit 42",
      "fi",
      "exit 0",
    ].join("\n") + "\n");
    const missing = spawnSync("bash", [failScript, guardsPath, markedRoot, missingProject], { cwd: original, encoding: "utf8" });
    assert.equal(missing.status, 0, `${missing.stdout}\n${missing.stderr}`);
    assert.equal(existsSync(join(original, "fixture.txt")), false);
    assert.equal(readFileSync(join(original, "keep.txt"), "utf8"), "keep\n");
    assert.equal(git(["status", "--porcelain"]).stdout, beforeStatus);
    assert.equal(git(["rev-parse", "HEAD"]).stdout, beforeHead);
    assert.equal(existsSync(missingProject), false);

    const unmarked = join(root, "fossel-verify.unmarked");
    mkdirSync(unmarked);
    const unmarkedScript = join(root, "require-root.sh");
    writeFileSync(unmarkedScript, `source "$1"\nVERIFY_ROOT="$2"\nrequire_verify_root\n`);
    const refused = spawnSync("bash", [unmarkedScript, guardsPath, unmarked], { cwd: original, encoding: "utf8" });
    assert.notEqual(refused.status, 0);

    const positiveRoot = join(root, "fossel-verify.positive");
    const positiveProject = join(positiveRoot, "project");
    mkdirSync(positiveProject, { recursive: true });
    writeFileSync(join(positiveRoot, ".fossel-verify-root"), "fossel-live-verification");
    const positiveScript = join(root, "positive.sh");
    writeFileSync(positiveScript, [
      'source "$1"',
      'VERIFY_ROOT="$2"; VERIFY_PROJECT="$3"',
      "enter_verify_project || exit 1",
      '[ "$(pwd -P)" = "$(cd -- "$VERIFY_PROJECT" && pwd -P)" ] || exit 2',
      '[ -z "$(ls -A "$VERIFY_PROJECT")" ] || exit 3',
      "git init -q || exit 4",
      "verify_project_repo || exit 5",
      "printf 'fixture baseline\\n' > fixture.txt || exit 6",
      "git add fixture.txt || exit 7",
      "verify_project_repo || exit 8",
      "git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm baseline || exit 9",
      "verify_project_repo || exit 10",
      '[ -z "$(git status --porcelain)" ] || exit 11',
      "printf 'ok\\n'",
    ].join("\n") + "\n");
    const positive = spawnSync("bash", [positiveScript, guardsPath, positiveRoot, positiveProject], { cwd: original, encoding: "utf8" });
    assert.equal(positive.status, 0, `${positive.stdout}\n${positive.stderr}`);
    assert.match(positive.stdout, /^ok$/m);
    assert.equal(readFileSync(join(positiveProject, "fixture.txt"), "utf8").trim(), "fixture baseline");
    assert.equal(existsSync(join(original, "fixture.txt")), false);
    assert.equal(git(["status", "--porcelain"]).stdout, beforeStatus);
    assert.equal(git(["rev-parse", "HEAD"]).stdout, beforeHead);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI reference cleanup guard removes only a positively identified disposable root", (t) => {
  if (spawnSync("bash", ["--version"], { encoding: "utf8" }).status !== 0) {
    t.skip("bash unavailable");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "fossel cleanup test "));
  try {
    const source = join(root, "source checkout");
    const home = join(root, "real home");
    mkdirSync(source);
    mkdirSync(home);
    writeFileSync(join(source, "keep.txt"), "source\n");
    writeFileSync(join(home, "keep.txt"), "home\n");
    const guard = cliRefBlock("# BEGIN cleanup guard", "# END cleanup guard");
    const script = join(root, "cleanup.sh");
    writeFileSync(script, `${guard}\ncleanup_fossel_verify\n`);
    const run = (target: string, src = source, hm = home) => spawnSync("bash", [script], {
      encoding: "utf8",
      env: { ...process.env, VERIFY_ROOT_POSIX: target, FOSSEL_SOURCE: src, REAL_HOME_POSIX: hm },
    });
    const makeMarked = (name: string, marker = "fossel-live-verification", base = root) => {
      const dir = join(base, name);
      mkdirSync(dir, { recursive: true });
      if (marker) writeFileSync(join(dir, ".fossel-verify-root"), marker);
      writeFileSync(join(dir, "payload.txt"), "payload\n");
      return dir;
    };

    const good = makeMarked("fossel-verify.synthetic");
    const cleaned = run(good);
    assert.equal(cleaned.status, 0, `${cleaned.stdout}\n${cleaned.stderr}`);
    assert.equal(existsSync(good), false);
    assert.equal(readFileSync(join(source, "keep.txt"), "utf8"), "source\n");
    assert.equal(readFileSync(join(home, "keep.txt"), "utf8"), "home\n");

    assert.notEqual(run("").status, 0);
    assert.notEqual(run(join(root, "fossel-verify.missing")).status, 0);
    const unmarked = makeMarked("fossel-verify.unmarked", "");
    assert.notEqual(run(unmarked).status, 0);
    assert.equal(existsSync(unmarked), true);
    const wrongMarker = makeMarked("fossel-verify.wrong", "not-the-marker");
    assert.notEqual(run(wrongMarker).status, 0);
    assert.equal(existsSync(wrongMarker), true);
    const unexpectedName = makeMarked("ordinary-directory");
    assert.notEqual(run(unexpectedName).status, 0);
    assert.equal(existsSync(unexpectedName), true);
    const sourceSelf = makeMarked("fossel-verify.source");
    assert.notEqual(run(sourceSelf, sourceSelf, home).status, 0);
    assert.equal(existsSync(sourceSelf), true);
    const ancestor = makeMarked("fossel-verify.ancestor");
    const nestedCheckout = join(ancestor, "checkout");
    mkdirSync(nestedCheckout);
    assert.notEqual(run(ancestor, nestedCheckout, home).status, 0);
    assert.equal(existsSync(ancestor), true);
    const homeAncestor = makeMarked("fossel-verify.homeroot");
    const nestedHome = join(homeAncestor, "home");
    mkdirSync(nestedHome);
    assert.notEqual(run(homeAncestor, source, nestedHome).status, 0);
    assert.equal(existsSync(homeAncestor), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("every page names the same clients for init --global and doctor", () => {
  assert.deepEqual([...MCP_CLIENTS].sort(), ["claude", "codex", "cursor", "kiro", "pi"]);
  for (const [name, text] of [
    ["docs/cli", docsCli],
    ["docs/index", docsHome],
    ["README", readme],
    ["index.html", landing],
  ] as const) {
    for (const client of CLIENT_NAMES) {
      assert.ok(text.includes(client), `${name} does not name ${client}`);
    }
  }
  // doctor copy states its scope instead of the old Cursor/Claude Desktop-only claim.
  assert.doesNotMatch(docsCli, /Cursor and Claude Desktop config files only/);
  assert.doesNotMatch(docsHome, /Cursor and Claude Desktop config files only/);
  assert.match(docsCli, /Gemini CLI, OpenCode and Windsurf are not checked/);
  assert.match(cliRef, /project and user MCP configuration/);
  assert.match(cliRef, /Inline TOML hooks, system\/plugin sources and other clients/);
});
