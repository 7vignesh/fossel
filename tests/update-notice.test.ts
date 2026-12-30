import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runHook } from "../src/lib/hook.js";
import { CHANGELOG_URL, RELEASE_NOTES } from "../src/lib/release-notes.js";
import { detectInstallKind, planUpdate, runUpdate } from "../src/lib/self-update.js";
import { compareVersions, formatUpdateNotice, takeUpdateNotice } from "../src/lib/update-notice.js";
import { getVersion } from "../src/lib/version.js";
import { createTestDb, insertMemory, repoKey } from "./helpers.js";

let dir: string;
let statePath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-notice-"));
  statePath = join(dir, "version.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const take = (version: string, env: NodeJS.ProcessEnv = {}) => takeUpdateNotice({ statePath, version, env, now: 100 });
const seen = () => JSON.parse(readFileSync(statePath, "utf8")).last_seen_version;

test("compareVersions orders semver numerically and ignores prerelease tags", () => {
  assert.ok(compareVersions("2.10.0", "2.9.9") > 0);
  assert.ok(compareVersions("2.3.0", "2.3.1") < 0);
  assert.equal(compareVersions("2.4.0-beta.1", "2.4.0"), 0);
  assert.equal(compareVersions("unknown", "2.3.0"), 0);
});

test("first run records the version silently", () => {
  assert.equal(take("2.3.0"), null);
  assert.equal(seen(), "2.3.0");
});

test("an upgrade is announced exactly once, and the version is claimed before returning", () => {
  writeFileSync(statePath, JSON.stringify({ last_seen_version: "2.2.0", updated_at: 1 }));
  const notice = take("2.3.0");
  assert.ok(notice);
  assert.equal(seen(), "2.3.0", "persisted as soon as it is shown");
  // A second pane, a second session, a second client: all silent.
  for (let i = 0; i < 5; i += 1) assert.equal(take("2.3.0"), null);
});

test("concurrent processes announce one upgrade at most once in practice", async () => {
  writeFileSync(statePath, JSON.stringify({ last_seen_version: "2.2.0", updated_at: 1 }));
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const script = join(dir, "pane.ts");
  writeFileSync(
    script,
    `import { takeUpdateNotice } from ${JSON.stringify(join(process.cwd(), "src", "lib", "update-notice.ts").replace(/\\\\/g, "/"))};\n` +
      `process.stdout.write(takeUpdateNotice({ statePath: ${JSON.stringify(statePath)}, version: "2.3.0", env: {} }) ? "shown" : "quiet");\n`,
  );
  // Sequential panes opened a moment apart: exactly one announcement.
  const outs = [0, 1, 2].map(() => spawnSync(process.execPath, [tsx, script], { encoding: "utf8" }).stdout);
  assert.deepEqual(outs, ["shown", "quiet", "quiet"]);
});

test("a downgrade is recorded silently, and the later re-upgrade is announced again", () => {
  writeFileSync(statePath, JSON.stringify({ last_seen_version: "2.3.0", updated_at: 1 }));
  assert.equal(take("2.2.0"), null);
  assert.equal(seen(), "2.2.0");
  assert.ok(take("2.3.0"));
});

test("FOSSEL_NO_UPDATE_NOTICE=1 disables it; a corrupt or unwritable state never throws", () => {
  writeFileSync(statePath, JSON.stringify({ last_seen_version: "2.2.0" }));
  assert.equal(take("2.3.0", { FOSSEL_NO_UPDATE_NOTICE: "1" }), null);
  assert.equal(seen(), "2.2.0", "disabled means untouched");

  writeFileSync(statePath, "{ not json");
  assert.equal(take("2.3.0"), null, "corrupt state is treated as a first run");

  // State path under a regular file cannot be written: no notice, no repeat spam.
  writeFileSync(join(dir, "blocker"), "");
  assert.equal(takeUpdateNotice({ statePath: join(dir, "blocker", "v.json"), version: "2.3.0", env: {} }), null);
  assert.equal(takeUpdateNotice({ statePath, version: "unknown", env: {} }), null);
});

test("the notice carries the highlight and the init --global hint for template changes", () => {
  const notice = formatUpdateNotice("2.2.0", "2.3.0");
  assert.match(notice, /^Fossel was updated to 2\.3\.0 \(from 2\.2\.0\)\./);
  assert.ok(notice.includes(RELEASE_NOTES["2.3.0"].highlight));
  assert.match(notice, /Run `npx -y fossel init --global` to refresh agent rules, hooks and MCP configs\./);
  assert.ok(notice.endsWith(`Notes: ${CHANGELOG_URL}`));
});

test("skipped releases are summarized, and a release without template changes gets no init hint", () => {
  const notes = RELEASE_NOTES as Record<string, { highlight: string; refreshConfigs: boolean }>;
  notes["9.1.0"] = { highlight: "faster search", refreshConfigs: false };
  notes["9.2.0"] = { highlight: "new hooks", refreshConfigs: true };
  try {
    assert.doesNotMatch(formatUpdateNotice("9.0.0", "9.1.0"), /init --global/);
    const both = formatUpdateNotice("9.0.0", "9.2.0");
    assert.match(both, /New: faster search; new hooks\./);
    assert.match(both, /init --global/);
    assert.doesNotMatch(formatUpdateNotice("9.2.0", "9.3.0"), /New:/, "unknown release gets a plain line");
  } finally {
    delete notes["9.1.0"];
    delete notes["9.2.0"];
  }
});

test("the running version has a release-notes entry, so this release announces itself", () => {
  assert.ok(RELEASE_NOTES[getVersion()], `add src/lib/release-notes.ts entry for ${getVersion()}`);
});

test("SessionStart hook appends the notice once, then stays quiet", () => {
  const t = createTestDb();
  try {
    writeFileSync(statePath, JSON.stringify({ last_seen_version: "2.2.0", updated_at: 1 }));
    mkdirSync(join(dir, "app"));
    insertMemory(t.db, repoKey(join(dir, "app")), "Use pnpm in this repo");
    const call = (session: string, client = "claude") =>
      runHook({
        eventArg: `${client}:${client === "cursor" ? "sessionStart" : "SessionStart"}`,
        payload: { cwd: join(dir, "app"), session_id: session, conversation_id: session },
        db: t.db,
        stateDir: join(dir, "hooks"),
        env: {},
        updateNotice: { statePath, version: "2.3.0" },
      }) ?? "";
    const first = call("s1");
    assert.match(first, /Use pnpm in this repo/);
    assert.match(first, /Fossel was updated to 2\.3\.0/);
    assert.doesNotMatch(call("s2"), /Fossel was updated/);
    assert.doesNotMatch(call("s3", "cursor"), /Fossel was updated/);
  } finally {
    t.cleanup();
  }
});

test("SessionStart with no memories still delivers the notice (Cursor keeps its JSON shape)", () => {
  const t = createTestDb();
  try {
    writeFileSync(statePath, JSON.stringify({ last_seen_version: "2.2.0", updated_at: 1 }));
    mkdirSync(join(dir, "empty"));
    const out = runHook({
      eventArg: "cursor:sessionStart",
      payload: { cwd: join(dir, "empty"), conversation_id: "c1" },
      db: t.db,
      stateDir: join(dir, "hooks"),
      env: {},
      updateNotice: { statePath, version: "2.3.0" },
    });
    assert.ok(out);
    assert.match(JSON.parse(out).additional_context, /Fossel was updated to 2\.3\.0/);
  } finally {
    t.cleanup();
  }
});

test("detectInstallKind recognizes npx cache, global and other installs on both path styles", () => {
  const g = "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules";
  assert.equal(detectInstallKind("C:\\Users\\dev\\AppData\\Local\\npm-cache\\_npx\\0a79f971\\node_modules\\fossel\\dist\\", g), "npx");
  assert.equal(detectInstallKind("/home/dev/.npm/_npx/0a79f971/node_modules/fossel/dist/", "/usr/lib/node_modules"), "npx");
  assert.equal(detectInstallKind(`${g}\\fossel\\dist\\`, g), "global");
  assert.equal(detectInstallKind("/usr/lib/node_modules/fossel/dist/", "/usr/lib/node_modules/"), "global");
  assert.equal(detectInstallKind("/srv/app/node_modules/fossel/dist/", "/usr/lib/node_modules"), "other");
  assert.equal(detectInstallKind("/usr/lib/node_modules/fossel-dev/dist/", "/usr/lib/node_modules"), "other");
  assert.equal(detectInstallKind("D:\\src\\fossel\\dist\\", null), "other");
});

test("runUpdate runs the planned command and reports failure without throwing", () => {
  const lines: string[] = [];
  const ran: string[][] = [];
  const g = "/usr/lib/node_modules";
  const ok = runUpdate({ filePath: `${g}/fossel/dist/`, globalRoot: g, exec: (argv) => (ran.push(argv), 0), log: (l) => lines.push(l) });
  assert.equal(ok, 0);
  assert.deepEqual(ran, [["npm", "install", "-g", "fossel@latest"]]);
  assert.match(lines.at(-1)!, /Restart your agent/);

  const npx = runUpdate({ filePath: "/h/.npm/_npx/ab/node_modules/fossel/dist/", globalRoot: g, exec: (argv) => (ran.push(argv), 0), log: () => {} });
  assert.equal(npx, 0);
  assert.deepEqual(ran.at(-1), ["npx", "-y", "fossel@latest", "--version"]);

  const failLines: string[] = [];
  assert.equal(runUpdate({ filePath: `${g}/fossel/dist/`, globalRoot: g, exec: () => 243, log: (l) => failLines.push(l) }), 243);
  assert.match(failLines.at(-1)!, /Update failed \(exit 243\)\. Run it yourself: npm install -g fossel@latest/);

  const adviceLines: string[] = [];
  let called = false;
  assert.equal(runUpdate({ filePath: "/srv/app/node_modules/fossel/dist/", globalRoot: g, exec: () => ((called = true), 0), log: (l) => adviceLines.push(l) }), 0);
  assert.equal(called, false, "an unknown install is never modified");
  assert.ok(adviceLines.some((l) => l.includes("npm install -g fossel@latest")));
  assert.deepEqual(planUpdate("other").command, null);
});

const escapeRegExp = (value: string) => value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const cli = (args: string[], env: NodeJS.ProcessEnv) =>
  spawnSync(process.execPath, [tsxCli, join(process.cwd(), "src", "cli.ts"), ...args], {
    cwd: dir,
    env: { ...process.env, FOSSEL_NO_UPDATE_NOTICE: "", ...env },
    encoding: "utf8",
  });

test("terminal commands print the notice once on stderr; stdout and exit code are unchanged", { timeout: 60_000 }, () => {
  const db = join(dir, "memory.db");
  const state = join(dir, "version.json");
  writeFileSync(state, JSON.stringify({ last_seen_version: "0.0.1", updated_at: 1 }));
  const first = cli(["stats"], { FOSSEL_DB_PATH: db });
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stdout, /Fossel was updated/);
  assert.match(first.stderr, new RegExp(`Fossel was updated to ${escapeRegExp(getVersion())} \\(from 0\\.0\\.1\\)`));
  const second = cli(["stats"], { FOSSEL_DB_PATH: db });
  assert.equal(second.stderr, "");
  assert.ok(existsSync(state));

  writeFileSync(state, JSON.stringify({ last_seen_version: "0.0.1", updated_at: 1 }));
  const hook = cli(["hook", "claude:Stop"], { FOSSEL_DB_PATH: db, FOSSEL_HOOK_STATE_DIR: join(dir, "hs") });
  assert.equal(hook.stderr + hook.stdout, "", "hook commands never print the terminal notice");
  assert.equal(JSON.parse(readFileSync(state, "utf8")).last_seen_version, "0.0.1", "and do not consume it");
});
