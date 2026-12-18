import { parseTags, type ContextRow } from "./context.js";
import { lightStem, tokenizeQuery } from "./fts.js";
import { STOP_WORDS } from "./inference.js";
import { repositoryConfigFlag } from "./proposal-capture.js";

export const TOPIC_RECALL_CONFIG_KEY = "topicRecall";
export const TOPIC_RECALL_MAX_MEMORIES = 3;
export const TOPIC_RECALL_TEXT_LIMIT = 2500;
export const TOPIC_RECALL_MIN_SHARED_TERMS = 2;
/** A later-prompt candidate must share at least 1/N of the prompt's distinctive terms. */
export const TOPIC_RECALL_PROMPT_COVERAGE = 3;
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

function rowTerms(row: ContextRow): Set<string> {
  return topicStems(`${row.note} ${parseTags(row.tags).join(" ")}`);
}

/**
 * Keep only fresh candidates whose shared distinctive terms cover enough of
 * the prompt: at least two, and at least a third of the prompt's distinctive
 * terms. FTS's OR tier can match on incidental words, and a long prompt makes
 * two incidental overlaps likely; scaling the requirement with prompt length
 * keeps later-prompt recall quiet unless the topic clearly overlaps.
 */
export function selectTopicRecallRows(
  prompt: string,
  rows: ContextRow[],
  shownMemoryIds: readonly number[],
): ContextRow[] {
  const promptTerms = topicStems(prompt);
  if (promptTerms.size < TOPIC_RECALL_MIN_SHARED_TERMS) return [];
  const needed = topicRecallRequiredTerms(promptTerms.size);
  const shown = new Set(shownMemoryIds);
  return rows
    .filter((row) => !shown.has(row.row_id))
    .filter((row) => sharedTerms(promptTerms, rowTerms(row)) >= needed)
    .slice(0, TOPIC_RECALL_MAX_MEMORIES);
}

/** Shared distinctive terms a later-prompt candidate needs for a prompt of `promptTerms` terms. */
export function topicRecallRequiredTerms(promptTerms: number): number {
  return Math.max(TOPIC_RECALL_MIN_SHARED_TERMS, Math.ceil(promptTerms / TOPIC_RECALL_PROMPT_COVERAGE));
}

/**
 * First-prompt gate for topicRecall projects. Same term matching as the
 * later-prompt gate, but a prompt with fewer than two distinctive terms only
 * needs all of them, so short exact queries ("Redis?", "HTTP 401") still
 * recall. A prompt with no distinctive terms recalls nothing. No new cap: the
 * first prompt keeps its existing candidate count and context budget.
 */
export function selectFirstPromptRows(prompt: string, rows: ContextRow[]): ContextRow[] {
  const promptTerms = topicStems(prompt);
  if (promptTerms.size === 0) return [];
  const needed = Math.min(TOPIC_RECALL_MIN_SHARED_TERMS, promptTerms.size);
  return rows.filter((row) => sharedTerms(promptTerms, rowTerms(row)) >= needed);
}
