# Cursor native lifecycle acceptance

This runbook documents the Cursor hook contract used by Fossel, the opt-in install and trust UX, known limits and fallbacks, and the boundary between deterministic fixture evidence and a disposable live Cursor check.

**Status in this round:** no live Cursor client run was performed. All Cursor lifecycle results below are deterministic offline fixtures and real CLI fixtures only. Cursor project trust, hook execution, model-visible delivery and capture in a real Cursor session remain **unverified**.

## Official Cursor contract inspected

Cursor reads lifecycle hooks from project `.cursor/hooks.json` or user `~/.cursor/hooks.json`. Fossel writes `"version": 1` with the six documented events and preserves unrelated JSON entries:

- `sessionStart` — startup context; payload includes the common fields below plus `session_id`, `is_background_agent` and `composer_mode`.
- `beforeSubmitPrompt` — prompt submission; adds `prompt` and `attachments`. Cursor does not inject context from this event.
- `postToolUse` — tool completion; adds `tool_name`, `tool_input`, `tool_output`, `tool_use_id`, `cwd` and `duration`.
- `postToolUseFailure` — tool failure; adds tool failure fields plus `cwd` and `duration`.
- `afterAgentResponse` — assistant response; adds `text` with the assistant's final message for that response. It always returns no output.
- `stop` — turn settlement; adds `status` (`"completed"`, aborted, error, and so on) and `loop_count` (zero on the first Stop, incremented for Stop-hook follow-ups).

Common payload fields include `conversation_id`, `generation_id`, `model`, `model_id`, `model_params`, `hook_event_name`, `cursor_version`, `workspace_roots`, `user_email` and `transcript_path`. Fossel reads only the current event fields it needs for the selected hook; it ignores `transcript_path` and never opens transcript files.

Cursor's context output is JSON `{"additional_context":"..."}` for `sessionStart`, `postToolUse` and `postToolUseFailure`; its Stop follow-up output is JSON `{"followup_message":"..."}`. Other events stay silent.

## Events used by the generated `.cursor/hooks.json`

| Cursor event | Fossel hook event | What Fossel does |
| --- | --- | --- |
| `sessionStart` | `cursor:sessionStart` | Delivers bounded repository startup recall and, with `startupHandoff` opted in, the active eligible handoff as JSON `additional_context`. A repeated `sessionStart` with saved opt-in state is silent and preserves state; default-off repositories keep the original reset behavior. Cursor does not document a `resume`/`compact` source, so a repeat cannot be distinguished from a fresh startup by source field. |
| `beforeSubmitPrompt` | `cursor:beforeSubmitPrompt` | Cannot inject context; queues the first substantive prompt for the next tool event. With `topicRecall` opted in, later substantive prompts are queued the same way. A repeated prompt keeps only the latest queued prompt, bounded to 30 minutes inclusive (`PENDING_PROMPT_TTL_SECONDS`). Substantive prompts also advance the capture-reminder task boundary when capture is enabled. |
| `postToolUse` / `postToolUseFailure` | `cursor:postToolUse`, `cursor:postToolUseFailure` | Atomically claim the queued prompt at most once and deliver first-prompt or topic recall as JSON `additional_context`. A no-tool turn delivers nothing for that turn. A zero-match first recall consumes and clears the queued prompt without marking memories shown; expired or malformed pending state clears without consuming the first recall. |
| `afterAgentResponse` | `cursor:afterAgentResponse` | Always returns no output. With `captureProposals`/`captureHandoffs` opted in and allowed by the write policy, parses one strict standalone `fossel-memory` or `fossel-handoff` fenced block from the documented `text` field. Proposals queue for review in `fossel inspect` with `source_client: cursor`; handoffs are create-only. No session state or candidate means no storage is opened; repeated captures replay hashed keys only. When `workspace_roots` is present it must be a non-empty array of non-empty strings containing the resolved working directory. |
| `stop` | `cursor:stop` | Silent and takes no Git baseline by default. Only with capture opted in (and allowed by write policy) does it evaluate a bounded reminder: one `followup_message` per substantive task, max three per session, suppressed after assistant capture or repository memory activity, and only when `status === "completed"` with no active `stop_hook_active` and `loop_count === 0`. |

## Shared behavior

All decisions happen in the existing `fossel hook` process and shared libraries, so Cursor keeps the same safety contracts as Claude Code, Codex and Pi:

- Startup recall, first-prompt recall and opt-in `topicRecall` (first-prompt gate, seen-memory dedupe, repository isolation, bounded context and untrusted-memory framing).
- Opt-in `startupHandoff` delivery; `captureProposals` queues pending proposals only; `captureHandoffs` is create-only and never replaces or clears an existing handoff.
- Direct, reviewed and read-only write policies, including read-only refusal of proposal/handoff capture and no automatic embedding/alias/access backfill outside direct mode.
- Content-free task tracking, one reminder per substantive task, hard three-reminder session cap, atomic claims and replay keys, task identity binding, and bounded state.
- No raw prompts or memory text stored in hook state after claim/clear; capture replay ledgers store SHA-256 keys only. No polling, no transcript scraping, no model or network calls.

## Cursor-specific limits and fallbacks

- `beforeSubmitPrompt` cannot inject context, so recall is deferred to the next `postToolUse`/`postToolUseFailure`. On a turn with no tool call, that turn receives no hook-injected recall; MCP tools (`get_context`, `search_memory`), `fossel://context/current-repo` and `.cursor/rules/fossel.md` remain the fallbacks.
- Cursor documents no `resume`/`compact` startup source. Fossel treats a repeated `sessionStart` with saved opt-in state as a repeat and stays silent, but cannot distinguish a resumed conversation from a fresh startup in every case; default-off repositories keep the original reset behavior.
- The queued prompt is held in local bounded session state until claimed or found expired by a later event. If no later event occurs (for example Cursor is closed), expired pending prompt text can remain in the local session file. It is cleared on claim, expiry handling or malformed state; it is never written to capture replay keys or memory rows.
- Cursor's `stop` payload carries no assistant final message and no read-only/tool-use signal. Capture therefore reads `afterAgentResponse.text`, not Stop prose or transcripts; Stop reminders stay opt-in, require a completed non-continuation Stop, and default-off Stops remain silent with no Git baseline.
- `workspace_roots` is validated when present; absent roots fall back to the resolved hook working directory as for other clients. Mismatched, empty or malformed roots reject capture for repository isolation.
- Static hook registration and `fossel doctor` output do not prove Cursor trust, execution or delivery. No `--uninstall` command exists for Cursor hooks; remove only the Fossel commands from `.cursor/hooks.json` (or `~/.cursor/hooks.json`) manually, or rerun a clean install in a fresh file.

## Install, trust and uninstall UX

```bash
fossel init --hooks --cursor                  # project .cursor/hooks.json
fossel init --hooks --cursor --global         # ~/.cursor/hooks.json
fossel init --hooks --cursor --no-mcp         # hooks only, no MCP registration
fossel init --agentic --hooks --cursor        # repository opt-ins plus hooks for review/trust
```

- Explicit opt-in only: `--cursor` requires `--hooks`; plain `init` installs no hooks.
- Rerunning is idempotent; existing JSON and unrelated Cursor hooks are preserved. Malformed or incompatible JSON is skipped with a warning instead of being partially rewritten.
- Installation never grants trust, runs configured commands, or proves execution. Review and trust only the synthetic project handlers in Cursor's hooks UI before any live check; use a disposable profile/project, never real credentials or trust records.
- `fossel doctor` reports project/user standalone `.cursor/hooks.json` completeness, a Cursor capability line describing the six events and limits above, prompt/topic recall and capture/startup-handoff configuration separately from trust/execution, duplicate-scope warnings, and MCP fallbacks. It remains static configuration evidence only.

## Verification evidence

### Offline fixtures (all CI platforms)

- `tests/cursor-lifecycle.test.ts` — event resolution and six-event install; default-off startup recall and no Git baseline; opt-in startup handoff with repeated silent `sessionStart`; topic recall with first-prompt gating, later-prompt delivery through both tool events, dedupe and common-word rejection; 30-minute inclusive TTL, delayed and expired events, repeats and fresh recovery; repeated `beforeSubmitPrompt` keeping only the latest prompt; no-tool turns delivering nothing; repeated `sessionStart` with saved opt-in state versus default-off reset; repository isolation and rejected `workspace_roots`; `afterAgentResponse` proposal capture from `text` with `source_client: cursor`, hashed replay keys, no transcript reads and no raw state; create-only handoff capture and replay after clear; direct/reviewed/read-only write policies; completed/non-looping Stop requirements, task sequence, hard three-reminder cap, unchanged-repo reminder and no-baseline suppression; capture/memory-activity suppression; fail-open behavior on missing/corrupt state, malformed payloads and unopenable storage; real CLI fixtures proving capture-off/no-candidate/malformed inputs skip storage and exit silently, real captures open storage and write pending/handoff rows, and concurrent tool events consume a queued prompt once; doctor/init/capability wording; pre-DB gate helpers.
- Shared hook, capture, write-policy, doctor and docs/claims suites cover the shared behavior and defaults. No live Cursor run was performed; this is **fixture evidence only**.

### Disposable live Cursor procedure (not executed in this round)

Use an isolated OS user/VM or disposable Cursor profile with a fresh checkout, isolated `HOME`, `FOSSEL_WORKSPACE`, `FOSSEL_DB_PATH` and `FOSSEL_HOOK_STATE_DIR`, and no real credentials, trust records or memories. Stop at any unexpected mutation. Label configuration, static hook registration, hook invocation/output, client-visible delivery and captured rows as separate evidence classes.

1. From the source checkout run `npm ci` and `npm run build`; put a local `fossel` launcher for `dist/cli.js` on `PATH` and confirm `fossel --version` resolves to this build, not an older published binary or `npx`.
2. In a fresh synthetic Git project run `fossel init --hooks --cursor --no-mcp`, opt into the needed behaviors in `.fossel/config.json` (for example `topicRecall`, `startupHandoff`, `captureProposals`, `captureHandoffs`), and seed harmless durable rows through the local CLI or MCP fixture. Inspect `.cursor/hooks.json` and compare `fossel doctor` output with the test expectations; doctor must not mutate handoff or memory rows.
3. Open only the disposable project in Cursor and review/trust its six project hooks. A fresh session after any trust change is required. If Cursor refuses the hooks or no hook invocation is observable, stop and report **unverified**; fixture results remain valid.
4. Exercise and record: fresh `sessionStart` visibility of a synthetic durable marker and opted-in handoff; repeated `sessionStart` producing no second injection; a first substantive prompt receiving first-prompt recall on the first tool event; a later substantive prompt with topic recall when enabled; a repeated later prompt/seen memory not re-delivered; a no-tool prompt producing no hook-injected recall; an assistant response containing one strict `fossel-memory` fence creating a pending proposal with `source_client: cursor` and one strict `fossel-handoff` fence creating a handoff without replacing an existing one; a completed non-looping Stop producing at most one bounded reminder and then staying silent for the same task; malformed or aborted events staying silent.
5. Verify through Cursor's hook/output UI and local read-only queries (`fossel inspect`, `fossel handoff show`, SQLite read-only rows, state files) that proposal/handoff rows match, write policies are honored, replay does not duplicate, raw prompts/memory text are absent from hook state after claim/clear, and capture replay keys are hashes. Do not use transcript files as delivery evidence and do not claim delivery if only hook stdout was observed.
6. Record the Cursor version/build, OS, exact Fossel commit/head SHA, fixture paths and log filenames, and any unobserved step. Cleanup only the verified disposable project/profile after closing Cursor; leave evidence intact until review.
