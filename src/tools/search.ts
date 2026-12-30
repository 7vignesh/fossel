import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb, type MemoryRecord } from "../db/client.js";
import { fetchRepoContext, makeTagFilter } from "../lib/context.js";
import { embeddingsEnabled } from "../lib/embeddings.js";
import { searchFts } from "../lib/fts.js";
import { recordAccess } from "../lib/access.js";
import { capResponseText, displayQuery, fitRowsToBudget, MCP_RESPONSE_TEXT_LIMIT, withDisplayNotes } from "../lib/note-limits.js";
import { isLegacyRepoKey, resolveRepoArg } from "../lib/repo.js";
import { wrapUntrusted } from "../lib/untrusted.js";
import { vectorSearch } from "../lib/vector-index.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  policyAllowsBookkeeping,
  resolveWritePolicy,
} from "../lib/write-policy.js";

interface SearchRow extends MemoryRecord {
  rank: number;
}

const searchMemoryInputSchema = {
  query: z.string().trim().min(1, "query is required"),
  repo: z.string().trim().min(1).optional(),
  allRepos: z.boolean().default(false),
  limit: z.number().int().positive().max(50).default(5),
  tags: z.array(z.string().trim().min(1)).optional(),
  tagMatch: z.enum(["and", "or"]).default("or"),
};

function parseTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : [];
  } catch {
    return [];
  }
}

export function registerSearchMemoryTool(server: McpServer): void {
  server.registerTool(
    "search_memory",
    {
      description:
        "Search memories when the user asks what Fossel remembers about a specific topic, or when you need a targeted lookup by keywords or tags rather than the broader get_context brief. Searches the current workspace repository by default; pass `repo` for another repository, or `allRepos: true` only when the user asks to search across all their repositories (memories saved by an earlier release and not yet adopted are never included). Uses full-text search with optional tag filtering (tagMatch 'or' keeps any listed tag, 'and' requires all). Falls back to recent + pinned context when the query has no exact matches.",
      inputSchema: searchMemoryInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ query, repo, allRepos, limit, tags, tagMatch }) => {
      try {
        if (allRepos && repo) {
          return {
            isError: true,
            content: [{ type: "text", text: "Pass either `repo` or `allRepos: true`, not both." }],
          };
        }
        const db = getDb();
        const workspace = getWorkspaceRoot();
        const policy = resolveWritePolicy(workspace);
        const bookkeeping = policyAllowsBookkeeping(policy);
        // Default: the workspace repository, resolved like get_context (an
        // unverifiable checkout is an error, never a database-wide search).
        // Cross-repository search is explicit and leaves out legacy keys,
        // which cannot be attributed to one repository.
        const resolvedRepo = allRepos
          ? undefined
          : resolveRepoArg(repo, workspace, db, {
              persistAliases: bookkeeping,
            }).canonical;
        const searchRepos = allRepos
          ? (db.prepare("SELECT DISTINCT repo FROM memories WHERE valid_to IS NULL").all() as { repo: string }[])
              .map((row) => row.repo)
              .filter((key) => !isLegacyRepoKey(db, key))
          : undefined;

        const shownQuery = displayQuery(query);
        const tagFilter = makeTagFilter(tags, tagMatch);
        const tagFilterActive = (tags ?? []).some(
          (tag) => tag.trim().length > 0,
        );
        // With a tag filter the post-filter drops most of a `limit`-sized fetch,
        // so widen the candidate pool to avoid under-filling. Bounded: `limit`
        // is capped at 50 upstream.
        const fetchLimit = tagFilterActive ? Math.max(limit * 4, 50) : limit;

        // Narrow AND first, broadening to OR only when AND finds nothing.
        let rows: SearchRow[] = searchFts(db, query, {
          repo: resolvedRepo,
          repos: searchRepos,
          limit: fetchLimit,
        }).rows.filter(tagFilter);

        // Semantic backstop: when keyword search finds nothing but embeddings
        // are enabled, fall back to vector similarity so paraphrased queries
        // still surface relevant memories. Only runs with a known repo.
        if (rows.length === 0 && resolvedRepo && embeddingsEnabled()) {
          const semantic = vectorSearch(db, resolvedRepo, query, fetchLimit, {
            backfill: bookkeeping,
          });
          rows = semantic
            .map(({ score, ...row }) => ({
              ...row,
              rank: score,
            }))
            .filter(tagFilter);
        }

        // Last-resort fallback: surface pinned + recent for the resolved repo
        // so a complex query never returns "no memories" when the repo has
        // useful context. Only triggers when a repo is known. The tag filter is
        // threaded through fetchRepoContext so the fallback honours it too.
        let usedFallback = false;
        if (rows.length === 0 && resolvedRepo) {
          const fallback = fetchRepoContext(db, resolvedRepo, limit, undefined, {
            tags,
            tagMatch,
            // Access is recorded below, for the rows the budget delivers.
            recordAccess: false,
            backfillEmbeddings: bookkeeping,
          });
          rows = fallback.map((row) => ({ ...row, rank: 0 }));
          usedFallback = fallback.length > 0;
        }

        rows = rows.slice(0, limit);

        if (rows.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: capResponseText(
                  resolvedRepo
                    ? `No memories matched "${shownQuery}" in ${resolvedRepo}.`
                    : `No memories matched "${shownQuery}" in any repository.`,
                ),
              },
            ],
          };
        }

        const header = usedFallback
          ? `No exact match for "${shownQuery}"${resolvedRepo ? ` in ${resolvedRepo}` : ""}; showing recent + pinned context:`
          : `Search results for "${shownQuery}" ${resolvedRepo ? `in ${resolvedRepo}` : "across all repositories"}:`;
        const fitted = fitRowsToBudget(
          withDisplayNotes(rows),
          (shown) =>
            `${header}\n\n${wrapUntrusted(
              shown
                .map((row, index) => {
                  const tags = parseTags(row.tags);
                  const tagsText = tags.length > 0 ? ` | tags: ${tags.join(", ")}` : "";
                  const pinPrefix = row.pinned ? "📌 Pinned " : "";
                  return `${index + 1}. [${row.repo}] ${row.type} (${row.row_id} | legacy: ${row.id})\n${pinPrefix}${row.note}${tagsText}`;
                })
                .join("\n\n"),
            )}`,
          MCP_RESPONSE_TEXT_LIMIT,
        );
        // Search only records access on the pinned + recent fallback, as before,
        // and only for the rows actually delivered.
        if (usedFallback && bookkeeping) recordAccess(db, fitted.delivered.map((row) => row.row_id));

        return {
          content: [
            {
              type: "text",
              text: capResponseText(fitted.delivered.length > 0 ? fitted.text : `${header}\n\n${fitted.text}`),
            },
          ],
        };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown error while searching memory.";

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to search memories: ${message}`,
            },
          ],
        };
      }
    },
  );
}
