import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { recordAccess } from "../lib/access.js";
import { fetchRepoContextWithRefs, formatContext } from "../lib/context.js";
import { capResponseText, displayQuery, fitRowsToBudget, MCP_RESPONSE_TEXT_LIMIT, withDisplayNotes } from "../lib/note-limits.js";
import {
  createContextTraceStats,
  createDecisionTraceRecorder,
  type DecisionTraceRecorder,
} from "../lib/decision-traces.js";
import { findUnverifiedFileRefs } from "../lib/file-refs.js";
import { legacyNoticeFor } from "../lib/legacy.js";
import { resolveRepo, resolveRepoArg } from "../lib/repo.js";
import { fetchSourceAgents } from "../lib/source-agent.js";
import { takeUpdateNotice } from "../lib/update-notice.js";
import { getWorkspaceRoot } from "../lib/workspace.js";
import {
  policyAllowsBookkeeping,
  resolveWritePolicy,
} from "../lib/write-policy.js";

const getContextInputSchema = {
  repo: z.string().trim().min(1).optional(),
  query: z.string().trim().min(1).optional(),
  limit: z.number().int().positive().max(50).default(8),
  format: z.enum(["text", "markdown"]).default("text"),
  tags: z.array(z.string().trim().min(1)).optional(),
  tagMatch: z.enum(["and", "or"]).default("or"),
};

export function registerGetContextTool(server: McpServer): void {
  server.registerTool(
    "get_context",
    {
      description:
        "Load durable repo context before answering or starting work. Call this at the start of a session, before non-trivial changes, and whenever the user asks about this repo's conventions, earlier decisions, known bugs, or prior work. Returns pinned memories first, then recent ones, then FTS matches when a query is provided. Optionally restrict to memories carrying given tags (tagMatch 'or' keeps any, 'and' requires all). Default limit is tuned for direct injection into an LLM system prompt. Use format='markdown' for a PR-ready brief.",
      inputSchema: getContextInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ repo, query, limit, format, tags, tagMatch }) => {
      let trace: DecisionTraceRecorder | undefined;
      const traceStarted = Date.now();
      try {
        const db = getDb();
        const workspace = getWorkspaceRoot();
        const policy = resolveWritePolicy(workspace);
        const bookkeeping = policyAllowsBookkeeping(policy);
        const resolved = resolveRepoArg(repo, workspace, db, {
          persistAliases: bookkeeping,
        });
        // Explicit cross-repository reads stay untraced: the workspace opt-in
        // must never misattribute the target repository's trace or persist its
        // stable memory ids under the workspace repository id.
        const workspaceCanonical =
          repo === undefined
            ? resolved.canonical
            : resolveRepo(workspace, db, { persistAliases: false }).canonical;
        trace =
          resolved.canonical === workspaceCanonical
            ? createDecisionTraceRecorder({ cwd: workspace })
            : undefined;
        const ctxTrace = trace ? createContextTraceStats() : undefined;
        const { rows, staleRefs } = fetchRepoContextWithRefs(db, resolved.canonical, limit, query, {
          tags,
          tagMatch,
          cwd: workspace,
          // Access is recorded below, for the memories the budget delivers.
          recordAccess: false,
          backfillEmbeddings: bookkeeping,
          trace: ctxTrace,
        });
        // Paths a note named that git could not resolve: named, never checked.
        // Reported apart from drift so the two are not read as the same thing.
        const unverifiedRefs = findUnverifiedFileRefs(
          db,
          rows.map((row) => row.row_id),
        );
        const shownQuery = displayQuery(query);
        const sourceAgents = fetchSourceAgents(
          db,
          rows.map((row) => row.row_id),
        );
        // Notices are built first so their length, plus the "\n\n" separator,
        // is reserved before rows are fitted. The fitted text (header, rows,
        // omission line) then leaves room for them, and the final guard never
        // has to cut a delivered memory or its staleness warning.
        // Shown once per upgrade across every client and pane, never again.
        const upgradeNotice = takeUpdateNotice();
        // Count-only pointer to older rows saved under a key an earlier release
        // used for this repository (host-less remote path or folder name).
        // Never includes note text, and only for the workspace repository.
        const legacyNotice =
          repo === undefined && rows.length === 0 && resolved.legacyKey !== undefined
            ? legacyNoticeFor(db, { canonical: resolved.canonical, legacyKey: resolved.legacyKey, folder: resolved.folder })
            : null;
        const notice = [legacyNotice, upgradeNotice].filter(Boolean).join("\n\n") || null;
        const reserve = notice ? Math.min(notice.length + 2, MCP_RESPONSE_TEXT_LIMIT) : 0;
        const fitted = fitRowsToBudget(
          withDisplayNotes(rows),
          (shown) => formatContext(shown, { repo: resolved.canonical, query: shownQuery, format, staleRefs, unverifiedRefs, sourceAgents }),
          MCP_RESPONSE_TEXT_LIMIT - reserve,
        );
        const text =
          rows.length === 0
            ? formatContext(rows, { repo: resolved.canonical, query: shownQuery, format })
            : fitted.text;
        if (bookkeeping) recordAccess(db, fitted.delivered.map((row) => row.row_id));

        if (trace) {
          const selectedIds = rows.map((row) => row.id);
          const sent = fitted.delivered.length > 0;
          trace.record({
            kind: "recall",
            stage: "get_context",
            outcome: sent ? "emitted" : rows.length === 0 ? "no_candidates" : "not_emitted",
            reason: sent
              ? undefined
              : rows.length === 0
                ? ctxTrace && ctxTrace.rejectedIds.length > 0
                  ? "all_rejected"
                  : "no_candidates"
                : "bounded_empty",
            client: "mcp",
            event: "get_context",
            latencyMs: Date.now() - traceStarted,
            counts: {
              ...(ctxTrace?.sourceCounts ?? {}),
              candidates: ctxTrace?.candidateCount ?? rows.length,
              result_count: rows.length,
              emitted: fitted.delivered.length,
              truncated: fitted.omitted > 0 ? 1 : 0,
              limit,
              query: ctxTrace?.query ? 1 : 0,
              search_only: ctxTrace?.searchOnly ? 1 : 0,
              tag_filter: ctxTrace?.tagFilter ? 1 : 0,
              tags: tags?.length ?? 0,
              tag_match_and: tagMatch === "and" ? 1 : 0,
              retrieval_latency_ms: ctxTrace?.latencyMs ?? 0,
            },
            selectedIds,
            emittedIds: sent ? fitted.delivered.map((row) => row.id) : [],
            rejectedIds: ctxTrace?.rejectedIds,
            rejectionReasons: ctxTrace?.rejectionReasons,
            delivery: {
              status: sent ? "emitted_unverified" : "not_emitted",
              clientDeliveryObserved: false,
            },
          });
        }

        return {
          content: [
            {
              type: "text",
              // Rows already leave room for the notice; the guard only bounds
              // the no-row branches (empty-result text plus notice).
              text: capResponseText(notice ? `${text}\n\n${notice}` : text),
            },
          ],
        };
      } catch (error) {
        try {
          trace?.record({
            kind: "recall",
            stage: "get_context",
            outcome: "tool_error",
            reason: "tool_error",
            client: "mcp",
            event: "get_context",
            latencyMs: Date.now() - traceStarted,
            delivery: { status: "not_applicable", clientDeliveryObserved: false },
          });
        } catch {
          // Diagnostics must never interfere with the tool error response.
        }
        const message =
          error instanceof Error ? error.message : "Unknown error while fetching context.";
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to fetch context: ${message}`,
            },
          ],
        };
      }
    },
  );
}
