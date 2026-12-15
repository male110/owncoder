/**
 * ReAct 循环的单轮 LLM 调用。
 *
 * 从 react.ts 拆分：原 runReActLoop 内的 withRetry + chatCompletionStream 调用，
 * 含 currentTask 语义消息注入、空白响应兜底抛错（复用既有重试逻辑）、
 * 中止时保留已生成文本、失败/中止的终态封装。
 * 调用结果以显式 outcome 返回：ok 携带本轮响应与用量，exit 携带终态结果。
 */
import { chatCompletionStream, previewChatCompletionStreamRequest, writeEventLog, type ChatMessage, type ToolDef } from "@owncoder/llm";
import { withRetry } from "../model-coordinator.ts";
import { normalizeUsage, type NormalizedUsage } from "../observability.ts";
import { createRuntimeLogger } from "../../runtime-logger.ts";
import { formatCurrentTaskContext, formatIterationBudgetHint } from "./react-prompt.ts";
import { applyStreamSnapshot } from "./streaming-snapshot.ts";
import { applyRunEvent, finalizeTerminal } from "./react-finalize.ts";
import type { ReActLoopContext, ReActReturn } from "./react-loop-context.ts";

/**
 * 与 @owncoder/llm 的发送前预检（15MiB）同源按 UTF-8 字节计量，但水位更低：
 * core 不能引用 llm 包的私有常量，且协议层把消息转成 content parts 后还会膨胀。
 */
export const REQUEST_BODY_SOFT_LIMIT_BYTES = 13 * 1024 * 1024;
const TOOL_OUTPUT_FLOOR_CHARS = 2000;

export interface FitRequestBodyResult {
  messages: ChatMessage[];
  /** 被截断的工具结果条数。 */
  truncatedToolOutputs: number;
  /** 被移除的附件数。 */
  droppedAttachments: number;
  originalBytes: number;
  finalBytes: number;
}

export function requestBodyBytes(messages: ChatMessage[], tools?: ToolDef[]): number {
  return new TextEncoder().encode(JSON.stringify({ messages, tools })).length;
}

/** 保留头尾、压缩到约 1/4（不低于下限）；已无法再缩时返回 null。 */
function clipToolOutput(text: string): string | null {
  if (text.length <= TOOL_OUTPUT_FLOOR_CHARS) return null;
  const keep = Math.max(TOOL_OUTPUT_FLOOR_CHARS, Math.floor(text.length / 4));
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${text.slice(0, head)}\n…[工具输出因请求体超限被截断，原长 ${text.length} 字符]…\n${text.slice(text.length - tail)}`;
}

/**
 * 把一次调用的 messages 压到请求体软上限内（只改调用副本，不动 ctx.messages / history）。
 * 语义压缩只按估算 token 触发，而工具循环里无上限的工具输出和 base64 附件不计入 token，
 * 会让请求体在回合内涨过服务端上限；这里按真实字节兜底：
 * 1) 从最大的工具输出开始截断（保头尾）；2) 仍超限则移除附件，旧 user 先于最近一条。
 */
export function fitMessagesToRequestBody(
  messages: ChatMessage[],
  tools?: ToolDef[],
  maxBytes = REQUEST_BODY_SOFT_LIMIT_BYTES,
): FitRequestBodyResult {
  const originalBytes = requestBodyBytes(messages, tools);
  const result: FitRequestBodyResult = { messages, truncatedToolOutputs: 0, droppedAttachments: 0, originalBytes, finalBytes: originalBytes };
  let bytes = originalBytes;
  if (bytes <= maxBytes) return result;

  let next = messages;
  while (bytes > maxBytes) {
    let target = -1;
    let largest = TOOL_OUTPUT_FLOOR_CHARS;
    for (let i = 0; i < next.length; i++) {
      const content = next[i]!.content;
      if (next[i]!.role === "tool" && typeof content === "string" && content.length > largest) {
        largest = content.length;
        target = i;
      }
    }
    if (target < 0) break;
    const clipped = clipToolOutput(next[target]!.content as string)!;
    next = next.map((message, i) => (i === target ? { ...message, content: clipped } : message));
    result.truncatedToolOutputs++;
    bytes = requestBodyBytes(next, tools);
  }

  while (bytes > maxBytes) {
    let latestUser = -1;
    for (let i = 0; i < next.length; i++) if (next[i]!.role === "user") latestUser = i;
    let target = -1;
    for (let i = 0; i < next.length; i++) {
      if (next[i]!.role === "user" && next[i]!.attachments?.length && i !== latestUser) { target = i; break; }
    }
    if (target < 0) {
      if (latestUser < 0 || !next[latestUser]!.attachments?.length) break;
      target = latestUser;
    }
    const dropping = next[target]!;
    const count = dropping.attachments!.length;
    next = next.map((message, i) => (i === target
      ? { ...message, attachments: undefined, content: `[${count} 个附件因请求体超限未发送]\n${message.content ?? ""}` }
      : message));
    result.droppedAttachments += count;
    bytes = requestBodyBytes(next, tools);
  }

  result.messages = next;
  result.finalBytes = bytes;
  return result;
}

export interface CallModelOk {
  kind: "ok";
  response: Awaited<ReturnType<typeof chatCompletionStream>>;
  content: string;
  /**
   * reasoning_content 文本通道（独立于 content，不并入助手输出/历史）。
   * CHISEL_PLAN 双通道解析用（上游 controller.mjs:L323-L326 的 reasoning parts）。
   */
  reasoning: string;
  finishReason: string | null;
  responseUsage: NormalizedUsage;
}

export interface CallModelExit {
  kind: "exit";
  result: ReActReturn;
}

export type CallModelOutcome = CallModelOk | CallModelExit;

/** 执行第 i 轮 LLM 调用（含重试与空响应兜底）；exit 表示循环应终止。 */
export async function callModelForIteration(
  ctx: ReActLoopContext,
  i: number,
): Promise<CallModelOutcome> {
  const llmSpanId = ctx.tracer.startSpan(`llm_call_${i}`, "llm_call", {
    iteration: i,
    model: ctx.model.model,
  });

  // Import message tagging utilities for semantic wrapping
  const { tagCurrentTask } = await import("../message-tags.js");

  const currentTaskMsg: ChatMessage | null = ctx.currentTask
    ? {
        role: "system",
        content: tagCurrentTask(
          formatCurrentTaskContext(
            ctx.currentTask,
            ctx.opts.singleSpecTask,
            ctx.upstreamRelays?.get(ctx.currentTask.id),
          ),
        ),
      }
    : null;
  // Keep the initial system/context block contiguous for prefix caching. The
  // current task stays a system message before the user and tool conversation;
  // never move it past a non-system message or retain a previous task's turns.
  const systemPrefixLen = currentTaskMsg
    ? ctx.messages.findIndex((message) => message.role !== "system")
    : 0;
  const insertionIndex = systemPrefixLen === -1 ? ctx.messages.length : systemPrefixLen;
  const baseMessages = currentTaskMsg
    ? [...ctx.messages.slice(0, insertionIndex), currentTaskMsg, ...ctx.messages.slice(insertionIndex)]
    : ctx.messages;

  // 每轮把迭代预算告诉模型，让它自己安排剩余工具调用。
  // 计数取 termination 同源的 ctx.loopState.iteration（每个任务独立计数、
  // 任务切换时归零），与真正触发上限的判定一致；current 用 1 基展示。
  // 剩余 0（最后一轮）时 formatIterationBudgetHint 会输出强制性收尾指令
  // （本轮不得再调用工具、必须直接给出最终计划/结论），由这里原样送达，
  // 不需要额外分支。提示只拼进本次调用的 messages（追加在末尾以保住前缀
  // 缓存），不写入 ctx.messages / ctx.history，避免逐轮累加。
  const iterationHintMsg: ChatMessage = {
    role: "system",
    content: formatIterationBudgetHint(
      ctx.loopState.iteration + 1,
      ctx.terminationConfig.maxIterations,
      ctx.opts.singleSpecTask
        ? "single_spec_task"
        : ctx.opts.exploreLoop === true
          ? "explore"
          : "executor",
    ),
  };
  // 发送前按真实字节兜底：语义压缩只看估算 token，拦不住工具输出 / base64 附件撑大请求体。
  const fitted = fitMessagesToRequestBody([...baseMessages, iterationHintMsg], ctx.toolsFinal);
  let messagesForCall = fitted.messages;
  let requestPreview = await previewChatCompletionStreamRequest(ctx.model, messagesForCall, {
    tools: ctx.toolsFinal,
    thinking: ctx.thinking,
  });
  if (requestPreview.bytes > REQUEST_BODY_SOFT_LIMIT_BYTES) {
    const wireFit = fitMessagesToRequestBody(
      messagesForCall,
      ctx.toolsFinal,
      REQUEST_BODY_SOFT_LIMIT_BYTES - (requestPreview.bytes - fitted.finalBytes),
    );
    messagesForCall = wireFit.messages;
    fitted.messages = wireFit.messages;
    fitted.truncatedToolOutputs += wireFit.truncatedToolOutputs;
    fitted.droppedAttachments += wireFit.droppedAttachments;
    messagesForCall = fitted.messages;
    requestPreview = await previewChatCompletionStreamRequest(ctx.model, messagesForCall, {
      tools: ctx.toolsFinal,
      thinking: ctx.thinking,
    });
  }
  const finalRequestBytes = requestPreview.bytes;
  if (fitted.truncatedToolOutputs || fitted.droppedAttachments) {
    writeEventLog({
      category: "react_loop",
      message: "请求体超过软上限，已裁剪本次调用的工具输出/附件",
      details: { stageId: ctx.stageId, iteration: i, originalBytes: fitted.originalBytes, finalBytes: finalRequestBytes, thresholdBytes: REQUEST_BODY_SOFT_LIMIT_BYTES, truncatedToolOutputs: fitted.truncatedToolOutputs, droppedAttachments: fitted.droppedAttachments },
    });
  }

  if (finalRequestBytes > REQUEST_BODY_SOFT_LIMIT_BYTES) {
    const msg = `ReAct 请求体为 ${finalRequestBytes} 字节，超过本地安全阈值 ${REQUEST_BODY_SOFT_LIMIT_BYTES} 字节（LLM 发送上限 ${requestPreview.maxBytes} 字节）；请求未发送。请缩小工作范围，或减少工具定义/附件数据后重试。`;
    writeEventLog({
      category: "react_loop",
      message: "请求体超过本地安全阈值，已阻止发送",
      details: { stageId: ctx.stageId, iteration: i, originalBytes: fitted.originalBytes, finalBytes: finalRequestBytes, thresholdBytes: REQUEST_BODY_SOFT_LIMIT_BYTES, truncatedToolOutputs: fitted.truncatedToolOutputs, droppedAttachments: fitted.droppedAttachments },
    });
    ctx.opts.onEvent?.({ type: "error", message: msg });
    return {
      kind: "exit",
      result: finalizeTerminal(ctx, {
        lastAssistant: ctx.lastAssistant,
        aborted: false,
        blocked: true,
        blockedReason: msg,
        correctionCount: ctx.correctionCount,
      }, "failed"),
    };
  }

  if (ctx.opts.budget) {
    const modelCharge = ctx.opts.budget.charge("modelCalls");
    if (!modelCharge.ok) {
      return {
        kind: "exit",
        result: finalizeTerminal(ctx, {
          lastAssistant: ctx.lastAssistant,
          aborted: false,
          blocked: true,
          blockedReason: modelCharge.reason ?? "model-call budget exhausted",
          correctionCount: ctx.correctionCount,
        }, "failed"),
      };
    }
  }

  const logger = createRuntimeLogger("react-loop", {
    runId: ctx.opts.sessionId,
    stageId: ctx.stageId,
    iteration: i,
    taskIteration: ctx.loopState.iteration + 1,
  });
  let attemptCount = 0;
  let response: Awaited<ReturnType<typeof chatCompletionStream>>;
  let currentTurnAccumulated = "";
  try {
    const { result, retries: llmRetries } = await withRetry(
      async () => {
        const attempt = ++attemptCount;
        const requestId = `${ctx.opts.sessionId}:${ctx.stageId}:${i}:${attempt}`;
        const startedAt = Date.now();
        logger.info({
          event: "react.request",
          direction: "REQUEST",
          requestId,
          attempt,
          model: ctx.model.model,
          messageCount: messagesForCall.length,
          toolCount: ctx.toolsFinal?.length ?? 0,
          requestBytes: requestBodyBytes(messagesForCall, ctx.toolsFinal),
        }, "REQUEST");
        try {
          const r = await chatCompletionStream(ctx.model, messagesForCall, {
            tools: ctx.toolsFinal,
            signal: ctx.opts.signal,
            apiKey: ctx.opts.llmApiKey,
            purpose: `react_loop#${ctx.stageId}#${i}`,
            taskId: ctx.opts.sessionId,
            onDelta: (text: string) => { currentTurnAccumulated = applyStreamSnapshot(currentTurnAccumulated, text); ctx.opts.onEvent?.({ type: "assistant_delta", text }); },
            onThinkingDelta: (text: string) => ctx.opts.onEvent?.({ type: "thinking_delta", text }),
            // LLM 层内部重试（超时/网络/可重试 HTTP）也要让用户看到倒计时
            onRetry: (info) => ctx.opts.onEvent?.({ type: "llm_retry", ...info }),
            thinking: ctx.thinking,
          });
          // 空白响应兜底：模型既没有返回文本内容、也没有返回任何工具调用时，
          // 视为本次调用失败并主动抛错。该异常会被 withRetry 捕获，复用既有的
          // 失败重试逻辑（最多重试 llmMaxRetries 次），而不是把空回复当成正常结束。
          const firstMessage = r.choices[0]?.message;
          const hasTextContent = !!(firstMessage?.content && firstMessage.content.trim());
          const toolCallCount = firstMessage?.tool_calls?.length ?? 0;
          if (!hasTextContent && toolCallCount === 0) {
            throw new Error("LLM 返回空响应（无文本内容且无工具调用）");
          }
          logger.info({
            event: "react.response",
            direction: "RESPONSE",
            status: "success",
            requestId,
            attempt,
            durationMs: Date.now() - startedAt,
            finishReason: r.choices[0]?.finish_reason ?? null,
            contentChars: firstMessage?.content?.length ?? 0,
            toolCallCount,
            usage: r.usage,
          }, "RESPONSE");
          return r;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          logger.info({
            event: "react.response",
            direction: "RESPONSE",
            status: ctx.opts.signal?.aborted ? "cancelled" : "failed",
            requestId,
            attempt,
            durationMs: Date.now() - startedAt,
            error: message,
          }, "RESPONSE");
          throw error;
        }
      },
      { maxRetries: ctx.llmMaxRetries, baseDelay: 2000, signal: ctx.opts.signal },
      (attempt, err, delay) => {
        ctx.tracer.addEvent(llmSpanId, "retry", {
          attempt,
          error: err.message,
          delayMs: delay,
        });
        ctx.opts.onEvent?.({
          type: "llm_retry",
          attempt,
          maxRetries: ctx.llmMaxRetries,
          delayMs: delay,
          reason: err.message,
        });
      },
    );
    response = result as typeof response;
    ctx.tracer.endSpan(llmSpanId, "ok");
    applyRunEvent(ctx, {
      type: "observability",
      taskId: ctx.opts.sessionId,
      modelSamples: 1,
      retries: llmRetries > 0 ? llmRetries : 0,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    ctx.tracer.recordError(llmSpanId, msg);
    if (ctx.opts.signal?.aborted) {
      writeEventLog({
        category: "abort",
        message: `ReAct loop LLM 调用被中止 (iteration ${i})`,
        details: {
          stageId: ctx.stageId,
          iteration: i,
          accumulatedChars: currentTurnAccumulated.length,
          errorMsg: msg,
        },
      });
      // 保留中断前已生成的 assistant 文本，避免 cancel 丢失用户已看到的回复
      if (currentTurnAccumulated.trim()) {
        ctx.history.push({ role: "assistant", content: currentTurnAccumulated });
        ctx.lastAssistant = currentTurnAccumulated;
      }
      return {
        kind: "exit",
        result: finalizeTerminal(ctx, { lastAssistant: ctx.lastAssistant, aborted: true, correctionCount: ctx.correctionCount }, "interrupted"),
      };
    }
    writeEventLog({
      category: "react_loop",
      message: `ReAct loop LLM 调用失败 (iteration ${i}): ${msg}`,
      details: {
        stageId: ctx.stageId,
        iteration: i,
        error: msg,
        messagesCount: ctx.messages.length,
      },
    });
    ctx.opts.onEvent?.({ type: "error", message: msg });
    return {
      kind: "exit",
      // LLM 调用失败不是用户中止，但沿用 interrupted 终态。必须带上
      // blocked + blockedReason：子代理调度方（run-subagent）依赖这两个
      // 字段把真实原因（如 LLM HTTP 429 配额耗尽）透传给父级，否则
      // 父级只能看到"未产出报告"的误导性占位，用户无从排查。
      result: finalizeTerminal(ctx, {
        lastAssistant: ctx.lastAssistant,
        aborted: true,
        blocked: true,
        blockedReason: `LLM 调用失败：${msg}`,
        correctionCount: ctx.correctionCount,
      }, "interrupted"),
    };
  }

  const choice = response.choices[0]!.message;
  const finishReason = response.choices[0]?.finish_reason ?? null;
  const content = choice.content ?? "";
  const reasoning = choice.reasoning_content ?? "";
  const responseUsage = normalizeUsage(
    response.usage,
    messagesForCall.map((message) => String(message.content ?? "")).join("\n"),
    `${content}${choice.tool_calls ? JSON.stringify(choice.tool_calls) : ""}`,
  );
  ctx.tracer.recordTokenUsage(responseUsage.promptTokens, responseUsage.completionTokens);
  ctx.lastAssistant = content;
  return { kind: "ok", response, content, reasoning, finishReason, responseUsage };
}
