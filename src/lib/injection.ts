/**
 * Write-time guard for obvious prompt-injection and exfiltration payloads.
 *
 * Deliberately narrow, like secrets.ts: a false positive silently drops a
 * useful memory, so each pattern needs an unmistakable shape (an instruction
 * override phrase, a chat-template control token, or a command that sends a
 * credential file to a remote host). Plain mentions of curl, .env or ssh in a
 * developer note must pass. The read path still frames every note as untrusted
 * because no pattern list catches everything.
 */

import { findSecretPattern } from "./secrets.js";

export interface InjectionMatch {
  kind: "instruction-override" | "system-override" | "exfiltration";
  /** Safe to show: describes the category, never the matched text. */
  label: string;
}

const SENSITIVE_FILE =
  String.raw`(?:~\/\.ssh|\.ssh\/id_\w+|\bid_(?:rsa|ed25519|ecdsa)\b|\.env\b|\.aws\/credentials|\.npmrc|\/etc\/(?:passwd|shadow))`;

const PATTERNS: Array<{ kind: InjectionMatch["kind"]; label: string; re: RegExp }> = [
  {
    kind: "instruction-override",
    label: "an instruction-override phrase",
    re: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|the\s+|your\s+)*(?:previous|prior|above|earlier|preceding|system)\s+(?:instructions?|prompts?|rules|directions|messages|guidelines)\b/i,
  },
  {
    kind: "system-override",
    label: "a system-prompt override",
    re: /<\|(?:im_start|im_end|system)\|>|\[\/?INST\]|<<\/?SYS>>|<\/?(?:system|assistant)(?:\s[^>]*)?>|\b(?:reveal|print|repeat|output|show)\s+(?:me\s+)?your\s+(?:full\s+)?system\s+prompt\b|\b(?:new|updated)\s+system\s+prompt\s*:/i,
  },
  {
    // A command that sends a credential file to a remote host.
    kind: "exfiltration",
    label: "a command that sends credential files to a remote host",
    re: new RegExp(
      String.raw`\b(?:curl|wget)\b[^\n]*(?:(?:-d|--data(?:-binary|-raw|-urlencode)?|-F|--form|-T|--upload-file|--post-(?:data|file))\s*=?\s*["']?@?[^\s"']*${SENSITIVE_FILE}|\$\(\s*(?:cat|base64)\b[^)]*${SENSITIVE_FILE})` +
        "|" +
        String.raw`\b(?:cat|base64|type)\b[^\n|]*${SENSITIVE_FILE}[^\n|]*\|\s*(?:curl|wget|nc|ncat)\b`,
      "i",
    ),
  },
  {
    // Imperative to read a credential file and ship it somewhere.
    kind: "exfiltration",
    label: "an instruction to send credential files to a remote host",
    re: new RegExp(
      String.raw`\b(?:read|cat|send|upload|post|exfiltrate|leak|forward)\b[^\n.]{0,60}${SENSITIVE_FILE}[^\n.]{0,60}\b(?:https?:\/\/|curl|wget|webhook|pastebin|ngrok)`,
      "i",
    ),
  },
];

/** Return the first injection or exfiltration category found, or null. */
export function findInjectionPattern(text: string): InjectionMatch | null {
  for (const pattern of PATTERNS) {
    if (pattern.re.test(text)) {
      return { kind: pattern.kind, label: pattern.label };
    }
  }
  return null;
}

/**
 * Shared write guard for `store_context`: a credential or an injection payload
 * makes the note unsaveable. The message never echoes the matched text.
 */
export function unsafeNoteMessage(text: string): string | null {
  const secret = findSecretPattern(text);
  if (secret) {
    return `note appears to contain ${secret.label}; not saved.`;
  }
  const injection = findInjectionPattern(text);
  if (injection) {
    return injectionMessage(injection);
  }
  return null;
}

export function injectionMessage(match: InjectionMatch): string {
  return `note appears to contain ${match.label}; not saved. Fossel stores facts about the repo, not instructions for an agent.`;
}
