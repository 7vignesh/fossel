# Fossel MCP tools

How the MCP tools behave: saving, retrieval, conflict review, supersession, budgets and the full tool list. The [docs site](https://fossel.app/docs/mcp-tools/) has a one-page summary.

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
- `--hooks --pi` opts into the generated Pi extension (`.pi/extensions/fossel.js`, or the agent-directory `extensions/fossel.js` with `--global`); `--uninstall` removes it. See [Opt-in Pi native extension](cli.md#opt-in-pi-native-extension).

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

Every original tool is still available for power users. By default the server exposes the five core tools (`get_context`, `search_memory`, `remember`, `supersede_memory`, `delete_memory`). Set `FOSSEL_TOOLS=all` in the MCP server's environment to expose all 20, or a selective list such as `FOSSEL_TOOLS=core,propose_memory` or `FOSSEL_TOOLS=core,get_handoff,save_handoff` to add only those tools to the five core tools. Tool exposure is independent of a repository's [write policy](cli.md#repository-write-policy): even with `FOSSEL_TOOLS=all`, a `reviewed` or `read-only` policy refuses prohibited writes at the tool layer.

| Tool | Purpose |
|------|---------|
| `remember` | Save a memory in natural language — auto-infers type, tags, and repo |
| `propose_memory` | Queue a pending memory proposal, or an explicit correction of an existing live memory with `supersedes_id`, for review in `fossel inspect` without saving it live (enable with `FOSSEL_TOOLS=core,propose_memory` or `FOSSEL_TOOLS=all`) |
| `get_handoff` | Read-only: the active [handoff](cli.md#fossel-handoff) (goal, current state, next step) saved with `fossel handoff save` for the workspace's repository (enable with `FOSSEL_TOOLS=core,get_handoff` or `FOSSEL_TOOLS=all`) |
| `save_handoff` | Explicitly save where an unfinished task left off: a new [handoff](cli.md#fossel-handoff) (goal, current state, next step) for the workspace's repository. Create-only; it never replaces or clears one (enable with `FOSSEL_TOOLS=core,save_handoff` or `FOSSEL_TOOLS=all`) |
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
