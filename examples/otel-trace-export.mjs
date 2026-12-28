#!/usr/bin/env node
/**
 * Optional OTLP/HTTP JSON exporter for Fossel's opt-in local decision traces.
 *
 * This file is an example, not part of Fossel's runtime or dependency tree. It
 * uses only Node.js built-ins (Node.js 20+ for global fetch and AbortSignal).
 *
 * Default behavior is a local dry run: it reads the local trace JSONL, rebuilds
 * allowlisted diagnostic fields and prints a summary. No network request is
 * made unless you pass `--send` and an explicit endpoint. Set
 * FOSSEL_TRACE_EXPORT_DISABLED=1 to refuse sending even with `--send`.
 *
 * Privacy: trace events are rebuilt from a strict field/code allowlist. Raw
 * prompts, memory text, transcripts, filesystem paths, credentials and stable
 * memory ids are never read into the exported payload. Local trace ids and the
 * hashed repository id are only used as hash inputs for OTLP trace/span ids;
 * they are not sent as attributes. Request headers and response bodies are
 * never logged.
 *
 * See examples/otel-langfuse-trace-export.md for commands, supported OTLP and
 * Langfuse APIs, privacy limits and limitations.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_READ_BYTES = 512 * 1024;
const RETENTION_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_EXPORT_LIMIT = 200;
const MAX_EXPORT_EVENTS = 500;
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5000;
const MAX_ATTEMPTS = 2;
const BASE_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 1000;
const TRACE_ID_RE = /^[0-9a-f]{12}$/;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RETRYABLE_STATUS = new Set([408, 429, 502, 503, 504]);
const RESERVED_HEADERS = new Set([
  "content-type",
  "content-length",
  "host",
  "connection",
  "transfer-encoding",
  "upgrade",
]);

// Mirrors the allowlists in src/lib/decision-traces.ts. Keep in sync when core
// trace codes change; unknown values are dropped rather than forwarded.
const CLIENTS = new Set(["claude", "codex", "cursor", "kiro", "pi", "unknown", "mcp"]);

const STAGES_BY_KIND = {
  recall: new Set([
    "startup_context",
    "first_prompt_recall",
    "later_prompt_recall",
    "cursor_prompt_recall",
    "cursor_prompt_queue",
    "get_context",
  ]),
  capture: new Set(["proposal_capture", "handoff_capture"]),
  policy: new Set(["write_policy"]),
};

const OUTCOMES_BY_KIND = {
  recall: new Set(["emitted", "not_emitted", "skipped", "no_candidates", "tool_error", "queued", "failed"]),
  capture: new Set(["stored", "existing", "skipped", "rejected", "failed", "saved"]),
  policy: new Set(["direct", "reviewed", "read_only", "invalid"]),
};

const REASONS_BY_KIND = {
  recall: new Set([
    "non_substantive_prompt",
    "topic_recall_disabled",
    "rollback_anchor_unavailable",
    "state_save_failed",
    "bounded_empty",
    "no_candidates",
    "already_shown",
    "all_rejected",
    "tool_error",
    "rollback_anchor",
    "first_prompt",
    "later_prompt",
    "followup_pending",
    "insufficient_prompt_terms",
    "below_relevance_gate",
    "selection_limit",
  ]),
  capture: new Set([
    "write_policy_denied",
    "no_prepared_candidate",
    "queued_for_review",
    "already_queued",
    "duplicate_or_policy",
    "candidate_rejected",
    "storage_failure",
    "created",
    "handoff_exists",
    "skipped",
  ]),
  policy: new Set([
    "direct_writes_allowed",
    "direct_writes_refused",
    "all_writes_refused",
    "invalid_write_policy",
  ]),
};

const COUNT_KEYS = new Set([
  "pinned",
  "recent",
  "fts",
  "vector",
  "entity",
  "edge",
  "fused",
  "candidates",
  "retrieval_latency_ms",
  "query",
  "search_only",
  "tag_filter",
  "tags",
  "tag_match_and",
  "result_count",
  "limit",
  "eligible",
  "prompt_terms",
  "required_terms",
  "selected",
  "emitted",
  "filtered_shown",
  "truncated",
  "topic_recall",
  "fallback",
  "proposals_allowed",
  "handoff_allowed",
  "bookkeeping",
  "prompt_recall_done",
  "capture_reminders",
]);

const REJECTION_REASON_KEYS = new Set([
  "duplicate_row_id",
  "tag_filter",
  "duplicate_note",
  "selection_limit",
  "already_shown",
  "below_relevance_gate",
  "insufficient_prompt_terms",
]);

const EVENT_NAMES = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "sessionStart",
  "sessionEnd",
  "beforeSubmitPrompt",
  "afterAgentResponse",
  "afterAgentThought",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "subagentStart",
  "subagentStop",
  "preCompact",
  "stop",
  "session_start",
  "before_agent_start",
  "agent_before_settle",
  "agent_settled",
  "agent_start",
  "agent_end",
  "agentSpawn",
  "userPromptSubmit",
  "agentStop",
  "prompt_submit",
  "prompt_capture",
  "post_tool_use",
  "assistant_response",
  "other",
  "get_context",
]);

const DELIVERY_STATUSES = new Set(["not_applicable", "not_emitted", "emitted_unverified"]);

class UsageError extends Error {}

function usage() {
  return `Usage: node examples/otel-trace-export.mjs [options]

Reads Fossel's local decision trace JSONL (FOSSEL_TRACE_DIR or
~/.fossel/traces/events.jsonl) and prepares OTLP/HTTP JSON traces for the
current repository. The default is a local dry run with no network request.

Options:
  --send                  POST the bounded OTLP payload (explicit opt-in)
  --endpoint <url>        OTLP/HTTP traces URL (or FOSSEL_TRACE_EXPORT_ENDPOINT)
  --limit <n>             Export at most n recent events (1-500, default 200)
  --all                   Include every repository in the trace file
  --help                  Show this help

Environment:
  FOSSEL_TRACE_DIR                 Local trace directory override
  FOSSEL_TRACE_EXPORT_ENDPOINT     Trace endpoint URL (http/https, no credentials)
  FOSSEL_TRACE_EXPORT_HEADERS      JSON object of request headers, for example
                                   {"Authorization":"Bearer ..."}
  FOSSEL_TRACE_EXPORT_DISABLED=1   Refuse to send even when --send is passed

The exporter has no npm dependencies. Request headers and response bodies are
never logged. Only allowlisted trace codes, counts, latency and delivery status
are sent; raw prompts, memory text, paths, credentials and stable memory ids
are dropped.`;
}

function parseArgs(argv) {
  const options = {
    send: false,
    all: false,
    help: false,
    limit: DEFAULT_EXPORT_LIMIT,
    endpoint: (process.env.FOSSEL_TRACE_EXPORT_ENDPOINT ?? "").trim(),
  };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--send") options.send = true;
    else if (arg === "--all") options.all = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--endpoint") {
      options.endpoint = takeValue(i, "--endpoint").trim();
      i += 1;
    } else if (arg.startsWith("--endpoint=")) {
      options.endpoint = arg.slice("--endpoint=".length).trim();
    } else if (arg === "--limit") {
      options.limit = parseLimit(takeValue(i, "--limit"));
      i += 1;
    } else if (arg.startsWith("--limit=")) {
      options.limit = parseLimit(arg.slice("--limit=".length));
    } else {
      throw new UsageError(`unknown option: ${arg}`);
    }
  }
  return options;
}

function parseLimit(raw) {
  if (!/^\d+$/.test(raw)) throw new UsageError(`--limit must be an integer between 1 and ${MAX_EXPORT_EVENTS}`);
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EXPORT_EVENTS) {
    throw new UsageError(`--limit must be an integer between 1 and ${MAX_EXPORT_EVENTS}`);
  }
  return limit;
}

function parseEndpoint(raw) {
  if (!raw) throw new UsageError("--send requires --endpoint or FOSSEL_TRACE_EXPORT_ENDPOINT");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError("endpoint must be a valid http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UsageError("endpoint must use http or https");
  }
  if (url.username || url.password) {
    throw new UsageError("endpoint must not include credentials; pass secrets in FOSSEL_TRACE_EXPORT_HEADERS");
  }
  if (url.hash) throw new UsageError("endpoint must not include a URL fragment");
  return url;
}

function displayUrl(url) {
  return `${url.origin}${url.pathname}`;
}

function parseHeaders(raw) {
  if (!raw || !raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UsageError("FOSSEL_TRACE_EXPORT_HEADERS must be a JSON object of string header values");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UsageError("FOSSEL_TRACE_EXPORT_HEADERS must be a JSON object of string header values");
  }
  const headers = {};
  for (const [rawName, value] of Object.entries(parsed)) {
    const name = rawName.trim();
    if (!HEADER_NAME_RE.test(name)) {
      throw new UsageError("FOSSEL_TRACE_EXPORT_HEADERS contains an invalid header name");
    }
    if (RESERVED_HEADERS.has(name.toLowerCase())) {
      throw new UsageError(`FOSSEL_TRACE_EXPORT_HEADERS cannot set ${name}`);
    }
    if (typeof value !== "string" || /[\r\n]/.test(value)) {
      throw new UsageError(`FOSSEL_TRACE_EXPORT_HEADERS value for ${name} must be a single-line string`);
    }
    headers[name] = value;
  }
  return headers;
}

function traceExportDisabled() {
  const raw = (process.env.FOSSEL_TRACE_EXPORT_DISABLED ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function traceDir() {
  const override = (process.env.FOSSEL_TRACE_DIR ?? "").trim();
  return override || join(homedir(), ".fossel", "traces");
}

function repositoryRoot(cwd) {
  try {
    const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const root = result.status === 0 ? result.stdout.trim() : "";
    if (root && isAbsolute(root)) return root;
  } catch {
    // Fall back to the current directory for non-Git workspaces.
  }
  return cwd;
}

function traceRepoId(cwd) {
  let root = cwd;
  try {
    root = repositoryRoot(cwd);
  } catch {
    root = cwd;
  }
  return createHash("sha256")
    .update(`fossel-decision-trace-repo:v1\u0000${root}`)
    .digest("hex")
    .slice(0, 12);
}

function readTraceLines(path) {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) return [];
    const readBytes = Math.min(stat.size, MAX_READ_BYTES);
    const start = stat.size - readBytes;
    const buffer = Buffer.alloc(readBytes);
    const fd = openSync(path, "r");
    try {
      let filled = 0;
      while (filled < readBytes) {
        const read = readSync(fd, buffer, filled, readBytes - filled, start + filled);
        if (read <= 0) break;
        filled += read;
      }
      let text = buffer.subarray(0, filled).toString("utf8");
      if (start > 0) {
        const newline = text.indexOf("\n");
        text = newline >= 0 ? text.slice(newline + 1) : "";
      }
      return text.split("\n").filter((line) => line.trim().length > 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
}

function safeCode(value, allowed) {
  return typeof value === "string" && allowed.has(value) ? value : undefined;
}

function sanitizeCounts(value, allowedKeys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (!allowedKeys.has(key)) continue;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) continue;
    out[key] = raw;
    count += 1;
    if (count >= 24) break;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Rebuild one event from the local trace allowlist. selectedIds, emittedIds,
 * rejectedIds and every unknown field are dropped: they are never needed for
 * aggregate diagnostics and can contain stable memory identifiers.
 */
function sanitizeEvent(raw, now) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.version !== 1) return null;
  if (
    typeof raw.id !== "string" ||
    !TRACE_ID_RE.test(raw.id) ||
    typeof raw.correlationId !== "string" ||
    !TRACE_ID_RE.test(raw.correlationId) ||
    typeof raw.repo !== "string" ||
    !TRACE_ID_RE.test(raw.repo) ||
    typeof raw.at !== "number" ||
    !Number.isSafeInteger(raw.at) ||
    raw.at < 0
  ) {
    return null;
  }
  const cutoff = now - RETENTION_SECONDS;
  if (raw.at < cutoff || raw.at > now + 300) return null;
  if (raw.kind !== "recall" && raw.kind !== "capture" && raw.kind !== "policy") return null;
  const kind = raw.kind;
  const stage = safeCode(raw.stage, STAGES_BY_KIND[kind]);
  const outcome = safeCode(raw.outcome, OUTCOMES_BY_KIND[kind]);
  if (!stage || !outcome) return null;

  const event = {
    id: raw.id,
    at: raw.at,
    correlationId: raw.correlationId,
    repo: raw.repo,
    kind,
    stage,
    outcome,
  };
  const reason = safeCode(raw.reason, REASONS_BY_KIND[kind]);
  if (reason) event.reason = reason;
  if (typeof raw.client === "string" && CLIENTS.has(raw.client)) event.client = raw.client;
  const eventName = safeCode(raw.event, EVENT_NAMES);
  if (eventName) event.event = eventName;
  if (typeof raw.latencyMs === "number" && Number.isFinite(raw.latencyMs) && raw.latencyMs >= 0) {
    event.latencyMs = Math.min(Math.round(raw.latencyMs), 86_400_000);
  }
  const counts = sanitizeCounts(raw.counts, COUNT_KEYS);
  if (counts) event.counts = counts;
  const rejectionReasons = sanitizeCounts(raw.rejectionReasons, REJECTION_REASON_KEYS);
  if (rejectionReasons) event.rejectionReasons = rejectionReasons;
  const delivery = raw.delivery;
  if (delivery && typeof delivery === "object" && !Array.isArray(delivery)) {
    const status = delivery.status;
    if (DELIVERY_STATUSES.has(status)) {
      event.delivery = { status, clientDeliveryObserved: false };
    }
  }
  return event;
}

function loadEvents(path, options) {
  const events = [];
  for (const line of readTraceLines(path)) {
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const event = sanitizeEvent(raw, options.now);
    if (!event) continue;
    if (options.repoId && event.repo !== options.repoId) continue;
    events.push(event);
  }
  return events.slice(-options.limit);
}

function shaId(prefix, parts, length) {
  const hash = createHash("sha256");
  hash.update(prefix);
  for (const part of parts) {
    hash.update("\u0000");
    hash.update(part);
  }
  return hash.digest("hex").slice(0, length);
}

function attrString(key, value) {
  return { key, value: { stringValue: String(value) } };
}

function attrInt(key, value) {
  return { key, value: { intValue: String(value) } };
}

function attrBool(key, value) {
  return { key, value: { boolValue: Boolean(value) } };
}

function eventSpan(event, traceId, rootSpanId) {
  const start = BigInt(event.at) * 1_000_000_000n;
  const end = start + BigInt(event.latencyMs ?? 0) * 1_000_000n;
  const attributes = [
    attrInt("fossel.schema_version", 1),
    attrString("fossel.kind", event.kind),
    attrString("fossel.stage", event.stage),
    attrString("fossel.outcome", event.outcome),
  ];
  if (event.reason) attributes.push(attrString("fossel.reason", event.reason));
  if (event.client) attributes.push(attrString("fossel.client", event.client));
  if (event.event) attributes.push(attrString("fossel.event", event.event));
  if (event.latencyMs !== undefined) attributes.push(attrInt("fossel.latency_ms", event.latencyMs));
  if (event.delivery) {
    attributes.push(attrString("fossel.delivery.status", event.delivery.status));
    attributes.push(attrBool("fossel.delivery.client_delivery_observed", false));
  }
  for (const [key, value] of Object.entries(event.counts ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    attributes.push(attrInt(`fossel.count.${key}`, value));
  }
  for (const [key, value] of Object.entries(event.rejectionReasons ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    attributes.push(attrInt(`fossel.rejection_reason.${key}`, value));
  }
  return {
    traceId,
    spanId: shaId("fossel-otel-span:v1", ["event", event.repo, event.id], 16),
    parentSpanId: rootSpanId,
    name: `fossel.${event.kind}.${event.stage}`,
    kind: 1,
    startTimeUnixNano: start.toString(),
    endTimeUnixNano: end.toString(),
    attributes,
  };
}

export function buildOtlpPayload(events) {
  const groups = new Map();
  for (const event of events) {
    const key = `${event.repo}:${event.correlationId}`;
    let group = groups.get(key);
    if (!group) {
      group = { repo: event.repo, correlationId: event.correlationId, events: [] };
      groups.set(key, group);
    }
    group.events.push(event);
  }
  const ordered = [...groups.values()].sort((a, b) => {
    const aStart = a.events.reduce((min, event) => Math.min(min, event.at), Infinity);
    const bStart = b.events.reduce((min, event) => Math.min(min, event.at), Infinity);
    if (aStart !== bStart) return aStart - bStart;
    return `${a.repo}:${a.correlationId}`.localeCompare(`${b.repo}:${b.correlationId}`);
  });
  const spans = [];
  for (const group of ordered) {
    const traceId = shaId("fossel-otel-trace:v1", [group.repo, group.correlationId], 32);
    const rootSpanId = shaId("fossel-otel-span:v1", ["root", group.repo, group.correlationId], 16);
    const children = group.events.map((event) => eventSpan(event, traceId, rootSpanId));
    let start = null;
    let end = null;
    for (const child of children) {
      const childStart = BigInt(child.startTimeUnixNano);
      const childEnd = BigInt(child.endTimeUnixNano);
      if (start === null || childStart < start) start = childStart;
      if (end === null || childEnd > end) end = childEnd;
    }
    const safeStart = start ?? 0n;
    const safeEnd = end !== null && end > safeStart ? end : safeStart;
    spans.push({
      traceId,
      spanId: rootSpanId,
      name: "fossel.decision_trace",
      kind: 1,
      startTimeUnixNano: safeStart.toString(),
      endTimeUnixNano: safeEnd.toString(),
      attributes: [
        attrInt("fossel.schema_version", 1),
        attrString("fossel.span_role", "correlation_root"),
        attrInt("fossel.event_count", group.events.length),
      ],
    });
    spans.push(...children);
  }
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [attrString("service.name", "fossel")],
        },
        scopeSpans: [
          {
            scope: { name: "fossel.optional.otel-trace-export" },
            spans,
          },
        ],
      },
    ],
  };
}

function parseRetryAfter(value) {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendWithRetry(endpoint, headers, body) {
  let lastError = "network error";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          ...headers,
          "content-type": "application/json",
          accept: "application/json",
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      lastError = "network error";
      if (attempt < MAX_ATTEMPTS) {
        await sleep(BASE_RETRY_DELAY_MS * attempt);
        continue;
      }
      return { ok: false, attempts: attempt, error: lastError };
    }
    const status = response.status;
    try {
      await response.body?.cancel();
    } catch {
      // Response body is never logged; ignore cancellation failures.
    }
    if (status >= 200 && status < 300) {
      return { ok: true, attempts: attempt, status };
    }
    lastError = `HTTP ${status}`;
    if (!RETRYABLE_STATUS.has(status) || attempt >= MAX_ATTEMPTS) {
      return { ok: false, attempts: attempt, status, error: lastError };
    }
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    const wait =
      retryAfter !== undefined
        ? Math.max(0, Math.min(retryAfter, MAX_RETRY_DELAY_MS))
        : Math.min(BASE_RETRY_DELAY_MS * attempt, MAX_RETRY_DELAY_MS);
    await sleep(wait);
  }
  return { ok: false, attempts: MAX_ATTEMPTS, error: lastError };
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`otel-trace-export: ${error.message}`);
      return 2;
    }
    throw error;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }
  if (traceExportDisabled()) {
    console.log("Trace export is disabled by FOSSEL_TRACE_EXPORT_DISABLED; no request was sent.");
    return 0;
  }

  let endpoint = null;
  let headers = {};
  try {
    if (options.endpoint) endpoint = parseEndpoint(options.endpoint);
    headers = parseHeaders(process.env.FOSSEL_TRACE_EXPORT_HEADERS);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`otel-trace-export: ${error.message}`);
      return 2;
    }
    throw error;
  }

  const cwd = process.cwd();
  const repoId = traceRepoId(cwd);
  const filePath = join(traceDir(), "events.jsonl");
  const now = Math.floor(Date.now() / 1000);
  const events = loadEvents(filePath, {
    now,
    limit: options.limit,
    repoId: options.all ? undefined : repoId,
  });

  const scopeLabel = options.all ? "all repositories" : `current repository (${repoId})`;
  const headerCount = Object.keys(headers).length;

  if (!options.send) {
    console.log("Optional OTLP/HTTP trace export (dry run; no network request).");
    console.log(`Trace file: ${filePath}`);
    console.log(`Repository scope: ${scopeLabel}`);
    console.log(`Matched events: ${events.length} (limit ${options.limit})`);
    console.log(`Destination: ${endpoint ? displayUrl(endpoint) : "not configured"}`);
    console.log(`Headers: ${headerCount} configured (values hidden)`);
    console.log("No request was sent. Re-run with --send and an explicit endpoint to POST OTLP/HTTP JSON traces.");
    return 0;
  }

  try {
    endpoint = parseEndpoint(options.endpoint);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`otel-trace-export: ${error.message}`);
      return 2;
    }
    throw error;
  }
  if (events.length === 0) {
    console.log(`No decision trace events matched for ${scopeLabel}; nothing to send.`);
    return 0;
  }
  const payload = buildOtlpPayload(events);
  const spanCount = payload.resourceSpans[0].scopeSpans[0].spans.length;
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) {
    console.error("otel-trace-export: prepared OTLP payload exceeds the bounded request size; lower --limit.");
    return 1;
  }
  const result = await sendWithRetry(endpoint, headers, body);
  if (!result.ok) {
    console.error(`otel-trace-export: export failed after ${result.attempts} attempt(s): ${result.error}.`);
    return 1;
  }
  console.log(
    `Exported ${events.length} decision trace event(s) (${spanCount} span(s)) to ${displayUrl(endpoint)} in ${result.attempts} attempt(s).`,
  );
  return 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(process.argv[1]) === realpathSync(self);
  } catch {
    return resolve(process.argv[1]) === self;
  }
}

if (isMainModule()) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.error("otel-trace-export: unexpected failure");
      process.exitCode = 1;
    });
}
