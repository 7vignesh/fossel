## [Unreleased]

## [4.0.0] - 2026-12-31 - Repository identity, legacy adoption and scoped search

Fossel 4.0 changes how a repository is identified, so unrelated repositories never share memories, and it scopes `search_memory` to the current repository by default. Both are breaking. Memories saved by 3.5.0 or earlier are kept, unchanged, but stay hidden until you adopt them with `fossel inspect legacy`; nothing is reassigned automatically. The release also caps note size and response length, keeps agent writes inside the workspace repository, and cuts median lifecycle-hook latency by 43-58% on Windows. It adds no client features. Full procedure: [docs/upgrading-to-4.0.md](docs/upgrading-to-4.0.md).

### Upgrade from 3.5.0

1. **Back up first.** With no agent running, copy `~/.fossel/memory.db` (or your `FOSSEL_DB_PATH` file) with any `-wal`/`-shm` files beside it, or run `export_memories`.
2. Run `fossel update` (or use `npx -y fossel@latest`) and restart your agents. Migration 021 runs on first open; it records existing keys as legacy and edits no rows.
3. In each repository, run `fossel inspect legacy` to list older keys with counts, `legacy show <key>` to read them, then `legacy adopt <key>` (`--dry-run` to preview, `--ids` to move only some rows). Adopt from the checkout the rows belong to.
4. Scripts or agents that relied on `search_memory` searching every repository must pass `allRepos: true`.

**Rollback.** To undo one adoption, run `fossel inspect legacy adopt <new-key>` from a checkout whose key is the old one, or restore the backup. To downgrade to 3.5.0, restore the pre-upgrade backup: 3.5.0 reads untouched legacy rows, but not rows written or adopted under 4.0 keys.

### Breaking

- **Repository identity (#327, #328).** A repository with a remote is keyed `host[:port]/path` (`github.com/acme/app`, `gitlab.com/group/sub/project`, `git.internal.example:2222/acme/app`), GitHub included, instead of `acme/app`. A repository without a usable remote (none, a local path, `file://`, or a URL Fossel cannot read as host and path) is keyed `folder~<12 hex>`, a hash of the Git common directory, which linked worktrees and subdirectories share; outside Git it hashes the directory. Unrelated repositories with the same folder name, or the same `owner/repo` on different hosts, no longer share memories, hook recall or id-based edits. SSH, HTTPS, `ssh://`, `git+ssh://` and `git://` spellings of one remote give one key; credentials, default ports and `.git` are dropped and the host is lowercased; non-default ports, hosts and path case stay distinct. If Git cannot verify a checkout, MCP tools say so and hooks stay silent instead of guessing.
- **Older memories are hidden until adopted.** Every key stored before 4.0 is recorded as legacy, because it cannot say which host or checkout its rows came from. Legacy rows are not shown to any repository or agent, and no alias or fallback read reaches them. `get_context` in a repository with no memories of its own shows a count-only notice naming the matching older key, never note text; `fossel init` and `fossel doctor` list the same keys. `fossel inspect legacy` lists, shows and adopts them (`--ids`, `--dry-run`, y/N confirmation, one transaction). Adoption re-keys rows in place: ids, history, pins, supersession, relationships, file references, embeddings, entities and pending corrections stay attached, and an `adopted` history entry is recorded. With `--ids`, a relationship between a moved and an unmoved memory is closed, and the preview says so.
- **`search_memory` searches the current repository by default (#329).** Without `repo` it used to search every repository. It now uses the same scope as `get_context`, including the pinned and recent fallback. `allRepos: true` searches every current repository on purpose and never includes unadopted older memories; `repo` together with `allRepos` is refused.
- **Explicit `repo` arguments.** A host-qualified or `name~hash` key is used as given. A name without a host (`acme/app`, `app`) means this workspace only when it equals the workspace's repository path, name or folder name. Any other such name that holds older rows is refused. Nothing is aliased by name similarity, and `fossel init` and `fossel doctor --fix` no longer merge keys that share a name; they report them.
- **Export version 4 (#328).** Exports list their legacy keys (`legacy_keys`). Rows from a v1-v3 export import as legacy and stay hidden until adopted. If that key already holds current memories, the older rows are refused and counted rather than stored as current.

### Changed

- **Agent writes stay in the workspace repository (#331).** `remember`, `store_context` and `dedupe_repo apply=true` refuse an explicit `repo` that is not the workspace repository, in every write policy. `delete_memory`, `update_memory`, `pin_memory`, `unpin_memory`, `supersede_memory` and `supersedes_id` only find memories in the workspace repository and report others as "not found in repository <key>". Reads, `dedupe_repo` plans, `import_memories` and `fossel inspect` are unchanged.
- **Note size limit and response budgets (#330).** Notes are limited to 4,000 characters on every write path (`remember`, `store_context`, `update_memory`, proposals, `import_memories`); a `remember` batch with an oversized item saves nothing. `get_context`, `search_memory`, `get_repo_context`, `summarize_repo_context` and the startup resource stay within 16,000 characters, keep whole memories in rank order and say how many were omitted. Existing longer notes are kept unchanged: MCP tools show their first 4,000 characters with a marker, hooks keep their existing budget, and `fossel inspect show` and export keep the full text. Access counts and hook "already shown" state now count only memories actually delivered.

### Performance

- **Faster lifecycle hooks (#332).** The CLI no longer loads the MCP server, its SDK or `zod` for commands that do not start the server; the build splits shared code into a `dist/chunk-*.js` file. On a fixed 200-memory fixture (Windows, Node 22, 15 alternating samples per side), median latency fell from 1,904 to 1,091 ms for SessionStart, 1,297 to 544 ms for UserPromptSubmit and 1,527 to 687 ms for Stop (Stop timed on a started session, so its Git checks are included). Loading the CLI module fell from 1,138 to 324 ms. Hook behavior and output are unchanged; `npm run bench:hook-latency` reproduces it. Limits: one Windows machine, Claude-shaped events only; Cursor, Kiro, Codex and Pi hooks and Linux and macOS were not timed, and the number of Git processes per hook is unchanged. Through `npx -y` each hook also pays for package resolution (5.9 s per prompt in the 3.5.0 audit). To avoid it, run `npm install -g fossel` before `fossel init --hooks`; `init` keeps existing hook entries, so hooks installed earlier keep `npx -y fossel` until you replace that prefix with `fossel` in the reported hook files.
- **Response size (#330).** A repository holding one 120 KB note returned 121,191 characters from `get_context` in 3.5.0 and 5,281 in 4.0; fifty 30 KB notes went from 993,712 to 15,047. A normal repository's response is unchanged (2,603 characters at limit 50).

### Known limitations

- Claude Code and Cursor hooks are fixture-tested only (#287), and no live MCP client was exercised for this release.
- `import_memories` can still add rows for any repository key; agent writes are limited to the workspace, but imports are an administrative path (#331).
- An SSH host alias without a dot (`github-work:acme/app`) gives `github-work/acme/app`, whose shape matches an older host-less key, so another workspace naming it explicitly is refused. The checkout's own resolution is unaffected.
- `tests/hook-guards.test.ts` "A reminder is emitted only after its one-shot flag is saved" can still fail under a heavily loaded full local suite on Windows (#324); CPU load alone did not reproduce it.
- The built-in embedder strips non-ASCII characters (#148); full-text search still covers those queries.

### Tests and docs

- **`npm test` runs the dataset evaluations last, two at a time (#333).** The five dataset evaluations used to run alongside every other test file. In a local full run they reached 90% and 117% of their time limits. They now run after the rest of the suite, two at a time; the slowest then used 57% of its limit. No test, assertion or time limit changed.
- **README rewritten** as a short overview. Detailed reference moved without rewording into [docs/cli.md](docs/cli.md), [docs/mcp-tools.md](docs/mcp-tools.md), [docs/clients.md](docs/clients.md), [docs/upgrading-to-4.0.md](docs/upgrading-to-4.0.md), [ARCHITECTURE.md](ARCHITECTURE.md) (embedder protocol), [bench/README.md](bench/README.md) (results and evaluations) and [CONTRIBUTING.md](CONTRIBUTING.md) (Docker setup).

## [3.5.0] - 2026-12-29 - Safer writes, more lifecycle clients and local diagnostics

Fossel 3.5 adds repository write policies, lifecycle hooks for Pi, Kiro and Cursor, and local decision traces, and fixes two concurrency failures. Everything new is opt-in or off by default: the default `writePolicy` is `direct` (the previous behavior), plain `fossel init` installs no hooks, the five default MCP tools are unchanged, and there are no database migrations since 3.4.0 (latest remains 020).

### Quick start

```bash
npx -y fossel@latest --version                      # 3.5.0
npx -y fossel init --hooks --pi                     # or --kiro / --cursor; review and trust hook files in the client
npx -y fossel init --decision-traces                # local decision traces; then: npx -y fossel traces show
```

To require review of agent writes, add `"writePolicy": "reviewed"` (or `"read-only"`) to the repository-root `.fossel/config.json`, keeping its other keys; reviewed writes queue as proposals for `fossel inspect`.

### Upgrade from 3.4.0

- **No database step.** No migrations since 3.4.0; memories, pins, handoffs and proposals carry over.
- Run `fossel update` (or use `npx -y fossel@latest`), restart your agent, then rerun `fossel init` with your usual `--hooks` flags so hook files and the `AGENTS.md` block pick up 3.5.0. Existing entries are preserved. Re-review and trust hook files where the client asks (Codex `/hooks`, Kiro workspace trust, Pi `/trust`).
- **Cursor:** rerunning `init --hooks --cursor` now writes six events to `.cursor/hooks.json` (3.4.0 wrote `sessionStart`, `beforeSubmitPrompt` and `postToolUse`).
- **Kiro:** plain project-level `init` registers Kiro MCP only when the project has a `.kiro` directory or you pass `--kiro`; a user-level `~/.kiro` counts only with `--global`. `--no-mcp` skips registration.
- **Malformed `.fossel/config.json` now blocks writes.** An unreadable or invalid repository config makes MCP and hook writes fail closed while reads keep working; `fossel doctor` reports it.
- Decision traces, the Pi extension and the `reviewed` / `read-only` policies stay off unless enabled. `--agentic` does not enable decision traces.

### Client support and verification

- **Codex CLI:** lifecycle hooks live-verified on Windows x64 with Codex CLI 0.177.1 (3.4.0); Linux and macOS through automated CI only.
- **Kiro CLI:** lifecycle hooks live-verified on Windows x64 with Kiro CLI 3.14.0 (headless). Manual MCP was exercised in one bounded live comparison (n=1 per cell; one of two attempts failed to load the tool). Automatic proposal and handoff capture is unsupported because Kiro `Stop` payloads carry no assistant text.
- **Pi:** live-verified against installed Pi 1.12.0 with a local loopback mock model, not a real provider.
- **Claude Code:** fixture-tested only; live acceptance is open for contributors (#287).
- **Cursor:** fixture-tested only; Cursor trust, hook execution and delivery are unverified.
- **OpenCode:** connection verified only. Gemini CLI, Windsurf, Claude Desktop, Zed, Continue, Cline and other stdio clients: unverified.
- No client has had model-visible hook delivery observed directly; live runs show it only indirectly. See the README client matrix for evidence links.

### Known limitations

- Claude Code live acceptance has not been done (#287).
- The built-in embedder strips non-ASCII characters (#148, predates 3.4.0); full-text search still covers those queries.
- Notes that name files still run Git inside the `remember` write transaction; moving Git work outside transactions is a possible later optimization.
- `tests/hook-guards.test.ts` "A reminder is emitted only after its one-shot flag is saved" can fail under a heavily loaded full local suite on Windows (#324); it passes in isolation and in CI.
- Write-policy enforcement is workspace/checkout-scoped, not database-wide (see SECURITY.md).

### Added

- **Reproducible memory outcome evaluation (#292).** Added the versioned synthetic held-out coding benchmark `bench/datasets/memory-outcomes.json` (v1), covering repository conventions, previously encountered bugs, stale/corrected memories, unfinished-task handoffs, topic switches and negative controls (clean workspace and irrelevant decoy) in isolated `ledger-service` workspaces and databases. `npm run eval:outcomes` deterministically compares No Fossel, Manual MCP memory retrieval and Agentic Fossel (Codex `SessionStart`/`UserPromptSubmit` with `topicRecall` and `startupHandoff`) using a scripted solver and objective module-case verification; it reports task success, convention violations, repeated mistakes, retrieval TP/FP/FN precision/recall, handoff delivery, forbidden stale deliveries and injected context characters/tracked memories. Committed baseline `bench/results/memory-outcomes.json` is checked for drift by `npm run eval:outcomes:check` and `tests/memory-outcomes-eval.test.ts`; baseline fixture results: No Fossel 2/10 task success, 2 convention violations, 5 repeated mistakes, 0/0/8 retrieval, 0 chars; Manual MCP 10/10, 0 violations, 0 repeated mistakes, 8/3/0 retrieval (72.7% precision / 100% recall), 12951 chars, 1 negative-control injection; Agentic Fossel 10/10, 0 violations, 0 repeated mistakes, 8/0/0 retrieval (100% / 100%), 13072 chars, 0 negative-control injections, 0 forbidden deliveries. Synthetic fixture evidence only: no model calls, no live-model claims and no token or cost savings estimates; optional live-model evaluation remains separate, and docs (`bench/README.md`, `README.md`, `CONTRIBUTING.md`) record the protocol and limits. No runtime, schema, dependency or version changes; existing retrieval and topic-recall snapshots unchanged.
- **Privacy-safe local memory decision traces (#291).** Explicit, repository-scoped opt-in (`fossel init --decision-traces` or literal `decisionTraces: true` in `.fossel/config.json`; not enabled by `--agentic`, plain init and default installs stay off) appends bounded local structured JSONL events at `~/.fossel/traces/events.jsonl` (override directory with `FOSSEL_TRACE_DIR`) with no network access, telemetry or external services and no hooks required. Recall paths (`get_context`, hooks and startup context) record selection, rejection and deduplication reason codes, source and candidate counts, latency, short-lived correlation ids and safe local identifiers; capture paths record proposal/handoff outcomes with reason codes; write-policy decisions are recorded separately. Events are rebuilt from a strict allowlist of known diagnostic codes and nanoid-shaped memory identifiers on write and validated again on read, so raw prompts, memory content, transcripts, filesystem paths and credentials are never persisted; explicit cross-repository `get_context` reads are not traced under the workspace repository; retention (7 days), event count (500), file size (256 KiB) and per-event size (4 KiB) are bounded, concurrent writers serialize on a short lock, and storage/state failures fail open silently without changing retrieval, ranking, capture, hook output or MCP stdout. Recall traces distinguish selected context and emitted output (`emitted_unverified` or `not_emitted`, with client delivery explicitly unobserved) from verified client delivery. Added `fossel traces show [--all] [--limit N] [--correlation ID]` and `fossel traces clear [--all]` (read-only and repository-scoped by default, never opening the database), `fossel doctor` enabled/default-off status, docs and focused tests; no schema, dependency, package-version or retrieval changes and benchmark snapshots are unchanged.
- **Kiro CLI lifecycle parity using supported hooks and MCP fallback (#289).** Kiro standalone v1 hooks (`.kiro/hooks/fossel.json`, global `~/.kiro/hooks/fossel.json`; installed by default with `fossel init --hooks` or filtered with `--hooks --kiro`) now share the opt-in lifecycle capabilities supported by verified Kiro CLI 3.14.0 V3 payloads (`SessionStart` `{session_id, hook_event_name, cwd}`, `UserPromptSubmit` plus `prompt`, `Stop` plus `running_jobs` only). Fresh `SessionStart` delivers bounded startup recall and opt-in `startupHandoff`; headless prompt-first ordering preserves early prompt recall/dedupe/task state, backfills the Git baseline on the late `SessionStart`, and delivers only the opted-in handoff there; repeated/resume `SessionStart` stays silent (verified 3.14.0 resume does not fire `SessionStart`). Opt-in `topicRecall` applies the shared first-prompt gate and later-prompt recall through `UserPromptSubmit` stdout with session dedupe, repository isolation and bounded output. Capture-enabled repositories get content-free task boundaries and bounded Stop reminders (one per substantive task, max three per session) with atomic claims that prevent repeats without `stop_hook_active`. Kiro CLI `Stop` payloads carry no assistant final message; automatic fenced proposal/handoff capture is deliberately **unsupported** (no transcript reads, no invented assistant text), and bounded reminders direct durable facts/handoffs to MCP `propose_memory`/`remember`/`save_handoff` or the local CLI without requesting uncapturable fence markers. Normal `fossel init` now registers Fossel MCP in `.kiro/settings/mcp.json` / `~/.kiro/settings/mcp.json` as the explicit fallback (project registration requires a project `.kiro` directory or an explicit `--kiro`; a user-level `~/.kiro` alone counts only with `--global`; existing entries preserved; malformed files skipped; `--no-mcp` skips), with doctor MCP/hook inspection and a Kiro capability line documenting supported events, verified limitations and MCP fallbacks; existing installer schema/trust behavior, write policies, human proposal review, create-only handoffs, repository/session isolation and all other clients are preserved. Added `tests/kiro-lifecycle.test.ts` real-payload/installer/concurrency/failure regressions, gated isolated live Kiro CLI 3.14.0 acceptance (`tests/kiro-live.test.ts`), `examples/kiro-lifecycle-acceptance.md`, docs and snapshot updates. No schema, dependency, package-version or retrieval changes; benchmark snapshots unchanged.
- **Cursor lifecycle integration for safe topic recall and opt-in handoff/capture (#290).** Cursor hook installation now writes the six documented `.cursor/hooks.json` events: `sessionStart`, `beforeSubmitPrompt`, `postToolUse`, `postToolUseFailure`, `afterAgentResponse` and `stop`. `sessionStart` returns startup recall (and opt-in `startupHandoff`) as JSON `additional_context`; repeated `sessionStart` with saved opt-in state is silent and preserves state while default-off behavior keeps the original reset. `beforeSubmitPrompt` still cannot inject context, so Fossel queues the first substantive prompt (and later substantive prompts with `topicRecall` opted in) in bounded session state (30-minute inclusive TTL), keeps only the latest repeated prompt, claims it atomically at most once on the next `postToolUse`/`postToolUseFailure`, and delivers recall as `additional_context`; no-tool turns deliver nothing, zero-match first recalls consume the queued prompt, expired/malformed pending state clears without consuming the first recall, and raw prompts are cleared after claim/clear (an expired pending prompt can remain in the local session file if no later event runs). Cursor workspace identity combines `cwd`, `workspace_roots` and `CURSOR_PROJECT_DIR`, normalizing a subdirectory `cwd` to a unique declared root and failing closed on missing, malformed, conflicting, outside-root or ambiguous identities; `afterAgentResponse` performs opt-in `captureProposals`/`captureHandoffs` from the documented `text` field normalized as the final assistant message, never reads `transcript_path` or transcripts, records hashed replay keys only (`source_client: cursor`), and always returns no output. `stop` stays silent, opens no storage and takes no Git baseline by default; with capture opted in (subject to write policy) it returns one bounded `followup_message` reminder per substantive task, capped at three per session, only for well-formed completed Stops (`status: "completed"` and non-negative integer `loop_count`), suppressing captured tasks and memory activity. Cursor's conversation-scoped `loop_count` is not treated as a per-task continuation; a valid Stop clears the content-free automatic-follow-up marker, and automatic follow-up prompts do not start a new substantive task (because `beforeSubmitPrompt` has no source marker, a prompt before the follow-up Stop is conservatively treated as that continuation). Shared write policies, pending-only proposal review in `fossel inspect`, create-only handoffs, repository/session isolation, dedupe, bounded context and fail-open behavior are preserved. `fossel doctor` reports Cursor lifecycle capabilities and the limits above; `fossel explain --topic-recall` includes Cursor. Verified with deterministic Cursor lifecycle fixtures/real CLI fixtures in `tests/cursor-lifecycle.test.ts` covering no-tool turns, delayed/expired events, repeated prompts, resume-style sessionStart repeats, repository isolation, subdirectory/multi-root/conflicting/ambiguous workspace identity, default-off Stop storage skip, capture, concurrent assistant captures, Stop caps and failures; no live Cursor client was available, so trust/execution/delivery remain unverified. Docs include `examples/cursor-lifecycle-acceptance.md`. Existing Claude Code, Codex, Pi, Kiro and default-off behavior remain unchanged; no raw prompts beyond the existing bounded queued-prompt mechanism, no polling, no transcript scraping, no schema/dependency/version changes.

- **Native opt-in Pi lifecycle extension (#288).** `fossel init --hooks --pi` writes one self-contained generated extension (`.pi/extensions/fossel.js`, or `<agent-dir>/extensions/fossel.js` with `--global`, honoring `PI_CODING_AGENT_DIR`) that uses current documented Pi extension events and delegates to shared `fossel hook pi:session_start`, `pi:before_agent_start` and `pi:agent_before_settle` logic. `session_start` delivers startup repository recall, sets the Git baseline and appends an opted-in `startupHandoff` as a hidden next-turn custom message; Pi `resume`/`reload` with saved state stay silent. `before_agent_start` provides first-prompt and opt-in `topicRecall` context as hidden custom messages and advances substantive task boundaries (custom-message-triggered runs are skipped). `agent_before_settle` is bound to eligible user-started runs (including intentional Fossel reminder continuations): the extension tracks Pi's documented run boundaries (`before_agent_start.messageType`, `agent_start`/`agent_end.messages` for the current low-level run, and `agent_settled` cleanup), skips custom-message-triggered runs, never falls back to an earlier task's assistant response when the current run has none, and parses strict `fossel-memory`/`fossel-handoff` capture blocks plus bounded one-continuation Stop reminders (one per substantive task, max three per session), passing `stop_hook_active` on the next settle so it captures silently and never loops. Shared direct/reviewed/read-only policies, human-reviewed pending proposals (`source_client: pi`), create-only handoffs, repository/session isolation, replay keys, dedupe, bounded context and fail-open behavior are preserved; Pi has no separate read-only/tool-use signal at settlement and aborted runs skip `agent_before_settle` capture, so those stay quiet. The extension reads no session files/transcripts, persists no prompts, launches no background agent, and MCP remains the fallback for direct tools. Installation is explicit opt-in, idempotent, never edits Pi settings or `mcp.json` (normal `init` can separately register MCP unless `--no-mcp` is supplied), and skips non-Fossel files/symlinks; project extensions load only after Pi project trust (`/trust` or `--approve`). `fossel init --hooks --pi --uninstall` cleanly removes only the marked generated file (pruning empty project dirs) before database/guidance work. `fossel doctor` inspects project/user Pi extensions, expected events, duplicate scopes and reports Pi capabilities/limitations. Existing Claude Code, Codex, Cursor and Kiro behavior and defaults are unchanged. Added focused hook/extension/install fixtures and an isolated live installed-Pi acceptance fixture using real Pi lifecycle events with a loopback mock model provider (no external credentials/network); all CI gates, eval:capture, docs snapshot and retrieval benchmarks remain green.

- **Bounded capture-aware Stop reminders for read-only work, later tasks and concurrent sessions (#286).** Capture-enabled repositories (`captureProposals`/`captureHandoffs`, subject to write policy) track content-free substantive task boundaries in hook state and may receive at most one Stop reminder per task, capped at three per session. Later tasks and read-only tasks with an unchanged readable Git baseline and no task memory activity receive bounded durable-fact/handoff guidance without prompts, hashes, transcripts or prose inference; default-off repositories keep the original one-shot Git-change reminder. A successful proposal capture (queued or already pending) or newly saved handoff suppresses that Stop's continuation and marks the task captured; memory activity suppresses; active and replayed Stops never emit continuations; existing handoffs stay create-only with CLI guidance. Reminder claims and proposal replay-key claims are atomic under the per-session state lock, so concurrent/replayed Stops emit at most one continuation and retain every replay key. Added `npm run eval:capture` offline fixture evaluation and focused regressions; baseline vs after fixture metrics: read-only reminders 0 -> 2/2, read-only proposal/handoff captures 0 -> 2/2, later-task reminders 0 -> 2, completed-captured unwanted reminders 2 -> 0, concurrent duplicate reminders 5 -> 0, proposal replay keys 1/4 -> 4/4. Concurrency hardening: task advancement uses locked read-modify-write; stale snapshots merge newer task progress, first-prompt delivery state and reminder claims instead of erasing them and cannot resurrect a settled follow-up marker; replay ledgers are on-disk authoritative so stale writers cannot resurrect rolled-back proposal claims or drop concurrent claims; delayed capture completion only marks its originating task and session generation; reminder claims verify full originating task identity (session generation, start time and task sequence) so a delayed Stop cannot claim a newer or reset task's reminder; intentional session resets clear task/reminder progress while retaining replay keys, and old-generation snapshots cannot restore them. Deterministic stale-writer/rollback regression tests added. Limitation: live MCP memory writes carry no session identity, so the task-window memory activity check remains repository-wide; clients expose no read-only/tool-use signal at Stop, so read-only eligibility is the explicit capture opt-in plus the substantive-prompt gate. No schema/dependency/version changes; retrieval benchmarks unchanged.

- **Repository write policies for MCP and hooks (#285).** `writePolicy` in the repository-root `.fossel/config.json` supports `direct` (default, preserving existing behavior), `reviewed` and `read-only`, enforced at the MCP tool and hook layers. `reviewed` refuses every direct MCP mutation (including `remember` batches, `supersede_memory`, `delete_memory`, `update_memory`, `store_context`, pin/unpin, `dedupe_repo` apply, `import_memories` and `save_handoff`) and Stop hook handoff capture, while `propose_memory` and opted-in Stop proposal capture may queue pending proposals that stay out of recall until approved in `fossel inspect`; refusals change nothing and are never silently converted into proposals. `read-only` refuses every MCP write including proposals and hook capture, while reads and read-only analysis remain available. `export_memories` still returns JSON without `path` in every policy, but filesystem `path` writes are refused before writing under `reviewed`, `read-only` and invalid config. Outside direct mode, retrieval and hooks do not persist derived embeddings (missing or stale vectors stay untouched), aliases or access counts. Malformed, unreadable, non-regular, oversized or unrecognized config fails closed for writes (reads stay available without side effects); repository-root discovery strips inherited Git selection environment variables, resolves nested directories through Git, and fails closed when a checkout root cannot be verified or the workspace path is missing/unreadable, falling back to the directory only for genuinely non-Git workspaces; workspace physical paths are resolved with `realpathSync.native` before discovery and the discovered physical Git root must contain the physical workspace, closing symlink/junction nested-workspace policy bypasses. `FOSSEL_TOOLS` selection cannot bypass the policy. Enforcement is workspace/checkout-scoped, not database-wide: stored repo keys do not map reliably to checkout paths, so a `direct` workspace can still write or import rows under another repo key (documented in README/SECURITY). Server instructions, tool descriptions, the `AGENTS.md`/rule block written by `fossel init`, Stop guidance and `fossel doctor` reflect the active policy; doctor flags Stop capture blocked by policy. Local human CLI overrides (`fossel inspect`, `fossel handoff`, `fossel init`, `fossel doctor --fix`, `fossel compact`) remain available; `fossel hook` honors the policy. Real MCP/hook regression tests (`tests/write-policy.test.ts`) cover direct compatibility, reviewed pending/approval flow, read-only refusal and CLI override, explicit repo and ID-based cross-repo refusals, `FOSSEL_TOOLS` non-escalation, malformed config fail-closed, hook capture behavior, embedding non-persistence with `FOSSEL_EMBEDDINGS=1` and missing/stale vectors, inherited Git env/missing Git/unverifiable roots/timeouts, and export path refusal; retrieval benchmarks are unchanged.

### Performance

- **Shared Git drift lookup in `get_context` (#147, #303).** Ranking and stale-file markers share one lookup, and distinct paths resolve in one `git cat-file --batch-check` process: 20-44 Git processes per call drop to 3 (median 112-316 ms to 18-20 ms in the PR's macOS arm64 benchmark; timings vary by machine). Responses and access counts are byte-identical. Thanks @Lazarus-coder.

### Fixed

- **No Git spawn inside the `remember` write transaction for notes without file paths (#319, #320).** `recordFileRefs` checked for a Git repository before checking whether the note names any file, so every `remember` held the database write lock for a Git process spawn. With several writers on a loaded machine this exhausted the 10 s `busy_timeout` and failed with `SQLITE_BUSY` (`database is locked`). Paths are now extracted first; results are unchanged. Uncontended `remember` drops from about 110 ms to 2-6 ms on Windows.
- **Windows decision-trace lock contention no longer drops events (#321, #322).** Creating the trace lock while a just-removed lock is delete-pending fails with `EPERM`/`EACCES` on Windows; this is now waited out within the existing 5 s lock deadline. Other platforms still fail fast on those codes.
- **Kiro MCP registration is project-scoped (#323).** Before release, plain project-level `init` would register Kiro MCP whenever `~/.kiro` existed and create `<repo>/.kiro/settings/mcp.json` in repositories that never used Kiro. Project registration now requires a project `.kiro` directory or an explicit `--kiro`; `--global`, existing entries and `--no-mcp` are unchanged.

### Evaluation, research and docs (not shipped in the npm package)

- Bounded live Kiro CLI matched comparison (#293, #317): two coding tasks x three conditions, n=1 per cell; directional only, with the manual MCP tool-loading failure documented. Tokens were not reported by the client and are not estimated.
- Memory outcome benchmark fixture correction (#312, #325): the invoice rounding task now uses half-even to the nearest 10 minor units in both memory and artifact, with tie, non-tie and negative cases. Task success and retrieval metrics are unchanged; injected context counts are updated above.
- Retrieval research with documented conclusions and no runtime retrieval changes: held-out neural hybrid (#294, #310), semantic-aware topic eligibility (#295, #311), vector scaling and bounded rerank (#296, #313).
- Task-scoped working memory design (#297, #314); implementation (#298) is deferred.
- Examples: LangChain and LangGraph memory (#300, #315) and optional OpenTelemetry/Langfuse trace export (#299, #316; sends only with `--send`).
- Onboarding, client capability matrix (live-verified / fixture-tested / unverified) and a setup feedback issue template (#301, #318).

## [3.4.0] - 2026-12-26 - Opt-in agentic memory: handoffs, topic recall and reviewed corrections

Fossel 3.4 lets coding agents carry unfinished work across sessions and keep durable memory accurate, without changing anything for existing installs. Every new behavior is an explicit opt-in: the default five MCP tools, plain `fossel init` and existing hook output are unchanged, and the two additive migrations (019 `repo_handoffs`, 020 `memory_proposals.correction_target_json`) preserve existing memories, pins, metadata and history.

### Quick start

```bash
npx -y fossel@latest init --agentic --hooks --codex   # or --claude; writes .fossel/config.json opt-ins and hook files
npx -y fossel handoff save --goal "..." --state "..." --next "..."
npx -y fossel handoff show
npx -y fossel inspect            # proposal-next, approve, history <id>, retire <id>, consolidate, supersede
```

Add optional MCP tools with `FOSSEL_TOOLS=core,propose_memory,get_handoff,save_handoff` (or `all`, now 20 tools). Hook files still need review and trust in the client (`/hooks` in Codex).

### Client support and verification

- **Codex CLI:** live authenticated acceptance on Windows x64 with Codex CLI 0.177.1 for agentic onboarding, Stop-hook proposal and handoff capture, fresh-session startup handoff delivery, topic-aware later-prompt recall with repeat suppression, reviewed correction approval (including pinned acknowledgement) and handoff clear without replay.
- **Claude Code:** the same opt-ins apply through documented `SessionStart`, `UserPromptSubmit` and `Stop` hooks, verified with fixtures and `npm run eval:agentic` only; no live Claude Code client was available for this release. The deployment rollback-anchor follow-up stays Codex-only.
- **Cursor, Kiro and other MCP clients:** MCP tools only (including the optional handoff and proposal tools); no lifecycle hooks.

### Added

- **Agentic onboarding (`fossel init --agentic`) and offline end-to-end evaluation (#272).** One explicit flag enables the existing supported repository capabilities in `.fossel/config.json`: `captureProposals`, `topicRecall`, `startupHandoff` and `captureHandoffs`. It reuses the safe atomic config writer, preserves unrelated keys and `startupHandoffMaxAgeHours`, is idempotent, refuses malformed/symlinked/non-regular config without changes, leaves plain `init` unchanged; `--agentic` itself does not trust hooks, change the MCP tool surface or permissions or enable direct autonomous memory edits (combining with `--hooks` installs hook files for client review/trust, and normal `init` MCP registration still runs unless `--no-mcp` is given). It explains Claude Code/Codex availability and what Cursor/Kiro retain, reuses existing Stop/startup lifecycle guidance (including a correction hint with `supersedes_id`), and `fossel doctor` reports each setting as repository configuration separately from hook trust/execution.
  - `npm run eval:agentic` (`bench/agentic-eval.ts`) is a reproducible offline evaluation over the real CLI, MCP stdio servers and lifecycle-hook fixtures: init --agentic -> proposal capture/approval/recall -> topic change delivery and repeat silence -> handoff capture/Codex recovery -> correction proposal/approval -> historical integrity -> explicit clear, plus isolation, pending exclusion, duplicate prevention, configuration and failure checks. It reports JSON metrics and clearly labels fixture evidence without live model requests.

- **Agent-proposed memory corrections with confirmed supersession (#270).** `propose_memory` accepts an optional `supersedes_id` (numeric row id or stable legacy id) to queue an explicit correction proposal for an existing live memory in the workspace repository; ordinary proposals and tool selection are unchanged.
  - The server binds the target's stable id, repository, reviewed content fingerprint and complete original note snapshot in an additive `correction_target_json` column (migration 020; existing proposal databases are preserved). Pending corrections never enter recall, FTS, access tracking or exports, and target-scoped dedupe keys keep corrections independent of ordinary notes. Missing, superseded and cross-repository targets are rejected at submission.
  - `fossel inspect` review and approval previews show the complete terminal-safe original and proposed replacement notes and target state. Approval requires y/yes; pinned targets require the exact `approve pinned <proposal-id>` acknowledgement. One immediate transaction rechecks proposal status, target stable identity, repository, live lifecycle state and fingerprint, then saves the replacement, supersedes the old memory (tombstone, changelog with stable replacement id, `supersedes` edge) and records the decision. Stale, deleted, changed, cross-repository, retired or unacknowledged pinned targets, duplicate replacement facts and failed writes leave durable memories unchanged without partial writes; a pinned target's replacement keeps the pin. Stop-hook correction capture replay keys canonicalize numeric and stable ids for the same target while ordinary proposal replay is unchanged. Rejection, cancellation, repeats and concurrent decisions are safe. History, `show` provenance, exports and migration preservation are verified.

- **Inspector memory history and safe retirement (#268).** Two more user-controlled lifecycle commands in `fossel inspect`, with no new MCP tools, schema changes, model calls or permanent deletion.
  - `history <id>` inspects live and superseded memories within the selected repository (other-repo ids are refused in scoped mode; all-repo scope labels the repo), showing status (live active recall versus superseded historical), timestamps, pinned state, the complete terminal-safe note, replacement references with live/superseded/missing/other-repository states, and the existing metadata changelog. New supersessions record the replacement's stable legacy id alongside the row id; legacy numeric-only references reuse unambiguous recorded edge provenance and are otherwise labeled unverifiable legacy references rather than presented as verified when row-ID reuse is possible. Deliberate retirement without a replacement is distinguished from unrecorded or malformed supersession metadata, and malformed metadata is reported safely. It is strictly read-only and adds no duplicate audit log.
  - `retire <id>` reuses `supersede_memory` without a replacement: previews the full note and effect, requires `y`/`yes`, protects pinned memories with the exact `retire pinned <id>` acknowledgement, and binds the confirmation to the previewed record with repository, lifecycle and fingerprint rechecks inside the write transaction. Cancellation, EOF, stale previews and repeated retirement write nothing; the row, changelog and exports keep the historical memory while live recall excludes it.

- **User-controlled consolidation in `fossel inspect` (#266).** Two interactive commands add a terminal review path for memory lifecycle work without new MCP tools, model calls or ranking changes.
  - `consolidate [n]` is a read-only single-repo report reusing `consolidate_memory`'s analysis: stale, redundant and possibly contradicted memories with usable `#id`, terminal-safe summaries and why each was flagged (default 20, at most 100 findings). Findings are labeled heuristic guesses rather than confirmed contradictions; all-repo scope and empty results are explained clearly, and nothing changes in memories, metadata, access counts or FTS.
  - `supersede <old-id> <new-id>` previews both live memories with their complete terminal-safe notes and, only after `y`/`yes`, tombstones the old memory with a changelog `superseded_by` and `supersedes` edge using the existing `supersede_memory` storage semantics; nothing is deleted. It needs one repo and refuses self-supersession, cross-repository pairs, non-live memories and cycles. Confirmation is bound to fingerprints of both previewed records; repository scope, lifecycle eligibility, both fingerprints and cycle prevention are rechecked inside the write transaction, and cycle traversal fails closed on missing records, malformed or ambiguous metadata, loops and chains over 64 links, so a change after preview writes nothing and asks for reconfirmation; EOF or any other answer cancels. Repeated actions are refused without duplicate writes, and the MCP `supersede_memory` outcomes stay compatible (repeated ids still report `not_found`, missing replacements `replacement_not_found`).

- **Claude Code prompt recall and startup handoff parity (#260).** Repository opt-ins now extend to documented Claude Code `SessionStart` and `UserPromptSubmit` hooks using the existing relevance gates, candidate/output budgets, session dedupe, delivered-only access tracking, repository isolation, untrusted framing and fail-open behavior. `topicRecall: true` applies the first-prompt relevance gate and later topic-aware recall to Claude Code as well as Codex without new ranking heuristics or model calls; `startupHandoff: true` (with optional `startupHandoffMaxAgeHours`) appends a separately framed, bounded handoff after durable Claude Code startup context without mutating the handoff, adding access counts, storing it as a memory or shrinking the durable budget. Fresh startup/clear/fork reset session state; in opted-in repositories resume/compact with saved state emit nothing and leave state/access unchanged, while default-off repositories keep the original reset-and-reload Claude Code lifecycle. Opted-in Claude Code startup marks and access-counts only the durable memories that fit the delivered budget. The strict deployment rollback-anchor fallback remains Codex-only because Claude Code documents that `UserPromptSubmit` can also fire on automatic turns and its payload has no equivalent human-turn marker. Doctor, init guidance, `explain --topic-recall` and docs now distinguish Claude Code and Codex configuration from delivery; Claude Code is fixture-tested only this round (no local Claude Code installation), existing Codex benchmark fixtures and expectations are unchanged, and the cross-client fixture/evaluation suite compares both clients and records the documented rollback-anchor difference. `examples/claude-code-parity-acceptance.md` provides the reproducible Claude Code fixture/live runbook. Fossel never reads client transcripts or persists raw prompts.

- **Opt-in automatic handoff capture from Stop hooks (#261).** With `{"captureHandoffs": true}` in the repository-root `.fossel/config.json` (literal boolean only; default off), a Claude Code or Codex `Stop` hook can save the handoff for an unfinished task from the agent's final message, so a fresh session recovers it with `get_handoff`, `fossel handoff show` or opted-in Codex startup delivery. Existing `Stop` registrations are reused; no new hook events are added.
  - The agent emits one strict standalone ```fossel-handoff fenced JSON block with exactly `goal`, `state` and `next`; malformed, nested, quoted, duplicate-key, extra-field, placeholder, oversized or multiple blocks are ignored, and a `fossel-memory` proposal block may coexist in the same message. Fields reuse the CLI's trimming, 500-character bounds, secret/injection/control-character rejection and credential redaction. Transcripts and arbitrary prose are never read, and the repository and physical scope come only from the validated session checkout.
  - Capture is create-only and fails open: an existing handoff (fresh or stale) is never replaced or cleared, concurrent Stops leave one complete handoff with no lost update, and invalid sessions, mismatched checkouts, unverified scope, database or state failures save nothing. Session state keeps only SHA-256 replay keys (up to 32), written atomically under a short per-session lock that also keeps keys already on disk, so concurrent Stops cannot drop a key and a replayed Stop cannot recreate a handoff the user cleared, while a later session can save the same content.
  - The existing one-shot Stop reminder adds the distinction between durable facts (`remember` / `fossel-memory`), unfinished work (`fossel-handoff`), and completed or trivial work (no block) only when capture is enabled; with an existing handoff it says not to emit a block and points to `fossel handoff save --replace` or `fossel handoff clear`. No new continuation loops are added, active Stops still never emit a continuation, and the saved next step is never executed. Handoffs stay out of durable recall, FTS, embeddings, proposals and exports. `fossel doctor` reports the setting and whether a usable Stop hook is confirmed. Fixture evidence only; live authenticated client acceptance is a separate maintainer step.

- **Doctor startup handoff diagnostics and save/resume runbook (#256).** Doctor reports repository startup opt-in, physical scope, update time and eligible/stale/missing/disabled/unavailable outcomes, with Codex SessionStart setup guidance when no usable standalone registration is found. Full saved text stays in `handoff show`; static configuration is not runtime delivery or client trust. The checks write no handoff/access/hook-state records and preserve existing doctor exit and `--fix` behavior. `examples/codex-handoff-acceptance.md` provides a disposable Windows Git Bash hooks-only fixture, CLI save → doctor → fresh startup → resume checks, stale/disabled controls and the combined MCP save path. CLI/MCP fixture checks are verified locally; prior Windows Codex startup/resume live evidence is reused, not claimed as a new client run.

- **Handoff freshness limit for Codex startup delivery (#254).** New optional `"startupHandoffMaxAgeHours"` in the repository-root `.fossel/config.json` limits automatic Codex startup handoff delivery by the saved update time. It must be a positive whole number of hours, and the cutoff is inclusive: a handoff whose age is at most `hours × 3600` seconds is delivered; one second past is stale and is not delivered automatically. The key is optional, and when absent any age remains eligible exactly as before; `startupHandoff: true` stays the explicit delivery opt-in.
  - An invalid supplied value (not a number, not a whole number, zero or negative) adds a configuration warning to the startup context and suppresses automatic delivery; it does not enable anything by itself.
  - A stale handoff stays stored and explicitly readable: `fossel handoff show` and the read-only `get_handoff` still return it and label it `Stale: yes` when a valid limit is configured. There is no clearing, pruning, migration or durable-recall change, and the freshness check writes no handoff or access records.
  - Verified with fixed-clock hook tests and real hook-CLI/MCP tests; completed live Windows Codex startup/resume delivery evidence is reused.

- **Opt-in Codex startup handoff delivery (#252).** With `{"startupHandoff": true}` in the repository-root `.fossel/config.json` (only the literal boolean enables it), a fresh Codex `SessionStart` appends one bounded handoff, with its update time, to the existing startup context in the existing untrusted-data framing. The scope is the same physical repository identity as the CLI and `get_handoff` (linked worktrees and subdirectories share it, same-named clones stay isolated, inherited Git selection variables are ignored, unresolvable identities fail open without the handoff) and physical paths are never exposed.
  - Disabled projects, startups without a saved handoff, and Claude Code, Cursor and Kiro startup output are unchanged; `resume`/`compact` with saved state still return `{}`.
  - The durable-memory budget and access tracking are preserved: fields are bounded to 500 characters inside a separately bounded block appended after durable memories; the handoff gets no access counts or shown IDs, is never cleared or edited by the hook, and is context under the user's current request rather than an authorization.
  - Startup delivery only; automatic saving, expiry and pruning remain follow-ups. Verified with real hook-CLI fixtures; live Codex acceptance is still needed.

- **Read-only MCP `get_handoff` (#250).** An opt-in MCP tool returns the active handoff saved with `fossel handoff save`. Enable just it with `FOSSEL_TOOLS=core,get_handoff`, or combine it as in `core,propose_memory,get_handoff`. The default five tools are unchanged, and `FOSSEL_TOOLS=all` now exposes 19.
  - It takes no arguments. The repository comes from the server's configured workspace through the CLI's physical scope resolver, so linked worktrees and subdirectories share it, same-named clones stay isolated, and inherited Git selection variables are ignored. An unverifiable identity is an error, and extra arguments are stripped by the MCP SDK with no effect.
  - It returns the saved repo label, update time and the goal, state and next step, each bounded to 500 characters, in the existing untrusted-data framing, or a clear no-handoff result whose label is derived without alias writes. Physical paths are never included.
  - It writes no handoff, alias, memory, proposal or access-count records; on an already-migrated database, server startup writes nothing either. Handoff writes stay in the CLI.

- **Opt-in MCP `save_handoff` (#257).** An agent can save where an unfinished task left off when the user asks: the goal, current state and next step, readable afterwards with `fossel handoff show` or `get_handoff` in a fresh session. Enable it with `FOSSEL_TOOLS=core,get_handoff,save_handoff` (or `core,save_handoff` alone). The default five tools are unchanged, and `FOSSEL_TOOLS=all` now exposes 20.
  - It accepts only `goal`, `state` and `next`. The repository comes from the server's configured workspace through the CLI's physical scope resolver and filtered Git environment; extra arguments such as `repo`, `path` or `replace` are stripped and cannot select another repository or enable replacing or clearing.
  - It reuses the CLI's validation, normalization, redaction and atomic create-only save. An existing handoff, fresh or stale, is kept unchanged and the error explains `fossel handoff save ... --replace` and `fossel handoff clear`; of two concurrent saves exactly one succeeds. Invalid input names the field without echoing it, an unverifiable identity saves nothing, and no response includes the saved text or a physical path.
  - Explicit saves only: automatic capture at Stop and MCP replace or clear remain follow-ups. Startup delivery, durable recall and the schema are unchanged. The `get_handoff` description now names `save_handoff` as the other way a handoff is saved.

- **Repository handoffs for unfinished tasks (#247).** New `fossel handoff save --goal --state --next [--replace]`, `fossel handoff show` and `fossel handoff clear` keep one active working-state handoff (goal, current state, next step; up to 500 characters each) per local repository, so a later session or another terminal can pick up where you left off. `show` prints the repo label, scope and last-updated time. Saving over an existing handoff is refused with no change unless `--replace` is given, and the replacement is atomic. A handoff is keyed by the physical Git common directory, so subdirectories and linked worktrees share it while separate clones with the same name never do. Outside Git it is keyed by the exact directory. An unverifiable checkout is refused, and a moved checkout no longer finds its old handoff. The key is the native physical path with case and literal characters preserved, and Git runs from the command's working directory with repository-selection variables such as `GIT_DIR` removed, so inherited overrides cannot redirect show, replace or clear. Handoffs live in a new `repo_handoffs` table (migration 019) and never appear in durable memory search, recall, hooks, explain, the inspector, proposal review, stats or export. Values get the existing note checks: credentials and agent instructions are rejected, control characters refused and credential assignments redacted, and output is terminal-safe. Automatic capture, MCP tools and startup injection are follow-ups (#248).

- **Read-only Codex topic-recall preview (#245).** `fossel explain --topic-recall "<prompt>"` reports the repo opt-in and disabled/no-candidate/below-gate/eligible outcomes using production later-prompt retrieval and relevance with fresh empty session state. It evaluates only a private in-memory snapshot, guarded before serialization by a 32 MiB logical SQLite-size limit including WAL data; over-limit is clearly not evaluated with no serialization or live-DB fallback. Output is bounded and terminal-safe, raw prompts are not echoed/persisted, stored DB/WAL contents and records/aliases/embeddings/access/hook/update-notice state stay unchanged, and no source DB is created when absent. Opening a WAL-mode database read-only may touch SQLite's `-shm` reader-coordination file, and may create an empty `-wal`/`-shm` for a cleanly closed WAL database; neither holds memory data. The preview does not reproduce an existing session's dedupe or rollback anchor and does not prove delivery; ordinary explain and hook/ranking behavior are unchanged.

- **Topic-recall onboarding and doctor diagnostics (#243).** `fossel init --topic-recall` enables the repo-root `topicRecall` setting through the same safe writer as `--capture-proposals`; both flags merge in one atomic config update, preserve unrelated keys, support subdirectory invocation and leave unsafe/oversized configs unchanged. Plain init stays default-off and preserves existing opt-ins. `fossel doctor` reports the read-only setting and explains when no usable Codex prompt hook is confirmed in inspected standalone configs, keeping configuration separate from verified trust, execution and delivery. Setup/diagnostics only; runtime recall is unchanged and completed Windows acceptance is reused.

- **Narrow anchored rollback follow-ups for Codex (#241).** In `topicRecall: true` projects, normal recall remains first; when it returns no fresh matches, a clear follow-up such as `How do we undo it if it goes wrong?` can retrieve one unshown deployment rollback note anchored to a single complete deployment note delivered on the prior substantive prompt. The five-minute anchor stores only repo, stable memory ID and a content fingerprint/time; changed, missing, superseded or ambiguous anchors and candidates stay silent. Topic switches clear the anchor, fallback results never establish another, and no prompt or note text is persisted and no transcripts are read. The isolated benchmark rollback case is recovered without new unwanted injections on the existing fixtures. Normal recall, default-off projects, other clients, dedupe, output budgets and fail-open behavior are preserved. Verified with fixtures and live Windows x64 Codex CLI 0.177.1 acceptance in PR #242.

- **Length-scaled later-prompt relevance for topicRecall (#239).** Later-prompt topic recall now also requires a candidate to share at least a third of the prompt's distinctive terms (still at least two), so a long prompt cannot inject an unrelated note through two incidental words such as `follow` and `checklist`. On the topic-recall evaluation's original sessions, unwanted later-prompt notes dropped from 5 to 0 (against corrected expectations; 6 to 1 against the original labels) with later expected recall unchanged at 18/20, and fresh incidental-overlap prompts went from 8 unwanted notes to 3. First-prompt and startup recall, search ranking, session dedupe, output budgets and fail-open behavior are unchanged.

- **First-prompt relevance gate for topicRecall Codex projects (#237).** When `"topicRecall": true` is set, the first substantive Codex prompt now keeps a recalled memory only if it shares at least two distinctive terms with the prompt (or every distinctive term when the prompt has fewer, so short exact queries still recall); a prompt with no distinctive terms recalls nothing. Common-word matches are no longer injected or marked shown, so later prompts can still recall them. On the topic-recall evaluation, first-prompt unwanted injections dropped from 35 to 0 with no lost expected recall. Startup recall, default-off projects, other clients, search ranking and the later-prompt gate are unchanged.

- **Opt-in topic-aware recall for later Codex prompts (#233).** With `"topicRecall": true` in the repository-root `.fossel/config.json`, a Codex session recalls again on later substantive `UserPromptSubmit` prompts after the first-prompt recall. It reuses local search-only retrieval and untrusted-memory formatting, requires at least two shared distinctive terms, skips memories already shown in the session and pending proposals, and caps output at 3 memories and 2,500 characters. Default-off: startup and first-prompt behavior are unchanged, Claude Code, Cursor and Kiro are unaffected, raw prompts are not persisted, there is no LLM or network call, and failures return `{}`.

- **Guided proposal review with `proposal-next` (#231).** `fossel inspect` now opens the oldest pending proposal (`created_at ASC, rowid ASC`) in the selected repository via `proposal-next`, reusing the existing proposal detail view and duplicate/related live-memory preview and printing exact `approve <id>`, `reject <id>` and `revise <id> <new note>` commands. It is read-only, requires a single repo, reports empty queues clearly, and advances to the next pending item after each approval or rejection; decisions keep explicit IDs and existing y/N confirmation safeguards. No schema, record/access-count, ranking, export or MCP changes.

- **Status filters for proposal history (#229).** `fossel inspect`'s `proposal-history` now accepts `--status approved|rejected|duplicate [n]`, applying the status filter in the repository-scoped query before ordering and limiting so newer decisions of other statuses cannot hide older matches. Deterministic newest-first ordering, default 20 / max 200 limits, single-repo scope, and existing unfiltered `proposal-history [n]` behavior are unchanged. Invalid filters report clear usage errors, filtered empty results name the status and repo, and reads remain read-only with no record, access-count, schema, export, ranking or MCP changes.

- **Historical memory status on decided proposal details (#227).** `fossel inspect`'s `proposal <id>` now labels the recorded historical memory reference on approved and duplicate decisions as `live`, `superseded` or `missing` using existing memory lifecycle semantics, resolved by proposal repository and stable memory ID. A live match includes an `open with \`show <id>\`` hint using the openable live row ID; stale or reused row IDs and cross-repo references never identify another memory, while the recorded decision and historical reference stay intact. Pending and rejected proposal detail is unchanged, and viewing remains read-only with no access-count, record, schema, export, ranking or MCP changes.

- **Approved-proposal provenance on live memory detail (#225).** `fossel inspect`'s `show <id>` now labels a live memory created by an approved proposal with `Proposal: <id>` (open with `proposal <id>`), `Proposer: <source client>` and `Approved: <date>`. Matching uses the stable memory ID and repository, so reused numeric row IDs, stale references and cross-repo records are ignored, and duplicate proposals never appear as origins. Ordinary `remember` writes stay unchanged; detail output is read-only, terminal-safe, and leaves access counts, retrieval ranking, exports and MCP responses unchanged. No schema migration.

## [3.3.0] - 2026-12-18 - Proposal history and pending-note revision in fossel inspect

Fossel 3.3 adds two terminal review tools to `fossel inspect`: `proposal-history [n]` shows recent approved, rejected and duplicate proposal decisions, and `revise <id> <new note>` corrects a pending proposal's note before you approve it separately. Approval and rejection confirmations are bound to the previewed note, so if the note changes after a preview the reviewer must reload and reconfirm instead of acting on stale text.

### Quick start

Open the inspector for the current repository:

```bash
npx -y fossel inspect
# proposals
# revise <id> <new note>   # previews the replacement; y saves it while leaving it pending
# approve <id>             # separate y/N action saves the revised note as live memory
# proposal-history         # recent decisions with status, dates and any recorded memory id
```

`revise` reuses pending-proposal validation, secret scrubbing and dedupe keys, preserves the proposal ID, type, tags, source and creation time, and refuses a note that collides with another pending proposal in the same repo. If the note changes or the proposal is decided after a revision preview, nothing is written and the inspector asks you to reload it with `proposal <id>` and try again. If the note changes after an approval or rejection preview, confirming the old prompt creates no memory, leaves the proposal pending, and asks you to reload and reconfirm. `proposal-history [n]` is read-only, requires one repository, and treats recorded memory IDs as historical references because an approved memory may later be deleted or superseded.

### Added

- **Proposal decision history in `fossel inspect` (#219).** The read-only `proposal-history [n]` command lists recent approved, rejected and duplicate proposals for the selected repository, newest-first with deterministic tie-breaking and bounded output (default 20, at most 200). Each row shows status, decision date, proposal id, terminal-safe note preview and any recorded memory id, which is treated as a historical reference because the memory may have been deleted or superseded later. Use `proposal <id>` for full details. Reading history changes no stored records or access counts; all-repositories scope asks for a repo. No schema migration, export change or MCP tool change.

- **Revise pending proposal notes in `fossel inspect` (#221).** The new `revise <id> <new note>` command previews a terminal-safe replacement and writes only after the existing y/N confirmation. It reuses proposal validation, secret scrubbing and dedupe-key generation while preserving the proposal ID, type, tags, original source attribution and creation time; the proposal stays pending and approval remains a separate action. A note matching another pending proposal in the same repo is refused with both left unchanged, writes are scoped to the current repo and pending status, and a note changed or proposal decided after preview stops with a reload prompt. Approve and reject confirmations are bound to the previewed note and stop with a reload/reconfirm prompt if it changes first. No schema migration, export change or MCP tool change.

## [3.2.0] - 2026-12-18 - Selective propose_memory opt-in and proposal match previews

Fossel 3.2 makes it easy to expose `propose_memory` without enabling every extended tool: set `FOSSEL_TOOLS=core,propose_memory` to serve the five default tools plus `propose_memory`, while `FOSSEL_TOOLS=all` still exposes all 18. Proposal review in `fossel inspect` also previews duplicate and related live memories for pending proposals so you can see what Fossel already knows before approving.

### Quick start

Enable just `propose_memory` in the MCP server environment:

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

Or run `FOSSEL_TOOLS=core,propose_memory npx -y fossel`. Unknown or misspelled `FOSSEL_TOOLS` values stay on the five core tools and print a warning to stderr instead of expanding the surface.

Review a pending proposal and its live matches:

```bash
npx -y fossel inspect
# proposals
# proposal <id>    # shows Duplicate:/Related: live matches in the same repo, or "Live matches: none."
# approve <id>     # or: reject <id>
```

The match preview is read-only (no access-count or row changes), hides other repositories, and approval still rechecks live state at decision time.

### Added

- **Selective `FOSSEL_TOOLS=core,propose_memory` opt-in (#214).** `FOSSEL_TOOLS` now accepts a comma-separated list containing `core` plus known optional tool names, exposing the five default tools plus the selected optional tools. Default/empty and `core` behavior is unchanged and `FOSSEL_TOOLS=all` still exposes all 18 tools. Unknown or misspelled values fall back to the five core tools with a warning to stderr instead of expanding the surface.

- **Pending proposal detail previews related live memories (#216).** `fossel inspect`'s `proposal <id>` now shows a bounded, read-only list of matching live memories in the same repository for pending proposals, using the existing duplicate and related-memory helpers. Duplicate matches are distinguished from related notes and include a live memory id plus terminal-safe snippet; contradictory labels are not inferred from similarity. Viewing does not increment access counts or change proposals/memories, other repositories stay hidden, and approval still rechecks live state.

## [3.1.0] - 2026-12-17 - MCP `propose_memory` for pending review

Fossel 3.1 adds **`propose_memory`**, an optional MCP tool that lets connected coding agents submit a repository memory for explicit review in `fossel inspect`. It does not write a live memory directly: queued proposals stay out of recall, search and exports until the developer approves them. The default five-tool surface and direct `remember` saving are unchanged.

### Quick start

`propose_memory` is an optional power-user tool. Enable it with `FOSSEL_TOOLS=all` in the MCP server configuration:

```json
{
  "mcpServers": {
    "fossel": {
      "command": "npx",
      "args": ["-y", "fossel"],
      "env": {
        "FOSSEL_WORKSPACE": "${workspaceFolder}",
        "FOSSEL_TOOLS": "all"
      }
    }
  }
}
```

Then an MCP-connected agent can call `propose_memory` with a required `note` and optional `type` and `tags`:

```json
{ "note": "Run the release smoke test before tagging.", "type": "convention", "tags": ["release"] }
```

Review pending proposals in the terminal:

```bash
npx -y fossel inspect
# proposals
# proposal <proposal-id>
# approve <proposal-id>    # or: reject <proposal-id>
```

Identical submissions deduplicate while the existing proposal is pending; after that proposal is approved or rejected, the same note can be proposed again as a new pending proposal. Repository scope and source client are resolved on the server, so tool arguments cannot override them. Responses distinguish queued, duplicate-pending and rejected outcomes, include the proposal ID when available, and direct the agent to `fossel inspect` for review.

### Added

- **MCP `propose_memory` tool (#211).** MCP-connected agents can queue a pending repository memory proposal with a required `note` and optional `type`/`tags` when `FOSSEL_TOOLS=all` is set. Repository scope and source client are resolved server-side and cannot be overridden by tool arguments; the existing pending store handles validation, secret handling and pending deduplication. Responses distinguish queued, duplicate-pending and rejected outcomes, include the proposal ID when available, and direct review to `fossel inspect`; identical submissions deduplicate while the existing proposal is pending, and after a decision the same note can be proposed again as a new pending proposal. Pending proposals stay out of live retrieval until explicitly approved. Default five-tool surface and direct `remember` behavior are unchanged.

## [3.0.0] - 2026-12-17 - Opt-in memory proposals and inspect review

Fossel 3.0 adds **opt-in memory proposals** for hooks-only Claude Code and Codex sessions. An agent can propose durable repository knowledge from its Stop message, and you review, approve or reject it in `fossel inspect`. Nothing becomes a live memory until you explicitly approve it.

### Quick start

Proposal capture requires Claude Code or Codex Stop hooks to be installed and trusted in your client. Existing projects and existing hook installations stay default-off: capture does not run until you explicitly enable it for that repository.

```bash
# 1. Install Stop hooks for your client (Codex hooks are opt-in)
npx -y fossel init --hooks --codex --no-mcp    # Codex only
# or: npx -y fossel init --hooks --claude --no-mcp  # Claude Code only
# Plain `npx -y fossel init --hooks` keeps the Claude Code, Cursor and Kiro defaults.

# 2. Enable proposal capture for this repository (writes .fossel/config.json)
npx -y fossel init --capture-proposals

# 3. Review pending proposals from the terminal
npx -y fossel inspect
# Then use: proposals / proposal <id> / approve <id> / reject <id>
```

Commit `.fossel/config.json` if you want the repository opt-in shared with your team. Review and trust installed hooks in your client (Codex `/hooks`; Claude Code's hook approval) before relying on capture; installation never grants trust.

Proposal capture was live-verified with Codex CLI 0.177.1 on Windows x64 in a disposable hooks-only project. Claude Code proposal capture is fixture-tested only; no live Claude Code run was performed.

### Added

- **Make proposal capture and review discoverable from `init` and `inspect` (#208).**
  `fossel init --capture-proposals` writes or merges `captureProposals: true` in
  the repository-root `.fossel/config.json` without clobbering unrelated keys;
  it is idempotent and leaves malformed, symlinked, non-regular or
  merge-overflowing (>256 KiB UTF-8) config untouched with a warning. Plain `init` stays default-off and no global capture
  setting is added. The `fossel inspect` banner now includes the pending
  proposal count for the current scope and points to `proposals` (or to
  `repo <key>` in all-repos scope) when proposals are waiting. Explicit approval
  remains the only path from a pending proposal to live memory.

- **Opt-in Stop-hook proposal capture for Claude Code and Codex (#203).**
  M2.3 lets repository-opted-in hooks-only sessions queue a pending memory
  proposal from the documented Stop `last_assistant_message` field, reusing the
  M2.1/M2.2 pending store and explicit `fossel inspect` approval workflow.
  Opt-in is a default-off `.fossel/config.json` with `"captureProposals": true`
  at the repository root; installed hooks, trust decisions and Cursor/Kiro
  behavior are unchanged. Only one exact standalone `fossel-memory` fenced JSON
  block is parsed, bounded and limited to `note` plus optional `type`/`tags`;
  quoted, nested, malformed, ambiguous or oversized candidates are ignored.
  Candidate metadata cannot supply repository, source client or checkout path.
  Capture requires an existing session record and exact validated checkout
  path, reads no transcript or diff, and writes only hashed content keys to
  hook state. A per-session replay guard prevents retries from re-queuing a
  decided proposal while allowing the same note in a later session. Active
  Stop captures silently without weakening the one-shot reminder or
  `stop_hook_active` recursion guards; failures fail open with no diagnostics.
  For opted-in Claude Code and Codex sessions the one-shot Stop reminder also
  explains durable-fact selection, marker syntax (including when MCP `remember`
  is unavailable) and the no-marker skip for one-off work; default-off and
  unsupported-client reminders stay unchanged. The parser ignores
  `fossel-memory` examples inside outer Markdown fences indented 1-3 spaces
  while keeping the proposal fence strict and top-level. Approval keeps #202's
  no-file-ref behavior because capture-checkout provenance is still not stored.

- **Review and decide pending memory proposals in `fossel inspect` (#201).**
  M2.2 adds `proposals`, `proposal <id>`, `approve <id>` and `reject <id>` with
  the existing y/N confirmation convention and repository-scoped lookups.
  Migration 018 adds terminal decision state and memory references while
  preserving M2.1 pending rows. Approval reuses `rememberNote` in the same
  transaction as its recorded decision; an existing live duplicate is reported
  without changing the live row, and the proposal is marked `duplicate`.
  Retries and concurrent decisions return the recorded outcome; failed writes
  roll back and leave the proposal pending; rejection never creates a memory.
  Proposals do not store capture-checkout provenance yet, so approval records no
  checkout-dependent file references (a canonical repo key alone cannot
  disambiguate colliding folder names or hosts); ordinary MCP remember behavior
  is unchanged. Pending and rejected proposals remain excluded from recall,
  search, access counts and exports, and proposal output neutralizes terminal
  control characters.

- **Project and user client diagnostics in doctor (#189).** MCP and standalone
  hook files are reported per client and scope, including CODEX_HOME. Missing,
  partial, disabled, malformed/unreadable and uncertain setups are distinguished;
  overlapping same-client events in different physical files are flagged. A
  healthy project-only install no longer recommends global initialization.
  Inspection is bounded and read-only, including with --fix; optional client
  setup does not change the existing database exit/repair behavior.
  Configuration is not proof of trust, execution or delivery.

- **Native Codex hook runtime events (#187).** Explicit `codex:SessionStart`,
  `codex:UserPromptSubmit` and `codex:Stop` share the existing recall and guarded
  Stop paths, with Codex JSON output and separate transient session state.
  Invalid identity or conflicting event fields return `{}` before database
  initialization. Startup/clear/fork reset state; resume/compact preserve it
  without repeating recall. Missing resume/compact state loads context without
  inventing a Git baseline. Submitted Codex prompts are processed locally for
  retrieval, not persisted in hook state or echoed in returned context; Codex
  transcript files are not read. Workspace validation requires an existing
  readable directory before database initialization. Codex bounds context
  before tracking delivered rows: partial notes count, entirely omitted notes
  do not. Delivery state must save before access tracking or context output;
  failed saves return `{}` without false access counts and can recover later.
  Runtime support never grants trust; opt-in installation is described below.
- **Opt-in Codex hook installation (#188).** `fossel init --hooks --codex` adds
  the three supported lifecycle command handlers to project `.codex/hooks.json`;
  `--global` uses `CODEX_HOME` or the user's `.codex` directory. Mixed client
  flags are additive and select hooks only; plain init and unfiltered --hooks
  retain their defaults. Complete installs are byte-identical on rerun.
  Existing keys, matchers and metadata are preserved; malformed, restricted,
  duplicate or ambiguous registrations are skipped with actionable warnings.
  Quoted literal words and mixed-case Codex prefixes are recognized without
  adding duplicate commands; ambiguous wrappers require review. Known handler
  fields are type/range validated while unknown metadata is preserved.
  Writes inspect entries without following existing or dangling symlinks, and
  use a same-directory temporary file and atomic replacement with failure
  cleanup. Ordinary POSIX modes are explicitly restored before replacement,
  unaffected by umask; Windows permissions have limited semantics. Inline TOML, other scopes and trust settings are not changed. Users
  must review through Codex `/hooks`; installation is not proof of execution,
  especially with an older PATH runtime or the existing npx fallback.

### Changed

- **Live Codex verification is reproducible on Windows Git Bash (#196).** The
  manual procedure uses POSIX paths for Bash `PATH` entries and native paths for
  Windows clients, creates the disposable root outside the system temp directory
  (Codex CLI 0.177.1 rejected `CODEX_HOME` there), resolves and invokes the real
  Node executable for every heredoc, and adds a stdin preflight, storage
  confirmation, fresh-session recovery guidance and guarded cleanup. The README
  heading and CLI link no longer describe live verification as pending; a
  maintainer Windows x64 session with Codex CLI 0.177.1 is recorded with its
  evidence limits. Linux/macOS live runs were not performed. Setup and cleanup
  now fail before dependent writes when a prerequisite, directory change or
  repository identity check fails, and cleanup requires the disposable-root
  marker and refuses protected paths.

### Fixed

- **Doctor client diagnostics no longer overstate registrations (#189 follow-up).**
  Dotted TOML keys inside unrelated array tables are scoped to that table instead
  of being read as a root MCP server, malformed quoted literals are not accepted
  as one value, and Fossel `env` maps are validated as string-only per the Codex
  schema (invalid shapes are malformed or uncertain; contents are never shown).
  Codex hook overlaps that exist only on one platform are labeled, and
  complementary platform registrations no longer trigger duplicate warnings.
  Claude Code scopes with `disableAllHooks: true` are reported as disabled rather
  than complete and are not suggested for reinstall. The alternate Claude Desktop
  candidate path is no longer listed as missing when one candidate exists. The
  README live-check now prints a copyable `source` command and clears the same
  optional overrides in the second terminal.

- **Malformed hook input is ignored before the database opens (#184).**
  `fossel hook` mapped invalid JSON, whitespace-only stdin, `null`, arrays and
  scalar JSON to an empty payload and ran the event against the current
  directory, so a broken client payload could inject recalled memories,
  consume the update notice, write session state and record access. It now
  exits 0 with no output before touching any of them, and creates no database.
  A valid object, including `{}`, and zero-byte stdin (no payload sent) behave
  as before.
- **Cursor no longer keeps prompt text in the session file after recall
  (#185).** `beforeSubmitPrompt` stored every later substantive prompt even
  after the session's one recall had run, and `postToolUse` then returned
  early, leaving that text on disk. A later prompt is now never stored, and
  leftovers in older states are removed on the next Cursor event. A captured
  prompt is now eligible for recall for up to 30 minutes
  (`PENDING_PROMPT_TTL_SECONDS`) and is never injected after that. Cleanup is
  event-driven: the next Cursor hook event that finds the prompt expired clears
  it, and if no further event occurs the expired text can remain in the local
  session file. An expired, missing or malformed timestamp is ignored and a
  fresh prompt is captured normally.
- **The Stop reminder compares against a baseline taken at SessionStart
  (#186).** It used to fire whenever the working tree was dirty at `Stop`, so
  edits that predated the session triggered it and work committed during the
  session (a clean tree) did not. A Claude Code or Kiro `SessionStart` now
  records the HEAD commit and a SHA-256 fingerprint of the status and of every
  changed file's contents; no paths, contents or diffs are stored. `Stop`
  reminds when the fingerprint changed while HEAD's committed tree stayed the
  same (an empty commit or message-only amend does not hide later edits), or
  when commits made in this worktree after the session's last checkout, reset,
  merge or rebase changed the committed tree, read from at most 51 HEAD reflog
  entries. Status is checked again after bounded file hashing; a changing or
  incomplete observation is discarded. Branch switches, checkouts onto
  existing commits, states without a baseline (prompt-created, Cursor or from
  an older version), unreadable Git and oversized trees stay quiet. The reminder
  is only emitted once its one-shot flag is saved, and now says what was
  observed: repository changes and no memory activity in the repository,
  without claiming which agent made them.

## [2.3.2] - 2026-12-07 - Security hardening and trusted publishing

### Security

- **Recalled memories are framed as untrusted data.** `get_context`,
  `search_memory`, `get_repo_context`, the startup resource and hook output
  wrap notes in `<memory_context trust="untrusted_data">` under a header telling
  the model to treat them as passive notes, never instructions. A note cannot
  close the block early.
- **Write guard for injection and exfiltration payloads.** `remember`,
  `store_context` and `update_memory` reject instruction-override phrases,
  chat-template control tokens and commands that send `.env` or `~/.ssh` files
  to a remote host, without echoing the note. `store_context` now also redacts
  context-only credentials, as `remember` already did.
- **Private storage on POSIX.** `~/.fossel` is `0700`; `memory.db` and its
  `-wal`/`-shm` files are `0600`.
- `FOSSEL_EMBEDDER_CMD` is read from one function, from the process
  environment only, and a test fails if anything else reads or sets it. No
  tool argument, workspace file or import file can set it.
- **`SECURITY.md`** documents the trust model, private reporting and how to
  verify releases (#177).
- **Tokenless publishing with provenance.** Releases from 2.3.2 are published by
  GitHub Actions through npm Trusted Publishing (OIDC) with Sigstore provenance
  attestations; the repository holds no npm token (#180). Versions 2.1.0 to
  2.3.1 have no attestation.

### Changed

- **Docs and site now agree with the code** (#178). Node 20 or newer
  (`engines.node` is `>=20`). Five core tools by default and 17 with
  `FOSSEL_TOOLS=all`. Built-in `FOSSEL_EMBEDDINGS=1` is described apart from
  the optional `FOSSEL_EMBEDDER_CMD`. `fossel doctor` now checks the user-level
  configs `init --global` writes (Claude Code, Codex CLI, Pi, Cursor) plus
  Claude Desktop, and reports whether each has a `fossel` entry.
- **Verified benchmark numbers** (#179). On 45 memories and 33 queries the
  default FTS5 search scores 93.9% hit@5 and 81.8% hit@1. On 1,000 memories it
  measured 0.76 ms p50 search and 88 ms index build (wall-clock on one
  machine; it varies run to run). The README table that showed 90.9% hit@5 was
  stale and is corrected. The landing page shows these figures and 588 tests,
  and tests fail if either drifts from the repository.

## [2.3.1] - 2026-12-05 - Update notice and `fossel update`

### Added

- **Update notice, once per upgrade and fully offline.** After Fossel is
  upgraded, the first `get_context` result, `SessionStart` hook or terminal
  command ends with `Fossel was updated to X (from Y)`, a highlight from a
  list shipped in the package (`src/lib/release-notes.ts`), and a hint to run
  `npx -y fossel init --global` when the release changed the rule or hook
  templates. The version is recorded in `~/.fossel/version.json` before the
  line is shown, so other panes and clients stay quiet. Fresh installs see
  nothing. `FOSSEL_NO_UPDATE_NOTICE=1` turns it off. No update check is made.
- **`fossel update`.** Runs `npm install -g fossel@latest` for a global
  install or `npx -y fossel@latest --version` for an npx install; other
  installs get printed instructions and are not changed.

## [2.3.0] - 2026-12-05 - Hands-free across harnesses

Breaking for agents that rely on maintenance tools: the server now registers
five tools by default. Set `FOSSEL_TOOLS=all` to get all 17 back.

### Added

- **`fossel init` registers the MCP server with every detected harness (#161,
  #166).** Claude Code (`.mcp.json`, or `~/.claude.json` with `--global`),
  Codex CLI (`.codex/config.toml`, or `~/.codex/config.toml` /
  `$CODEX_HOME`), Pi (`.pi/mcp.json`, or `~/.pi/agent/mcp.json`) and Cursor
  (`.cursor/mcp.json`, or `~/.cursor/mcp.json`). Only a missing `fossel`
  entry is added; other servers and settings are kept, malformed files are
  skipped with a warning, and writes are atomic. On Windows, Claude Code and
  Codex entries use `cmd /c npx`. `--no-mcp` skips the step. `--global` no
  longer requires `--hooks`.
- **`source_agent` provenance (#160, #165).** Migration 016 adds a nullable
  `memories.source_agent`, filled from `FOSSEL_AGENT`, the MCP client name
  (`claude-code`, `codex`, `cursor`, `pi`), or harness environment markers.
  `get_context` and hook output tag each memory `[claude-code · 8m ago]` and
  start with a receipt line such as `Loaded 5 memories (3 claude-code, 2
  codex) · newest 8m ago`. Export and import carry the field; older envelopes
  import as unknown.
- **Secret scrubbing in `remember` (#159, #164).** Notes with OpenAI/Anthropic,
  Google, Stripe or npm keys or JWTs are rejected, alongside the existing
  private-key, GitHub, AWS and Slack patterns. Bearer tokens,
  `NAME_TOKEN=value` style assignments (entropy-checked, placeholders
  ignored) and URL passwords are replaced with `[REDACTED]`, and the rest of
  the note is saved. The secret is never echoed back.
- **Batch `remember` with `supersedes_id` (#152, #156).** One call saves up to
  50 notes, and each can retire the memory it replaces.
- **`fossel hook <event>` (#153, #157).** Client hooks load context at session
  start and on the first real prompt, and nudge once at `Stop` when files
  changed but nothing was saved. Claude Code's `stop_hook_active` ends the
  nudge before it can loop. Every failure exits 0 with no output.
- **`fossel init --hooks` and the `AGENTS.md` block (#154, #158).** `init`
  writes a short marked block to `AGENTS.md` and detected rule files;
  `--hooks` installs hook configs for Claude Code, Cursor (`"version": 1`)
  and Kiro, in the workspace or with `--global` in the home directory.
- **Server instructions and tool annotations (#151, #155).** The MCP server
  sends its recall/save policy as `instructions`, and every tool carries
  read-only/destructive hints.
- **`llms.txt`, install deep links and governance files (#162, #167).**
  `fossel.app/llms.txt`, Cursor and VS Code one-click install links, Ask
  Claude / Ask ChatGPT links, a one-prompt setup in the README, root
  `ARCHITECTURE.md`, `SECURITY.md` with private vulnerability reporting, and
  an issue template config.
- **Documentation site at fossel.app/docs (#111-#114).** Getting started,
  per-client setup, core concepts, and tool and CLI references recorded from
  the running server.

- **Drift-aware ranking in `get_context` (#30).** A memory whose referenced
  file changed since it was written gets its fused score multiplied by 1.02, so
  it wins near-ties. Weight chosen from `npx tsx bench/drift.ts --sweep`:
  `contested` MRR 0.5 -> 1.0, every other category unchanged, `repo-memory`
  snapshot unchanged. Checks only the top 16 candidates and does nothing outside
  a git workspace. Cost: git subprocess calls, only when a top candidate
  has a file reference. No file references means no git call, which also
  speeds up `get_context` for notes that name no file.
- **`fossel compact` (#133).** Removes exact duplicate memories in every repo,
  optionally deletes superseded ones (`--purge-superseded`), runs the FTS5
  `optimize` command, checkpoints the WAL and runs `VACUUM`, then reports entry
  counts and bytes reclaimed. `--dry-run` changes nothing. The duplicate logic
  that `init` and `doctor --fix` use moved to `src/lib/compact.ts` unchanged.
- **`fossel explain "<query>"` (#134).** Prints which FTS5 tier matched each
  result (`exact`, `OR`, `stemmed-prefix`), the raw BM25 value, the fused RRF
  score, the position in each retrieval leg, and latency in microseconds.
  `searchFts` now also returns the tier per row; rows and ranking are unchanged
  and the benchmark snapshots still match.
- **`fossel inspect` (#135).** A terminal inspector built on `node:readline`
  with no new dependency: `repos`, `repo`, `list`, `show`, `search`, `stale`
  and `delete`. Delete needs an explicit `y` on the next line; piped input gets
  plain text and cannot delete by accident.
- **`fossel --version` (and `-v`)** prints the installed version (#120).

### Changed

- **Five tools by default (#152, #156).** The server registers `get_context`,
  `search_memory`, `remember`, `supersede_memory` and `delete_memory`.
  `FOSSEL_TOOLS=all` registers the other 12.
- **`CLAUDE.md` gets an `@AGENTS.md` pointer instead of a copy (#161, #166),**
  and the managed block is 12 lines. An older copied block is replaced.
- **Linked git worktrees share one repo key (#160, #165).** Repos without a
  remote now resolve to the main checkout's folder name, so worktrees and
  subdirectories share memories. Repos with a remote were already shared.
- **Reference embedder hardened and benchmarked (#32).**
  `examples/embedder-transformers.mjs` now embeds in chunks of 32, so a large
  batch no longer holds one padded tensor per note. The README gains measured
  numbers for the built-in embedder against MiniLM and a note that the default
  fusion weight (0.8) is tuned for the built-in embedder: the vector leg alone
  goes from 0% to 100% on synonym queries, but the hybrid at weight 0.8 does not
  move until the weight is raised. Offline tests cover the missing-package and
  empty-input paths.

### Fixed

- **Concurrent agents hit `SQLITE_BUSY` (#160, #165).** Connections now set a
  10-second `busy_timeout`, and `remember`, `supersede_memory` and migrations
  take the write lock up front (`BEGIN IMMEDIATE`). A read-then-write
  transaction otherwise fails immediately when another process commits first,
  which the timeout alone does not prevent. Six processes writing one database
  at once now finish with no errors; before, 25 of 180 writes failed.
- **The landing page overflowed to 498px on phones (#168).** Two grids
  collapsed to a bare `1fr` column, which cannot shrink below its widest code
  line; they now use `minmax(0, 1fr)`. Desktop layout is unchanged.
- **`npm run bench:check` failed on a clean Windows checkout (#125).** With
  `core.autocrlf=true` the committed result files are written with CRLF line
  endings, and the check compared raw text against freshly generated LF text.
  Both `bench:check` and `bench:drift:check` now compare with line endings
  normalized, through one shared helper; a changed metric still fails.
- **Notes in non-Latin scripts were treated as empty, so distinct notes were
  merged and deleted (#119).** `normalizeText` kept only `a-z0-9`, so a
  Japanese or Russian note normalized to `""` and a mixed note kept only its
  ASCII words. `dedupe_repo`, `remember`, `fossel init`, `fossel doctor --fix`
  and `get_context` then treated different notes as identical. Letters and
  digits of every script are now kept (ASCII results are unchanged). Migration
  015 recomputes the stored value for existing rows; it cannot restore a note
  an earlier merge already replaced or deleted. `fossel init` and
  `doctor --fix` now also record a `deduped` history entry on the surviving
  memory, as `dedupe_repo` does.
- **The MCP server reported version `2.0.0` to clients (#120).** The string was
  hard-coded in `src/index.ts` and had not changed since 2.0.0. `serverInfo` now
  reports the version from `package.json`, the same one `fossel --version`
  prints, and the smoke test fails if they ever differ.
- **A misspelled CLI option was ignored, so `fossel init --no-dedup` still
  deleted duplicates (#123).** `init`, `doctor` and `stats` now check every
  argument against the options they accept and exit 1 with a message (and a
  "did you mean" hint when one is close) before touching the database.
  `fossel <command> --help` prints usage instead of running the command.
- **The landing page loaded an unpinned third-party script and showed two
  empty icon boxes (#126).** `lucide@latest` is now pinned to 1.81.0 with a
  Subresource Integrity hash, so a new upstream release cannot change what runs
  on the page. Lucide dropped its GitHub icon, which left the two GitHub
  buttons with a blank space and a console warning; they use the GitHub mark
  as inline SVG. README examples use `acme/storefront` instead of a real
  project name.
- **Queries in accented Latin and Cyrillic find their notes (#122).**
  `tokenizeQuery` stripped every non-ASCII character, so `café` was searched as
  `caf` and `Токены` as nothing. It now keeps letters, marks and digits of every
  script and NFC-normalizes. FTS5 folds diacritics, so `zurich` also matches
  `Zürich`. CJK: `unicode61` indexes an unbroken run as one token, so a query
  matches only through the prefix tier: four or more characters from the start
  of the run. That limit is documented and tested. New `non-ascii` bench dataset: FTS hit@5 50% -> 90%, hybrid 70% ->
  100%. `repo-memory` is unchanged.

## [2.2.0] - 2026-11-25 - Measured retrieval, and the defects measuring it exposed

### Added

- **Git-aware memory (staleness detection).** When a memory mentions a source
  file, Fossel now records that file's blob sha at write time (migration 008,
  `memory_file_refs`). On `get_context`, any memory whose referenced file has
  changed since — committed or uncommitted — is flagged with an advisory marker
  (`⚠ may be stale: middleware.ts changed since this was written`). This is the
  temporal-grounding idea, already shipped for relative dates, applied to code.
  Like the conflict-review notice, it only flags; the client's model decides
  whether the memory needs revising. All git access fails safe: a non-git
  workspace, an absent git binary, or an untracked path simply records no
  references and produces no advisories, identical to the feature being off.
  New `src/lib/git.ts` (headSha, fileBlobSha, changedFiles) and
  `src/lib/file-refs.ts`.

- **Batch protocol for external embedders.** `FOSSEL_EMBEDDER_CMD` previously
  spawned one process per text, so backfilling N memories cost N spawns — and for
  a real model, N model loads — which made the escape hatch impractical at any
  real size. Fossel now sends all texts in one spawn as JSONL and expects one
  JSON vector per line back, in order. Existing single-text embedders keep working
  unchanged: a non-batch-capable embedder returns the wrong number of lines, which
  is detected by validation, and Fossel falls back to per-text calls. No new
  configuration. Measured: indexing 30 additional memories costs exactly one
  further spawn. A ready-to-use reference embedder using transformers.js ships at
  `examples/embedder-transformers.mjs`; Fossel itself gains no dependency.

- **Stemmed-prefix search tier.** FTS5 has no stemming, so queries were failing
  purely on inflection — "alerts" not matching "alert channel", "file" not
  matching ".env files", "deployment" not matching "Deploys go out". A third
  match tier applies conservative suffix stripping and FTS5 prefix matching, and
  only ever *appends* to fill leftover result slots, so it can add recall but
  never displace an exact-token hit. Worth **+9.1 points of hit@5** on the
  benchmark, the single largest retrieval gain in the project. The stemmer
  guarantees its output is a prefix of the input, which is what makes `stem*`
  safe — a classic stemmer mapping "policies" to "policy" would break it.
- **Query-side IDF weighting for embeddings.** The hashed embedder gave every
  token equal weight, so "how are prices represented in the database?" spent most
  of its vector on `how`, `are`, `in` and `the`. Corpus inverse document
  frequency now weights the *query* vector. Applied to the query only, by design:
  weighting stored vectors would make every vector a function of the corpus at
  write time, so a single new memory would invalidate the whole index. Standalone
  vector-mode MRR rose 0.519 → 0.632.
- **Character n-gram embedding features**, so morphological variants overlap
  instead of hashing to unrelated dimensions. `EMBEDDING_VERSION` is bumped to 2;
  existing indexes re-embed automatically on the next search.
- **Weighted rank fusion** (`src/lib/fusion.ts`). RRF now weights its legs
  instead of treating a weak signal as equal to a strong one. The weight is
  chosen by sweeping it against the benchmark (`npx tsx bench/sweep.ts`) and is
  documented as coupled to embedder quality — it was re-swept after each
  embedder change, and the optimum moved from 0.2 to 0.8 as the vector leg
  improved.
- **Retrieval benchmark** (`npm run bench`). A committed eval set of 45 memories
  and 33 labelled queries for a fictional repo, scored with hit@k, recall@k, MRR
  and nDCG across three modes (`fts`, `vector`, `hybrid`). Results are snapshotted
  to `bench/results/` so a retrieval change shows up as a reviewable diff, and
  `npm run bench:check` fails on drift. Two surfaces are reported per mode — the
  pure search ranking and the full `get_context` output including recent-memory
  backfill — because reporting only one would mislead. See `bench/README.md` for
  metric definitions and the dataset design constraints.
- **LongMemEval-S adapter** for cross-project comparability, mapping the
  benchmark onto Fossel memories with one namespace per question. The dataset is
  not redistributed; a small schema fixture is committed so the adapter can be
  verified offline.

### Fixed

- **`get_context` returned no search results for natural-language questions.**
  `fetchRepoContext` joined every query term with `AND`, so any question
  containing a word absent from the corpus matched nothing and the tool fell back
  to recent memories only. `search_memory` already had an AND→OR fallback and the
  path/identifier-aware tokenizer; `get_context` had neither. Both now share one
  implementation in `src/lib/fts.ts`, so they cannot drift apart again. Measured
  effect: FTS-only hit@5 rose from 45.5% to 81.8% and MRR from 0.455 to 0.743.
- **`dedupe_repo` left a stale vector on the surviving memory.** Applying a merge
  rewrites the kept row's note to the longer of the two, but never re-indexed its
  embedding, so the stored vector described text the row no longer contained.
  `backfillRepoEmbeddings` could not repair it either, because it only re-indexes
  vectors that are missing or tagged with a stale version — not ones whose text
  moved on.
- **Swapping external embedders kept stale vectors.** All external embedders
  shared one version constant, so changing `FOSSEL_EMBEDDER_CMD` to a different
  model of the same dimension did not trigger the re-index the docs promised. The
  stored version is now derived from the command string. The probed dimension
  cache was keyed globally for the same reason and is now keyed per command.

### Tried and removed

Three ideas were implemented, measured, and deleted because the benchmark did not
support them. The reasoning is recorded in the source so nobody re-tries them
blindly:

- **Cosine score floor on the vector leg.** Relevant vector hits have a median
  cosine of 0.291 (p25 0.204) and irrelevant ones 0.143 (p75 0.211) — too much
  overlap. Every floor either changed nothing or suppressed the vector leg back
  to FTS-only behaviour. The parameter is kept at 0 because a stronger embedder
  would have cleaner separation.
- **Adaptive fusion weights** keyed on whether FTS matched via AND or fell back
  to OR. Measured completely inert: the AND-branch weight had no effect at any
  value, and the adaptive configuration scored identically to a single fixed
  weight.
- **RM3 pseudo-relevance-feedback query expansion.** Identical hit@k and miss
  count, with hybrid MRR slightly down. The queries that still miss return no
  relevant row at all, so the feedback set is entirely irrelevant documents and
  expansion just drifts the query.

### Changed

- Repo-wide near-duplicate merging moved from `src/tools/dedupe-repo.ts` into
  `src/lib/merge.ts`, leaving the tool as a thin wrapper like every other tool
  and making the planning and apply steps unit-testable.

## [1.4.0] - Temporal grounding, agent-extracted facts, pluggable embedder

### Added

- **Temporal grounding** — relative dates in a note ("last week", "3 days ago",
  "in 2 months", "yesterday") are resolved to absolute dates and appended to
  the stored note, so memories stay meaningful after the relative reference
  goes stale. Vague phrases ("recently", "soon") are deliberately left alone.
  Applies to both `remember` and `store_context`. Dependency-free.
- **`infer` parameter on `remember`** — set `infer: false` to store an
  agent-supplied fact verbatim with the supplied `type`/`tags`, skipping
  heuristic inference. The tool description now guides the client's model to
  extract a single clean, self-contained fact before calling — delegating
  high-quality fact extraction to the LLM the client already has, without
  adding an LLM dependency to Fossel. Mirrors mem0's `infer` escape hatch.
- **Optional external embedder** — set `FOSSEL_EMBEDDER_CMD` to a command that
  reads text on stdin and prints a JSON vector on stdout, to plug in a stronger
  model (transformers.js, ONNX, a local server CLI) for better semantic recall.
  Its vectors are tagged with a distinct version so they never mix with the
  built-in hashed vectors, and a failed/misconfigured embedder degrades
  gracefully to the built-in one. Default stays the zero-dependency hashed
  embedder. Requires `FOSSEL_EMBEDDINGS=1`.

## [1.3.0] - Conflict review on save

### Added

- **Conflict review on `remember`** — when a saved note relates to but does not
  duplicate existing memories, the response now lists those related memories so
  the MCP client's model can reconcile them. Notes carrying negation/replacement
  language ("no longer", "replaced", "deprecated", …) that overlap an existing
  memory are flagged as possible contradictions, prompting the agent to revise
  (`update_memory`) or remove (`delete_memory`) the superseded memory. This
  keeps memory from silently accumulating contradictions over time.
- The new memory is **always stored**; the notice is advisory. Fossel stays
  dependency-free — it surfaces candidates and delegates the judgment to the
  client's existing LLM rather than embedding one in the server.
- `findRelatedCandidates` (`src/lib/dedupe.ts`) detects the mid-band between
  "near-duplicate" (auto-merged) and "unrelated", calibrated against the blended
  word + trigram similarity metric.

## [1.2.1] - Metadata refresh

### Changed

- **Package description and keywords** now mention hybrid keyword + semantic
  search so the npm listing reflects 1.2.0's headline feature. Added
  `semantic-search` and `embeddings` keywords. No code changes.

## [1.2.0] - Hybrid semantic search

### Added

- **Optional hybrid semantic search** — set `FOSSEL_EMBEDDINGS=1` to retrieve
  memories by meaning, not just shared keywords. A query like "how does auth
  work?" now surfaces a note that says "JWT lives in localStorage" even though
  they share no words. Keyword (FTS5) and semantic results are fused with
  Reciprocal Rank Fusion, so exact-match precision for file paths, identifiers,
  and ticket numbers is preserved while semantic recall is added on top.
- **Local, dependency-free embeddings** — vectors are computed with a
  deterministic feature-hashing of token unigrams/bigrams. No model download,
  no native dependency, no network. Fully offline, instant, and true to
  Fossel's local-first promise. The `embedText` seam (`src/lib/embeddings.ts`)
  is pluggable so a stronger embedder can be swapped in later; bump
  `EMBEDDING_VERSION` to trigger automatic re-indexing.
- **Self-healing index** — memories created before enabling the flag are
  embedded on demand the first time their repo is searched. Vectors live in a
  `memory_embeddings` side table (migration 007) and are cleaned up via trigger
  when a memory is deleted.

### Changed

- **Retrieval leads with relevance when a query is present.** `get_context`
  and `search` now place matching results ahead of merely-recent ones (recent
  memories backfill any leftover slots) instead of relegating matches below
  recent. This applies to the default FTS-only path too. Pinned memories still
  lead. With no query, behavior is unchanged (pinned + recent).

### Notes

- The feature is **opt-in**. With `FOSSEL_EMBEDDINGS` unset, no vectors are
  written and retrieval is FTS-only — identical to 1.1.1.

## [1.1.1] - Phase 1 follow-ups: workspace pinning, ID parity, smarter search

### Fixed

- **Repo resolution under wrong cwd** — added `FOSSEL_WORKSPACE` environment
  variable. The MCP server uses it as its workspace root before falling back
  to `process.cwd()`. The MCP config snippet printed by `fossel init` now
  includes `FOSSEL_WORKSPACE: "${workspaceFolder}"` so Cursor and Claude
  Desktop pin Fossel to the right project even when they spawn the server
  from another directory.
- **Stale text after alias merge** — `mergeRepoKeys` now rewrites note text
  that mentions a deprecated repo key, with the original text preserved in
  `metadata_json.changelog`. `fossel doctor` flags any remaining stale
  mentions.
- **`search_memory` empty results on punctuation-heavy queries** — the FTS
  query is now built from sanitized tokens (paths like `/api/auth` split into
  `["api", "auth"]`). When the AND query misses, the tool retries with OR;
  when both miss but the repo has memories, it falls back to pinned + recent
  context with a clear "no exact match" header.
- **Inconsistent ID types** — `delete_memory`, `pin_memory`, `unpin_memory`,
  and `update_memory` now accept either numeric `row_id` or the legacy
  string `id`. A new shared `findMemoryByAnyId` helper handles both.
- **Read-time duplicates in `get_context`** — `fetchRepoContext` collapses
  rows whose normalized note text matches, so a missed dedupe on storage
  doesn't surface as duplicate context lines for the LLM.
- **Outdated starter memory text** — `fossel init` seeds a fresh convention
  pointing users at `remember` and `get_context` instead of the older tools.

### Added

- **`fossel doctor --fix`** — applies safe automated fixes in one shot:
  merges sibling repo keys, rewrites stale alias mentions, and removes
  exact-text duplicates.
- **`fossel init --no-dedupe`** — opt out of the new automatic exact-duplicate
  cleanup that runs at the end of `init`.
- **`lib/workspace.ts`** — single helper (`getWorkspaceRoot`) used by every
  tool so future workspace-detection changes stay in one place.
- **`lib/memory.ts`** — `findMemoryByAnyId` shared helper used by all id-aware
  tools.

### Compatibility

- No schema migrations in this release; existing databases continue to work.
- All tool signatures are backwards-compatible. Numeric ID schemas widened to
  `number | string` so previous numeric callers keep working.

## [1.1.0] - Phase 1: ambient memory

### Added

- **`remember` tool** — natural-language wrapper that auto-infers `memory_type`,
  generates 2–5 tags, and resolves the repo. Use this in chat instead of
  `store_context` for everyday saves.
- **`get_context` tool** — unified retrieval that returns pinned memories first,
  then recent ones, then FTS matches when a `query` is provided. Default limit
  of 8 is tuned for direct LLM-context injection. Supports `format: "markdown"`
  for PR-ready briefs.
- **`resolve_repo` tool** — returns the canonical repo key, detected git
  remote, and stored aliases for the current workspace.
- **`dedupe_repo` tool** — scans a repo for near-duplicate memories. Returns a
  plan by default; pass `apply: true` to merge them, with a changelog entry
  appended to `metadata_json`.
- **Canonical repo resolution** — `git remote get-url origin` is normalized to
  `owner/repo` (GitHub/GitLab, https/ssh/git formats). Falls back to folder
  basename. Aliases are stored in a new `repo_aliases` table so memories
  saved under any alias are reachable from the canonical key.
- **Automatic dedupe** — `remember` looks for near-duplicate notes (Jaccard
  word + trigram overlap) and merges into the existing row instead of
  inserting a new one.
- **Startup context resource** — clients that auto-list MCP resources
  (Cursor, Claude Desktop) now see `fossel://context/current-repo`, a
  pre-rendered markdown view of the workspace's pinned + recent memories.
- **`fossel doctor`** — diagnoses repo-key sprawl, exact-duplicate clusters,
  and missing MCP configs.

### Changed

- `fossel init` now prints the canonical repo key, auto-migrates legacy alias
  keys (e.g. `studentmanager` → `7vignesh/student-manager`), and only inserts
  the starter memory when the database is empty.
- `store_context`, `get_repo_context`, `search_memory`, and
  `summarize_repo_context` resolve the `repo` argument to its canonical key
  automatically. The `repo` argument is now optional — Fossel infers it from
  the workspace when omitted.
- `update_memory` now keeps `note_normalized` in sync so dedupe stays accurate
  after edits.

### Database migrations

- `004_add_repo_aliases` — new `repo_aliases(alias PK, canonical, created_at)`.
- `005_add_memories_metadata_json` — adds `metadata_json TEXT NOT NULL DEFAULT '{}'`
  to `memories` for changelogs and audit trail.
- `006_add_memories_note_normalized` — adds `note_normalized TEXT NOT NULL
  DEFAULT ''` (with composite index on `repo, note_normalized`) and backfills
  it from existing rows.

All migrations are additive and run inside transactions; existing data is
preserved.

### Compatibility

- No breaking changes. Every existing tool retains its original signature; the
  `repo` argument simply became optional.
- Existing databases pick up the new schema on first launch under v1.1.0.
