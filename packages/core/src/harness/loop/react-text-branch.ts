/**
 * ReAct 循环的纯文本响应分支。
 *
 * 从 react.ts 拆分：原 runReActLoop 内 `calls.length === 0` 的分支，
 * 含弱模型 nudge 注入（允许工具执行后的纯文本继续探索）、
 * 任务推进（task advance：报告保留、上下文隔离、状态切换）与最终文本退出。
 * 返回 continue 表示继续下一轮迭代，return 表示循环应终止。
 */
import { writeEventLog } from "@owncoder/llm";
import { logReasoningStep, selectNextStep } from "../agent-reasoning.ts";
import { selectNextPendingTask, type TaskFailureKind } from "../../plans.ts";
import { resetOutputTrackingForNewTask, updateStateAfterResponse } from "./termination.ts";
import { forcedFinalReportWithStatus } from "./react-forced-report.ts";
import { looksLikeContinuationIntent, shouldInjectPostToolTextNudge } from "./continuation-intent.ts";
import { isExplorationComplete } from "./react-steps.ts";
import { attributeVerificationFailure, classifyFailureReport, isolateMessagesForNextTask } from "./task-reports.ts";
import { buildUpstreamRelay } from "./upstream-relay.ts";
import { lastAssistantSummaryFromHistory } from "./react-prompt.ts";
import {
  activeInformationTask,
  exitNoPendingTasks,
  finalizeSuccess,
  finalizeTerminal,
  persistTaskUpdate,
  syncLoopTask,
} from "./react-finalize.ts";
import type { NormalizedUsage } from "../observability.ts";
import type { ReActLoopContext, ReActReturn } from "./react-loop-context.ts";
import { SPEC_TASK_REPORT_REQUIRED } from "./single-spec-task.ts";

/** 工具执行后纯文本 nudge 的最大注入次数（一旦消耗不回退）。 */
const maxPostToolTextNudges = 2;
const maxTextToolNudges = 2;

function missingToolParameters(parameters: Record<string, unknown>): string[] {
  const properties = parameters.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
  return Array.isArray(parameters.required)
    ? parameters.required.filter((name): name is string => typeof name === "string")
    : [];
}

function textToolInstruction(ctx: ReActLoopContext): string {
  const available = ctx.toolsFinal.filter((tool) =>
    !ctx.opts.allowedTools || ctx.opts.allowedTools.includes(tool.function.name));
  const list = available.map((tool) => {
    const required = missingToolParameters(tool.function.parameters);
    return `- ${tool.function.name}: ${tool.function.description}; required parameters: ${required.join(", ") || "none"}`;
  }).join("\n");
  const example = available[0]!;
  const args = Object.fromEntries(missingToolParameters(example.function.parameters).map((key) => [key, "<value>"]));
  return `This task requires tool evidence, but your last response contained no executable tool call.\n` +
    `Available tools (use only these):\n${list}\n` +
    `To call a tool using text, output exactly: <tool_call name="${example.function.name}">${JSON.stringify(args)}</tool_call>\n` +
    `Replace placeholder values with real arguments. Do not describe a tool call in prose.`;
}

function partialExploreReport(text: string): string {
  const sections = /^\s*Searched\s*:?\s*\r?\n[\s\S]*?^\s*Findings\s*:?\s*\r?\n[\s\S]*?^\s*Gaps\s*:?\s*\r?\n[\s\S]+/im;
  const valid = sections.test(text) && /no (?:tools?|search|files?)\b/i.test(text)
    && /no verified findings/i.test(text) && !/\b(?:read|searched|found)\s+(?:the\s+)?(?:file|code|repository)\b/i.test(text);
  return `[Explore partial result: no tools were executed; findings are unverified]\n\n` +
    (valid ? text : `Searched\n- None (no tool calls were executed).\n\nFindings\n- No verified findings.\n\nGaps\n- The requested investigation was not performed.`);
}

export type TextBranchOutcome =
  | { kind: "continue" }
  | { kind: "return"; result: ReActReturn };

/** 无工具调用的纯文本响应：reflect 并结束，或按协议继续循环。 */
export async function handleTextResponse(
  ctx: ReActLoopContext,
  i: number,
  content: string,
  finishReason: string | null,
  responseUsage: NormalizedUsage,
): Promise<TextBranchOutcome> {
  // 弱模型容错：本轮为纯文本响应。先保留上一轮是否执行过工具的信息供 nudge
  // 判断，随即清除 flag——nudge 只给一次额外机会，连续两轮纯文本则尊重其结束意图。
  const toolsRanLastIter = ctx.prevIterHadToolCalls;
  ctx.prevIterHadToolCalls = false;
  // 文档已交付 → 直接返回等待用户确认
  if (!content.trim() && ctx.documentDelivered) {
    const fallback = ctx.lastAssistant || lastAssistantSummaryFromHistory(ctx.history) || `Document ${ctx.deliveredDocName} has been generated. Awaiting your confirmation before continuing.`;
    return {
      kind: "return",
      result: finalizeSuccess(ctx, { lastAssistant: fallback, aborted: false, awaitingUserConfirmation: true, correctionCount: ctx.correctionCount }),
    };
  }

  // ── Assistant-style: finish_reason as primary loop control signal ──
  // "length" → response was truncated by token limit; the model may have
  // been mid-generation (possibly mid tool-call). Force continuation so
  // the model can resume from where it left off.
  if (finishReason === "length") {
    logReasoningStep(ctx.reasoningTrace, {
      type: "observation",
      content: "Model response truncated (finish_reason=length), continuing loop",
      timestamp: Date.now(),
    });
    if (content.trim()) {
      updateStateAfterResponse(ctx.loopState, {
        content,
        toolCalls: [],
        finishReason,
        tokens: responseUsage.totalTokens,
        cost: (responseUsage.promptTokens / 1000) * 0.002 + (responseUsage.completionTokens / 1000) * 0.01,
      });
      ctx.history.push({ role: "assistant", content });
    }
    return { kind: "continue" };
  }

  if (ctx.opts.singleSpecTask) {
    const lastAssistant = [content.trim(), SPEC_TASK_REPORT_REQUIRED].filter(Boolean).join("\n\n");
    ctx.history.push({ role: "assistant", content: lastAssistant });
    ctx.opts.onEvent?.({ type: "assistant_delta", text: content.trim() ? `\n\n${SPEC_TASK_REPORT_REQUIRED}` : SPEC_TASK_REPORT_REQUIRED });
    return {
      kind: "return",
      result: finalizeTerminal(ctx, {
        lastAssistant, aborted: false, blocked: true, blockedReason: SPEC_TASK_REPORT_REQUIRED,
        correctionCount: ctx.correctionCount,
      }, "failed"),
    };
  }

  // 弱模型：LLM 本轮只回纯文本（无 tool_calls）时，仅在探索未完成时 nudge（上限 maxPostToolTextNudges）。
  // 三条件：allowlist 小模型（loopNudgeEnabled）+ LLM 纯文本（本分支）+ 探索未完成。
  const nudgeInfoTask = activeInformationTask(ctx);
  const hasPendingExploration =
    !!nudgeInfoTask &&
    !isExplorationComplete(nudgeInfoTask);
  if (
    ctx.loopNudgeEnabled &&
    !ctx.taskDriven &&
    toolsRanLastIter &&
    hasPendingExploration &&
    content.trim() &&
    !ctx.documentDelivered &&
    !ctx.handoffRequested &&
    ctx.postToolTextNudgeCount < maxPostToolTextNudges &&
    shouldInjectPostToolTextNudge(content, false)
  ) {
    ctx.postToolTextNudgeCount++;
    writeEventLog({
      category: "react_loop",
      message: `ReAct loop: 工具执行后模型返回纯文本，注入 nudge 引导继续 (iteration ${i}, nudge ${ctx.postToolTextNudgeCount}/${maxPostToolTextNudges})`,
      details: {
        stageId: ctx.stageId,
        iteration: i,
        finishReason,
        content: content.slice(0, 200),
        explorationComplete: false,
        hasPendingExploration,
        postToolTextNudgeCount: ctx.postToolTextNudgeCount,
      },
    });
    logReasoningStep(ctx.reasoningTrace, {
      type: "observation",
      content: `Model returned text-only response after tool execution (finish_reason=${finishReason ?? "unknown"}, nudge ${ctx.postToolTextNudgeCount}/${maxPostToolTextNudges}), injecting nudge to encourage continuation`,
      timestamp: Date.now(),
    });
    updateStateAfterResponse(ctx.loopState, {
      content,
      toolCalls: [],
      finishReason: finishReason ?? "stop",
      tokens: responseUsage.totalTokens,
      cost: (responseUsage.promptTokens / 1000) * 0.002 + (responseUsage.completionTokens / 1000) * 0.01,
    });
    ctx.history.push({ role: "assistant", content });
    ctx.messages.push({
      role: "system",
      content:
        "You just executed a tool and described the result, but the task is not yet complete. " +
        "Continue the work: call the next tool needed to make progress (e.g. read another file, " +
        "apply an edit, run a check), or if the task is genuinely done, state your final conclusion clearly. " +
        "Do not stop after a single tool call unless the entire task is finished.",
    });
    return { kind: "continue" };
  }

  const noToolEvidence = ctx.loopState.toolCallHistory.length === 0;
  const needsTool = noToolEvidence && !ctx.documentDelivered && !ctx.handoffRequested
    && (ctx.opts.exploreLoop === true || (ctx.taskDriven && !!ctx.currentTask
      && (ctx.textToolNudgeCount > 0 || looksLikeContinuationIntent(content))));
  const allowed = ctx.toolsFinal.filter((tool) =>
    !ctx.opts.allowedTools || ctx.opts.allowedTools.includes(tool.function.name));
  if (needsTool && !(ctx.opts.signal ?? ctx.toolCtx.signal)?.aborted) {
    const canNudge = allowed.length > 0 && ctx.textToolNudgeCount < maxTextToolNudges
      && i + 1 < ctx.terminationConfig.maxIterations
      && ctx.loopState.totalToolCalls < ctx.terminationConfig.maxTotalToolCalls;
    if (canNudge) {
      ctx.textToolNudgeCount++;
      updateStateAfterResponse(ctx.loopState, {
        content, toolCalls: [], finishReason: finishReason ?? "stop",
        tokens: responseUsage.totalTokens,
        cost: (responseUsage.promptTokens / 1000) * 0.002 + (responseUsage.completionTokens / 1000) * 0.01,
      });
      if (content.trim()) ctx.history.push({ role: "assistant", content });
      ctx.messages.push({ role: "system", content: textToolInstruction(ctx) });
      return { kind: "continue" };
    }
    // 引导无效时只尝试一次无工具总结；原始纯文本不能充当已验证调查。
    if (ctx.opts.exploreLoop !== true) {
      ctx.history.push({ role: "assistant", content });
      return { kind: "return", result: finalizeTerminal(ctx, {
        lastAssistant: content, aborted: false, blocked: true,
        blockedReason: "No tool call was made after text-tool guidance", correctionCount: ctx.correctionCount,
      }, "failed") };
    }
    ctx.lastAssistant = content;
    const forced = await forcedFinalReportWithStatus(ctx, "no tool evidence",
      "Return exactly three sections: Searched, Findings, Gaps. State that no tools or searches were executed and there are no verified findings. Do not invent files, searches or results.");
    if ((ctx.opts.signal ?? ctx.toolCtx.signal)?.aborted) {
      return { kind: "return", result: finalizeTerminal(ctx, {
        lastAssistant: content, aborted: true, correctionCount: ctx.correctionCount,
      }, "interrupted") };
    }
    const report = partialExploreReport(forced.fromModel ? forced.text : "");
    ctx.history.push({ role: "assistant", content: report });
    return { kind: "return", result: finalizeTerminal(ctx, {
      lastAssistant: report, aborted: false, blocked: true,
      blockedReason: "Explore produced no tool evidence", correctionCount: ctx.correctionCount,
    }, "failed") };
  }

  // 任务驱动路径：纯文本报告即当前任务的终态判定。
  if (ctx.taskDriven && ctx.currentTask && content.trim()) {
    updateStateAfterResponse(ctx.loopState, {
      content,
      toolCalls: [],
      finishReason: finishReason ?? "stop",
      tokens: responseUsage.totalTokens,
      cost: (responseUsage.promptTokens / 1000) * 0.002 + (responseUsage.completionTokens / 1000) * 0.01,
    });
    ctx.history.push({ role: "assistant", content });
    // 仅实现/验证类任务做失败文本分类；无 kind 的纯回复/解释任务直接完成，
    // 避免解释失败文案的回答本身因出现「失败/未完成」等字样被误判为 failed。
    const failureKind = ctx.currentTask.kind === "implementation" || ctx.currentTask.kind === "verification"
      ? classifyFailureReport(content)
      : undefined;
    return advanceTask(ctx, { status: failureKind ? "failed" : "completed", report: content, failureKind });
  }

  if (content.trim()) {
    // 纯文本退出也必须更新 loopState，否则相似度 / 连续纯文本计数
    // 永远停在上一轮工具调用，中文近重复报告无法被第二层抓住。
    updateStateAfterResponse(ctx.loopState, {
      content,
      toolCalls: [],
      finishReason: finishReason ?? "stop",
      tokens: responseUsage.totalTokens,
      cost: (responseUsage.promptTokens / 1000) * 0.002 + (responseUsage.completionTokens / 1000) * 0.01,
    });
    // 近重复最终报告：仅当 history 末条已是助手文本时才跳过，
    // 避免「上一轮是工具调用、文本从未入史」时两份都丢。
    const lastHist = ctx.history[ctx.history.length - 1];
    const lastAlreadyHasReport =
      lastHist?.role === "assistant" && Boolean(lastHist.content?.trim());
    if (!(ctx.loopState.consecutiveSimilarOutputs >= 1 && lastAlreadyHasReport)) {
      ctx.history.push({ role: "assistant", content });
    }

  }
  logReasoningStep(ctx.reasoningTrace, {
    type: "observation",
    content: "Model returned a text response (no tool calls)",
    timestamp: Date.now(),
  });
  // 纯文本退出路径此前完全静默，排查"总中断"时无迹可寻。补一条事件日志，
  // 记录退出时的关键状态（上一轮是否执行了工具、nudge 计数、任务探索状态）。
  writeEventLog({
    category: "react_loop",
    message: `ReAct loop 因模型纯文本响应（无工具调用）退出 (iteration ${i})`,
    details: {
      stageId: ctx.stageId,
      iteration: i,
      finishReason,
      contentChars: content.length,
      contentPreview: content.slice(0, 200),
      toolsRanPreviousIter: toolsRanLastIter,
      postToolTextNudgeCount: ctx.postToolTextNudgeCount,
      taskDriven: ctx.taskDriven,
      currentTaskId: ctx.currentTask?.id ?? null,
      explorationComplete: (() => {
        const task = activeInformationTask(ctx);
        return task ? isExplorationComplete(task) : null;
      })(),
    },
  });

  if (ctx.currentStep) {
    ctx.currentStep.status = "completed";
    ctx.currentStep = selectNextStep(ctx.plan!);
  }

  return {
    kind: "return",
    result: finalizeSuccess(ctx, {
      lastAssistant: content,
      aborted: false,
      correctionCount: ctx.correctionCount,
      documentWorkflow: ctx.documentWorkflowUpdate,
    }),
  };
}


/**
 * 本任务执行期间是否确有改动落盘：touchedPaths 只在写入成功后追加，
 * 与任务开始时的长度快照取差值即本任务的落盘量（会话级累计需按任务切分）。
 */
export function taskHasDiskChanges(ctx: ReActLoopContext): boolean {
  return (ctx.toolCtx?.touchedPaths?.length ?? 0) > ctx.taskTouchedBaseline;
}

/** 仅消费明确的终态；落盘后才选择并开始下一项。 */
export async function advanceTask(
  ctx: ReActLoopContext,
  outcome: { status: "completed" | "failed"; report: string; failureKind?: TaskFailureKind },
): Promise<TextBranchOutcome> {
  const task = ctx.currentTask!;
  // 验证/测试失败先归因：与本任务改动无关（或无法确证）的失败只是证据，
  // 不判任务失败，也不因 dependsOn 级联阻塞下游（失败本就不阻断后继）。
  const taskTouched = (ctx.toolCtx?.touchedPaths ?? []).slice(ctx.taskTouchedBaseline);
  const attribution = outcome.status === "failed" && outcome.failureKind === "verification"
    ? attributeVerificationFailure(outcome.report, taskTouched)
    : undefined;
  const evidenceOnly = attribution === "unrelated" || attribution === "unknown";
  // 已执行且有改动落盘：测试/验证失败不判 failed，降级为完成。
  const landed = outcome.status === "failed" && taskHasDiskChanges(ctx);
  const status = landed || evidenceOnly ? "completed" : outcome.status;
  const report = outcome.report;
  task.status = status;
  task.result = report;
  const failureKind = status === "failed" ? outcome.failureKind ?? "implementation" : undefined;
  task.failureKind = failureKind;
  ctx.taskReports.push({
    taskId: task.id, executionGuidance: task.executionGuidance, status, failureKind, report,
    ...(attribution && { failureAttribution: attribution }),
    ...(landed && { verificationWarning: outcome.failureKind ?? "verification" }),
  });
  logReasoningStep(ctx.reasoningTrace, {
    type: "observation", content: `任务 ${task.id} → ${task.status}: ${task.result}`, timestamp: Date.now(),
  });
  // 任务失败（含实现失败与验证失败）不中断清单：记录失败后继续推进，
  // 失败明细经 buildUpstreamRelay 带给下游任务。
  const next = selectNextPendingTask(ctx.tasks);
  ctx.currentTask = next;
  syncLoopTask(ctx);
  if (!next) return { kind: "return", result: await exitNoPendingTasks(ctx) };

  resetOutputTrackingForNewTask(ctx.loopState);
  isolateMessagesForNextTask(ctx.messages, ctx.messagePrefixLen);
  ctx.postToolTextNudgeCount = 0;
  ctx.consecutiveReadonlyIters = 0;
  ctx.prevIterHadToolCalls = false;
  // 下一任务的落盘基线：从此刻起新增的 touchedPaths 才算它的产出。
  ctx.taskTouchedBaseline = ctx.toolCtx?.touchedPaths?.length ?? 0;
  next.status = "in_progress";
  await persistTaskUpdate(ctx, next.id);
  if (next.dependsOn.length > 0) {
    const relay = await buildUpstreamRelay(ctx, next);
    if (relay) ctx.upstreamRelays.set(next.id, relay);
  }
  writeEventLog({
    category: "react_loop",
    message: `任务切换：已隔离上一任务 messages，开始 ${next.id}`,
    details: {
      stageId: ctx.stageId, completedTaskId: task.id, completedStatus: task.status, nextTaskId: next.id,
      messagePrefixLen: ctx.messagePrefixLen, messagesLen: ctx.messages.length, retainedReports: ctx.taskReports.length,
    },
  });
  return { kind: "continue" };
}
