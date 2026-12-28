import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { traceRepoId } from "../src/lib/decision-traces.js";

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "examples", "otel-trace-export.mjs");
const DOC = join(ROOT, "examples", "otel-langfuse-trace-export.md");

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("FOSSEL_") || /^(GIT_|CLAUDE_)/i.test(key)) delete env[key];
  }
  return env;
}

interface Fixture {
  dir: string;
  home: string;
  repo: string;
  traceDir: string;
  traceFile: string;
  repoId: string;
  otherRepoId: string;
  now: number;
}

let fixtures: string[] = [];

afterEach(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fixtures = [];
});

function makeFixture(): Fixture {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fossel-otel-export-")));
  fixtures.push(dir);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const git = spawnSync("git", ["init", "-q"], { cwd: repo, env: cleanEnv(), encoding: "utf8" });
  assert.equal(git.status, 0, String(git.stderr));
  const traceDir = join(dir, "traces");
  mkdirSync(traceDir, { recursive: true });
  const traceFile = join(traceDir, "events.jsonl");
  return {
    dir,
    home,
    repo,
    traceDir,
    traceFile,
    repoId: traceRepoId(repo),
    otherRepoId: "abcdefabcdef",
    now: Math.floor(Date.now() / 1000),
  };
}

function baseEvent(f: Fixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: "111111111111",
    at: f.now - 30,
    correlationId: "aaaaaaaaaaaa",
    repo: f.repoId,
    kind: "recall",
    stage: "get_context",
    outcome: "emitted",
    reason: "later_prompt",
    client: "mcp",
    event: "get_context",
    latencyMs: 13,
    counts: { candidates: 3, selected: 1, fts: 2 },
    selectedIds: ["STABLE_MEMORY_ID_000001"],
    emittedIds: ["STABLE_MEMORY_ID_000002"],
    rejectedIds: ["STABLE_REJECTED_ID_000003"],
    rejectionReasons: { below_relevance_gate: 2 },
    delivery: { status: "emitted_unverified", clientDeliveryObserved: false },
    ...overrides,
  };
}

function writeTraceFile(f: Fixture, lines: unknown[]): void {
  writeFileSync(
    f.traceFile,
    lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n",
    "utf8",
  );
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

function runExample(
  f: Fixture,
  args: string[],
  env: Record<string, string> = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: f.repo,
      env: {
        ...cleanEnv(),
        HOME: f.home,
        USERPROFILE: f.home,
        FOSSEL_TRACE_DIR: f.traceDir,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr, elapsedMs: Date.now() - started }));
  });
}

type CollectorHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  index: number,
) => void;

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface Collector {
  url: (path?: string) => string;
  requests: RecordedRequest[];
  setHandler: (handler: CollectorHandler) => void;
  close: () => Promise<void>;
}

async function startCollector(initial?: CollectorHandler): Promise<Collector> {
  const requests: RecordedRequest[] = [];
  let handler: CollectorHandler =
    initial ??
    ((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      const index = requests.length;
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
      handler(req, res, index);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: (path = "/v1/traces") => `http://127.0.0.1:${address.port}${path}`,
    requests,
    setHandler: (next) => {
      handler = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

interface OtlpValue {
  stringValue?: string;
  intValue?: string;
  boolValue?: boolean;
  doubleValue?: number;
}

interface OtlpAttr {
  key: string;
  value: OtlpValue;
}

interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes?: OtlpAttr[];
}

function attrMap(attributes: OtlpAttr[] | undefined): Map<string, string | number | boolean> {
  const map = new Map<string, string | number | boolean>();
  for (const attr of attributes ?? []) {
    const value = attr.value ?? {};
    if (typeof value.stringValue === "string") map.set(attr.key, value.stringValue);
    else if (typeof value.intValue === "string") map.set(attr.key, value.intValue);
    else if (typeof value.boolValue === "boolean") map.set(attr.key, value.boolValue);
    else if (typeof value.doubleValue === "number") map.set(attr.key, value.doubleValue);
  }
  return map;
}

function parsePayload(body: string) {
  const payload = JSON.parse(body) as {
    resourceSpans: Array<{
      resource?: { attributes?: OtlpAttr[] };
      scopeSpans?: Array<{ scope?: { name?: string }; spans?: OtlpSpan[] }>;
    }>;
  };
  assert.ok(Array.isArray(payload.resourceSpans));
  assert.equal(payload.resourceSpans.length, 1);
  const resourceSpan = payload.resourceSpans[0];
  assert.equal(resourceSpan.scopeSpans?.length, 1);
  const scopeSpan = resourceSpan.scopeSpans![0];
  return {
    payload,
    resourceAttrs: attrMap(resourceSpan.resource?.attributes),
    scopeName: scopeSpan.scope?.name,
    spans: scopeSpan.spans ?? [],
  };
}

test("mock collector receives OTLP/HTTP JSON spans with allowlisted fields and headers", async () => {
  const collector = await startCollector();
  try {
    const f = makeFixture();
    const marker = "TRACE_PRIVATE_MARKER";
    const stableId = "STABLE_MEMORY_ID_000001";
    const secretPath = "/home/private/project-TRACE_PRIVATE_MARKER";
    writeTraceFile(f, [
      baseEvent(f, {
        selectedIds: [stableId, "STABLE_MEMORY_ID_000002"],
        emittedIds: [stableId],
        rejectedIds: ["STABLE_REJECTED_ID_000003"],
      }),
      baseEvent(f, {
        id: "222222222222",
        at: f.now - 20,
        kind: "policy",
        stage: "write_policy",
        outcome: "reviewed",
        reason: "direct_writes_refused",
        client: undefined,
        event: undefined,
        latencyMs: undefined,
        counts: { proposals_allowed: 0, handoff_allowed: 0 },
        selectedIds: undefined,
        emittedIds: undefined,
        rejectedIds: undefined,
        rejectionReasons: undefined,
        delivery: { status: "not_applicable" },
      }),
      {
        ...baseEvent(f, { id: "333333333333", at: f.now - 10 }),
        reason: `raw prompt ${marker}`,
        event: "UserSuppliedEvent",
        rawPrompt: marker,
        note: `memory note ${marker}`,
        path: secretPath,
        credential: "sk-live-SECRET",
        counts: { candidates: 1, "raw prompt": 4, BadKey: 2, selected: 9 },
        selectedIds: [stableId, marker],
        delivery: { status: "emitted_unverified", clientDeliveryObserved: true },
      },
      baseEvent(f, { id: "444444444444", stage: "user_supplied_stage" }),
      "{not json",
      baseEvent(f, { id: "555555555555", at: f.now - 8 * 24 * 60 * 60 }),
      baseEvent(f, {
        id: "666666666666",
        at: f.now - 5,
        repo: f.otherRepoId,
        correlationId: "bbbbbbbbbbbb",
        stage: "startup_context",
        reason: "first_prompt",
        event: "SessionStart",
        counts: { candidates: 1 },
      }),
    ]);
    const before = readFileSync(f.traceFile);
    const headerSecret = "Bearer sk-test-HEADER_SECRET";
    const result = await runExample(f, ["--send", "--endpoint", collector.url("/custom/v1/traces")], {
      FOSSEL_TRACE_EXPORT_HEADERS: JSON.stringify({
        Authorization: headerSecret,
        "langfuse-project-id": "project-123",
        "x-langfuse-ingestion-version": "4",
      }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /Exported 3 decision trace event\(s\) \(4 span\(s\)\)/);
    assert.equal(result.stdout.includes(headerSecret), false);
    assert.equal(result.stdout.includes("project-123"), false);

    assert.equal(collector.requests.length, 1);
    const request = collector.requests[0];
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/custom/v1/traces");
    assert.match(String(request.headers["content-type"]), /application\/json/);
    assert.equal(request.headers.authorization, headerSecret);
    assert.equal(request.headers["langfuse-project-id"], "project-123");
    assert.equal(request.headers["x-langfuse-ingestion-version"], "4");

    const { resourceAttrs, scopeName, spans } = parsePayload(request.body);
    assert.equal(resourceAttrs.get("service.name"), "fossel");
    assert.equal(scopeName, "fossel.optional.otel-trace-export");
    assert.equal(spans.length, 4);
    const roots = spans.filter((span) => !span.parentSpanId);
    assert.equal(roots.length, 1);
    const root = roots[0];
    assert.equal(root.name, "fossel.decision_trace");
    assert.equal(root.kind, 1);
    assert.match(root.traceId, /^[0-9a-f]{32}$/);
    assert.match(root.spanId, /^[0-9a-f]{16}$/);
    assert.match(root.startTimeUnixNano, /^\d+$/);
    assert.match(root.endTimeUnixNano, /^\d+$/);
    const rootAttrs = attrMap(root.attributes);
    assert.equal(rootAttrs.get("fossel.schema_version"), "1");
    assert.equal(rootAttrs.get("fossel.span_role"), "correlation_root");
    assert.equal(rootAttrs.get("fossel.event_count"), "3");

    const children = spans.filter((span) => span.parentSpanId);
    assert.equal(children.length, 3);
    assert.equal(new Set(children.map((span) => span.spanId)).size, 3);
    for (const child of children) {
      assert.equal(child.traceId, root.traceId);
      assert.equal(child.parentSpanId, root.spanId);
      assert.equal(child.kind, 1);
      assert.match(child.spanId, /^[0-9a-f]{16}$/);
    }

    const recallChild = children.find((span) => attrMap(span.attributes).get("fossel.reason") === "later_prompt");
    assert.ok(recallChild);
    assert.equal(recallChild.name, "fossel.recall.get_context");
    const recallAttrs = attrMap(recallChild.attributes);
    assert.equal(recallAttrs.get("fossel.kind"), "recall");
    assert.equal(recallAttrs.get("fossel.stage"), "get_context");
    assert.equal(recallAttrs.get("fossel.outcome"), "emitted");
    assert.equal(recallAttrs.get("fossel.client"), "mcp");
    assert.equal(recallAttrs.get("fossel.event"), "get_context");
    assert.equal(recallAttrs.get("fossel.latency_ms"), "13");
    assert.equal(recallAttrs.get("fossel.delivery.status"), "emitted_unverified");
    assert.equal(recallAttrs.get("fossel.delivery.client_delivery_observed"), false);
    assert.equal(recallAttrs.get("fossel.count.candidates"), "3");
    assert.equal(recallAttrs.get("fossel.count.selected"), "1");
    assert.equal(recallAttrs.get("fossel.count.fts"), "2");
    assert.equal(recallAttrs.get("fossel.rejection_reason.below_relevance_gate"), "2");
    const start = BigInt(f.now - 30) * 1_000_000_000n;
    assert.equal(recallChild.startTimeUnixNano, start.toString());
    assert.equal(BigInt(recallChild.endTimeUnixNano) - start, 13_000_000n);

    const policyChild = children.find((span) => attrMap(span.attributes).get("fossel.kind") === "policy");
    assert.ok(policyChild);
    const policyAttrs = attrMap(policyChild.attributes);
    assert.equal(policyAttrs.get("fossel.stage"), "write_policy");
    assert.equal(policyAttrs.get("fossel.outcome"), "reviewed");
    assert.equal(policyAttrs.get("fossel.reason"), "direct_writes_refused");
    assert.equal(policyAttrs.get("fossel.count.proposals_allowed"), "0");
    assert.equal(policyAttrs.get("fossel.count.handoff_allowed"), "0");
    assert.equal(policyAttrs.get("fossel.delivery.status"), "not_applicable");
    assert.equal(policyAttrs.get("fossel.delivery.client_delivery_observed"), false);

    const tampered = children.find((span) => attrMap(span.attributes).get("fossel.count.candidates") === "1");
    assert.ok(tampered, "tampered line should be rebuilt from the allowlist, not dropped");
    const tamperedAttrs = attrMap(tampered.attributes);
    assert.equal(tamperedAttrs.get("fossel.count.selected"), "9");
    assert.equal(tamperedAttrs.get("fossel.reason"), undefined);
    assert.equal(tamperedAttrs.get("fossel.event"), undefined);
    assert.equal(tamperedAttrs.get("fossel.delivery.client_delivery_observed"), false);
    assert.equal([...tamperedAttrs.keys()].some((key) => key.includes("raw prompt") || key.includes("BadKey")), false);

    for (const forbidden of [
      marker,
      secretPath,
      "sk-live-SECRET",
      stableId,
      "STABLE_MEMORY_ID",
      "STABLE_REJECTED_ID",
      "selectedIds",
      "emittedIds",
      "rejectedIds",
      "rawPrompt",
      "credential",
      "UserSuppliedEvent",
      "user_supplied_stage",
      f.repoId,
      f.otherRepoId,
      "aaaaaaaaaaaa",
      "111111111111",
      "startup_context",
      "SessionStart",
      "sk-test-HEADER_SECRET",
    ]) {
      assert.equal(request.body.includes(forbidden), false, `payload leaked ${forbidden}`);
    }
    assert.deepEqual(readFileSync(f.traceFile), before);
  } finally {
    await collector.close();
  }
});

test("default run is a local dry run and sends no network request", async () => {
  const collector = await startCollector();
  try {
    const f = makeFixture();
    writeTraceFile(f, [baseEvent(f)]);
    const before = readFileSync(f.traceFile);
    const secret = "Bearer sk-test-DRY_RUN_SECRET";
    const result = await runExample(f, [], {
      FOSSEL_TRACE_EXPORT_ENDPOINT: collector.url(),
      FOSSEL_TRACE_EXPORT_HEADERS: JSON.stringify({ Authorization: secret }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(collector.requests.length, 0, "dry run must not call fetch");
    assert.match(result.stdout, /dry run; no network request/i);
    assert.match(result.stdout, /Matched events: 1/);
    assert.match(result.stdout, /Headers: 1 configured \(values hidden\)/);
    assert.equal(result.stdout.includes(secret), false);
    assert.deepEqual(readFileSync(f.traceFile), before);
  } finally {
    await collector.close();
  }
});

test("FOSSEL_TRACE_EXPORT_DISABLED opts out of sending even with --send", async () => {
  const collector = await startCollector();
  try {
    const f = makeFixture();
    writeTraceFile(f, [baseEvent(f)]);
    const before = readFileSync(f.traceFile);
    const secret = "Bearer sk-test-DISABLED_SECRET";
    const result = await runExample(f, ["--send", "--endpoint", collector.url()], {
      FOSSEL_TRACE_EXPORT_DISABLED: "1",
      FOSSEL_TRACE_EXPORT_HEADERS: JSON.stringify({ Authorization: secret }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(collector.requests.length, 0, "opt-out must not call fetch");
    assert.match(result.stdout, /disabled by FOSSEL_TRACE_EXPORT_DISABLED/);
    assert.equal(result.stdout.includes(secret), false);
    assert.deepEqual(readFileSync(f.traceFile), before);
  } finally {
    await collector.close();
  }
});

test("repository scoping defaults to the current repo, --all includes every repo, and --limit bounds events", async () => {
  const collector = await startCollector();
  try {
    const f = makeFixture();
    writeTraceFile(f, [
      baseEvent(f, { id: "111111111111", at: f.now - 20, stage: "startup_context", event: "SessionStart", reason: "first_prompt" }),
      baseEvent(f, { id: "222222222222", at: f.now - 10, stage: "get_context", event: "get_context", reason: "later_prompt" }),
      baseEvent(f, {
        id: "333333333333",
        at: f.now - 5,
        repo: f.otherRepoId,
        correlationId: "bbbbbbbbbbbb",
        stage: "first_prompt_recall",
        event: "UserPromptSubmit",
        reason: "first_prompt",
      }),
    ]);

    const scoped = await runExample(f, ["--send", "--endpoint", collector.url()]);
    assert.equal(scoped.status, 0, scoped.stderr);
    assert.equal(collector.requests.length, 1);
    const scopedPayload = parsePayload(collector.requests[0].body);
    assert.equal(scopedPayload.spans.length, 3);
    assert.equal(scopedPayload.spans.filter((span) => !span.parentSpanId).length, 1);
    assert.equal(collector.requests[0].body.includes("first_prompt_recall"), false);
    assert.equal(collector.requests[0].body.includes("startup_context"), true);
    assert.equal(collector.requests[0].body.includes("fossel.recall.get_context"), true);

    collector.requests.length = 0;
    const all = await runExample(f, ["--send", "--all", "--endpoint", collector.url()]);
    assert.equal(all.status, 0, all.stderr);
    assert.equal(collector.requests.length, 1);
    const allPayload = parsePayload(collector.requests[0].body);
    assert.equal(allPayload.spans.length, 5);
    const roots = allPayload.spans.filter((span) => !span.parentSpanId);
    assert.equal(roots.length, 2);
    assert.notEqual(roots[0].traceId, roots[1].traceId);
    assert.equal(collector.requests[0].body.includes("first_prompt_recall"), true);
    for (const child of allPayload.spans.filter((span) => span.parentSpanId)) {
      assert.ok(roots.some((root) => root.traceId === child.traceId && root.spanId === child.parentSpanId));
    }

    collector.requests.length = 0;
    const limited = await runExample(f, ["--send", "--limit", "1", "--endpoint", collector.url()]);
    assert.equal(limited.status, 0, limited.stderr);
    assert.equal(collector.requests.length, 1);
    const limitedPayload = parsePayload(collector.requests[0].body);
    assert.equal(limitedPayload.spans.length, 2);
    assert.equal(collector.requests[0].body.includes("fossel.recall.get_context"), true);
    assert.equal(collector.requests[0].body.includes("startup_context"), false);
  } finally {
    await collector.close();
  }
});

test("no matching events exits successfully without network", async () => {
  const collector = await startCollector();
  try {
    const f = makeFixture();
    writeTraceFile(f, [
      baseEvent(f, {
        repo: f.otherRepoId,
        correlationId: "bbbbbbbbbbbb",
        stage: "startup_context",
        event: "SessionStart",
      }),
    ]);
    const before = readFileSync(f.traceFile);
    const result = await runExample(f, ["--send", "--endpoint", collector.url()]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(collector.requests.length, 0);
    assert.match(result.stdout, /No decision trace events matched/);
    assert.deepEqual(readFileSync(f.traceFile), before);

    rmSync(f.traceFile, { force: true });
    const missing = await runExample(f, ["--send", "--endpoint", collector.url()]);
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(collector.requests.length, 0);
    assert.match(missing.stdout, /No decision trace events matched/);
  } finally {
    await collector.close();
  }
});

test("retryable 503 responses are retried once with the same bounded payload", async () => {
  const collector = await startCollector((_req, res, index) => {
    if (index === 0) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end("{}");
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }
  });
  try {
    const f = makeFixture();
    writeTraceFile(f, [baseEvent(f)]);
    const before = readFileSync(f.traceFile);
    const result = await runExample(f, ["--send", "--endpoint", collector.url()]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /in 2 attempt\(s\)/);
    assert.equal(collector.requests.length, 2);
    assert.equal(collector.requests[0].body, collector.requests[1].body);
    assert.equal(parsePayload(collector.requests[1].body).spans.length, 2);
    assert.deepEqual(readFileSync(f.traceFile), before);
  } finally {
    await collector.close();
  }
});

test("throttling and repeated retryable failures stay bounded and honor a capped Retry-After", { timeout: 15_000 }, async () => {
  const collector = await startCollector((_req, res) => {
    res.writeHead(429, {
      "content-type": "application/json",
      "retry-after": "30",
      "x-response-secret": "RESPONSE_SECRET_HEADER",
    });
    res.end("RESPONSE_SECRET_BODY");
  });
  try {
    const f = makeFixture();
    writeTraceFile(f, [baseEvent(f)]);
    const before = readFileSync(f.traceFile);
    const result = await runExample(f, ["--send", "--endpoint", collector.url()]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /export failed after 2 attempt\(s\): HTTP 429/);
    assert.equal(result.stderr.includes("RESPONSE_SECRET_BODY"), false);
    assert.equal(result.stderr.includes("RESPONSE_SECRET_HEADER"), false);
    assert.equal(collector.requests.length, 2);
    assert.ok(result.elapsedMs >= 500, `retry waited only ${result.elapsedMs}ms`);
    assert.ok(result.elapsedMs < 5000, `Retry-After cap exceeded: ${result.elapsedMs}ms`);
    assert.deepEqual(readFileSync(f.traceFile), before);
  } finally {
    await collector.close();
  }
});

test("non-retryable errors fail on the first attempt and leave local traces unchanged", async () => {
  const collector = await startCollector((_req, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end("RESPONSE_SECRET_BODY");
  });
  try {
    const f = makeFixture();
    writeTraceFile(f, [baseEvent(f)]);
    const before = readFileSync(f.traceFile);
    const fakeDb = join(f.dir, "memory.db");
    writeFileSync(fakeDb, "RECALL_DB_SENTINEL");
    const result = await runExample(f, ["--send", "--endpoint", collector.url()], {
      FOSSEL_DB_PATH: fakeDb,
    });
    assert.equal(result.status, 1);
    assert.equal(collector.requests.length, 1);
    assert.match(result.stderr, /export failed after 1 attempt\(s\): HTTP 400/);
    assert.equal(result.stderr.includes("RESPONSE_SECRET_BODY"), false);
    assert.deepEqual(readFileSync(f.traceFile), before);
    assert.equal(readFileSync(fakeDb, "utf8"), "RECALL_DB_SENTINEL");
  } finally {
    await collector.close();
  }
});

test("connection failures exit non-zero without modifying local traces", async () => {
  const collector = await startCollector();
  const deadUrl = collector.url();
  await collector.close();
  const f = makeFixture();
  writeTraceFile(f, [baseEvent(f)]);
  const before = readFileSync(f.traceFile);
  const result = await runExample(f, ["--send", "--endpoint", deadUrl]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /export failed after 2 attempt\(s\): network error/);
  assert.deepEqual(readFileSync(f.traceFile), before);
});

test("invalid endpoints, headers and options are rejected before any network request", async () => {
  const collector = await startCollector();
  try {
    const f = makeFixture();
    writeTraceFile(f, [baseEvent(f)]);
    const before = readFileSync(f.traceFile);
    const cases: Array<{ args: string[]; env?: Record<string, string>; message: RegExp }> = [
      { args: ["--send"], message: /requires --endpoint|FOSSEL_TRACE_EXPORT_ENDPOINT/ },
      {
        args: ["--send", "--endpoint", `http://user:pass@127.0.0.1:1/v1/traces`],
        message: /must not include credentials/,
      },
      { args: ["--send", "--endpoint", "ftp://127.0.0.1/v1/traces"], message: /http or https/ },
      {
        args: ["--send", "--endpoint", collector.url()],
        env: { FOSSEL_TRACE_EXPORT_HEADERS: "{not json" },
        message: /JSON object/,
      },
      {
        args: ["--send", "--endpoint", collector.url()],
        env: { FOSSEL_TRACE_EXPORT_HEADERS: JSON.stringify({ "Content-Type": "text/plain" }) },
        message: /cannot set Content-Type/i,
      },
      { args: ["--limit", "0"], message: /--limit must be an integer/ },
      { args: ["--bogus"], message: /unknown option/ },
    ];
    for (const item of cases) {
      const result = await runExample(f, item.args, item.env ?? {});
      assert.equal(result.status, 2, `${item.args.join(" ")}: ${result.stderr}`);
      assert.match(result.stderr, item.message);
    }
    assert.equal(collector.requests.length, 0);
    assert.deepEqual(readFileSync(f.traceFile), before);
    assert.equal(existsSync(join(f.home, ".fossel", "traces", "events.jsonl")), false);
  } finally {
    await collector.close();
  }
});

test("help and documentation record opt-in, privacy limits, dependency review and offline/mock evidence", async () => {
  const f = makeFixture();
  const help = await runExample(f, ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  for (const needle of [
    "--send",
    "--endpoint",
    "--all",
    "--limit",
    "FOSSEL_TRACE_EXPORT_DISABLED",
    "no npm dependencies",
    "never logged",
  ]) {
    assert.ok(help.stdout.includes(needle), `help missing ${needle}`);
  }

  const doc = readFileSync(DOC, "utf8");
  for (const needle of [
    "/api/public/otel/v1/traces",
    "/v1/traces",
    "x-langfuse-ingestion-version",
    "langfuse-project-id",
    "HTTP/JSON",
    "gRPC",
    "root span",
    "FOSSEL_TRACE_EXPORT_DISABLED=1",
    "--send",
    "Zero npm dependencies",
    "No live Langfuse",
    "offline/mock",
    "privacy",
    "Privacy limits",
    "Limitations",
  ]) {
    assert.ok(doc.includes(needle), `docs missing ${needle}`);
  }

  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  assert.ok(readme.includes("examples/otel-langfuse-trace-export.md"));
  assert.ok(readme.includes("OpenTelemetry and Langfuse trace export example (optional)"));

  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    version: string;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.equal(pkg.version, "3.4.0");
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    "@modelcontextprotocol/sdk",
    "better-sqlite3",
    "nanoid",
    "zod",
  ]);
  for (const name of [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)]) {
    assert.doesNotMatch(name, /langfuse|opentelemetry/i);
  }

  const source = readFileSync(SCRIPT, "utf8");
  const importSpecifiers = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map((match) => match[1]);
  assert.ok(importSpecifiers.length > 0);
  assert.equal(importSpecifiers.every((specifier) => specifier.startsWith("node:")), true, importSpecifiers.join(","));
});
