/**
 * Capability report for Kiro lifecycle hooks and MCP fallbacks. Kiro CLI V3
 * standalone hooks can inject context on SessionStart/UserPromptSubmit and
 * continue on Stop, but verified 3.14.0 Stop payloads carry no assistant final
 * message or stop_hook_active, so automatic fenced capture is unavailable.
 */
export const KIRO_CAPABILITY_LINES = [
  "Kiro CLI lifecycle capabilities: SessionStart (startup memory recall and opt-in startupHandoff; fresh sessions only), UserPromptSubmit (first-prompt/topic recall and content-free task boundaries), Stop (default-off one-shot Git-change reminder or opt-in bounded task reminders, one per substantive task and max three per session; Kiro CLI 3.14 Stop payloads carry no assistant final message or stop_hook_active, so automatic fenced proposal/handoff capture is unavailable and reminders direct capture through MCP tools or the local CLI). MCP remains the fallback for remember/propose_memory/save_handoff/get_handoff and explicit reads (get_context, search_memory). Kiro CLI V3 loads workspace .kiro/hooks/*.json or global ~/.kiro/hooks/ after workspace trust; resume does not fire SessionStart in verified 3.14.0.",
] as const;
