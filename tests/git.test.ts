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
  headSha,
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
