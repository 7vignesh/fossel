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
  kind: "private-key" | "github-token" | "aws-access-key" | "slack-token";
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
