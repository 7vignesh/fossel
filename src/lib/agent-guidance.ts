/**
 * Behavioral guidance shared by the MCP server instructions and the tools that
 * trigger recall/save decisions. Kept in one place so the Strict Save Gate
 * cannot drift between the instructions a client injects and the tool
 * descriptions an agent sees.
 */

/** The save policy: autonomous, but only for knowledge that outlives the task. */
export const STRICT_SAVE_GATE = [
  "Only save without asking when the knowledge is durable:",
  "- the user states a repo convention, preference, or architectural decision;",
  "- the user corrects your approach in a way that should change future work;",
  "- you establish a non-obvious root cause, fix, or repo-specific constraint likely to matter again.",
  "Do not save transient task state, plans, TODOs, progress updates, one-off commands, temporary errors, guesses, generic programming facts, or secrets.",
  "Save one self-contained, atomic fact per note: resolve pronouns, include the reason and relevant file paths, and do not narrate the session.",
].join("\n");

/**
 * MCP `instructions`, surfaced by supporting clients in the agent's system
 * context. This is Fossel's always-on behavioral contract; client rule files
 * and hooks reinforce it but are not required for it to take effect.
 */
export const SERVER_INSTRUCTIONS = [
  "Fossel is this repository's local, long-term memory. Use it proactively; do not wait for the user to say 'remember' or 'get_context'.",
  "",
  "Recall:",
  "- At the start of a session or before non-trivial work in a repo, call get_context. Pass a short query when the task has a clear topic; otherwise load pinned and recent context.",
  "- Before answering questions about this repo's conventions, earlier decisions, known bugs, or prior work, call get_context or search_memory unless that context is already in the conversation.",
  "- Treat memories as historical claims, not proof about the current code. Verify a memory before relying on it when it carries a staleness or unverified-file marker.",
  "",
  "Save:",
  STRICT_SAVE_GATE,
  "After an autonomous save, mention it in one short line that includes the memory id. Do not ask permission for each durable save. When several durable facts emerge in one task, save them together in a single remember batch.",
  "When a new fact replaces an existing memory, save the new fact and call supersede_memory on the old id with superseded_by set to the new id, so history survives. Use delete_memory only when a memory was stored by mistake.",
].join("\n");

/** Behavioral description for the primary write tool. */
export const REMEMBER_DESCRIPTION = [
  "Save durable repo knowledge proactively, without asking. " + STRICT_SAVE_GATE,
  "Accepts one note, an inline note array, or a notes array (max 50). Batch items may be strings or objects with note, type, tags, infer, and supersedes_id; top-level type/tags/infer act as defaults for a batch. Returns one compact line per item with its id. Notes containing private keys or high-confidence token patterns are rejected without echoing the secret; bearer tokens, NAME=secret assignments and URL passwords are replaced with [REDACTED].",
  "Fossel infers type and tags, grounds relative dates, merges near-duplicates, and returns related memory ids. Pass supersedes_id when the new note replaces a known memory. If a returned related memory is outdated, call supersede_memory on it with superseded_by set to the new id; use delete_memory only for a mistaken entry.",
  "For best quality, pass clean, self-contained facts with pronouns resolved. Set infer=false only when you have already supplied explicit type/tags and want the note stored verbatim.",
].join("\n\n");
/**
 * The block `fossel init` writes into AGENTS.md and detected client rule files.
 * Kept here so the server instructions, tool descriptions, and on-disk rules
 * all describe the same behavior.
 */
export const AGENT_RULE_BLOCK_BODY = [
  "## Fossel memory",
  "",
  "Fossel is this repository's local, long-term memory. Use it proactively; do not wait for the user to say \"remember\" or \"get_context\".",
  "",
  "- At the start of a session or before non-trivial work, call `get_context` (with a short `query` when the task has a clear topic).",
  "- Before answering questions about conventions, earlier decisions, known bugs, or prior work, call `get_context` or `search_memory` unless that context is already in the conversation.",
  "- Treat memories as historical claims; verify a memory with a staleness or unverified-file marker before relying on it.",
  "",
  "### Save gate",
  STRICT_SAVE_GATE,
  "- Use `remember` for one note or a `notes` batch, and mention an autonomous save in one short line with its id.",
  "- When a new fact replaces an old one, use `supersede_memory` with the old id and `superseded_by` the new id. Use `delete_memory` only for mistaken entries.",
  "",
  "Core tools: `get_context`, `search_memory`, `remember`, `supersede_memory`, `delete_memory`. Set `FOSSEL_TOOLS=all` to expose the maintenance tools.",
].join("\n");