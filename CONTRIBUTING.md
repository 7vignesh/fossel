# Contributing to Fossel

Thanks for helping improve Fossel. This guide covers how to report issues, set
up your environment, and open a pull request that lands cleanly.

Fossel is a **local-first MCP memory server** for coding assistants. The guiding
constraint behind almost every decision: **no LLM, no model download, no network
at runtime.** Where a general memory tool would call an LLM, Fossel uses a
heuristic or hands the judgment back to the client's own model. Please keep this
constraint in mind for any contribution.

## Table of contents

- [Where to start](#where-to-start)
- [Reporting issues](#reporting-issues)
- [Development setup](#development-setup)
- [Making changes](#making-changes)
- [Working with retrieval / search](#working-with-retrieval--search)
- [Opening a pull request](#opening-a-pull-request)
- [Project layout](#project-layout)
- [Releases](#releases-maintainers)

## Where to start

New here? Good places to begin:

- **[`good first issue`](https://github.com/7vignesh/fossel/labels/good%20first%20issue)** — small, well-scoped tasks with clear acceptance criteria. The best entry point. If none is open, ask on any [`help wanted`](https://github.com/7vignesh/fossel/labels/help%20wanted) issue and we will help you scope a first piece.
- **[`help wanted`](https://github.com/7vignesh/fossel/labels/help%20wanted)** — meatier work for when you know the codebase.
- **Verify a client.** If you use a client the [support table](docs/clients.md#client-support-and-status) lists as unverified or fixture-tested, following its setup page on a real install and reporting what happened is one of the most useful contributions ([#121](https://github.com/7vignesh/fossel/issues/121), [#287](https://github.com/7vignesh/fossel/issues/287)).
- **[Read `ARCHITECTURE.md`](ARCHITECTURE.md)** to understand how retrieval fits together before diving in. The module header comments in `src/lib/` carry the per-file detail.

Issues are also tagged by subsystem so you can find work in an area you care about:

| Label | Area |
|-------|------|
| [`area:retrieval`](https://github.com/7vignesh/fossel/labels/area%3Aretrieval) | Search, FTS, embeddings, fusion, ranking |
| [`area:tools`](https://github.com/7vignesh/fossel/labels/area%3Atools) | MCP tool surface |
| [`area:cli`](https://github.com/7vignesh/fossel/labels/area%3Acli) | `fossel init` / `doctor` and the CLI |
| [`area:docs`](https://github.com/7vignesh/fossel/labels/area%3Adocs) | Documentation |
| [`area:ci`](https://github.com/7vignesh/fossel/labels/area%3Aci) | CI, build, release, tooling |

Comment on an issue before you start so we can avoid two people doing the same work. All participants are expected to follow the [code of conduct](CODE_OF_CONDUCT.md).

Keep documentation in UTF-8. In Windows PowerShell 5.1, use `Get-Content -Encoding UTF8 README.md` to read Unicode correctly; a default console code page can display valid punctuation incorrectly.

## Reporting issues

Before opening an issue, please [search existing issues](https://github.com/7vignesh/fossel/issues)
to avoid duplicates.

- **Found a bug?** Open a [bug report](https://github.com/7vignesh/fossel/issues/new?template=bug_report.yml).
  Include the exact tool call or CLI command, what you expected, what happened,
  and your Fossel / Node / OS versions. A minimal reproduction is worth more than
  a long description.
- **Have an idea?** Open a [feature request](https://github.com/7vignesh/fossel/issues/new?template=feature_request.yml).
  Describe the problem you are solving, not just the solution, and explain how it
  fits Fossel's local-first, no-network constraint.
- **Security concern?** Do not open a public issue for anything exploitable.
  See [SECURITY.md](SECURITY.md) for how to report it privately.

Issues labeled [`good first issue`](https://github.com/7vignesh/fossel/labels/good%20first%20issue)
are a good place to start.

## Development setup

Fossel targets **Node 20+** (CI runs on Node 20 and 22; the Docker image pins Node 22).

```bash
git clone https://github.com/7vignesh/fossel.git
cd fossel
npm install
npm run ci        # the full gate: typecheck + typecheck:bench + test + build + smoke
```

Useful scripts:

| Command | What it does |
|---------|--------------|
| `npm run dev` | Run the MCP server over stdio from source |
| `npm run typecheck` | TypeScript type check (`tsc --noEmit`) |
| `npm test` | Unit tests (`node:test` via `tsx`): every other file in parallel, then the five dataset evaluations two at a time (see `scripts/test.mjs`) |
| `npm run smoke` | End-to-end MCP roundtrip against a temp DB |
| `npm run build` | Production build (`tsup`) |
| `npm run bench` | Score fts/vector/hybrid retrieval on the committed eval set |
| `npm run bench:check` | Fail on retrieval-quality drift |
| `npm run eval:agentic` | Offline end-to-end agentic workflow evaluation (see `bench/README.md`) |
| `npm run eval:capture` | Offline capture-coverage and reminder-noise fixtures |
| `npm run eval:outcomes` | Run the offline held-out memory outcome benchmark (synthetic) |
| `npm run eval:outcomes:check` | Fail on memory-outcome snapshot drift |
| `npm run start` | Run the built server (`node dist/index.js`) |
| `npm run ci` | Everything above that CI runs |

The README's one-click install badges go through https redirects because GitHub
strips app links; the underlying deep links are
`cursor://anysphere.cursor-deeplink/mcp/install` and `vscode:mcp/install`. They
are generated in `scripts/install-links.mjs`, and `tests/install-links.test.ts`
fails if the README or landing page drifts from it.

The database lives at `~/.fossel/memory.db`. Override it with `FOSSEL_DB_PATH`
for local experiments so you never touch your real memories.

## Reproducible setup with Docker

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

## Making changes

A few principles the codebase follows. Matching them makes review faster:

- **Keep tools thin.** MCP tool files in `src/tools/` should resolve the repo,
  call a `src/lib/` function, and return `{ content: [{ type: "text" }] }`,
  catching errors into `isError: true` rather than throwing. Put logic in `lib`.
- **Surgical changes.** Every changed line should trace to the issue or feature
  you are addressing. Avoid drive-by refactors, reformatting, or unrelated
  cleanups in the same PR.
- **Write tests.** New features and bug fixes need tests. For bug fixes, add a
  test that reproduces the bug first, then make it pass. Tests use `node:test`
  and live in `tests/`.
- **Migrations are append-only.** Schema changes go in `src/db/migrate.ts` as a
  new sequentially named migration. Never edit an already-shipped migration;
  existing databases have already run it. Keep `src/db/schema.sql` (the
  hand-maintained reference of the final shape) in sync.
- **Stay dependency-light.** Do not add heavy dependencies. Anything that would
  require a network call, model download, or LLM at runtime is out of scope by
  design.

## Working with retrieval / search

Anything that touches search (`src/lib/fts.ts`, `fusion.ts`, `embeddings.ts`,
`idf.ts`, `vector-index.ts`, `context.ts`) **must be measured**:

1. Run `npm run bench` before and after your change.
2. Keep the change only if the numbers support it. Commit the updated results
   snapshot.
3. `npm run bench:check` must not report drift.

Several ideas have been implemented, measured, and removed because the numbers
did not hold up (see the "tried and rejected" notes in `fusion.ts` and
`fts.ts`). Please do not re-try those without new evidence.

Note: stored embedding vectors must stay a pure function of their own text.
Corpus-derived weighting (IDF) is applied to the **query** side only, otherwise
every vector goes stale on any corpus change.

## Opening a pull request

1. **Fork** the repo and create a branch from `main`:
   ```bash
   git checkout -b fix/import-rollback
   ```
   Use a short, descriptive branch name (`fix/...`, `feat/...`, `docs/...`).
2. **Make your change** with tests. Keep the PR focused on one concern.
3. **Run the full gate locally** and make sure it is green:
   ```bash
   npm run ci
   ```
4. **Commit** with a clear message. We loosely follow
   [Conventional Commits](https://www.conventionalcommits.org/): `fix:`, `feat:`,
   `docs:`, `chore:`, `refactor:`, `test:`. One logical change per commit where
   practical.
5. **Push** and open a PR against `main`. In the description, include:
   - **What** changed and **why**.
   - The issue it closes (`Closes #123`), if any.
   - **How you tested it** (which commands you ran, new tests added).
   - For retrieval changes, the before/after `npm run bench` numbers.
6. **CI must pass.** Every push and PR runs `npm run ci` on GitHub Actions. PRs
   with a red build will not be merged.

Keep the PR reviewable: small and focused merges faster than large and sprawling.
If a change grows, consider splitting it.

## Project layout

- `src/db/` — `client.ts` (singleton WAL connection), `migrate.ts` (sequential
  named migrations, the runtime source of truth), `schema.sql` (reference shape).
- `src/lib/` — domain logic: repo resolution, context assembly, FTS, fusion,
  embeddings, dedupe, inference, temporal grounding, git-aware file refs,
  portability.
- `src/tools/` — thin MCP tool registrations (keep logic in `lib`).
- `bench/` — the retrieval benchmark and its committed eval set.
- `tests/` — `node:test` unit tests.
- `site/` — docs pages, generated snapshots (`npm run docs:snapshot`), and
  static files such as `llms.txt` that `npm run build:site` copies into `public/`.

## Releases (maintainers)

Releases use git tags `v*`; CI publishes to npm (see
`.github/workflows/publish.yml`). Bump the `package.json` version before tagging.

---

By contributing, you agree that your contributions are licensed under the
project's [LICENSE](./LICENSE).
