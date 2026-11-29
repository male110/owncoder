import type { ToolContext, ToolResult } from "./types.ts";
import { fail, ok, str } from "./shared.ts";
import { searchHistory } from "../loop/history-vector.ts";

const HISTORY_MIN_SCORE = 0.6;
const NEAR_DUPLICATE_THRESHOLD = 0.8;

export interface HistoryRecallOptions {
  query: string;
  beforeTurnIndex?: number;
}

export interface HistoryRecallSource {
  embedding: NonNullable<ToolContext["historyVector"]>["embedding"];
  store: NonNullable<ToolContext["historyVector"]>["store"];
  sessionId?: string;
}

function compactField(value: unknown): string {
  const text = typeof value === "string"
    ? value
    : JSON.stringify(value ?? "(none)", null, 2);
  return text;
}

/** 渲染归档的任务分解时剔除任务编号与依赖编号——任务编号不注入模型上下文。 */
function compactTaskDecomposition(value: unknown): string {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.tasks)) {
      return compactField({
        ...record,
        tasks: record.tasks.map((task) => {
          if (task && typeof task === "object") {
            const copy = { ...(task as Record<string, unknown>) };
            delete copy.id;
            delete copy.dependsOn;
            return copy;
          }
          return task;
        }),
      });
    }
  }
  return compactField(value);
}

/**
 * Shared boundary implementation. Callers choose the boundary; this function
 * owns validation, vector retrieval, relevance filtering, and formatting.
 */
export async function recallHistoryBefore(
  source: HistoryRecallSource,
  options: HistoryRecallOptions,
): Promise<ToolResult> {
  const text = options.query.trim();
  if (!text) return fail("query must not be empty");
  if (!source.sessionId) return ok("No searchable session history is available.");

  let hits = (await searchHistory(
    source.embedding,
    source.store,
    text,
    source.sessionId,
    1000,
    options.beforeTurnIndex,
  ))
    .filter((hit) => hit.score >= HISTORY_MIN_SCORE);

  if (hits.length === 0) {
    return ok("No relevant history found (minimum relevance: 60%).");
  }

  // Deduplicate near-duplicate high-similarity hits: keep only the newest
  const deduped: typeof hits = [];
  
  for (const hit of hits) {
    const contentHash = hashContent(hit.content);
    
    // Check if we've seen a highly similar hit
    let isDuplicate = false;
    for (const prev of deduped) {
      if (hit.score >= NEAR_DUPLICATE_THRESHOLD && prev.score >= NEAR_DUPLICATE_THRESHOLD) {
        const prevHash = hashContent(prev.content);
        if (contentHash === prevHash) {
          // Same content, keep the newer one (higher turnIndex)
          if ((hit.turnIndex ?? 0) > (prev.turnIndex ?? 0)) {
            // Replace old with new
            const idx = deduped.indexOf(prev);
            deduped.splice(idx, 1);
            deduped.push(hit);
          }
          isDuplicate = true;
          break;
        }
      }
    }
    
    if (!isDuplicate) {
      deduped.push(hit);
    }
  }

  hits = deduped;

  const output = hits.map((hit, index) => {
    type ArchivedRound = {
      userInput?: unknown;
      taskDecomposition?: unknown;
      llmReport?: unknown;
      evidence?: unknown;
      toolCalls?: unknown;
    };
    let round: ArchivedRound | null = null;
    try {
      const parsed: unknown = JSON.parse(hit.content);
      if (parsed && typeof parsed === "object") round = parsed as ArchivedRound;
    } catch {
      // Older archived chunks are plain text; keep them as the user-input field.
    }
    return [
    `## Match ${index + 1}`,
    `User input:\n${compactField(round?.userInput ?? hit.content)}`,
    `Task decomposition:\n${compactTaskDecomposition(round?.taskDecomposition)}`,
    `LLM report:\n${compactField(round?.llmReport)}`,
    `Evidence:\n${compactField(round?.evidence)}`,
    `Tool calls:\n${compactField(round?.toolCalls)}`,
  ].join("\n");
  }).join("\n\n");

  return ok(output);
}

function hashContent(content: string): string {
  // Simple hash for deduplication - extract userInput and taskDecomposition
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object") {
      const key = JSON.stringify({
        userInput: parsed.userInput,
        taskDecomposition: parsed.taskDecomposition,
      });
      return key;
    }
  } catch {
    // Fall back to content itself
  }
  return content;
}

/** Ordinary recall delegates to the shared boundary implementation. */
export async function recallHistory(ctx: ToolContext, options: HistoryRecallOptions): Promise<ToolResult> {
  if (!ctx.historyVector) return ok("No searchable session history is available.");
  return recallHistoryBefore(ctx.historyVector && {
    ...ctx.historyVector,
    sessionId: ctx.sessionId,
  }, options);
}

export async function toolRecallHistory(
  ctx: ToolContext,
  query: string,
  beforeTurnIndex?: number,
): Promise<ToolResult> {
  if (!ctx.historyVector) return ok("No searchable session history is available.");
  return recallHistoryBefore(
    { ...ctx.historyVector, sessionId: ctx.sessionId },
    { query, beforeTurnIndex },
  );
}

export function historyRecallQuery(args: Record<string, unknown>): string {
  return str(args.query ?? args.keyword);
}

export function historyRecallBeforeTurn(args: Record<string, unknown>): number | undefined {
  const value = Number(args.beforeTurnIndex);
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
}
