# Kiro CLI lifecycle acceptance

This runbook records the official Kiro hook/MCP contracts inspected for issue #289, the exact payloads observed from installed Kiro CLI 3.14.0, the supported/unsupported capabilities, and the reproducible fixture and isolated live-client evidence.

## Official contracts inspected

- [Hooks](https://kiro.dev/docs/hooks.md): standalone v1 JSON files in `.kiro/hooks/*.json` (workspace) and `~/.kiro/hooks/` (CLI V3 global); fields `version`, `hooks[].name`, `trigger`, optional `matcher`, `action` (`command` or `agent`), `timeout`, `enabled`.
- [Hook types](https://kiro.dev/docs/hooks/types.md): `Prompt Submit` (CLI stdin includes `session_id`, `hook_event_name`, `cwd`, `prompt`; exit 0 stdout added to context), `Agent Stop` (CLI stdin includes `session_id`, `hook_event_name`, `cwd`; exit 0 `decision: "block"` continues with reason), `Session Start` (CLI V3; stdout added to context; main-session default matcher; resume does not fire it in 3.14.0), and `Subagent Stop` (subagent-only, includes `last_assistant_message`).
- [Hook actions](https://kiro.dev/docs/hooks/actions.md) and [management](https://kiro.dev/docs/hooks/management.md): command stdin JSON, stdout/exit behavior, per-hook timeout/enable.
- [CLI V3 hooks migration](https://kiro.dev/docs/cli/v3/hooks-migration.md): PascalCase triggers and standalone file placement.
- [MCP configuration](https://kiro.dev/docs/mcp/configuration.md): `.kiro/settings/mcp.json` (workspace) and `~/.kiro/settings/mcp.json` (user), same `mcpServers` JSON shape.

## Verified installed Kiro CLI 3.14.0 payloads

Captured from isolated temporary workspaces/KIRO_HOME with a logging hook, without reading any session/transcript store:

```json
// SessionStart
{"session_id":"sess_...","hook_event_name":"SessionStart","cwd":"C:\\...\\repo"}
// UserPromptSubmit
{"session_id":"sess_...","hook_event_name":"UserPromptSubmit","cwd":"C:\\...\\repo","prompt":"..."}
// Stop
{"session_id":"sess_...","hook_event_name":"Stop","cwd":"C:\\...\\repo","running_jobs":[]}
```

Headless Kiro CLI 3.14.0 can execute the initial `UserPromptSubmit` hook before `SessionStart`; both commands' stdout still reached the model. On `--resume-id` the same `session_id` continued and `SessionStart` did not fire. `Stop` has **no** `last_assistant_message`, assistant transcript, or `stop_hook_active` field. Kiro's `UserPromptSubmit`/`SessionStart` stdout can carry context; `Stop` accepts `{ "decision": "block", "reason": "..." }` for one continuation turn.

## Supported and unsupported parity

| Capability | Kiro status | Behavior |
| --- | --- | --- |
| Startup memory recall | Supported | Fresh `SessionStart` loads bounded repository context and records the Stop Git baseline. |
| Startup handoff recovery | Supported | Fresh `SessionStart` with `startupHandoff: true` appends the bounded handoff frame. On headless prompt-first ordering the late `SessionStart` preserves early prompt state, backfills the baseline, and delivers only the handoff. Repeated/resume `SessionStart` stays silent. |
| Topic-aware recall | Supported | Opt-in `topicRecall: true` applies the shared first-prompt gate and later-prompt recall through `UserPromptSubmit`, with session dedupe, repo isolation and bounded output. Default-off keeps one-shot first-prompt recall. |
| Content-free task boundaries | Supported | Substantive `UserPromptSubmit` advances the integer task counter/timestamp in hook state when capture opts are enabled; no prompt text/hashes persist. |
| Bounded Stop reminders | Supported | Default-off keeps the original one-shot Git-change reminder. Capture-enabled repositories get one reminder per substantive task, hard capped at three per session; atomic task claims prevent repeats without `stop_hook_active`. |
| Automatic durable proposal capture | **Unsupported** | Kiro `Stop` does not deliver the assistant's final message. Fossel does not read transcripts or invent assistant text, and does not queue proposals from a Kiro Stop. Bounded reminders direct durable facts to MCP `propose_memory`/`remember` (when exposed) or the local `fossel` CLI. |
| Automatic handoff capture | **Unsupported** | Same Stop payload limit. Bounded reminders direct unfinished work to MCP `save_handoff` (direct policy, create-only) or `fossel handoff save`; existing handoffs are never replaced automatically. |
| Rollback anchor | **Not supported** | The strict deployment rollback anchor remains Codex-only. |
| MCP fallback | Supported | Normal `fossel init` registers `.kiro/settings/mcp.json` (or `~/.kiro/settings/mcp.json` with `--global`); workspace config loads after Kiro workspace trust. MCP tools `get_context`, `search_memory`, `remember`, `propose_memory`, `save_handoff`, `get_handoff` remain available per `FOSSEL_TOOLS` and write policy. |
| Write policies, human review, isolation, fail-open | Preserved | Shared policy enforcement, pending-proposal approval, create-only handoffs, repo/session isolation, atomic state/replay and fail-open error handling are unchanged; existing Claude Code/Codex/Pi/Cursor behavior is untouched. |

`SubagentStop` has `last_assistant_message`, but it applies only to subagent replies and is not main-session assistant capture; Fossel does not add it as a substitute for main `Stop` capture.

## Baseline before implementation (main `4ec0b23`)

- Kiro already had `SessionStart`/`UserPromptSubmit` startup/first-prompt recall and the default one-shot Git-change `Stop` reminder.
- No Kiro `topicRecall` later-prompt path, no Kiro `startupHandoff`, no Kiro task-boundary/capture-aware reminders, no Kiro MCP registration/inspection, and headless prompt-first `SessionStart` reset early prompt state.
- Actual Kiro CLI 3.14.0 payloads (above) showed Stop cannot expose main assistant text; therefore automatic fence capture remains deliberately unsupported after this change, not simulated.

## Install, trust and MCP fallback

- Kiro hooks: `fossel init --hooks` writes `.kiro/hooks/fossel.json` by default; `fossel init --hooks --kiro` selects Kiro only; `--global` writes `~/.kiro/hooks/fossel.json` (CLI V3 global location). The v1 schema uses `SessionStart`, `UserPromptSubmit`, `Stop` command actions calling `fossel hook kiro:<event>`, with `timeout: 60`, `enabled: true`, and preserves unrelated hooks/bytes on rerun. Remove only Fossel's `.kiro/hooks/fossel.json` file (or its entries) to uninstall; unrelated hook files are untouched.
- MCP: `fossel init` detects a project `.kiro` (or `~/.kiro` with `--global`; an explicit `--kiro` also counts) and registers `.kiro/settings/mcp.json` or `~/.kiro/settings/mcp.json` with the standard `mcpServers.fossel` entry (`npx -y fossel`; existing entries preserved; malformed files skipped with warning). `--no-mcp` skips MCP registration.
- Trust: Kiro V3 loads workspace hooks and workspace MCP config only after workspace trust is granted. Fossel never changes `trust.json` or any trust decision. Live acceptance uses the per-launch `--workspace-trust trusted` flag in a disposable directory.

## Verification evidence

### Offline fixtures (deterministic, all CI platforms)

`tests/kiro-lifecycle.test.ts` uses the exact Kiro CLI 3.14.0 payload shapes above:
- startup/first-prompt recall, headless prompt-first ordering and baseline backfill;
- opt-in topic recall gate, later topics, repeat suppression and repo isolation;
- fresh/prompt-first startup handoff, repeated/resume `SessionStart` silence;
- default-off one-shot Stop, ignored assistant fences, read-only/reviewed policies;
- task-bounded MCP-fallback reminders, three-per-session cap, existing-handoff guidance, no fake capture;
- concurrent real hook-CLI Stops with one atomic reminder claim and fail-open broken storage;
- current v1 hook installer schema/idempotence/global path and `.kiro/settings/mcp.json` MCP install/inspection;
- doctor MCP/hook/status/capability reporting.

### Isolated live installed Kiro CLI run

`tests/kiro-live.test.ts` is gated behind `KIRO_LIVE_ACCEPTANCE=1` so normal CI does not invoke a live model/account. Run locally with installed Kiro CLI 3.14.0 and its existing stored login; the test uses a temporary `KIRO_HOME`, disposable repos, isolated DB/hook-state and per-launch workspace trust, without reading transcripts or user settings.

Observed evidence on the feature branch (Windows x64, Kiro CLI 3.14.0):
- Scenario A (topic recall + startup handoff): headless prompt-first run returned model-visible `KIRO_LIVE_AUTH` and `KIRO_LIVE_HANDOFF` markers; DB access count for the auth memory was 1, pinned startup memory remained 0 (headless prompt-first skips duplicate durable startup context), one handoff row stayed unchanged, state recorded `promptRecallDone: true` with a Git baseline.
- Scenario B (capture opts enabled, plain reply): Stop bounded reminder claimed exactly once (`taskSeq: 1`, `reminderCount: 1`, `lastReminderTaskSeq: 1`, no `capturedTaskSeq`), Kiro continued with a short response, and DB contained 0 proposals and 0 handoffs (no fake automatic capture).

This is real installed-client evidence, not an artificial model mock; fixture tests above cover deterministic regressions on all platforms. Kiro was not available or authenticated in CI, so CI skips live acceptance cleanly.
