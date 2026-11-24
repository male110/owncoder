/**
 * Tool execution stage handlers (explore_tools and execute_tools).
 *
 * These handlers invoke the ReAct loop with tool access, either read-only (explore)
 * or read/write (execute), depending on the agent mode and pipeline configuration.
 */

import { assertLlmAuth } from "@owncoder/llm";
import { resolveStageModel, emitStage } from "../stages.ts";
import { resolveLoopStrategy } from "../loop-strategy.ts";
import type { ThinkingEffort } from "@owncoder/llm";
import type { AgentLoopOpts } from "../types.ts";
import type { SchedulerState, StageHandler, StageHandlerContext } from "./types.ts";
import { requireAgentPlanApproval } from "./planner.ts";
import { allPlanTasksCompleted } from "../../../plans.ts";
import { hasCompletedPlanTaskOutcome, PLAN_TASK_OUTCOME_TOOL, PLAN_TASK_OUTCOME_TOOL_DEF, usesPlanTaskOutcome } from "../plan-task-outcome.ts";
import { READ_CHILD_PROJECT_INFORMATION_TOOL, READ_CHILD_PROJECT_INFORMATION_TOOL_DEF } from "../../enhanced-tools/read-tools.ts";

export function resolveReactThinkingEffort(opts: Pick<AgentLoopOpts, "workflow">): ThinkingEffort | undefined {
  if (!opts.workflow.harness.separateStageModels) {
    return opts.workflow.thinking?.defaultEffort;
  }
  return opts.workflow.harness.reactThinkingEffort ?? "medium";
}

/** 把分解结果中的任务字段合并进 activeTasks，供 ReAct 循环直接使用。 */
function withDecomposeHistory(opts: AgentLoopOpts, state: SchedulerState): AgentLoopOpts {
  const decomposedTasks = state.rawDecompose?.tasks ?? [];
  if (!decomposedTasks.length || !opts.activeTasks?.length) return opts;
  const taskById = new Map(decomposedTasks.map((task) => [task.id, task]));
  const shared = state.rawDecompose?.relevantHistory;
  const activeTasks = opts.activeTasks.map((task) => {
    const source = taskById.get(task.id);
    return {
      ...task,
      // 依赖图带入：selectNextPendingTask 按依赖调度。
      dependsOn: source?.dependsOn?.length ? source.dependsOn : task.dependsOn,
      userConstraints: task.userConstraints?.length
        ? task.userConstraints
        : state.rawDecompose?.userConstraints,
      // 当前格式历史与任务同级：所有任务共享同一份分解历史。
      relevantHistory: task.relevantHistory?.trim()
        ? task.relevantHistory
        : shared || undefined,
    };
  });
  return { ...opts, activeTasks };
}

/** Shared ReAct loop invocation for explore/execute handlers. */
async function runToolLoop(ctx: StageHandlerContext): Promise<void> {
  const {
    opts, messages, history, toolsFinal, toolCtx, memory, tracer,
    reasoningTrace, state, node, taskClassification,
  } = ctx;

  if (opts.mode === "agent" && !(opts.leanPipeline && opts.readOnly) && !await requireAgentPlanApproval(ctx)) {
    if (opts.singleSpecTask) state.lastAssistant = state.blockedReason ?? "Pending Planner approval";
    return;
  }

  // 使用分阶段模型配置（如果启用）
  const stageModel = resolveStageModel(opts.workflow, opts.mode, node, "react");
  assertLlmAuth(stageModel, opts.llmApiKey);
  const maxIter = opts.maxIterations ?? node.params?.maxIterations ?? 200;
  emitStage(opts.onEvent, "start", node);

  const loopSpanId = tracer.startSpan("react_loop", "stage", {
    mode: opts.mode,
    maxIterations: maxIter,
    taskType: taskClassification.taskType,
    complexity: taskClassification.complexity,
  });

  const loopParams = node.params ?? {};
  let enrichedOpts = opts.singleSpecTask || opts.activePlan ? opts : withDecomposeHistory(opts, state);

  // Task decomposition feeds the normal sequential ReAct task driver.
  if (!opts.singleSpecTask && !enrichedOpts.activeTasks?.length && state.rawDecompose?.tasks?.length) {
    enrichedOpts = {
      ...enrichedOpts,
      activeTasks: state.rawDecompose.tasks.map((task) => ({
        id: task.id,
        executionGuidance: task.executionGuidance,
        dependsOn: task.dependsOn ?? [],
        status: "pending" as const,
        retryCount: 0,
        maxRetries: 2,
        ...(task.title ? { progressStatus: task.title } : {}),
        ...(task.kind ? { kind: task.kind } : {}),
        ...(state.rawDecompose?.userConstraints?.length ? { userConstraints: state.rawDecompose.userConstraints } : {}),
        ...(state.rawDecompose?.relevantHistory ? { relevantHistory: state.rawDecompose.relevantHistory } : {}),
      })),
    };
  }

  const planPath = opts.mode === "agent" && !opts.singleSpecTask && !opts.readOnly && node.type === "execute_tools"
    ? enrichedOpts.activePlan?.path : undefined;
  const planOutcomeEnabled = node.type === "execute_tools" && usesPlanTaskOutcome(enrichedOpts);
  if (planOutcomeEnabled && planPath && state.executedPlan?.path === planPath) {
    tracer.endSpan(loopSpanId, "ok");
    emitStage(opts.onEvent, "done", node);
    return;
  }
  let completedTasks: typeof enrichedOpts.activeTasks;
  if (planPath) {
    const onTaskUpdate = enrichedOpts.onTaskUpdate;
    let startedPlanTask = false;
    enrichedOpts = { ...enrichedOpts, onTaskUpdate: async (tasks, nextId) => {
      startedPlanTask ||= tasks.some((task) => task.status === "in_progress");
      const ready = planOutcomeEnabled ? tasks.length > 0 && tasks.every(hasCompletedPlanTaskOutcome)
        : startedPlanTask && allPlanTasksCompleted(tasks);
      const snapshot = ready ? structuredClone(tasks) : undefined;
      await onTaskUpdate?.(tasks, nextId, planPath);
      completedTasks = snapshot;
    } };
  }

  const canReadChildInformation = !!toolCtx.visibleProjectInformationIndex?.length
    && (!opts.allowedTools?.length || opts.allowedTools.includes(READ_CHILD_PROJECT_INFORMATION_TOOL));
  const reactThinkingEffort = resolveReactThinkingEffort(opts);
  if (planOutcomeEnabled && !allPlanTasksCompleted(enrichedOpts.activeTasks ?? [])
    && opts.allowedTools?.length && !opts.allowedTools.includes(PLAN_TASK_OUTCOME_TOOL)) {
    state.blocked = true;
    state.lastAssistant = state.blockedReason = `当前执行配置未允许 ${PLAN_TASK_OUTCOME_TOOL}，无法安全记录计划任务结果。`;
    tracer.endSpan(loopSpanId, "error");
    emitStage(opts.onEvent, "done", node);
    return;
  }
  if (planOutcomeEnabled) toolCtx.touchedPaths ??= [];
  const availableTools = toolCtx.availableTools && (planOutcomeEnabled || canReadChildInformation)
    ? new Set(toolCtx.availableTools) : undefined;
  if (planOutcomeEnabled) availableTools?.delete("add_tasks");
  if (canReadChildInformation) availableTools?.add(READ_CHILD_PROJECT_INFORMATION_TOOL);
  const loopTools = [
    ...(planOutcomeEnabled ? toolsFinal.filter((tool) => tool.function.name !== "add_tasks") : toolsFinal),
    ...(canReadChildInformation ? [READ_CHILD_PROJECT_INFORMATION_TOOL_DEF] : []),
    ...(planOutcomeEnabled ? [PLAN_TASK_OUTCOME_TOOL_DEF] : []),
  ];
  const reactResult = await resolveLoopStrategy(loopParams.loopStrategy).run({
    opts: enrichedOpts,
    model: stageModel,
    messages,
    history,
    toolsFinal: loopTools,
    toolCtx: availableTools ? { ...toolCtx, availableTools } : toolCtx,
    maxIter,
    stageId: node.id,
    reasoningTrace,
    memory,
    tracer,
    plan: state.currentPlan,
    transientInformationTask: state.turnInformationTask,
    contextControl: state.contextControl,
    correctionCount: state.correctionCount,
    maxRepeatToolCalls: loopParams.maxRepeatToolCalls,
    maxTotalToolCalls: loopParams.maxTotalToolCalls,
    maxSameFileReads: loopParams.maxSameFileReads,
    maxConsecutiveReadonlyIters: loopParams.maxConsecutiveReadonlyIters,
    maxEmptyResponses: loopParams.maxEmptyResponses,
    maxPagesPerFile: loopParams.maxPagesPerFile,
    maxRedundantRangesPerFile: loopParams.maxRedundantRangesPerFile,
    // ── Pass reactSteps from node.params so UI config takes effect at runtime ──
    reactSteps: loopParams.reactSteps,
    thinking: reactThinkingEffort ? { effort: reactThinkingEffort } : undefined,
  });

  if (planPath) {
    state.executedPlan = completedTasks && (planOutcomeEnabled || reactResult.taskRunState?.phase === "completed")
      ? { path: planPath, tasks: completedTasks, ...(planOutcomeEnabled ? { requiresPlanSeal: true } : {}) } : undefined;
    state.planPostVerify = undefined;
  }
  tracer.endSpan(loopSpanId, reactResult.aborted ? "error" : "ok");
  state.lastAssistant = reactResult.lastAssistant;
  state.correctionCount = reactResult.correctionCount;
  if (reactResult.blocked) {
    state.blocked = true;
    state.blockedReason = reactResult.blockedReason;
  }

  emitStage(opts.onEvent, "done", node);

  if (reactResult.aborted) {
    state.aborted = true;
  }
  if (reactResult.awaitingUserConfirmation) {
    state.awaitingUserConfirmation = true;
  }
  if (reactResult.handoffRequested) {
    state.handoffRequested = true;
  }
  if (reactResult.documentWorkflow !== undefined) {
    state.documentWorkflow = reactResult.documentWorkflow;
  }
  if (reactResult.snapshotRef) {
    state.snapshotRef = reactResult.snapshotRef;
  }
  if (reactResult.taskRunState !== undefined) {
    state.taskRunState = reactResult.taskRunState;
  }
  if (reactResult.specTaskSubmission) state.specTaskSubmission = reactResult.specTaskSubmission;
  if (reactResult.successRejected) {
    state.successRejected = true;
    state.blocked = true;
    state.blockedReason = reactResult.blockedReason ?? state.blockedReason ?? "成功门禁未通过";
  }
}

// ── Stage Handlers ──────────────────────────────────────────────────

/** explore_tools: ReAct loop with read-only tools (plan mode). Skipped when execute_tools exists. */
export const exploreToolsHandler: StageHandler = {
  async run(ctx) {
    if (ctx.hasExecute) return; // execute_tools takes precedence
    await runToolLoop(ctx);
  },
};

/** execute_tools: ReAct loop with read/write tools (agent mode). */
export const executeToolsHandler: StageHandler = {
  async run(ctx) {
    await runToolLoop(ctx);
  },
};
