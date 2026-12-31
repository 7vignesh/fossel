# Fossel client support and MCP configuration

Which agents Fossel works with, what has been checked in each, and the MCP config for clients that `fossel init` does not register. `fossel init` writes the config for Claude Code, Codex CLI, Pi, Cursor and Kiro itself.

## Client support and status

Statuses come from evidence in this repository, not from what a client's docs promise:

- **Live-verified**: observed in a real installed client, on the version and platform named.
- **Fixture-tested**: only automated tests and recorded payload fixtures. Fossel's side is checked; client trust, hook execution and model-visible delivery are not.
- **Unverified**: no evidence beyond documentation.

| Client | MCP tools | Hook lifecycle (startup recall, `topicRecall`, `startupHandoff`) | Automatic proposal/handoff capture | Hooks released in | Evidence |
| --- | --- | --- | --- | --- | --- |
| Codex CLI | Fixture-tested | **Live-verified** (Windows x64, Codex CLI 0.177.1; Linux/macOS CI only) | **Live-verified** (same setup) | 3.4.0 | [`examples/codex-handoff-acceptance.md`](../examples/codex-handoff-acceptance.md), CHANGELOG 3.4.0 |
| Claude Code | Unverified | Fixture-tested only | Fixture-tested only | 3.4.0 | [`examples/claude-code-parity-acceptance.md`](../examples/claude-code-parity-acceptance.md); live acceptance is open and help wanted ([#287](https://github.com/7vignesh/fossel/issues/287)) |
| Kiro CLI | Live-verified (one bounded comparison: 1 of 2 manual attempts failed to load the tool) | **Live-verified** (Windows x64, Kiro CLI 3.14.0, headless) | Unsupported (Stop payload has no assistant text; use MCP `propose_memory` / `save_handoff`) | 3.5.0 (3.4.0: basic hooks) | [`examples/kiro-lifecycle-acceptance.md`](../examples/kiro-lifecycle-acceptance.md), `tests/kiro-live.test.ts`, [`bench/live-matched-eval.md`](../bench/live-matched-eval.md) |
| Pi | Fixture-tested | **Live-verified** against installed Pi 1.12.0 with a loopback mock model, not a real provider | **Live-verified** (same mock-model setup) | 3.5.0 | [`examples/pi-lifecycle-acceptance.md`](../examples/pi-lifecycle-acceptance.md), `tests/pi-live.test.ts` |
| Cursor | Fixture-tested | Fixture-tested only; trust, execution and delivery unverified | Fixture-tested only | 3.5.0 (3.4.0: MCP tools and basic hooks) | [`examples/cursor-lifecycle-acceptance.md`](../examples/cursor-lifecycle-acceptance.md) |
| OpenCode | Connection verified only (OpenCode 1.14.48 connected to the server; MCP tool execution not observed) | No hooks | No hooks | n/a | [site: OpenCode page](https://fossel.app/docs/opencode-windsurf/) |
| Gemini CLI, Windsurf, Claude Desktop, Zed, Continue, Cline, other stdio clients | Unverified (config follows each client's docs) | No hooks | No hooks | n/a | none |

No client has had model-visible hook delivery observed directly. Live runs show it only indirectly (the model followed a convention that existed only in the Fossel database), and `fossel doctor` checks configuration only. The Kiro comparison has one run per condition per task and is directional only. It does not support claims about accuracy, reliability or token savings.

### What is in each release

The current release is **4.0.0** (npm `latest`, tag `v4.0.0`); `npx -y fossel` installs it. 4.0.0 is a breaking release: repository keys include the Git host (or a physical hash when there is no remote), memories saved by earlier releases stay hidden until adopted with `fossel inspect legacy`, and `search_memory` searches only the current repository by default. Read [Upgrading to 4.0](upgrading-to-4.0.md) first. 4.0.0 adds no client features; the statuses above are unchanged from 3.5.0.

New in 3.5.0, all opt-in or off by default:

- repository `writePolicy` (`reviewed`, `read-only`) for MCP tools and hooks
- Pi native extension (`fossel init --hooks --pi`, `--uninstall`)
- Kiro CLI lifecycle hooks and Kiro MCP registration
- Cursor lifecycle hooks (`sessionStart`, queued prompt recall, `afterAgentResponse` capture, bounded Stop reminders)
- capture-aware Stop reminders for read-only work and later tasks
- opt-in local decision traces (`fossel traces`, `--decision-traces`)

3.5.0 also makes `get_context` Git drift checks start 3 Git processes instead of up to 44, removes intermittent `database is locked` failures when several agents save notes at once, stops Windows trace writes from being dropped under contention, and registers Kiro MCP in a project only when it uses Kiro. See [CHANGELOG.md](../CHANGELOG.md).

Already in 3.4.0: the five core tools and the optional `propose_memory`, `get_handoff` and `save_handoff`; `init --agentic`, `--topic-recall` and `--capture-proposals`; Codex and Claude Code hooks (startup recall, `topicRecall`, `startupHandoff`, Stop capture); basic Claude Code, Cursor and Kiro hooks; `fossel handoff`, `explain`, `update` and `inspect`. Run `fossel --version` to see which you have. Unreleased work on `main`, if any, is listed under Unreleased in the changelog; to try it, build from source (see [Development](../CONTRIBUTING.md#development-setup)).

### Upgrade, uninstall and diagnose

- **Upgrade:** `fossel update`, then restart your agent. Rerun `fossel init` (with your `--hooks` flags) to refresh rules and hook files; existing entries are preserved and the database migrates on first start. See [`fossel update`](cli.md#fossel-update). From 3.5.0 or earlier to 4.0, back up first and adopt your older memories: [Upgrading to 4.0](upgrading-to-4.0.md).
- **Uninstall:** remove the `fossel` server from your client's MCP config (Claude Code: `claude mcp remove fossel`); delete the marked `fossel:start`/`fossel:end` block from `AGENTS.md` and any rule files `init` reported; delete `.fossel/config.json`. For hooks, only the Pi extension has an uninstall command (`fossel init --hooks --pi --uninstall`, from 3.5.0); for Codex, Claude Code, Cursor and Kiro delete the Fossel handlers from the hook file `init` reported. Memories are not removed by any of this: delete `~/.fossel/memory.db` (or your `FOSSEL_DB_PATH` file) to erase them, which cannot be undone.
- **Diagnose:** `fossel doctor` (read-only; exits non-zero when it prints a warning; never runs hooks), `fossel doctor --fix` for the safe cleanups, `fossel stats`, `fossel explain "<query>"`. If the wrong repo is detected, set `FOSSEL_WORKSPACE`.

### Using several agents on one repo

All agents launch the same `npx -y fossel` server and the repo is identified from its git remote (host included) or, without a remote, from its physical location, so they share one memory (linked worktrees and subdirectories too). Put instructions in `AGENTS.md` (`init` writes one block that most clients read). To hand unfinished work to the next agent, run `fossel handoff save --goal "..." --state "..." --next "..."`; it is delivered at startup only where `startupHandoff` is on and that client's hook is trusted, otherwise use `get_handoff` (if enabled) or `fossel handoff show`. Review agent-proposed notes in `fossel inspect` before they are recalled, and check each client with `fossel doctor`.

### Feedback

Hit friction during setup or daily use? Open a [setup feedback issue](https://github.com/7vignesh/fossel/issues/new?template=setup_feedback.yml). The form asks for client, version, OS and a short `fossel doctor` summary. It is voluntary, Fossel has no telemetry, and you should not paste memory content, prompts, paths, repository names or credentials. The same information is on the [site](https://fossel.app/docs/client-support/).

## MCP configuration by client

### Cursor MCP config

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

### Claude Desktop MCP config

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


### Windsurf MCP config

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

### Zed MCP config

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

### Continue MCP config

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

### Cline MCP config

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
