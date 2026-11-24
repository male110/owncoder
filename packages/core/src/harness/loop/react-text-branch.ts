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
import { createAutoFixState } from "../auto-fix.ts";
import { selectNextPendingTask } from "../../plans.ts";
import { createTaskRunState } from "../../task-run.ts";
import { resetOutputTrackingForNewTask, updateStateAfterResponse } from "./termination.ts";
import { shouldInjectPostToolTextNudge } from "./continuation-intent.ts";
import { isExplorationComplete } from "./react-steps.ts";
import { isolateMessagesForNextTask, isFailureReport } from "./task-reports.ts";
import { buildUpstreamRelay } from "./upstream-relay.ts";
import { lastAssistantSummaryFromHistory } from "./react-prompt.ts";
import {
  activeInformationTask,
  applyRunEvent,
  exitNoPendingTasks,
  finalizeSuccess,
  finalizeTerminal,
  pauseForMissingPlanOutcome,
  persistTaskUpdate,
  syncLoopTask,
} from "./react-finalize.ts";
import type { NormalizedUsage } from "../observability.ts";
import type { ReActLoopContext, ReActReturn } from "./react-loop-context.ts";
import { SPEC_TASK_REPORT_REQUIRED } from "./single-spec-task.ts";
import { missingPlanTaskOutcome, usesPlanTaskOutcome, type PlanTaskOutcome } from "./plan-task-outcome.ts";

/** 工具执行后纯文本 nudge 的最大注入次数（一旦消耗不回退）。 */
const maxPostToolTextNudges = 2;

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

  if (ctx.currentTask && usesPlanTaskOutcome(ctx.opts)) {
    const reason = missingPlanTaskOutcome(ctx.currentTask.id);
    if (!ctx.planTaskOutcomeReminded && ctx.loopState.iteration + 1 < ctx.terminationConfig.maxIterations) {
      ctx.planTaskOutcomeReminded = true;
      ctx.messages.push({ role: "assistant", content });
      ctx.messages.push({ role: "system", content: `${reason} 请补交当前任务的结构化结果，不要重做已验证工作。` });
      return { kind: "continue" };
    }
    return { kind: "return", result: pauseForMissingPlanOutcome(ctx, content) };
  }

  // 未使用结构化结果协议的旧执行路径保留原来的文本判定。
  if (ctx.taskDriven && ctx.currentTask && content.trim()) {
    updateStateAfterResponse(ctx.loopState, {
      content,
      toolCalls: [],
      finishReason: finishReason ?? "stop",
      tokens: responseUsage.totalTokens,
      cost: (responseUsage.promptTokens / 1000) * 0.002 + (responseUsage.completionTokens / 1000) * 0.01,
    });
    ctx.history.push({ role: "assistant", content });
    return advanceTask(ctx, { status: isFailureReport(content) ? "failed" : "completed", report: content });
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


/** 仅消费明确的终态；落盘后才选择并开始下一项。 */
export async function advanceTask(ctx: ReActLoopContext, outcome: PlanTaskOutcome): Promise<TextBranchOutcome> {
  const task = ctx.currentTask!;
  task.status = outcome.status;
  task.result = outcome.report;
  if (outcome.submission) task.planTaskOutcome = outcome.submission;
  ctx.taskReports.push({ taskId: task.id, executionGuidance: task.executionGuidance, status: outcome.status, report: outcome.report });
  logReasoningStep(ctx.reasoningTrace, {
    type: "observation", content: `任务 ${task.id} → ${task.status}: ${task.result}`, timestamp: Date.now(),
  });
  const stopLegacyPlan = outcome.status === "failed" && ctx.opts.activePlan && !usesPlanTaskOutcome(ctx.opts);
  const next = stopLegacyPlan ? null : selectNextPendingTask(ctx.tasks);
  ctx.currentTask = next;
  syncLoopTask(ctx);
  if (!next) return { kind: "return", result: await exitNoPendingTasks(ctx) };

  resetOutputTrackingForNewTask(ctx.loopState);
  isolateMessagesForNextTask(ctx.messages, ctx.messagePrefixLen);
  ctx.postToolTextNudgeCount = 0;
  ctx.consecutiveReadonlyIters = 0;
  ctx.sameFileReads.clear();
  ctx.prevIterHadToolCalls = false;
  ctx.planTaskOutcome = undefined;
  ctx.planTaskOutcomeReminded = false;
  ctx.planTaskCommandExits?.clear();
  if (usesPlanTaskOutcome(ctx.opts)) {
    if (next.status === "pending") next.planChangedPaths ??= [];
    ctx.autoFixState = createAutoFixState();
    ctx.autoFixFailureSummary = null;
    if (ctx.taskRunState) {
      const state = ctx.taskRunState;
      ctx.taskRunState = { ...state, repairAttempts: 0, verification: createTaskRunState(state.taskId).verification };
      applyRunEvent(ctx, { type: "phase_changed", taskId: state.taskId, phase: "executing" });
    }
  }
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
