import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";

export type CodexHookEvent = "SessionStart" | "UserPromptSubmit" | "Stop";

export function isCodexHookArg(eventArg: string): boolean {
  const colon = eventArg.indexOf(":");
  return colon > 0 && eventArg.slice(0, colon).toLowerCase() === "codex";
}

export function codexHookEvent(eventArg: string): CodexHookEvent | null {
  const event = eventArg.slice(eventArg.indexOf(":") + 1);
  return isCodexHookArg(eventArg) && (event === "SessionStart" || event === "UserPromptSubmit" || event === "Stop") ? event : null;
}

/** Require Codex's routing identity before any workspace/database fallback; unused extensions are ignored. */
export function validCodexHookPayload(eventArg: string, payload: Record<string, unknown>): boolean {
  const event = codexHookEvent(eventArg);
  if (!event || payload.hook_event_name !== event ||
      typeof payload.session_id !== "string" || !payload.session_id.trim() || payload.session_id.includes("\0") ||
      typeof payload.cwd !== "string" || !isAbsolute(payload.cwd) || payload.cwd.includes("\0")) {
    return false;
  }
  try {
    if (!statSync(payload.cwd).isDirectory()) return false;
    accessSync(payload.cwd, constants.R_OK | constants.X_OK);
  } catch {
    return false;
  }
  for (const key of ["hookEventName", "event"]) {
    if (payload[key] !== undefined && payload[key] !== event) return false;
  }
  if (event === "SessionStart") {
    return ["startup", "resume", "clear", "compact", "fork"].includes(payload.source as string);
  }
  if (typeof payload.turn_id !== "string" || !payload.turn_id.trim()) return false;
  return event === "UserPromptSubmit"
    ? typeof payload.prompt === "string"
    : typeof payload.stop_hook_active === "boolean";
}

export function codexContextOutput(event: string, text: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
}
