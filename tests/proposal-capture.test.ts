import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { canonicalRepoName } from "../src/lib/repo.js";
import { insertMemory } from "./helpers.js";
import {
  MAX_PROPOSAL_BLOCK_LENGTH,
  MAX_STOP_MESSAGE_LENGTH,
  extractStopProposalCandidate,
  proposalCaptureEnabled,
} from "../src/lib/proposal-capture.js";

const ROOT = join(import.meta.dirname, "..");
const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
const CLI = join(ROOT, "src", "cli.ts");
const FIXTURE_DATE = "@1600000000 +0000";

type Client = "claude" | "codex";

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("FOSSEL_") ||
      key === "CLAUDE_PROJECT_DIR" ||
      key === "CLAUDECODE" ||
      key === "USER_PROMPT" ||
      key === "PI_CODING_AGENT"
    ) {
      delete env[key];
    }
  }
  return env;
}

function git(cwd: string, date: string, ...args: string[]): string {
  const result = spawnSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function makeProject(dir: string, relativePath: string, enabled: boolean): string {
  const repo = join(dir, relativePath);
  mkdirSync(repo, { recursive: true });
  git(repo, FIXTURE_DATE, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git(repo, FIXTURE_DATE, "add", "a.ts");
  git(repo, FIXTURE_DATE, "commit", "-qm", "fixture");
  if (enabled) enableCapture(repo);
  return repo;
}

function enableCapture(repo: string): void {
  mkdirSync(join(repo, ".fossel"), { recursive: true });
  writeFileSync(join(repo, ".fossel", "config.json"), JSON.stringify({ captureProposals: true }));
}

function fence(candidate: unknown): string {
  return [
    "Here is a durable note worth proposing.",
    "```fossel-memory",
    JSON.stringify(candidate),
    "```",
    "That is all.",
  ].join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface Harness {
  dir: string;
  repo: string;
  home: string;
  dbPath: string;
  stateDir: string;
  sessionId: string;
  runCli: (args: string[], options?: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv }) => ReturnType<typeof spawnSync>;
  sendStart: (client: Client, sessionId: string, cwd?: string) => string;
  sendStop: (
    client: Client,
    sessionId: string,
    message: string | null,
    patch?: Record<string, unknown>,
    options?: { cwd?: string; env?: NodeJS.ProcessEnv },
  ) => ReturnType<typeof spawnSync>;
}

function makeHarness(client: Client, options: { enabled?: boolean; repoName?: string; sessionId?: string } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "fossel-capture-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const repo = makeProject(dir, options.repoName ?? "app", options.enabled ?? true);
  const dbPath = join(dir, "memory.db");
  const stateDir = join(dir, "state");
  const sessionId = options.sessionId ?? `${client}-session`;
  const baseEnv = cleanEnv();

  const runCli: Harness["runCli"] = (args, runOptions = {}) =>
    spawnSync(process.execPath, [tsxCli, CLI, ...args], {
      cwd: runOptions.cwd ?? repo,
      input: runOptions.input,
      encoding: "utf8",
      env: {
        ...baseEnv,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: join(home, ".codex"),
        FOSSEL_DB_PATH: dbPath,
        FOSSEL_HOOK_STATE_DIR: stateDir,
        FOSSEL_NO_UPDATE_NOTICE: "1",
        ...runOptions.env,
      },
    });

  const startPayload = (c: Client, id: string, cwd: string): Record<string, unknown> =>
    c === "codex"
      ? {
          session_id: id,
          cwd,
          hook_event_name: "SessionStart",
          source: "startup",
          model: "synthetic-model",
          permission_mode: "default",
          transcript_path: null,
        }
      : {
          session_id: id,
          cwd,
          hook_event_name: "SessionStart",
          source: "startup",
          model: "synthetic-model",
          permission_mode: "default",
          transcript_path: join(dir, "never-read-transcript.jsonl"),
        };

  const sendStart = (c: Client, id: string, cwd = repo): string => {
    const r = runCli([`hook`, `${c}:SessionStart`], {
      cwd,
      input: JSON.stringify(startPayload(c, id, cwd)),
    });
    assert.equal(r.status, 0, String(r.stderr));
    assert.equal(r.stderr, "");
    return String(r.stdout);
  };

  const sendStop: Harness["sendStop"] = (c, id, message, patch = {}, stopOptions = {}) => {
    const cwd = stopOptions.cwd ?? repo;
    const payload: Record<string, unknown> = {
      session_id: id,
      cwd,
      hook_event_name: "Stop",
      model: "synthetic-model",
      permission_mode: "default",
      transcript_path:
        c === "codex" ? null : join(dir, "never-read-transcript.jsonl"),
      stop_hook_active: false,
      last_assistant_message: message,
      ...(c === "codex"
        ? { turn_id: "turn-1" }
        : { background_tasks: [], session_crons: [] }),
      ...patch,
    };
    return runCli([`hook`, `${c}:Stop`], {
      cwd,
      input: JSON.stringify(payload),
      env: stopOptions.env,
    });
  };

  return { dir, repo, home, dbPath, stateDir, sessionId, runCli, sendStart, sendStop };
}

function cleanup(h: Harness): void {
  rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function rows<T>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbPath);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function proposals(dbPath: string): Array<{
  id: string;
  repo: string;
  note: string;
  type: string | null;
  tags: string;
  source_client: string;
  status: string;
  memory_row_id: number | null;
}> {
  return rows(
    dbPath,
    "SELECT id, repo, note, type, tags, source_client, status, memory_row_id FROM memory_proposals ORDER BY created_at, rowid",
  );
}

function memories(dbPath: string): Array<{ note: string; repo: string; source_agent: string | null }> {
  return rows(dbPath, "SELECT note, repo, source_agent FROM memories ORDER BY rowid");
}

function stateText(h: Harness): string {
  if (!existsSync(h.stateDir)) return "";
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      return entry.isDirectory() ? walk(path) : [readFileSync(path, "utf8")];
    });
  return walk(h.stateDir).join("\n");
}

function inspect(h: Harness, commands: string): string {
  const result = h.runCli(["inspect"], { input: commands });
  assert.equal(result.status, 0, String(result.stderr));
  return String(result.stdout);
}

function expectedStopOutput(client: Client): string {
  return client === "codex" ? "{}\n" : "";
}

test("Stop candidate parser accepts only one exact standalone fossel-memory fence", () => {
  const candidate = {
    note: "Captured note with punctuation.",
    type: "convention",
    tags: ["build", "capture"],
  };
  assert.deepEqual(extractStopProposalCandidate(fence(candidate)), candidate);
  assert.deepEqual(
    extractStopProposalCandidate(["prose", "```fossel-memory", JSON.stringify(candidate), "```"].join("\r\n")),
    candidate,
  );

  const body = JSON.stringify(candidate);
  const rejected: unknown[] = [
    null,
    undefined,
    42,
    "",
    `inline \`\`\`fossel-memory ${body} \`\`\` mention`,
    ["> ```fossel-memory", `> ${body}`, "> ```"].join("\n"),
    ["  ```fossel-memory", `  ${body}`, "  ```"].join("\n"),
    ["```markdown", "```fossel-memory", body, "```", "```"].join("\n"),
    ["````markdown", "```fossel-memory", body, "```", "````"].join("\n"),
    ["```fossel-memory extra", body, "```"].join("\n"),
    ["```fossel-memory ", body, "```"].join("\n"),
    ["```fossel-memory", body].join("\n"),
    ["```fossel-memory", "{not json", "```"].join("\n"),
    ["```fossel-memory", "[]", "```"].join("\n"),
    ["```fossel-memory", '"scalar"', "```"].join("\n"),
    [fence(candidate), fence({ note: "Second block is ambiguous." })].join("\n"),
    [fence(candidate), "```fossel-memory extra", body, "```"].join("\n"),
    "x".repeat(MAX_STOP_MESSAGE_LENGTH + 1),
    ["```fossel-memory", JSON.stringify({ note: "x".repeat(MAX_PROPOSAL_BLOCK_LENGTH + 1) }), "```"].join("\n"),
  ];
  for (const indent of [1, 2, 3]) {
    const pad = " ".repeat(indent);
    rejected.push(
      [pad + "```markdown", "```fossel-memory", body, "```", pad + "```"].join("\n"),
      [pad + "````markdown", "```fossel-memory", body, "```", pad + "````"].join("\n"),
      [pad + "```markdown", pad + "```fossel-memory", pad + body, pad + "```", pad + "```"].join("\n"),
    );
  }
  for (const message of rejected) {
    assert.equal(extractStopProposalCandidate(message), null, JSON.stringify(message)?.slice(0, 120));
  }
});

test("capture opt-in is repository-scoped and default off for both clients", () => {
  for (const client of ["claude", "codex"] as const) {
    const h = makeHarness(client, { enabled: false });
    try {
      const configPath = join(h.repo, ".fossel", "config.json");
      mkdirSync(join(h.repo, ".fossel"), { recursive: true });
      const marker = `OFFMARKER${client}`;
      const message = fence({ note: `Not captured while disabled ${marker}.` });
      const variants: string[] = [
        JSON.stringify({ captureProposals: false }),
        JSON.stringify({ enabled: true }),
        JSON.stringify({ captureProposals: "true" }),
        "{malformed",
      ];
      for (const [index, content] of variants.entries()) {
        writeFileSync(configPath, content);
        assert.equal(proposalCaptureEnabled(h.repo), false);
        const session = `${client}-off-${index}`;
        h.sendStart(client, session);
        const stateBefore = stateText(h);
        const r = h.sendStop(client, session, message);
        assert.equal(r.status, 0, String(r.stderr));
        assert.equal(r.stdout, expectedStopOutput(client));
        assert.equal(r.stderr, "");
        assert.equal(stateText(h), stateBefore);
        assert.doesNotMatch(stateText(h), new RegExp(marker));
      }

      writeFileSync(configPath, JSON.stringify({ captureProposals: true }));
      assert.equal(proposalCaptureEnabled(h.repo), true);
      const subdirConfig = join(h.repo, "nested", ".fossel");
      mkdirSync(subdirConfig, { recursive: true });
      writeFileSync(join(subdirConfig, "config.json"), JSON.stringify({ captureProposals: true }));
      rmSync(configPath);
      const nestedSession = `${client}-nested-off`;
      h.sendStart(client, nestedSession);
      const nestedOff = h.sendStop(client, nestedSession, message, {}, { cwd: h.repo });
      assert.equal(nestedOff.status, 0, String(nestedOff.stderr));
      assert.equal(nestedOff.stdout, expectedStopOutput(client));
      assert.equal(proposals(h.dbPath).length, 0, "only the repository root config opts in");
    } finally {
      cleanup(h);
    }
  }
});

test("malformed, quoted, oversized, and field-smuggling Stop candidates queue nothing", () => {
  for (const client of ["claude", "codex"] as const) {
    const h = makeHarness(client);
    try {
      h.sendStart(client, h.sessionId);
      const marker = `MALFORMEDMARKER${client}`;
      const transcript = join(h.dir, "never-read-transcript.jsonl");
      writeFileSync(transcript, fence({ note: `Transcript proposal ${marker}.` }));
      const good = { note: `Smuggled proposal ${marker}.`, repo: "evil/repo", sourceClient: "attacker", cwd: h.dir };
      const messages: Array<string | null> = [
        "No marker here.",
        ["```fossel-memory", `{"note":"Broken ${marker}"`, "```"].join("\n"),
        ["> ```fossel-memory", `> ${JSON.stringify({ note: `Quoted ${marker}.` })}`, "> ```"].join("\n"),
        ["```text", "```fossel-memory", JSON.stringify({ note: `Nested ${marker}.` }), "```", "```"].join("\n"),
        ["  ```markdown", "```fossel-memory", JSON.stringify({ note: `Indented outer ${marker}.` }), "```", "  ```"].join("\n"),
        [fence({ note: `First ${marker}.` }), fence({ note: `Second ${marker}.` })].join("\n"),
        fence(good),
        fence({ type: "convention" }),
        ["```fossel-memory", JSON.stringify({ note: `Unclosed ${marker}.` })].join("\n"),
        "x".repeat(MAX_STOP_MESSAGE_LENGTH + 1),
      ];

      for (const message of messages) {
        const r = h.sendStop(client, h.sessionId, message);
        assert.equal(r.status, 0, String(r.stderr));
        assert.equal(r.stdout, expectedStopOutput(client));
        assert.equal(r.stderr, "");
        assert.doesNotMatch(String(r.stdout) + String(r.stderr), new RegExp(marker));
      }
      const wrongField = h.sendStop(client, h.sessionId, null, {
        prompt: fence({ note: `Wrong field ${marker}.` }),
        text: fence({ note: `Wrong text ${marker}.` }),
        transcript_path: transcript,
      });
      assert.equal(wrongField.status, 0, String(wrongField.stderr));
      assert.equal(wrongField.stdout, expectedStopOutput(client));

      assert.equal(proposals(h.dbPath).length, 0);
      assert.equal(memories(h.dbPath).length, 0);
      assert.equal(readFileSync(transcript, "utf8"), fence({ note: `Transcript proposal ${marker}.` }));
      const state = stateText(h);
      assert.doesNotMatch(state, new RegExp(marker));
      assert.doesNotMatch(state, /proposalCaptureKeys/);
    } finally {
      cleanup(h);
    }
  }
});

test("captured proposals stay pending until inspect approval and rejection creates no memory", () => {
  for (const client of ["claude", "codex"] as const) {
    const h = makeHarness(client);
    try {
      h.sendStart(client, h.sessionId);
      const thread = client;
      const approveNote = `Captured convention ${thread} about src/app.ts CAPTUREAPPROVEMARKER${thread}.`;
      const approveStop = h.sendStop(
        client,
        h.sessionId,
        fence({ note: approveNote, type: "decision", tags: ["Capture", "review"] }),
      );
      assert.equal(approveStop.status, 0, String(approveStop.stderr));
      assert.equal(approveStop.stdout, expectedStopOutput(client));
      assert.equal(approveStop.stderr, "");
      assert.doesNotMatch(String(approveStop.stdout) + String(approveStop.stderr), /CAPTUREAPPROVEMARKER/);

      const pending = proposals(h.dbPath);
      assert.equal(pending.length, 1);
      const proposal = pending[0];
      assert.equal(proposal.repo, canonicalRepoName(h.repo).canonical);
      assert.equal(proposal.note, approveNote);
      assert.equal(proposal.type, "decision");
      assert.deepEqual(JSON.parse(proposal.tags), ["capture", "review"]);
      assert.equal(proposal.source_client, client === "claude" ? "claude-code" : "codex");
      assert.equal(proposal.status, "pending");
      assert.equal(memories(h.dbPath).length, 0);

      const listed = inspect(h, `proposals\nproposal ${proposal.id}\nquit\n`);
      assert.match(listed, new RegExp(escapeRegExp(approveNote)));
      assert.match(listed, /pending/);
      const hidden = h.runCli(["explain", `CAPTUREAPPROVEMARKER${thread}`]);
      assert.equal(hidden.status, 0, String(hidden.stderr));
      assert.match(String(hidden.stdout), /No memory matched/);

      const approved = inspect(h, `approve ${proposal.id}\ny\nquit\n`);
      assert.match(approved, /Approved proposal; saved memory/);
      const live = memories(h.dbPath);
      assert.equal(live.length, 1);
      assert.equal(live[0].note, approveNote);
      assert.equal(live[0].repo, canonicalRepoName(h.repo).canonical);
      assert.equal(live[0].source_agent, client === "claude" ? "claude-code" : "codex");
      assert.equal(
        rows<{ n: number }>(h.dbPath, "SELECT COUNT(*) AS n FROM memory_file_refs")[0].n,
        0,
        "#202 approval behavior stays free of checkout-dependent file refs",
      );
      const recalled = h.runCli(["explain", `CAPTUREAPPROVEMARKER${thread}`]);
      assert.equal(recalled.status, 0, String(recalled.stderr));
      assert.match(String(recalled.stdout), new RegExp(`CAPTUREAPPROVEMARKER${thread}`));

      const rejectNote = `Rejected proposal ${thread} CAPTUREREJECTMARKER${thread}.`;
      const rejectStop = h.sendStop(client, h.sessionId, fence({ note: rejectNote }));
      assert.equal(rejectStop.status, 0, String(rejectStop.stderr));
      assert.equal(rejectStop.stdout, expectedStopOutput(client));
      const rejectProposal = proposals(h.dbPath).find((row) => row.note === rejectNote);
      assert.ok(rejectProposal);
      const rejected = inspect(h, `reject ${rejectProposal.id}\ny\nquit\n`);
      assert.match(rejected, /Rejected proposal; no memory was created/);
      assert.equal(memories(h.dbPath).length, 1);
      const rejectedRecall = h.runCli(["explain", `CAPTUREREJECTMARKER${thread}`]);
      assert.match(String(rejectedRecall.stdout), /No memory matched/);
      assert.equal(
        proposals(h.dbPath).find((row) => row.id === rejectProposal.id)?.status,
        "rejected",
      );
      const state = stateText(h);
      assert.doesNotMatch(state, new RegExp(`${escapeRegExp(approveNote)}|${escapeRegExp(rejectNote)}|CAPTUREAPPROVEMARKER|CAPTUREREJECTMARKER`));
    } finally {
      cleanup(h);
    }
  }
});

test("capture binds to the exact session checkout even when repository keys collide", () => {
  for (const client of ["claude", "codex"] as const) {
    const h = makeHarness(client, { enabled: false, repoName: "a/project", sessionId: `${client}-a` });
    try {
      const repoA = h.repo;
      const repoB = makeProject(h.dir, "b/project", true);
      const sessionA = `${client}-a`;
      const sessionB = `${client}-b`;
      h.sendStart(client, sessionA, repoA);
      h.sendStart(client, sessionB, repoB);

      const markerA = `WRONGCHECKOUTA${client}`;
      const markerB = `WRONGCHECKOUTB${client}`;
      const stopA = h.sendStop(client, sessionA, fence({ note: `From A ${markerA}.` }), {}, { cwd: repoA });
      assert.equal(stopA.status, 0, String(stopA.stderr));
      assert.equal(stopA.stdout, expectedStopOutput(client));
      assert.equal(proposals(h.dbPath).length, 0, "config in checkout B must not enable checkout A");

      const mismatched = h.sendStop(client, sessionB, fence({ note: `Mismatched ${markerA}.` }), {}, { cwd: repoA });
      assert.equal(mismatched.status, 0, String(mismatched.stderr));
      assert.equal(mismatched.stdout, expectedStopOutput(client));
      assert.equal(proposals(h.dbPath).length, 0, "session state for checkout B cannot submit from checkout A");

      const stopB = h.sendStop(client, sessionB, fence({ note: `From B ${markerB}.` }), {}, { cwd: repoB });
      assert.equal(stopB.status, 0, String(stopB.stderr));
      assert.equal(stopB.stdout, expectedStopOutput(client));
      const pending = proposals(h.dbPath).filter((row) => row.status === "pending");
      assert.equal(pending.length, 1);
      assert.equal(pending[0].note, `From B ${markerB}.`);
      assert.equal(pending[0].source_client, client === "claude" ? "claude-code" : "codex");
      assert.equal(pending[0].repo, canonicalRepoName(repoB).canonical);
      assert.notEqual(pending[0].repo, canonicalRepoName(repoA).canonical, "same-basename checkouts get different keys");
    } finally {
      cleanup(h);
    }
  }
});

test("active Stop after a reminder captures silently without emitting another continuation", () => {
  for (const client of ["claude", "codex"] as const) {
    const h = makeHarness(client);
    try {
      h.sendStart(client, h.sessionId);
      writeFileSync(join(h.repo, "a.ts"), "export const a = 2;\n");
      const reminder = h.sendStop(client, h.sessionId, "I changed a.ts.");
      assert.equal(reminder.status, 0, String(reminder.stderr));
      const first = JSON.parse(String(reminder.stdout)) as { decision?: string; reason?: string };
      assert.equal(first.decision, "block");
      assert.match(String(first.reason), /Fossel detected repository changes in app~[0-9a-f]{12} since this session started/);
      assert.equal(proposals(h.dbPath).filter((row) => row.status === "pending").length, 0);

      const marker = `ACTIVECAPTURE${client}`;
      const activeMessage = fence({ note: `Proposed after the reminder ${marker}.` });
      const active = h.sendStop(client, h.sessionId, activeMessage, { stop_hook_active: true });
      assert.equal(active.status, 0, String(active.stderr));
      assert.equal(active.stdout, expectedStopOutput(client), "an active Stop never emits another block");
      assert.equal(active.stderr, "");
      assert.doesNotMatch(String(active.stdout) + String(active.stderr), new RegExp(marker));
      const pending = proposals(h.dbPath).filter((row) => row.status === "pending");
      assert.equal(pending.length, 1);
      assert.equal(pending[0].note, `Proposed after the reminder ${marker}.`);

      const replay = h.sendStop(client, h.sessionId, activeMessage, { stop_hook_active: true });
      assert.equal(replay.status, 0, String(replay.stderr));
      assert.equal(replay.stdout, expectedStopOutput(client));
      assert.equal(proposals(h.dbPath).filter((row) => row.status === "pending").length, 1);
      const storedState = JSON.parse(stateText(h)) as { stopNudgeFired?: boolean };
      assert.equal(storedState.stopNudgeFired, true);

      const bothSession = `${client}-first-stop-capture`;
      h.sendStart(client, bothSession);
      writeFileSync(join(h.repo, "a.ts"), "export const a = 3;\n");
      const firstMarker = `FIRSTSTOPCAPTURE${client}`;
      const both = h.sendStop(
        client,
        bothSession,
        fence({ note: `Captured on the reminder Stop ${firstMarker}.` }),
      );
      assert.equal(both.status, 0, String(both.stderr));
      assert.equal(both.stdout, expectedStopOutput(client), "a Stop that captured its durable proposal needs no continuation");
      assert.ok(
        proposals(h.dbPath).some((row) => row.note === `Captured on the reminder Stop ${firstMarker}.`),
        "the same Stop still queues its proposal",
      );
      const replayAfterCapture = h.sendStop(
        client,
        bothSession,
        fence({ note: `Captured on the reminder Stop ${firstMarker}.` }),
      );
      assert.equal(replayAfterCapture.status, 0, String(replayAfterCapture.stderr));
      assert.equal(replayAfterCapture.stdout, expectedStopOutput(client));
      assert.equal(
        proposals(h.dbPath).filter((row) => row.note === `Captured on the reminder Stop ${firstMarker}.`).length,
        1,
        "replaying the captured Stop does not duplicate the proposal",
      );
    } finally {
      cleanup(h);
    }
  }
});

test("opted-in Stop reminder includes proposal guidance only for supported clients and stays one-shot", () => {
  for (const client of ["claude", "codex"] as const) {
    const off = makeHarness(client, { enabled: false });
    try {
      off.sendStart(client, `${client}-off-guidance`);
      writeFileSync(join(off.repo, "a.ts"), "export const a = 20;\n");
      const reminder = off.sendStop(client, `${client}-off-guidance`, "I made a one-off edit.");
      assert.equal(reminder.status, 0, String(reminder.stderr));
      const result = JSON.parse(String(reminder.stdout)) as { decision?: string; reason?: string };
      assert.equal(result.decision, "block");
      assert.match(String(result.reason), /Consider whether the work established a reusable convention/);
      assert.doesNotMatch(
        String(result.reason),
        /Proposal capture is enabled|fossel-memory|MCP `remember`|one-off task work/,
      );
      const again = off.sendStop(client, `${client}-off-guidance`, "Nothing durable happened.");
      assert.equal(again.status, 0, String(again.stderr));
      assert.equal(again.stdout, expectedStopOutput(client), "guidance does not change the one-shot guard");
    } finally {
      cleanup(off);
    }

    const on = makeHarness(client);
    try {
      on.sendStart(client, `${client}-on-guidance`);
      writeFileSync(join(on.repo, "a.ts"), "export const a = 21;\n");
      const reminder = on.sendStop(client, `${client}-on-guidance`, "I made a change.");
      assert.equal(reminder.status, 0, String(reminder.stderr));
      const result = JSON.parse(String(reminder.stdout)) as { decision?: string; reason?: string };
      assert.equal(result.decision, "block");
      const reason = String(result.reason);
      assert.match(reason, /Proposal capture is enabled for this repository/);
      assert.match(reason, /durable repo fact/);
      assert.match(reason, /MCP `remember` tool is available/);
      assert.match(reason, /when it is unavailable/);
      assert.match(reason, /one-off task work/);
      assert.match(reason, /skip it/);
      assert.match(reason, /emit no fossel-memory block/);
      assert.match(reason, /```fossel-memory/);
      const example = extractStopProposalCandidate(reason);
      assert.ok(example, "the reminder embeds a marker example the strict parser accepts");
      assert.equal(typeof example.note, "string");
      assert.equal(proposals(on.dbPath).length, 0, "the reminder itself queues nothing");
      const again = on.sendStop(client, `${client}-on-guidance`, "No durable fact; one-off.");
      assert.equal(again.status, 0, String(again.stderr));
      assert.equal(again.stdout, expectedStopOutput(client), "guidance appears at most once per session");
    } finally {
      cleanup(on);
    }
  }
});

test("same-session Stop replays cannot re-queue a decided proposal while a later session can", () => {
  for (const client of ["claude", "codex"] as const) {
    const h = makeHarness(client);
    try {
      const session1 = `${client}-one`;
      const session2 = `${client}-two`;
      h.sendStart(client, session1);
      const marker = `REPLAYMARKER${client}`;
      const note = `Replayable note ${marker} must be proposed once per session.`;
      const message = fence({ note });

      const first = h.sendStop(client, session1, message);
      assert.equal(first.status, 0, String(first.stderr));
      assert.equal(first.stdout, expectedStopOutput(client));
      assert.equal(proposals(h.dbPath).length, 1);
      const original = proposals(h.dbPath)[0];

      const retryBeforeDecision = h.sendStop(client, session1, message);
      assert.equal(retryBeforeDecision.status, 0, String(retryBeforeDecision.stderr));
      assert.equal(retryBeforeDecision.stdout, expectedStopOutput(client));
      assert.equal(proposals(h.dbPath).length, 1);
      assert.equal(proposals(h.dbPath).filter((row) => row.status === "pending").length, 1);

      const rejected = inspect(h, `reject ${original.id}\ny\nquit\n`);
      assert.match(rejected, /Rejected proposal; no memory was created/);
      assert.equal(proposals(h.dbPath)[0].status, "rejected");
      assert.equal(memories(h.dbPath).length, 0);

      const replayAfterReject = h.sendStop(client, session1, message);
      assert.equal(replayAfterReject.status, 0, String(replayAfterReject.stderr));
      assert.equal(replayAfterReject.stdout, expectedStopOutput(client));
      assert.equal(proposals(h.dbPath).length, 1, "replay after rejection must not queue again");
      assert.equal(proposals(h.dbPath)[0].status, "rejected");
      assert.equal(memories(h.dbPath).length, 0);

      h.sendStart(client, session2);
      const laterSession = h.sendStop(client, session2, fence({ note }));
      assert.equal(laterSession.status, 0, String(laterSession.stderr));
      assert.equal(laterSession.stdout, expectedStopOutput(client));
      const afterLater = proposals(h.dbPath);
      assert.equal(afterLater.length, 2, "a later session may deliberately propose the same note again");
      assert.equal(afterLater[0].status, "rejected");
      const secondPending = afterLater.find((row) => row.status === "pending");
      assert.ok(secondPending);
      assert.equal(secondPending.note, note);

      const approved = inspect(h, `approve ${secondPending.id}\ny\nquit\n`);
      assert.match(approved, /Approved proposal; saved memory/);
      assert.equal(memories(h.dbPath).length, 1);
      const replayAfterApprove = h.sendStop(client, session2, fence({ note }));
      assert.equal(replayAfterApprove.status, 0, String(replayAfterApprove.stderr));
      assert.equal(replayAfterApprove.stdout, expectedStopOutput(client));
      assert.equal(proposals(h.dbPath).length, 2, "replay after approval must not queue again");
      assert.equal(proposals(h.dbPath).filter((row) => row.status === "pending").length, 0);
      assert.equal(memories(h.dbPath).length, 1);
    } finally {
      cleanup(h);
    }
  }
});

test("hook capture fails open on unavailable storage and retries after recovery", () => {
  for (const client of ["claude", "codex"] as const) {
    const h = makeHarness(client);
    try {
      h.sendStart(client, h.sessionId);
      const stateBefore = stateText(h);
      const marker = `DBFAILURE${client}`;
      const message = fence({ note: `Storage failure proposal ${marker}.` });
      const blocker = join(h.dir, "blocker");
      writeFileSync(blocker, "synthetic regular file");
      const unavailable = join(blocker, "memory.db");
      const failed = h.sendStop(client, h.sessionId, message, {}, { env: { FOSSEL_DB_PATH: unavailable } });
      assert.equal(failed.status, 0, String(failed.stderr));
      assert.equal(failed.stdout, expectedStopOutput(client));
      assert.equal(failed.stderr, "");
      assert.doesNotMatch(String(failed.stdout) + String(failed.stderr) + stateText(h), new RegExp(marker));
      assert.equal(stateText(h), stateBefore);
      assert.equal(existsSync(unavailable), false);
      assert.equal(proposals(h.dbPath).length, 0);

      const recovered = h.sendStop(client, h.sessionId, message);
      assert.equal(recovered.status, 0, String(recovered.stderr));
      assert.equal(recovered.stdout, expectedStopOutput(client));
      const pending = proposals(h.dbPath).filter((row) => row.status === "pending");
      assert.equal(pending.length, 1);
      assert.equal(pending[0].note, `Storage failure proposal ${marker}.`);
    } finally {
      cleanup(h);
    }
  }
});

test("capture opt-in leaves Cursor and Kiro Stop behavior and outputs unchanged", () => {
  const h = makeHarness("claude");
  try {
    const marker = "CURSORKIROMARKER";
    const message = fence({ note: `Not for these clients ${marker}.` });
    const cursorStart = h.runCli(["hook", "cursor:sessionStart"], {
      input: JSON.stringify({ conversation_id: "cursor-1", cwd: h.repo }),
    });
    assert.equal(cursorStart.status, 0, String(cursorStart.stderr));
    const cursorStop = h.runCli(["hook", "cursor:stop"], {
      input: JSON.stringify({ conversation_id: "cursor-1", cwd: h.repo, last_assistant_message: message }),
    });
    assert.equal(cursorStop.status, 0, String(cursorStop.stderr));
    assert.equal(cursorStop.stdout, "");

    const kiroStart = h.runCli(["hook", "kiro:SessionStart"], {
      input: JSON.stringify({ session_id: "kiro-1", cwd: h.repo }),
    });
    assert.equal(kiroStart.status, 0, String(kiroStart.stderr));
    writeFileSync(join(h.repo, "a.ts"), "export const a = 22;\n");
    const kiroStop = h.runCli(["hook", "kiro:Stop"], {
      input: JSON.stringify({
        session_id: "kiro-1",
        cwd: h.repo,
        stopHookActive: false,
        last_assistant_message: message,
      }),
    });
    assert.equal(kiroStop.status, 0, String(kiroStop.stderr));
    const kiroReminder = JSON.parse(String(kiroStop.stdout)) as { decision?: string; reason?: string };
    assert.equal(kiroReminder.decision, "block");
    assert.match(String(kiroReminder.reason), /repository changes/);
    assert.doesNotMatch(String(kiroReminder.reason), /Proposal capture is enabled|fossel-memory/);
    assert.equal(proposals(h.dbPath).length, 0);
    assert.doesNotMatch(stateText(h), new RegExp(marker));
  } finally {
    cleanup(h);
  }
});

test("Stop correction replay protection shares one key for numeric and stable target ids", () => {
  const h = makeHarness("claude");
  try {
    h.sendStart("claude", h.sessionId);
    const db = new Database(h.dbPath);
    let rowId = 0;
    let stableId = "";
    try {
      rowId = insertMemory(db, canonicalRepoName(h.repo).canonical, "Original target convention for replay.");
      stableId = (db.prepare("SELECT id FROM memories WHERE rowid = ?").get(rowId) as { id: string }).id;
    } finally {
      db.close();
    }
    const note = "Corrected convention for replay protection.";
    const message = (target: number | string) => fence({ note, supersedes_id: target });

    const first = h.sendStop("claude", h.sessionId, message(rowId));
    assert.equal(first.status, 0, String(first.stderr));
    assert.equal(first.stdout, "");
    assert.equal(first.stderr, "");
    const stored = proposals(h.dbPath);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].status, "pending");
    assert.match(inspect(h, `reject ${stored[0].id}\ny\nquit\n`), /Rejected proposal; no memory was created/);
    assert.equal(proposals(h.dbPath)[0].status, "rejected");

    // The same correction retried with the stable id still refers to the same
    // target, so the session replay guard must not queue it again.
    const replay = h.sendStop("claude", h.sessionId, message(stableId));
    assert.equal(replay.status, 0, String(replay.stderr));
    assert.equal(replay.stdout, "");
    assert.equal(proposals(h.dbPath).length, 1, "numeric and stable target ids share one replay key");
    assert.equal(proposals(h.dbPath)[0].status, "rejected");

    // A later session may deliberately propose the same correction again.
    h.sendStart("claude", "later-correction-session");
    const fresh = h.sendStop("claude", "later-correction-session", message(rowId));
    assert.equal(fresh.status, 0, String(fresh.stderr));
    assert.equal(fresh.stdout, "");
    const after = proposals(h.dbPath);
    assert.equal(after.length, 2);
    const pending = after.find((row) => row.status === "pending");
    assert.ok(pending);
    assert.equal(pending.note, note);
  } finally {
    cleanup(h);
  }
});
