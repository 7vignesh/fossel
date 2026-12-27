# Pi native lifecycle acceptance

This runbook documents the documented Pi extension contract used by Fossel, the opt-in install/trust/uninstall UX, known limits, and the reproducible fixture and isolated live-client checks.

## Official Pi API inspected

Official sources reviewed (Pi 1.12.0 installed locally; docs at `earendil-works/pi` `packages/coding-agent/docs`):

- Extensions: `extensions.md` — extension locations (`~/.pi/agent/extensions`, `.pi/extensions`), `pi.on`, `pi.sendMessage`, `before_agent_start` results (`messageType: "user" | "custom"`), `agent_start`/`agent_end` low-level run boundaries (`agent_end.messages` are the messages from that run), `agent_before_settle` boundary results (`entries`, `continue`), `agent_settled` final notification, `ctx.sessionManager`, `ctx.cwd`, `project_trust`.
- Configuration/security: `configuration.md`, `security.md` — project `.pi/extensions` loads only after project trust; `/trust` or `--approve`; agent directory via `PI_CODING_AGENT_DIR` (default `~/.pi/agent`).
- MCP: `mcp.md` — `mcp.json` (normal `fossel init` can separately register the Fossel MCP server unless `--no-mcp` is supplied; the Pi extension installer itself never edits `mcp.json`).

Pi 1.12.0 events used by the generated `.pi/extensions/fossel.js`:

| Pi event | Fossel hook event | What the extension does |
| --- | --- | --- |
| `session_start` | `pi:session_start` | Sends `session_id` from `ctx.sessionManager.getSessionId()`, `cwd`, and `source` (`resume` for `resume`/`reload`, otherwise `startup`). Plain stdout context is queued with `pi.sendMessage(..., { deliverAs: "nextTurn", triggerTurn: false })` as a hidden `fossel-context` custom message. |
| `before_agent_start` | `pi:before_agent_start` | Sets run eligibility from the documented `messageType`: `"user"` is eligible; `"custom"` (`pi.sendMessage(..., { triggerTurn: true })`) is not eligible for capture/reminders and is skipped. For user runs, passes `prompt`; returned plain stdout context becomes a hidden `fossel-context` message in the run. |
| `agent_start` / `agent_end` / `agent_settled` | (extension-local) | Tracks documented low-level run boundaries: `agent_start` clears the current-run response, `agent_end` records the final assistant message from `event.messages` for that run, and `agent_settled` clears in-memory run state. No historical context or transcript scanning is used. |
| `agent_before_settle` | `pi:agent_before_settle` | Runs only when the current run is an eligible user-started run (or the same run's intentional Fossel reminder continuation). Passes the current run's recorded assistant message as `last_assistant_message` (empty when the run has no assistant response) and `stop_hook_active` when this run already requested a Fossel continuation. A `{decision: "block", reason}` result becomes one hidden `fossel-reminder` `custom_message` entry plus `continue: true`; custom-message-triggered runs return nothing. |

## Shared behavior

All decisions happen in the existing `fossel hook` process and shared libs, so Pi gets the same behavior as Claude Code/Codex:

- Startup recall, Git baseline, first-prompt recall and opt-in `topicRecall` (including first-prompt gate, seen-memory dedupe, repository isolation and bounded context).
- Opt-in `startupHandoff` delivery; `captureProposals` queues pending proposals for explicit human review in `fossel inspect` (`source_client: pi`, never live until approved); `captureHandoffs` is create-only and never replaces or clears an existing handoff.
- Direct, reviewed and read-only write policies, including read-only refusal of proposal/handoff capture and no automatic embedding/alias/access backfill outside direct mode.
- Content-free task tracking, one reminder per substantive task, hard three-reminder session cap, atomic claims/replay keys, full task identity binding, stale-writer protection, intentional reset behavior and bounded state.
- No raw prompt or memory text is stored in hook state; the extension reads only current event fields, no session files/transcripts.

## Pi-specific limits and fallbacks

- Pi exposes no separate read-only/tool-use signal at `agent_before_settle`, so read-only reminder eligibility is the explicit capture opt-in plus the substantive-prompt gate (same limitation as other clients).
- Custom-message-triggered runs (`before_agent_start.messageType === "custom"`) are not eligible for recall, capture or reminders. Eligible capture/reminder evaluation requires a current user-started run (or its intentional Fossel reminder continuation) and reads only that run's `agent_end.messages`; missing current-run assistant responses stay empty rather than reusing earlier turns.
- Aborted runs skip `agent_before_settle` (`security.md`/automation contract); capture and reminders stay quiet for them.
- The strict deployment rollback anchor remains Codex-only; Pi `before_agent_start` does not create one.
- Pi reports a fresh process startup as `session_start` reason `startup` even when a saved session is loaded via CLI flags; Fossel treats that as a fresh session start (new baseline/recall) while preserving replay keys. In-process `resume` and `reload` map to the saved `resume` source and stay silent.
- MCP tools (`get_context`, `search_memory`, `remember`, optional `propose_memory`/`get_handoff`/`save_handoff`) remain the fallback for explicit direct work and for any event Pi does not expose.

## Install, trust and uninstall UX

```bash
fossel init --hooks --pi                  # project .pi/extensions/fossel.js
fossel init --hooks --pi --no-mcp         # extension only, no MCP registration
fossel init --hooks --pi --global         # <agent-dir>/extensions/fossel.js
fossel init --hooks --pi --uninstall      # remove generated project extension
fossel init --hooks --pi --uninstall --global
```

- Explicit opt-in only: `--pi` requires `--hooks`; plain `--hooks` remains Claude Code/Cursor/Kiro.
- Rerun is byte-identical. An existing non-Fossel file, symlink or directory at the target path is left untouched with a warning; the Pi extension installer never edits Pi settings or `mcp.json`. Normal `fossel init` can separately register the Fossel MCP server in detected Pi `mcp.json` unless `--no-mcp` is supplied; use `fossel init --hooks --pi --no-mcp` when only the extension should be installed.
- Project extensions load only after Pi project trust is granted (`/trust`, `--approve`, or a saved decision); global extensions load from the agent directory in every project. Installation never grants trust or proves execution.
- `--uninstall` removes only a file carrying the generated Fossel marker and prunes empty Fossel-created project directories; it exits before database, `AGENTS.md` or MCP work.
- `fossel doctor` shows project/user Pi extension status and expected events, a Pi capability line with the limits above, and duplicate project/user warnings.

## Verification evidence

### Offline fixtures (all CI platforms)

- `tests/pi-lifecycle.test.ts` — event recognition, opt-in install/idempotence/inspection/uninstall, default-off startup/prompt/repeat/one-shot Stop/resume, opt-in topic recall/repo isolation/dedupe, startup handoff, capture/replay/policies, generated-extension handler wiring through the real CLI, fail-open child failures, uninstall side-effect freedom, custom-message-triggered runs skipped, missing current-run assistant responses, prior-turn capture markers, and normal user runs/Fossel reminder continuations scoped to documented run boundaries.
- Existing shared hook, capture, write-policy, doctor and landing/claims suites cover shared behavior.

### Isolated live installed-Pi run (when Pi is installed)

`tests/pi-live.test.ts` runs the real installed Pi CLI (`pi 1.12.0` locally) with an isolated agent directory, repository, database and hook state, explicit `-e .pi/extensions/fossel.js`, a loopback mock OpenAI-compatible model server, and no external credentials or network. It verifies:

1. Real Pi loads the extension and executes `session_start`/`before_agent_start`/`agent_start`/`agent_end`/`agent_before_settle`/`agent_settled`.
2. Startup recall, first-prompt recall and repository isolation reach the model.
3. The first plain answer triggers one bounded reminder continuation, and the next assistant message with strict fences queues one pending proposal (`source_client: pi`) and creates one handoff.
4. Hook state persists no prompt or memory text.
5. A fresh live Pi process recovers the saved handoff at startup without mutating it.

The test skips cleanly where Pi is unavailable (for example CI runners). No live authenticated external Pi provider was used; the loopback provider isolates model calls from the lifecycle contract. `pi auth check --provider kiro` on the local machine reported not ready (`provider_not_found`), so no external-provider live claim is made.
