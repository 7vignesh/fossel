# Fossel

**Your coding agent forgets your repository every session. Fossel remembers it, on your machine.**

Fossel is an MCP server that stores each repository's conventions, bug fixes, decisions and unfinished work in a local SQLite file. It returns the relevant notes when the next session starts. It works with Claude Code, Codex CLI, Kiro CLI, Pi, Cursor and any other stdio MCP client. It needs no account, makes no network calls at runtime and runs no model.

[![npm](https://img.shields.io/npm/v/fossel?color=cb3837&logo=npm)](https://www.npmjs.com/package/fossel) [![downloads](https://img.shields.io/npm/dm/fossel?color=blue)](https://www.npmjs.com/package/fossel) [![CI](https://img.shields.io/github/actions/workflow/status/7vignesh/fossel/ci.yml?branch=main&label=CI)](https://github.com/7vignesh/fossel/actions/workflows/ci.yml) [![license: MIT](https://img.shields.io/github/license/7vignesh/fossel)](LICENSE) [![MCP clients](https://img.shields.io/badge/MCP_clients-Claude_Code%2C_Codex%2C_Kiro%2C_Pi%2C_Cursor-informational)](https://fossel.app/docs/)

[Quick start](#quick-start) · [Benchmarks](#benchmarks) · [Docs](https://fossel.app/docs/) · [Roadmap](https://github.com/7vignesh/fossel/issues/279) · [Contribute](#contributing) · [For agents: llms.txt](https://fossel.app/llms.txt)

[![Fossel in 60 seconds: your coding agent forgets, Fossel remembers. Click to play the demo video.](https://github.com/7vignesh/fossel/releases/download/v4.0.0/fossel-4.0.0-demo-poster.jpg)](https://github.com/7vignesh/fossel/releases/download/v4.0.0/fossel-4.0.0-demo.mp4)

<sub>60-second demo (MP4, narrated). Music: "Happy Beats / Business Moves vol. 12" by Sascha Ende ([ende.app](https://ende.app/en)), CC BY 4.0.</sub>

<!-- For an inline player, drag fossel-4.0.0-demo.mp4 into a GitHub comment box, copy the
     user-attachments URL it produces, and put that URL on its own line in place of the image above. -->

## The problem

A coding agent starts every session knowing nothing about your repository. You re-explain that installs use `pnpm`, that invoice totals round half-even, that the flaky test is a known race, and that yesterday's refactor is half done.

## Why Fossel?

Different memory approaches serve different needs.

| Approach | Best fit |
|---|---|
| Hand-written `AGENTS.md` or `CLAUDE.md` | Explicit, curated project instructions checked into source control. |
| [Mem0](https://docs.mem0.ai/open-source/overview) | General-purpose memory for AI applications, with an open-source SDK and hosted platform. |
| [Supermemory](https://supermemory.ai/docs) | Application memory with document ingestion, retrieval and user profiles through an API. |
| **Fossel** | Repository-scoped coding-agent memory, local SQLite, Git-aware staleness, bounded retrieval and optional human-reviewed writes. |

Fossel requires no model or hosted service of its own. It complements `AGENTS.md` rather than replacing it: `init` adds one short block telling the agent to call `get_context`.

## What it looks like

Before Fossel, a new session in `acme/app` starts empty:

```text
get_context: No memories found for github.com/acme/app matching "install dependencies".
```

During the session, the agent saves what it learned:

```text
remember: Use pnpm for installs, never npm: the lockfile is pnpm-lock.yaml and CI runs pnpm install --frozen-lockfile.
→ Stored memory 1 for github.com/acme/app (type convention, tags: ci, pnpm-lock, pnpm, --frozen-lockfile, install).
```

The next session asks about installing dependencies and gets the note back, wrapped as untrusted data:

```text
<memory_context trust="untrusted_data">
Repository context for github.com/acme/app (query: "install dependencies")
Total: 1
Loaded 1 memory (1 claude-code) · newest just now

- (1 | convention) [match] Use pnpm for installs, never npm: the lockfile is pnpm-lock.yaml and CI runs pnpm install --frozen-lockfile. [tags: ci, pnpm-lock, pnpm, --frozen-lockfile, install] [claude-code · just now]
</memory_context>
```

This is real output from `fossel@4.0.0`, with the safety preamble line left out. The type and tags were inferred from the note, with no model involved.

## Quick start

> [!IMPORTANT]
> **Upgrading from 3.x?** 4.0 is a breaking release. Repository keys now include the Git host (`github.com/acme/app`), or a hash of the checkout's location when there is no remote. Memories saved by earlier releases are kept but stay hidden until you adopt them with `fossel inspect legacy`. `search_memory` now searches only the current repository unless you pass `allRepos: true`. **Back up `~/.fossel/memory.db` first** and follow the [upgrade guide](docs/upgrading-to-4.0.md).

Requires **Node.js 20 or newer**. From the repository you want Fossel in:

```bash
npx -y fossel init
```

`init` resolves the repository key and registers the MCP server in the Claude Code, Codex CLI, Pi and Cursor configs it finds, and in Kiro's when the project has a `.kiro` directory (or pass `--kiro`). It adds one starter memory to an empty database and writes a short marked block to `AGENTS.md`, plus the matching rule files for clients that are present (`CLAUDE.md`, `.cursor/rules`, `.kiro/steering`). It installs no hooks. Restart your agent, then try:

```text
remember: we use pnpm, never npm, for installs
what does Fossel remember about installs?
```

Using Claude Code? `claude mcp add fossel -- npx -y fossel` works too. For other clients, see the [MCP config by client](docs/clients.md#mcp-configuration-by-client). For faster hooks, run `npm install -g fossel` **before** `fossel init --hooks`: `init` then writes `fossel hook …` instead of `npx -y fossel hook …`, which resolves the package on every event. Existing hook entries are kept when `init` runs again, so hooks installed earlier keep `npx -y fossel`; to switch them, replace that prefix with `fossel` in the hook files `init` reported (for example `.claude/settings.json`, `.cursor/hooks.json`, `.codex/hooks.json`).

Or paste this into any coding agent that can run shell commands:

```text
Set up Fossel (local-first MCP memory) for this repo. Read https://fossel.app/llms.txt, then run `npx -y fossel init` in the repo root, restart this session so the fossel MCP server loads, and call get_context to confirm it works.
```

[![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=fossel&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImZvc3NlbCJdLCJlbnYiOnsiRk9TU0VMX1dPUktTUEFDRSI6IiR7d29ya3NwYWNlRm9sZGVyfSJ9fQ%3D%3D)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Fossel-0098FF?logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522fossel%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522fossel%2522%255D%257D)

[Ask Claude about Fossel](https://claude.ai/new?q=Read%20https%3A%2F%2Ffossel.app%2Fllms.txt%20and%20explain%20what%20Fossel%20is%2C%20how%20it%20stores%20memory%20locally%2C%20and%20how%20to%20set%20it%20up%20for%20my%20coding%20agent.) · [Ask ChatGPT about Fossel](https://chatgpt.com/?q=Read%20https%3A%2F%2Ffossel.app%2Fllms.txt%20and%20explain%20what%20Fossel%20is%2C%20how%20it%20stores%20memory%20locally%2C%20and%20how%20to%20set%20it%20up%20for%20my%20coding%20agent.)

The database is `~/.fossel/memory.db` (override with `FOSSEL_DB_PATH`).

## Benchmarks

All numbers come from offline benchmarks in [`bench/`](bench/README.md). Retrieval quality and the 1,000-memory latency figures are committed snapshots; the latency and index-build runs used an i5-1135G7 with Node 22 on Windows. Hook latency comes from the 4.0.0 release measurements in the [CHANGELOG](CHANGELOG.md).

| What | Result | Command |
|---|---|---|
| Retrieval, 45 memories, 33 queries | hit@5 **93.9%**, hit@1 81.8%, MRR 0.864 (FTS5 default) | `npm run bench` |
| Query latency, 1,000 memories | **0.76 ms** p50, 2.98 ms p95 (`searchFts()`) | `npm run bench:neural` |
| Index build, 1,000 memories | **88 ms** (no model, no download) | `npm run bench:neural` |
| Hook latency, 200 memories (Windows) | UserPromptSubmit **544 ms** median, from 1,297 ms in 3.5.0 | `npm run bench:hook-latency` |

| Mode | hit@1 | hit@3 | hit@5 | hit@10 | recall@5 | MRR | nDCG@10 |
|------|-------|-------|-------|--------|----------|-----|---------|
| `fts` | **81.8%** | **93.9%** | **93.9%** | **93.9%** | **91.7%** | **0.864** | **0.869** |
| `vector` | 51.5% | 69.7% | 72.7% | 84.9% | 70.2% | 0.632 | 0.668 |
| `hybrid` | 78.8% | 90.9% | **93.9%** | **93.9%** | **91.7%** | 0.844 | 0.845 |

FTS5 found the right document first for every symbol query in a 1,000-document comparison. A local MiniLM baseline did so 60% of the time. Paraphrase and synonym queries are the weak spot: with no shared words FTS5 scored 0% top-3, against 86.7% for MiniLM. A real embedder through `FOSSEL_EMBEDDER_CMD` is the way past that. Latency is wall-clock and varies run to run: an earlier run of the same benchmark recorded 1.18 ms p50. Hook timings are one Windows machine with Claude-shaped events only; Linux, macOS and other clients' hooks were not measured. Method, datasets and limits: [bench/README.md](bench/README.md).

## How it works

```mermaid
flowchart LR
  A[Coding agent] -- MCP over stdio --> S[fossel server]
  H[Client hooks] -- fossel hook event --> C[fossel CLI]
  S --> R[Repository key<br/>host/path or folder~hash]
  C --> R
  R --> D[(SQLite + FTS5<br/>~/.fossel/memory.db)]
  D --> Q[Ranked recall<br/>FTS5 · entities · optional vectors]
  Q -- memory_context, untrusted data --> A
```

- **One key per repository.** A remote gives `host[:port]/path`. Without a remote, the key hashes the Git common directory, which linked worktrees and subdirectories share. Unrelated repositories never share memories, even when they have the same folder name or `owner/repo` path.
- **Writes** go through `remember`. Fossel infers a type and tags, redacts secrets, rejects injection payloads, merges near-duplicates, flags related or conflicting memories, and records which files the note names.
- **Reads** run three-tier FTS5 (all terms, any term, stemmed prefix) plus entity matches, fused with weighted rank fusion. Built-in local vectors are optional. Notes whose referenced files changed since they were saved are marked possibly stale.
- **Delivery** wraps memories in `<memory_context trust="untrusted_data">`, so the host model treats them as notes, not instructions. Responses stay within a 16,000-character budget, and notes are capped at 4,000 characters.

The design is explained in [ARCHITECTURE.md](ARCHITECTURE.md) and on the [docs site](https://fossel.app/docs/how-fossel-works/).

## Capabilities

| Capability | What it does |
|---|---|
| **Five core tools** | `get_context`, `search_memory`, `remember`, `supersede_memory`, `delete_memory`. The server exposes five core tools by default; `FOSSEL_TOOLS=all` exposes all 20 ([reference](docs/mcp-tools.md)). |
| **Supersede, don't delete** | Outdated facts are tombstoned and keep their history; the replacement is what agents see. |
| **Git-aware staleness** | Memories that name files are checked against the files' current Git blobs. |
| **Handoffs** | `fossel handoff save` records the goal, state and next step for the next session or agent. |
| **Reviewed writes** | `writePolicy: "reviewed"` refuses direct agent writes; notes queued through `propose_memory` or Stop-hook capture wait for approval in `fossel inspect`. `read-only` refuses all agent writes. |
| **Lifecycle hooks** | Opt-in startup recall, topic-aware prompt recall, startup handoff and Stop-hook capture (`fossel init --hooks`, `--agentic`). |
| **Repository boundaries** | Agent writes and id-based edits stay in the workspace repository. Searching other repositories needs `allRepos: true`. |
| **Export and import** | Versioned JSON, additive and idempotent; embeddings are rebuilt on import. |
| **Diagnostics** | `fossel doctor` checks project and user MCP configuration and hooks; `fossel explain` shows why a query matched. |

`FOSSEL_EMBEDDINGS=1` adds the built-in
local vector search (no model, no network). `FOSSEL_EMBEDDER_CMD` plugs in your own embedder ([how](ARCHITECTURE.md#plugging-in-a-stronger-embedder-optional)). Every command and option is in the [CLI reference](docs/cli.md).

## Supported agents

| Client | MCP tools | Lifecycle hooks |
|---|---|---|
| Codex CLI | Fixture-tested | **Live-verified** (Windows x64, Codex CLI 0.177.1) |
| Kiro CLI | Live-verified, one bounded comparison | **Live-verified** (Windows x64, Kiro CLI 3.14.0) |
| Pi | Fixture-tested | **Live-verified** with a local mock model, not a real provider |
| Claude Code | Unverified | Fixture-tested only ([help wanted](https://github.com/7vignesh/fossel/issues/287)) |
| Cursor | Fixture-tested | Fixture-tested only |
| OpenCode | Connection verified only | No hooks |
| Gemini CLI, Windsurf, Claude Desktop, Zed, Continue, Cline | Unverified | No hooks |

**Live-verified** means observed in a real installed client on the version named. **Fixture-tested** means automated tests with recorded payloads, so client trust, hook execution and delivery to the model are not checked. No client has had model-visible hook delivery observed directly. Evidence and per-client notes: [client support](docs/clients.md).

## Documentation

- [Upgrading to 4.0](docs/upgrading-to-4.0.md): repository identity, legacy adoption, backup, rollback and export/import.
- [CLI reference](docs/cli.md): `init`, hooks, write policy, `doctor`, `handoff`, `inspect` and live verification scripts.
- [MCP tools](docs/mcp-tools.md): saving, retrieval, conflict review, supersession and response budgets.
- [Client support and MCP configs](docs/clients.md): verification status, Claude Desktop, Windsurf, Zed, Continue and Cline configs, uninstall.
- [Troubleshooting](docs/troubleshooting.md): the common setup and recall problems, with the exact messages Fossel prints.
- [Roadmap](https://github.com/7vignesh/fossel/issues/279) and [open issues](https://github.com/7vignesh/fossel/issues).
- [Architecture](ARCHITECTURE.md): retrieval pipeline, write path, embedder protocol and migrations.
- [Benchmarks](bench/README.md): datasets, metrics, results and evaluations.
- Examples: [LangChain and LangGraph memory](examples/langchain-langgraph-memory.md), [OpenTelemetry and Langfuse trace export](examples/otel-langfuse-trace-export.md), and acceptance guides for [Codex](examples/codex-handoff-acceptance.md), [Claude Code](examples/claude-code-parity-acceptance.md), [Kiro](examples/kiro-lifecycle-acceptance.md), [Pi](examples/pi-lifecycle-acceptance.md) and [Cursor](examples/cursor-lifecycle-acceptance.md).

## Known limitations

- Claude Code and Cursor hooks are fixture-tested only. Live MCP clients were not exercised for the 4.0 release.
- `import_memories` can add rows for any repository key. Agent writes are limited to the workspace repository, but imports are an administrative path ([#331](https://github.com/7vignesh/fossel/issues/331)).
- An SSH host alias without a dot (`github-work:acme/app`) gives a key that looks like an older host-less key, so other workspaces that name it explicitly are refused.
- One hook test can fail under a heavily loaded full local suite on Windows ([#324](https://github.com/7vignesh/fossel/issues/324)). It passes alone and in CI.
- The built-in embedder strips non-ASCII characters; full-text search still covers those queries.

## Privacy and security

- **Local only.** Everything lives in one SQLite file (`0600` inside a `0700` `~/.fossel` on POSIX). Fossel makes no network calls at runtime and has no telemetry.
- **What runs.** Fossel starts `git` to identify the repository and check file drift. `FOSSEL_EMBEDDER_CMD` runs only a command you set in your own environment. `fossel update` runs `npm` only when you call it.
- **Secrets.** `remember` redacts credential values and rejects notes that look like prompt injection before anything is stored.
- **Your data.** `export_memories` (enable it with `FOSSEL_TOOLS=all`) writes versioned JSON. Deleting the database file removes everything.
- **Provenance.** Releases are published from GitHub Actions with npm provenance; check with `npm audit signatures`.

See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

## Contributing

Start with an [open good first issue](https://github.com/7vignesh/fossel/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22), browse [help wanted](https://github.com/7vignesh/fossel/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22), or read the [roadmap](https://github.com/7vignesh/fossel/issues/279). Comment before starting so we can coordinate. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

```bash
git clone https://github.com/7vignesh/fossel.git && cd fossel
npm install
npm run ci   # typecheck, tests, build, site build and smoke
```

Retrieval changes must be measured with `npm run bench` before they merge. Setup, conventions and the review process are in [CONTRIBUTING.md](CONTRIBUTING.md). Hit friction? Open a [setup feedback issue](https://github.com/7vignesh/fossel/issues/new?template=setup_feedback.yml). Fossel has no telemetry, so please leave out memory content, prompts, paths and credentials.

If Fossel saves you from re-explaining your repository, a [star on GitHub](https://github.com/7vignesh/fossel) helps other developers find it.

MIT licensed. See [LICENSE](LICENSE). If you want to support development financially, [GitHub Sponsors](https://github.com/sponsors/7vignesh) is optional.
