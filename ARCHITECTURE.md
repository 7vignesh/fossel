# Fossel architecture

Fossel is a local-first MCP memory server for coding assistants. It stores
per-repo conventions, bug fixes, decisions and reviewer patterns in SQLite
with FTS5 search, and serves them back to Cursor / Claude Desktop / any
stdio MCP client. One constraint drives almost every design choice:

> **No LLM, no model download, no network at runtime.**

Where a general memory tool would call an LLM, Fossel uses a heuristic and
hands the judgment back to the client's own model. Everything below is a
consequence of that.

## Layout

| Area | Where | Role |
|------|-------|------|
| Connection | `src/db/client.ts` | Single SQLite connection (WAL), the `MemoryRecord` type. |
| Schema | `src/db/migrate.ts`, `src/db/schema.sql` | Sequential named migrations; the runtime source of truth. |
| Domain logic | `src/lib/*` | Retrieval, embeddings, entities, fusion, repo-key resolution, git-aware refs. |
| MCP tools | `src/tools/*` | Thin registrations: resolve the repo, call a `lib` function, return text. |
| CLI | `src/cli.ts` | `fossel init` and friends, built on the same `lib` functions. |
| Agent integration | `src/lib/agent-guidance.ts`, `agent-rules.ts`, `hook*.ts`, `tool-surface.ts` | Server instructions, the `AGENTS.md` block, client hooks, the default tool surface. |
| Benchmark | `bench/` | A reproducible retrieval quality harness (`repo-memory` + `longmemeval`). |
| Docs site | `site/`, `scripts/build-site.mjs`, `scripts/docs-snapshot.mjs` | Static docs and `llms.txt`; tool tables and examples are recorded from the running server. |

The one rule to hold onto: **tools stay thin; the logic lives in `lib/`.**
A tool resolves which repo it is in (`repo.ts`), calls one or two `lib`
functions, and returns `{ content: [{ type: "text" }] }`. Errors are caught
and returned as `isError: true` rather than thrown, so one bad call cannot
take the MCP session down.

## The retrieval pipeline

Both retrieval tools — `get_context` (`fetchRepoContext` in
`src/lib/context.ts`) and `search_memory` — run the same pipeline. Only the
assembling (`context.ts`) and the presentation differ.

```
query
  ├─► FTS5 (three tiers)          src/lib/fts.ts
  ├─► vector search (embeddings)  src/lib/vector-index.ts + embeddings.ts
  ├─► entity matches              src/lib/entities.ts
  └─► weighted RRF fusion         src/lib/fusion.ts
        + recent-memory backfill, pinned-first ordering
```

### FTS: three tiers, not one

`searchFts` (in `src/lib/fts.ts`) narrows first and only broadens when the
narrower pass matched nothing:

1. **AND** — every term must be present. Highest precision, tried first.
2. **OR** — any term present. Runs when AND matched nothing, so a prose
   question with one unmatched qualifier still returns its relevant rows.
   BM25 does the ordering; because BM25 already discounts common terms, the
   words that broaden the query contribute little to the ranking.
3. **Stemmed prefix** — `"alert"*`, `"deploy"*`. FTS5 has no stemmer, so this
   fills the *remaining* slots with rows the exact-token tiers missed,
   without reordering what they found — it can only add recall, never
   displace an exact hit. `lightStem` is a deliberately conservative suffix
   strip (not Porter), with an invariant that the stem is always a *prefix*
   of the input, which is exactly what FTS5 prefix matching needs.

Keeping this one implementation shared between the two tools is what stops
them drifting apart: the historical bug was that `search_memory` had the OR
fallback and a path/identifier-aware tokenizer while `get_context` had
neither.

### Embeddings: a local feature-hashing stand-in

`embeddings.ts` implements a deterministic unigram+bigram feature-hash
embedding — offline, instant, no native deps, no download. It is
*intentionally* not a semantic transformer, and it is pluggable: `embedText`
is the single entry point so a real model (transformers.js, ONNX, or a remote
embedder) can be dropped in without touching callers. Vectors are L2
normalised so cosine similarity reduces to a dot product, and the whole path
is a no-op when `FOSSEL_EMBEDDINGS` is unset, so the zero-config default is
untouched.

**Query-side IDF** (`idf.ts`) weights the *query* embedding by inverse
document frequency over the repo. It is applied on the query side only,
deliberately: a corpus-derived weight on the *stored* vector would make every
stored vector a function of the whole corpus at write time, so adding one
memory would silently invalidate every other vector and force a full
re-index. Asymmetric query/document weighting keeps stored vectors a pure
function of their own text.

### Entities: a third retrieval leg

`entities.ts` extracts structured entities (file paths, packages,
identifiers, tickets, …) from note text with regex heuristics and stores them
in a side table. `findEntityMatches` returns the memories that share named
entities with the query; that list is a third input to fusion.

### Fusion: weighted Reciprocal Rank Fusion

`fusion.ts` combines the ranked lists with RRF, `weight / (k + rank)`. The
weights exist because the legs are not equally strong — the built-in
feature-hash embedder is weaker than BM25 near the top of the list, so
fusing at equal weight let the weak leg displace good keyword hits. The
vector weight is **coupled to embedder quality and was chosen by sweeping it
against the benchmark** (`npx tsx bench/sweep.ts`), not by feel. If the
embedder changes, re-sweep it.

### Drift ranking

`get_context` multiplies the fused score of a memory by `1 + DEFAULT_DRIFT_WEIGHT`
(0.02) when a file it references has changed since the memory was written
(`findStaleFileRefs`). Adjacent RRF ranks differ by about 1.5%, so the bonus
reorders near-ties and cannot override a clear lexical winner. The weight was
picked from a sweep (`npx tsx bench/drift.ts --sweep`), where 0.0165-0.03 is a
plateau and 0.04 upward starts demoting correct unchanged memories. It applies
only to `get_context` in a git workspace, only to the top 16 fused candidates,
and not to `search_memory`.

## The write path

`remember` (`src/lib/remember.ts`) is the everyday write. One call takes one
note or a batch of up to 50, and each note runs in its own transaction:

1. Reject notes that contain a high-confidence secret (`secrets.ts`); the
   response names the kind of secret, never the value.
2. Resolve the repo key, ground relative dates ("last week" becomes a date),
   and infer type and tags with heuristics (`inference.ts`).
3. Merge into a near-duplicate if one exists, otherwise insert. Either way the
   embedding, git file references and entities are re-derived from the text.
4. Return related-but-different memories so the client's model can decide
   whether to supersede one; `supersedes_id` does it in the same call.

Superseding never deletes: it sets `valid_to` and records a `supersedes` edge,
and every live read filters on `valid_to IS NULL`.

### Handoffs: working state, not memory

`fossel handoff` (`src/lib/handoff.ts`) stores one unfinished-task handoff
(goal, state, next step) per local repository in `repo_handoffs`, a table that
no retrieval, hook, proposal or export path reads. Its key is the physical
location, not the repo name: `git:<Git common directory>` (shared by
subdirectories and linked worktrees, never by separate clones) or
`dir:<directory>` outside Git, as the exact native physical path (case and
literal characters kept). Git runs from the command's working directory with
repository-selection variables (`git rev-parse --local-env-vars`) removed. If
Git cannot answer inside a checkout, the
command refuses instead of guessing. Writes reuse the note checks (secrets,
injection, control characters, redaction). Without `--replace`, `save` is a
plain INSERT in an immediate transaction, so a concurrent second save fails
rather than overwriting.

The opt-in MCP tool `get_handoff` (`src/tools/get-handoff.ts`) only reads it.
It resolves the same scope from the server's configured workspace, takes no
arguments, and derives a missing handoff's label with `canonicalRepoName`
(the side-effect-free half of `resolveRepo`), so a read never writes aliases.
Its response omits physical paths and wraps the fields in the untrusted-data
frame.

The opt-in MCP tool `save_handoff` (`src/tools/save-handoff.ts`) is the only
MCP write path. It takes `goal`, `state` and `next`, resolves the same scope
from the configured workspace with the filtered Git environment, labels the
row with `resolveRepo` as the CLI does, and reuses `validateHandoffFields` and
`saveHandoff` with `replace` fixed to false. An existing handoff is never
replaced or cleared over MCP; responses carry neither the saved text nor
physical paths, and unexpected errors surface only a SQLite code.

With the repository-root opt-in `"startupHandoff": true`, a fresh Codex
`SessionStart` appends the same bounded, untrusted-framed handoff (with its
update time) after the durable-memory block. The scope is identical, the
durable budget and access tracking are unchanged, and disabled projects or
startups without a handoff are byte-identical to before.

The optional `"startupHandoffMaxAgeHours"` (a positive whole number of hours)
compares the saved update time against an inclusive cutoff: eligible when
`now - updated_at <= hours * 3600`. Stale handoffs are not delivered
automatically but are never written or cleared; `handoff show` and
`get_handoff` label them stale when the limit is valid. An invalid value emits a
startup configuration warning and suppresses automatic delivery.

Task-scoped handoffs for parallel sessions are only a proposal at this point;
see [the task-scoped working memory design](examples/task-scoped-working-memory-design.md)
(#297). No task identity, ownership or schema change is implemented yet.

## Agent integration

Fossel does not decide when to recall or save; the client's model does. Three
layers tell it how, and each works without the others:

- **MCP server instructions** (`SERVER_INSTRUCTIONS`), injected by clients
  that support them, carry the recall and save policy.
- **`AGENTS.md`**: `fossel init` writes a short marked block that repeats the
  essentials for clients that read rule files but not server instructions.
- **Hooks** (`fossel init --hooks`): `fossel hook <event>` loads context at
  session start and on the first real prompt, and reminds once at `Stop` when
  Git shows repository changes since the session's `SessionStart` baseline and
  no memory activity was observed. Every hook exits 0 on any failure, and
  Claude Code's `stop_hook_active` flag ends the nudge before it can loop.
  Explicit Codex lifecycle events use `codex-hook.ts` for identity validation
  and JSON context output, with the same recall and Stop domain paths. Codex
  transient state is isolated in `hook-state/codex/`; resume/compact preserve
  valid state, while startup/clear/fork reset it. Codex no-action output is `{}`
  and an active Stop without an eligible opt-in proposal candidate exits before
  database/Git work; an opted-in candidate is captured silently without
  emitting a continuation. `proposal-capture.ts` reads only
  `.fossel/config.json` plus Stop `last_assistant_message`, requires exact
  session/checkout scope, and records hashed per-session replay keys before
  queueing through the pending proposal store; `init --capture-proposals`
  writes the same repository-root opt-in safely and `fossel inspect` surfaces
  pending counts in its banner. Opted-in Claude/Codex Stop
  reminders add durable-fact/marker guidance without changing the one-shot
  guard. With the repository-root `"captureHandoffs": true` opt-in,
  `handoff-capture.ts` reads the same Stop `last_assistant_message` for one
  strict `fossel-handoff` fence (exactly `goal`, `state`, `next`), reuses the
  CLI field validation and create-only `saveHandoff`, binds scope from the
  validated session checkout, and records a hashed per-session replay ledger
  before capturing. Hook-state writes go through a temp file and rename under a
  per-session lock file and keep replay keys already on disk, so a stale copy
  of the state cannot drop a claimed key. It never replaces or clears a handoff, never emits its own
  continuation, and fails open on any parse, scope, state or storage failure.
  The shared fence parser in `proposal-capture.ts` takes the marker name, so
  each marker skips the other's fence. `init --hooks --codex`
  installs standalone project/user hooks atomically without changing inline
  TOML or granting trust. Codex is not added to unfiltered `--hooks` defaults;
  hook-client filters remain independent of MCP detection. Installer matching
  accepts only safe literal commands and validates known handler fields before
  editing. Symlinks, including dangling links, are preserved; ordinary POSIX
  modes are restored on the temp file before atomic replacement.
  Codex validates a real directory and bounds context structurally before
  persisting delivered IDs, recording access and emitting output. Omitted rows
  remain eligible; partial notes count as delivered. Raw prompts are used only
  as local retrieval queries, not echoed or stored. State/SQLite/stdout are not
  atomic, so failures after a successful state save can suppress a retry.

By default the server registers five tools (`tool-surface.ts`) so agents pick
reliably; `FOSSEL_TOOLS=all` registers the maintenance tools too.

## The migration model

`migrate.ts` is the runtime source of truth: an ordered array of **named**
migrations, applied once and remembered. The working rule:

- Migrations are **append-only**. Add a new named migration for every schema
  change; never edit or reorder one that has shipped.
- `schema.sql` is a hand-maintained reference of the *final* shape, not what
  the runtime applies.

## Conventions

- **Measure retrieval changes.** Anything touching search goes through
  `npm run bench`; keep the change only if the committed numbers support it.
  The benchmark is the working agreement, and `npm run bench:check` is the CI
  gate that fails on unexplained drift.
- **No LLM, no network.** Any idea that reaches for a model or a fetch is
  either a heuristic or it is handed back to the client's model.
- **Stored vectors stay a pure function of their own text** (see the
  query-side IDF note above).

See `AGENTS.md` for the full working agreement and the "tried and rejected"
retrieval experiments, and `bench/README.md` for how to add a benchmark case.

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
  embedder. With MiniLM, the sweep (`npx tsx bench/sweep.ts --sweep vector
  --values 0,0.4,0.8,1,1.5,2`; the default grid stops at 1.5) keeps improving up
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
  the command). Changing the model *behind* an unchanged command (for example
  `FOSSEL_EMBED_MODEL` for `examples/embedder-transformers.mjs`) does not: if
  the new model has the same dimension, old and new vectors are compared as if
  they came from one model. Change the command string too (for example add a
  harmless argument or environment prefix) so its hash, and therefore the
  stored version, changes and every vector is rebuilt.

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
  the embedder command, so switching embedders re-indexes automatically. One
  exception: if the embedder fails for a single write after its dimension was
  probed, that memory gets a built-in hashed vector stored under the external
  version and dimension. It scores zero in vector search (the lengths differ)
  and is not rebuilt automatically when the embedder recovers, so it is found
  only through keyword search until re-indexed. Changing the command string, as
  above, rebuilds every vector including these.
- **Graceful degradation.** If the command fails, times out, mis-implements the
  batch protocol, or returns invalid output, Fossel falls back to the built-in
  embedder so a write is never lost.
