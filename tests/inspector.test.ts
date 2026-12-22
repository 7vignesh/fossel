import assert from "node:assert/strict";
import type Database from "better-sqlite3";
import { test } from "node:test";
import { checkCommandArgs } from "../src/cli.js";
import {
  createInspectorState,
  finishInspector,
  inspectorBanner,
  runInspectorCommand,
} from "../src/lib/inspector.js";
import { createTestDb, insertMemory } from "./helpers.js";

const REPO = "acme/app";

function seed() {
  const ctx = createTestDb();
  const pinned = insertMemory(ctx.db, REPO, "Alerts go to the oncall channel in Slack", { pinned: true, updatedAt: 100 });
  const deploy = insertMemory(ctx.db, REPO, "Deploys go out every Friday\nSecond line of detail", { updatedAt: 300, tags: ["ops"] });
  const pnpm = insertMemory(ctx.db, REPO, "Use pnpm workspaces for the monorepo", { updatedAt: 200 });
  const other = insertMemory(ctx.db, "other/repo", "Other repo note", { updatedAt: 400 });
  return { ctx, pinned, deploy, pnpm, other };
}

function send(db: Database.Database, state: ReturnType<typeof createInspectorState>, ...lines: string[]) {
  let last = { lines: [] as string[], quit: false };
  for (const line of lines) last = runInspectorCommand(db, state, line);
  return last;
}

const count = (db: Database.Database, where = "1 = 1"): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE ${where}`).get() as { n: number }).n;

test("the banner names the scope and its live count", () => {
  const { ctx } = seed();
  try {
    assert.match(inspectorBanner(ctx.db, createInspectorState(REPO))[0], /acme\/app \(3 live\)/);
    assert.match(inspectorBanner(ctx.db, createInspectorState(null))[0], /all repos \(4 live\)/);
  } finally {
    ctx.cleanup();
  }
});

test("repos lists every repo and marks the current one", () => {
  const { ctx } = seed();
  try {
    const text = send(ctx.db, createInspectorState(REPO), "repos").lines.join("\n");
    assert.match(text, /acme\/app \(current\)\s+3\s+0\s+1/);
    assert.match(text, /other\/repo\s+1/);
  } finally {
    ctx.cleanup();
  }
});

test("repo switches scope, accepts all, and rejects an unknown key", () => {
  const { ctx } = seed();
  try {
    const state = createInspectorState(REPO);
    assert.match(send(ctx.db, state, "repo other/repo").lines[0], /Scope: other\/repo \(1 live\)/);
    assert.equal(state.scope, "other/repo");
    send(ctx.db, state, "repo all");
    assert.equal(state.scope, null);
    assert.match(send(ctx.db, state, "repo nope").lines[0], /No repo "nope"/);
    assert.equal(state.scope, null, "an unknown key must not change the scope");
  } finally {
    ctx.cleanup();
  }
});

test("list is limited to the scope, pinned first, then newest", () => {
  const { ctx, pinned, deploy, pnpm, other } = seed();
  try {
    const scoped = send(ctx.db, createInspectorState(REPO), "list").lines.join("\n");
    const order = [pinned, deploy, pnpm].map((id) => scoped.indexOf(`\n${id} `));
    assert.ok(order.every((index) => index > 0), scoped);
    assert.deepEqual([...order].sort((a, b) => a - b), order, "pinned, then newest first");
    assert.doesNotMatch(scoped, new RegExp(`\\n${other} `));

    const all = send(ctx.db, createInspectorState(null), "list").lines.join("\n");
    assert.match(all, /repo\s+type/, "the repo column appears when scope is all");
    assert.match(all, /other\/repo/);

    assert.equal(send(ctx.db, createInspectorState(REPO), "list 1").lines.length, 2, "header plus one row");
    assert.match(send(ctx.db, createInspectorState(REPO), "list zero").lines[0], /positive whole number/);
    assert.match(send(ctx.db, createInspectorState(REPO), "list 0").lines[0], /positive whole number/);
  } finally {
    ctx.cleanup();
  }
});

test("show prints the full note, tags and history, and refuses ids from another repo", () => {
  const { ctx, deploy, other } = seed();
  try {
    const state = createInspectorState(REPO);
    const text = send(ctx.db, state, `show ${deploy}`).lines.join("\n");
    assert.match(text, new RegExp(`Memory ${deploy}`));
    assert.match(text, /Tags:\s+ops/);
    assert.match(text, /Accessed: never/);
    assert.match(text, /Deploys go out every Friday\nSecond line of detail/, "the whole note, not the list's one-line preview");

    assert.match(send(ctx.db, state, `show ${other}`).lines[0], /belongs to other\/repo, not acme\/app/);
    assert.match(send(ctx.db, state, "show 999").lines[0], /not found/);
    assert.match(send(ctx.db, state, "show").lines[0], /Missing id/);
  } finally {
    ctx.cleanup();
  }
});

test("search runs the explain report for the scoped repo and needs a repo", () => {
  const { ctx } = seed();
  try {
    const hit = send(ctx.db, createInspectorState(REPO), "search pnpm workspaces").lines.join("\n");
    assert.match(hit, /Lead tier: exact/);
    assert.match(hit, /Use pnpm workspaces/);
    assert.match(hit, /Latency: \d+ us/);

    assert.match(send(ctx.db, createInspectorState(null), "search pnpm").lines[0], /needs one repo/);
    assert.match(send(ctx.db, createInspectorState(REPO), "search").lines[0], /Usage: search/);
    assert.match(send(ctx.db, createInspectorState(REPO), "search quantum").lines.join("\n"), /No memory matched/);
  } finally {
    ctx.cleanup();
  }
});

test("search does not count as an access, so it cannot hide a stale memory", () => {
  const { ctx } = seed();
  try {
    send(ctx.db, createInspectorState(REPO), "search pnpm workspaces");
    assert.equal(count(ctx.db, "access_count > 0"), 0);
  } finally {
    ctx.cleanup();
  }
});

test("stale lists unpinned, never-accessed memories older than the threshold", () => {
  const { ctx, pinned, deploy, pnpm } = seed();
  try {
    ctx.db.prepare("UPDATE memories SET access_count = 3 WHERE rowid = ?").run(pnpm);
    const text = send(ctx.db, createInspectorState(REPO), "stale 30").lines.join("\n");
    assert.match(text, /1 stale memory/);
    assert.match(text, new RegExp(`\\n${deploy} `));
    assert.doesNotMatch(text, new RegExp(`\\n${pinned} `), "pinned memories are never stale");
    assert.doesNotMatch(text, new RegExp(`\\n${pnpm} `), "an accessed memory is not stale");

    assert.match(send(ctx.db, createInspectorState(REPO), "stale 99999").lines[0], /No stale memories/);
  } finally {
    ctx.cleanup();
  }
});

test("delete asks first and removes only after y", () => {
  const { ctx, pnpm } = seed();
  try {
    const state = createInspectorState(REPO);
    const ask = send(ctx.db, state, `delete ${pnpm}`).lines.join("\n");
    assert.match(ask, /Delete memory \d+ from acme\/app\?/);
    assert.match(ask, /Use pnpm workspaces/);
    assert.equal(count(ctx.db), 4, "asking must not delete");
    assert.equal(state.pendingDelete, pnpm);

    assert.deepEqual(send(ctx.db, state, "y").lines, [`Deleted memory ${pnpm}.`]);
    assert.equal(state.pendingDelete, null);
    assert.equal(count(ctx.db), 3);
    assert.equal(count(ctx.db, `rowid = ${pnpm}`), 0);
  } finally {
    ctx.cleanup();
  }
});

test("anything other than y or yes cancels, including an empty line", () => {
  const { ctx, pnpm } = seed();
  try {
    for (const answer of ["n", "", "no", "yep", "delete 1", "Y!"]) {
      const state = createInspectorState(REPO);
      send(ctx.db, state, `delete ${pnpm}`);
      assert.match(send(ctx.db, state, answer).lines[0], /Cancelled/, `answer "${answer}"`);
      assert.equal(state.pendingDelete, null);
    }
    assert.equal(count(ctx.db), 4);

    const state = createInspectorState(REPO);
    send(ctx.db, state, `delete ${pnpm}`);
    assert.match(send(ctx.db, state, " YES ").lines[0], /Deleted/, "yes is accepted in any case");
  } finally {
    ctx.cleanup();
  }
});

test("a delete still pending when input ends is reported as cancelled", () => {
  const { ctx, pnpm } = seed();
  try {
    const state = createInspectorState(REPO);
    send(ctx.db, state, `delete ${pnpm}`);
    assert.match(finishInspector(state)[0], /Nothing was deleted/);
    assert.equal(count(ctx.db), 4);
    assert.deepEqual(finishInspector(state), [], "nothing pending the second time");
  } finally {
    ctx.cleanup();
  }
});

test("delete cannot reach another repo, a missing id, or a superseded memory", () => {
  const { ctx, other, deploy } = seed();
  try {
    const state = createInspectorState(REPO);
    assert.match(send(ctx.db, state, `delete ${other}`).lines[0], /belongs to other\/repo/);
    assert.equal(state.pendingDelete, null);
    assert.match(send(ctx.db, state, "delete 999").lines[0], /not found/);
    assert.match(send(ctx.db, state, "delete").lines[0], /Missing id/);

    ctx.db.prepare("UPDATE memories SET valid_to = 5 WHERE rowid = ?").run(deploy);
    assert.match(send(ctx.db, state, `delete ${deploy}`).lines[0], /not found/);
    assert.equal(count(ctx.db), 4);
  } finally {
    ctx.cleanup();
  }
});

test("deleting keeps the FTS index consistent", () => {
  const { ctx, pnpm } = seed();
  try {
    const state = createInspectorState(REPO);
    send(ctx.db, state, `delete ${pnpm}`, "y");
    assert.match(send(ctx.db, state, "search pnpm").lines.join("\n"), /No memory matched/);
    assert.doesNotThrow(() => ctx.db.prepare("INSERT INTO memories_fts(memories_fts) VALUES ('integrity-check')").run());
  } finally {
    ctx.cleanup();
  }
});

test("quit words, help, blank lines and unknown commands", () => {
  const { ctx } = seed();
  try {
    const state = createInspectorState(REPO);
    for (const word of ["quit", "exit", "q", "QUIT"]) {
      assert.equal(runInspectorCommand(ctx.db, state, word).quit, true, word);
    }
    assert.equal(runInspectorCommand(ctx.db, state, "").quit, false);
    assert.deepEqual(runInspectorCommand(ctx.db, state, "   ").lines, []);
    assert.match(runInspectorCommand(ctx.db, state, "help").lines.join("\n"), /delete <id>/);
    assert.match(runInspectorCommand(ctx.db, state, "frobnicate").lines[0], /Unknown command: frobnicate/);
  } finally {
    ctx.cleanup();
  }
});

test("colour is off unless asked for, and on when asked", () => {
  const { ctx, pnpm } = seed();
  try {
    const plain = runInspectorCommand(ctx.db, createInspectorState(REPO), "list").lines.join("\n");
    assert.doesNotMatch(plain, /\u001b\[/);
    const colored = runInspectorCommand(ctx.db, createInspectorState(REPO), "list", { color: true }).lines.join("\n");
    assert.match(colored, /\u001b\[2m/);
    const ask = runInspectorCommand(ctx.db, createInspectorState(REPO), `delete ${pnpm}`, { color: true }).lines.join("\n");
    assert.match(ask, /\u001b\[31m/);
  } finally {
    ctx.cleanup();
  }
});

test("inspect takes no arguments", () => {
  assert.deepEqual(checkCommandArgs("inspect", []), { ok: true, help: false });
  const result = checkCommandArgs("inspect", ["--all"]);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.message, /inspect takes no options/);
});

test("consolidate needs one repo scope and its report is read-only", () => {
  const ctx = createTestDb();
  try {
    const old = Math.floor(Date.now() / 1000) - 120 * 86400;
    const id = insertMemory(ctx.db, REPO, "Old unused note", { updatedAt: old });
    const before = ctx.db.prepare("SELECT * FROM memories ORDER BY rowid").all();
    const state = createInspectorState(null);
    assert.match(send(ctx.db, state, "consolidate").lines[0], /Consolidate needs one repo/);
    state.scope = REPO;
    const lines = send(ctx.db, state, "consolidate").lines.join("\n");
    assert.match(lines, new RegExp(`\\[stale\\] #${id}\\s+Old unused note`));
    assert.match(lines, /Why: Never retrieved/);
    assert.deepEqual(ctx.db.prepare("SELECT * FROM memories ORDER BY rowid").all(), before);
  } finally {
    ctx.cleanup();
  }
});

test("supersede previews both records, cancels on anything but y, and reports EOF cancellation", () => {
  const ctx = createTestDb();
  try {
    const oldId = insertMemory(ctx.db, REPO, "Old convention");
    const newId = insertMemory(ctx.db, REPO, "New convention");
    const state = createInspectorState(REPO);
    const preview = send(ctx.db, state, `supersede ${oldId} ${newId}`).lines.join("\n");
    assert.match(preview, new RegExp(`Supersede memory ${oldId} with memory ${newId} in ${REPO}\\?`));
    assert.match(preview, new RegExp(`Old \\(becomes historical\\): #${oldId} \\[[^\\]]+\\] \\(live, updated [^)]+\\)\\n  Old convention`));
    assert.match(preview, new RegExp(`Replacement \\(stays live\\): #${newId} \\[[^\\]]+\\] \\(live, updated [^)]+\\)\\n  New convention`));
    assert.match(preview, /Type y to supersede, anything else to cancel:/);
    assert.ok(state.pendingSupersede);
    assert.match(send(ctx.db, state, "nope").lines[0], /Cancelled\. Nothing was superseded\./);
    assert.equal(state.pendingSupersede, null);
    assert.equal((ctx.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(oldId) as { valid_to: number | null }).valid_to, null);

    send(ctx.db, state, "supersede 1 2");
    assert.ok(state.pendingSupersede);
    const eof = finishInspector(state);
    assert.match(eof[0], /Input ended before confirmation\. Nothing was superseded\./);
    assert.equal(state.pendingSupersede, null);

    // Changing the old record after the preview makes the confirmation refuse.
    send(ctx.db, state, `supersede ${oldId} ${newId}`);
    ctx.db.prepare("UPDATE memories SET note = ? WHERE rowid = ?").run("Edited", oldId);
    const stale = send(ctx.db, state, "y").lines.join("\n");
    assert.match(stale, /changed after the preview\. Nothing was superseded\./);
    assert.equal((ctx.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(oldId) as { valid_to: number | null }).valid_to, null);

    // A fresh preview confirms and the old memory becomes historical.
    send(ctx.db, state, `supersede ${oldId} ${newId}`);
    const done = send(ctx.db, state, "y").lines.join("\n");
    assert.match(done, new RegExp(`Superseded memory ${oldId} with memory ${newId}\\.`));
    assert.ok((ctx.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(oldId) as { valid_to: number | null }).valid_to);
  } finally {
    ctx.cleanup();
  }
});

test("the inspector help lists consolidate and supersede", () => {
  const ctx = createTestDb();
  try {
    const help = send(ctx.db, createInspectorState(REPO), "help").lines.join("\n");
    assert.match(help, /consolidate \[n\]/);
    assert.match(help, /supersede <old> <new>/);
  } finally {
    ctx.cleanup();
  }
});

test("the inspector help lists history and retire, and pending retirement cancels on EOF or other input", () => {
  const ctx = createTestDb();
  try {
    const id = insertMemory(ctx.db, REPO, "Retire me after preview");
    const state = createInspectorState(REPO);
    const help = send(ctx.db, state, "help").lines.join("\n");
    assert.match(help, /history <id>/);
    assert.match(help, /retire <id>/);
    assert.match(help, /supersede <old> <new>/);

    const history = send(ctx.db, state, `history ${id}`).lines.join("\n");
    assert.match(history, /Status:   live \(active recall\)/);
    assert.match(history, /  Retire me after preview/);
    assert.match(history, /no recorded changelog entries/);

    const preview = send(ctx.db, state, `retire ${id}`).lines.join("\n");
    assert.match(preview, new RegExp(`Retire memory ${id} in ${REPO}\\?`));
    assert.match(preview, /Type y to retire, anything else to cancel:/);
    assert.ok(state.pendingRetire);
    const eof = finishInspector(state);
    assert.match(eof[0], /Input ended before confirmation\. Nothing was retired\./);
    assert.equal(state.pendingRetire, null);

    send(ctx.db, state, `retire ${id}`);
    assert.match(send(ctx.db, state, "n").lines[0], /Cancelled\. Nothing was retired\./);
    assert.equal((ctx.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(id) as { valid_to: number | null }).valid_to, null);

    // Changing the record after preview makes confirmation refuse without writing.
    send(ctx.db, state, `retire ${id}`);
    ctx.db.prepare("UPDATE memories SET note = ? WHERE rowid = ?").run("Edited after preview", id);
    assert.match(send(ctx.db, state, "y").lines[0], /changed after the preview\. Nothing was retired\./);
    assert.equal((ctx.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(id) as { valid_to: number | null }).valid_to, null);

    send(ctx.db, state, `retire ${id}`);
    assert.match(send(ctx.db, state, "yes").lines[0], /Retired memory \d+\./);
    assert.ok((ctx.db.prepare("SELECT valid_to FROM memories WHERE rowid = ?").get(id) as { valid_to: number | null }).valid_to);
  } finally {
    ctx.cleanup();
  }
});
