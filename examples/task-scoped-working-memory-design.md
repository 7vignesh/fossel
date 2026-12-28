# Task-scoped working memory and ownership design

Status: **proposed for maintainer review; not implemented**. This design slice is tracked by issue #297, parent #283 (Phase 4) and roadmap #279; it reuses the working-memory model from #248. It adds no schema, migration, runtime code or configuration key. Implementation in #298 stays blocked until the maintainer approves this minimal design and confirms demonstrated demand.

## Decision summary

Today Fossel keeps **one active handoff per physical local repository** (`git:<Git common directory>` or `dir:<physical directory>`). That is enough for one unfinished task, but two parallel agent sessions in the same clone share the physical key: for example two linked worktrees, two terminals in one checkout, or two MCP servers pointed at the same workspace. A second session cannot save its own task, and `save`/`save_handoff` correctly refuses to overwrite the first one. The only workaround is to finish or clear the other task's handoff.

The minimal proposed extension is:

1. Keep the existing physical repository scope unchanged.
2. Add an optional **explicit task key** chosen by the user or agent. A handoff is addressed by `(physical scope, task key)`. The current single handoff becomes a reserved legacy/default slot.
3. Keep MCP and hook writes **create-only** per `(scope, task)`. Replacing and clearing stay local CLI actions.
4. Give each task handoff a lifecycle id and a monotonic revision. Task-scoped CLI replace and clear require the expected id and revision, so a stale writer cannot overwrite or delete a newer handoff, including after clear and recreation.
5. Fail closed when selection is ambiguous. Never infer a task from a branch, worktree, directory, client session id, prompt, diff or remote.
6. Keep task handoffs in separate working-state storage, never in durable memory, search, recall, proposals, stats or exports.

If maintainers do not see demonstrated demand for multiple concurrent tasks, the correct outcome is to keep the current single-handoff model and close #298 without implementation.

## Existing primitives evaluated

No new abstraction is needed for identity, validation, storage separation, framing, policy or replay; the existing primitives can carry the extension.

| Primitive | Current guarantee | Reused for task scope? |
| --- | --- | --- |
| `handoffScope()` in `src/lib/handoff.ts` | Resolves `git:<Git common dir>` from the physical common directory, shared by subdirectories and linked worktrees but never separate clones; `dir:<exact directory>` outside Git; physical native path; repository-selection environment variables stripped; fails closed when Git cannot verify a checkout. | Yes, unchanged. It remains the repository-level part of the key. |
| `repo_handoffs` table and `saveHandoff`/`clearHandoff` | Separate from `memories`; one row per scope; validation checks (<=500 characters, secrets, injection, control characters, redaction); immediate transaction; plain `INSERT` makes concurrent creates race-safe; replacement only with explicit `replace`. | Yes. Proposed schema extends the row key and adds lifecycle fields; writes keep immediate transactions and conditional writes. |
| `fossel handoff save|show|clear` in `src/cli.ts` | Explicit local human path; validates fields and identity before opening storage; never echoes secret-like values; `--replace` explicit. | Yes. Adds `--task` and guarded task-scoped replace/clear. |
| `get_handoff` and `save_handoff` in `src/tools/` | Server-derived workspace scope, no caller path/repo override, read-only get, create-only save, write-policy enforcement, no physical paths, untrusted framing, create race handled by the primary key. | Yes. Adds an optional validated `task` argument; remains read-only/create-only. |
| `handoff-capture.ts` and hook state | Strict `fossel-handoff` fence, opt-in capture, hashed replay ledger in per-session state, atomic temp+rename locked state writes, max 32 replay keys, fail-open hooks, create-only save. | Yes. Capture keys bind scope and task; existing replay and lock guarantees remain. |
| Startup delivery in `src/lib/hook.ts` and `src/lib/handoff-diagnostics.ts` | Repository-root opt-in, once-per-session delivery, optional age cutoff, untrusted framing, no paths, doctor reports metadata without saved text. | Yes. Startup selects the explicit task or legacy slot only; ambiguity suppresses delivery. |
| `write-policy.ts` | MCP and hook handoff writes require `direct`; `reviewed`/`read-only` refuse them; local CLI remains available to the human user. | Yes, unchanged. |
| Physical scope and canonical repo label (`repo.ts`) | Scope, not `origin` remote or folder name, owns handoff isolation; repo name is only a label. | Yes. Task keys never use remotes or labels as identity. |
| Hook session id and state path (`hook-state.ts`) | Per-session-file state keyed by hashed `cwd\0sessionId`; used for replay and once-per-session gates. | Session state is reused, but a client session id or session-state path is **not** a task identity: sessions are client-generated, not shared across clients/terminals, and can be reused or reset. |

Existing test coverage already proves the reusable guarantees, including `tests/cli-handoff.test.ts`, `tests/mcp-handoff.test.ts`, `tests/mcp-save-handoff.test.ts`, `tests/handoff-capture.test.ts`, `tests/handoff-freshness.test.ts`, `tests/cross-client-handoff.test.ts`, `tests/doctor-handoff.test.ts` and `tests/hook-state-concurrency.test.ts`.

## Task identity and explicit selection

### Identity tuple and task key

A handoff is addressed by:

```text
physical scope + task key
```

- **Physical scope** stays exactly as today: the native physical Git common directory inside Git, or the exact physical directory outside Git. Linked worktrees and subdirectories of one clone share one scope. Separate clones, even with the same remote, folder name and task key, have different scopes and never share handoffs.
- **Task key** is an explicit, case-sensitive identifier with no path or inference semantics. Proposed validation: non-empty, at most 64 characters, ASCII `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`; control characters, whitespace, secrets and injection-like values are rejected using existing safety checks, and errors never echo an invalid value. The key is never used as a filesystem path, command argument or SQL fragment.
- The **legacy/default slot** is a reserved internal key (`""`) that explicit user input cannot produce. It addresses today's single handoff and preserves existing commands, hooks and startup behavior.
- A literal task named `default` is an ordinary task key and is distinct from the unnamed legacy slot; output makes the difference clear through the presence or absence of the `Task:` line.

### Selection is explicit and fail-closed

Selection sources:

- **CLI:** `--task <key>` on `handoff save`, `show`, `clear` and (for the proposed guarded task replace) `--replace`. Omitting `--task` selects the legacy slot.
- **MCP:** optional `task` argument on `get_handoff` and `save_handoff`. Omitting it selects the legacy slot. The server still derives the repository from its configured workspace; no `repo`, `path` or `scope` argument is accepted.
- **Hooks (startup and capture):** optional repository-root `.fossel/config.json` key `handoffTask` (proposed name). When present it must be a valid task key; an invalid value emits a config warning and suppresses automatic handoff startup delivery and capture. When absent, hooks use the legacy slot. A hook never selects a non-legacy task on its own.
- **No inference:** never select a task from a Git branch, worktree path, checkout name, client or session id, prompt text, transcript, diff, commit, remote URL or list order. If a caller wants task isolation, it must pass or configure a key.

### Automatic task identity across independent sessions (rejected)

Automatic task identity is not proposed, because no existing primitive provides a stable cross-client task key:

- **Client session ids are not task ids.** Hooks receive a client-chosen `session_id`, and hook-state files are keyed by hashed `cwd\0sessionId`, but session ids are per-client, can reset or be reused, are not shared across Claude Code, Codex, Pi, Kiro, Cursor, MCP servers or terminals, and are not available to the CLI. Using them as task identity would make a handoff unpickable by a later session or another client; they remain suitable only for per-session replay and once-per-session gates.
- **Branch, worktree and path inference is unsafe.** A branch can be switched or reused, one worktree can host multiple tasks, a moved checkout changes physical scope, and linked worktrees share the Git common directory. Inferring a task would risk reading or writing another task's state, which directly conflicts with the create-only and no-guess guarantees.
- **Consequence for same-checkout parallel sessions.** Repository config (`handoffTask`) is shared by every session in a checkout, so automatic hooks cannot pick different task keys for two sessions in one checkout. The minimal design resolves this by failing closed: automatic delivery/capture is suppressed on ambiguity, while agents pass an explicit MCP `task` argument, the CLI uses `--task`, and separate worktrees can each set their own repository-root config. Per-session automatic hook selection would require a separate explicit design/decision and is not part of #298.

Fail-closed ambiguity rule:

| Selection | State of this scope | Behavior |
| --- | --- | --- |
| Task key given | Any | Address that exact task. Missing is a normal "no active handoff for this task", not an ambiguity and not a fallback. |
| Task omitted | Legacy row exists | Use the legacy row. Existing behavior is preserved. |
| Task omitted | No legacy row, no task rows | Current behavior: missing handoff; `save`/`save_handoff` may create the legacy slot. |
| Task omitted | No legacy row, one or more task rows exist | **Ambiguous. Fail closed.** Do not read, create, replace, clear or deliver any task. CLI/`save`/`clear`/MCP write return an error explaining that a task key is required; `show`/`get_handoff` return an error instead of guessing; hooks stay silent and suppress automatic delivery/capture; doctor reports the ambiguity. |

This makes the legacy slot never collide with explicit tasks, while only changing behavior for repositories that have actually started using task keys.

## Ownership, revisions and stale-writer protection

### Proposed logical storage model (for #298, not created by this slice)

The next sequential migration would rebuild `repo_handoffs` transactionally and extend each row with:

```text
scope         TEXT NOT NULL                  -- existing physical scope key
task_key      TEXT NOT NULL                  -- "" for legacy; validated explicit key otherwise
handoff_id    TEXT NOT NULL                  -- opaque random lifecycle id (new per create after clear)
revision      INTEGER NOT NULL CHECK (revision >= 1)
repo          TEXT NOT NULL                  -- existing display label only
goal          TEXT NOT NULL
state         TEXT NOT NULL
next_step     TEXT NOT NULL
created_by    TEXT NOT NULL                  -- 'legacy' | 'cli' | 'mcp' | 'hook'
updated_by    TEXT NOT NULL                  -- 'legacy' | 'cli' | 'mcp' | 'hook'
created_at    INTEGER NOT NULL
updated_at    INTEGER NOT NULL
PRIMARY KEY (scope, task_key)
```

Storage invariants for implementation:

1. **One active row per `(scope, task_key)`**, enforced by the primary key/unique index.
2. **No history/tombstone table.** Clear deletes the active row. A later create mints a new `handoff_id` and starts at revision 1, so an old writer holding the prior lifecycle id cannot match the new row.
3. **No lease or ownership table.** Ownership metadata is `created_by`/`updated_by` kind only. Raw session ids, client secrets, prompts and paths are never stored in handoff rows. Metadata is advisory for diagnostics and conflicts, not an authentication boundary.
4. **Existing row preservation.** The migration copies every existing row once as `task_key = ""`, generating `handoff_id`, `revision = 1`, `created_by = 'legacy'`, `updated_by = 'legacy'`, preserving `scope`, `repo`, `goal`, `state`, `next_step`, `created_at` and `updated_at`. It verifies row count and field equality before commit. Existing durable tables are untouched.
5. **Untrusted fields.** Existing field validation, bounds, secret/injection rejection, redaction and untrusted framing remain in force; task key validation runs before storage is opened.
6. **Durable separation.** The rebuilt table remains working-state storage only: no retrieval, FTS, embeddings, recall, hooks' durable context, proposals, `fossel inspect`, `fossel stats`, `fossel explain` or export reads it.
7. **Compatibility.** `src/db/schema.sql` and tests are updated with the migration in #298. No migration or schema change is made in #297.

### Write rules

- **Create:** `save` / `save_handoff` / hook capture inserts only when `(scope, task)` is absent. A plain `INSERT` inside an immediate transaction lets exactly one concurrent creator win; the loser gets `exists` and changes nothing. MCP, hook capture and task-aware `save` never replace or clear.
- **Replace (CLI only, task rows):** `fossel handoff save --task <key> --replace --if-id <handoff_id> --if-revision <n> ...` updates in one immediate transaction only when the stored `handoff_id` and `revision` both match, then increments `revision` by 1 and sets `updated_at` (and `created_at` per existing replacement behavior), `updated_by = 'cli'`. Missing or mismatched guards exit 1 with no change. Legacy no-task `--replace` keeps its existing behavior for backward compatibility.
- **Clear (CLI only, task rows):** `fossel handoff clear --task <key> --if-id <handoff_id> --if-revision <n>` deletes only when both guards match; missing or mismatched guards exit 1 with no change. Legacy no-task `clear` keeps its existing explicit behavior. Clearing an already absent task is a normal no-op.
- **Stale writers:** two replacements that both read revision `n` serialize; one becomes `n+1`, the other matches zero rows and receives a conflict. After clear and recreation, a guard carrying the old `handoff_id` cannot match the new lifecycle even if the new revision is again 1. Existing hook replay keys add a second guard for Stop replay.
- **Agent-to-agent handoff:** agent A creates a task handoff; agent B reads it with the same explicit task key and sees its revision and writer kind. B can continue work and read current state, but cannot replace or clear it through MCP or hooks; a person performs an explicit guarded CLI replace/clear, or B uses a different task key. No automatic ownership claim, lease expiry or takeover exists. Restoring an MCP replace/clear path would be a separate reviewed slice, not part of #298.
- **Ownership limits:** all local processes under the same OS user can read the database and invoke the local CLI. Ownership and revisions prevent accidental stale or cross-session overwrites and make contention visible; they are not a security boundary against a malicious local process. OS file permissions remain the privacy boundary.

## State transitions and lifecycle

| From | Event | To | Effect |
| --- | --- | --- | --- |
| absent | create (`save`, `save_handoff`, capture) | active | New `handoff_id`, revision 1, timestamps set; exactly one concurrent creator wins. |
| absent | create loses race / row exists | active (unchanged) | `exists` result, no overwrite. |
| active | CLI guarded replace matching id+revision | active | Same `handoff_id`, revision +1, fields/timestamps/writer updated atomically. |
| active | replace guard missing or mismatched | active (unchanged) | Conflict error, exit 1, nothing written. |
| active | CLI guarded clear matching id+revision | absent | Row deleted; a later create is a new lifecycle. |
| active | clear guard missing or mismatched | active (unchanged) | Conflict error, exit 1, nothing written. |
| active | age exceeds `startupHandoffMaxAgeHours` | active (stale derived) | No row write. Automatic startup delivery suppressed; `show` and `get_handoff` label it stale; explicit reads still work. |
| active | abandoned / no sessions | active (no automatic change) | No lease, TTL deletion, cleanup or takeover. Explicit guarded clear or replace only. |
| active | Stop replay in same session after user clear | absent (unchanged) | Hashed replay key stays claimed, so the replay cannot recreate it. A later session may create a new lifecycle. |

Stale/abandoned handling is deliberately non-destructive:

- Staleness remains derived from `updated_at` and the existing optional whole-hours cutoff, with the inclusive boundary. It is not a stored state and applies per selected task row.
- There is no automatic task expiry, background pruning, ownership timeout or reassignment. Abandoned handoffs stay readable until an explicit CLI clear; this avoids destroying working state because a clock, session or agent disappeared.
- Cleanup is explicit and bounded to one `(scope, task)` clear. No bulk wipe is proposed in #298.

## API contracts

### CLI

Existing commands and output for the legacy slot stay backward compatible. New flags:

```bash
fossel handoff save  --task auth-cookies --goal "Move sessions to httpOnly cookies" \
  --state "Login uses cookies; logout still clears localStorage" \
  --next "Update logout, then run auth tests"
fossel handoff show  --task auth-cookies
fossel handoff save  --task auth-cookies --goal "..." --state "..." --next "..." \
  --replace --if-id <handoff_id> --if-revision <revision>
fossel handoff clear --task auth-cookies --if-id <handoff_id> --if-revision <revision>
```

- Task output adds `Task: <key>` plus lifecycle metadata (`Handoff: <id>` / `Revision: <n>`) to local `show`/`save` output; legacy output retains its existing shape as far as possible.
- Task selection, task key validation and field validation happen before opening storage; repository identity is still resolved before DB access, and errors never echo rejected field values.
- `save` create on an existing task exits 1 and reports the existing revision plus the exact guarded replace/clear commands; nothing changes.
- `show` with an explicit missing task prints a clear no-active result (non-error); ambiguous no-task `show` exits 1 with an error telling the user to pass `--task`. Local CLI may list validated task keys in that ambiguity error; MCP and hooks do not list them.
- `replace`/`clear` on a task row without both guards fail closed. Guard conflicts exit 1 and change nothing.
- Legacy no-task commands keep their current behavior: create-only save, explicit `--replace`, explicit `clear`.

### MCP `get_handoff` and `save_handoff`

- Add one optional `task` string argument to each tool. Omitting it targets the legacy slot. The tool still accepts no repository/path/scope override and resolves scope from `FOSSEL_WORKSPACE` or server cwd with the same filtered Git environment.
- `get_handoff` remains read-only. Response keeps existing labels, bounded fields and untrusted framing; for a task handoff it includes `Task: <safe key>` and `Revision: <n>` metadata. Missing explicit task is a normal non-error no-active result. Ambiguous omitted-task selection (task rows exist, no legacy row) is an error that requires selection and never reveals another task's contents.
- `save_handoff` remains create-only and write-policy gated. Validate `task` and fields before scope/storage; create only `(scope, task)`. Existing fresh or stale handoff is kept unchanged with an error giving the local CLI guard commands. Ambiguous omitted-task selection is an error and writes nothing. Responses carry no saved text and no physical paths; unexpected errors still expose only a SQLite code.
- No MCP replace or clear is added; extra arguments remain stripped by the SDK.

### Hooks: startup, capture and doctor

- Repository-root `.fossel/config.json` adds optional `handoffTask` for automatic handoff paths. Only a valid string task key is accepted. An invalid type/value produces a config warning and suppresses automatic handoff startup delivery/capture rather than falling back to the legacy slot. `handoffTask` alone enables nothing; `startupHandoff: true` and `captureHandoffs: true` remain required opt-ins.
- **Startup:** with `startupHandoff` enabled, deliver the selected task row (or legacy when no `handoffTask` is set) under the same once-per-session rule, freshness cutoff, bounded 2,500-character untrusted frame and no-path rules. If selection is ambiguous, deliver nothing and keep startup output unchanged; doctor reports the reason. Never fall back to another task and never deliver multiple tasks.
- **Capture:** with `captureHandoffs` enabled (and write policy `direct`), validate the same strict fence and create-only save for the selected task (or legacy). The hashed replay key includes a version marker, physical scope, task key (or legacy marker) and the three fields, so the same text can be captured separately for different tasks while a same-session replay of a cleared task is still blocked. Claim-before-save, keep-on-existing, release-on-storage-failure, max 32 keys, locked atomic state writes and fail-open behavior remain. When selection is ambiguous, skip capture and guidance instead of writing to a guessed slot.
- **Doctor:** reports `handoffTask` config validity, selected task or legacy/default behavior, ambiguity/selection-required state, and per-task metadata counts/labels without printing saved text or physical paths. Existing config, write-policy and hook-trust reporting stays separate from execution proof.
- **Selection limitation:** repository config is shared by every session in one checkout; parallel sessions in the same checkout cannot select different hook tasks through config alone. Use MCP `task` arguments, CLI, separate worktrees (each with its own config), or leave automatic hooks disabled for that checkout. Per-session hook selection is intentionally not added in the minimal slice.

### Write policy and durable memory

- `writePolicy` is unchanged: MCP `save_handoff` and hook capture require `direct`; `reviewed` and `read-only` refuse them with existing truthful messages; local CLI task operations remain human-authorized and available.
- Durable memory separation is unchanged: task handoffs never appear in `get_context`, `search_memory`, durable hook recall, embeddings, FTS, proposals, `fossel inspect`, `fossel stats`, `fossel explain` or exports. Durable facts still go to memory/proposals; task handoffs are only working state.

## Smallest viable #298 implementation

If approved with demonstrated demand, #298 should touch only these surfaces:

1. **One additive migration**: rebuild `repo_handoffs` with composite `(scope, task_key)` key, `handoff_id`, `revision`, and `created_by`/`updated_by`; copy every existing row as the legacy slot with preserved fields/timestamps and generated lifecycle metadata; update `src/db/schema.sql`.
2. **Core handoff storage/validation** (`src/lib/handoff.ts`): explicit task key validation; task-aware lookup, create, guarded replace/clear and ambiguity check using the existing immediate transactions and plain INSERT; legacy slot helpers; bounded metadata formatting.
3. **CLI** (`src/cli.ts`): `--task` on save/show/clear, plus required `--if-id` and `--if-revision` for task-scoped replace/clear; legacy no-task flags and output behavior stay compatible.
4. **MCP**: optional validated `task` argument on `get_handoff` and `save_handoff`; get stays read-only, save stays create-only and write-policy gated; no MCP replace/clear.
5. **Hooks/lifecycle**: optional validated repository-root `handoffTask`; fail-closed startup selection and capture; capture replay hash binds scope and task; doctor reports selection/ambiguity metadata; existing lock, replay, freshness, framing, write-policy and durable-memory separation are reused unchanged.
6. **Tests/docs** only for the acceptance matrix above; no leases, expiry, history, automatic task inference, new MCP write semantics, cloud/network or runtime dependency.

## Examples and acceptance scenarios

These are the examples and scenarios required by #297. They describe expected behavior for #298 once approved; none are implemented in this slice.

### Why existing primitives are insufficient: three multi-agent workflows

1. **Same checkout, two independent tasks.** Terminal A finishes a work block and runs `fossel handoff save --goal "Move sessions to httpOnly cookies" ...`. Terminal B is working on billing and runs `fossel handoff save --goal "Retry failed invoices" ...` (or calls MCP `save_handoff`): both exit with the existing-handoff error because both resolve to the same `git:<common dir>` scope. B cannot preserve its task without clearing or replacing A's state, and with `startupHandoff` enabled a later session in the same checkout receives A's handoff even if it is working on B's task. Existing primitives can only hold one task here; there is no second slot.
2. **Linked worktrees, two independent branches.** A developer creates worktree `feat-auth` and worktree `feat-billing` with `git worktree add`. Agent A saves its handoff in `feat-auth`; Agent B's `show`, `get_handoff` and hook startup in `feat-billing` resolve the same Git common directory and see A's handoff, while B's `save`/capture is refused because a handoff already exists. Separate clones would isolate them, but that breaks the normal shared-object worktree workflow; the current physical scope cannot distinguish the worktrees or their tasks.
3. **Same task continued across sessions or a user clear.** Agent A saves task state; Agent B picks it up and an explicit `fossel handoff save --replace` (or `clear`) runs while another terminal still holds the old state. Existing replace has no expected revision or lifecycle id, so a stale agent's `--replace` silently overwrites B's newer state and `clear` removes it without conflict; ownership is not visible. Stop replay keys are per client session and hashed correctly, but they do not protect cross-session CLI replaces/clears, and hook capture can never update an existing handoff. Existing primitives protect only same-session Stop replay, not stale writers or ownership across sessions.

### Scenario 1: same repository, independent tasks

```bash
# Terminal A and Terminal B both in one Git checkout (same physical scope)
fossel handoff save --task auth-cookies --goal "Move sessions to httpOnly cookies" \
  --state "Login uses cookies; logout still clears localStorage" --next "Update logout"
fossel handoff save --task billing-retry --goal "Retry failed invoices" \
  --state "Worker sketch only" --next "Add idempotency key"

fossel handoff show --task auth-cookies   # shows only auth-cookies
fossel handoff show --task billing-retry  # shows only billing-retry
fossel handoff show                       # error: task selection required; lists keys locally
```

MCP `get_handoff({ task: "billing-retry" })` returns second task; `get_handoff({ task: "missing" })` is a non-error no-active result; `get_handoff()` fails closed with selection required. `save_handoff({ task: "ci-fix", goal, state, next })` creates that task without touching either other task. `save_handoff({ task: "ci-fix", ... })` again keeps the existing task and returns the existing-handoff error.

### Scenario 2: same task contention

```bash
# Two MCP servers or hook Stops call save for task "auth-cookies" simultaneously
# Result: one creates revision 1; the other gets "exists", no overwritten fields.

# Two guarded CLI replacements read id H1 revision 1:
fossel handoff save --task auth-cookies --replace --if-id H1 --if-revision 1 ...
# First succeeds -> revision 2, same id H1.
# Second fails with a guard conflict; fields and revision remain 2.
```

A guard missing either id or revision is refused before changing the row. Clearing with old revision fails; clearing with current guards removes only that task. A concurrent create after clear produces a new `handoff_id` and revision 1; a stale guard for the old id still fails.

### Scenario 3: linked worktrees and separate clones

- Two linked worktrees of one clone share the physical common-directory scope. Saving task `auth-cookies` in worktree A makes it visible to `show --task auth-cookies` in worktree B; the same task key is deliberately one shared handoff and contention is handled by create-only/guards. Saving task `docs` in worktree A creates a separate row that is independent of `auth-cookies` and is likewise visible to worktree B under `docs`; distinct task keys never collide.
- Two separate clones with the same remote, folder name and task key keep separate rows and never see each other's handoff. A repository and a same-named non-Git directory also stay separate.
- Hook startup config `handoffTask` is read from each checkout/worktree's own repository-root `.fossel/config.json`, so linked worktrees can opt into different task keys even though the handoff store scope is shared.
- A moved or renamed checkout has a new physical scope: old handoffs are not found, no path/remote/task fallback is guessed, and users save a new handoff or move the checkout back. There is no automatic rekey or merge.

### Scenario 4: stale, clear and replay

- With `startupHandoff: true` and `startupHandoffMaxAgeHours: 24`, a task handoff older than 24 hours is still returned by `show --task` and `get_handoff({ task })` with a stale label, but is not delivered at hook startup. It is not deleted or modified.
- `clear --task <key> --if-id H1 --if-revision N` deletes only that task. `show --task` then reports no active handoff; other tasks are unchanged.
- A Stop hook replay in the same session after that clear is skipped because the task-bound replay key is already claimed; a later session can capture the same text again as a new lifecycle. Storage failure releases the claim; lock failure skips capture; hooks fail open.
- An abandoned task with no sessions is never expired, reassigned or silently cleared; it remains readable until an explicit CLI clear or guarded replace.

### Scenario 5: agent-to-agent and write policy

- Agent A saves task `auth-cookies` via `save_handoff`. Agent B reads it with `get_handoff({ task: "auth-cookies" })` and sees `Task`/`Revision`; B cannot replace or clear it via MCP. A person runs guarded CLI replace/clear when the handoff should change. A malicious or stale agent cannot overwrite another task's row through create-only paths.
- Under `writePolicy: "reviewed"` or `"read-only"`, MCP `save_handoff` and hook capture refuse task writes with the existing policy messages; local CLI `handoff save --task` and guarded replace/clear still work for the user.
- Task fields with secrets, injection, control characters or overlong text are rejected/redacted exactly as today; agent-facing output uses untrusted framing and never includes physical paths. Task handoffs do not appear in any durable memory/recall/search/export/inspect/stats path.

## Acceptance tests to add with #298

| Area | Required deterministic coverage |
| --- | --- |
| Migration | Existing single handoff preserved field-for-field as legacy/default (`task_key = ""`, id/revision/writer assigned, timestamps unchanged); migration is one-time/transactional; durable tables unchanged; legacy CLI/MCP/startup behavior unchanged. |
| CLI task isolation | Same scope saves two tasks and shows/clears each independently; omitted task uses legacy; omitted task with task rows and no legacy fails closed for show/save/clear; explicit missing show is non-error; invalid task keys rejected before storage and not echoed. |
| CLI guards | Task replace/clear require matching id+revision; missing/mismatched guards change nothing and exit 1; concurrent guarded replaces serialize with one winner; clear then recreate yields a new id that rejects old guards; legacy `--replace`/`clear` unchanged. |
| MCP | Optional `task` on get/save; create-only per task; existing fresh/stale kept; ambiguous omitted selection errors without leaking task contents/keys; concurrent saves from separate processes produce one winner; no path/text leak; write policy direct/reviewed/read-only; default tool surface unchanged. |
| Scope/worktrees/clones | Linked worktrees share same task and isolate different tasks; separate clones isolate identical task keys; non-Git exact directories isolated; inherited Git variables cannot redirect; unverifiable identity fails closed; moved checkout does not find old task handoff. |
| Hooks/capture/startup | `handoffTask` config validation and suppression on invalid; startup selects explicit task or legacy only, never falls back; ambiguous suppresses; freshness per selected task; strict fence capture targets selected task; replay key bound to scope+task blocks same-session post-clear replay but allows another task/later session; existing state lock/replay-failure tests extended. |
| Durable separation/privacy | Task handoffs absent from recall/FTS/embeddings/proposals/inspect/stats/explain/export; no physical paths in agent output; untrusted frame cannot be escaped; secrets/injection rejected; doctor reports metadata/ambiguity without saved text. |
| Docs/CI | README/ARCHITECTURE/doctor guidance updated truthfully; no benchmark/retrieval change expected (no memory search change); docs snapshot check, typecheck, tests, build, site build, smoke and required CI green. |

## Verification for this design slice (#297)

- Only documentation is added. No code, migration, schema, config key, test count or benchmark baseline changes.
- Run the repository gates required for documentation changes: `npm run ci` (typecheck, bench typecheck, tests, build, site build, smoke) and `npm run docs:snapshot:check`; benchmark snapshots should remain unchanged because retrieval code is untouched.
- PR links #297, parent #283 and roadmap #279, and stays open for maintainer review. #298 remains blocked; #287 and #293 remain blocked and untouched.

## Limitations, risks and open decisions

1. **Explicit task keys only.** Users and agents must choose and pass the key. Selecting by branch or worktree path was rejected because branches are reused, worktrees can host multiple tasks, and silent inference could attach state to the wrong task.
2. **Hook selection is per checkout, not per session.** `.fossel/config.json` cannot distinguish two sessions in the same checkout; they share one configured task or the legacy slot. MCP per-call `task` arguments and separate worktrees cover those workflows in the minimal slice.
3. **No OS/agent authentication.** Ownership metadata and revision guards prevent accidents and stale overwrites, not a malicious same-user process. Local CLI remains a human override per existing write-policy semantics.
4. **No automatic expiry, pruning, ownership transfer or history.** Abandoned task rows persist and are cleared explicitly; only the current row plus lifecycle metadata is kept. Task-specific freshness limits and task rename are not introduced; a rename is clear plus create under a new key.
5. **Physical scope limitations remain.** Moving/renaming a checkout loses its handoff mapping; separate clones never share; linked worktrees share a store and same task key by design. Task keys do not bypass physical identity.
6. **Ambiguity behavior is new only once task rows exist.** Repositories with one legacy handoff keep exact current behavior; repositories that add task rows must select explicitly or clear task rows before returning to legacy-only commands.
7. **Demand gate for #298.** Maintainer approval should confirm: (a) explicit key plus legacy-slot design; (b) guarded task replace/clear as CLI-only, preserving create-only MCP/hooks; (c) config key name/semantics for hook task selection; (d) demonstrated multi-agent workflow demand sufficient to justify the additive migration. Without that confirmation #298 stays closed/blocked and the current single-handoff model remains unchanged.

This slice performs no version bump, release, tag, publication, cloud sync or optional runtime dependency addition.
