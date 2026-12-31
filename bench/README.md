# Fossel retrieval benchmark

A reproducible measurement of Fossel's retrieval quality, so changes to search
can be verified instead of asserted.

```bash
npm run bench                     # repo-memory dataset, all three modes
npm run bench -- --mode hybrid    # one mode
npm run bench -- --verbose        # list every missed query
npm run bench:check               # fail if results drift from the snapshot
```

Results are written to `bench/results/<dataset>.json` and committed, so a
retrieval change shows up as a reviewable diff. `npm run bench:check` is the CI
form; it is deliberately **not** part of `npm run ci`, which stays offline and
dependency-free.

## Modes

| Mode | What runs |
|------|-----------|
| `fts` | FTS5 + BM25 only (`FOSSEL_EMBEDDINGS` unset) |
| `vector` | `vectorSearch` only — pure cosine over the embedding index |
| `hybrid` | FTS5 and vector fused with Reciprocal Rank Fusion (`FOSSEL_EMBEDDINGS=1`) |

## Surfaces

Two numbers are reported for every mode, because reporting only one would
mislead:

- **search** — the pure ranked search contribution. Comparable across all three
  modes; this is the retrieval quality number.
- **context** — everything `get_context` actually hands to the model, including
  the recent-memory backfill that fills leftover slots. Higher than `search` by
  construction, because backfill sometimes catches a relevant row by luck.

## Metrics

Definitions are explicit because "R@5" is used inconsistently across projects:

- **hit@k** — fraction of queries with *at least one* relevant memory in the top
  k. This is what agent-memory leaderboards usually call R@k.
- **recall@k** — mean of `|relevant ∩ topK| / |relevant|`. How much of the full
  answer set was recovered, which matters for multi-answer queries.
- **MRR** — mean reciprocal rank of the first relevant memory.
- **nDCG@k** — normalized discounted cumulative gain, binary relevance.

## Datasets

### `repo-memory` (committed, offline)

45 memories and 33 labelled queries for a fictional e-commerce codebase. This is
the domain-accurate eval: it measures the thing Fossel is actually for.

Query categories are chosen to be fair rather than flattering:

| Category | What it probes |
|----------|----------------|
| `exact` | literal term overlap — keyword search should win outright |
| `identifier` | camelCase symbols and filenames — embeddings cannot help |
| `path` | `/api/v2`, `src/auth/rbac.ts` — tests tokenization |
| `ticket` | `#412`, `JIRA-2291` |
| `paraphrase` | natural-language questions with little term overlap |
| `synonym` | requires connecting unrelated vocabulary — the honest ceiling |
| `multi` | several memories are correct; tests recall, not just hit |
| `superseded` | an outdated memory is planted that outranks the current one lexically |

Design constraints that keep the numbers honest:

- No pinned memories. Pinned rows always lead `fetchRepoContext` regardless of
  the query, so including them would measure pinning instead of search.
- Memories are ingested with direct SQL, not through `remember`. The write path
  infers types, grounds relative dates and merges near-duplicates, all of which
  would silently rewrite the dataset and invalidate the labels.
- Array order is recency order, and rarely-queried memories are placed first on
  purpose, so the recent-memory backfill cannot inflate the `context` numbers.

### `longmemeval` (requires a download)

[LongMemEval-S](https://huggingface.co/datasets/xiaowu0162/longmemeval)
(ICLR 2025) is included for cross-project comparability — it is the number
comparable memory projects quote. The dataset is **not** redistributed here.

```bash
npm run bench -- --dataset longmemeval --file ./longmemeval_s.json
npm run bench -- --dataset longmemeval --file ./longmemeval_s.json --max-questions 50
npm run bench -- --dataset longmemeval --file ./longmemeval_s.json --granularity turn
```

Be clear about what it does and does not measure: LongMemEval is a
*conversational* memory benchmark (chat sessions, questions about what a user
said). The retrieval mechanics under test are the same, but the domain is not
Fossel's. The `repo-memory` set is the one that measures the product.

Mapping decisions: one namespace per question (`lme/<question_id>`), because
each question ships its own haystack and pooling them would create a different,
harder task; session granularity by default, matching the session-level recall
figures usually quoted.

To verify the adapter without downloading anything:

```bash
npm run bench -- --dataset longmemeval --file bench/fixtures/longmemeval-sample.json --no-write
```

### `git-drift` (committed, offline)

A git-aware fixture set for code-drift scenarios, the infrastructure #30
(drift-aware ranking) is blocked on. It is not scored by `npm run bench`; it has
its own runner because its shape and its metrics are different:

```bash
npm run bench:drift         # run and refresh bench/results/git-drift.json
npm run bench:drift:check   # fail if the results moved vs the snapshot
```

The dataset is `bench/datasets/git-drift.json`. It has three arrays plus a file
map:

- `files` — path -> initial file content. The harness writes and commits these
  into a throwaway git repo, so the fixture is deterministic and needs no live
  repo.
- `memories[]` — each is the usual `{ key, note, type, tags }` plus `file` (the
  path it references) and `drift`, one of:
  - `unchanged` — committed, never touched. Must NOT read as drifted.
  - `committed-change` — the file is rewritten and committed after the memory
    is recorded.
  - `working-tree-dirty` — the file is edited but not committed.
  - `deleted` — the file is removed and the deletion committed.
- `queries[]` — the usual `{ id, query, relevant, category, rationale }`, where
  `category` is the drift state being probed.

The harness (`bench/lib/drift.ts`) commits the files, records a file reference
for every memory exactly as `remember` does, then applies each memory's drift
state and reports two things:

1. **Drift detection** — per state, whether `findStaleFileRefs` classifies the
   file as drifted or not. This is the signal #30 will rank on, so its accuracy
   is the number that matters here, not a ranking figure.
2. **Retrieval by drift category** — with the drift ranking weight
   (`DEFAULT_DRIFT_WEIGHT`, #30) applied. The `contested` category holds two
   near-tied memories where the drifted one is the intended answer: MRR 0.5
   without the signal, 1.0 with it, while `unchanged` stays at 1.0.
   `npx tsx bench/drift.ts --sweep` prints the same metrics across weights.

The runner skips cleanly when git is unavailable, so a git-less CI runner does
not fail on it. Line-ending normalization in `--check` keeps it stable across
platforms.

### `edges` (committed, offline)

An edge-traversal eval for #65. Each query has a strong lexical hit and a second
relevant memory that is one typed edge from that hit but shares almost no query
terms, so plain FTS finds the anchor and misses the neighbour. **Recall** is the
metric that moves.

```bash
npm run bench -- --dataset edges --mode fts
```

The dataset (`bench/datasets/edges.json`) adds an `edges[]` array to the usual
shape: `{ src, dst, type }`, both by memory `key`. The harness inserts them
after the memories, through the same typed schema as production (keyed by memory
id, symmetric types ordered). The one-hop edge leg is swept with
`npx tsx bench/sweep.ts --sweep edge`; see `DEFAULT_EDGE_WEIGHT` in
`src/lib/fusion.ts` for the measured result (recall@5 62.5% -> 100% with the leg
on).

### `non-ascii` (committed, offline)

An eval for #122: 10 queries in accented Latin, Cyrillic and Japanese against
notes in those scripts. FTS hit@5 moved from 50% to 90% when the query tokenizer
stopped stripping non-ASCII characters; hybrid went from 70% to 100%. The one
remaining FTS miss (`cjk-inner`) is deliberate: `unicode61` indexes an unbroken
CJK run as one token, so a term inside the run is not found.

```bash
npm run bench -- --dataset non-ascii
```

### `topic-recall` (committed, offline)

An eval for #235 of opt-in Codex topic-aware recall (`"topicRecall": true`). It
has 11 synthetic notes, 5 startup fillers and 30 scripted sessions (75 prompts). Each session
is a fresh Codex session run through the real `runHook` path with a fixed
clock and keyword-only retrieval, using its own temporary database. It runs
startup, a first substantive prompt, then later prompts. Every step lists the
notes that should be injected (`expect`), acceptable extras (`allow`), or
expects silence (both empty). Delivered notes are read from the session's
`shownMemoryIds`. There are no model calls and runtime behavior is unchanged.

```bash
npm run bench:topic          # run and refresh bench/results/topic-recall.json
npm run bench:topic:check    # fail if results drift from the snapshot
```

Later prompts (the topic-recall path) report three separate counts:

- **missed recall**: an expected note was never delivered in the session.
- **unwanted injection**: a note outside `expect` and `allow` was delivered.
- **already shown**: an expected note was not delivered because an earlier
  injection in the same session had already shown it. This is session
  dedupe, not a gate miss.

First prompts run first-prompt recall, which is gated in topicRecall projects
since #237. They are reported separately, because any extra injection there
causes "already shown" suppression later. `tests/topic-recall-eval.test.ts` pins the results to the committed
snapshot, so a behavior change shows up as a reviewable diff.

Since #239, later prompts require `max(2, ceil(distinctivePromptTerms / 3))`
shared terms. The original 13-session baseline keeps 18/20 expected later notes,
reduces unwanted notes from 5 to 0, and improves silent prompts from 7/9 to 9/9.
Both runs use the corrected `vague-followups #2` label: its identical deployment
prompt now allows `deploy-rollback`, just like the other occurrences. With the
old label, unwanted counts are 6 before and 1 after. No wanted labels changed.

Fresh positive/negative cases retain 5/6 expected recalls, reduce unwanted notes
from 8 to 3, and improve silent prompts from 0/3 to 2/3. The remaining negative
asks about production database backups: it still shares two terms with several
unrelated memories. The fresh `Postgres ... pods` positive remains a miss because
`pods` and `pod` do not prefix-match below four characters. Vague follow-ups
remain outside this change. Prefix matching is unchanged; the new long-prompt
negative includes a `product`/`production` collision and now stays silent.

Since #241, a narrow rollback fallback can use one complete deployment note
delivered on the previous substantive prompt, validated by stable ID, repository,
content fingerprint and a five-minute expiry. Normal recall and its gate are
unchanged. On the same 25 existing sessions, wanted later recall improves from
23/26 to 24/26: `vague-followups-isolated #3` now recovers `deploy-rollback`.
Unwanted notes remain 3, and expected silence remains 11/12.

Five new sequences cover recovery from a first-prompt anchor, repeated follow-ups,
topic switches, no anchor, mixed intent and an already-shown rollback note. On
identical expanded fixtures before/after, wanted recall improves 24/28 to 26/28,
unwanted notes fall 4 to 3, and expected silence improves 17/19 to 18/19. Existing
wanted/allowed labels are untouched. First-prompt deliveries stay unchanged;
the remaining pool/pods miss and the backups-question noise remain visible.
The fallback also passed targeted live Windows x64 Codex CLI 0.177.1 acceptance
in PR #242; later setup/diagnostics work reuses that evidence.

### `memory-outcomes` (committed, offline)

A reproducible comparison of **memory retrieval conditions on held-out coding
tasks** (#292), separate from retrieval-only rankings and workflow-correctness
fixtures. The committed dataset is `bench/datasets/memory-outcomes.json`
(`version: 1`): 10 synthetic `ledger-service` tasks across repository
conventions, previously encountered bugs, stale/corrected memories, an
unfinished-task handoff, a two-prompt topic switch, and negative controls
(clean workspace plus an irrelevant decoy memory). Each task runs in its own
temporary workspace and database with fixed timestamps.

Three conditions run the same tasks and scripted solver:

| Condition | What runs |
|-----------|-----------|
| `noFossel` | No memory or handoff retrieval |
| `manualMcp` | Explicit `get_handoff` at session start and `fetchRepoContextWithRefs` (limit 8) + `formatContext` per prompt |
| `agenticFossel` | Real Codex `SessionStart`/`UserPromptSubmit` hook path with `topicRecall: true` and `startupHandoff: true` |

The scripted solver writes either the task's baseline artifact or its grounded
artifact depending only on whether the required `OUTCOME_` marker(s) were
present in the injected context. Each artifact is checked by importing the
written `.mjs` module and running objective fixture cases; source patterns
count convention violations and repeated mistakes. Retrieval precision/recall
are computed per prompt step against tracked task memories (startup deliveries
are attributed to the first step). Context size is reported as total injected
character count and tracked memory deliveries. The report also counts handoff
deliveries, forbidden stale-memory deliveries and negative-control unexpected
injections.

```bash
npm run eval:outcomes         # run and refresh bench/results/memory-outcomes.json
npm run eval:outcomes:check   # fail if results drift from the snapshot
```

The committed baseline reports:

| Condition | Task success | Convention violations | Repeated mistakes | Retrieval TP/FP/FN | Precision / recall | Context chars / tracked memories | Handoff | Negative-control unexpected | Forbidden |
|-----------|-------------:|----------------------:|------------------:|-------------------:|-------------------:|----------------------------------:|--------:|----------------------------:|----------:|
| `noFossel` | 2/10 (20.0%) | 2 | 5 | 0/0/8 | n/a / 0.0% | 0 / 0 | 0/1 | 0 | 0 |
| `manualMcp` | 10/10 (100.0%) | 0 | 0 | 8/3/0 | 72.7% / 100.0% | 12951 / 11 | 1/1 | 1 | 0 |
| `agenticFossel` | 10/10 (100.0%) | 0 | 0 | 8/0/0 | 100.0% / 100.0% | 13072 / 8 | 1/1 | 0 | 0 |

`noFossel` passes only the two negative-control tasks, whose baseline artifacts
already satisfy their objective checks; it fails every task that needs a
convention, bug fix, corrected memory, handoff or second-prompt recall. On
this fixture, agentic hooks match manual retrieval's task success while
removing retrieval false positives and negative-control injections; injected
character volume is similar and is not a token or cost savings claim.

**Limits.** The tasks are synthetic and the solver is scripted, so these are
fixture outcomes for retrieval-to-action plumbing, not live model performance.
No model is called and no token or cost savings are estimated. The dataset is
small and intentionally held out from `repo-memory`; a behavior change can
move either snapshot and both should be reviewed. Optional live-model
evaluation must remain separate from this offline runner and CI: fix the
dataset version and commit, use the same model/version/settings across all
three conditions, run repeated trials within a declared budget, report
outcomes and measured context/token usage separately, and never present the
synthetic baseline above as a live-model result. No live-model evaluation was
run for this baseline.

`tests/memory-outcomes-eval.test.ts` pins the committed snapshot so CI fails on
drift, and the JSON explicitly records `liveModelEvaluated: false` and
`tokenSavingsEstimated: false`.

## Neural comparison (`npm run bench:neural`)

Compares Fossel's real `searchFts()`, its built-in hybrid path, and an external
dense baseline (`sqlite-vec` `vec0` cosine over `Xenova/all-MiniLM-L6-v2`) on the
synthetic `scale-1k` dataset (1,000 documents, 15 symbol and 15 paraphrase
queries). It reports cold start, index build time, p50/p95 query latency (5
untimed warmups, then 30 timed queries), top-1/top-3 recall per query category,
and database size, and writes `bench/results/neural-compare.json`.

Unlike `npm run bench`, the output is wall-clock timing, so it varies between
runs and is not a snapshot for `--check`. It is also outside `npm run ci`: the
first run downloads the ~90 MB model into `bench/.cache/` (gitignored).

## Held-out neural hybrid evaluation (`npm run bench:neural-hybrid`, #294)

`bench/datasets/neural-hybrid.json` is a versioned synthetic held-out set with
72 memories and 32 queries (8 train / 24 eval; 6 eval queries each across
paraphrase, identifier, multilingual and hard-negative categories). Every query
has one target and a labelled hard-negative decoy. The train split is used only
to calibrate fusion weights over 0.8, 1.5 and 2; the eval split is never read
during calibration.

The runner compares four paths on the held-out split:

- **lexical** — `fetchRepoContext` with embeddings off (FTS5 + entity/edge, no
  vectors).
- **hashed-hybrid** — built-in feature-hashed vectors (256-dim) at the shipped
  `DEFAULT_VECTOR_WEIGHT` of 0.8; no model, network or extra dependency.
- **neural-hybrid-minilm** — optional external embedder through
  `examples/embedder-transformers.mjs` using `Xenova/all-MiniLM-L6-v2`
  (q8, 384-dim, Apache-2.0).
- **neural-hybrid-multilingual** — the same external path using
  `Xenova/paraphrase-multilingual-MiniLM-L12-v2` (q8, 384-dim; Apache-2.0
  inherited from its base `sentence-transformers` model; the Xenova conversion
  card omits a license field).

Models are local files cached under the gitignored `bench/.cache/` (~23 MB for
MiniLM, ~129 MB for the multilingual model) and are never downloaded by CI or by
the default retrieval path. Query latency measures the production
`FOSSEL_EMBEDDER_CMD` shape: one embedder process spawn per query (Node start +
model load + inference), not a persistent server. Results are written to
`bench/results/neural-hybrid.json` and cover MRR, hit@1/3, precision@3,
recall@3, hard-negative top-1/top-3 rates, cold start, index build, p50/p95
latency, SQLite size and model-cache size.

Committed run (warm model cache, CPU-only):

| System | Weight | Cold start (ms) | Index build (ms) | DB (KB) | Model cache (MB) | p50 (ms) | MRR | Precision@3 | Recall@3 | Decoy top-1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lexical | n/a | 36.0 | 7.3 | 248.0 | 0.0 | 1.91 | 0.358 | 13.9% | 41.7% | 8.3% |
| hashed-hybrid | 0.8 | 14.4 | 14.5 | 344.0 | 0.0 | 2.78 | 0.376 | 12.5% | 37.5% | 4.2% |
| neural-hybrid-minilm | 0.8 | 542.3 | 1431.6 | 412.0 | 22.6 | 540.50 | 0.410 | 16.7% | 50.0% | 16.7% |
| neural-hybrid-multilingual | 1.5 | 2156.8 | 3297.7 | 400.0 | 129.1 | 2136.31 | 0.527 | 18.1% | 54.2% | 16.7% |

**Decision: no-go for a production default or new adapter change.** The best
neural result (multilingual MiniLM) improves held-out MRR by 0.1508 over the
best baseline and raises multilingual recall, but it also increases hard-negative
top-1 decoy mistakes from 4.2% to 16.7% and costs ~770x the hashed hybrid p50
latency plus a 129 MB model cache. Default retrieval stays dependency-free and
unchanged; the existing opt-in `FOSSEL_EMBEDDINGS=1` + `FOSSEL_EMBEDDER_CMD`
path remains the documented escape hatch (for example pointing the command at
`examples/embedder-transformers.mjs` with an optional `FOSSEL_EMBED_MODEL` and
`FOSSEL_EMBED_CACHE`). No baseline snapshot is relabeled or rewritten.

**Limits.** The dataset is synthetic and small: 24 held-out queries (one query
is 16.7 points within a category), one target per query, and only 8 train
queries for weight calibration. Models are q8 quantized and run through a
process-per-query external embedder, so latency includes process/model startup
and is not comparable to a persistent embedding server. Results contain no
token or cost savings claims, and wall-clock fields vary between runs, so this
benchmark is not snapshot-gated. External-provider failures, invalid JSON,
ragged batch dimensions and stale incompatible stored vector dimensions degrade
safely and fall back to hashed vectors; `tests/external-embedder.test.ts`,
`tests/embedder-batch.test.ts` and `tests/neural-hybrid-eval.test.ts` pin those
behaviors.

## Semantic-aware topic eligibility evaluation (`npm run bench:semantic-topic`, #295)

`bench/datasets/semantic-topic.json` adds 12 negative/abstention prompts (4
train / 8 eval) across short, vague, off-topic and shared-vocabulary categories
(one train and two eval negatives per category). Positive paraphrase,
identifier, multilingual and hard-negative queries reuse the fixed held-out
split from `bench/datasets/neural-hybrid.json` (72 memories; 8 train / 24 eval
queries; 6 eval queries per positive category). For each candidate system and
policy, the runner reports recall, precision, false-positive injection rate,
negative abstention, hard-negative decoy rejection, exact-identifier,
paraphrase and multilingual recall, mean context size and latency.

The runner compares the shipped lexical overlap gate (`selectTopicRecallRows`)
with a confidence-aware gate (`selectSemanticTopicRows`):

1. drop session-shown rows;
2. if the prompt contains identifier-shaped tokens (snake_case, camelCase,
   hyphenated/CLI flags, function calls, filenames/paths), select only candidates
   containing the exact token and abstain on a miss;
3. otherwise accept vector candidates at or above a cosine threshold, and
   optionally abstain when the top candidate's lead over the runner-up is below
   a margin.

Candidate order is preserved, output stays capped at three memories and the
2,500-character bounded context; the gate never reranks. Threshold candidates
(0.05–0.80) and margin candidates (0–0.20, 80 combinations) are calibrated on
the 12 train samples only; eval labels are never read during calibration.

Committed run (warm model cache, CPU-only; candidate uses a separate production
`vectorSearch` call to read cosine scores, so external latency includes two
embedder process spawns per query):

| System | Threshold / margin | Retrieval p50 (ms) | Candidate total p50 (ms) | Recall (shipped → candidate) | Precision | Exact ID | Paraphrase | FP injection | Neg. abstain | Hard-neg. reject | Mean context chars |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lexical | n/a | 1.06 | n/a | 20.8% → n/a | 45.5% → n/a | 83.3% → n/a | 0.0% → n/a | 15.6% → n/a | 100.0% → n/a | 83.3% → n/a | 116.7 → n/a |
| hashed-hybrid | 0.25 / 0.05 | 1.86 | 2.63 | 20.8% → 25.0% | 45.5% → 35.3% | 83.3% → 100.0% | 0.0% → 0.0% | 15.6% → 12.5% | 100.0% → 87.5% | 79.2% → 100.0% | 116.7 → 213.0 |
| neural-hybrid-minilm | 0.50 / 0 | 534.70 | 1059.52 | 20.8% → 45.8% | 45.5% → 61.1% | 83.3% → 100.0% | 0.0% → 33.3% | 15.6% → 18.8% | 100.0% → 100.0% | 83.3% → 79.2% | 115.8 → 250.8 |
| neural-hybrid-multilingual | 0.65 / 0 | 2143.82 | 4287.17 | 20.8% → 29.2% | 45.5% → 77.8% | 83.3% → 100.0% | 0.0% → 0.0% | 15.6% → 6.3% | 100.0% → 100.0% | 79.2% → 91.7% | 116.7 → 164.9 |

Topic-recall replay over non-rollback scenarios (18 scenarios, 36 later-prompt
steps) starts from the shipped first-step deliveries and reports recalled notes,
unwanted notes and silent-correct steps: shipped 23 / 3 / 11 of 12 for every
system; candidate hashed-hybrid 22 / 12 / 9, MiniLM 23 / 0 / 12 and
multilingual 20 / 0 / 12. Safeguards verify session dedupe, the three-memory
cap, the 2,500-character cap, repository and pending-proposal isolation, exact
identifier decoy rejection and stale/revised decoy evaluation. The existing
default topic-recall benchmark matches its committed snapshot and no baseline
snapshot is modified.

**Decision: no-go for a runtime or default retrieval change.** No candidate met
the bar (no held-out recall regression, at least 5 percentage points lower
false-positive injection, a paraphrase gain, preserved exact identifier, negative
abstention and hard-negative rejection, and no replay degradation). The hashed
candidate lost abstention and exploded replay unwanted notes (3 → 12); MiniLM
gained paraphrase recall but increased false-positive injection (15.6% → 18.8%)
and lowered hard-negative rejection (83.3% → 79.2%) while doubling latency;
multilingual MiniLM reduced false-positive injection (15.6% → 6.3%) but gained
no paraphrase recall and dropped replay recall (23 → 20) at ~2.1 s per query
before the extra score lookup. Default retrieval stays dependency-free and
unchanged; exact identifiers, session dedupe and bounded context already hold in
the shipped path.

**Limits.** The dataset is synthetic and small (24 held-out positive queries and
8 held-out negatives; one query is several points within a category). Only 12
train samples calibrate the grid, eval negatives have two queries per category,
and the external embedder spawns a process per query. The replay excludes
`rollback-followup` because that fallback path is separate and pinned by
existing tests. Scores are read via a second `vectorSearch` call in the
benchmark rather than surfaced by `fetchRepoContext`, so candidate latency is an
upper bound. `bench/results/semantic-topic.json` records the full metrics, and
`tests/semantic-topic-eval.test.ts` pins the schema, safeguards, training-only
calibration metadata and no-go evidence; wall-clock fields are not snapshot-checked.

## Vector scaling, indexing and bounded rerank (`npm run bench:vector-scaling`, #296)

`bench/datasets/vector-scaling.ts` rebuilds deterministic synthetic corpora of
1,000, 10,000 and 50,000 memories from a fixed seed (`20261228`). Each corpus
reuses the 45 hand-written needles/decoys and 30 labelled queries from
`scale-1k` (15 exact-symbol, 15 paraphrase; one target per query) and fills the
rest with unique template-generated inventory notes. Same seed produces
identical notes, keys and labels on every platform.

Four offline systems run per corpus, each in a fresh Node worker so memory and
the query-side IDF cache are isolated:

- **fossel-fts** — production `searchFts()` lexical baseline (the shipped
  default when embeddings are disabled).
- **fossel-vector-scan** — production `vectorSearch()` over built-in 256-dim
  feature-hashed vectors with repo query-IDF weighting, brute-force cosine over
  all stored vectors and sort.
- **sqlite-vec-knn** — the same stored vectors copied into a benchmark-only
  `vec0` cosine table and queried by KNN (`sqlite-vec` is already an optional
  devDependency used by `bench:neural`; no runtime dependency is added).
- **sqlite-vec-bounded-rerank** — `vec0` KNN top-20 fused with FTS5 top-20 via
  the production weighted RRF (`fts=1`, `vector=0.8`), returning top 10.

The runner reports cold start, index build, SQLite size, raw vector bytes, RSS
and heap, p50/p95 query latency (5 untimed warmups, then 30 timed queries),
MRR and per-category hit rates, plus top-10 scan-vs-vec0 ranking parity. Each
worker/size runs in isolation; wall-clock fields vary between runs, so the
output in `bench/results/vector-scaling.json` is committed as evidence rather
than snapshot-gated, and the runner is outside `npm run ci`.

Committed run (Linux CPU-only, Node 22, sqlite-vec 0.1.9):

| Size | System | p50 (ms) | p95 (ms) | Peak RSS (MB) | DB (KB) | MRR | Symbol hit@1 | Paraphrase hit@3 | Scan parity (order / set) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | fossel-fts | 0.77 | 1.85 | 111.3 | 768 | 0.521 | 100.0% | 0.0% | n/a |
| 1,000 | fossel-vector-scan | 7.32 | 9.92 | 132.7 | 2,104 | 0.285 | 46.7% | 0.0% | n/a |
| 1,000 | sqlite-vec-knn | 0.84 | 0.87 | 108.5 | 3,172 | 0.285 | 46.7% | 0.0% | 29/30 (30/30) |
| 1,000 | sqlite-vec-bounded-rerank | 1.70 | 2.86 | 114.5 | 3,172 | 0.527 | 100.0% | 0.0% | n/a |
| 10,000 | fossel-fts | 0.77 | 9.83 | 122.1 | 6,012 | 0.520 | 100.0% | 0.0% | n/a |
| 10,000 | fossel-vector-scan | 89.58 | 113.44 | 282.8 | 19,344 | 0.267 | 46.7% | 0.0% | n/a |
| 10,000 | sqlite-vec-knn | 7.26 | 7.49 | 173.0 | 29,840 | 0.267 | 46.7% | 0.0% | 30/30 (30/30) |
| 10,000 | sqlite-vec-bounded-rerank | 8.59 | 18.21 | 174.3 | 29,840 | 0.530 | 100.0% | 6.7% | n/a |
| 50,000 | fossel-fts | 0.85 | 48.85 | 182.6 | 30,636 | 0.518 | 100.0% | 0.0% | n/a |
| 50,000 | fossel-vector-scan | 604.99 | 643.98 | 414.9 | 96,104 | 0.217 | 40.0% | 0.0% | n/a |
| 50,000 | sqlite-vec-knn | 36.55 | 38.23 | 297.1 | 147,456 | 0.217 | 40.0% | 0.0% | 30/30 (30/30) |
| 50,000 | sqlite-vec-bounded-rerank | 39.99 | 90.75 | 298.9 | 147,456 | 0.530 | 100.0% | 6.7% | n/a |

Cold start stays ~17-22 ms; index build grows to ~3.6 s (FTS only), ~5.6 s
(embedding backfill + insert for scan) or ~6.5 s (vec0 build). The `vec0`
table adds ~51 MB on disk at 50k on top of ~50 MB of stored float32 vectors;
the FTS-only database is ~30 MB. `fossel-fts` runs with embeddings disabled
and builds no vector table, matching the shipped default. The single 1k
exact-order mismatch is a near-tie swap between two filler notes in the same
top-10 set: quality is identical and top-1 is unchanged.

**Decision: no-go for a production retrieval or default change.** The decision
rule requires, at the largest corpus, same-set parity and identical quality,
at least 2x p95 speedup over the scan, and bounded rerank improving MRR by at
least 0.05 over the shipped FTS baseline without category regression. `sqlite-vec`
passes parity and speed decisively (16.85x p95 speedup, 643.98 -> 38.23 ms at
50k, same result set and quality on all 30 queries at every size), but bounded
rerank only reaches MRR 0.5300 versus shipped FTS 0.5178 (+0.0122): lexical
already finds 100% of symbol targets at top 1, and the vector leg adds only one
paraphrase hit@3 (6.7%) at 10k/50k. That gain does not justify adopting a
native-extension dependency across platforms or changing the dependency-free
default. Default retrieval and all existing snapshots are unchanged;
`sqlite-vec` remains a benchmark-only devDependency and no runtime dependency
or external service is added. A future opt-in indexing path would need its own
maintainer-reviewed proposal, cross-platform packaging verification and a
stronger quality case.

**Limits.** Corpora are synthetic and template-generated, with 30 queries (15
exact-symbol, 15 paraphrase) and one target each; results do not predict
real-repository corpus growth or semantic paraphrase quality. Timings come from
one Linux host and are warm-cache wall clock over 30 queries, so p95 is coarse
and run-to-run variance exists. `sqlite-vec` loading is verified only in this
environment, not on Windows/macOS. Only built-in hashed vectors are compared
(no external model; see `bench:neural` and `bench:neural-hybrid` for model
comparisons), and rerank pool/weights were fixed from production defaults rather
than tuned. `tests/vector-scaling-eval.test.ts` pins dataset determinism,
validation, decision thresholds and the committed result schema.

## Adding a benchmark case

A retrieval change only counts if the numbers support it, and the numbers come from the
eval dataset. Here is how to add a query to the committed `repo-memory` set so the change
is measured rather than asserted.

### The shape of an entry

The dataset is `bench/datasets/repo-memory.json`. Two arrays, cross-referenced by `key`:

- `memories[]` — the things to be found. Each is `{ "key", "note", "type", "tags" }`,
  where `key` is a stable label (e.g. `m-pnpm`), `note` is the memory body, and `type` /
  `tags` are metadata. This is what gets ingested into the in-memory store, in array
  order (recency order, newest first).
- `queries[]` — the eval cases. Each is
  `{ "id", "query", "relevant", "category", "rationale" }`, where `relevant` is a list
  of the `memories` `key`s that *should* come back. A one-item `relevant` probes hit@k;
  a multi-item `relevant` probes recall@k. `category` must be one of the labels the
  per-category table above already tracks (`exact`, `identifier`, `path`, `ticket`,
  `paraphrase`, `synonym`, `multi`, `superseded`), because the report groups by it.

To add a case:

1. If the answer it should surface is not already in the store, add a memory to
   `memories[]` with a new `key` and a one-line `note`.
2. Add a query to `queries[]` with a unique `id` (prefix it by category, e.g.
   `q-paraphrase-<slug>`), the `query` text, a `relevant` list of memory `key`s, and the
   `category`. Add a `rationale` line for the `exact` / `synonym` / `superseded` cases so
   a future reader knows why it belongs there.
3. Re-run `npm run bench` (the default writes the snapshot) and inspect the diff under
   `bench/results/repo-memory.json` — your new query now shows up in the per-category
   table.
4. `npm run bench:check` must come back clean, i.e. the committed snapshot matches a
   fresh run. If it drifts, the snapshot is stale: `npm run bench` rewrites it and the
   diff is what you commit alongside the dataset change.

Reading the output: the aggregate block reports **hit@k** and **MRR** on the `search`
surface for each mode, plus a `byCategory` breakdown. The `context` surface is there to
remind you the backfill inflates the number, so judge a retrieval change on `search`,
not `context`. The per-mode miss list at the bottom is the design tool: it names the
exact queries that came back empty, which is what you read to decide whether a change
is worth keeping.

The rule: a retrieval tweak is only merge-ready when `npm run bench` shows it moved the
number you care about in the intended direction, and `bench:check` passes after the
snapshot is refreshed. No movement, no merge.

## Tuning sweeps

Retrieval constants are chosen by measurement, not by feel:

```bash
npx tsx bench/sweep.ts                  # sweep the vector-leg fusion weight
npx tsx bench/sweep.ts --sweep floor    # sweep the vector cosine floor
npx tsx bench/sweep.ts --sweep vector --values 0,0.2,0.5,1
```

Every sweep prints an `fts-only` row measured in the same run, so each setting is
compared against the keyword-only baseline rather than against a remembered
number.

One lesson worth repeating: **the fusion weight is coupled to embedder quality
and must be re-swept whenever the embedder changes.** It moved from 0.2 to 0.8
over the course of Phase 2 as IDF weighting and character n-grams made the vector
leg stronger.

## Reading the output

The most useful section is the per-mode miss list at the bottom — the actual
queries that returned nothing relevant, with what came back instead. Aggregate
percentages tell you whether something moved; the miss list tells you why, and it
is what drove the largest improvement in the project (the stemmed-prefix tier was
designed by reading it, not by guessing).

## Live matched coding-task comparison (#293)

An opt-in, credit-spending live check with Kiro CLI comparing no Fossel, manual MCP and agentic hooks on two coding tasks with hidden tests. It is not run in CI. See [`live-matched-eval.md`](live-matched-eval.md) for the procedure, results and limitations.

## Committed retrieval results (`repo-memory`)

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
redistributed and must be downloaded. See [Datasets](#datasets)
for metric definitions, the dataset design constraints, and how to run it.

---

## Neural comparison results

1,000 synthetic developer docs, 15 symbol queries and 15 paraphrase queries.

| System | Symbol top-1 | Paraphrase top-3 | Query p50 | Index build (1,000 docs) |
|---|---:|---:|---:|---:|
| Fossel (SQLite FTS5) | 100% | 0% | 0.76 ms | 88 ms |
| sqlite-vec + MiniLM | 60% | 86.7% | 15.4 ms (embedding + KNN) | 47.1 s |

Measured on Intel i5-1135G7 (neural wall-clock range across runs: 18.5–47.1 s index, 5.9–15.4 ms p50).

The full tables follow.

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

Measured on an Intel Core i5-1135G7 (8 logical cores, 15.8 GB RAM), Windows 10.0.26300 x64, Node v22.21.1, SQLite 3.53.0, sqlite-vec v0.1.9, transformers.js 4.3.2. The raw output, including per-query ranks, is in [`bench/results/neural-compare.json`](results/neural-compare.json). Reproduce with `npm run bench:neural`. It is not part of `npm run ci` because the first run downloads the model.

### What the numbers show

- **Identifier lookup favors FTS5.** The default search ranked the right document first for all 15 symbol queries (error codes such as `PGRST301`, function names, config keys, CLI flags). The dense baseline did so for 60.0%. Three of its misses ranked a sibling identifier (for example `PGRST302` beside `PGRST301`) above the target, the failure to expect from an embedding model on near-identical tokens.
- **Paraphrase favors dense embeddings.** With no shared vocabulary, FTS5 returned no relevant document in the top 3 for any of the 15 paraphrase queries. The dense baseline ranked the right document first for 66.7% and in the top 3 for 86.7%. The built-in hashed vectors do not close the gap: hybrid reached 6.7% top-3, which is one query.
- **No model, no download, no network.** Fossel's default path loads nothing: cold start was 38.6 ms (opening the file and running migrations) and the 1,000-document index took 87.7 ms. The dense baseline needs the 86.9 MB `all-MiniLM-L6-v2` model (stored outside the database file), downloaded on first use over the network. With the model already cached, its cold start was 282.6 ms (model load, first inference, creating the `vec0` table) and building the index took 47072.5 ms, almost all of it embedding the documents on CPU. The download time is not in these figures.
- **Query cost.** The default path had a 0.764 ms p50 (2.978 ms p95). The dense baseline spent 9.016 ms p50 embedding the query, then 6.173 ms p50 on the KNN search, for 15.406 ms p50 end to end. Sub-millisecond lookup describes the default FTS5 path at p50 only.
- **The hybrid path is not cheap.** `fetchRepoContext()` with hashed vectors took 10.863 ms p50. It does more than ranking (pinned and recent lookups, entity matching, an access-count write), and its vector leg scans every stored vector on each query.
- **Database size.** 1136.0 KB, 2552.0 KB and 1812.0 KB, all small. These are not like-for-like: the Fossel files carry the full Fossel schema, and the sqlite-vec file holds only a documents table and the vector table.

For a coding agent that mostly looks up symbols, error codes and file names, the default FTS5 path needs no model, no network and no startup cost, and it was the more accurate of the two on those queries. When a question is worded differently from the stored note, dense embeddings do better. Fossel can use them through the optional `FOSSEL_EMBEDDER_CMD` (see [Hybrid semantic search](../ARCHITECTURE.md#hybrid-semantic-search-optional)).

### Limits of this benchmark

- **The corpus is synthetic.** It is generated from templates plus 45 hand-written documents, and the symbol/paraphrase split is deliberate. Each symbol query is a verbatim substring of its target, so a perfect FTS5 score on that half is expected by construction. Paraphrase targets share no content words with their queries by construction, so FTS5 cannot match them lexically. Neither half predicts accuracy on a real repository's memories.
- **The query set is small.** Each query is worth 6.7 points of recall within its half, and p95 over 30 samples is the 29th-fastest.
- **The dataset was revised after the first run.** The first version gave every paraphrase query a decoy that reused the query's own words. All three systems, the dense one included, ranked those decoys first, so paraphrase top-1 was 0.0% for every system and told nothing. The 15 paraphrase decoys were replaced with generic documents. The change was made after seeing results and it raises the dense baseline's paraphrase score. The sibling-identifier decoys on the symbol queries were kept.
- **One machine, one recorded run.** Latency is wall-clock and varies. An earlier run on the same dataset measured `searchFts()` at 1.181 ms p50, against 0.764 ms in the recorded run.
- **Dense search is measured alone.** The baseline is not fused with BM25, and Fossel was not run with an external embedder, which is the configuration that combines both. This benchmark does not measure that combination.

---

## Offline agentic evaluation

`npm run eval:agentic` is a reproducible offline end-to-end evaluation using real CLI processes, real stdio MCP servers and real lifecycle-hook CLI payloads against disposable repositories (no live model requests). It initializes an opted-in repository with `fossel init --agentic` and exercises: Stop-hook durable knowledge proposal → human approval → fresh-session recall → topic change recall → repeated-prompt silence → unfinished-work handoff → Codex startup recovery → MCP correction proposal → human approval → corrected recall with historical integrity → explicit handoff clear, plus repository isolation, default-off hooks, malformed config/payload failure behavior and doctor configuration-vs-execution reporting. It also verifies repository write policies: reviewed mode refuses direct writes and hook handoff capture while proposals stay pending until human approval, read-only mode refuses all MCP writes (including proposals) while human CLI overrides and reads still work, and invalid config fails closed without blocking reads.

The script prints a JSON report with wanted vs unwanted memory injections, duplicate delivery prevention, repository isolation checks, pending-proposal recall leaks, correction/historical integrity failures, working-memory capture/recovery/clear status, configuration, failure-behavior and write-policy checks, and every named check. It is fixture evidence only and is distinct from the earlier authenticated live Codex acceptance runs.

`npm run eval:capture` is a separate offline fixture evaluation (real CLI hook payloads, disposable repos, isolated DB; no model or network) comparing capture coverage, unwanted reminders and duplicate writes for read-only work, multiple tasks, completed/trivial tasks, active Stops, existing handoffs, concurrent/replayed Stops, and reviewed/read-only write policies. It prints JSON metrics and is fixture evidence only; no live authenticated client was re-run for this slice.

## Memory outcome evaluation

`npm run eval:outcomes` is a deterministic offline benchmark that compares **No Fossel**, **Manual MCP memory retrieval** and **Agentic Fossel** on versioned held-out coding tasks (`bench/datasets/memory-outcomes.json`, version 1) covering repository conventions, previously encountered bugs, stale/corrected memories, unfinished-task handoffs, topic switches and negative controls. Each task runs in an isolated workspace and database; a scripted solver chooses a baseline or grounded artifact based only on whether required markers were injected, and objective fixture cases score task success, convention violations, repeated mistakes, retrieval precision/recall, handoff delivery and injected context size (characters and tracked memories). The committed baseline is `bench/results/memory-outcomes.json`, checked for drift by `npm run eval:outcomes:check` and CI.

It is synthetic fixture evidence, not live model performance: no model calls are made and no token or cost savings are estimated or claimed. Optional live-model evaluation is kept separate from the offline runner and CI; the protocol and baseline table are documented in [bench/README.md](#memory-outcomes-committed-offline).
