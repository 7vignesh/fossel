/**
 * High-confidence secret patterns for the autonomous-save guard.
 *
 * This is deliberately narrow. `remember` now runs without asking, so a false
 * positive would silently drop a useful memory; a false negative only means
 * the agent saved something it should not have. Patterns therefore require a
 * distinctive prefix/format, and the caller is given a category label rather
 * than the matched text so the secret is never echoed back into the chat.
 */

export interface SecretMatch {
  /** Stable category for logs/tests. */
  kind:
    | "private-key"
    | "github-token"
    | "aws-access-key"
    | "slack-token"
    | "api-key"
    | "google-api-key"
    | "stripe-key"
    | "npm-token"
    | "jwt";
  /** Human-readable label safe to show in a tool response. */
  label: string;
}

const SECRET_PATTERNS: Array<{ kind: SecretMatch["kind"]; label: string; re: RegExp }> = [
  {
    kind: "private-key",
    label: "a private key",
    re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
  },
  {
    kind: "github-token",
    label: "a GitHub token",
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  },
  {
    kind: "aws-access-key",
    label: "an AWS access key id",
    re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  },
  {
    kind: "slack-token",
    label: "a Slack token",
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    // OpenAI / Anthropic style. Require a digit so hyphenated prose such as
    // "sk-learn-compatible-estimators" is not mistaken for a key.
    kind: "api-key",
    label: "an API key",
    re: /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/,
  },
  {
    kind: "google-api-key",
    label: "a Google API key",
    re: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    kind: "stripe-key",
    label: "a Stripe key",
    re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  },
  {
    kind: "npm-token",
    label: "an npm token",
    re: /\bnpm_[A-Za-z0-9]{36}\b/,
  },
  {
    kind: "jwt",
    label: "a JSON Web Token",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  },
];

/** Return the first high-confidence secret category found, or null. */
export function findSecretPattern(text: string): SecretMatch | null {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.re.test(text)) {
      return { kind: pattern.kind, label: pattern.label };
    }
  }
  return null;
}

export const REDACTED = "[REDACTED]";

/** Shannon entropy in bits per character. */
export function shannonEntropy(value: string): number {
  if (!value) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function characterClasses(value: string): number {
  return [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(value))
    .length;
}

/** Values that name a secret without containing one. */
function isPlaceholder(value: string): boolean {
  return (
    /^[<{$%[]/.test(value) ||
    /^(?:process\.env|os\.environ|env\.|secrets\.|your[_-]|xxx|\*{3,})/i.test(
      value,
    ) ||
    value.includes(REDACTED)
  );
}

// NAME=value / NAME: value where NAME ends in a credential word. Bare "key" is
// excluded on purpose: "cache key: <sha>" is a lesson, not a credential.
const ASSIGNMENT_RE =
  /\b([A-Za-z0-9_.-]*(?:secret|token|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|credential)s?)(\s*[=:]\s*)(["']?)([^\s"'`]{8,})\3/gi;

const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi;

// scheme://user:password@host
const URL_CREDENTIAL_RE = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(@)/gi;

/**
 * Redact credentials that are identifiable only by context, so the lesson
 * around them is still saved. Assignment values must also look random
 * (entropy and character mix) so prose like "token: refreshing" survives.
 * Idempotent, and the output never contains a redacted value.
 */
export function scrubSecrets(text: string): { text: string; redactions: number } {
  let redactions = 0;
  const hit = (): string => {
    redactions += 1;
    return REDACTED;
  };

  let out = text.replace(BEARER_RE, (_m, prefix: string) => `${prefix}${hit()}`);
  out = out.replace(
    URL_CREDENTIAL_RE,
    (_m, head: string, at: string) => `${head}${hit()}${at}`,
  );
  out = out.replace(
    ASSIGNMENT_RE,
    (match, name: string, sep: string, quote: string, value: string) => {
      if (
        isPlaceholder(value) ||
        shannonEntropy(value) < 2.5 ||
        characterClasses(value) < 2
      ) {
        return match;
      }
      return `${name}${sep}${quote}${hit()}${quote}`;
    },
  );
  return { text: out, redactions };
}
