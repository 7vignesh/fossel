/**
 * One-line release highlights, shipped inside the package so the upgrade
 * notice needs no network. Add an entry for each release that users should
 * hear about; a version with no entry still gets a plain "updated to" line.
 *
 * `refreshConfigs` marks releases that changed what `fossel init` writes (the
 * AGENTS.md block, hook configs, or MCP registration). Existing installs keep
 * the old files until init runs again, so the notice says so.
 */
export interface ReleaseNote {
  highlight: string;
  refreshConfigs: boolean;
}

export const RELEASE_NOTES: Record<string, ReleaseNote> = {
  "4.0.0": {
    highlight:
      "breaking: repository keys now include the Git host (github.com/acme/app) or a physical hash for repos without a remote, so memories saved before 4.0 stay hidden until you adopt them with fossel inspect legacy; search_memory searches only the current repository unless you pass allRepos: true",
    refreshConfigs: false,
  },
  "3.5.0": {
    highlight:
      "opt-in repository write policies (reviewed, read-only), lifecycle hooks for Pi, Kiro and Cursor, local decision traces (fossel traces), faster Git drift checks, and fixes for concurrent-write SQLITE_BUSY and Windows trace-lock contention",
    refreshConfigs: true,
  },
  "3.4.0": {
    highlight:
      "opt-in agentic memory: fossel init --agentic, repository handoffs (fossel handoff, get_handoff, save_handoff), Stop-hook handoff capture, topic-aware recall, and reviewed correction proposals with history/retire in fossel inspect",
    refreshConfigs: false,
  },
  "3.3.0": {
    highlight:
      "fossel inspect adds proposal-history [n] and revise <id> <new note>; edit pending proposals and approve separately, with stale previews requiring reload and reconfirm",
    refreshConfigs: false,
  },
  "3.2.0": {
    highlight:
      "FOSSEL_TOOLS=core,propose_memory adds just propose_memory, and fossel inspect previews duplicate/related live memories on pending proposals",
    refreshConfigs: false,
  },
  "3.1.0": {
    highlight:
      "MCP propose_memory queues memory proposals for review in fossel inspect; identical submissions dedupe while pending",
    refreshConfigs: false,
  },
  "3.0.0": {
    highlight:
      "opt-in Stop-hook memory proposals reviewed in fossel inspect, plus reliable Codex/Claude Code hooks and setup diagnostics",
    refreshConfigs: false,
  },
  "2.3.2": {
    highlight:
      "recalled memories are framed as untrusted data, writes reject injection payloads, and ~/.fossel is private (0700/0600)",
    refreshConfigs: false,
  },
  "2.3.1": {
    highlight: "fossel update, and this once-per-upgrade notice",
    refreshConfigs: false,
  },
  "2.3.0": {
    highlight:
      "init registers the MCP server in Claude Code, Codex CLI, Pi and Cursor; get_context tags memories with the agent that saved them; remember redacts secrets",
    refreshConfigs: true,
  },
};

export const CHANGELOG_URL = "https://github.com/7vignesh/fossel/blob/main/CHANGELOG.md";
