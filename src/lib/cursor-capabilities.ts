/**
 * Doctor capability report for Cursor's documented lifecycle hooks and the
 * explicit fallbacks where Cursor has no suitable hook contract. Cursor's
 * beforeSubmitPrompt cannot inject context and Stop carries no assistant final
 * message, so recall is queued for the next tool event and capture reads the
 * documented afterAgentResponse text instead of transcripts.
 */
export const CURSOR_CAPABILITY_LINES = [
  "Cursor lifecycle capabilities: sessionStart (startup memory recall and opt-in startupHandoff via additional_context; fresh conversations only, repeated sessionStart with saved opt-in state is silent), beforeSubmitPrompt (cannot inject context; queues the first substantive prompt, and later substantive prompts when topicRecall is enabled, bounded to 30 minutes), postToolUse/postToolUseFailure (first-prompt or topic recall via additional_context; a turn with no tool call or only non-tool events delivers nothing for that turn), afterAgentResponse (opt-in fenced proposal/handoff capture from the assistant final text; no output and no transcript reads), stop (only with captureProposals/captureHandoffs opt-in: one bounded followup_message reminder per substantive task, max three per session, completed status only, loop_count > 0 and active Stops stay silent; default-off Stops remain silent and take no Git baseline). MCP tools remain the fallback for remember/propose_memory/save_handoff/get_handoff and explicit reads (get_context, search_memory). Project hooks load from `.cursor/hooks.json` and trust/execution are not verified by doctor.",
] as const;
