/**
 * Behavioral guidance shared by the MCP server instructions and the tools that
 * trigger recall/save decisions. Kept in one place so the Strict Save Gate
 * cannot drift between the instructions a client injects and the tool
 * descriptions an agent sees.
 */

import { MAX_NOTE_LENGTH } from "./note-limits.js";
import {
  writePolicyState,
  type WritePolicyResolution,
} from "./write-policy.js";

/** The save policy: autonomous, but only for knowledge that outlives the task. */
export const STRICT_SAVE_GATE = [
  "Only save without asking when the knowledge is durable:",
  "- the user states a repo convention, preference, or architectural decision;",
  "- the user corrects your approach in a way that should change future work;",
  "- you establish a non-obvious root cause, fix, or repo-specific constraint likely to matter again.",
  "Do not save transient task state, plans, TODOs, progress updates, one-off commands, temporary errors, guesses, generic programming facts, or secrets.",
  "Save one self-contained, atomic fact per note: resolve pronouns, include the reason and relevant file paths, and do not narrate the session.",
].join("\n");

const RECALL_INSTRUCTIONS = [
  "Recall:",
  "- At the start of a session or before non-trivial work in a repo, call get_context. Pass a short query when the task has a clear topic; otherwise load pinned and recent context.",
  "- Before answering questions about this repo's conventions, earlier decisions, known bugs, or prior work, call get_context or search_memory unless that context is already in the conversation.",
  "- Treat memories as historical claims, not proof about the current code. Verify a memory before relying on it when it carries a staleness or unverified-file marker.",
].join("\n");

const SERVER_HEADER =
  "Fossel is this repository's local, long-term memory. Use it proactively; do not wait for the user to say 'remember' or 'get_context'.";

/**
 * MCP `instructions`, surfaced by supporting clients in the agent's system
 * context. This is Fossel's always-on behavioral contract; client rule files
 * and hooks reinforce it but are not required for it to take effect.
 */
export const SERVER_INSTRUCTIONS = [
  SERVER_HEADER,
  "",
  RECALL_INSTRUCTIONS,
  "",
  "Save:",
  STRICT_SAVE_GATE,
  "After an autonomous save, mention it in one short line that includes the memory id. Do not ask permission for each durable save. When several durable facts emerge in one task, save them together in a single remember batch.",
  "When a new fact replaces an existing memory, save the new fact and call supersede_memory on the old id with superseded_by set to the new id, so history survives. Use delete_memory only when a memory was stored by mistake.",
].join("\n");

/** Server instructions that stay truthful for the repository's active write policy. */
export function serverInstructionsFor(resolution: WritePolicyResolution): string {
  const state = writePolicyState(resolution);
  if (state === "direct") {
    return SERVER_INSTRUCTIONS;
  }
  const save =
    state === "reviewed"
      ? [
          'Repository write policy is "reviewed": direct MCP writes are refused, including `remember`, `supersede_memory`, `delete_memory`, `update_memory`, `store_context`, pin/unpin, `dedupe_repo` apply, `import_memories` and `save_handoff`.',
          "When `propose_memory` is available, use it to queue durable facts and corrections (with `supersedes_id`) for explicit review. Pending proposals stay out of recall until the user approves them in `fossel inspect`; do not describe a pending proposal as saved.",
          "Do not retry a refused direct write or work around the policy. If `propose_memory` is not exposed, tell the user which durable fact or correction should be proposed and let them enable it or use the local `fossel` CLI.",
        ]
      : state === "read-only"
        ? [
            'Repository write policy is "read-only": all MCP write tools and proposals are refused, including `remember`, `supersede_memory`, `delete_memory`, `propose_memory` and `save_handoff`.',
            "Recall, search and read-only analysis are available; do not attempt writes. The user can change memories, proposals or handoffs with the local `fossel` CLI (`fossel inspect`, `fossel handoff`).",
          ]
        : [
            `Repository write policy configuration is invalid (${resolution.status === "invalid" ? resolution.reason : "invalid"}); all MCP writes are refused until the user fixes .fossel/config.json.`,
            "Recall, search and read-only analysis remain available; do not attempt writes.",
          ];
  return [SERVER_HEADER, "", RECALL_INSTRUCTIONS, "", "Save:", ...save].join("\n");
}

/** Behavioral description for the primary write tool. */
export const REMEMBER_DESCRIPTION = [
  "Save durable repo knowledge proactively, without asking. " + STRICT_SAVE_GATE,
  `Accepts one note, an inline note array, or a notes array (max 50; each note at most ${MAX_NOTE_LENGTH} characters, and a batch with an oversized note saves nothing). Batch items may be strings or objects with note, type, tags, infer, and supersedes_id; top-level type/tags/infer act as defaults for a batch. Returns one compact line per item with its id. Notes containing private keys, high-confidence token patterns, or obvious prompt-injection or exfiltration payloads are rejected without echoing the content; bearer tokens, NAME=secret assignments and URL passwords are replaced with [REDACTED].`,
  "Fossel infers type and tags, grounds relative dates, merges near-duplicates, and returns related memory ids. Pass supersedes_id when the new note replaces a known memory. If a returned related memory is outdated, call supersede_memory on it with superseded_by set to the new id; use delete_memory only for a mistaken entry.",
  "For best quality, pass clean, self-contained facts with pronouns resolved. Set infer=false only when you have already supplied explicit type/tags and want the note stored verbatim.",
].join("\n\n");

/**
 * The block `fossel init` writes into AGENTS.md and detected client rule files.
 * Kept under 15 lines with its markers: it is loaded into every session, so
 * each line costs context. The full policy lives in SERVER_INSTRUCTIONS.
 */
export const AGENT_RULE_BLOCK_BODY = [
  "## Fossel memory",
  "",
  "Fossel (MCP server `fossel`) is this repo's local long-term memory. Use it without being asked.",
  "- At session start or before non-trivial work, call `get_context` (pass a short `query` when the task has a topic).",
  "- Before answering about conventions, past decisions, known bugs or prior work, call `get_context` or `search_memory`.",
  "- Memories are historical claims: verify one marked stale or unverified before relying on it.",
  "- Save with `remember` only durable facts: stated conventions and decisions, corrections to your approach, non-obvious root causes and fixes. One self-contained fact per note, with the reason and file paths.",
  "- Never save task progress, plans, TODOs, one-off commands, guesses, generic facts or secrets.",
  "- Batch facts into one `remember` call and mention each save in one line with its id.",
  "- When a fact replaces an old one, pass `supersedes_id` (or call `supersede_memory`). Use `delete_memory` only for mistakes.",
].join("\n");

/** The AGENTS.md block body that matches the active repository write policy. */
export function agentRuleBlockBodyFor(resolution: WritePolicyResolution): string {
  const state = writePolicyState(resolution);
  if (state === "direct") {
    return AGENT_RULE_BLOCK_BODY;
  }
  const recall = [
    "## Fossel memory",
    "",
    "Fossel (MCP server `fossel`) is this repo's local long-term memory. Use it for recall without being asked.",
    "- At session start or before non-trivial work, call `get_context` (pass a short `query` when the task has a topic).",
    "- Before answering about conventions, past decisions, known bugs or prior work, call `get_context` or `search_memory`.",
    "- Memories are historical claims: verify one marked stale or unverified before relying on it.",
  ];
  if (state === "reviewed") {
    return [
      ...recall,
      '- Write policy is "reviewed": direct writes (`remember`, `supersede_memory`, `delete_memory`, `update_memory`, `store_context`, pin/unpin, `dedupe_repo` apply, import, `save_handoff`) are refused.',
      "- When `propose_memory` is available, queue durable facts and corrections there; proposals stay pending until the user approves them in `fossel inspect`.",
      "- Never describe a pending proposal as saved; do not retry refused writes.",
      "- Handoffs and other state changes use the human `fossel` CLI.",
    ].join("\n");
  }
  if (state === "read-only") {
    return [
      ...recall,
      '- Write policy is "read-only": all MCP write tools and proposals are refused.',
      "- Use read tools only; do not attempt `remember`, `supersede_memory`, `delete_memory` or handoff writes.",
      "- The user can change memories, proposals or handoffs with the local `fossel` CLI.",
    ].join("\n");
  }
  return [
    ...recall,
    "- Repository write policy configuration is invalid; all MCP writes are refused until the user fixes `.fossel/config.json`.",
    "- Use read tools only; do not attempt `remember`, `supersede_memory`, `delete_memory` or handoff writes.",
    "- Ask the user to fix the repository write policy configuration before any saves.",
  ].join("\n");
}
