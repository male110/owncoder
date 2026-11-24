/**
 * ReAct 循环的任务运行状态记账与终态封装。
 *
 * 从 react.ts 拆分：原 runReActLoop 内的任务运行状态事件发射、公开决策摘要
 * 记录、withRunState/finalizeSuccess/finalizeTerminal 终态封装，
 * 以及"task-driven 但无 pending tasks 直接收尾"的早退路径。
 */
import { writeEventLog } from "@owncoder/llm";
import {
  applyTaskEvent,
  finalizeTaskSuccess,
  taskRunMetricsSnapshot,
  taskRunPhaseLabel,
  taskRunTotalDurationMs,
} from "../../task-run.ts";
import { allPlanTasksCompleted, taskProgress, type TaskItem } from "../../plans.ts";
import { formatFinalTaskReports } from "./task-reports.ts";
import { hasCompletedPlanTaskOutcome, missingPlanTaskOutcome, usesPlanTaskOutcome } from "./plan-task-outcome.ts";
import type { ReactDecisionSummary } from "./types.ts";
import type {
  FinalizeSuccessInput,
  FinalizeTerminalInput,
  ReActLoopContext,
  ReActReturn,
} from "./react-loop-context.ts";

/** 记录一条公开决策摘要（有界，不含私有思维链）。 */
export function recordDecision(ctx: ReActLoopContext, summary: ReactDecisionSummary): void {
  ctx.decisionSummaries.push(summary);
  ctx.opts.onEvent?.({ type: "decision_summary", summary });
}

/** 发射当前任务运行状态快照（UI 轮询用）。 */
function emitTaskRunState(ctx: ReActLoopContext): void {
  const taskRunState = ctx.taskRunState;
  if (!taskRunState) return;
  const metrics = taskRunMetricsSnapshot(taskRunState.metrics);
  ctx.opts.onEvent?.({
    type: "task_run_state",
    taskId: taskRunState.taskId,
    phase: taskRunState.phase,
    verificationStatus: taskRunState.verification.status,
    verificationPassed: taskRunState.verification.passed,
    verificationSummary: taskRunState.verification.summary,
    repairAttempts: taskRunState.repairAttempts,
    maxRepairAttempts: taskRunState.maxRepairAttempts,
    label: taskRunPhaseLabel(taskRunState.phase),
    metrics,
    totalDurationMs: taskRunTotalDurationMs(taskRunState.metrics),
  });
}

/** 应用任务运行事件并同步发射快照。 */
export function applyRunEvent(ctx: ReActLoopContext, event: Parameters<typeof applyTaskEvent>[1]): void {
  if (ctx.taskRunState) {
    ctx.taskRunState = applyTaskEvent(ctx.taskRunState, event);
    emitTaskRunState(ctx);
  }
}

/** 持久化当前任务进度（task-driven 模式）。 */
export async function persistTaskUpdate(ctx: ReActLoopContext, nextId: string | null): Promise<void> {
  if (ctx.opts.onTaskUpdate) await ctx.opts.onTaskUpdate(ctx.tasks, nextId);
}

/** 当前信息任务：agent 模式取 currentTask，否则取本轮临时 information task。 */
export function activeInformationTask(ctx: ReActLoopContext): TaskItem | null {
  return ctx.currentTask ?? ctx.turnInformationTask;
}

/** 把当前信息任务同步到终止系统的 loopState。 */
export function syncLoopTask(ctx: ReActLoopContext): void {
  ctx.loopState.currentTask = activeInformationTask(ctx) ?? undefined;
}

function withRunState(ctx: ReActLoopContext, result: Omit<ReActReturn, "taskRunState">): ReActReturn {
  // 如果自动修复耗尽，在最终报告末尾追加失败提示（不中断流程）。
  let out = { ...result, taskRunState: ctx.taskRunState, decisionSummaries: ctx.decisionSummaries };
  if (ctx.autoFixFailureSummary && out.lastAssistant) {
    out = { ...out, lastAssistant: `${out.lastAssistant}\n\n> ⚠️ ${ctx.autoFixFailureSummary}` };
  }
  // turn 的 git 快照锚点：ctx 优先（loop 内建立），调用方传入的次之。
  if (ctx.turnSnapshot) {
    out.snapshotRef = ctx.turnSnapshot;
  }
  return out;
}

/** 最终成功路径：必须通过 canReportSuccess / sealTaskRunSuccess 门禁。 */
export function finalizeSuccess(ctx: ReActLoopContext, result: FinalizeSuccessInput): ReActReturn {
  const originalAssistant = result.lastAssistant ?? "";
  if (!result.awaitingUserConfirmation && !result.handoffRequested) {
    const incomplete = incompletePlan(ctx);
    if (incomplete) {
      const lastAssistant = [originalAssistant, incomplete.reason].filter(Boolean).join("\n\n");
      const last = ctx.history[ctx.history.length - 1];
      if (last?.role === "assistant" && last.content === originalAssistant) last.content = lastAssistant;
      else ctx.history.push({ role: "assistant", content: lastAssistant });
      ctx.opts.onEvent?.({ type: "assistant_delta", text: originalAssistant ? `\n\n${incomplete.reason}` : incomplete.reason });
      return finalizeTerminal(ctx, { ...result, lastAssistant, blocked: true, blockedReason: incomplete.reason }, incomplete.phase);
    }
  }
  const finalized = finalizeTaskSuccess({
    taskRunState: ctx.taskRunState,
    result,
    requiresVerification: ctx.hadFileModifyingTools || ctx.autoFixState.hasUnresolvedErrors,
  });
  ctx.taskRunState = finalized.taskRunState;
  if (ctx.taskRunState) emitTaskRunState(ctx);
  const out = finalized.result;
  // 门禁失败：短提示只进 LLM 正文（history + 流式 delta），不发 warning 顶部条。
  if (out.successRejected && out.lastAssistant && out.lastAssistant !== originalAssistant) {
    const last = ctx.history[ctx.history.length - 1];
    if (last?.role === "assistant") {
      last.content = out.lastAssistant;
    } else {
      ctx.history.push({ role: "assistant", content: out.lastAssistant });
    }
    const suffix = originalAssistant && out.lastAssistant.startsWith(originalAssistant)
      ? out.lastAssistant.slice(originalAssistant.length)
      : out.lastAssistant;
    if (suffix.trim()) {
      ctx.opts.onEvent?.({ type: "assistant_delta", text: suffix });
    }
  }
  return withRunState(ctx, out);
}

/** 非成功终止（中止/阻塞/交还）时同步 phase。 */
export function finalizeTerminal(
  ctx: ReActLoopContext,
  result: FinalizeTerminalInput,
  phase: "failed" | "blocked" | "interrupted",
): ReActReturn {
  if (ctx.taskRunState) {
    const reason =
      result.blockedReason?.trim() ||
      (phase === "interrupted"
        ? "interrupted"
        : phase === "blocked"
          ? "blocked"
          : "failed");
    applyRunEvent(ctx, {
      type: "phase_changed",
      taskId: ctx.opts.sessionId,
      phase,
      reason,
    });
  }
    return withRunState(ctx, result);
}

/** 协议缺失不是代码失败，保留 in_progress 与磁盘上的恢复指针。 */
export function pauseForMissingPlanOutcome(ctx: ReActLoopContext, content: string, cause?: string): ReActReturn {
  const reason = [missingPlanTaskOutcome(ctx.currentTask!.id), cause].filter(Boolean).join(" ");
  const reports = formatFinalTaskReports(ctx.taskReports);
  const suffix = [reports, reason].filter(Boolean).join("\n\n");
  const lastAssistant = [content.trim(), suffix].filter(Boolean).join("\n\n");
  const last = ctx.history.at(-1);
  if (last?.role === "assistant" && last.content === content) last.content = lastAssistant;
  else ctx.history.push({ role: "assistant", content: lastAssistant });
  ctx.opts.onEvent?.({ type: "assistant_delta", text: content.trim() ? `\n\n${suffix}` : suffix });
  return finalizeTerminal(ctx, { lastAssistant, aborted: false, blocked: true, blockedReason: reason, correctionCount: ctx.correctionCount }, "blocked");
}

function incompletePlan(ctx: ReActLoopContext): { reason: string; phase: "failed" | "blocked" } | undefined {
  if (!ctx.taskDriven || !ctx.opts.activePlan || ctx.opts.singleSpecTask || allPlanTasksCompleted(ctx.tasks)) return undefined;
  const { done, total } = taskProgress(ctx.tasks);
  const succeeded = new Set(ctx.tasks.filter((task) => task.status === "completed" || task.status === "skipped").map((task) => task.id));
  const failed = ctx.tasks.filter((task) => task.status === "failed").map((task) => task.id);
  const remaining = ctx.tasks.filter((task) => !succeeded.has(task.id) && task.status !== "failed");
  const unmet = remaining.flatMap(({ id, dependsOn }) => {
    const deps = dependsOn.filter((dep) => !succeeded.has(dep));
    return deps.length ? [`${id} ← ${deps.join("、")}`] : [];
  });
  const reason = [
    `计划未完成（${done}/${total}）`,
    failed.length ? `失败步骤：${failed.join("、")}` : "",
    remaining.length ? `剩余步骤：${remaining.map((task) => task.id).join("、")}` : "",
    unmet.length ? `未满足的依赖：${unmet.join("；")}` : "",
  ].filter(Boolean).join("；");
  return { reason, phase: failed.length ? "failed" : "blocked" };
}

/** 没有下一项可以执行时，只有清单全部完成才允许成功收尾。 */
export async function exitNoPendingTasks(ctx: ReActLoopContext): Promise<ReActReturn> {
  await persistTaskUpdate(ctx, null);
  const { done, total } = taskProgress(ctx.tasks);
  const progress = usesPlanTaskOutcome(ctx.opts) && done === total && total > 0
    ? `计划任务进度：${done}/${total}${ctx.tasks.some((task) => task.status === "skipped") ? "（含历史跳过项）" : ""}。` : "";
  const finalReport = [progress, formatFinalTaskReports(ctx.taskReports)].filter(Boolean).join("\n\n");
  if (finalReport.trim()) {
    ctx.history.push({ role: "assistant", content: finalReport });
    ctx.opts.onEvent?.({ type: "assistant_delta", text: finalReport });
  }
  writeEventLog({
    category: "react_loop",
    message: `ReAct loop 退出: 无可执行任务 (${done}/${total})`,
    details: { stageId: ctx.stageId, done, total },
  });
  const result = {
    lastAssistant: finalReport,
    aborted: false,
    correctionCount: ctx.correctionCount,
    documentWorkflow: ctx.documentWorkflowUpdate,
  };
  if (usesPlanTaskOutcome(ctx.opts) && allPlanTasksCompleted(ctx.tasks)) {
    const missing = ctx.tasks.filter((task) => !hasCompletedPlanTaskOutcome(task));
    const unknown = ctx.tasks.filter((task) => task.planChangedPaths === undefined);
    const reason = missing.length
      ? `计划未归档：旧快照缺少可核对的结构化成功结果（${missing.map((task) => task.id).join("、")}）。请核对既有成果后修订剩余验收计划；系统未重跑已完成任务。`
      : unknown.length
        ? `计划未归档：旧快照缺少后验路径记录（${unknown.map((task) => task.id).join("、")}），无法视为无改动。请核对既有成果后修订验收计划。`
        : undefined;
    if (reason) {
      const lastAssistant = [finalReport, reason].filter(Boolean).join("\n\n");
      const last = ctx.history.at(-1);
      if (last?.role === "assistant" && finalReport) last.content = lastAssistant;
      else ctx.history.push({ role: "assistant", content: lastAssistant });
      ctx.opts.onEvent?.({ type: "assistant_delta", text: finalReport ? `\n\n${reason}` : reason });
      return finalizeTerminal(ctx, { ...result, lastAssistant, blocked: true, blockedReason: reason }, "blocked");
    }
    // 清单完成不是计划完成：把全局成功门禁留在后验阶段之后。
    return withRunState(ctx, result);
  }
  return finalizeSuccess(ctx, result);
}
