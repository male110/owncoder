/**
 * StageHandler implementations for each pipeline node type (T8).
 *
 * Each handler owns one node type's behavior. The PipelineScheduler (T9) walks
 * the pipeline in graph order and dispatches to the matching handler via the
 * STAGE_HANDLERS registry. This replaces the hardcoded pre-loop processing and
 * the midStages switch in loop.ts — node position now truly determines execution
 * order.
 *
 * Behavior is extracted verbatim from the former loop.ts inline code so the
 * builtin pipeline produces identical results.
 */

import {
  assertLlmAuth,
  chatCompletionStream,
  writeEventLog,
  type ChatMessage,
} from "@owncoder/llm";
import type { PipelineNode } from "@owncoder/settings";
import { buildInitialContext } from "../context.ts";
import { emitStage } from "../stages.ts";
import { normalizeUsage } from "../../observability.ts";
import type { StageHandler, SchedulerContext } from "./types.ts";
import { pushCurrentUserMessageOnce } from "./history.ts";
import { taskDecomposeHandler, buildDecomposeContext } from "./task-decompose.ts";
import { applyStreamSnapshot } from "../streaming-snapshot.ts";
import { exploreToolsHandler, executeToolsHandler } from "./tools.ts";
import { verifyHandler, postVerifyHandler } from "./verify.ts";

// ── Re-exports ──────────────────────────────────────────────────────

export type {
  SchedulerState,
  SchedulerContext,
  StageHandlerContext,
  StageHandler,
} from "./types.ts";

export {
  computeHistoryLimits,

  pushHistoryBlockToMessages,
  pushCurrentUserMessageOnce,
} from "./history.ts";

export { runAgentPlanner } from "./planner.ts";

export {
  parseDecomposeAnswer,
  runTaskDecompose,
  taskDecomposeHandler,
  extractStructuredHistory,
  buildFallbackRawDecompose,
} from "./task-decompose.ts";

export {
  exploreToolsHandler,
  executeToolsHandler,
} from "./tools.ts";

export {
  runPostVerify,
  sealPostVerifyFailure,
  verifyHandler,
  postVerifyHandler,
} from "./verify.ts";

// ── Shared Helper Functions ────────────────────────────────────────

/**
 * Push the current user message (+ optional packed decompose context) into `messages`.
 * 执行上下文由任务分解结果提供；模型调用前统一注入一次。
 */
export async function injectHistoryAndUserMessage(ctx: SchedulerContext): Promise<void> {
  // 幂等性检查：如果已注入，直接返回（task_decompose 阶段可能已调用）
  if (ctx.state.userMessageInjected) {
    return;
  }

  const { opts, messages, history, state } = ctx;
  const { tagUserInput } = await import("../../message-tags.js");
  const outboundUserMessage = opts.userMessage;
  const currentAttachments = (opts.attachments ?? [])
    .filter((attachment, index, all) => all.findIndex((item) => item.url === attachment.url) === index);

  let recentFileHints = "";
  if (opts.sessionId) {
    const { loadRecentRounds, formatRecentFileHints } = await import("../../../turn-rounds.ts");
    const rounds = await loadRecentRounds(opts.workspaceRoot, opts.sessionId, 5);
    recentFileHints = formatRecentFileHints(rounds);
  }

  // 历史与 tasks 同级（顶层 relevantHistory）；分解未覆盖时退到 turn 任务级。
  const relevantHistory = state.turnInformationTask?.relevantHistory
    ?? state.rawDecompose?.relevantHistory;

  const packedHistory = relevantHistory?.trim() ?? "";
  if (packedHistory) {
    const contextLines: string[] = [
      outboundUserMessage,
      ``,
      `## 可复用历史信息（来自分解阶段，勿重复读取；可含文件及其它相关内容）`,
      ``,
      packedHistory,
    ];

    if (recentFileHints) {
      contextLines.push(``, recentFileHints);
    }

    messages.push({
      role: "user",
      content: tagUserInput(contextLines.join("\n")),
      attachments: currentAttachments,
    });

    writeEventLog({
      category: "other",
      message: "使用任务分解带回的可复用历史，跳过完整历史注入",
      details: {
        historyChars: packedHistory.length,
        source: state.turnInformationTask?.relevantHistory ? "turn_task" : "shared",
      },
    });
  } else if (opts.mode === "spec") {
    // plan 模式不经过任务分解节点，无法像 agent 模式那样由分解 LLM 消化历史。
    // 这里复用任务分解阶段的历史处理逻辑（持久化轮次优先 → 预算触发语义压缩 →
    // 启发式回退，工具结果不注入），把此前轮次作为只读背景放在当前请求之前。
    // 仅作用于 plan 模式；agent 模式历史已由分解阶段消化，不在此重复注入。
    const historyBlock = (
      await buildDecomposeContext(opts, ctx.budgets, messages.map((message) => String(message.content ?? "")).join("\n") + opts.userMessage, { historyOnly: true, model: ctx.model })
    ).trim();
    if (historyBlock) {
      const { tagConversationHistory } = await import("../../message-tags.js");
      messages.push({ role: "user", content: tagConversationHistory(historyBlock) });
      writeEventLog({
        category: "other",
        message: "plan 模式复用任务分解历史处理，注入此前轮次对话",
        details: {
          historyChars: historyBlock.length,
          historyTurns: opts.history.length,
        },
      });
    }

    messages.push({
      role: "user",
      content: tagUserInput(
        recentFileHints
          ? `${outboundUserMessage}\n\n${recentFileHints}`
          : `${outboundUserMessage}`,
      ),
      attachments: currentAttachments,
    });

    writeEventLog({
      category: "other",
      message: "plan 模式注入历史后的当前用户消息",
      details: {
        historyTurns: opts.history.length,
        injectedHistory: historyBlock.length > 0,
      },
    });
  } else {
    // agent 模式：即使没有可复用历史，也不再召回/过滤历史；只注入当前用户消息
    messages.push({
      role: "user",
      content: tagUserInput(
        recentFileHints
          ? `${outboundUserMessage}\n\n${recentFileHints}`
          : `${outboundUserMessage}`,
      ),
      attachments: currentAttachments,
    });

    writeEventLog({
      category: "other",
      message: "无分解可复用历史，仅注入当前用户消息（不召回历史）",
      details: {
        historyTurns: opts.history.length,
      },
    });
  }

  pushCurrentUserMessageOnce(history, ctx.originalUserMessage ?? outboundUserMessage, currentAttachments);
}

/**
 * Plain LLM completion (no tool loop). Used when the pipeline has no
 * explore/execute node. Extracted from former loop.ts Path A.
 */
export async function doPlainCompletion(ctx: SchedulerContext): Promise<string> {
  const { opts, model, messages, history, tracer } = ctx;
  assertLlmAuth(model, opts.llmApiKey);
  let accumulated = "";
  // Call-only copy: append the Markdown output contract without mutating the
  // persisted message history.
  const callMessages: ChatMessage[] = [
    ...messages,
    {
      role: "system",
      content: "## Output format\nWrite your response in Markdown — use headings, bullet/numbered lists, bold emphasis and code fences where appropriate. Markdown is only the presentation format; the answer itself must stay complete.",
    },
  ];
  try {
    const spanId = tracer.startSpan("plain_completion", "llm_call");
    const response = await chatCompletionStream(model, callMessages, {
      signal: opts.signal,
      apiKey: opts.llmApiKey,
      purpose: "plain_completion",
      taskId: opts.sessionId,
      onDelta: (text: string) => { accumulated = applyStreamSnapshot(accumulated, text); opts.onEvent?.({ type: "assistant_delta", text }); },
      onThinkingDelta: (text: string) => opts.onEvent?.({ type: "thinking_delta", text }),
      onRetry: (info) => opts.onEvent?.({ type: "llm_retry", ...info }),
      thinking: { effort: opts.workflow.thinking?.defaultEffort },
    });
    tracer.endSpan(spanId, "ok");
    const content = response.choices[0]!.message.content ?? "";
    const usage = normalizeUsage(
      response.usage,
      callMessages.map((message) => String(message.content ?? "")).join("\n"),
      content,
    );
    tracer.recordTokenUsage(usage.promptTokens, usage.completionTokens);
    if (content.trim()) history.push({ role: "assistant", content });
    return content;
  } catch (e) {
    if (opts.signal?.aborted) {
      ctx.state.aborted = true;
      writeEventLog({
        category: "abort",
        message: `doPlainCompletion 中止 (signal aborted)`,
        details: {
          sessionId: opts.sessionId,
          accumulatedChars: accumulated.length,
          error: e instanceof Error ? e.message : String(e),
        },
      });
      // 保留中断前已生成的 assistant 文本，避免 cancel 丢失用户已看到的回复
      if (accumulated.trim()) history.push({ role: "assistant", content: accumulated });
      return accumulated;
    }
    const msg = e instanceof Error ? e.message : String(e);
    writeEventLog({
      category: "stage_error",
      message: `doPlainCompletion LLM 调用失败: ${msg}`,
      details: {
        sessionId: opts.sessionId,
        error: msg,
        stack: e instanceof Error ? e.stack : undefined,
      },
    });
    opts.onEvent?.({ type: "error", message: msg });
    return "";
  }
}

// ── Additional Handlers ─────────────────────────────────────────────

/** 收集回合快照中的项目信息，以及记忆、技术栈、项目规模和定位线索。 */
const contextGatherHandler: StageHandler = {
  async run(ctx) {
    const { opts, memory, budgets, messages, state, node, anchorsNode } = ctx;
    const result = await buildInitialContext({
      opts,
      memory,
      budgets,
      systemPrompt: messages[0]?.content ?? "",
      contextNode: node,
      anchorsNode,
      messages,
    });
    state.budgetUsed = result.budgetUsed;
    state.contextControl = result.contextControl;
    state.fixedSegments = result.fixedSegments;
    state.tokenBudget = result.tokenBudget;
    const snapshot = opts.projectInformationSnapshot;
    ctx.toolCtx.visibleProjectInformationIndex = result.projectInformationShown && snapshot?.status === "available"
      ? snapshot.visibleIndex
      : undefined;
    memory.working.contextBudget = { used: result.budgetUsed, total: budgets.total };
  },
};

/** present_changes: mark for Keep/Undo review UI. */
const presentChangesHandler: StageHandler = {
  async run(ctx) {
    const { opts, node } = ctx;
    emitStage(opts.onEvent, "start", node);
    emitStage(opts.onEvent, "done", node);
  },
};

// ── Handler Registry ───────────────────────────────────────────────

// history_compact、document_intent_router 和 agent_intent_router 已移除：
// the nodes are gone, and an unmapped type is skipped by the scheduler, so a
// saved pipeline still holding one degrades to a no-op until the migrator drops
// it rather than throwing.
export const STAGE_HANDLERS: ReadonlyMap<string, StageHandler> = new Map([
  ["context_gather", contextGatherHandler],
  ["task_decompose", taskDecomposeHandler],
  ["explore_tools", exploreToolsHandler],
  ["execute_tools", executeToolsHandler],
  ["verify", verifyHandler],
  ["post_verify", postVerifyHandler],
  ["present_changes", presentChangesHandler],
]);

/** Node types that trigger a model call (need user message in `messages` first). */
const MODEL_CALLING_TYPES = new Set(["explore_tools", "execute_tools"]);

/** Node types that run after the model call. */
const POST_MODEL_TYPES = new Set(["verify", "post_verify", "present_changes"]);

export function isModelCallingStage(node: PipelineNode): boolean {
  return MODEL_CALLING_TYPES.has(node.type);
}

export function isPostModelStage(node: PipelineNode): boolean {
  return POST_MODEL_TYPES.has(node.type);
}
