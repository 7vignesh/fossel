# OpenTelemetry and Langfuse diagnostic trace export example (optional)

Optional, dependency-free example that reads Fossel's opt-in local decision
traces and prepares OTLP/HTTP JSON traces for a collector or Langfuse. Fossel
itself stays local-first: this file lives outside the package dependency tree,
makes no network request by default, and never changes core recall or MCP
contracts.

## Files

- [`otel-trace-export.mjs`](otel-trace-export.mjs) — standalone Node.js CLI
  that reads the local trace JSONL, rebuilds allowlisted diagnostic fields and
  optionally POSTs an OTLP/HTTP JSON trace payload to a destination you choose.
- This document — supported APIs, commands, privacy limits and evidence limits.

The file has no external imports beyond Node.js built-ins and can be copied on
its own.

## Supported APIs (verified against official docs on 2026-12-28)

- **OTLP/HTTP 1.12.0** ([specification](https://opentelemetry.io/docs/specs/otlp/)):
  OTLP/HTTP JSON uses `POST` with `Content-Type: application/json`, default trace
  path `/v1/traces`, `ExportTraceServiceRequest` with
  `resourceSpans[].scopeSpans[].spans[]`, hex-encoded `traceId` and `spanId`
  (not base64), integer enum values, and decimal strings for 64-bit integer and
  timestamp fields. `HTTP 200` is full success. Retryable statuses are
  `408`, `429`, `502`, `503`, `504`; `400` is non-retryable. `Retry-After`
  (seconds or HTTP-date) is honored for throttling.
- **Langfuse OpenTelemetry ingestion**
  ([docs](https://langfuse.com/integrations/native/opentelemetry)):
  traces are accepted on `/api/public/otel` (OTLP base) and
  `/api/public/otel/v1/traces` (signal-specific trace endpoint); OTLP/HTTP with
  `HTTP/JSON` and `HTTP/protobuf` is supported, `gRPC` is not. Authentication
  uses your secret key as a Bearer token plus the project ID header:
  `Authorization: Bearer sk-lf-...`, `langfuse-project-id: <project-id>`, and
  `x-langfuse-ingestion-version: 4` for real-time v4 ingestion. Langfuse
  requires a root span in each trace; its local endpoint
  `http://localhost:3000/api/public/otel` requires Langfuse v3.22.0 or newer.
- The example targets OTLP **traces** over HTTP/JSON only. It does not export
  logs, metrics or profiles, and does not require or install a Langfuse or
  OpenTelemetry SDK.

## Dependency review and requirements

- **Node.js 20 or newer.** Uses only `node:crypto`, `node:child_process`,
  `node:fs`, `node:os`, `node:path`, `node:url`, global `fetch` and
  `AbortSignal.timeout`.
- **Zero npm dependencies.** No Langfuse SDK, OpenTelemetry SDK or collector
  package is required. `package.json` dependencies are unchanged; nothing was
  added to core runtime.
- **No cloud account required.** You can point the example at a local mock
  collector or a local OTLP/HTTP endpoint. Tests use an in-process mock
  collector bound to `127.0.0.1`.

## Enable local traces first

The exporter reads only the local opt-in decision traces at
`~/.fossel/traces/events.jsonl` (directory override: `FOSSEL_TRACE_DIR`) and
never opens the memory database. Enable local traces for the repository whose
diagnostics you want to inspect:

```bash
npx -y fossel init --decision-traces
npx -y fossel traces show
```

This is the repository-scoped `"decisionTraces": true` opt-in in
`.fossel/config.json`. Local traces stay local until you explicitly run the
exporter with `--send`.

## Dry run (default, no network)

From the repository whose traces you want to review:

```bash
node examples/otel-trace-export.mjs
```

The dry run reads at most the recent 200 in-window events for the current
repository (scoped with the same hashed repository id as `fossel traces`)
within the 7-day retention window, prints counts and the destination summary
if configured, and sends nothing. Use `--all` to include every repository in
the trace file, or `--limit 1..500` to bound the event count. Without `--send`
the script never calls `fetch`, even if an endpoint environment variable is
set.

## Local mock collector or OTLP endpoint

A standard OTLP/HTTP receiver listens on port 4318 by default; an explicit
traces URL is required, for example:

```bash
FOSSEL_TRACE_EXPORT_ENDPOINT="http://127.0.0.1:4318/v1/traces" \
  node examples/otel-trace-export.mjs --send
```

The endpoint must be an `http` or `https` URL and must not contain embedded
credentials. Pass secrets only through `FOSSEL_TRACE_EXPORT_HEADERS` as a JSON
object of single-line string values:

```bash
export FOSSEL_TRACE_EXPORT_ENDPOINT="http://127.0.0.1:4160/api/public/otel/v1/traces"
export FOSSEL_TRACE_EXPORT_HEADERS='{"Authorization":"Bearer local-token"}'
node examples/otel-trace-export.mjs --send
```

Header names and values are never printed, response bodies are discarded
without logging, redirects are disabled, and the displayed endpoint omits any
query string.

## Langfuse example

Set the endpoint and headers in your shell; do not paste real keys into files
you commit:

```bash
# EU cloud; use us./jp./hipaa. region hostnames as appropriate.
export FOSSEL_TRACE_EXPORT_ENDPOINT="https://cloud.langfuse.com/api/public/otel/v1/traces"
export FOSSEL_TRACE_EXPORT_HEADERS='{"Authorization":"Bearer sk-lf-...","langfuse-project-id":"<your-project-id>","x-langfuse-ingestion-version":"4"}'
node examples/otel-trace-export.mjs --send
```

For a local Langfuse deployment (v3.22.0 or newer):

```bash
export FOSSEL_TRACE_EXPORT_ENDPOINT="http://localhost:3000/api/public/otel/v1/traces"
export FOSSEL_TRACE_EXPORT_HEADERS='{"Authorization":"Bearer <local-secret-key>","langfuse-project-id":"<local-project-id>","x-langfuse-ingestion-version":"4"}'
node examples/otel-trace-export.mjs --send
```

`--send` is the explicit network opt-in. To refuse sending even when `--send`
is present, set `FOSSEL_TRACE_EXPORT_DISABLED=1`; the command exits 0 without
reading or sending trace data. `--endpoint` overrides
`FOSSEL_TRACE_EXPORT_ENDPOINT`.

## What is sent

The payload is one `ExportTraceServiceRequest`:

- Resource attribute `service.name = fossel` and scope name
  `fossel.optional.otel-trace-export`.
- One synthetic root span (`fossel.decision_trace`) per repository +
  correlation group, followed by one child span per trace event
  (`fossel.<kind>.<stage>`). Every trace has a root span, as Langfuse requires.
- OTLP trace/span IDs are derived with SHA-256 from local short-lived trace
  ids and the hashed repository id; those raw local ids and the repository
  hash are not sent as attributes or names.
- Child span attributes are rebuilt from an allowlist: `fossel.schema_version`,
  `fossel.kind`, `fossel.stage`, `fossel.outcome`, optional `fossel.reason`,
  `fossel.client`, `fossel.event`, `fossel.latency_ms`, delivery status with
  `fossel.delivery.client_delivery_observed = false`, allowlisted integer
  `fossel.count.*` values and allowlisted `fossel.rejection_reason.*` counts.
- `selectedIds`, `emittedIds`, `rejectedIds`, raw prompts, memory notes,
  transcripts, filesystem paths, credentials, unknown fields and unknown
  codes are dropped. Tampered or corrupt JSONL lines are ignored or rebuilt
  from the allowlist. Events outside the 7-day window are skipped.

## Privacy limits

The exporter never sends raw prompts, memory text, transcript content,
filesystem paths, credentials or stable memory identifiers (memory ids, raw
event/correlation ids, repository hash). It still sends metadata that can
reveal **activity patterns**: event timestamps, counts of candidates/results,
latency, stage/outcome/reason codes, client and lifecycle event names, delivery
status, and the fact that distinct traces came from distinct repository and
session groupings. Treat the destination as trusted to the same degree as
operational logs. The exporter is a one-shot read-only process: a failed or
slow export exits non-zero or bounds itself, never modifies the local trace
file, never opens the memory database and never runs in the recall path, so
recall is unaffected.

## Bounds and failure behavior

- Reads at most the last 512 KiB of the trace file and at most 500 events
  (default limit 200); the prepared JSON body is capped at 2 MiB.
- One POST per attempt, 5-second request timeout, at most 2 attempts total.
- Retries only `408`, `429`, `502`, `503`, `504` and connection failures;
  `400` and other `4xx`/`5xx` statuses fail on the first attempt. `Retry-After`
  is honored up to a 1-second cap; retries use a bounded 250 ms base backoff.
- Success (`2xx`) exits 0. Usage/configuration errors (bad endpoint, headers or
  options) exit 2 before any request. Export failure exits 1; there is no
  background queue or later automatic retry.

## Offline/mock smoke and evidence limits

Run the repository test suite's mock local collector tests:

```bash
npx tsx --test tests/otel-trace-export.test.ts
```

They spawn the example against a local `127.0.0.1` HTTP mock collector and
cover the OTLP/HTTP JSON payload shape, allowlisted fields and headers, dropped
private/tampered fields, default no-network behavior, `FOSSEL_TRACE_EXPORT_DISABLED=1`,
repository scoping and `--all`, timeout/retry/backpressure bounds,
non-retryable failures, unchanged local trace files and docs checks. No real
Langfuse account, cloud endpoint, OTel Collector or live backend is contacted.

**Evidence limits.** All verification here is offline/mock fixture evidence.
No live Langfuse cloud or self-hosted Langfuse ingestion was run in this
environment, and no live OpenTelemetry Collector or backend was contacted. The
payload follows the documented OTLP/HTTP JSON mapping and the documented
Langfuse Bearer/project-ID headers and root-span requirement, but downstream
Langfuse UI mapping, retention, sampling or vendor-specific acceptance beyond
those documented APIs was not exercised. Verify with your own destination
before relying on it operationally.

## Limitations

- **Diagnostic metadata only.** This is not conversation capture or audit
  logging; it forwards codes, counts, latency and delivery status from local
  traces and deliberately omits memory content and identifiers.
- **One-shot, not a daemon.** There is no continuous tailing, queue, checkpoint
  or deduplication state. Re-running after an export sends matching events
  again, and the collector may store duplicate spans; a failed run is not
  retried later automatically.
- **OTLP traces over HTTP/JSON only.** No protobuf, gRPC, logs, metrics,
  profiles or OpenTelemetry SDK baggage/sampling behavior is implemented.
- **Vendor-neutral payload.** The example does not set `langfuse.*` attributes.
  Langfuse maps the root span name and generic span/resource attributes into
  its data model per its documentation; trace-level filtering features that
  require `langfuse.*` attributes are not configured here.
- **User-controlled destination.** The node process needs outbound network
  access, a reachable endpoint and any required headers. Proxy, TLS/custom CA
  and retry policy beyond the documented bounds are left to Node.js and your
  environment.
- **Fossel core unchanged.** No MCP tool, CLI command, database schema or
  recall path imports this example; the package remains local-first with no
  mandatory telemetry or exporter dependency.

## References

- [OTLP Specification 1.12.0](https://opentelemetry.io/docs/specs/otlp/)
- [Langfuse: OpenTelemetry (OTEL) for LLM Observability](https://langfuse.com/integrations/native/opentelemetry)
- [Fossel opt-in local decision traces](../../README.md#opt-in-local-decision-traces-fossel-init---decision-traces)
