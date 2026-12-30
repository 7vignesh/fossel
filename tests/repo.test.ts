import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeGitRemote,
  parseGitRemote,
  resolveRepoArg,
} from "../src/lib/repo.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDb } from "./helpers.js";

/** A real directory outside Git named `name`, removed with the database. */
function folder(ctx: { dir: string }, name: string): string {
  const parent = mkdtempSync(join(tmpdir(), "fossel-repo-"));
  const dir = join(parent, name);
  mkdirSync(dir);
  const cleanup = (ctx as { extra?: string[] }).extra ?? [];
  cleanup.push(parent);
  (ctx as { extra?: string[] }).extra = cleanup;
  return dir;
}

test("normalizeGitRemote keys a remote by host and path", () => {
  assert.equal(normalizeGitRemote("git@github.com:7vignesh/fossel.git"), "github.com/7vignesh/fossel");
  assert.equal(normalizeGitRemote("https://github.com/7vignesh/fossel.git"), "github.com/7vignesh/fossel");
  assert.equal(normalizeGitRemote("https://gitlab.com/group/sub/project"), "gitlab.com/group/sub/project");
  assert.equal(normalizeGitRemote("ssh://git@github.com/owner/repo.git"), "github.com/owner/repo");
  assert.equal(normalizeGitRemote(""), null);
  assert.equal(normalizeGitRemote("not a remote"), null);
});

test("resolveRepoArg without a remote resolves to a hashed local key", () => {
  const ctx = createTestDb();
  try {
    const resolved = resolveRepoArg(undefined, folder(ctx, "student-manager"), ctx.db);
    assert.match(resolved.canonical, /^student-manager~[0-9a-f]{12}$/);
    assert.equal(resolved.label, "student-manager");
    assert.equal(resolved.source, "directory");
  } finally {
    for (const dir of (ctx as { extra?: string[] }).extra ?? []) rmSync(dir, { recursive: true, force: true });
    ctx.cleanup();
  }
});

test("resolveRepoArg does not alias an explicit key by matching its last segment", () => {
  const ctx = createTestDb();
  try {
    const cwd = folder(ctx, "student-manager");
    const first = resolveRepoArg(undefined, cwd, ctx.db);
    const second = resolveRepoArg("7vignesh/student-manager", cwd, ctx.db);
    assert.equal(second.canonical, "7vignesh/student-manager");
    assert.notEqual(second.canonical, first.canonical);
    assert.equal(second.source, "input");
  } finally {
    for (const dir of (ctx as { extra?: string[] }).extra ?? []) rmSync(dir, { recursive: true, force: true });
    ctx.cleanup();
  }
});

test("resolveRepoArg keeps unrelated input as its own canonical", () => {
  const ctx = createTestDb();
  try {
    const cwd = folder(ctx, "fossel");
    resolveRepoArg(undefined, cwd, ctx.db);
    const resolved = resolveRepoArg("totally/different", cwd, ctx.db);
    assert.equal(resolved.canonical, "totally/different");
    assert.equal(resolved.source, "input");
  } finally {
    for (const dir of (ctx as { extra?: string[] }).extra ?? []) rmSync(dir, { recursive: true, force: true });
    ctx.cleanup();
  }
});

test("normalizeGitRemote keeps a single-segment path under its host, and parseGitRemote reports the parts", () => {
  assert.equal(normalizeGitRemote("https://git.example.com/app.git"), "git.example.com/app");
  assert.deepEqual(parseGitRemote("git@GitLab.com:acme/app.git"), { host: "gitlab.com", port: null, path: "acme/app" });
});
