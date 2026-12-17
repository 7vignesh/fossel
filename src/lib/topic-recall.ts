import { parseTags, type ContextRow } from "./context.js";
import { lightStem, tokenizeQuery } from "./fts.js";
import { STOP_WORDS } from "./inference.js";
import { repositoryConfigFlag } from "./proposal-capture.js";

export const TOPIC_RECALL_CONFIG_KEY = "topicRecall";
export const TOPIC_RECALL_MAX_MEMORIES = 3;
export const TOPIC_RECALL_TEXT_LIMIT = 2500;
export const TOPIC_RECALL_MIN_SHARED_TERMS = 2;
export const TOPIC_RECALL_CANDIDATES = 12;

// Task verbs and filler that appear in most prompts and carry no topic.
const GENERIC_PROMPT_WORDS = new Set([
  "add", "adds", "change", "changes", "check", "explain", "fix", "fixes", "help",
  "implement", "please", "show", "update", "updates", "work", "file", "files",
  "code", "repo", "repository", "project", "thing", "things", "about", "some",
  "any", "all", "more", "let", "lets", "run", "runs",
]);

/** Repository-scoped, default-off opt-in: `"topicRecall": true` in .fossel/config.json. */
export function topicRecallEnabled(checkoutCwd: string): boolean {
  return repositoryConfigFlag(checkoutCwd, TOPIC_RECALL_CONFIG_KEY);
}

function topicStems(text: string): Set<string> {
  return new Set(
    tokenizeQuery(text)
      .filter(
        (token) =>
          token.length >= 3 &&
          !/^\d+$/.test(token) &&
          !STOP_WORDS.has(token) &&
          !GENERIC_PROMPT_WORDS.has(token),
      )
      .map(lightStem),
  );
}

function sameTerm(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

function sharedTerms(prompt: Set<string>, memory: Set<string>): number {
  let shared = 0;
  for (const term of prompt) {
    for (const candidate of memory) {
      if (sameTerm(term, candidate)) {
        shared += 1;
        break;
      }
    }
  }
  return shared;
}

/**
 * Keep only fresh candidates that share at least two distinctive terms with
 * the prompt. FTS's OR tier can match on one incidental word; this gate keeps
 * later-prompt recall quiet unless the topic clearly overlaps.
 */
export function selectTopicRecallRows(
  prompt: string,
  rows: ContextRow[],
  shownMemoryIds: readonly number[],
): ContextRow[] {
  const promptTerms = topicStems(prompt);
  if (promptTerms.size < TOPIC_RECALL_MIN_SHARED_TERMS) return [];
  const shown = new Set(shownMemoryIds);
  return rows
    .filter((row) => !shown.has(row.row_id))
    .filter(
      (row) =>
        sharedTerms(promptTerms, topicStems(`${row.note} ${parseTags(row.tags).join(" ")}`)) >=
        TOPIC_RECALL_MIN_SHARED_TERMS,
    )
    .slice(0, TOPIC_RECALL_MAX_MEMORIES);
}
