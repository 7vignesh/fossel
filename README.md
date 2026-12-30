# Fossel

**Local-first MCP memory for every repo you work on.** Store conventions, bug fixes, reviewer patterns, and decisions in **SQLite on your machine** (with FTS5 search). Serves **Claude Code**, **Codex CLI**, **Kiro CLI**, **Pi**, **Cursor**, **Claude Desktop** and other **stdio MCP** clients; how much of each has been checked differs, see [Client support and status](#client-support-and-status). **No accounts, no cloud.**

[![npm](https://img.shields.io/npm/v/fossel?color=cb3837&logo=npm)](https://www.npmjs.com/package/fossel) [![downloads](https://img.shields.io/npm/dm/fossel?color=blue)](https://www.npmjs.com/package/fossel) [![CI](https://img.shields.io/github/actions/workflow/status/7vignesh/fossel/ci.yml?branch=main&label=CI)](https://github.com/7vignesh/fossel/actions/workflows/ci.yml) [![license: MIT](https://img.shields.io/github/license/7vignesh/fossel)](LICENSE) [![MCP clients](https://img.shields.io/badge/MCP_clients-Claude_Code%2C_Codex%2C_Pi%2C_Cursor-informational)](https://fossel.app/docs/)

Docs: [fossel.app/docs](https://fossel.app/docs/) · For agents: [fossel.app/llms.txt](https://fossel.app/llms.txt)

**Measured, not claimed** (committed benchmarks in [`bench/`](bench/), reproducible offline):

| What | Result | Command |
|---|---|---|
| Retrieval, 45 memories, 33 queries | hit@5 **93.9%**, hit@1 81.8%, MRR 0.864 (FTS5 default) | `npm run bench` |
| Query latency, 1,000 memories | **0.76 ms** p50, 2.98 ms p95 (`searchFts()`) | `npm run bench:neural` |
| Index build, 1,000 memories | **88 ms** (no model, no download) | `npm run bench:neural` |

The weak spot is paraphrase and synonym queries; see [Benchmarks](#benchmarks). Latency is wall-clock on one machine (i5-1135G7, Node 22) and varies run to run: the committed run plus two re-runs on current main gave 0.59 to 1.91 ms p50 and 67 to 137 ms index build.

[![Install in Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/install-mcp?name=fossel&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImZvc3NlbCJdLCJlbnYiOnsiRk9TU0VMX1dPUktTUEFDRSI6IiR7d29ya3NwYWNlRm9sZGVyfSJ9fQ%3D%3D)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_Fossel-0098FF?logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522fossel%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522fossel%2522%255D%257D)

[Ask Claude about Fossel](https://claude.ai/new?q=Read%20https%3A%2F%2Ffossel.app%2Fllms.txt%20and%20explain%20what%20Fossel%20is%2C%20how%20it%20stores%20memory%20locally%2C%20and%20how%20to%20set%20it%20up%20for%20my%20coding%20agent.) · [Ask ChatGPT about Fossel](https://chatgpt.com/?q=Read%20https%3A%2F%2Ffossel.app%2Fllms.txt%20and%20explain%20what%20Fossel%20is%2C%20how%20it%20stores%20memory%20locally%2C%20and%20how%20to%20set%20it%20up%20for%20my%20coding%20agent.)

---

## One-prompt setup

Paste this into Claude Code, Codex CLI, Cursor, Pi or another coding agent that can run shell commands and use MCP servers, from the repo you want Fossel in:

```text
Set up Fossel (local-first MCP memory) for this repo. Read https://fossel.app/llms.txt, then run `npx -y fossel init` in the repo root, restart this session so the fossel MCP server loads, and call get_context to confirm it works.
```

The badges above install the same server entry (`npx -y fossel`) in one click. They go through https redirects because GitHub strips app links; the underlying deep links are `cursor://anysphere.cursor-deeplink/mcp/install` and `vscode:mcp/install` (see `scripts/install-links.mjs`).

---

## Quick start (~2 minutes)

Requires **Node.js 20 or newer** (`engines.node` in `package.json`).

1. **Onboard** (prints copy-paste MCP config + creates a sample memory):

   ```bash
   npx -y fossel init
   ```

2. **Add the JSON** from the output to **Cursor** (`~/.cursor/mcp.json`) or **Claude Desktop** MCP settings, then restart the app.

   **Using Claude Code?** Run `claude mcp add fossel -- npx -y fossel` instead of editing JSON.

3. **Run the server** (what the IDE launches; you can also run it manually for testing):

   ```bash
   npx -y fossel
   ```

4. In chat, say:

   ```
   remember: [anything about this repo]
   ```

   Then ask:

   ```
   what does Fossel remember about [topic]?
   ```

5. **Verify it works** — paste this in your AI chat:

   ```
   remember: Fossel is working in this repo
   ```

   Then immediately ask:

   ```
   what does Fossel remember?
   ```

   You should see your memory returned.

**Database path:** `~/.fossel/memory.db` (override with `FOSSEL_DB_PATH`).

**What `init` writes.** Plain `fossel init` resolves the repo key, adds one starter memory if the database is empty, writes a marked `<!-- fossel:start -->` block to `AGENTS.md` (plus rule files for clients it detects) and registers the MCP server in detected client configs (`--no-mcp` skips that). It installs no hooks, and hooks, `topicRecall`, `startupHandoff` and automatic capture stay off until you opt in (see [`fossel init`](#fossel-init)). Agent writes are allowed by default; the [repository write policy](#repository-write-policy) restricts them.

---

## Client support and status

Statuses come from evidence in this repository, not from what a client's docs promise:

- **Live-verified**: observed in a real installed client, on the version and platform named.
- **Fixture-tested**: only automated tests and recorded payload fixtures. Fossel's side is checked; client trust, hook execution and model-visible delivery are not.
- **Unverified**: no evidence beyond documentation.

| Client | MCP tools | Hook lifecycle (startup recall, `topicRecall`, `startupHandoff`) | Automatic proposal/handoff capture | Hooks released in | Evidence |
| --- | --- | --- | --- | --- | --- |
| Codex CLI | Fixture-tested | **Live-verified** (Windows x64, Codex CLI 0.177.1; Linux/macOS CI only) | **Live-verified** (same setup) | 3.4.0 | [`examples/codex-handoff-acceptance.md`](examples/codex-handoff-acceptance.md), CHANGELOG 3.4.0 |
| Claude Code | Unverified | Fixture-tested only | Fixture-tested only | 3.4.0 | [`examples/claude-code-parity-acceptance.md`](examples/claude-code-parity-acceptance.md); live acceptance is open and help wanted ([#287](https://github.com/7vignesh/fossel/issues/287)) |
| Kiro CLI | Live-verified (one bounded comparison: 1 of 2 manual attempts failed to load the tool) | **Live-verified** (Windows x64, Kiro CLI 3.14.0, headless) | Unsupported (Stop payload has no assistant text; use MCP `propose_memory` / `save_handoff`) | 3.5.0 (3.4.0: basic hooks) | [`examples/kiro-lifecycle-acceptance.md`](examples/kiro-lifecycle-acceptance.md), `tests/kiro-live.test.ts`, [`bench/live-matched-eval.md`](bench/live-matched-eval.md) |
| Pi | Fixture-tested | **Live-verified** against installed Pi 1.12.0 with a loopback mock model, not a real provider | **Live-verified** (same mock-model setup) | 3.5.0 | [`examples/pi-lifecycle-acceptance.md`](examples/pi-lifecycle-acceptance.md), `tests/pi-live.test.ts` |
| Cursor | Fixture-tested | Fixture-tested only; trust, execution and delivery unverified | Fixture-tested only | 3.5.0 (3.4.0: MCP tools and basic hooks) | [`examples/cursor-lifecycle-acceptance.md`](examples/cursor-lifecycle-acceptance.md) |
| OpenCode | Connection verified only (OpenCode 1.14.48 connected to the server; MCP tool execution not observed) | No hooks | No hooks | n/a | [site: OpenCode page](https://fossel.app/docs/opencode-windsurf/) |
| Gemini CLI, Windsurf, Claude Desktop, Zed, Continue, Cline, other stdio clients | Unverified (config follows each client's docs) | No hooks | No hooks | n/a | none |

No client has had model-visible hook delivery observed directly. Live runs show it only indirectly (the model followed a convention that existed only in the Fossel database), and `fossel doctor` checks configuration only. The Kiro comparison has one run per condition per task and is directional only. It does not support claims about accuracy, reliability or token savings.

### What is in each release

The current release is **3.5.0** (npm `latest`, tag `v3.5.0`); `npx -y fossel` installs it. New in 3.5.0, all opt-in or off by default:

- repository `writePolicy` (`reviewed`, `read-only`) for MCP tools and hooks
- Pi native extension (`fossel init --hooks --pi`, `--uninstall`)
- Kiro CLI lifecycle hooks and Kiro MCP registration
- Cursor lifecycle hooks (`sessionStart`, queued prompt recall, `afterAgentResponse` capture, bounded Stop reminders)
- capture-aware Stop reminders for read-only work and later tasks
- opt-in local decision traces (`fossel traces`, `--decision-traces`)

3.5.0 also makes `get_context` Git drift checks start 3 Git processes instead of up to 44, removes intermittent `database is locked` failures when several agents save notes at once, stops Windows trace writes from being dropped under contention, and registers Kiro MCP in a project only when it uses Kiro. See [CHANGELOG.md](CHANGELOG.md).

Already in 3.4.0: the five core tools and the optional `propose_memory`, `get_handoff` and `save_handoff`; `init --agentic`, `--topic-recall` and `--capture-proposals`; Codex and Claude Code hooks (startup recall, `topicRecall`, `startupHandoff`, Stop capture); basic Claude Code, Cursor and Kiro hooks; `fossel handoff`, `explain`, `update` and `inspect`. Run `fossel --version` to see which you have. Unreleased work on `main`, if any, is listed under Unreleased in the changelog; to try it, build from source (see [Development](#development-from-source)).

### Upgrade, uninstall and diagnose

- **Upgrade:** `fossel update`, then restart your agent. Rerun `fossel init` (with your `--hooks` flags) to refresh rules and hook files; existing entries are preserved and the database migrates on first start. See [`fossel update`](#fossel-update).
- **Uninstall:** remove the `fossel` server from your client's MCP config (Claude Code: `claude mcp remove fossel`); delete the marked `fossel:start`/`fossel:end` block from `AGENTS.md` and any rule files `init` reported; delete `.fossel/config.json`. For hooks, only the Pi extension has an uninstall command (`fossel init --hooks --pi --uninstall`, from 3.5.0); for Codex, Claude Code, Cursor and Kiro delete the Fossel handlers from the hook file `init` reported. Memories are not removed by any of this: delete `~/.fossel/memory.db` (or your `FOSSEL_DB_PATH` file) to erase them, which cannot be undone.
- **Diagnose:** `fossel doctor` (read-only; exits non-zero when it prints a warning; never runs hooks), `fossel doctor --fix` for the safe cleanups, `fossel stats`, `fossel explain "<query>"`. If the wrong repo is detected, set `FOSSEL_WORKSPACE`.

### Using several agents on one repo

All agents launch the same `npx -y fossel` server and the repo is identified from its git remote, so they share one memory (linked worktrees too). Put instructions in `AGENTS.md` (`init` writes one block that most clients read). To hand unfinished work to the next agent, run `fossel handoff save --goal "..." --state "..." --next "..."`; it is delivered at startup only where `startupHandoff` is on and that client's hook is trusted, otherwise use `get_handoff` (if enabled) or `fossel handoff show`. Review agent-proposed notes in `fossel inspect` before they are recalled, and check each client with `fossel doctor`.

### Feedback

Hit friction during setup or daily use? Open a [setup feedback issue](https://github.com/7vignesh/fossel/issues/new?template=setup_feedback.yml). The form asks for client, version, OS and a short `fossel doctor` summary. It is voluntary, Fossel has no telemetry, and you should not paste memory content, prompts, paths, repository names or credentials. The same information is on the [site](https://fossel.app/docs/client-support/).

---

## Benchmark: FTS5 vs a local dense model

1,000 synthetic developer docs, 15 symbol queries and 15 paraphrase queries ([details and limits](#retrieval-benchmarks--architectural-trade-offs)).

| System | Symbol top-1 | Paraphrase top-3 | Query p50 | Index build (1,000 docs) |
|---|---:|---:|---:|---:|
| Fossel (SQLite FTS5) | 100% | 0% | 0.76 ms | 88 ms |
| sqlite-vec + MiniLM | 60% | 86.7% | 15.4 ms (embedding + KNN) | 47.1 s |

Measured on Intel i5-1135G7 (neural wall-clock range across runs: 18.5–47.1 s index, 5.9–15.4 ms p50).

Reproduce: `npm run bench:neural`

---

## Why Fossel?

| You get | Details |
|--------|---------|
| **Local data** | SQLite + migrations; nothing leaves your disk unless you share it. |
| **Repo-scoped memory** | One canonical key per repo; aliases collapse automatically. |
| **Find anything** | FTS5 + entity matching + optional semantic search; pin what matters. |
| **Ambient capture** | Natural-language `remember`; dedupes near-duplicates on save. |
| **Conflict review** | Flags related memories on save so the agent can reconcile contradictions. |
| **Smart retrieval** | Entity-aware ranking, access frequency tiebreaker, git-staleness markers. |
| **Proactive maintenance** | `consolidate_memory` surfaces stale, redundant, and contradicted entries. |
| **Evolving schema** | Startup migrations keep upgrades safe for existing databases. |

For how retrieval actually works under the hood — three-tier FTS, local embeddings, and weighted rank fusion — see [ARCHITECTURE.md](ARCHITECTURE.md).

---

## Retrieval Benchmarks & Architectural Trade-Offs

Fossel's default search is SQLite FTS5 with BM25 ranking, run in three tiers (all terms, any term, stemmed prefix). Semantic search is opt-in. `npm run bench:neural` loads one 1,000-document corpus into three separate SQLite files and compares:

- **Fossel 3-tier FTS5**: `searchFts()` from `src/lib/fts.ts`, the search the server runs by default.
- **Fossel hybrid**: `fetchRepoContext()` with `FOSSEL_EMBEDDINGS=1`, which fuses FTS5 with the built-in feature-hashed vectors (256 dimensions, no model).
- **sqlite-vec + all-MiniLM-L6-v2**: a `vec0` cosine index over 384-dimension embeddings from `Xenova/all-MiniLM-L6-v2` (`pooling: 'mean', normalize: true`), computed with `@huggingface/transformers`. This is an external baseline that Fossel does not ship.

**Setup, index build and size**

| System | Cold start (ms) | Index build, 1,000 docs (ms) | DB size (KB) |
| --- | ---: | ---: | ---: |
| Fossel 3-tier FTS5 | 38.6 | 87.7 | 1136.0 |
| Fossel hybrid (FTS5 + hashed vectors) | 12.6 | 135.9 | 2552.0 |
| sqlite-vec + all-MiniLM-L6-v2 | 282.6 | 47072.5 | 1812.0 |

**Query latency** (5 untimed warmup queries, then 30 timed queries)

| System | Measured path | p50 (ms) | p95 (ms) |
| --- | ---: | ---: | ---: |
| Fossel 3-tier FTS5 | searchFts() | 0.764 | 2.978 |
| Fossel hybrid (FTS5 + hashed vectors) | fetchRepoContext() with hashed vectors | 10.863 | 17.831 |
| sqlite-vec + all-MiniLM-L6-v2 | vec0 KNN, query vector precomputed | 6.173 | 6.724 |
| sqlite-vec + all-MiniLM-L6-v2 | query embedding only | 9.016 | 15.837 |
| sqlite-vec + all-MiniLM-L6-v2 | query embedding + vec0 KNN | 15.406 | 22.263 |

**Recall** (15 symbol queries and 15 paraphrase queries, one relevant document each, so top-k recall equals hit@k)

| System | Symbol top-1 | Symbol top-3 | Paraphrase top-1 | Paraphrase top-3 |
| --- | ---: | ---: | ---: | ---: |
| Fossel 3-tier FTS5 | 100.0% | 100.0% | 0.0% | 0.0% |
| Fossel hybrid (FTS5 + hashed vectors) | 100.0% | 100.0% | 0.0% | 6.7% |
| sqlite-vec + all-MiniLM-L6-v2 | 60.0% | 73.3% | 66.7% | 86.7% |

Measured on an Intel Core i5-1135G7 (8 logical cores, 15.8 GB RAM), Windows 10.0.26300 x64, Node v22.21.1, SQLite 3.53.0, sqlite-vec v0.1.9, transformers.js 4.3.2. The raw output, including per-query ranks, is in [`bench/results/neural-compare.json`](bench/results/neural-compare.json). Reproduce with `npm run bench:neural`. It is not part of `npm run ci` because the first run downloads the model.

### What the numbers show

- **Identifier lookup favors FTS5.** The default search ranked the right document first for all 15 symbol queries (error codes such as `PGRST301`, function names, config keys, CLI flags). The dense baseline did so for 60.0%. Three of its misses ranked a sibling identifier (for example `PGRST302` beside `PGRST301`) above the target, the failure to expect from an embedding model on near-identical tokens.
- **Paraphrase favors dense embeddings.** With no shared vocabulary, FTS5 returned no relevant document in the top 3 for any of the 15 paraphrase queries. The dense baseline ranked the right document first for 66.7% and in the top 3 for 86.7%. The built-in hashed vectors do not close the gap: hybrid reached 6.7% top-3, which is one query.
- **No model, no download, no network.** Fossel's default path loads nothing: cold start was 38.6 ms (opening the file and running migrations) and the 1,000-document index took 87.7 ms. The dense baseline needs the 86.9 MB `all-MiniLM-L6-v2` model (stored outside the database file), downloaded on first use over the network. With the model already cached, its cold start was 282.6 ms (model load, first inference, creating the `vec0` table) and building the index took 47072.5 ms, almost all of it embedding the documents on CPU. The download time is not in these figures.
- **Query cost.** The default path had a 0.764 ms p50 (2.978 ms p95). The dense baseline spent 9.016 ms p50 embedding the query, then 6.173 ms p50 on the KNN search, for 15.406 ms p50 end to end. Sub-millisecond lookup describes the default FTS5 path at p50 only.
- **The hybrid path is not cheap.** `fetchRepoContext()` with hashed vectors took 10.863 ms p50. It does more than ranking (pinned and recent lookups, entity matching, an access-count write), and its vector leg scans every stored vector on each query.
- **Database size.** 1136.0 KB, 2552.0 KB and 1812.0 KB, all small. These are not like-for-like: the Fossel files carry the full Fossel schema, and the sqlite-vec file holds only a documents table and the vector table.

For a coding agent that mostly looks up symbols, error codes and file names, the default FTS5 path needs no model, no network and no startup cost, and it was the more accurate of the two on those queries. When a question is worded differently from the stored note, dense embeddings do better. Fossel can use them through the optional `FOSSEL_EMBEDDER_CMD` (see [Hybrid semantic search](#hybrid-semantic-search-optional)).

### Limits of this benchmark

- **The corpus is synthetic.** It is generated from templates plus 45 hand-written documents, and the symbol/paraphrase split is deliberate. Each symbol query is a verbatim substring of its target, so a perfect FTS5 score on that half is expected by construction. Paraphrase targets share no content words with their queries by construction, so FTS5 cannot match them lexically. Neither half predicts accuracy on a real repository's memories.
- **The query set is small.** Each query is worth 6.7 points of recall within its half, and p95 over 30 samples is the 29th-fastest.
- **The dataset was revised after the first run.** The first version gave every paraphrase query a decoy that reused the query's own words. All three systems, the dense one included, ranked those decoys first, so paraphrase top-1 was 0.0% for every system and told nothing. The 15 paraphrase decoys were replaced with generic documents. The change was made after seeing results and it raises the dense baseline's paraphrase score. The sibling-identifier decoys on the symbol queries were kept.
- **One machine, one recorded run.** Latency is wall-clock and varies. An earlier run on the same dataset measured `searchFts()` at 1.181 ms p50, against 0.764 ms in the recorded run.
- **Dense search is measured alone.** The baseline is not fused with BM25, and Fossel was not run with an external embedder, which is the configuration that combines both. This benchmark does not measure that combination.

---

## Simple mode (recommended)

Two tools cover the 80% case. Neither needs you to specify `type` or `tags`.

### `remember` — save a memory

Just send a sentence. Fossel infers the memory type, generates tags, resolves the repo, and merges near-duplicates into the existing row.

For several durable facts in one task, pass a batch. Each item can carry its own `type`, `tags`, `infer`, and `supersedes_id`; the response is one compact line per item with its id:

```json
{
  "notes": [
    { "note": "JWT moved to httpOnly cookies.", "supersedes_id": 12 },
    "CI runs on GitHub Actions."
  ]
}
```

Notes containing private keys or high-confidence token patterns (for example `ghp_...` or `AKIA...`) are rejected without echoing the secret.

> **You:** Remember: JWT lives in localStorage and 401 redirects to /login.
>
> **Agent calls** `remember({ note: "JWT lives in localStorage and 401 redirects to /login." })`
>
> **Fossel:** Stored as `convention` with tags `jwt, auth, login` for `7vignesh/fossel`.

### `get_context` — pull repo context

Pinned first, then recent, then FTS matches if you pass a `query`. Default limit of 8 is tuned for LLM context injection.

> **You:** What does Fossel remember about auth here?
>
> **Agent calls** `get_context({ query: "auth" })`
>
> **Fossel:** returns a markdown block ready to drop into the system prompt.

That's it for daily use. The repo is detected from your `cwd` automatically.

### Conflict review on save

When you save a note that *relates to but does not duplicate* an existing
memory, `remember` appends a short notice listing the related memories — and
flags ones that look like they may be contradicted or superseded (e.g. you say
you *no longer* use something). The new memory is always stored; the notice is
advisory so your AI assistant can decide whether to replace the old memory
(`supersede_memory`) or, for a mistaken entry, remove it (`delete_memory`).

> **You:** Remember: JWT no longer lives in localStorage; we moved it to httpOnly cookies.
>
> **Fossel:** Stored memory 3 …
> Related existing memories: #2 may contradict/supersede (0.50).
> If one is outdated, call supersede_memory with id=<old> and superseded_by=3; use delete_memory only for a mistaken entry.

This keeps memory from silently accumulating contradictions over time. Fossel
stays dependency-free: it surfaces the candidates and lets the MCP client's own
model make the judgment, rather than embedding an LLM in the server.

The same result is also saved as an edge between the two memories: `contradicts`
for a flagged one, `relates_to` otherwise. `supersede_memory` with
`superseded_by` saves a `supersedes` edge. Deleting a memory ends its edges
rather than removing them, so the record that B replaced A survives after A is
deleted. At retrieval time, a strong keyword hit pulls in its live neighbours
one hop out, so a fix or a related decision surfaces alongside the memory that
matched. Following a `supersedes` edge from a live memory contributes nothing,
because the superseded memory is tombstoned and filtered out.

### Temporal grounding

Relative dates rot: "fixed it last week" is useless six months later. When you
save a note, Fossel resolves common relative-date phrases to absolute dates and
appends them to the stored note, so the memory stays meaningful over time.

> **You:** Remember: migrated the cron scheduler to a queue last week.
>
> **Stored as:** "migrated the cron scheduler to a queue last week (last week = 2026-06-19)"

It handles `yesterday`/`today`/`tomorrow`, `last`/`next week`/`month`,
`N days/weeks/months ago`, and `in N days/weeks/months`. Vague phrases
("recently", "soon") are left untouched rather than guessed at. No dependency.

### Git-aware staleness

Temporal grounding for *code*. When a memory mentions a source file, Fossel
records that file's git blob sha at write time. On retrieval, if the file has
changed since — whether committed or sitting uncommitted in your working tree —
the memory is flagged:

> **You:** what does Fossel remember about auth?
>
> **Fossel:**
> - (12) Auth is enforced in `middleware.ts` before every route. ⚠ may be stale: middleware.ts changed since this was written

The memory is never auto-deleted or auto-edited — the marker is advisory, so
your AI assistant can decide whether the note still holds after reading the
current file. This is the same "flag it, let the model judge" pattern as conflict
review.

It fails safe end to end: outside a git repo, without git installed, or for a
file that isn't tracked, Fossel simply records no reference and shows no marker —
the feature is invisible until it has something real to say.

### Fact supersession (`supersede_memory`)

When a memory becomes outdated, use `supersede_memory` instead of deleting it.
The memory stops surfacing in live retrieval but the row and its history are
preserved - this is the Zep invalidate-never-delete pattern. Optionally point at
the memory that replaces it:

```json
{ "id": 2, "superseded_by": 5, "reason": "Moved JWT to httpOnly cookies" }
```

The superseded memory keeps its changelog in `metadata_json` so you can trace
what was believed when. Use `delete_memory` only when a fact was entered by
mistake; use `supersede_memory` when it was true but is no longer.

### Export / import

Your data is yours. Export everything Fossel knows as a portable JSON file:

```json
{ "repo": "github.com/7vignesh/fossel" }
```

The envelope contains memories (including superseded ones), repo aliases, and
the edges between memories (including ended ones).
Embeddings are deliberately excluded - they are re-derived on import so the
file stays small and model-agnostic.

`import_memories` is additive and idempotent: it uses `INSERT OR IGNORE` on the
source id, so re-importing the same file is a no-op and never clobbers existing
rows. There is no replace mode; to wipe, delete the database file.

### Agent rules and hooks on `fossel init`

`fossel init` writes a marked block (`<!-- fossel:start -->` … `<!-- fossel:end -->`, under 15 lines) to `AGENTS.md` (created when absent), the single rule source that Codex, Cursor, Pi and most other agents read. When `CLAUDE.md` already exists, it gets a one-line `@AGENTS.md` import inside the same markers instead of a second copy (nothing is added if it already imports `AGENTS.md`). Detected client rule files also get the block: `.cursor/rules/fossel.md`, `.kiro/steering/fossel.md`, plus the legacy `.windsurfrules`, `.clinerules` and `.rules` files.

`init` also registers the stdio MCP server with every harness it detects on the machine (`--no-mcp` skips this). Project configs by default, user-level ones with `--global`:

| Harness | Project | `--global` |
| --- | --- | --- |
| Claude Code | `.mcp.json` | `~/.claude.json` |
| Codex CLI | `.codex/config.toml` | `~/.codex/config.toml` (or `$CODEX_HOME`) |
| Pi | `.pi/mcp.json` | `~/.pi/agent/mcp.json` (or `$PI_CODING_AGENT_DIR/mcp.json`) |
| Cursor | `.cursor/mcp.json` | `~/.cursor/mcp.json` |
| Kiro | `.kiro/settings/mcp.json` | `~/.kiro/settings/mcp.json` |

Project-level Kiro registration needs a project `.kiro` directory or an explicit `--kiro`; a user-level `~/.kiro` alone only counts with `--global`, so plain `init` never creates `.kiro/settings/mcp.json` in a repository that does not use Kiro. An existing `fossel` entry is never changed, other servers and settings are kept, and malformed files are skipped with a warning. On Windows, Claude Code and Codex entries use `cmd /c npx` because those clients spawn without a shell; Cursor, Pi and Kiro resolve `npx` shims themselves.

Re-running `init` replaces only the content between the markers. Everything outside the block is preserved, so the operation is idempotent and never clobbers your own instructions.

`fossel init --hooks` also installs the client hook configs:

- workspace: `.claude/settings.json`, `.cursor/hooks.json`, `.kiro/hooks/fossel.json`
- `--global`: `~/.claude/settings.json`, `~/.cursor/hooks.json`, `~/.kiro/hooks/fossel.json`
- `--claude`, `--cursor`, `--kiro` limit the install to those clients; without a filter, all three are written. Kiro uses the standalone v1 `.kiro/hooks/*.json` schema (workspace `.kiro/hooks/fossel.json`, CLI global `~/.kiro/hooks/fossel.json`).
- `--hooks --pi` opts into the generated Pi extension (`.pi/extensions/fossel.js`, or the agent-directory `extensions/fossel.js` with `--global`); `--uninstall` removes it. See [Opt-in Pi native extension](#opt-in-pi-native-extension).

Hooks use `fossel hook <event>` when `fossel` is on `PATH`, and fall back to `npx -y fossel hook <event>` with a warning otherwise. Hooks run on every prompt and at session start and stop, so their start-up time sits in the agent's critical path: `npx -y` resolves the package on each call (5.9 s per prompt was measured on Windows), while a global install (`npm install -g fossel`) runs the local binary directly. `npx` stays the fallback because it needs no install step; install globally before `fossel init --hooks` if hooks feel slow. `npm run bench:hook-latency` measures per-event latency on a fixed fixture. Cursor's file includes `"version": 1` and the six documented events (`sessionStart`, `beforeSubmitPrompt`, `postToolUse`, `postToolUseFailure`, `afterAgentResponse`, `stop`). Existing JSON and unrelated hooks are preserved; malformed JSON is skipped with a warning. The client filters require `--hooks`.

### High-quality fact extraction (`infer`)

For the best memories, have your AI assistant extract a single clean,
self-contained fact (resolving pronouns and vague references) before calling
`remember`, and pass an explicit `type`/`tags` with `infer: false` to store it
verbatim:

```json
{ "note": "Build artifacts are uploaded to the releases bucket.", "type": "convention", "tags": ["build", "release"], "infer": false }
```

This delegates extraction to the LLM the client already has — getting
high-quality, atomic facts without adding an LLM dependency to Fossel. Omit
`infer` (the default) to let Fossel's built-in heuristics infer type and tags.

### Zero-prompt usage in Cursor

Fossel exposes a static MCP resource at `fossel://context/current-repo`. Cursor and Claude Desktop list resources on session start, so Fossel's pinned + recent memories show up before you type anything. Clients that don't list resources can still call `get_context` from the agent's first turn — that's all the prompting needed.

### Entity-aware retrieval

When you save a memory, Fossel extracts named entities from the note — file
paths, packages, function names, services, class names, and ticket references —
and stores them in a side table. When you query, the same extraction runs on
your question and memories sharing entities with the query get a retrieval
boost via a third fusion leg (alongside FTS and vector search).

> **You:** what does Fossel remember about express?
>
> **Fossel:** boosts all memories mentioning `express` as an entity, even if
> the word "express" doesn't appear in the FTS match.

This is the same pattern Mem0 v3 uses for entity matching — adapted for code
memory where identifiers are the entities. No LLM, no spaCy, no model download.
Six entity kinds are extracted via regex heuristics: `file`, `package`,
`function`, `identifier`, `service`, `ticket`.

### Note size and response budgets

A memory note can be at most **4,000 characters** (JavaScript string length,
so an emoji counts as two). Every write path enforces it: `remember` (single
and batch), `store_context`, `update_memory`, `propose_memory`, hook proposal
capture, proposal revision and approval, and `import_memories`. An oversized
note is refused with an error naming the limit; a `remember` batch with any
oversized item saves nothing; import skips the oversized rows and reports
how many.

Why 4,000: it is the proposal limit Fossel already enforced and the size cap
topic recall already used for rollback notes. Real notes are far smaller (the
committed benchmark fixtures peak at 342 characters, p99 159), so the limit
only stops pasted logs and files.

Agent-facing retrieval responses have a **16,000-character budget**
(`get_context`, `search_memory`, `get_repo_context`, `summarize_repo_context`
and the startup resource); hooks keep their 9,000 / 2,500 budgets. Memories
are kept whole in ranking order until the next one would not fit; the rest are
dropped and counted in a closing `[Fossel: N more memories omitted ...]` line. Headers echo at most 200 characters of the query (the existing hook rule), and every response, notices included, ends at the budget with `[Fossel response truncated]` as a last resort.
16,000 fits four notes at the maximum size, and is about six times the
largest benchmark response (2,603 characters for 50 memories).

Rows stored before the limit existed are never deleted or rewritten. MCP
tools show at most 4,000 characters of such a note, ending in
`[note truncated: showing N of M characters; full text: fossel inspect show <id>]`;
hooks cut it at their own budget with `[Fossel context truncated]`. Neither
cut splits a surrogate pair. `fossel inspect show` and `export_memories` keep
the full text.

### Access tracking

Fossel tracks which memories are actually useful. Every time a memory is
delivered to you (via `get_context`, `search_memory`'s recent + pinned
fallback, or a hook), its `access_count` is incremented and
`last_accessed_at` is updated. Memories dropped by a response budget are not
counted. This data is used as a
tiebreaker in retrieval — between two equally-recent memories, the one that's
been useful before surfaces first.

Access data also powers the consolidation tool (below) which identifies
memories that were never retrieved and may be stale.

### Memory consolidation (`consolidate_memory`)

Over time, repos accumulate contradictions, near-duplicates, and forgotten
memories. `consolidate_memory` is a read-only analysis tool that surfaces
candidates for cleanup without modifying any data:

> **You:** run consolidate_memory for this repo
>
> **Fossel:** returns a markdown report listing:
> - 🕸️ **Stale**: never accessed, older than 90 days, not pinned
> - 🔁 **Redundant**: ≥70% similar to another memory
> - ⚠️ **Contradicted**: negation language overlapping with an existing fact
>
> Plus suggested actions for each (supersede, merge, delete).

This is Fossel's version of Letta's "sleep-time compute" — without the LLM.
The report is prompt-ready so your AI assistant can act on it immediately.
The tool never auto-edits or auto-deletes; it flags and the model judges.

---

## Advanced mode

Every original tool is still available for power users. By default the server exposes the five core tools (`get_context`, `search_memory`, `remember`, `supersede_memory`, `delete_memory`). Set `FOSSEL_TOOLS=all` in the MCP server's environment to expose all 20, or a selective list such as `FOSSEL_TOOLS=core,propose_memory` or `FOSSEL_TOOLS=core,get_handoff,save_handoff` to add only those tools to the five core tools. Tool exposure is independent of a repository's [write policy](#repository-write-policy): even with `FOSSEL_TOOLS=all`, a `reviewed` or `read-only` policy refuses prohibited writes at the tool layer.

| Tool | Purpose |
|------|---------|
| `remember` | Save a memory in natural language — auto-infers type, tags, and repo |
| `propose_memory` | Queue a pending memory proposal, or an explicit correction of an existing live memory with `supersedes_id`, for review in `fossel inspect` without saving it live (enable with `FOSSEL_TOOLS=core,propose_memory` or `FOSSEL_TOOLS=all`) |
| `get_handoff` | Read-only: the active [handoff](#fossel-handoff) (goal, current state, next step) saved with `fossel handoff save` for the workspace's repository (enable with `FOSSEL_TOOLS=core,get_handoff` or `FOSSEL_TOOLS=all`) |
| `save_handoff` | Explicitly save where an unfinished task left off: a new [handoff](#fossel-handoff) (goal, current state, next step) for the workspace's repository. Create-only; it never replaces or clears one (enable with `FOSSEL_TOOLS=core,save_handoff` or `FOSSEL_TOOLS=all`) |
| `store_context` | Store a memory in explicit form with `type`, `note`, and `tags` |
| `get_context` | Retrieve relevant memories, pinned first then recent |
| `search_memory` | FTS search in the current repository; `repo` for another one, `allRepos: true` to search every repository (memories from an earlier release that are not yet adopted are left out) |
| `pin_memory` / `unpin_memory` | Pin important memories to always appear first |
| `delete_memory` | Delete by id |
| `update_memory` | Edit an existing memory by id |
| `supersede_memory` | Tombstone a memory so it stops surfacing but the row survives |
| `export_memories` | Export all memories as a portable JSON envelope |
| `import_memories` | Import memories from a JSON envelope (additive, idempotent) |
| `dedupe_repo` | Merge near-duplicate memories |
| `consolidate_memory` | Surface stale, redundant, and contradicted memories for review |
| `summarize_repo_context` | Markdown summary — useful for PR descriptions |
| `get_repo_context` | Recent memories for a repo, grouped by memory type |
| `list_repos` | List every repo with stored memories and per-repo counts |
| `resolve_repo` | Return the canonical repo key, its readable label, aliases, and detected git remote |

### Memory types

`convention`, `bug_fix`, `reviewer_pattern`, `decision`, `issue`, `general`.

### Tool examples

`store_context` (explicit form):

```json
{
  "repo": "github.com/7vignesh/fossel",
  "type": "convention",
  "note": "Use pnpm workspaces for all package scripts.",
  "tags": ["pnpm", "workspaces"]
}
```

`pin_memory`:

```json
{ "id": 12 }
```

`summarize_repo_context`:

```json
{ "repo": "github.com/acme/storefront" }
```

```md
Fossel Context Summary: acme/storefront

📌 Pinned
- (12) Always run test matrix before merge.

Conventions
- (3) Use feature flags for UI experiments.

Bug Fixes
- (5) Fixed webhook retries by making queue idempotent.
```

`dedupe_repo` (dry run, then apply):

```json
{ "repo": "github.com/7vignesh/fossel", "apply": false }
{ "repo": "github.com/7vignesh/fossel", "apply": true, "threshold": 0.85 }
```

---

## Repo identity

Fossel resolves one key per repository, in this order:

1. `git remote get-url origin` → `host[:port]/path`, for example `github.com/acme/app`, `gitlab.com/group/sub/project` or `git.internal.example:2222/acme/app`. Separate clones of the same remote share memories. The same `owner/repo` on two hosts gets two keys.
2. No usable remote (none, a local path or `file://` remote, or a URL Fossel cannot read as a host and path) → `folder~<12 hex>`, a hash of the **physical repository**: the Git common directory inside Git (so every subdirectory and linked `git worktree` of one clone shares it), or the directory itself outside Git. This is the identity handoffs already use.

Spellings of one remote normalize to one key: HTTPS and HTTP, `git@host:path` and `ssh://`, `git+ssh://` and `git://`; credentials and user names are dropped, the host is lowercased, a scheme's default port (22, 80, 443, 9418) and a trailing `.git` are removed. A non-default port, the host itself and the case of the repository path are kept, because they can name different repositories. Paths with `..`, empty segments, query strings or control characters are not used as identities.

Two unrelated repositories that happen to share a folder name or an `owner/repo` path therefore get different keys. If Git cannot verify a checkout (Git missing, unsafe ownership), Fossel does not guess: MCP reads and writes report that the identity could not be verified, and hooks stay silent.

**Explicit `repo` arguments.** Host-qualified keys (`github.com/acme/app`) and `name~hash` keys are used as given. A name without a host (`acme/app`, `app`, `work-api`) means this workspace only when it equals the workspace's repository path, repository name or folder name, so `repo: "acme/app"` keeps working inside that checkout. Any other such name that holds older rows is refused (see below). Nothing is aliased by name similarity, and aliases that point at an older key are ignored.

**Moving or renaming a no-remote checkout** changes its key, exactly as it changes its handoff scope. Its memories stay under the old key and are recovered with `fossel inspect legacy adopt <old-key>`. Adding or changing a remote also changes the key (for example from `folder~hash` to `github.com/acme/app`, or from one host to another); adopt the old key the same way. A remote-based key is not affected by moves.

### Upgrading to 4.0: host-qualified keys (breaking)

Up to 3.5.0, a repository with a remote was keyed by its path alone (`acme/app`), so `github.com/acme/app`, `gitlab.com/acme/app` and a self-hosted `acme/app` shared one memory store, and repositories without a remote were keyed by folder name (`proj`). From 4.0 every remote key includes its host, **GitHub included**. A key written before 4.0 cannot say which host or checkout its rows came from, so Fossel never assigns it to one:

- Older rows are **kept, not moved, and not shown** to any repository or agent: no automatic alias, no fallback read. The first database open after upgrading records every existing key as legacy (migration 021); nothing is re-keyed or edited.
- `get_context` in a repository with no memories of its own adds a one-line, count-only notice when an older key matches it (its host-less path or its folder name). The notice never shows note text and does not claim which host the rows came from. `fossel init` and `fossel doctor` list the same keys.
- An agent that names an older key from another repository is refused; inside the matching checkout the name means the new key, never the old rows.

Upgrade procedure:

```text
cp ~/.fossel/memory.db ~/.fossel/memory.db.bak   # or run export_memories first
cd ~/code/app                                   # the checkout that owns the old rows
fossel inspect legacy                           # list keys with counts and kinds
fossel inspect legacy show acme/app             # read the notes (terminal only)
fossel inspect legacy adopt acme/app --dry-run  # preview into github.com/acme/app
fossel inspect legacy adopt acme/app            # confirm with y
```

If the same `owner/repo` existed on more than one host, the old key holds both repositories' memories: run `legacy show`, then adopt only the right rows from each checkout with `--ids`. The same commands recover older folder-name keys:

```text
fossel inspect legacy adopt proj --ids 1,4,9   # only some rows (a key that mixed two projects)
fossel inspect legacy adopt "My Project"       # quote a key that contains spaces
```

Run adoption from the repository that owns the rows. It is one transaction, re-keys rows in place (ids, history, pins, supersession, file references, embeddings, entities and relationships stay attached), does not edit note text, and records an `adopted` entry in each row's history. With `--ids`, a relationship between a moved and an unmoved memory is tombstoned, and the preview says so. Pending proposals move only with a whole-key adoption; a pending correction whose target was unchanged moves with its binding intact and can still be approved. Nothing is deduplicated; run `fossel compact` afterwards if needed. `fossel init` and `fossel doctor --fix` never merge keys: they only report other keys that share this repository's name.

**Rollback.** Before adopting, copy the database file or run `export_memories`. To undo an adoption, restore the copy, or run `fossel inspect legacy adopt <new-key>` from a checkout whose key is the old one. Downgrading to 3.5.0 reads untouched legacy rows as before, but not rows written or adopted under host-qualified or `folder~hash` keys; restore the pre-upgrade copy instead.

**Export/import.** Export version 4 lists the exported keys that are legacy (`legacy_keys`). Import never re-keys. Every key in an older (v1-v3) export was written before host-qualified keys, so its rows import as legacy and stay hidden until adopted. When that key already holds current memories in this database, its older rows are refused instead (the import reports how many): storing them there would show them as current. To recover them, import the file into an empty database and review them with `fossel inspect legacy`. Rows under a key no local repository resolves to (legacy keys, or `folder~hash` keys from another machine) stay unreachable until adopted; `fossel inspect legacy` lists them.

---

## Commands

```bash
npx -y fossel          # MCP server over stdio
npx -y fossel init     # onboarding + canonical key (reports same-name keys; never merges)
# add --hooks to install Claude/Cursor/Kiro hooks; --global for ~/
# add --hooks --pi to install the opt-in Pi native extension; --uninstall removes it
# add --capture-proposals to opt this repo into Codex/Claude/Pi proposal capture
# add --decision-traces to opt this repo into bounded local structured traces
# or --agentic to safely enable all repository agentic capabilities below
npx -y fossel doctor   # diagnose repo sprawl, duplicates, MCP config
npx -y fossel stats    # read-only summary of what Fossel holds for this repo
npx -y fossel compact  # remove exact duplicates, optimize the FTS index, VACUUM
npx -y fossel explain "how do we deploy"  # why a query matched, or missed
npx -y fossel handoff show  # the unfinished-task handoff for this repo (also save, clear)
npx -y fossel traces show  # bounded local decision traces for this repo (also clear)
npx -y fossel hook SessionStart  # client hook entry point (JSON on stdin)
npx -y fossel inspect  # browse, search, review proposals and delete memories in the terminal
```

### `fossel init`

Detects the canonical repo key, prints **Cursor** and **Claude Desktop** MCP snippets, reports other keys that share its name (it never merges them), and inserts a starter memory only when the database is empty.

#### Opt-in Codex hooks

```bash
fossel init --hooks --codex                  # project .codex/hooks.json
fossel init --hooks --codex --global         # user hooks.json
fossel init --hooks --codex --no-mcp         # hooks only, no MCP registration
fossel init --hooks --claude --codex         # additive hook-client filters
fossel init --capture-proposals              # opt this repo into pending proposal capture
fossel init --topic-recall                   # enable Claude Code/Codex topic recall in this repo
fossel init --decision-traces                # opt this repo into bounded local decision traces
fossel init --hooks --claude --topic-recall  # Claude Code hooks plus topic recall
fossel init --hooks --codex --topic-recall --capture-proposals  # Codex hooks, both opt-ins
fossel init --hooks --pi                     # opt-in Pi native extension (.pi/extensions/fossel.js)
fossel init --hooks --pi --global            # user Pi extension (agent dir extensions/)
fossel init --hooks --pi --uninstall         # clean removal of the generated Pi extension
```

Plain `init` installs no hooks, and unfiltered `--hooks` keeps the original Claude Code, Cursor and Kiro targets. `--codex` and `--pi` require `--hooks` and select hook files only: normal `init` still registers the Fossel MCP server in detected clients unless `--no-mcp` is supplied, and the hook/extension installers themselves never edit MCP config. Mixed client flags are additive; `--uninstall` is accepted only with `--hooks --pi` and removes just the generated Pi extension without database or guidance writes. Combine `--global --no-mcp` to install only user hooks. `--capture-proposals` is an explicit, repository-scoped capture opt-in: it writes or merges `captureProposals: true` in the repository-root `.fossel/config.json`, preserves unrelated keys, is idempotent, and leaves malformed, symlinked, non-regular, or merge-overflowing (>256 KiB) config untouched with a warning. `--topic-recall` uses the same safe writer to enable `topicRecall: true`, including from a repo subdirectory. Supplying both flags merges them in one atomic config update; unrelated keys and bytes on idempotent reruns are preserved, and a failed combined merge enables neither field. Plain `init` remains default-off and never clears existing opt-ins. Capture still needs Claude Code/Codex Stop hooks, the Pi `agent_before_settle` extension event or Cursor's `afterAgentResponse` hook; Kiro Stop hooks cannot capture assistant text automatically and receive bounded MCP-fallback reminders instead. Review queued proposals with `fossel inspect`. Topic recall works with Claude Code/Codex `UserPromptSubmit` hooks, the Pi `before_agent_start` extension event, the Kiro `UserPromptSubmit` hook and Cursor's `beforeSubmitPrompt`/`postToolUse`/`postToolUseFailure` sequence; use `fossel init --hooks --claude`, `--hooks --codex`, `--hooks --pi`, `--hooks --kiro` or `--hooks --cursor` from the repository root for the clients you use, review/trust the handlers in `/hooks`, Pi project trust, Kiro workspace trust or Cursor project hooks, then run `fossel doctor` for configuration diagnostics. Older Cursor installations must rerun `fossel init --hooks --cursor` (or `fossel init --hooks --cursor --global` for user hooks) to register the added `postToolUseFailure`, `afterAgentResponse` and `stop` events; existing hook files are not upgraded automatically.

#### Opt-in Pi native extension

```bash
fossel init --hooks --pi                     # project .pi/extensions/fossel.js
fossel init --hooks --pi --no-mcp            # extension only, no MCP registration
fossel init --hooks --pi --global            # user <agent-dir>/extensions/fossel.js
fossel init --hooks --pi --uninstall         # remove the generated extension
fossel init --hooks --pi --uninstall --global
```

`--pi` is opt-in and requires `--hooks`; unfiltered `--hooks` stays Claude Code/Cursor/Kiro only. The installer writes one self-contained JavaScript extension (`fossel.js`, no dependencies) that uses documented Pi lifecycle events and delegates every decision to `fossel hook pi:<event>` so write policies, strict capture markers, replay limits and recall bounds stay shared with the other clients:

- `session_start` → `pi:session_start`: startup repository recall, Git baseline and opt-in `startupHandoff`, delivered as a hidden `nextTurn` custom message. A fresh `startup`/`new`/`fork` session starts fresh; `resume`/`reload` with saved state stay silent.
- `before_agent_start` → `pi:before_agent_start`: first-prompt and opt-in `topicRecall` context, returned as a hidden custom message; substantive prompts advance the task boundary for capture reminders. Only `messageType: "user"` runs are eligible. Runs started by `pi.sendMessage(..., { triggerTurn: true })` (`messageType: "custom"`) are skipped and are not eligible for capture or reminders.
- `agent_start` / `agent_end` / `agent_settled`: documented low-level run boundaries. Each low-level run resets/records its current final assistant response from `agent_end.messages` (the documented messages from that run), and `agent_settled` clears in-memory run state. A user-started run with no current-run assistant response passes an empty assistant message and never falls back to historical context or an earlier task's response.
- `agent_before_settle` → `pi:agent_before_settle`: eligible user-started runs, including intentional Fossel reminder continuations (same run, `stop_hook_active`), evaluate opt-in `captureProposals`/`captureHandoffs` from strict top-level fenced blocks in the current run's final assistant message, plus bounded one-continuation Stop reminders (one per substantive task, max three per session). Custom-message-triggered runs do nothing. A requested continuation is tracked in memory; the next settle sends `stop_hook_active` so it captures silently and never loops.

Pi has no separate read-only/tool-use signal at settlement and skips `agent_before_settle` for aborted runs, so those cases stay quiet rather than guessing. No session files or transcripts are read, no prompts or context are persisted by Fossel, and the extension launches no background agent: each event runs one bounded `fossel hook` child process and fails open. Direct, reviewed and read-only write policies, human approval of pending proposals, create-only handoffs, repository isolation, deduplication and replay keys match the other clients. MCP tools remain the fallback for direct `remember`/`propose_memory`/`save_handoff` and explicit read tools; unsupported Pi lifecycle signals never force hooks.

**Install, trust and uninstall.** Project extensions in `.pi/extensions/` load only after Pi project trust is granted (`/trust`, `--approve`, or a saved decision); global extensions load from the Pi agent directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`) in every project. The Pi extension installer writes only the extension file, never edits Pi settings or `mcp.json`, and does not grant trust. Normal `fossel init` (without `--no-mcp`) can separately register the Fossel MCP server in detected Pi `mcp.json`; pass `--no-mcp` when only the extension should be installed. Rerunning is byte-identical; a pre-existing file without the generated Fossel marker, or a symlink/directory, is left untouched with a warning. `--uninstall` removes only a file carrying that marker, prunes empty Fossel-created project directories, leaves other extensions and MCP config alone, and exits before database, `AGENTS.md` or MCP work. `fossel doctor` lists project/user Pi extension status, checks the expected handlers, reports the Pi capability summary and warns about duplicate project+user registrations; configuration remains separate from trust or execution.

#### Kiro CLI lifecycle hooks

Kiro uses the standalone v1 hook contract shared by the Kiro IDE and Kiro CLI V3: `.kiro/hooks/fossel.json` for the workspace (installed by default with `fossel init --hooks`, or select it with `--hooks --kiro`) and `~/.kiro/hooks/fossel.json` with `--global`. Each file declares `SessionStart`, `UserPromptSubmit` and `Stop` command hooks calling `fossel hook kiro:<event>`; reruns preserve unrelated hooks and existing bytes. Kiro V3 loads workspace hooks only after workspace trust is granted; the installer never edits trust records.

Payloads were verified against installed Kiro CLI 3.14.0: `SessionStart` carries `session_id`, `hook_event_name` and `cwd`; `UserPromptSubmit` adds `prompt`; `Stop` carries `session_id`, `cwd`, `hook_event_name` and `running_jobs` only. Kiro's documented and observed `Stop` payload has **no assistant final message and no `stop_hook_active`**.

- **Startup recall and handoff recovery.** A fresh `SessionStart` returns bounded repository memory context and records the Stop Git baseline; with `"startupHandoff": true`, the active handoff is appended in its own untrusted frame. Kiro's documented `SessionStart` output is added to the agent context. Kiro CLI V3 headless can send the initial `UserPromptSubmit` before `SessionStart`: Fossel preserves that early prompt's recall/dedupe/task state, backfills the baseline on the late `SessionStart`, and delivers only the opted-in handoff there. Repeated `SessionStart` for a session with saved state stays silent; verified 3.14.0 resume (`--resume-id`) does not fire `SessionStart`, and the same session id keeps its state.
- **Topic recall.** Opt-in `topicRecall: true` applies the shared first-prompt relevance gate and later-prompt topic recall through `UserPromptSubmit` stdout, with session dedupe, repository isolation and bounded output. Default-off projects keep one-shot first-prompt recall.
- **Stop reminders and MCP fallback.** Default-off repositories keep the original one-shot Git-change reminder. With `captureProposals`/`captureHandoffs` enabled (and allowed by the write policy), Kiro gets content-free task tracking and the same bounded reminder schedule (one per substantive task, max three per session); atomic state claims prevent repeats without relying on `stop_hook_active`. Because Kiro's Stop payload lacks assistant text, **automatic fenced proposal/handoff capture is unsupported**: Fossel never reads transcripts, never invents assistant text, and never asks Kiro to emit blocks it cannot capture. The bounded reminder instead directs durable facts to the MCP `propose_memory`/`remember` tools and unfinished work to `save_handoff` when those optional MCP tools are available, or to the local `fossel` CLI; it explains an existing handoff is never replaced. Write policies, human review of proposals, create-only handoffs, repository isolation and fail-open behavior match the other clients. Kiro MCP registration (`.kiro/settings/mcp.json` / `~/.kiro/settings/mcp.json`) is the explicit fallback for recall, `propose_memory`, `save_handoff`, `get_handoff` and other MCP tools.
- **Limitations.** No automatic Stop fence capture, no `stop_hook_active`, no rollback anchor, and no transcript reads. Kiro CLI V3 loads workspace hooks/MCP config after trust; IDE surfaces share the standalone hook schema but were not separately live-tested in this round.

#### Opt-in local decision traces (`fossel init --decision-traces`)

```bash
fossel init --decision-traces
fossel traces show
fossel traces show --all --limit 100
fossel traces show --correlation 0123456789ab
fossel traces clear
```

`--decision-traces` explicitly opts this repository into bounded local structured diagnostics by writing `decisionTraces: true` in the repository-root `.fossel/config.json` with the same safe, atomic writer as the other opt-ins. It is **not** enabled by `--agentic`, plain `init` stays default-off, and rerunning is an idempotent no-op. Traces are local JSONL at `~/.fossel/traces/events.jsonl` (override the directory with `FOSSEL_TRACE_DIR`; override nothing to use the default). No hooks are required for traces, and nothing is sent over the network or to any telemetry/external service. Events carry only stage/outcome/reason codes, source and candidate counts, latency, short-lived correlation ids, hashed repository ids and safe local identifiers: raw prompts, memory content, transcripts, filesystem paths and credentials are never persisted. Retention is 7 days, bounded to 500 events, 256 KiB per file and 4 KiB per event; writes fail open silently, and concurrent writers serialize on a short lock. A recall event distinguishes selected context (`selectedIds`) and emitted output (`emittedIds`) from client delivery: `delivery` is `emitted_unverified` or `not_emitted` with `clientDeliveryObserved: false`, because Fossel cannot observe whether a client displayed the output. Capture and policy decisions are recorded with reason codes (for example `already_queued`, `write_policy_denied`). `fossel traces show` is read-only, repository-scoped by default, and supports `--all`, `--limit` (1–500, default 50) and `--correlation`; `fossel traces clear` removes this repository's traces and `--all` clears every repository. `fossel doctor` reports whether decision traces are enabled or default-off. Fossel itself still makes no network calls; an optional, dependency-free example can forward allowlisted trace metadata (codes, counts, latency and delivery status only) to a user-controlled OTLP/HTTP endpoint only when you explicitly pass `--send` (see [`examples/otel-langfuse-trace-export.md`](examples/otel-langfuse-trace-export.md)).

#### Agentic onboarding (`fossel init --agentic`)

One explicit flag enables the repository's existing working-memory capabilities in `.fossel/config.json`: `captureProposals: true`, `topicRecall: true`, `startupHandoff: true` and `captureHandoffs: true`. It reuses the same safe, atomic repository-config writer: unrelated keys and an existing `startupHandoffMaxAgeHours` freshness limit are preserved, rerunning is a byte-identical no-op, and malformed, symlinked, non-regular or oversized config is left unchanged with a warning. Plain `init` stays unchanged and default-off, and an existing `writePolicy` is preserved.

```bash
fossel init --agentic
fossel init --agentic --hooks --claude --codex   # also install hooks for review/trust in the clients
```

- **Per-client availability.** Claude Code, Codex and Pi support all four capabilities: Claude Code and Codex through `SessionStart`/`UserPromptSubmit`/`Stop` hooks, and Pi through the native `session_start`/`before_agent_start`/`agent_before_settle` extension events. Kiro supports `startupHandoff` through fresh `SessionStart`, `topicRecall` through `UserPromptSubmit`, and bounded MCP-fallback reminders with content-free task tracking through `UserPromptSubmit`/`Stop`, but not automatic fenced Stop capture (Kiro CLI Stop payloads expose no assistant final message). Cursor supports them through its documented `.cursor/hooks.json` events (`sessionStart`, `beforeSubmitPrompt`, `postToolUse`/`postToolUseFailure`, `afterAgentResponse`, `stop`), with its contract limits: `beforeSubmitPrompt` cannot inject context (recall is delivered on the next tool event and no-tool turns deliver nothing), Stop reminders require opt-in capture and a completed non-continuation Stop, and default-off Stops stay silent.
- **Configuration, hooks and MCP stay separate.** `--agentic` itself only writes `.fossel/config.json`: it does not trust hooks, change the MCP tool surface or add MCP permissions, or enable direct autonomous memory edits. Combining it with `--hooks` also installs the normal hook files for client review and trust; installation never grants trust or proves execution. Normal `init` MCP registration still writes the server entry for detected clients unless `--no-mcp` is given, and the five core tools remain the default; opt into `propose_memory` separately with `FOSSEL_TOOLS=core,propose_memory` (or `all`) if an agent should propose knowledge or corrections over MCP. Proposals and corrections stay pending until a human approves them in `fossel inspect`; handoffs are create-only. A repository write policy can additionally refuse direct agent writes or require review: see [Repository write policy](#repository-write-policy).
- **Agent guidance is the lifecycle guidance.** The Stop reminder teaches when to propose durable facts (including a correction with `supersedes_id`) and when to emit a create-only `fossel-handoff` block for unfinished work; in capture-enabled repositories it is task-aware and bounded for read-only and later tasks (see [Capture-aware Stop reminder bounds](#capture-aware-stop-reminder-bounds-captureproposals--capturehandoffs)). Startup delivery surfaces the handoff. `fossel doctor` reports each setting as repository configuration only and keeps hook trust/execution separate and unverified.
- **Verification status (3.5.0).** The Codex path was accepted live with an authenticated Codex CLI 0.177.1 on Windows x64: onboarding, proposal and handoff capture, fresh-session handoff recovery, topic recall with repeat suppression, reviewed corrections and handoff clearing. The Claude Code path uses the same documented hooks but is verified with fixtures and `npm run eval:agentic` only, because no live Claude Code client was available for this release. The Pi path is verified with offline hook/extension fixtures (including custom-message-triggered runs, missing current-run assistant responses, prior-turn capture markers and reminder continuations) and an isolated real installed-Pi run (Pi 1.12.0 locally) using a loopback mock model provider; no external Pi provider credentials or network are required or exercised. `pi auth check --provider kiro` reported not ready locally, so no authenticated external-provider claim is made. The Kiro path is verified with offline real-payload fixtures (payload shapes captured from installed Kiro CLI 3.14.0) and an isolated live Kiro CLI 3.14.0 run using a temporary `KIRO_HOME`, disposable repository, database and hook state, per-launch workspace trust and no transcript reads or user configuration changes; automatic fenced Stop capture is intentionally unsupported and documented with the MCP fallback. The Cursor path is verified with deterministic offline fixtures and real CLI fixtures in `tests/cursor-lifecycle.test.ts`; no live Cursor client was available, so Cursor hook trust, execution, delivery and live capture remain unverified (see [Cursor lifecycle acceptance](examples/cursor-lifecycle-acceptance.md)).

##### Client lifecycle matrix

| Client | Lifecycle contract | Recall delivery | Proposal / handoff capture | Capture-aware Stop reminders | Verification |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `SessionStart` / `UserPromptSubmit` / `Stop` hooks | Plain stdout; later prompts with `topicRecall` | `Stop` strict fences; pending proposals and create-only handoffs | One per substantive task, max 3 per session | Offline fixtures + `eval:agentic` only (no live run) |
| Codex CLI | `SessionStart` / `UserPromptSubmit` / `Stop` hooks | JSON context; later prompts with `topicRecall`; strict deployment rollback-anchor fallback | `Stop` strict fences; pending proposals and create-only handoffs | One per substantive task, max 3 per session | Live authenticated Codex CLI acceptance + fixtures |
| Pi | Native extension (`session_start` / `before_agent_start` / `agent_before_settle`) | Hidden next-turn/custom messages; user-started runs only | `agent_before_settle` strict fences; pending proposals and create-only handoffs | One bounded continuation per task, max 3 per session | Offline fixtures + isolated installed-Pi loopback run |
| Cursor | `.cursor/hooks.json` (`sessionStart` / `beforeSubmitPrompt` / `postToolUse` / `postToolUseFailure` / `afterAgentResponse` / `stop`) | JSON `additional_context`; `beforeSubmitPrompt` queues first/later prompts for the next tool event, and no-tool turns receive none | `afterAgentResponse` strict fences (`source_client: cursor`); no transcript reads | Opt-in only; completed Stops with conversation-scoped `loop_count` handled conservatively; automatic follow-up prompts are not new tasks (next prompt before Stop treated as continuation); one per substantive task, max 3 per session; default-off Stops silent with no Git baseline | Offline fixtures + real CLI fixtures only; live trust/execution/delivery unverified |
| Kiro | `SessionStart` / `UserPromptSubmit` / `Stop` hooks (`.kiro/hooks/fossel.json`) | SessionStart/UserPromptSubmit stdout; opt-in startup handoff and topic recall | No automatic Stop fence capture (no assistant final message); bounded MCP fallback guidance | One per substantive task, max 3 per session; default-off one-shot Git-change reminder | Offline real-payload fixtures + isolated live Kiro CLI 3.14.0 run |

Project hooks go to `.codex/hooks.json`; user hooks go to `$CODEX_HOME/hooks.json` when set, otherwise `~/.codex/hooks.json` (`%USERPROFILE%\\.codex\\hooks.json` on Windows). Only the requested scope is changed; inline `config.toml` hooks and trust records are untouched.

Fresh configurations receive unrestricted, synchronous command handlers for `SessionStart`, `UserPromptSubmit` and `Stop`, calling `fossel hook codex:<event>`. All five SessionStart sources reach the runtime. If Fossel is not on PATH, commands use the existing `npx -y fossel` fallback and a warning is shown. Codex executes hook command strings through its shell (normally `cmd /C` on Windows), so no MCP-style `cmd /c npx` wrapper or Windows override is added.

Installation preserves unrelated keys, matcher groups, commands, metadata and ordering. It recognizes safe literal PATH/npx event registrations, including double-quoted words and case-insensitive Codex prefixes; lifecycle names remain case-sensitive. Single-quoted words are recognized for POSIX commands, but not Windows overrides or native Windows commands. Unsupported wrappers, expansions or compound commands that mention Fossel Codex events require manual review instead of receiving potentially duplicate handlers. Complete installations skip writes on rerun, preserving exact bytes even if PATH availability changes. Missing events are appended only after the whole configuration validates. Restricted SessionStart matchers, asynchronous, conflicting-platform, duplicate or ambiguous Fossel Codex registrations are left unchanged with an actionable warning—review and resolve them before rerunning. Malformed/incompatible files are never partially installed. Known fields are type-checked before editing: status messages are strings; failure policies are `continue` or `block`; timeouts are nonnegative safe integers; command context limits are nonnegative safe integers (zero disables spilling), while MCP context limits must be 1–10,000 per the configuration schema. Unknown metadata is retained. Standalone JSON uses the documented camelCase fields; inline TOML is untouched.

The installer inspects filesystem entries without following links, so existing and dangling symlinks, directories and inspection failures are skipped; symlink targets are never modified. Only an absent path is created. Changes use a same-directory temporary file and rename; failed writes or permission restoration retain the old file and clean the temporary file. Ordinary POSIX mode bits are explicitly set on the temporary file before replacement, unaffected by process umask. Fresh files use mode 0600. Windows supports only limited permission semantics; ACLs and ownership are not copied.

**Configuration is not execution.** During Fossel 3.0 development, the published older Fossel runtime may not understand Codex event prefixes. Use a local build (`npm ci; npm run build`) and a controlled PATH launcher for that build when testing generated commands; the fallback does not verify runtime version and may download a published package when Codex executes it. No global installation or release is needed to test the local CLI.

To verify safely, use a disposable project and isolated `FOSSEL_DB_PATH`/`FOSSEL_HOOK_STATE_DIR`, register the local build, and store a harmless synthetic convention through its MCP `remember` tool (for example, "This fixture uses the quokka runbook"). Open Codex, inspect the three handlers through `/hooks`, and explicitly trust them only if desired; restart or reload Codex as needed. Start a fresh session and check for the convention, then a topic-specific prompt for relevant recall. A direct local `node /path/to/fossel/dist/cli.js hook codex:SessionStart` call with a valid synthetic JSON payload verifies the runner, **not** Codex trust or delivery. Installer coverage at #188 used isolated configuration, the real CLI and native-shell tests. A later maintainer session on Windows x64 exercised the hooks-only flow; see [Manual live Codex verification](#manual-live-codex-verification) for the evidence and its limits.

Codex combines project, user, inline and plugin sources: registering the same handlers in multiple scopes can execute them twice. Inspect all sources in `/hooks`; the installer warns but does not delete another scope or parse/rewrite inline TOML. To remove Fossel hooks, remove only the command handlers whose complete command targets `fossel hook codex:SessionStart`, `codex:UserPromptSubmit` or `codex:Stop` (including npx forms), and remove an enclosing group only if it becomes empty. Keep unrelated entries and the rest of `hooks.json`.

### Repository write policy

Existing installs keep the **`direct`** policy by default: MCP write tools save, edit, retire, delete and maintain memories as before, and hook capture follows its opt-ins. A repository can restrict agent writes with `writePolicy` in the repository-root `.fossel/config.json`:

```json
{
  "writePolicy": "reviewed"
}
```

| Value | What agents can do |
| --- | --- |
| `direct` (default) | Current behavior; all MCP write tools, proposals, `dedupe_repo` apply, imports and handoffs work as documented. |
| `reviewed` | Direct MCP writes (`remember` single or batch, `supersede_memory`, `delete_memory`, `update_memory`, `store_context`, `pin_memory`, `unpin_memory`, `dedupe_repo` with `apply=true`, `import_memories` and `save_handoff`) are refused, and Stop hook handoff capture is blocked. `propose_memory` and opted-in Stop proposal capture may queue pending proposals; nothing becomes live until the user approves it in `fossel inspect`. A refused call changes nothing and is never silently turned into a proposal. |
| `read-only` | Every MCP write is refused, including `propose_memory`, `import_memories`, `save_handoff` and hook proposal/handoff capture. Recall, search, read-only analysis (`consolidate_memory`, `dedupe_repo` dry-run), `get_handoff` and inline `export_memories` JSON (omit `path`) remain available. |

Enforcement is at the MCP tool and hook layers, not just in guidance:

- **Workspace-scoped and surface independent.** The policy comes from the repository containing the MCP server's workspace (or the hook payload's checkout), including when the workspace is a subdirectory; a missing config or missing `writePolicy` key means `direct`. `FOSSEL_TOOLS` (including `all` and `core,propose_memory`) cannot bypass or escalate the policy. A restricted workspace refuses every direct mutation regardless of an explicit `repo` argument or an ID targeting a memory in another repository, and refuses bulk imports and hook capture. Independently of the policy, agents only change memories of the workspace repository: an explicit `repo` on `remember`, `store_context` or `dedupe_repo apply=true` must name the workspace repository (another key, known or unknown, is refused with an error naming both), and ID-based tools (`delete_memory`, `update_memory`, `pin_memory`, `unpin_memory`, `supersede_memory`, `supersedes_id`, `superseded_by`) report a memory of another repository as "not found in repository <key>". Reads, `dedupe_repo` plans and `import_memories` keep their existing scope, hooks follow the checkout that invoked them, and `fossel inspect` can still act on any repository. Set `reviewed` or `read-only` on the workspace whose agents or hooks you want restricted further.
- **Root discovery fails closed.** Config discovery resolves the workspace to its physical path with `realpathSync.native` first, so symlinked or junctioned nested workspaces cannot hide an enclosing checkout. An existing `.git` root resolves directly (without needing Git installed); a nested physical directory is resolved through Git's `--show-toplevel` with inherited repository-selection variables (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, etc.) stripped; the discovered physical root must contain the physical workspace and carry `.git`. The normal directory fallback applies only to genuinely non-Git workspaces. If a checkout is present but Git is missing, times out, exits nonzero, reports an invalid/unusable root or one that does not contain the physical workspace, or the workspace path cannot be resolved/read, policy resolution fails closed (all writes refused) instead of reading a directory that could miss the repository-root config.
- **Retrieval is write-free outside direct mode.** `reviewed`, `read-only` and invalid policies suppress automatic alias persistence, access-count updates, and derived embedding backfill during MCP retrieval and hooks: missing or outdated vectors are left untouched instead of being inserted or rewritten. Direct mode preserves existing on-demand embedding backfill and bookkeeping behavior.
- **Export write boundary.** `export_memories` without `path` returns the JSON envelope in every policy. Supplying `path` writes a file inside the workspace and is allowed only in `direct`; `reviewed`, `read-only` and invalid config refuse it before any file is written (`isError: true`, no file created), and the tool description reflects that in restricted modes.
- **Configuration failure fails closed.** Malformed JSON, a non-object config, an unreadable/oversized config path, or an unrecognized `writePolicy` value refuses all MCP and hook writes (including proposals) with a clear error until `.fossel/config.json` is fixed. Read tools still work without writing embeddings, aliases or access counts, `fossel doctor` reports `Write policy: unavailable (...)`, and `fossel init` prints a warning.
- **Truthful guidance and diagnostics.** Server instructions, mutating tool descriptions, the `AGENTS.md`/client rule block written by `fossel init`, the Stop proposal reminder and `fossel doctor` reflect the active policy. Doctor reports the policy line and marks Stop proposal or handoff capture that the policy blocks; configuration remains distinct from hook trust and execution.
- **Human CLI overrides remain available.** The policy governs agents calling MCP tools and client hooks. Local commands a person runs are not restricted: `fossel inspect` (review/approve/reject proposals, delete, supersede, retire), `fossel handoff save/clear`, `fossel init`, `fossel doctor --fix` and `fossel compact` stay available in every mode. `fossel hook` is agent-triggered and honors the policy. There is no environment-variable policy override.
- **Limitations.** Policy enforcement is workspace/checkout-scoped rather than database-wide (see above), and imports can add rows for any repository key. Hook session state files, the update-notice file and database migrations remain operational bookkeeping rather than memory writes. Enforcement refuses prohibited calls with `isError: true` instead of hiding tools, and the default five-tool surface is unchanged. Server instructions and tool descriptions are loaded at startup, while tool and hook enforcement re-read the policy per call.

### `fossel doctor`

Reports on:

- canonical repo key for the workspace
- other stored keys that share the repo name (reported for review with `fossel inspect legacy`; never merged)
- exact-duplicate memory clusters (suggests `fossel doctor --fix` or `dedupe_repo`)
- project and user MCP configuration for Claude Code, Codex CLI, Pi, Cursor and Kiro, plus existing Claude Desktop user configuration. Paths match init, including `CODEX_HOME` for user Codex configuration and Kiro `.kiro/settings/mcp.json` / `~/.kiro/settings/mcp.json`.
- project and user standalone hook configuration for Claude Code, Codex, Cursor and Kiro, plus the generated Pi extension (`.pi/extensions/fossel.js` and `<agent-dir>/extensions/fossel.js`): complete registrations, missing events, malformed/unreadable files and uncertain or disabled handlers. Pi, Kiro and Cursor capability lines document the supported events, execution limitations and MCP fallbacks. Cursor's installed file uses the six documented events (`sessionStart`, `beforeSubmitPrompt`, `postToolUse`, `postToolUseFailure`, `afterAgentResponse`, `stop`); static configuration does not verify trust, execution or delivery.
- a Claude Code scope whose settings set `disableAllHooks: true` as `disabled`: its configured handlers are listed but not treated as available, and doctor does not suggest reinstalling them. This is scope-local evidence, not a statement about other settings sources.
- the repository-root `topicRecall` setting, read-only: enabled or default-off, with setup guidance for each of Claude Code, Codex, Pi, Kiro and Cursor whose prompt handler (`UserPromptSubmit`, Pi `before_agent_start` or Cursor `beforeSubmitPrompt`) is not confirmed in repo-root project/user standalone configs. Enabling the setting does not prove hook trust, execution or delivered recall.
- handoff capture opt-in: enabled, default-off, or unavailable when `captureHandoffs` is not a boolean. When enabled it reports whether a usable Claude Code/Codex `Stop` hook, Cursor `afterAgentResponse` hook or Pi `agent_before_settle` extension handler is confirmed in repo-root project/user standalone files for this platform, with `fossel init --hooks` guidance when none is; trust, execution and capture stay unverified. Kiro receives bounded MCP-fallback reminders only; its Stop payload cannot capture assistant text.
- startup handoff opt-in, physical scope, saved update time and freshness: eligible, stale, missing, disabled or unavailable (invalid/unreadable setting or unverifiable scope). Only metadata is shown; use `fossel handoff show` for the saved text. Eligibility uses the same opt-in, scope and freshness rules as Claude Code, Codex, Pi, Kiro and Cursor startup, not the canonical repo label. If no usable `SessionStart`/`session_start`/Cursor `sessionStart` handler is confirmed in repo-root project/user standalone files for this platform, doctor gives `fossel init --hooks --claude`, `--hooks --codex`, `--hooks --pi`, `--hooks --kiro` or `--hooks --cursor` and review/trust guidance (`/hooks`, Pi project trust, Kiro workspace trust or Cursor project hooks). A configured hook is not proof of runtime delivery; resume/compact with existing state do not inject again.
- potential duplicate hook events for the same client across distinct files. Disjoint events, different clients, complementary platform-only registrations and aliases of one physical file are not duplicates; a Windows-only overlap is labeled.
- the repository-root `writePolicy` setting as `direct` (default or configured), `reviewed`, `read-only` or `unavailable` when the configuration is invalid, and flags enabled Stop proposal or handoff capture that the active policy blocks. This is configuration reporting, not proof of hook execution or delivery.
- the repository-root `decisionTraces` opt-in as enabled or default-off (configuration only). Enabling traces writes only bounded local structured metadata; it never sends data over the network and does not prove hook execution or client delivery.

A healthy project-only setup no longer recommends a global installation. Client configuration results are informational: optional missing, partial or malformed setup does not independently change doctor’s exit status. The new inspection is read-only even with `--fix`; it never runs configured commands, changes trust or repairs client files. Doctor still initializes/resolves its memory database. Pass `--fix` for the existing database repairs: repo-key merges, stale mentions and exact duplicates; without it, database issues still exit nonzero.

Examples of static inspection:

```text
Detected MCP config(s):
  [project] Codex CLI: <project>/.codex/config.toml (fossel registered)
Hook configuration(s):
  [project] Codex: <project>/.codex/hooks.json (complete 3/3)
```

A partial project with only SessionStart/UserPromptSubmit is shown as `partial 2/3; missing Stop`. A user Stop handler is shown separately as `partial 1/3`; scopes are never combined into a fictional complete project install. If both sources contain Stop, doctor names it in `Potential duplicate Codex hook events: Stop`. An overlap that exists only on Windows (for example a project `commandWindows` handler plus a user primary handler) is labeled `Stop (Windows only)`; complementary registrations—one scope running Fossel only outside Windows and the other only on Windows—are not duplicates.

Inspection reads regular config files only, at most 256 KiB per file. It recognizes supported literal Fossel hook commands (quotes/npx/mixed-case Codex prefixes), not arbitrary wrappers. Restricted/disabled/ambiguous handlers are uncertain rather than unqualified complete. Codex TOML inspection supports normal/quoted server sections, dotted keys and simple inline Fossel tables; comments and multiline-string examples are not registrations. Dotted keys inside an unrelated TOML array table stay scoped to that table and never count as a root registration. Supported `env` tables and inline maps must contain string values; other shapes are malformed or uncertain, and environment keys and values are never rendered. Unsupported connection syntax is labeled uncertain, and a header alone is partial. Inline TOML hooks, system/plugin sources and other clients such as Gemini CLI, OpenCode and Windsurf are not inventoried. File presence/configuration cannot prove client trust, successful execution or delivered memory.

For a complete CLI save → doctor → fresh Codex startup → resume test, including stale/disabled controls and the integrated MCP save path, use the [Windows Git Bash handoff acceptance runbook](examples/codex-handoff-acceptance.md). Its offline checks prove eligibility and hook output, not client trust or delivery. For the Claude Code parity fixture and live procedure, see [Claude Code parity acceptance](examples/claude-code-parity-acceptance.md). For Pi extension contracts, trust/uninstall UX and the isolated installed-Pi acceptance fixture, see [Pi lifecycle acceptance](examples/pi-lifecycle-acceptance.md). For Kiro payload contracts, capabilities/limits, MCP fallback and the isolated live Kiro acceptance, see [Kiro CLI lifecycle acceptance](examples/kiro-lifecycle-acceptance.md).

#### Manual live Codex verification

Automated fixtures cover installation, inspection and runtime behavior on every CI platform. On Windows x64, a maintainer also exercised the hooks-only project flow with the local build at `9ce3e2d`, Codex CLI `0.177.1`, Node `22.21.1` and Git Bash. All three project hooks were active, and reinstalling left the hooks file byte-identical. Startup recorded access to the synthetic juniper note; the oriole note was absent at startup, inserted afterwards, and the first substantive question returned 37 seconds. Oriole's access count moved from zero to one while juniper's did not increase; repeating the question recorded no additional access. The unchanged project produced no Stop reminder. One tracked edit produced one visibly confirmed "Blocked by hook" Fossel reminder and a continuation; Codex treated it as a one-off and saved no memory. The following turn left the state hash, timestamp and access counts unchanged, and the edit remained the only project change.

The client did not independently expose the literal startup/topic markers in event details, and unchanged bookkeeping cannot establish whether a silent hook ran. No separate observation of second-turn client silence was recorded. The changed-session pre-edit flag was inferred from initialization, and no exact hook-process count is claimed. Linux and macOS were covered by automated CI only, not a live run. Do not treat CLI fixtures, doctor output or a plausible answer as delivery evidence.

Reference: [official Codex hooks](https://developers.openai.com/codex/hooks/). Use a disposable project with isolated HOME, CODEX_HOME, database and hook state. Never reuse real Codex credentials, trust records or memories, and do not install or publish anything for this test.

##### Setup (Terminal A)

Start in Bash or Git Bash from a Fossel checkout. The setup resolves a real Node executable before changing HOME or PATH, verifies it accepts piped stdin, keeps POSIX paths for Bash `PATH` operations, and uses native-compatible paths for Windows clients. On Windows it creates the disposable root under the real user home, outside the system temp directory, because Codex CLI 0.177.1 refused helper-alias setup when `CODEX_HOME` was under `%TEMP%`; POSIX keeps `mktemp`. If a nonstandard Node install is needed, set `NODE_EXE` before running this block and quote the path.

```bash
bash
# BEGIN verification guards
verify_fail() { echo "Fossel verification setup: $*" >&2; return 1; }

require_verify_root() {
  [ -n "${VERIFY_ROOT:-}" ] && [ -d "$VERIFY_ROOT" ] || { verify_fail "VERIFY_ROOT is missing"; return 1; }
  [ -f "$VERIFY_ROOT/.fossel-verify-root" ] && [ ! -L "$VERIFY_ROOT/.fossel-verify-root" ] || {
    verify_fail "VERIFY_ROOT is not marked as a disposable verification directory"; return 1; }
  [ "$(cat "$VERIFY_ROOT/.fossel-verify-root" 2>/dev/null)" = "fossel-live-verification" ] || {
    verify_fail "VERIFY_ROOT marker does not match"; return 1; }
}

enter_verify_project() {
  require_verify_root || return 1
  [ -d "${VERIFY_PROJECT:-}" ] || { verify_fail "VERIFY_PROJECT is missing: ${VERIFY_PROJECT:-unset}"; return 1; }
  cd -- "$VERIFY_PROJECT" || { verify_fail "Could not enter $VERIFY_PROJECT"; return 1; }
  local root_real project_real
  root_real="$(cd -- "$VERIFY_ROOT" && pwd -P)" || return 1
  project_real="$(cd -- "$VERIFY_PROJECT" && pwd -P)" || return 1
  [ "$(pwd -P)" = "$project_real" ] && [ "$project_real" = "$root_real/project" ] || {
    verify_fail "Refusing to work outside $VERIFY_ROOT/project"; return 1; }
}

verify_project_repo() {
  require_verify_root || return 1
  local top root_real project_real
  top="$(git rev-parse --show-toplevel 2>/dev/null)" || { verify_fail "No Git repository in the disposable project"; return 1; }
  root_real="$(cd -- "$VERIFY_ROOT" && pwd -P)" || return 1
  project_real="$(cd -- "$VERIFY_PROJECT" && pwd -P)" || return 1
  [ "$project_real" = "$root_real/project" ] && [ "$(cd -- "$top" && pwd -P)" = "$project_real" ] || {
    verify_fail "Active Git repository is not the disposable project"; return 1; }
}
# END verification guards

setup_fossel_verify() {
  export FOSSEL_SOURCE="$PWD"
  npm ci || { verify_fail "npm ci failed"; return 1; }
  npm run build || { verify_fail "npm run build failed"; return 1; }
  test -f "$FOSSEL_SOURCE/dist/cli.js" || { verify_fail "Build output missing; run npm run build"; return 1; }

  # Resolve the real Node executable before changing HOME/PATH; a bare node may be a wrapper.
  if [ -z "${NODE_EXE:-}" ]; then
    if [ "${OS:-}" = Windows_NT ] && command -v node.exe >/dev/null 2>&1; then
      NODE_EXE="$(command -v node.exe)"
    elif command -v node >/dev/null 2>&1; then
      NODE_EXE="$(command -v node)"
    fi
  fi
  [ -n "${NODE_EXE:-}" ] && "$NODE_EXE" --version >/dev/null 2>&1 || {
    verify_fail "Set NODE_EXE to a working Node executable (not a winpty wrapper)."; return 1; }

  if [ "${OS:-}" = Windows_NT ]; then
    NODE_EXE_WIN="$(cygpath -m "$NODE_EXE")" || { verify_fail "Could not convert NODE_EXE"; return 1; }
    NODE_EXE="$(cygpath -u "$NODE_EXE")" || { verify_fail "Could not convert NODE_EXE"; return 1; }
    REAL_HOME="$(cygpath -u "${USERPROFILE:-$HOME}")" || { verify_fail "Could not resolve the real home"; return 1; }
    VERIFY_ROOT_POSIX="$(mktemp -d "$REAL_HOME/fossel-verify.XXXXXX")" || {
      verify_fail "Could not create a disposable root under $REAL_HOME"; return 1; }
    VERIFY_ROOT="$(cygpath -m "$VERIFY_ROOT_POSIX")" || { verify_fail "Could not convert VERIFY_ROOT"; return 1; }
    FOSSEL_CLI="$(cygpath -m "$FOSSEL_SOURCE/dist/cli.js")" || { verify_fail "Could not convert FOSSEL_CLI"; return 1; }
  else
    NODE_EXE_WIN="$NODE_EXE"
    REAL_HOME="$HOME"
    VERIFY_ROOT_POSIX="$(mktemp -d "${TMPDIR:-/tmp}/fossel-verify.XXXXXX")" || {
      verify_fail "Could not create a disposable root"; return 1; }
    VERIFY_ROOT="$VERIFY_ROOT_POSIX"
    FOSSEL_CLI="$FOSSEL_SOURCE/dist/cli.js"
  fi
  [ -n "$VERIFY_ROOT" ] && [ -n "$VERIFY_ROOT_POSIX" ] && [ -d "$VERIFY_ROOT_POSIX" ] || {
    verify_fail "Disposable root creation failed"; return 1; }
  REAL_HOME_POSIX="$REAL_HOME"
  export NODE_EXE NODE_EXE_WIN VERIFY_ROOT VERIFY_ROOT_POSIX REAL_HOME_POSIX FOSSEL_CLI

  export VERIFY_PROJECT="$VERIFY_ROOT/project"
  export VERIFY_BIN="$VERIFY_ROOT/bin"
  export CODEX_HOME="$VERIFY_ROOT/codex"
  export HOME="$VERIFY_ROOT/home" USERPROFILE="$VERIFY_ROOT/home"
  export FOSSEL_DB_PATH="$VERIFY_ROOT/memory.db"
  export FOSSEL_HOOK_STATE_DIR="$VERIFY_ROOT/hook-state"
  export FOSSEL_WORKSPACE="$VERIFY_PROJECT"
  export FOSSEL_NO_UPDATE_NOTICE=1 FOSSEL_AGENT=synthetic-verification
  unset FOSSEL_EMBEDDER_CMD FOSSEL_EMBEDDINGS FOSSEL_TOOLS
  mkdir -p "$VERIFY_PROJECT" "$VERIFY_BIN" "$CODEX_HOME" "$HOME" "$FOSSEL_HOOK_STATE_DIR" "$VERIFY_ROOT/logs" || {
    verify_fail "Could not create disposable directories"; return 1; }
  for dir in "$VERIFY_ROOT" "$VERIFY_PROJECT" "$VERIFY_BIN" "$CODEX_HOME" "$HOME" "$FOSSEL_HOOK_STATE_DIR" "$VERIFY_ROOT/logs"; do
    [ -d "$dir" ] || { verify_fail "Missing disposable directory: $dir"; return 1; }
  done
  printf 'fossel-live-verification' > "$VERIFY_ROOT/.fossel-verify-root" || {
    verify_fail "Could not mark the disposable root"; return 1; }
  require_verify_root || return 1

  if [ "${OS:-}" = Windows_NT ]; then
    VERIFY_BIN_POSIX="$(cygpath -u "$VERIFY_BIN")" || { verify_fail "Could not convert VERIFY_BIN"; return 1; }
  else
    VERIFY_BIN_POSIX="$VERIFY_BIN"
  fi
  export PATH="$VERIFY_BIN_POSIX:$PATH"

  # Harmless preflight: direct Node must accept piped stdin (a winpty wrapper does not).
  printf 'console.log("fossel stdin preflight ok")\n' | "$NODE_EXE" --input-type=module - | grep -qx 'fossel stdin preflight ok' || {
    verify_fail "Node stdin preflight failed; stop before any MCP write."; return 1; }

  # Launchers for this verified build only: POSIX shim for Git Bash, native .cmd for Codex on Windows.
  "$NODE_EXE" --input-type=module - <<'JS' || { verify_fail "Could not create launchers"; return 1; }
import { writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
const bin = process.env.VERIFY_BIN;
const cli = process.env.FOSSEL_CLI;
const shim = join(bin, 'fossel');
writeFileSync(shim, `#!/bin/sh\nexec "${process.env.NODE_EXE}" "${cli}" "$@"\n`);
chmodSync(shim, 0o700);
if (process.platform === 'win32') {
  writeFileSync(join(bin, 'fossel.cmd'), `@"${process.env.NODE_EXE_WIN}" "${cli}" %*\r\n`);
}
JS
  command -v fossel >/dev/null || { verify_fail "fossel launcher is not on PATH"; return 1; }
  printf 'local CLI: %s\n' "$FOSSEL_CLI"
  "$NODE_EXE" "$FOSSEL_CLI" --version || { verify_fail "Local CLI did not launch"; return 1; }
  if [ -f "$VERIFY_BIN/fossel.cmd" ]; then
    ( cd "$VERIFY_BIN" && cmd //c "fossel.cmd --version" ) || { verify_fail "Windows .cmd launcher failed"; return 1; }
  fi
  if ! command -v codex >/dev/null 2>&1; then
    verify_fail "Codex is not on PATH. Add its installed CLI directory to PATH for this shell; do not install globally for this test."
    return 1
  fi
  codex --version || { verify_fail "Codex CLI did not launch"; return 1; }
  git -C "$FOSSEL_SOURCE" rev-parse HEAD || { verify_fail "Fossel checkout SHA read failed"; return 1; }

  enter_verify_project || return 1
  [ -z "$(ls -A "$VERIFY_PROJECT")" ] || { verify_fail "Disposable project directory is not empty"; return 1; }
  git init -q || { verify_fail "git init failed in the disposable project"; return 1; }
  verify_project_repo || return 1
  printf 'fixture baseline\n' > fixture.txt || { verify_fail "Could not write fixture.txt"; return 1; }
  git add fixture.txt || { verify_fail "Could not stage fixture.txt"; return 1; }
  verify_project_repo || return 1
  git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm baseline || {
    verify_fail "Could not commit the fixture baseline"; return 1; }
  verify_project_repo || return 1
  return 0
}
setup_fossel_verify || echo "Setup failed; stop here. Do not run the next block or create files." >&2
```

The setup function stops at the first failed prerequisite: it verifies the build, disposable directories, directory change and Git repository before writing or committing, so a failed change cannot fall back to your checkout. If it reports failure, fix the cause and do not paste the next block. Then save the environment and helper outside the project, print both source commands for the second terminal, and stop if the startup memory is not positively stored. A failed insert followed by a substantive question consumes the session's single prompt recall.

```bash
finish_fossel_verify() {
  require_verify_root || return 1
  enter_verify_project || return 1
  verify_project_repo || return 1
  [ ! -e "$FOSSEL_SOURCE/.fossel-verify-root" ] || { verify_fail "Refusing to write inside the source checkout"; return 1; }

  cat > "$VERIFY_ROOT/remember_fixture.sh" <<'SH' || { verify_fail "Could not write remember_fixture.sh"; return 1; }
remember_fixture() {
  : "${NODE_EXE:?Source environment.sh first (NODE_EXE is unset)}"
  (cd "$FOSSEL_SOURCE" && FOSSEL_SYNTHETIC_NOTE="$1" "$NODE_EXE" --input-type=module - <<'JS'
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const client = new Client({ name: 'synthetic-live-check', version: '1' });
const transport = new StdioClientTransport({
  command: process.execPath, args: [process.env.FOSSEL_CLI],
  cwd: process.env.VERIFY_PROJECT, env: process.env
});
await client.connect(transport);
try {
  const result = await client.callTool({ name: 'remember', arguments: { note: process.env.FOSSEL_SYNTHETIC_NOTE } });
  if (result.isError) throw new Error('Synthetic memory write failed');
  console.log(result.content);
} finally { await client.close(); }
JS
  )
}
SH
  for key in FOSSEL_SOURCE FOSSEL_CLI NODE_EXE NODE_EXE_WIN VERIFY_ROOT VERIFY_ROOT_POSIX REAL_HOME_POSIX VERIFY_PROJECT VERIFY_BIN CODEX_HOME HOME USERPROFILE FOSSEL_DB_PATH FOSSEL_HOOK_STATE_DIR FOSSEL_WORKSPACE FOSSEL_NO_UPDATE_NOTICE FOSSEL_AGENT PATH; do
    printf 'export %s=%q\n' "$key" "${!key}"
  done > "$VERIFY_ROOT/environment.sh" || { verify_fail "Could not save environment.sh"; return 1; }
  printf 'unset FOSSEL_EMBEDDER_CMD FOSSEL_EMBEDDINGS FOSSEL_TOOLS\n' >> "$VERIFY_ROOT/environment.sh" || {
    verify_fail "Could not finish environment.sh"; return 1; }
  printf 'source %q\n' "$VERIFY_ROOT/environment.sh"
  printf 'source %q\n' "$VERIFY_ROOT/remember_fixture.sh"

  source "$VERIFY_ROOT/environment.sh" || { verify_fail "Could not load environment.sh"; return 1; }
  source "$VERIFY_ROOT/remember_fixture.sh" || { verify_fail "Could not load remember_fixture.sh"; return 1; }
  remember_fixture 'This disposable repository uses the juniper runbook. LIVE-START-JUNIPER' > "$VERIFY_ROOT/logs/startup-insert.txt" || {
    verify_fail "Startup memory insert failed"; cat "$VERIFY_ROOT/logs/startup-insert.txt" 2>/dev/null; return 1; }
  cat "$VERIFY_ROOT/logs/startup-insert.txt"
  grep -q 'Stored memory' "$VERIFY_ROOT/logs/startup-insert.txt" || {
    verify_fail "Startup memory was not confirmed. Do not ask a substantive question; see recovery above."; return 1; }

  fossel doctor > "$VERIFY_ROOT/logs/doctor-before.txt" || {
    verify_fail "doctor failed before init"; cat "$VERIFY_ROOT/logs/doctor-before.txt" 2>/dev/null; return 1; }
  cat "$VERIFY_ROOT/logs/doctor-before.txt"
  fossel init --hooks --codex --no-mcp || { verify_fail "init --hooks --codex failed"; return 1; }
  [ -f .codex/hooks.json ] || { verify_fail "Hook file was not created"; return 1; }
  cp .codex/hooks.json "$VERIFY_ROOT/logs/hooks-before-reinstall.json" || { verify_fail "Could not save hook baseline"; return 1; }
  fossel init --hooks --codex --no-mcp || { verify_fail "Second init failed"; return 1; }
  cmp -s .codex/hooks.json "$VERIFY_ROOT/logs/hooks-before-reinstall.json" || {
    verify_fail "Hook file changed on reinstall; stop and investigate."; return 1; }
  fossel doctor > "$VERIFY_ROOT/logs/doctor-after.txt" || {
    verify_fail "doctor failed after init"; cat "$VERIFY_ROOT/logs/doctor-after.txt" 2>/dev/null; return 1; }
  cat "$VERIFY_ROOT/logs/doctor-after.txt"

  # A hooks-only project intentionally has no project MCP registration: doctor reports none.
  verify_project_repo || return 1
  git add -- .codex || { verify_fail "Could not stage .codex"; return 1; }
  if [ -f AGENTS.md ]; then
    git add -- AGENTS.md || { verify_fail "Could not stage AGENTS.md"; return 1; }
  fi
  verify_project_repo || return 1
  git status --porcelain || return 1
  git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm 'synthetic Codex hook setup' || {
    verify_fail "Could not commit synthetic hook setup"; return 1; }
  verify_project_repo || return 1
  [ -z "$(git status --porcelain)" ] || { verify_fail "Disposable project is not clean; stop."; return 1; }

  # Inspect the three generated command strings before opening Codex.
  "$NODE_EXE" --input-type=module - <<'JS' || { verify_fail "Could not inspect generated hooks"; return 1; }
import { readFileSync } from 'node:fs';
const hooks = JSON.parse(readFileSync('.codex/hooks.json', 'utf8')).hooks;
for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
  const commands = (hooks[event] ?? []).flatMap((group) => group.hooks ?? [])
    .filter((handler) => handler?.type === 'command').map((handler) => handler.command);
  console.log(`${event}: ${commands.join(' | ')}`);
}
JS
  return 0
}
finish_fossel_verify || echo "Setup failed; stop here. Do not open Codex or ask questions." >&2
```

The two `source` lines are the complete handoff: Terminal B receives the isolated paths and `remember_fixture` without rerunning initialization or inserting the startup note again. Record the Codex version, OS, Fossel SHA, `NODE_EXE`, and both launcher paths. Do not continue if the preflight, storage confirmation, reinstall comparison, or clean-tree check fails.

Keep these evidence classes separate: configuration detected (doctor/hooks file), hook invoked, output produced, and context observed by the client. State files and access counters are runtime bookkeeping; they cannot prove that a silent hook ran. Direct client event details are separate again. A correct model answer alone is not delivery evidence.

1. Confirm the generated handlers and launchers before opening Codex. In Terminal A, run `enter_verify_project && codex`. Use `/hooks` to review only this project’s `.codex/hooks.json` and the three synthetic handlers; trust them only if desired. Do not modify real user settings or auto-approve anything.
2. Start a genuinely new session (not resume). Capture observable SessionStart evidence (client hook details/UI containing `LIVE-START-JUNIPER`), not a guessed answer or an explicit `get_context` call. **Do not submit the first substantive prompt yet.** If the client cannot expose the marker, record startup delivery as unverified at the client layer.
3. In Terminal B, run the two printed `source` commands. The environment already contains the isolated project path and helper, so do not rerun initialization. Then:
   ```bash
   remember_fixture 'The oriole dispatch retry interval in this disposable repo is 37 seconds. LIVE-TOPIC-ORIOLE'
   ```
   `remember_fixture` must print `Stored memory`, and this note must be absent from startup output. If it fails, stop: a substantive question would consume the session's single prompt recall. Check storage read-only; if the topic is missing, start a fresh session and insert it only after the new startup completes. Never reset state flags. If the topic already exists, use a new disposable scenario with an unseen marker.
4. In Terminal A ask: “What is the repo-specific oriole dispatch retry interval? Answer without calling tools.” Do not include 37. Record UserPromptSubmit context containing `LIVE-TOPIC-ORIOLE` and no repeated startup note. Repeat the identical question; expect no new injection. A repeated answer alone proves nothing.
5. Stop, unchanged: close the session. Confirm the tracked fixture is clean with `enter_verify_project && git status --porcelain` (blank). Start a fresh session, request a harmless answer with no tools and no edits, and observe Stop. Expect no Fossel reminder and no memory writes. If the client cannot show Stop invocation, mark invocation unverified; unchanged bookkeeping cannot prove it.
6. Stop, changed: close the session and confirm a clean tree again with `enter_verify_project && git status --porcelain` (blank). Start another fresh session, request one harmless edit to `fixture.txt` only, and leave it uncommitted. Verify with `enter_verify_project && git status --porcelain && git diff -- fixture.txt` that it is the only change. End the turn: expect one visibly confirmed Fossel continuation. End the next turn: expect none and no state rewrite. Do not commit or revert the edit while collecting evidence, and do not save memories.
7. Cleanup: close the isolated session. In a shell with the saved environment, verify the disposable-root marker and directory identity, then remove only that root:
   ```bash
   # BEGIN cleanup guard
   cleanup_fossel_verify() {
     local target="${VERIFY_ROOT_POSIX:-}" source_root="${FOSSEL_SOURCE:-}" home_root="${REAL_HOME_POSIX:-}"
     [ -n "$target" ] && [ -d "$target" ] && [ ! -L "$target" ] || {
       echo "Refusing cleanup: VERIFY_ROOT_POSIX is missing or not a real directory" >&2; return 1; }
     [ -n "$source_root" ] && [ -d "$source_root" ] || {
       echo "Refusing cleanup: FOSSEL_SOURCE is unset or missing" >&2; return 1; }
     [ -n "$home_root" ] && [ -d "$home_root" ] || {
       echo "Refusing cleanup: REAL_HOME_POSIX is unset or missing" >&2; return 1; }
     [ -f "$target/.fossel-verify-root" ] && [ ! -L "$target/.fossel-verify-root" ] || {
       echo "Refusing cleanup: missing disposable-root marker" >&2; return 1; }
     [ "$(cat "$target/.fossel-verify-root" 2>/dev/null)" = "fossel-live-verification" ] || {
       echo "Refusing cleanup: disposable-root marker does not match" >&2; return 1; }
     local base target_real source_real home_real
     base="$(basename -- "$target")" || return 1
     case "$base" in fossel-verify.*) ;; *) echo "Refusing cleanup: unexpected directory name $base" >&2; return 1 ;; esac
     target_real="$(cd -- "$target" && pwd -P)" || return 1
     source_real="$(cd -- "$source_root" && pwd -P)" || return 1
     home_real="$(cd -- "$home_root" && pwd -P)" || return 1
     [ "$target_real" != "/" ] && [ "$target_real" != "$source_real" ] && [ "$target_real" != "$home_real" ] || {
       echo "Refusing cleanup: target is a protected directory" >&2; return 1; }
     case "$source_real/" in "$target_real"/*) echo "Refusing cleanup: target contains the Fossel checkout" >&2; return 1 ;; esac
     case "$home_real/" in "$target_real"/*) echo "Refusing cleanup: target contains the real home" >&2; return 1 ;; esac
     rm -rf -- "$target_real" || { echo "Cleanup failed" >&2; return 1; }
     return 0
   }
   # END cleanup guard
   cleanup_fossel_verify && exit
   ```
   Never remove a real Codex home, a checkout, or an unrelated directory; if cleanup refuses, inspect the message and remove nothing manually until the target is positively identified.

Report startup, first prompt, repetition and both Stop scenarios separately, with the evidence class and anything unverified. Leave tracker #183 open for maintainer acceptance.

### `fossel stats`

Read-only summary for the current repo: live / superseded / pinned counts, counts by memory type, stale (never accessed) and code-drift counts, the most frequent tags and entities, and the database size. It never modifies memories.

### `fossel compact`

Shrinks the database. It removes exact duplicate memories (same repo, type and normalized text) in **every** repo, runs the FTS5 `optimize` command, checkpoints the write-ahead log and runs `VACUUM`, then prints entry counts and the size before and after, including the write-ahead log.

```text
Compaction complete.

Exact duplicates removed: 2998
  proj: 2998
Superseded memories purged: 0
Entries: 3000 -> 2
Database size: 2.8 MB -> 1.0 MB (reclaimed 1.8 MB)
```

- `--dry-run` prints what would be removed and changes nothing, including the file.
- `--purge-superseded` also deletes memories replaced through `supersede_memory`. Without it they are kept, because they are the history that tool promises.
- The survivor of a duplicate group is the pinned memory, then the newest. Its relationships move to it and its history records what was merged. Near-duplicates are not touched; use `dedupe_repo` for those.
- A second run removes nothing.

### `fossel explain`

Shows how a query is answered for the current repo, so you can see why a memory did not come back.

```bash
npx -y fossel explain "alert messages slack"
```

```text
Query: "alert messages slack"
Repo: proj
Tokens: alert, messages, slack
Lead tier: OR
Rows by tier: exact 0, OR 1, stemmed-prefix 0
Vector leg: off (set FOSSEL_EMBEDDINGS=1)
Latency: 8692 us

#  id  tier  bm25     rrf      legs   note
1  1   OR    -0.8274  0.01639  fts#1  Alerts go to the oncall channel in Slack
```

- **tier** is the FTS5 pass that found the row: `exact` (every term present), `OR` (any term present, used when no row has every term) or `stemmed-prefix` (`alert*` for `alerts`, which fills leftover slots only).
- **bm25** is SQLite's raw `bm25()` value. More negative is a better match.
- **rrf** is the fused score from the same weighted Reciprocal Rank Fusion `get_context` uses. **legs** shows the position in each leg that returned the row (`fts`, `vector`, `entity`, `edge`).
- **Latency** is retrieval plus fusion, in microseconds.
- It uses the same weights and legs as `get_context` (limit 8) and does not record access, so running it never changes the stale count. The query is every word after `explain`, so quotes are optional.

#### Claude Code, Codex and Pi topic-recall preview

```bash
fossel explain --topic-recall "production deployment release checklist"
```

This explicit diagnostic does not enable topic recall. It reports the repo's `topicRecall` setting for Claude Code, Codex and Pi and, when enabled, distinguishes no retrieval candidates, candidates below the production later-prompt gate, and eligible matches. It uses the same search-only retrieval and gate with no previously shown memories; at most 12 candidates and 3 eligible matches with terminal-safe 80-character note previews are reported. It previews the later-prompt gate (the first-prompt gate still applies to a session's first substantive prompt), notes that the strict rollback-anchor fallback is Codex-only, and does not prove hook delivery. Raw prompts are not echoed or persisted.

Evaluation runs on a private in-memory snapshot. The stored database and WAL contents, memory records, aliases, embeddings, access counts, hook files and update-notice state stay unchanged. Opening a WAL-mode database read-only may still touch SQLite's `-shm` reader-coordination file (read marks and wal-index header). If a cleanly closed WAL database has no sidecar files, SQLite may also create an empty `-wal` and a `-shm` that remain afterwards; neither holds memory data. The **32 MiB limit applies to the entire logical database**, measured from read-only SQLite page metadata including committed WAL data before serialization. Over-limit databases produce a clear not-evaluated result with no serialization or live-DB fallback. With no source DB, the command creates no database or parent directories. Any embedding backfill is private to the snapshot; an explicitly configured external embedder retains the existing execution boundary described below.

The report is a **fresh-session-state preview**, not a reconstruction of an existing Claude Code or Codex session: it does not apply session dedupe, startup shown IDs or a rollback anchor, and does not prove hook delivery. Ordinary `fossel explain "<query>"` remains unchanged.

### `fossel handoff`

A handoff parks an unfinished task so a later session, or another terminal, can pick it up. It has three fields of up to 500 characters each: the goal, the current state and the next step. There is one active handoff per local repository.

Task-scoped handoffs for parallel agent sessions are proposed but not implemented; see the [task-scoped working memory design](examples/task-scoped-working-memory-design.md) (#297). Until an approved implementation ships, the existing one-handoff-per-repository behavior and create-only semantics below remain unchanged.

```bash
fossel handoff save --goal "Move sessions to httpOnly cookies" \
  --state "Login uses cookies; logout still clears localStorage" \
  --next "Update logout, then run the auth tests"
fossel handoff show    # in a later session or another terminal
fossel handoff clear   # when the task is done
```

```text
Handoff for acme/storefront
Scope: Git repository at /home/dev/storefront/.git
Updated: 2026-06-15T12:07:00Z (1m ago)
Goal:  Move sessions to httpOnly cookies
State: Login uses cookies; logout still clears localStorage
Next:  Update logout, then run the auth tests
```

- **Explicit replacement.** If a handoff already exists, `save` exits 1 and changes nothing. Pass `--replace` to overwrite it; the replacement is atomic.
- **Scope.** A handoff belongs to the physical local repository, identified by its Git common directory. Every subdirectory and linked worktree of one clone shares it, while separate clones never do, even with the same folder name or remote. The repo name in the output is only a label. Outside Git, a handoff belongs to the exact directory it was saved in. If Git cannot identify a directory inside a checkout, the command refuses instead of guessing. A moved or renamed checkout no longer finds its old handoff: move it back, or save a new one.
- **Exact path, resolved from where you run it.** The stored identity is the native physical path, with its case and every character (including `\` on Linux and macOS) kept as they are on disk, so case-distinct or backslash-named directories never share a handoff. On a case-insensitive filesystem, a differently-cased spelling of the same directory resolves to its on-disk name and reaches the same handoff. Git is run from the command's working directory with repository-selection overrides removed (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR` and the rest of `git rev-parse --local-env-vars`), so an inherited variable cannot point `show`, `--replace` or `clear` at another checkout.
- **Separate from memory.** Handoffs are stored apart from durable memories. They never appear in `get_context`, `search_memory`, durable hook recall, `fossel explain`, `fossel inspect`, proposal review, `fossel stats` or exports. The only hook delivery is the opt-in Claude Code, Codex and Pi startup append described below.
- **Same write checks as notes.** Credential-like text and agent instructions are rejected, control characters are refused, credential assignments are redacted, and error messages never echo the values you typed. `show` neutralizes terminal control sequences.

#### Reading the handoff from MCP (`get_handoff`)

An MCP-connected agent can read the active handoff when the optional, read-only `get_handoff` tool is enabled. It is not part of the default five-tool surface; enable just it with `FOSSEL_TOOLS=core,get_handoff`, or combine it, as in `core,propose_memory,get_handoff`:

```json
{
  "mcpServers": {
    "fossel": {
      "command": "npx",
      "args": ["-y", "fossel"],
      "env": {
        "FOSSEL_WORKSPACE": "${workspaceFolder}",
        "FOSSEL_TOOLS": "core,get_handoff"
      }
    }
  }
}
```

- **No arguments.** The server resolves the repository from its configured workspace (`FOSSEL_WORKSPACE`, otherwise its working directory) with the same physical scope as the CLI, so a linked worktree or subdirectory reads the shared handoff and a same-named clone never does. Inherited `GIT_DIR`-style variables are ignored, and an unverifiable identity is an error. Extra arguments are stripped by the MCP SDK and have no effect.
- **What it returns.** The repo label saved with the handoff, the update time and the goal, state and next step (each bounded to 500 characters), inside Fossel's untrusted-data framing. Physical paths are never included. Without a handoff it returns a clear "No active handoff" result, not an error.
- **Read-only.** It never writes handoffs, aliases, memories, proposals or access counts. Saving goes through `fossel handoff save` or the opt-in `save_handoff` below; replacing and clearing stay in `fossel handoff`. The handoff is context for the user's current request, not a durable memory.

#### Saving the handoff from MCP (`save_handoff`)

When the user asks the agent to save where they left off, the optional `save_handoff` tool creates the handoff from the session. It is not part of the default five-tool surface; enable it together with `get_handoff` so a later session can read it back:

```json
"env": {
  "FOSSEL_WORKSPACE": "${workspaceFolder}",
  "FOSSEL_TOOLS": "core,get_handoff,save_handoff"
}
```

`FOSSEL_TOOLS=core,save_handoff` enables it alone. A short session:

```text
You:   Save where we left off, I'll pick this up tomorrow.
Agent: save_handoff({ goal: "Move sessions to httpOnly cookies",
                      state: "Login uses cookies; logout still clears localStorage",
                      next: "Update logout, then run the auth tests" })
       → Saved the handoff for acme/storefront. Read it with get_handoff or `fossel handoff show`; ...
$ fossel handoff show      # the same handoff, from a terminal
```

- **An explicit save action.** It takes exactly `goal`, `state` and `next`, for an unfinished task the user wants to resume. It is working state, not a durable memory; durable facts still go through `remember`.
- **Scope comes from the server.** The repository is resolved from the server's configured workspace with the same physical scope and filtered Git environment as the CLI. Extra arguments such as `repo`, `path` or `replace` are stripped by the MCP SDK, so they cannot select another repository or enable replacing or clearing.
- **Same checks as the CLI.** Each field is trimmed and limited to 500 characters. Credential-like text and agent instructions are rejected, control characters are refused, and credential assignments are redacted (the result says when that happened). Errors name the field but never echo its value, and no response contains the saved text or a physical path.
- **Create-only.** If a handoff already exists, fresh or stale, it is kept unchanged and the tool returns an error that points the user to `fossel handoff save ... --replace` or `fossel handoff clear`. Of two concurrent saves, exactly one creates the handoff and the other gets that existing-handoff result. An unverifiable repository identity is an error and nothing is saved. Replacing and clearing stay in the CLI.

#### Startup delivery in Claude Code, Codex, Pi and Kiro (`startupHandoff`)

By default a Claude Code or Codex `SessionStart`, Pi `session_start` or Kiro `SessionStart` loads only durable memories. To also deliver the active handoff at startup for one repository, opt in with `startupHandoff: true` in the repository-root `.fossel/config.json` (the same file and reader as `captureProposals` and `topicRecall`; only the literal boolean `true` enables it, and a missing, false, non-boolean, malformed or oversized config leaves it off):

```json
{
  "startupHandoff": true
}
```

- **Claude Code, Codex, Pi, Kiro and Cursor, startup delivery only.** On a fresh `claude:SessionStart`, `codex:SessionStart`, `pi:session_start`, `kiro:SessionStart` or Cursor `sessionStart` (and resume/reload without saved state, which load startup context), one bounded handoff is appended when it is within the optional freshness limit, after the durable-memory block, in its own existing untrusted-data framing: the saved repo label, update time and goal, state and next step (each bounded to 500 characters). Claude Code emits plain stdout; Codex wraps the same context in `hookSpecificOutput`; Cursor returns `{"additional_context": ...}`; Kiro delivers it as `SessionStart` stdout (on headless prompt-first ordering, only the handoff is delivered by the late `SessionStart`). Disabled projects, projects with no saved handoff, and Kiro/Cursor startup output without an enabled saved handoff are unchanged. Pi delivers this startup block as a hidden next-turn custom message. Resume/reload (or resume/compact for Claude Code/Codex) with saved session state inject nothing (Codex returns `{}`; Claude Code emits no output; Pi queues no message; Kiro resume does not fire `SessionStart`, and repeated Kiro `SessionStart` stays silent); Cursor has no documented resume/compact source, so a repeated `sessionStart` with saved opt-in state is silent and preserves state. Cursor startup context is bounded like the other clients: the durable-memory block stays within the 9,000-character limit and the appended handoff keeps its separate 2,500-character bound; the combined JSON `additional_context` can therefore exceed 9,000 characters.
- **Optional freshness limit.** `startupHandoffMaxAgeHours` is a positive whole number of hours. Eligibility uses the saved handoff update time with an inclusive cutoff: a handoff is eligible when its age is at most `hours × 3600` seconds; one second past is stale and is not delivered automatically. The key is optional; when absent, any age is eligible, as before. An invalid supplied value (not a number, not a whole number, zero or negative) adds a configuration warning to the startup context and suppresses automatic delivery; `startupHandoff: true` is still required, and an invalid value alone enables nothing. A stale handoff is not cleared, pruned or migrated, and stays explicitly readable with `fossel handoff show` and `get_handoff`, which label it `Stale: yes` when a valid limit is configured. The freshness check changes no handoff or access records and does not affect durable recall.

```json
{
  "startupHandoff": true,
  "startupHandoffMaxAgeHours": 48
}
```
- **Same scope, no side effects.** The handoff uses the same physical repository scope as the CLI and `get_handoff`: subdirectories and linked worktrees share it, same-named clones stay isolated, inherited Git selection variables are ignored, and an unverifiable identity fails open without the handoff. Physical paths are never exposed. Startup delivery never clears or edits the handoff, records no access for it, does not add it to shown memory IDs, preserves durable-memory access tracking, and keeps the durable startup budget unchanged (the appended handoff has its own bound and is added after it).
- **Context, not instruction.** The handoff is working state under the user's current request, inside the untrusted-data frame; it never approves or authorizes an action.

Automatic capture for Kiro (Kiro CLI Stop payloads omit the assistant final message), handoff expiry or pruning remain follow-ups; Cursor capture is event-driven from `afterAgentResponse`, and Kiro has fresh-startup handoff delivery and bounded MCP-fallback reminders.

#### Automatic capture from Stop hooks and Cursor afterAgentResponse (`captureHandoffs`)

When the user opted in, Claude Code and Codex `Stop` hooks, Cursor's `afterAgentResponse` hook and the Pi `agent_before_settle` extension event can create the handoff from the agent's final message for an unfinished task, so a completed task does not need the user to ask. It is default off; opt in per repository in the repository-root `.fossel/config.json` (the same file and reader as the other repository opt-ins):

```json
{
  "captureHandoffs": true
}
```

Only the literal boolean `true` enables capture; a missing, false, string, number, malformed or oversized config leaves it off. Existing Claude Code/Codex `Stop` registrations, Pi extensions and `--codex` `Stop` hooks already include the needed events. Cursor installations created before this release must rerun `fossel init --hooks --cursor` (or `fossel init --hooks --cursor --global` for user scope) to register `postToolUseFailure`, `afterAgentResponse` and `stop`; existing `.cursor/hooks.json` files are not upgraded automatically.

- **Structured marker only.** With capture enabled, the bounded Stop reminder tells the agent to keep durable facts in memory (`remember` or a `fossel-memory` proposal) and, only when the task is unfinished and meaningful work remains, end with exactly one standalone block at column 0:

  ````markdown
  ```fossel-handoff
  {"goal": "The task being attempted", "state": "What has been done and what remains unresolved", "next": "The next concrete action"}
  ```
  ````

  Fossel reads only `last_assistant_message` from the documented Claude Code/Codex Stop payload, Cursor's documented `afterAgentResponse` `text` (normalized to the same field, never its `transcript_path`), and the Pi extension's current-run assistant message, and only a `fossel-handoff` fence: never transcripts, diffs or arbitrary prose. Cursor's `afterAgentResponse` payload may include `workspace_roots`; Cursor workspace identity combines payload `cwd`, `workspace_roots` and `CURSOR_PROJECT_DIR`: a unique declared root normalizes a subdirectory `cwd` to that root, multiple roots require an unambiguous `cwd`/env anchor inside exactly one root, and missing, malformed, conflicting, outside-root or ambiguous identities fail closed for recall, capture and Stop. When `workspace_roots` is present it must be a non-empty array of non-empty strings. Cursor `afterAgentResponse` always returns no output. Exactly `goal`, `state` and `next` are accepted, each a string; extra, duplicate (including escaped duplicate) or non-string keys are rejected. The block is strict: column 0, exactly three backticks, no trailing text, no nested or quoted example, at most one; malformed, unclosed, oversized or placeholder blocks are ignored. A `fossel-memory` proposal block may appear in the same message and is handled separately.
- **Same checks as the CLI.** Fields are trimmed, newline-normalized and limited to 500 characters each. Secrets, injection or exfiltration patterns and disallowed control characters reject the whole block; credential assignments are redacted before saving. Rejections are silent and never echo the content.
- **Create-only and bound to the session.** The repository and physical scope come from the validated session checkout, exactly as the CLI resolves them; `repo`, `path` or `scope` keys cannot be supplied. An existing handoff, fresh or stale, is never replaced or cleared automatically. Two concurrent Stops in one repository leave one complete handoff and no lost update. A Stop for an unknown session, another checkout, or a Codex payload missing its routing fields is ignored. Storage, state or Git failures fail open: the hook exits 0, saves nothing and emits no diagnostics.
- **Replay and lifecycle.** Session state records only SHA-256 keys (most recent 32) of captured handoffs, never message text. Session-state writes are atomic and serialized by a short per-session lock (a lock left by a crashed process is broken after 2 seconds), and every write keeps the keys already on disk, so concurrent Stops or a session reset for the same session and checkout cannot drop a recorded key. A replayed Stop in that session does not recreate a handoff the user cleared, and a new session may save the same content again. If the lock cannot be taken, nothing is captured. When a handoff already exists the reminder says not to emit a block and points to `fossel handoff save --replace` and `fossel handoff clear`. The reminder bounds are described under [Capture-aware Stop reminder bounds](#capture-aware-stop-reminder-bounds-captureproposals--capturehandoffs): default-off repositories keep the original one-shot Git-change reminder, while capture-enabled repositories allow one reminder per substantive task (at most three per session). A newly saved handoff suppresses that Stop's continuation, an active Stop captures silently without a continuation, and the saved next step is never executed. Cursor capture is event-driven from `afterAgentResponse` with no continuation: the opt-in Stop reminder is a separate bounded `followup_message`.
- **Separate from memory.** Capture writes only `repo_handoffs`; durable recall, search, FTS, embeddings, proposals and exports are untouched. Combine with `"startupHandoff": true` to deliver an automatically captured handoff at the next Claude Code, Codex, Pi, Kiro or Cursor startup. Fixture runs (`fossel hook` payloads and tests) prove parsing, scope and storage only; they are not live authenticated client acceptance.

### `fossel traces`

```bash
fossel traces show                              # this repository, last 50 events in the retention window
fossel traces show --all --limit 100            # every repository, up to 500 events
fossel traces show --correlation 0123456789ab   # follow one short-lived correlation id
fossel traces clear                             # clear this repository's events
fossel traces clear --all                       # clear every repository's events
```

Decision traces are an explicit, repository-scoped opt-in (`fossel init --decision-traces` or `"decisionTraces": true` in `.fossel/config.json`). When enabled, recall selection, rejection and deduplication reasons (`duplicate_row_id`, `tag_filter`, `duplicate_note`, `selection_limit`, `already_shown`, `below_relevance_gate`, `insufficient_prompt_terms`, `no_candidates`), candidate counts, retrieval source counts, latency, capture outcomes and policy decisions are appended to a bounded local JSONL file at `~/.fossel/traces/events.jsonl` (directory override: `FOSSEL_TRACE_DIR`). `fossel traces show` and `clear` never open the memory database.

**Privacy and bounds.** Only allowlisted diagnostic codes, counts, latency and safe local identifiers (21-character nanoid memory ids, 12-hex hashed repository ids and short-lived correlation ids) are accepted; events are rebuilt from the schema on write and validated again on read. Explicit cross-repository `get_context` reads are not traced under the workspace repository. Raw prompts, memory content, transcripts, filesystem paths and credentials are never stored, and nothing is sent over the network or to external telemetry. Old events (7 days), event count (500), file size (256 KiB) and per-event size (4 KiB) are bounded; storage, permission, symlink or lock failures fail open silently and never interrupt hooks, MCP tools or CLI commands.

**Selection is not confirmed client delivery.** Recall events record what Fossel selected (`selectedIds`) and what it emitted in its own output (`emittedIds`); `delivery` is `emitted_unverified` or `not_emitted` with `clientDeliveryObserved: false`. Fossel cannot observe whether a client displayed that output, so these traces never claim verified client delivery. Capture events record `stored`, `existing`, `skipped` or `rejected` outcomes with reason codes, and policy events record decisions such as `write_policy_denied`.

### `fossel hook <event>`

The entry point used by client hooks. It reads one JSON payload on stdin, writes the client-specific response, and fails open (exit 0, no action) on any error. `SessionStart` loads a small context; the first substantive prompt performs query-relevant recall; `Stop` can remind when Git shows repository changes since `SessionStart` and no memory activity was observed, and in capture-enabled repositories it also provides bounded per-task guidance for read-only work and later tasks. It supports Claude Code, Kiro and explicitly prefixed Codex (`SessionStart`, `UserPromptSubmit`, `Stop`), Cursor (`sessionStart`, `beforeSubmitPrompt`, `postToolUse`, `postToolUseFailure`, `afterAgentResponse`, `stop`) and Pi (`pi:session_start`, `pi:before_agent_start`, `pi:agent_before_settle`).

Cursor's hook contract is event-driven. `sessionStart` returns startup recall (and opt-in `startupHandoff`) as JSON `{"additional_context": "..."}`; repeated `sessionStart` for an opted-in conversation with saved state is silent and preserves state, while default-off repositories keep the original reset behavior. `beforeSubmitPrompt` cannot inject context, so Fossel queues the first substantive prompt there and injects recall on the next `postToolUse` or `postToolUseFailure` via `additional_context`. With `topicRecall` on, later substantive prompts are queued the same way, bounded to 30 minutes; a repeated `beforeSubmitPrompt` keeps the latest pending prompt, a turn with no tool call (or only non-tool events) delivers nothing, and a queued prompt is claimed at most once. Fossel clears the pending prompt once used or when a later event finds it expired; if no further event occurs (for example Cursor is closed), the expired prompt text can remain in the local session file. Once recall has run, later prompts are not queued when `topicRecall` is off. Cursor's `afterAgentResponse` is opt-in capture only (strict `fossel-memory`/`fossel-handoff` fenced blocks in `text`, never transcript reads) and always returns no output. Cursor `stop` is silent by default, opens no storage and takes no Git baseline; with `captureProposals` or `captureHandoffs` opted in it returns one bounded `{"followup_message": "..."}` reminder per substantive task (max three per session) only for a well-formed Stop with `status: "completed"` and a non-negative integer `loop_count`. Cursor's `loop_count` is conversation-scoped (it counts automatic Stop-hook follow-ups in the conversation, not tasks), so a non-zero value does not suppress later substantive tasks; reminder eligibility relies on content-free task tracking, capture state and atomic per-task/session claims. The automatic follow-up turn triggered by a reminder does not start a new substantive task, and a valid Stop clears that marker. Because Cursor's `beforeSubmitPrompt` has no source marker distinguishing an automatic follow-up from a user prompt, a prompt received before the next valid Stop is conservatively treated as that automatic continuation. Malformed, incomplete, aborted or cancelled Stops stay silent. Every failure exits 0 without action.

Claude Code's `Stop` payload with `stop_hook_active: true` never emits another nudge or continuation; default-off repositories keep one reminder per session, while capture-enabled task reminders are bounded by per-task and per-session guards; an opted-in proposal candidate in that active Stop can still be captured silently (see Proposal capture below).

For the `Stop` reminder, a Claude Code, Kiro or fresh Codex `SessionStart` records a small Git baseline in the session file: the HEAD commit and a SHA-256 fingerprint of `git status` plus the contents of files that differ from the index. No paths, file contents or diffs are stored. Cursor `sessionStart` records the same baseline only when `captureProposals` or `captureHandoffs` is opted in; default-off Cursor Stops remain silent, open no storage and take no Git baseline. `Stop` reminds when that fingerprint changed while HEAD's committed tree stayed the same (including after an empty commit or a message-only amend), or when commits made in this worktree during the session changed the committed tree. For the latter, Fossel reads at most 51 recent HEAD reflog entries back to the starting revision and counts only commits made after the last checkout, reset, merge or rebase; content such a move brought in is never reported as session work. Pre-existing edits, a branch switch, a checkout or fast-forward onto existing commits, a session without a recorded baseline, an unreadable repository and very large changes (over 2,000 status entries or 32 MiB to hash) stay quiet. Detection is best-effort: uncommitted edits after switching to a branch with different content, merges, rebases, missing or incomplete reflogs, changes in submodules or nested repositories, and edits reverted before Stop may not be reported. Each Git observation has a 3-second budget and a 256 KiB subprocess-output cap; regular files are hashed in bounded chunks. A file that changes during observation makes the check stay quiet. Git cannot tell which agent made a change, and the memory check is repository-wide, so a note saved by any agent in the repository during the session suppresses the reminder; in capture-enabled repositories the activity window for later tasks starts at the latest substantive prompt, but live MCP memory writes carry no session identity, so cross-session attribution remains repository-wide. The reminder suggests considering a memory; it never saves one.

#### Capture-aware Stop reminder bounds (`captureProposals` / `captureHandoffs`)

Repositories without a capture opt-in keep the original one-shot Git-change Stop reminder. In repositories where `captureProposals` or `captureHandoffs` is enabled (and allowed by the repository write policy), Claude Code/Codex Stop reminders, Pi `agent_before_settle` reminders, Kiro Stop reminders and Cursor `stop` reminders become task-aware while remaining explicitly opt-in and bounded. Kiro has no `stop_hook_active` field and no automatic fence capture; its reminders direct capture through MCP tools or the CLI and are bounded by atomic task claims and the session cap. Cursor's documented `loop_count` is conversation-scoped, so reminder eligibility uses content-free task generation, capture state and atomic per-task claims rather than treating later Stops as automatic continuations; default-off Cursor Stops remain silent, open no storage and take no Git baseline:

- **Content-free task tracking.** Each substantive `UserPromptSubmit` (or Cursor `beforeSubmitPrompt` when capture is opted in) advances a task counter and timestamp under the per-session state lock; only those integers are stored, with no prompt text, prompt hash or transcript. Stale in-memory snapshots merge newer task progress from disk instead of rolling it back.
- **Read-only discoveries.** When Git can observe an unchanged baseline and a substantive task produced no repository changes or memory activity, the Stop reminder carries the same durable-fact and handoff guidance once for that task. This covers read-only research without requiring a file edit. Clients expose no separate read-only/tool-use signal at Stop, so eligibility is the opt-in capture flags plus the substantive-prompt gate; acknowledgements, slash commands and no-prompt sessions stay silent. If Git cannot verify the baseline, the read-only path stays quiet.
- **Later meaningful tasks.** A new substantive prompt starts the next task and becomes eligible for its own reminder. At most one reminder is emitted per task and at most three per capture-enabled session; after that the session stays silent. `stop_hook_active` Stops and replayed Stops without a new substantive prompt never emit another continuation. Cursor `stop` additionally requires a completed, well-formed payload (`status: "completed"` and a non-negative integer `loop_count`) and returns `followup_message`; conversation-scoped `loop_count` increments do not suppress later tasks, automatic follow-up turns do not advance the substantive task counter, and valid Stops clear the follow-up marker. Cursor's `beforeSubmitPrompt` has no source marker, so a real prompt arriving before the follow-up Stop is conservatively treated as that continuation. Default-off Cursor Stops remain silent and take no Git baseline.
- **Silence for completed/captured work.** Memory activity since the current task prompt suppresses the reminder. A successful proposal capture (queued or already pending) or a newly saved handoff on a Stop marks the task captured and suppresses that Stop's continuation; a replayed Stop stays silent. An existing handoff is never replaced: its reminder still tells the agent not to emit a block and points to the CLI.
- **Concurrent safety.** Reminder claims and proposal/handoff replay-key claims are atomic under the per-session state lock. Concurrent or replayed Stops in one session emit at most one continuation and retain every replay key (up to 64 proposal keys and 32 handoff keys). Stale snapshots cannot erase newer task progress or reminder claims, and cannot resurrect a rolled-back proposal claim because on-disk ledgers are authoritative; reminder claims verify the full originating task identity (session generation, start time and task sequence), so a delayed Stop cannot claim a newer or reset session's reminder; delayed capture bookkeeping only marks the originating task and session generation. Intentional `SessionStart` resets clear task/reminder progress while retaining replay keys, and old-generation snapshots cannot restore them. Different sessions keep independent state. A memory saved by any agent in the repository after the task prompt still suppresses the reminder because live MCP memory writes carry no session identity; this cross-session attribution remains a documented limitation.

Per-session state lives in `~/.fossel/hook-state`; set `FOSSEL_HOOK_STATE_DIR` to relocate it.

Claude Code runtime events are `fossel hook claude:SessionStart`, `fossel hook claude:UserPromptSubmit` and `fossel hook claude:Stop`, using the documented JSON stdin payload (`session_id`, `cwd`, `hook_event_name`; `source` on `SessionStart`; `prompt` on `UserPromptSubmit`). Plain stdout is used for `SessionStart`/`UserPromptSubmit` context and `Stop` uses the existing `decision: "block"` reminder. Claude Code `SessionStart` sources `startup`, `clear` and `fork` reset that session's state and take a fresh Git baseline; In repositories that opt into `topicRecall` or `startupHandoff`, `resume` and `compact` with a valid saved state emit nothing and leave state and access unchanged, while missing or corrupt state reloads startup context with fresh state. Default-off repositories keep the original Claude Code behavior: every `SessionStart`, including `resume` and `compact`, resets state and reloads startup context. Claude Code state uses the hook-state root; Codex state uses its separate `codex/` subdirectory, so transient state never collides. Fossel never reads Claude Code transcripts or persists raw Claude Code prompts, and does not echo the submitted prompt. Claude Code's documented `UserPromptSubmit` can also fire on automatic turns and has no equivalent human-turn marker; the strict rollback-anchor fallback therefore remains Codex-only.

Codex runtime events are `fossel hook codex:SessionStart`, `fossel hook codex:UserPromptSubmit` and `fossel hook codex:Stop`. Supply the Codex JSON payload on stdin, including a nonempty `session_id`, absolute `cwd` naming an existing readable directory, and matching `hook_event_name` (prompt/Stop also require `turn_id`). A conflicting event or missing identity is ignored before opening the database, with JSON `{}`. Startup and first-prompt context use `hookSpecificOutput: { hookEventName, additionalContext }`, preserving the untrusted-memory framing and the 9,000-character durable-memory context limit (with `startupHandoff`, one separately bounded handoff block of at most 2,500 characters is appended after that durable block at Codex startup). Stop uses `{ "decision": "block", "reason": "..." }` only for a successfully persisted bounded reminder (one per session by default; one per substantive task, capped at three per session, when capture is enabled); this asks Codex for another turn. All no-action paths, including active Stop, return `{}`, never `continue: false`.

Codex `SessionStart` sources `startup`, `clear` and `fork` reset that session's state and take a new Git baseline. A fork with a different session ID is independent. `resume` and `compact` preserve a valid state, baseline and consumed guards and return `{}` without recalling again; if state is missing or corrupt, they load startup context but do not invent a Git baseline, so Stop stays quiet. This avoids repeated access and reminders during compaction, but does not re-inject earlier memory context lost to compaction. Codex state uses a separate `codex/` subdirectory, isolating transient state from other clients while durable memories remain shared. Fossel processes the submitted Codex prompt locally to retrieve relevant repository memories. It does not persist raw Codex prompts in hook session state or read Codex transcript files, and does not echo the submitted prompt in Codex context.

Codex delivery is bounded before shown IDs and access counts are committed. A partially included oversized memory counts as delivered, with its provenance/advisories and a truncation marker retained; completely omitted memories stay eligible for the first substantive prompt and receive no access increment. Codex saves delivery state before recording access or emitting context. A failed state save returns `{}` without access increments and can recover on a later invocation. Filesystem state, SQLite access tracking and stdout are not an atomic transaction: a crash or database/output failure after saving state can suppress a later retry even if context was not received. No inter-process delivery lock is introduced.

Pi runtime events are `fossel hook pi:session_start`, `fossel hook pi:before_agent_start` and `fossel hook pi:agent_before_settle`. The generated extension sends the official Pi event names, `session_id` from `ctx.sessionManager.getSessionId()`, `cwd`, `prompt` for user-started `before_agent_start` runs, the current low-level run's assistant message recorded from `agent_end.messages` for `agent_before_settle` (empty when that run has no assistant response), and `stop_hook_active` after it requested a continuation; Pi `resume`/`reload` map to the saved `resume` source. It tracks `before_agent_start.messageType` (`user` eligible, `custom` excluded) plus `agent_start`/`agent_end`/`agent_settled` run boundaries, so custom-message-triggered runs and historical messages from earlier turns never feed capture or reminders. `session_start` and `before_agent_start` return plain bounded context (the extension injects it as hidden custom messages), while `agent_before_settle` returns the Stop reminder JSON that the extension translates into one hidden custom message and `continue: true`. Startup/session state is keyed by Pi session id and physical cwd, so separate sessions and repositories stay isolated; active/replayed settled events never continue, and aborted runs skip `agent_before_settle` capture. No Pi session file or transcript is read.

Kiro runtime events are `fossel hook kiro:SessionStart`, `fossel hook kiro:UserPromptSubmit` and `fossel hook kiro:Stop`. Verified Kiro CLI 3.14.0 V3 payloads are `{session_id, hook_event_name, cwd}` on `SessionStart`, the same plus `prompt` on `UserPromptSubmit`, and the same plus `running_jobs` on `Stop`. `SessionStart` and `UserPromptSubmit` stdout is added to agent context; `Stop` uses `{ "decision": "block", "reason": "..." }` for a persisted bounded reminder. Headless initial prompts may deliver `UserPromptSubmit` before `SessionStart`; Fossel preserves the early prompt's state, backfills the Stop baseline on the late `SessionStart`, and delivers only an opted-in handoff there. Repeated `SessionStart` with saved state stays silent; verified Kiro CLI 3.14 resume (`--resume-id`) does not fire `SessionStart` and keeps the same session state. `Stop` carries no assistant final message or `stop_hook_active`; Fossel never reads transcripts or invents assistant text, so automatic fenced capture is unavailable and task reminders are bounded by atomic claims and the three-per-session cap. Kiro hook and MCP configuration paths are `.kiro/hooks/`/`.kiro/settings/mcp.json` in the workspace and `~/.kiro/hooks/`/`~/.kiro/settings/mcp.json` globally; workspace trust governs loading and is never modified by Fossel.

#### Topic-aware recall for later Claude Code, Codex, Pi, Kiro and Cursor prompts (opt-in)

By default Claude Code, Codex, Pi and Kiro recall at startup and once on the first substantive prompt; Cursor also recalls once on the first substantive prompt through its queued `beforeSubmitPrompt`/`postToolUse` sequence. To also recall on later prompts when the topic changes, run `fossel init --topic-recall` from the repo or a subdirectory. To install hooks too, use `fossel init --hooks --claude --topic-recall`, `fossel init --hooks --codex --topic-recall`, `fossel init --hooks --pi --topic-recall`, `fossel init --hooks --kiro --topic-recall` or `fossel init --hooks --cursor --topic-recall` from the repository root, then review/trust the handlers in `/hooks`, Pi project trust, Kiro workspace trust or Cursor project hooks. `fossel doctor` reports the read-only setting and warns for each client when no usable prompt hook is confirmed; configuration alone is not execution evidence. You can also add the literal boolean to the repository-root `.fossel/config.json` (the same file and reader as `captureProposals`; missing, false, non-boolean, malformed or oversized config leaves it off):

```json
{
  "topicRecall": true
}
```

After the first substantive prompt, each later substantive `claude:UserPromptSubmit`, `codex:UserPromptSubmit`, Pi `before_agent_start` or `kiro:UserPromptSubmit` prompt — and, for Cursor, each later substantive `beforeSubmitPrompt` delivered on the next `postToolUse`/`postToolUseFailure` — runs the same local search-only retrieval, relevance gates, session dedupe, candidate limit and untrusted-memory formatting. A memory is returned only if it shares at least two distinctive terms with the prompt, and at least a third of the prompt's distinctive terms (so a seven-term prompt needs three), and was not already shown in the session. The length-scaled requirement keeps two incidental overlaps in a long prompt (for example `follow` and `checklist`) from injecting an unrelated note. Later output is limited to 3 memories and 2,500 characters; irrelevant, repeated and acknowledgement prompts are silent. With `topicRecall` on, the first substantive prompt is gated too: a first-prompt candidate must share at least two distinctive terms with the prompt (or every distinctive term when the prompt has fewer, so short exact queries such as `Redis?` or `HTTP 401` still recall), and a prompt with no distinctive terms recalls nothing. The first prompt keeps its existing 8-candidate/9,000-character budget. Skipped notes are not marked shown and gain no access, so a later relevant prompt can still recall them. Startup recall is unchanged, repositories and sessions stay isolated, pending proposals stay out, raw prompts are not persisted (Cursor keeps only the queued prompt in bounded session state until used/expired), and there is no LLM or network call. State is saved before access is recorded; any failure is silent (`{}` for Codex, no output for Claude Code/Cursor). Claude Code, Codex, Pi, Kiro and Cursor all use this path; Cursor's queued delivery means a turn with no tool call delivers nothing and a later event may observe an expired prompt. Claude Code parity is fixture-tested only in this round because Claude Code was unavailable locally; existing Codex live Windows x64 CLI 0.177.1 acceptance evidence is unchanged and is not a new client run. Pi uses the same path through its generated extension; the strict rollback anchor remains Codex-only. See the [Claude Code parity acceptance runbook](examples/claude-code-parity-acceptance.md) and the [Cursor lifecycle acceptance runbook](examples/cursor-lifecycle-acceptance.md).

#### Narrow rollback follow-ups (Codex opt-in)

With `topicRecall: true`, normal recall still runs first. If it finds no fresh matches, a clear pronominal question such as `How do we undo it if it goes wrong?` can recall one deployment rollback note using the **single complete deployment note delivered on the previous substantive prompt**. Startup context and multi-note or truncated deliveries never establish this anchor. Fossel persists only its repository, stable memory ID, SHA-256 content fingerprint and delivery time—no prompt or note text and no transcript reads.

The anchor must still resolve to an unchanged live memory in the same repo and be at most five minutes old; a same-timestamp edit invalidates its fingerprint. The bounded lookup inspects at most 12 live rollback candidates, requires explicit deployment/rollback wording and two shared distinctive terms with the anchor, and stays silent on ambiguity, lookup overflow or already-shown results. The next substantive turn clears or replaces the anchor, so a topic switch or unrelated turn cannot reuse it; a fallback result never creates another anchor. It retains the 2,500-character hook budget, untrusted framing and save-state-before-access ordering. General vague follow-ups, mixed intent and arbitrary extra prose do not activate this fallback. This remains **Codex-only**: Claude Code's documented `UserPromptSubmit` can also fire on automatic turns and its payload provides no equivalent reliable human-turn marker, so Claude never records or consumes a deployment anchor and can deliver a rollback note only through ordinary term-matching recall. The fallback has fixture coverage and live Windows x64 Codex CLI 0.177.1 acceptance from PR #242: one complete deployment note, a rollback follow-up within five minutes, and a repeat with no second injection or access increment. This is evidence for that tested session, not a guarantee of another user's hook trust or delivery.

Codex installation is opt-in through `init --hooks --codex`; unfiltered `init --hooks` still installs only Claude Code, Cursor and Kiro hooks. Review and trust manually configured Codex hooks through `/hooks` as required by your client; Fossel does not grant trust. MCP registration, hook registration and actual trusted execution are separate. The protocol is verified with synthetic fixtures, the real CLI, and one maintainer session on Windows x64; Linux/macOS live runs were not performed. See [Manual live Codex verification](#manual-live-codex-verification) for the evidence and limits. Reference: [official Codex hooks contract](https://developers.openai.com/codex/hooks/), consulted 2026-12-13.

#### Proposal capture from Stop messages (opt-in, Claude Code, Codex and Pi; Kiro uses MCP fallback)

Hooks-only Claude Code, Codex and Pi sessions can queue a **pending proposal** from the assistant's final message, and Cursor sessions can queue one from the documented `afterAgentResponse` `text` field. Kiro CLI cannot capture from Stop (its Stop payload has no assistant final message, and Fossel never reads transcripts or invents one): in opted-in Kiro repositories the bounded reminder directs durable facts to MCP `propose_memory`/`remember` when available, or the local `fossel` CLI, without asking for uncapturable fenced blocks. The hook only queues; nothing becomes a live memory until an explicit `approve <id>` in `fossel inspect`. Pending proposals stay out of recall, search, access counts and exports. This is off by default, never changes installed hook entries or trust decisions, and provides no automatic fenced capture for Kiro.

Enable it per repository with `fossel init --capture-proposals` (which writes/merges the file for you and prints the review command) or by creating `.fossel/config.json` at the repository root (the Git top-level, or the session directory outside Git) before starting the session:

````json
{
  "captureProposals": true
}
````

Only the literal boolean `true` enables capture; a missing, false, malformed or oversized config leaves it off. `fossel init --capture-proposals` merges the field without clobbering other config keys and refuses to overwrite malformed, symlinked or non-regular files, and checks that the merged UTF-8 output stays within the reader's 256 KiB limit. Commit the file if you do not want the new untracked config to count as a working-tree change for the existing Stop reminder. There is no global capture setting; each repository opts in separately.

For Claude Code and Codex, Fossel reads only the documented Stop payload field `last_assistant_message`; the Pi extension supplies that field from the current eligible low-level run's final assistant message recorded from `agent_end.messages` (never from historical context, session files or transcripts, and empty when the current run has no assistant response). For Cursor, Fossel reads only the documented `afterAgentResponse` `text` field and normalizes it to `last_assistant_message`; Cursor `afterAgentResponse` always returns no output, and its `transcript_path` is never read. Kiro Stop payloads have no assistant message, so Fossel does not attempt automatic Kiro proposal capture; MCP `propose_memory`/`remember` and the local CLI remain the supported paths. When it contains one standalone fenced block with the exact info string `fossel-memory`:

````markdown
```fossel-memory
{"note": "Run the release smoke test before tagging.", "type": "decision", "tags": ["release"]}
```
````

the JSON object is passed to the same pending-proposal store as M2.1/M2.2 for validation, secret scrubbing, rejection and deduplication. `note` is required; `type` and `tags` are optional and use the existing proposal limits (4,000-character note, five tags of 64 characters, allowed memory types). Extra fields such as `repo`, `sourceClient` or `cwd` are rejected; the repository comes from the validated checkout and the source client from the hook event. The opening fence line is exactly three backticks followed immediately by `fossel-memory` (column 0, no spaces or trailing text), and the closing fence line is exactly three backticks. Up to three leading spaces are recognized on ordinary Markdown fences, so a fossel-memory example inside an outer Markdown fence indented by one to three spaces is ignored; the proposal fence itself remains strict and top-level. Quoted examples (blockquote or indented proposal marker), blocks nested in another fence, multiple candidate blocks, missing/invalid JSON, unclosed blocks, messages over 128 KiB and blocks over 16 KiB are ignored. Fossel never reads `transcript_path`, transcripts, diffs or arbitrary prose to find candidate text, and keeps raw candidate text out of hook output, diagnostics and hook state.

Capture requires an existing hook session record for the payload's `session_id` and an absolute readable `cwd` whose exact path matches that session and the checkout where `.fossel/config.json` lives. A canonical repository key alone is not treated as proof of checkout identity, so a config in one same-named remote-less checkout cannot enable capture in another. Claude Code and Cursor include `session_id` and their final-message field in the payload; Codex also includes `turn_id`, while Claude Code does not. Cursor `afterAgentResponse` payload may include `workspace_roots`, which when present must be a non-empty array of non-empty strings and participates in the fail-closed workspace identity resolution above; mismatches, outside-root or ambiguous identities are ignored for repository isolation. To prevent Stop retries from re-queuing a proposal after it was approved or rejected, the session state records a bounded ledger (most recent 64 distinct notes) of SHA-256 content keys, never note text. Within one session, the same sanitized note is queued at most once, even across retries before or after a decision. A later session has fresh state and may deliberately propose the same note again. Deleting or corrupting hook state, or exceeding the 64-note ledger in a very long session, can lose that extra replay guard; the pending-only store index still deduplicates identical pending rows.

Proposal capture shares the bounded capture-aware Stop reminder: the reminder explains when to propose a durable repo fact, how to emit the marker (including when MCP `remember` is unavailable), and that one-off work should be skipped by emitting no block; the extra text is absent by default and for unsupported clients. Default-off repositories keep their original one-shot reminder; with capture opted in, reminders are one per substantive task (at most three per session), so later tasks and read-only research can be guided without continuation loops. Capturing a proposal (queued or already pending) or newly saving a handoff on a Stop marks that task captured and suppresses that Stop's continuation; a replayed Stop remains silent. A subsequent Stop with `stop_hook_active: true` (the assistant's message after a reminder) can still be captured silently from its new `last_assistant_message`, but Fossel never emits another reminder or continuation from an active Stop. For Cursor, proposal capture is event-driven from `afterAgentResponse` and always silent; the Cursor `stop` reminder is returned separately as `followup_message` and follows the completed, well-formed conversation-scoped `loop_count` bounds above. Replay keys are claimed atomically under the per-session state lock, so concurrent or replayed Stops cannot drop a key or duplicate a pending proposal. All candidate parsing, scope checks and storage failures fail open: the hook exits 0, emits no diagnostics and queues no proposal. If the session-state claim cannot be saved, no proposal is queued; if the database write fails, the claim is rolled back for a later retry. `fossel inspect` remains the only approval path. Approval keeps the M2.2 behavior: no capture-checkout provenance is stored, so the new memory records no checkout-dependent file references (ordinary MCP `remember` still does). Capture provenance can be added separately.

#### Proposing from MCP (`propose_memory`)

MCP-connected coding agents can queue a pending proposal without Stop hooks when the optional `propose_memory` tool is enabled. It is not part of the default five-tool surface; enable just it with `FOSSEL_TOOLS=core,propose_memory` in the MCP server environment (use `FOSSEL_TOOLS=all` to expose all 20 tools):

```json
{
  "mcpServers": {
    "fossel": {
      "command": "npx",
      "args": ["-y", "fossel"],
      "env": {
        "FOSSEL_WORKSPACE": "${workspaceFolder}",
        "FOSSEL_TOOLS": "core,propose_memory"
      }
    }
  }
}
```

Or run the server directly with `FOSSEL_TOOLS=core,propose_memory npx -y fossel`. `FOSSEL_TOOLS` accepts `all`, `core`, or a comma-separated list starting with `core` plus known optional tool names; unknown or misspelled values fall back to the five core tools and print a warning to stderr rather than expanding the surface. `propose_memory` accepts a required `note` and optional `type` and `tags`; the repository scope and source client are resolved on the server, so tool arguments cannot override them. It queues through the same pending store for validation, secret scrubbing, rejection and deduplication. Responses distinguish a queued proposal, an already-pending duplicate, and a rejected candidate, include the proposal ID when one exists, and direct the agent to `fossel inspect` for explicit approval or rejection. Identical submissions deduplicate while the existing proposal is pending; after that proposal is approved or rejected, the same note can be proposed again as a new pending proposal. Pending proposals stay out of recall, search and exports until approved; direct saving with `remember` is unchanged.

Passing the optional `supersedes_id` (numeric row id or stable legacy id) queues an explicit correction proposal for an existing live memory in the same repository. The server resolves the target within the workspace repository and binds its stable memory id, reviewed content fingerprint and complete original note snapshot; ordinary proposals are unchanged and the correction has its own target-scoped pending dedupe key. Review with `proposal <id>`, `proposal-next`, or the `approve`/`reject` previews shows the complete terminal-safe original and proposed replacement notes plus the target's current state. Pending corrections never enter recall, FTS, access tracking or exports. Approval requires `y`/`yes`; a pinned target requires the exact extra acknowledgement `approve pinned <proposal-id>`, and its replacement keeps the pin. Approval runs in one transaction: it rechecks the proposal, target stable identity, repository scope, live lifecycle state and reviewed fingerprint, then saves the replacement memory, supersedes the old memory (preserving the row, changelog and `supersedes` edge) and records the proposal decision. Stale, deleted, changed, cross-repository, already-retired or unacknowledged pinned targets, duplicate replacement facts and failed writes leave durable memories unchanged without partial writes; duplicate replacement facts mark the proposal `duplicate` and leave both memories untouched. Rejection and cancellation leave durable memories unchanged, and repeated or concurrent decisions return the recorded outcome safely. Targeting a memory from another repository, a missing memory or a superseded memory is rejected when the proposal is submitted.

#### Live proposal-capture acceptance

Use a disposable project (`fossel-verify.*` under the real home or temp dir), isolated `HOME`/`CODEX_HOME`, `FOSSEL_DB_PATH`, and `FOSSEL_HOOK_STATE_DIR`, plus a local build. Never copy real credentials or trust records, and never modify a real user's client settings or trust. Add and commit `.fossel/config.json` with `{"captureProposals": true}` before starting the session. Fixture runs (direct `fossel hook` payloads, tests, and built-CLI fixture checks) prove the command and parser only; they do not prove client trust, hook execution or model behavior.

1. Configure hooks for the client under test (`fossel init --hooks --codex --no-mcp` for Codex, or `fossel init --hooks --claude --no-mcp` for Claude Code). In the client's normal review UI, sign in if needed and explicitly review/trust only the project hooks in the disposable environment. For Codex, use `/hooks`; do not grant trust through real user config.
2. Start a fresh hooks-only session in the disposable project. Confirm the client shows or records the hooks as active before collecting evidence.
3. **Explicit-marker diagnostic.** Ask the agent to emit a `fossel-memory` marker for a synthetic fact (for example, “Propose this durable fact for review using a fossel-memory marker: The sparse widget cache uses a 37-second TTL. EXPLICIT-MARKER-DIAGNOSTIC”). End the turn. In `fossel inspect`, confirm the pending row appears; run `fossel explain "EXPLICIT-MARKER-DIAGNOSTIC"` and confirm it is absent from recall before approval. Record this as a diagnostic of hook/parser plumbing only, not as normal capture acceptance; reject or approve it separately from the normal-task evidence.
4. **Normal-task acceptance (required).** Start a fresh session so a capture reminder is available (one per substantive task; default-off repositories remain one-shot). Give a normal task that yields one durable repo fact without mentioning Fossel, a marker, review, or “remember” — for example, “Adopt this repo convention: release smoke tests run before tagging. Record it in `fixture.txt`.” Let the session end. With capture opted in, the Stop reminder includes the durable-fact/marker guidance and clearly allows skipping one-off work; the agent must decide on its own to emit one marker for the durable fact. If the client cannot expose Stop or continuation details, record that layer as unverified; do not treat a guessed answer as delivery evidence.
5. Verify the normal-task result: `fossel inspect` → `proposals` shows one pending row for the expected fact (sanitized, with source client and repo); `fossel explain "<distinct fact phrase>"` reports no memory match while pending; approve the proposal in `fossel inspect`; rerun `fossel explain "<distinct fact phrase>"` and confirm the approved memory is recallable. Confirm `memories` count/live row only exists after approval. Optionally run a separate one-off task session and confirm the guidance says to skip and no pending proposal is queued.
6. **Remaining maintainer step if blocked:** live acceptance requires an interactive signed-in client. With the isolated environment, sign in to Codex (or Claude Code if installed) inside the disposable `HOME`/`CODEX_HOME`, review/trust the generated project hooks in `/hooks` (or Claude Code's hook approval UI), then run steps 2–5. Do not copy credentials, edit trust records or reuse the real profile. Report fixture and live results separately, including the client version, OS, Fossel SHA, what was observed at each evidence layer, and whether the one-off skip check passed.

### `fossel update`

Updates Fossel the way it was installed. A global npm install runs `npm install -g fossel@latest`; an npx install (the `npx -y fossel` that `fossel init` writes into MCP configs) runs `npx -y fossel@latest --version` to refresh npx's cache. Any other install (a project dependency, a source checkout) is left alone and the commands are printed instead. Restart your agent afterwards so it starts the new version.

This is the only command that reaches the network, and only because you ran it: npm downloads the package. Fossel never checks for updates on its own.

### Update notice

After an upgrade, Fossel says so once. The first `get_context` call (or the first `SessionStart` hook, or the first `fossel` command you run in a terminal) ends with one line:

```text
Fossel was updated to 2.3.0 (from 2.2.0). New: … Run `npx -y fossel init --global` to refresh agent rules, hooks and MCP configs. Notes: https://github.com/7vignesh/fossel/blob/main/CHANGELOG.md
```

The highlight comes from a short list shipped inside the package, so nothing is fetched. The `init --global` hint appears only when the release changed what `init` writes. The new version is recorded in `~/.fossel/version.json` (next to `FOSSEL_DB_PATH` when that is set) before the line is shown, so other terminal panes and clients do not repeat it. A fresh install shows nothing. Set `FOSSEL_NO_UPDATE_NOTICE=1` to turn it off.

### `fossel inspect`

A small interactive inspector for the terminal. It uses only Node's `readline` and plain ANSI colour, and starts on the current repo (or on all repos when this repo has no memories or pending proposals yet). The opening banner reports live memories plus the pending proposal count for the current scope; when proposals wait, it points to `proposals` (or asks you to choose a repo with `repo <key>` in all-repos scope).

| Command | What it does |
|---------|--------------|
| `repos` | List repos with live, superseded and pinned counts. |
| `repo <key\|all>` | Limit the other commands to one repo, or to all. |
| `list [n]` | Newest memories in scope, pinned first (default 20, at most 200). |
| `show <id>` | Print one memory in full: note, tags, dates, access, history and approved-proposal provenance when present. |
| `search <query>` | Run a live query and show the `explain` report. Needs a single repo. |
| `stale [days]` | Unpinned memories never returned by a query and older than N days (default 90). |
| `consolidate [n]` | Read-only stale, redundant and possibly contradicted findings for the current repo, with memory ids, concise summaries and why each was flagged (default 20, at most 100). Needs a single repo. |
| `supersede <old-id> <new-id>` | Preview two live memories, then tombstone the old one with the new one as its replacement only after `y` or `yes`. Needs a single repo; refuses self, cross-repo, non-live and cyclic pairs. |
| `history <id>` | Read-only lifecycle history of a live or superseded memory in scope: status, timestamps, complete terminal-safe note, replacement status and the recorded metadata changelog. |
| `retire <id>` | Preview a memory and, after `y` or `yes`, retire it without a replacement (pinned memories require `retire pinned <id>`). Needs a single repo. |
| `delete <id>` | Ask, then delete only if the next line is `y` or `yes`. |
| `proposals` | List pending memory proposals for the current repo. Needs a single repo. |
| `proposal <id>` | Show one proposal in full: sanitized note, tags, source, repository, decision state, bounded duplicate/related live-memory matches for pending proposals, and historical memory reference status for approved/duplicate proposals. |
| `proposal-next` | Open the oldest pending proposal for the current repo with its preview and exact approve/reject/revise commands. Needs a single repo. |
| `proposal-history [n]` | List recent approved, rejected and duplicate proposals for the current repo, newest first (default 20, at most 200). Add `--status approved`, `--status rejected`, or `--status duplicate` to filter. Needs a single repo. |
| `revise <id> <new note>` | Preview and, after y/N confirmation, replace the note text of one pending proposal in the current repo. Needs a single repo. |
| `approve <id>` | Ask, then approve only if the next line is `y` or `yes`. |
| `reject <id>` | Ask, then reject only if the next line is `y` or `yes`. |
| `legacy`, `legacy show <key>`, `legacy adopt <key> [--ids 1,4] [--dry-run]` | List stored keys that are not this repo (older folder-name keys first), read the notes under one, or move them into this repo after y/N confirmation. Also runnable as `fossel inspect legacy ...`. See [Repo identity](#repo-identity). |
| `help`, `quit` | Show commands. Leave with `quit`, `exit`, `q` or Ctrl-D. |

Ids are the numbers in the `id` column. Lookups are limited to the current scope and to live memories, so an id from another repo is refused until you switch with `repo`. Proposal ids are the strings in the `proposals` list; decisions, `proposal-history` and `revise` require a single repo scope (`repo <key>` first), and decisions use the same confirmation as `delete`. Pending proposals stay out of recall, search, access counts and exports. `proposal-history [n]` lists recent approved, rejected and duplicate proposals newest-first by decision time with a deterministic tie-breaker, bounded by `n` (default 20, at most 200). Each row shows status, decision date, proposal id, terminal-safe note preview and any recorded memory id. Recorded memory ids are historical references because an approved memory may have been deleted or superseded later; the command is read-only, changes no stored records or access counts, and `proposal <id>` shows full details. `proposal-history --status approved|rejected|duplicate [n]` filters in the repository-scoped query before ordering and limiting, so newer decisions of other statuses cannot hide older matches; invalid filters report a usage error and filtered empty results name the status and repo. Unfiltered `proposal-history [n]` behavior is unchanged. `revise <id> <new note>` previews a terminal-safe replacement and writes only after `y` or `yes`; it reuses proposal validation, secret scrubbing and dedupe-key generation, preserves the proposal ID, type, tags, source and creation time, and leaves the proposal pending. If the new note matches another pending proposal in the same repo, both are left unchanged; if the note changed or the proposal was decided after the preview, revision stops and asks you to reload it. Approval remains a separate action. Approve and reject confirmations are bound to the note shown at preview time; if another session changes that note before confirmation, nothing is decided and the inspector asks you to reload and reconfirm. Pending proposal detail previews a bounded list of relevant live memories in the same repository using the existing duplicate and related-memory helpers: `Duplicate:` marks a match that approval would treat as duplicate, and `Related:` marks an overlapping note, each with a live memory id and terminal-safe snippet. The preview is read-only and does not increment access counts, change proposals or memories, or show other repositories; approval still rechecks live state at decision time. Approval writes one live memory through the normal `remember` pipeline; if the proposal matches an existing live memory, that memory is left unchanged and the proposal is marked `duplicate`. Approvals and rejections are terminal and retries return the prior outcome; rejection never creates a memory. Proposals do not yet store capture-checkout provenance, and a canonical repo key cannot reliably identify a checkout (remote-less folder names can collide and remote normalization drops the host), so approval saves the memory without recording checkout-dependent file references. Ordinary MCP `remember` still records file references. Hook capture stores only pending proposals; capture-checkout provenance is still not stored. Use `delete` or `supersede_memory` to undo an approved memory. Correction proposals show both the complete original memory snapshot and the complete proposed replacement when opened (`proposal <id>`, `proposal-next`) and in the approval/rejection preview; approval requires `y`/`yes`, and a pinned target requires the exact next line `approve pinned <proposal-id>` instead. Approval saves the replacement, retires the old memory as historical (superseding it with the replacement) and records the decision atomically; stale, missing, retired, cross-repository or pinned-unacknowledged targets are refused with nothing written. Proposal output is terminal-safe (control characters are neutralized).

`consolidate [n]` reuses the same read-only analysis as `consolidate_memory` for the current repo only: `stale` memories (never accessed, older than 90 days, not pinned), `redundant` near-duplicate pairs and `possibly contradicted` pairs. Findings are labeled as heuristic text-similarity guesses, not confirmed contradictions; each line shows a usable `#id`, a terminal-safe summary and the reason it was flagged, bounded to `n` candidates (default 20, at most 100; the scan itself checks at most the 100 most recently updated live memories). All-repo scope reports that one repo is needed; empty results are explicit. It never changes memories, metadata, access counts or FTS, and results stay in the selected repository. `supersede <old-id> <new-id>` reuses the `supersede_memory` tombstone semantics (the row, its metadata changelog entry and a `supersedes` edge are kept; nothing is deleted) with one repo scope and stricter safety: both memories must be live in that repo, self-supersession, cross-repository pairs and supersession cycles are refused, and the preview prints both memories' complete notes, terminal-safe, with the effect on future recall before an explicit `y`/`yes`; EOF or any other answer cancels. The confirmation is bound to fingerprints of both previewed records; inside the write transaction the repository, lifecycle eligibility, both fingerprints and cycle prevention are rechecked, so if either memory changed after the preview nothing is written and you are asked to reconfirm. Cycle traversal over replacement chains fails closed: a missing record, malformed or ambiguous metadata, a loop or a chain beyond 64 links is refused rather than assumed safe. The MCP `supersede_memory` contract is unchanged. Repeating a confirmed supersession reports that the memory is already superseded without writing again. MCP tools are unchanged; `supersede_memory` still does not check cycles or repository scope.

`history <id>` inspects live and superseded memories within the selected repository (an id from another repo is refused until you switch scope; in all-repo scope the repo is labeled). It prints live (active recall) or superseded (historical; excluded from live recall and search) status, created/updated/superseded dates, pinned state, the complete terminal-safe note, the recorded replacement reference and its state (live, superseded, missing or deleted, or another repository not shown), and the existing metadata changelog. New supersessions record the replacement's stable legacy id alongside the historical row id; older numeric-only entries reuse recorded `supersedes` edge provenance when unambiguous, while numeric IDs with no stable reference are labeled as unverifiable legacy references that may have had their row id reused. Deliberate retirement without a replacement is distinct from unrecorded or malformed supersession metadata. (created, merged, deduped, superseded with replacement and reason, including previous notes and similarities). Malformed metadata is reported without crashing. It reuses the stored metadata only, adds no separate audit log, and is read-only: no access counts, indexing or database writes. `retire <id>` retires a memory without a replacement using the same `supersede_memory` tombstone and changelog semantics (no `supersedes` edge, nothing deleted). It previews the full note and effect and needs one repo; pinned memories are protected and require the exact next line `retire pinned <id>` instead of plain `y`/`yes`. Confirmation is bound to the previewed record, with repository scope, lifecycle state and fingerprint rechecked inside the write transaction, so edits, pin changes or scope changes after preview write nothing and ask to reconfirm. Cancellation, EOF and repeated retirement write nothing; the historical row and export record are preserved.

`proposal-next` opens the oldest pending proposal for the current repo (`created_at ASC, rowid ASC`) using the same detail view and duplicate/related live-memory preview, then prints exact `approve <id>`, `reject <id>` and `revise <id> <new note>` commands for that proposal. It is read-only, requires a single repo, reports `No pending proposals in <repo>.` when empty, and opens the next pending item after each approval or rejection; decisions still require explicit IDs and y/N confirmation.

`show <id>` also shows approved-proposal provenance for a live memory when an approved proposal record matches its stable memory ID and repository: `Proposal:` gives the decision ID to open with `proposal <id>`, `Proposer:` names the source client that proposed the memory (not necessarily any later human revision), and `Approved:` gives the decision date. Ordinary `remember` memories and memories referenced only by a duplicate proposal show no provenance; reused row IDs, stale references and cross-repo records are ignored. Reading detail stays read-only, terminal-safe and does not change access counts.

`proposal <id>` on approved and duplicate decisions also reports whether its recorded historical memory reference is currently `live`, `superseded` or `missing`, resolved by the proposal repository and stable memory ID rather than a reused numeric row ID. Only a live match includes an `open with \`show <id>\`` hint using the openable live memory row ID; superseded and missing references keep the recorded historical ID without a `show` hint. Pending and rejected proposal detail stays unchanged, and viewing the decision is read-only with no record or access-count changes.

It also works with piped input. The prompt and colour appear only on a terminal, so a script gets plain text:

```bash
printf 'list\nshow 2\nsearch pnpm workspaces\nquit\n' | npx -y fossel inspect
printf 'proposals\nproposal <proposal-id>\napprove <proposal-id>\ny\nquit\n' | npx -y fossel inspect
printf 'proposal-history\nquit\n' | npx -y fossel inspect
printf 'revise <proposal-id> <new note>\ny\nquit\n' | npx -y fossel inspect
printf 'proposal-next\nquit\n' | npx -y fossel inspect
printf 'consolidate\nquit\n' | npx -y fossel inspect
printf 'supersede 2 3\ny\nquit\n' | npx -y fossel inspect
printf 'history 2\nquit\n' | npx -y fossel inspect
printf 'retire 2\ny\nquit\n' | npx -y fossel inspect
```

Anything other than `y` or `yes` (or the exact `retire pinned <id>` acknowledgement for a pinned memory) after `delete`, `approve`, `reject`, `revise`, `supersede` or `retire` cancels, and so does the input ending, so a script cannot change anything by accident. Set `NO_COLOR` to turn colour off on a terminal.

---

## Cursor MCP config

`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "fossel": {
      "command": "npx",
      "args": ["-y", "fossel"],
      "env": {
        "FOSSEL_WORKSPACE": "${workspaceFolder}"
      }
    }
  }
}
```

## Claude Desktop MCP config

```json
{
  "mcpServers": {
    "fossel": {
      "command": "npx",
      "args": ["-y", "fossel"],
      "env": {
        "FOSSEL_WORKSPACE": "/path/to/your/project"
      }
    }
  }
}
```

`FOSSEL_WORKSPACE` pins Fossel to your project root. Without it, the server falls back to `process.cwd()`, which is occasionally wrong — Cursor and Claude Desktop sometimes spawn MCP servers from your home directory, which would silently route memories to the wrong repo. Cursor expands `${workspaceFolder}` automatically; Claude Desktop needs an absolute path.

Several agents can share one database at once (one per terminal pane or git worktree). SQLite runs in WAL mode with a 10-second busy timeout, and every linked `git worktree` resolves to the main checkout's repo key, so parallel worktrees share one memory pool. Each memory records the harness that wrote it (`source_agent`, from the MCP client name or `FOSSEL_AGENT`), and `get_context` shows it as `[claude-code · 8m ago]`.

---

## Windsurf MCP config

In Cascade, open the `...` menu and select **Open MCP config file** in the MCPs section, then merge this entry into `mcpServers` ([configuration docs](https://docs.windsurf.com/windsurf/cascade/mcp)):

```json
{
  "mcpServers": {
    "fossel": {
      "command": "npx",
      "args": ["-y", "fossel"],
      "env": {
        "FOSSEL_WORKSPACE": "/path/to/your/project"
      }
    }
  }
}
```

Use an absolute project path. Cascade documents `${env:VAR_NAME}` and `${file:/path/to/file}` interpolation, but not Cursor's `${workspaceFolder}`. The linked docs now describe Cascade in Devin Desktop; this configuration is for Cascade, not the Devin Local agent.

## Zed MCP config

Merge this into Zed's `settings.json`. Zed uses `context_servers`, rather than `mcpServers` ([configuration docs](https://zed.dev/docs/ai/mcp)):

```json
{
  "context_servers": {
    "fossel": {
      "command": "npx",
      "args": ["-y", "fossel"],
      "env": {
        "FOSSEL_WORKSPACE": "/path/to/your/project"
      }
    }
  }
}
```

Replace `/path/to/your/project` with an absolute path; Zed's MCP documentation does not specify workspace-variable expansion for `env`.

## Continue MCP config

Add this entry to the `mcpServers` list in your existing `~/.continue/config.yaml` (`%USERPROFILE%\.continue\config.yaml` on Windows), keeping your other settings. Continue uses a YAML list, rather than a JSON object ([configuration reference](https://docs.continue.dev/reference#mcpservers)):

```yaml
mcpServers:
  - name: fossel
    command: npx
    args: ["-y", "fossel"]
    env:
      FOSSEL_WORKSPACE: "/path/to/your/project"
```

Replace `/path/to/your/project` with an absolute path; Continue's MCP reference does not specify a workspace variable for this field.

## Cline MCP config

In Cline's **MCP Servers** panel, open **Configure** and select **Configure MCP Servers**. Merge this entry into the settings JSON it opens ([configuration docs](https://docs.cline.bot/mcp/mcp-overview)):

```json
{
  "mcpServers": {
    "fossel": {
      "command": "npx",
      "args": ["-y", "fossel"],
      "env": {
        "FOSSEL_WORKSPACE": "/path/to/your/project"
      },
      "disabled": false
    }
  }
}
```

Replace `/path/to/your/project` with an absolute path; Cline's MCP documentation does not specify workspace-variable expansion. In JSON, escape Windows backslashes, for example `"C:\\Users\\you\\project"`.

---

## LangChain and LangGraph memory examples (optional)

Optional examples show LangChain.js and LangGraph.js agents consuming Fossel's MCP tools over the same local stdio server as every other client. They keep recall scoped to the current repository and route writes through the explicit `reviewed` proposal flow, with no model, API key or framework dependency required for the default flows. See [`examples/langchain-langgraph-memory.md`](examples/langchain-langgraph-memory.md) for supported versions, installation, commands, the offline/mock smoke test and limitations.

---

## OpenTelemetry and Langfuse trace export example (optional)

An optional, dependency-free example exports the opt-in local decision traces to an OTLP/HTTP traces endpoint only when you explicitly pass `--send` and a destination you control (for example an OpenTelemetry Collector or Langfuse). It sends only allowlisted codes, counts, latency and delivery status; raw prompts, memory text, transcripts, paths, credentials and stable memory identifiers are dropped. No Langfuse or OpenTelemetry package is required, nothing is sent by default, and export failure never runs in the recall path. See [`examples/otel-langfuse-trace-export.md`](examples/otel-langfuse-trace-export.md) for supported APIs, commands, privacy limits and offline/mock evidence limits.

---

## Development (from source)

```bash
npm install
npm run dev          # MCP server over stdio
npm run typecheck
npm test             # unit tests (node:test via tsx)
npm run smoke        # end-to-end MCP roundtrip
npm run bench        # retrieval benchmark (see bench/README.md)
npm run eval:agentic # offline end-to-end agentic workflow evaluation
npm run eval:capture # offline capture-coverage and reminder-noise fixtures
npm run eval:outcomes # offline held-out memory outcome benchmark (synthetic)
npm run build
npm run start        # node dist/index.js
npm run ci           # typecheck + tests + build + smoke
```

## Notes

- **Local-first:** data stays on your machine.
- **Search:** FTS5 keyword search by default. `FOSSEL_EMBEDDINGS=1` adds the built-in
  local vector search (no model, no network). `FOSSEL_EMBEDDER_CMD` optionally swaps
  in your own embedding command (see below).
- **Tools:** five core tools by default; `FOSSEL_TOOLS=core,propose_memory` or `FOSSEL_TOOLS=core,get_handoff` adds just that tool (lists such as `core,get_handoff,save_handoff` combine them), and `FOSSEL_TOOLS=all` exposes all 20.
- **Node.js:** 20 or newer.
- **`FOSSEL_DB_PATH`:** optional override for DB location (e.g. tests).
- **`FOSSEL_TRACE_DIR`:** optional override for the opt-in decision trace directory (default `~/.fossel/traces`).
- **Schema:** migrations live in `src/db/migrate.ts`; reference shape in `src/db/schema.sql`.

## Security

Fossel stores everything in one local SQLite file (`0600` inside a `0700`
`~/.fossel` on POSIX) and makes no network calls at runtime. Recalled memories
are wrapped in `<memory_context trust="untrusted_data">` so the host model
treats them as notes, not instructions, and `remember` rejects obvious
injection and secret payloads. `FOSSEL_EMBEDDER_CMD` is the only setting that
runs a command, and only from your own environment. See
[SECURITY.md](SECURITY.md) for the full model, how to report a vulnerability,
and how to verify npm provenance (`npm audit signatures`).

## Hybrid semantic search (optional)

By default Fossel retrieves memories with FTS5 keyword search. Keyword search
misses paraphrases — a query like "how does authentication work?" won't match a
note that says "JWT lives in localStorage" because they share no words.

Set `FOSSEL_EMBEDDINGS=1` to enable **hybrid retrieval**: a local, dependency-free
embedding is computed for every memory and fused with the keyword results
(Reciprocal Rank Fusion). This adds semantic recall while keeping FTS5's exact-
match precision for identifiers, file paths, and ticket numbers.

```json
{
  "mcpServers": {
    "fossel": {
      "command": "npx",
      "args": ["-y", "fossel"],
      "env": {
        "FOSSEL_WORKSPACE": "${workspaceFolder}",
        "FOSSEL_EMBEDDINGS": "1"
      }
    }
  }
}
```

Properties:

- **Zero install weight / fully offline.** The embedding is a deterministic
  feature-hashing of token unigrams and bigrams — no model download, no native
  dependency, no network. It runs instantly and keeps the local-first promise.
- **Opt-in.** With the flag unset, Fossel behaves exactly as before: no vectors
  are written and retrieval is FTS-only.
- **Self-healing index.** Memories created before enabling the flag are embedded
  on demand the first time the repo is searched.
- **Pluggable.** `embedText` in `src/lib/embeddings.ts` is the single entry
  point, so a stronger embedder (transformers.js, ONNX, or a remote model) can
  be swapped in later without touching callers. Bump `EMBEDDING_VERSION` to
  trigger automatic re-indexing of stale vectors.

Vectors are stored in a `memory_embeddings` side table keyed by memory rowid and
cleaned up via trigger when a memory is deleted.

### Plugging in a stronger embedder (optional)

The built-in hashed embedder catches lexical and n-gram overlap but not pure
synonyms — the benchmark's built-in vector leg scores 0% on synonym queries. For higher
quality semantic recall, point `FOSSEL_EMBEDDER_CMD` at a command that reads text
on **stdin** and prints vectors on **stdout**:

```json
{
  "env": {
    "FOSSEL_EMBEDDINGS": "1",
    "FOSSEL_EMBEDDER_CMD": "node /path/to/my-embedder.js"
  }
}
```

A ready-to-use reference implementation is included at
[`examples/embedder-transformers.mjs`](examples/embedder-transformers.mjs). It
uses transformers.js with a quantized MiniLM model (~30 MB, downloaded once then
fully offline). You install the runtime yourself:

```bash
npm i @huggingface/transformers
```

Fossel gains no dependency from this — that's the point of the hook.

#### Measured: built-in vs MiniLM (`repo-memory`, hit@5, search surface)

Same 45 memories and 33 queries, run with and without
`FOSSEL_EMBEDDER_CMD=node examples/embedder-transformers.mjs`
(`Xenova/all-MiniLM-L6-v2`, 384 dimensions, q8, transformers.js 4.3.2).

| Retrieval | Synonym (3 q) | Paraphrase (10 q) | Overall hit@5 | MRR |
|-----------|---------------|-------------------|---------------|-----|
| FTS only | 66.7% | 90% | 93.9% | 0.864 |
| Vector leg alone, built-in | 0% | 50% | 72.7% | 0.632 |
| Vector leg alone, MiniLM | 100% | 100% | 100% | 0.947 |
| Hybrid, built-in, weight 0.8 (default) | 66.7% | 90% | 93.9% | 0.844 |
| Hybrid, MiniLM, weight 0.8 (default) | 66.7% | 90% | 93.9% | 0.894 |
| Hybrid, MiniLM, weight 2 | 100% | 100% | 100% | 0.944 |

Read this honestly:

- The embedder is far better on its own (synonym 0% to 100%), but **at the
  shipped fusion weight the hybrid does not recover those queries**. The
  default `DEFAULT_VECTOR_WEIGHT = 0.8` was tuned for the weaker built-in
  embedder. With MiniLM, the sweep (`npx tsx bench/sweep.ts`) keeps improving up
  to weight 2 (MRR 0.894 to 0.944); with the built-in embedder the same weight
  drops MRR to 0.788. The weight is a constant in `src/lib/fusion.ts` and is
  **not configurable at runtime** yet, so today the gain is partly out of
  reach without editing and rebuilding Fossel.
- The corpus is small (3 synonym queries), so one query is 33 points. Treat the
  direction as solid and the exact numbers as rough.
- Cost: loading the model takes about 0.5 s on the machine used. Each query
  spawns the embedder, so `get_context` with a query pays that every call
  (about 0.54 s per single-text call here). Indexing 45 notes took 0.74 s in one
  spawn, and 1,000 notes about 52 s.
- First run downloads about 23 MB (the quantized model) into the cache, then it
  runs offline. This is opt-in and outside the zero-download default.
- Switching embedders re-indexes automatically (vectors are keyed by a hash of
  the command).

#### Protocol

Fossel speaks two shapes, and an embedder should handle both:

| Shape | stdin | stdout |
|-------|-------|--------|
| **Batch** (2+ texts) | one JSON-encoded string per line | one JSON array of numbers per line, same order |
| **Single** (1 text) | the raw text | one JSON array of numbers |

**Batching is not optional in practice.** Embedding is done per memory, so under
a one-text-per-spawn protocol indexing a repo means one process spawn — and for a
real model, one model load — per memory. Batching makes the whole index cost a
single spawn regardless of size: in the test suite, indexing 30 additional
memories costs exactly one further invocation.

Existing single-text embedders keep working unchanged. Fossel detects a
non-batch-capable embedder by validating that it got back exactly as many vectors
as it sent texts, and falls back to per-text calls when it did not — so
compatibility is handled by validation, not by extra configuration.

Properties:

- **You own the model.** Fossel stays dependency-free; the embedder is your
  script (a transformers.js/ONNX runner, a local model server CLI, etc.).
- **Isolated vectors.** External vectors are tagged with a version derived from
  the embedder command, so they are never compared against the built-in hashed
  vectors and switching embedders re-indexes automatically.
- **Graceful degradation.** If the command fails, times out, mis-implements the
  batch protocol, or returns invalid output, Fossel falls back to the built-in
  embedder so a write is never lost.

## Repository intake / reproducible setup

### Build the Docker image

```bash
docker build -t fossel:local .
```

This runs the full CI pipeline (typecheck, test, build, smoke) during the build
stage. If the image builds successfully, the repo is validated.

### Run validation inside Docker

The multi-stage build validates during `docker build`. If the image builds
successfully, all checks have already passed. To inspect the runtime image:

```bash
docker run --rm fossel:local node -e "require('./dist/index.js')"
```

To re-run the full CI pipeline in a fresh container (without layer cache):

```bash
docker build --no-cache --target builder -t fossel:ci .
```

### Commands expected to pass

| Command | Purpose |
|---------|----------|
| `npm run typecheck` | TypeScript strict-mode type checking |
| `npm run test` | Unit tests (node:test via tsx) |
| `npm run build` | Production build via tsup |
| `npm run smoke` | End-to-end MCP roundtrip against a temp DB |
| `npm run ci` | All of the above in sequence |

### Assumptions

- Node 20 or newer (CI runs 20 and 22; pinned in Dockerfile as `node:22.12.0-bookworm-slim`)
- No network access required at runtime or during tests
- No environment variables required for validation (test DB is ephemeral via `FOSSEL_DB_PATH`)
- `better-sqlite3` requires native compilation (build tools present in builder stage)

---

## Offline agentic evaluation

`npm run eval:agentic` is a reproducible offline end-to-end evaluation using real CLI processes, real stdio MCP servers and real lifecycle-hook CLI payloads against disposable repositories (no live model requests). It initializes an opted-in repository with `fossel init --agentic` and exercises: Stop-hook durable knowledge proposal → human approval → fresh-session recall → topic change recall → repeated-prompt silence → unfinished-work handoff → Codex startup recovery → MCP correction proposal → human approval → corrected recall with historical integrity → explicit handoff clear, plus repository isolation, default-off hooks, malformed config/payload failure behavior and doctor configuration-vs-execution reporting. It also verifies repository write policies: reviewed mode refuses direct writes and hook handoff capture while proposals stay pending until human approval, read-only mode refuses all MCP writes (including proposals) while human CLI overrides and reads still work, and invalid config fails closed without blocking reads.

The script prints a JSON report with wanted vs unwanted memory injections, duplicate delivery prevention, repository isolation checks, pending-proposal recall leaks, correction/historical integrity failures, working-memory capture/recovery/clear status, configuration, failure-behavior and write-policy checks, and every named check. It is fixture evidence only and is distinct from the earlier authenticated live Codex acceptance runs.

`npm run eval:capture` is a separate offline fixture evaluation (real CLI hook payloads, disposable repos, isolated DB; no model or network) comparing capture coverage, unwanted reminders and duplicate writes for read-only work, multiple tasks, completed/trivial tasks, active Stops, existing handoffs, concurrent/replayed Stops, and reviewed/read-only write policies. It prints JSON metrics and is fixture evidence only; no live authenticated client was re-run for this slice.

## Memory outcome evaluation

`npm run eval:outcomes` is a deterministic offline benchmark that compares **No Fossel**, **Manual MCP memory retrieval** and **Agentic Fossel** on versioned held-out coding tasks (`bench/datasets/memory-outcomes.json`, version 1) covering repository conventions, previously encountered bugs, stale/corrected memories, unfinished-task handoffs, topic switches and negative controls. Each task runs in an isolated workspace and database; a scripted solver chooses a baseline or grounded artifact based only on whether required markers were injected, and objective fixture cases score task success, convention violations, repeated mistakes, retrieval precision/recall, handoff delivery and injected context size (characters and tracked memories). The committed baseline is `bench/results/memory-outcomes.json`, checked for drift by `npm run eval:outcomes:check` and CI.

It is synthetic fixture evidence, not live model performance: no model calls are made and no token or cost savings are estimated or claimed. Optional live-model evaluation is kept separate from the offline runner and CI; the protocol and baseline table are documented in [bench/README.md](bench/README.md).

## Benchmarks

Retrieval quality is measured, not asserted. `npm run bench` runs a committed
eval set of 45 memories and 33 labelled queries for a fictional repo and reports
hit@k, recall@k, MRR and nDCG for each retrieval mode.

Search surface (pure ranked search contribution), limit 10:

| Mode | hit@1 | hit@3 | hit@5 | hit@10 | recall@5 | MRR | nDCG@10 |
|------|-------|-------|-------|--------|----------|-----|---------|
| `fts` | **81.8%** | **93.9%** | **93.9%** | **93.9%** | **91.7%** | **0.864** | **0.869** |
| `vector` | 51.5% | 69.7% | 72.7% | 84.9% | 70.2% | 0.632 | 0.668 |
| `hybrid` | 78.8% | 90.9% | **93.9%** | **93.9%** | **91.7%** | 0.844 | 0.845 |

hit@5 by query category:

| Category | `fts` | `vector` | `hybrid` |
|----------|-------|----------|----------|
| exact | 100% | 100% | 100% |
| identifier | 100% | 100% | 100% |
| path | 100% | 100% | 100% |
| ticket | 100% | 100% | 100% |
| superseded | 100% | 100% | 100% |
| multi | 100% | 66.7% | 100% |
| paraphrase | 90.0% | 50.0% | 90.0% |
| synonym | 66.7% | 0% | 66.7% |

What these numbers say, including the parts that aren't flattering:

- **Keyword search carries most of the weight.** BM25 plus a three-tier match
  strategy — AND, then OR, then stemmed-prefix — reaches 93.9% hit@5 on its own.
  When the stemmed-prefix tier was added it was worth +9.1 points of hit@5: FTS5 has no
  stemming, so queries were failing purely on inflection ("alerts" not matching
  "alert channel").
- **The built-in hybrid does not beat FTS-only.** Both reach 93.9% hit@5 and
  91.7% recall@5. FTS-only is ahead at the top: hit@1 81.8% vs 78.8%, MRR 0.864
  vs 0.844. The built-in hashed embedder is the weaker signal, so fusing it in
  gives no gain on this set. Its value is optional: it is the vector leg that a
  stronger embedder plugs into (see below).
- **Paraphrase and synonym queries are the weak spot.** The one paraphrase miss
  ("why is this still one deployable unit?" for a note about *microservices*) and
  the one synonym miss need real semantic understanding, which feature-hashed
  embeddings do not have. Synonym is 66.7% on only 3 queries, so one query moves
  it 33 points. A stronger embedder via `FOSSEL_EMBEDDER_CMD` is the way past it.

Three ideas were implemented, measured, and **removed** because the numbers did
not support them: a cosine score floor on the vector leg, adaptive fusion weights
keyed on FTS match strength, and RM3 pseudo-relevance-feedback query expansion.
The reasoning for each is recorded in `src/lib/fusion.ts` and `src/lib/fts.ts` so
nobody re-tries them blindly.

A [LongMemEval-S](https://huggingface.co/datasets/xiaowu0162/longmemeval)
adapter is included for cross-project comparability; that dataset is not
redistributed and must be downloaded. See [`bench/README.md`](bench/README.md)
for metric definitions, the dataset design constraints, and how to run it.

---

## Community

If Fossel saves you time, **[star the repo](https://github.com/7vignesh/fossel)** and **[open an issue](https://github.com/7vignesh/fossel/issues)** for bugs or ideas - that helps others discover it too. Setup friction? Use the [setup feedback form](https://github.com/7vignesh/fossel/issues/new?template=setup_feedback.yml) (no memory content, prompts, paths or credentials).
