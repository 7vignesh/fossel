import assert from "node:assert/strict";
import childProcess, { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs, { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  changedFiles,
  fileBlobSha,
  fileBlobShas,
  headSha,
  gitChangeSince,
  gitSnapshot,
  MAX_GIT_SNAPSHOT_BYTES,
  isGitRepo,
} from "../src/lib/git.js";

// These tests build real temporary git repositories rather than mocking git,
// because the whole point of the module is that it interoperates with the git
// binary correctly across its quirks. If git is not on PATH the suite skips
// itself rather than failing — the module is designed to degrade in exactly that
// situation, and the fail-safe behaviour is asserted separately below.

const GIT_AVAILABLE = (() => {
  try {
    return spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
  } catch {
    return false;
  }
})();

let dir: string;

function run(args: string[], cwd = dir): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
}

function initRepo(): void {
  run(["init", "-q"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  run(["config", "commit.gpgsign", "false"]);
}

function commitFile(path: string, content: string, message: string): void {
  const full = join(dir, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  run(["add", path]);
  run(["commit", "-q", "-m", message]);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fossel-git-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("isGitRepo is false for a plain directory", () => {
  assert.equal(isGitRepo(dir), false);
});

test("headSha, fileBlobSha, changedFiles fail safe outside a repo", () => {
  // The load-bearing property: none of these throw or blow up when there is no
  // git repo, they just report nothing.
  assert.equal(headSha(dir), null);
  assert.equal(fileBlobSha(dir, "src/index.ts"), null);
  assert.deepEqual(changedFiles(dir), new Set());
});

test("fileBlobShas batches distinct paths and distinguishes missing files from errors", { skip: !GIT_AVAILABLE }, () => {
  assert.equal(fileBlobShas(dir, ["a.ts"]), null);
  initRepo();
  commitFile("src/a b.ts", "hello", "initial");
  const path = ".\\src\\a b.ts";
  const sha = fileBlobSha(dir, path);
  assert.ok(sha);
  assert.deepEqual(fileBlobShas(dir, [path, "missing.ts", path]), new Map([[path, sha]]));
  assert.equal(fileBlobShas(dir, ["a\nb.ts"]), null);
});

test("fileBlobSha of a nonexistent path in a real repo is null", { skip: !GIT_AVAILABLE }, () => {
  initRepo();
  commitFile("README.md", "hello", "initial");
  assert.equal(fileBlobSha(dir, "does/not/exist.ts"), null);
});

test("isGitRepo and headSha see a real repo", { skip: !GIT_AVAILABLE }, () => {
  initRepo();
  commitFile("README.md", "hello", "initial");

  assert.equal(isGitRepo(dir), true);
  const sha = headSha(dir);
  assert.ok(sha && /^[0-9a-f]{40,64}$/.test(sha), `expected a commit sha, got ${sha}`);
});

test("fileBlobSha changes only when the committed file content changes", { skip: !GIT_AVAILABLE }, () => {
  initRepo();
  commitFile("src/auth.ts", "export const jwt = 1;", "add auth");
  const before = fileBlobSha(dir, "src/auth.ts");
  assert.ok(before);

  // A commit that does not touch the file leaves its blob sha unchanged, even
  // though HEAD moves. This is why we track the blob, not the commit.
  commitFile("src/other.ts", "export const x = 2;", "unrelated change");
  assert.equal(fileBlobSha(dir, "src/auth.ts"), before, "blob sha must be content-addressed, not commit-addressed");

  // Changing the file's content changes its blob sha.
  commitFile("src/auth.ts", "export const jwt = 2;", "change auth");
  const after = fileBlobSha(dir, "src/auth.ts");
  assert.ok(after);
  assert.notEqual(after, before, "editing the file must change its blob sha");
});

test("fileBlobSha accepts a leading ./ and backslashes", { skip: !GIT_AVAILABLE }, () => {
  initRepo();
  commitFile("src/auth.ts", "x", "add");
  const canonical = fileBlobSha(dir, "src/auth.ts");
  assert.ok(canonical);
  assert.equal(fileBlobSha(dir, "./src/auth.ts"), canonical);
  assert.equal(fileBlobSha(dir, "src\\auth.ts"), canonical);
});

test("changedFiles is empty on a clean tree", { skip: !GIT_AVAILABLE }, () => {
  initRepo();
  commitFile("README.md", "hello", "initial");
  assert.deepEqual(changedFiles(dir), new Set());
});

test("changedFiles reports modified, staged and untracked paths", { skip: !GIT_AVAILABLE }, () => {
  initRepo();
  commitFile("src/auth.ts", "export const jwt = 1;", "add auth");

  // Modify a tracked file without committing.
  writeFileSync(join(dir, "src/auth.ts"), "export const jwt = 999;", "utf8");
  // Add a brand new untracked file.
  writeFileSync(join(dir, "notes.txt"), "todo", "utf8");

  const changed = changedFiles(dir);
  assert.ok(changed.has("src/auth.ts"), "modified tracked file must show");
  assert.ok(changed.has("notes.txt"), "untracked file must show");
});

test("changedFiles reduces a rename to the new path", { skip: !GIT_AVAILABLE }, () => {
  initRepo();
  commitFile("old-name.ts", "export const x = 1;", "add");
  run(["mv", "old-name.ts", "new-name.ts"]);

  const changed = changedFiles(dir);
  assert.ok(changed.has("new-name.ts"), `rename should surface the new path, got ${[...changed].join(",")}`);
});

test("gitSnapshot rejects malformed and incomplete porcelain without mistaking it for a clean tree", { skip: !GIT_AVAILABLE }, (t) => {
  initRepo();
  commitFile("file.txt", "original", "initial");
  assert.ok(gitSnapshot(dir), "valid control");
  const original = childProcess.spawnSync;
  const oid = "a".repeat(40);
  const header = `# branch.oid ${oid}\0# branch.head main\0`;
  const bad = [
    `# branch.oid ${oid}\0`,
    header.slice(0, -1),
    `${header}? \0`,
    `${header}1 XX N... 100644 100644 100644 ${oid} ${oid} file.txt\0`,
    `${header}1 .M N... BAD 100644 100644 ${oid} ${oid} file.txt\0`,
    `${header}1 .M N... 100644 100644 100644 short ${oid} file.txt\0`,
    `${header}? ../outside.txt\0`,
    `${header}? invalid\uFFFDname\0`,
  ];
  let output = "";
  t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof spawnSync>) =>
    (args[1] as string[]).includes("status")
      ? { status: 0, stdout: output, stderr: "", error: undefined } as SpawnSyncReturns<string>
      : Reflect.apply(original, childProcess, args));
  syncBuiltinESMExports();
  try {
    for (output of bad) assert.equal(gitSnapshot(dir), null, JSON.stringify(output));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("gitSnapshot treats timeouts and truncated subprocess output as unavailable", { skip: !GIT_AVAILABLE }, (t) => {
  initRepo();
  commitFile("file.txt", "original", "initial");
  const original = childProcess.spawnSync;
  const clean = original("git", ["status", "--porcelain=v2", "-z", "--branch"], { cwd: dir, encoding: "utf8" }).stdout;
  let failure = "ETIMEDOUT";
  const calls: Array<{ timeout: number; maxBuffer: number }> = [];
  t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof spawnSync>) => {
    if (!(args[1] as string[]).includes("status")) return Reflect.apply(original, childProcess, args);
    calls.push(args[2] as { timeout: number; maxBuffer: number });
    return { status: failure === "ETIMEDOUT" ? null : 0, stdout: clean, error: Object.assign(new Error(failure), { code: failure }) } as SpawnSyncReturns<string>;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(gitSnapshot(dir), null, "timeout");
    failure = "ENOBUFS";
    assert.equal(gitSnapshot(dir), null, "partial output cannot be accepted even with exit status zero");
    assert.equal(calls.length, 2, "the failure paths reached Git");
    for (const options of calls) {
      assert.ok(options.timeout > 0 && options.timeout <= 3000);
      assert.ok(options.maxBuffer > 0 && options.maxBuffer <= 1024 * 1024);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("gitSnapshot rejects a file that grows beyond its byte budget or disappears during observation", { skip: !GIT_AVAILABLE }, (t) => {
  initRepo();
  const path = join(dir, "racing.txt");
  writeFileSync(path, "small");
  const original = fs.lstatSync;
  let disappear = false;
  let inject = true;
  let mutations = 0;
  t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
    const before = Reflect.apply(original, fs, args);
    // Git may canonicalize a temp-root alias or its casing; this fixture contains only this file.
    if (inject && basename(String(args[0])) === "racing.txt") {
      inject = false;
      mutations++;
      if (disappear) rmSync(path);
      else writeFileSync(path, Buffer.alloc(MAX_GIT_SNAPSHOT_BYTES + 1));
    }
    return before;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(gitSnapshot(dir), null, "growth after stat must not result in an unbounded read");
    assert.equal(mutations, 1, "the oversized-file race was injected");
    writeFileSync(path, "small");
    disappear = true;
    inject = true;
    assert.equal(gitSnapshot(dir), null, "file vanished");
    assert.equal(mutations, 2, "the disappearing-file race was injected");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("gitSnapshot rejects status changes during observation and never takes index.lock", { skip: !GIT_AVAILABLE }, (t) => {
  initRepo();
  commitFile("file.txt", "original", "initial");
  writeFileSync(join(dir, "file.txt"), "changed");
  const original = childProcess.spawnSync;
  const calls: string[][] = [];
  t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof spawnSync>) => {
    const command = args[1] as string[];
    const result = Reflect.apply(original, childProcess, args);
    if (command.includes("status")) {
      calls.push(command);
      if (calls.length === 1) writeFileSync(join(dir, "another.txt"), "created during observation");
    }
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(gitSnapshot(dir), null, "status changed between the two reads");
    assert.equal(calls.length, 2);
    assert.ok(calls.every((command) => command.includes("--no-optional-locks")));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("gitSnapshot stops between operations when its observation budget expires", { skip: !GIT_AVAILABLE }, (t) => {
  initRepo();
  const original = childProcess.spawnSync;
  const calls: string[][] = [];
  t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof spawnSync>) => {
    calls.push(args[1] as string[]);
    return Reflect.apply(original, childProcess, args);
  });
  const now = performance.now();
  let tick = 0;
  t.mock.method(performance, "now", () => now + 4000 * tick++);
  syncBuiltinESMExports();
  try {
    assert.equal(gitSnapshot(dir), null);
    assert.equal(calls.length, 0, "expired budget cannot disable the timeout and launch an unbounded command");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

// Session-window fixtures: history before SessionStart is dated BEFORE, actions
// during the session DURING. Git stamps reflog entries with the committer date.
const SINCE = 1_700_000_000;
const BEFORE = "@1600000000 +0000";
const DURING = "@1700000030 +0000";

interface SessionRepo {
  git: (date: string, ...args: string[]) => string;
  write: (path: string, content: string) => void;
  change: () => string;
  cwd: string;
}

/** main and other differ in file.txt before the session; the baseline is taken on main. */
function sessionRepo(name: string, beforeBaseline?: (repo: Omit<SessionRepo, "change">) => void): SessionRepo {
  const cwd = join(dir, name);
  mkdirSync(cwd);
  const git = (date: string, ...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout;
  };
  const write = (path: string, content: string) => writeFileSync(join(cwd, path), content);
  git(BEFORE, "init", "-q", "-b", "main");
  write("file.txt", "start\n");
  git(BEFORE, "add", "file.txt");
  git(BEFORE, "commit", "-qm", "initial");
  git(BEFORE, "checkout", "-qb", "other");
  write("file.txt", "existing work on other\n");
  git(BEFORE, "commit", "-qam", "existing work on other");
  git(BEFORE, "checkout", "-q", "main");
  beforeBaseline?.({ git, write, cwd });
  const baseline = gitSnapshot(cwd);
  assert.ok(baseline, `${name}: baseline`);
  return { git, write, cwd, change: () => gitChangeSince(cwd, baseline, SINCE) };
}

type Scenario = [label: string, during: (repo: SessionRepo) => void, expected: string, before?: (repo: Omit<SessionRepo, "change">) => void];

function runScenarios(scenarios: Scenario[]) {
  for (const [i, [label, during, expected, before]] of scenarios.entries()) {
    const repo = sessionRepo(`scenario-${i}`, before);
    during(repo);
    assert.equal(repo.change(), expected, label);
  }
}

const switchToOther = (r: SessionRepo) => r.git(DURING, "checkout", "-q", "other");
const emptyCommit = (r: SessionRepo) => r.git(DURING, "commit", "-q", "--allow-empty", "-m", "no file changes");

test("gitChangeSince does not report content that a checkout brought in", { skip: !GIT_AVAILABLE }, () => {
  runScenarios([
    ["branch switch alone", switchToOther, "unknown"],
    ["branch switch, then an empty commit", (r) => { switchToOther(r); emptyCommit(r); }, "unknown"],
    ["branch switch, then a message-only amend", (r) => { switchToOther(r); r.git(DURING, "commit", "-q", "--amend", "-m", "reworded"); }, "unknown"],
    ["branch switch, then restoring the session-start content uncommitted", (r) => { switchToOther(r); r.write("file.txt", "start\n"); }, "unknown"],
    ["branch switch, then committing the session-start content", (r) => { switchToOther(r); r.write("file.txt", "start\n"); r.git(DURING, "commit", "-qam", "restore"); }, "unchanged"],
  ]);
});

test("gitChangeSince compares the working tree when HEAD moved without changing its tree", { skip: !GIT_AVAILABLE }, () => {
  const dirty = (r: Omit<SessionRepo, "change">) => r.write("file.txt", "edited before the session\n");
  runScenarios([
    ["empty commit alone", emptyCommit, "unchanged"],
    ["message-only amend alone", (r) => r.git(DURING, "commit", "-q", "--amend", "-m", "reworded"), "unchanged"],
    ["empty commit, then a tracked edit", (r) => { emptyCommit(r); r.write("file.txt", "edited\n"); }, "changed"],
    ["empty commit, then a newly staged file", (r) => { emptyCommit(r); r.write("staged.txt", "new\n"); r.git(DURING, "add", "staged.txt"); }, "changed"],
    ["empty commit, then an untracked file", (r) => { emptyCommit(r); r.write("untracked.txt", "new\n"); }, "changed"],
    ["pre-existing edit, then an empty commit", emptyCommit, "unchanged", dirty],
    ["pre-existing edit, an empty commit, then a further edit", (r) => { emptyCommit(r); r.write("file.txt", "edited again\n"); }, "changed", dirty],
  ]);
});

test("gitChangeSince reports commits that changed files during the session", { skip: !GIT_AVAILABLE }, () => {
  const commitEdit = (r: SessionRepo, content: string) => { r.write("file.txt", content); r.git(DURING, "commit", "-qam", content); };
  runScenarios([
    ["a file-changing commit", (r) => commitEdit(r, "committed\n"), "changed"],
    ["a file-changing commit, then an empty commit", (r) => { commitEdit(r, "committed\n"); emptyCommit(r); }, "changed"],
    ["two file-changing commits", (r) => { commitEdit(r, "first\n"); commitEdit(r, "second\n"); }, "changed"],
    ["a file-changing amend", (r) => { r.write("file.txt", "amended\n"); r.git(DURING, "commit", "-q", "--amend", "-am", "amended"); }, "changed"],
    ["branch switch, then a file-changing commit", (r) => { switchToOther(r); commitEdit(r, "work on other\n"); }, "changed"],
    ["new branch, then a file-changing commit", (r) => { r.git(DURING, "checkout", "-qb", "feature"); commitEdit(r, "feature work\n"); }, "changed"],
  ]);
});

test("gitChangeSince is unknown when the HEAD reflog cannot account for the session", { skip: !GIT_AVAILABLE }, (t) => {
  const commitEdit = (r: SessionRepo) => { r.write("file.txt", "committed\n"); r.git(DURING, "commit", "-qam", "work"); };

  const missing = sessionRepo("missing-reflog");
  commitEdit(missing);
  rmSync(join(missing.cwd, ".git", "logs", "HEAD"));
  assert.equal(missing.change(), "unknown", "missing HEAD reflog");

  const truncateToNewest = (repo: SessionRepo) => {
    const log = join(repo.cwd, ".git", "logs", "HEAD");
    writeFileSync(log, `${fs.readFileSync(log, "utf8").trimEnd().split("\n").at(-1)}\n`);
  };
  const expired = sessionRepo("expired-boundary");
  commitEdit(expired);
  truncateToNewest(expired);
  assert.equal(expired.change(), "changed", "gc expired the pre-session entries, but the commit's parent is the baseline");

  const unreachable = sessionRepo("unreachable-boundary");
  commitEdit(unreachable);
  unreachable.write("file.txt", "amended\n");
  unreachable.git(DURING, "commit", "-q", "--amend", "-am", "amended");
  truncateToNewest(unreachable);
  assert.equal(unreachable.change(), "unknown", "an amend alone cannot show where the session started");

  const bounded = sessionRepo("long-session");
  commitEdit(bounded);
  const head = bounded.git(DURING, "rev-parse", "HEAD").trim();
  const tree = bounded.git(DURING, "rev-parse", "HEAD^{tree}").trim();
  const parent = bounded.git(DURING, "rev-parse", "HEAD^").trim();
  const original = childProcess.spawnSync;
  let reflogArgs: string[] = [];
  let reflogOutput = "";
  t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof spawnSync>) => {
    const command = args[1] as string[];
    if (!command.includes("show") || !command.includes("reflog")) return Reflect.apply(original, childProcess, args);
    reflogArgs = command;
    return { status: 0, stdout: reflogOutput, stderr: "", error: undefined } as SpawnSyncReturns<string>;
  });
  syncBuiltinESMExports();
  try {
    reflogOutput = `${head}\0${tree}\0${parent}\0HEAD@{${SINCE + 1}}\0commit: work\n`.repeat(500);
    assert.equal(bounded.change(), "unknown", "more session entries than the read limit");
    const limit = reflogArgs.find((arg) => /^-n\d+$/.test(arg));
    assert.ok(limit && Number(limit.slice(2)) <= 100, `reflog read is bounded: ${reflogArgs.join(" ")}`);
    for (reflogOutput of [
      `${head}\0${tree}\0${parent}\0not-a-selector\0commit: work\n`,
      `${head}\0short\0${parent}\0HEAD@{${SINCE + 1}}\0commit: work\n`,
      `${head}\0${tree}\0not-a-parent\0HEAD@{${SINCE + 1}}\0commit: work\n`,
      "",
    ]) {
      assert.equal(bounded.change(), "unknown", JSON.stringify(reflogOutput));
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
