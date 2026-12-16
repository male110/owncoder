/*
 * Guarded replay integration is independently adapted from the Apache-2.0
 * licensed HarnessMM reference implementation:
 * https://github.com/YuhuaJiang2002/HarnessMM
 * Local reference: .owncoder/tmp/HarnessMM-main (commit unknown).
 * Applicable upstream NOTICE attributes PhiAgent-0 contributors.
 */
/**
 * ReAct 主循环（Enhanced Tool-Calling Stage）。
 *
 * 从 react.ts 拆分：runReActLoop 的循环状态此前全部是函数体内的闭包变量，
 * 无法逐字提取到独立模块。拆分后循环状态收敛到显式的 ReActLoopContext
 * （react-loop-context.ts），各阶段按职责拆分为独立模块：
 * - react-finalize.ts —— 任务运行状态记账与终态封装
 * - react-termination-check.ts —— 迭代终止检查（含开发环境遥测）
 * - react-llm-call.ts —— 单轮 LLM 调用（含重试与空响应兜底）
 * - react-text-branch.ts —— 纯文本响应分支（nudge / 任务推进 / 退出）
 * - react-tool-exec.ts —— 单轮工具执行（含并行批处理与结果记录）
 * 本文件保留循环骨架：配置派生、每轮消息构造、工具调用解析与未知工具纠错、
 * 跳过剩余调用（skip-remaining）补记、中止检查、
 * 交还用户/文档交付返回、auto-fix 与终局兜底。
 */
import { writeEventLog } from "@owncoder/llm";
import { defaultReactSteps, type ReactStepConfig } from "@owncoder/settings";

import {
  createLoopState,
  updateStateAfterTools,
  createTerminationConfig,
  type LoopState,
  type TerminationConfig,
} from "./termination.ts";
import { modelNeedsLoopNudge } from "./continuation-intent.ts";

import {
  MAX_CONSECUTIVE_READONLY_ITERS,
  MAX_REPEAT_TOOL_CALLS,
  MAX_TOTAL_TOOL_CALLS,
  findClosestToolName,
  stepBool,
  stepEnabled,
  stepNum,
} from "./react-steps.ts";
import { lastAssistantSummaryFromHistory } from "./react-prompt.ts";

import { parseToolCallsFromAssistant, normalizeToolName } from "../parser.ts";
import { logReasoningStep, selectNextStep } from "../agent-reasoning.ts";
import type { ReActLoopArgs } from "./types.ts";
import { autoFixAfterTools, createAutoFixState, getDirtyFiles, isAdvisoryVerificationResult } from "../auto-fix.ts";
import { createTaskRunState, restoreTaskRunState, type TaskRunState } from "../../task-run.ts";
import { applyTaskListOps, selectNextPendingTask, type TaskItem } from "../../plans.ts";

import type { ReActLoopContext, ReActReturn } from "./react-loop-context.ts";
import { selectedSpecTask, SPEC_TASK_OUTCOME_TOOL, SPEC_TASK_WORKFLOW_TOOLS } from "./single-spec-task.ts";
import {
  applyRunEvent,
  exitNoPendingTasks,
  finalizeSuccess,
  finalizeTerminal,
  persistTaskUpdate,
  recordDecision,
  syncLoopTask,
} from "./react-finalize.ts";
import { callModelForIteration } from "./react-llm-call.ts";
import { compactContextIfNeeded } from "./react-compact.ts";
import { handleTerminationCheck } from "./react-termination-check.ts";
import { handleTextResponse } from "./react-text-branch.ts";
import { executeIterationTools, recordSkippedCall } from "./react-tool-exec.ts";
import { forcedFinalReport, forcedFinalReportWithStatus } from "./react-forced-report.ts";
import { appendGeneratedFileLinks, formatGeneratedFileLinks } from "./generated-files.ts";
import {
  selectGuardedReplayWithSelector,
  type GuardedReplayDecision,
  type GuardedReplayReceipt,
} from "../decision-replay.ts";
import { createGuardedReplayBank } from "../decision-replay-bank.ts";
import { estimateTokens } from "../observability.ts";
import { assertPublicBytesWithinBudget, buildGuardedReplayEvidence, hasPlanDeclaration, isForgedChiselDispatch, parseChiselPlan, planRecordsAtPosition, type ChiselPlan } from "../decision-replay-plan.ts";
import {
  appendGuardedReplayJournal,
  loadGuardedReplaySession,
  recordGuardedReplayStatus,
} from "../decision-replay-store.ts";
import type { ParsedToolCall } from "../parser.ts";
import { ExtractStore } from "./extract-store.ts";

// ── ReAct Loop (Enhanced Tool-Calling Stage) ───────────────

export async function runReActLoop(args: ReActLoopArgs): Promise<ReActReturn> {
  const {
    opts, model, messages, history, toolsFinal, toolCtx, maxIter, stageId,
    reasoningTrace, memory, tracer, plan, transientInformationTask, contextControl,
    maxRepeatToolCalls: _mrt,
    maxTotalToolCalls: _mttc,
    maxConsecutiveReadonlyIters: _mcri,
    // Legacy stuck-detect knobs kept on ReActLoopArgs for API compatibility.
    maxPagesPerFile: _mpf,
    maxRedundantRangesPerFile: _mrr,

  } = args;
  void _mpf;
  void _mrr;

  const scopedTask = opts.singleSpecTask ? selectedSpecTask(opts) : undefined;
  if (opts.singleSpecTask && !scopedTask) {
    return {
      lastAssistant: "No valid selected Spec task.", aborted: false,
      blocked: true, blockedReason: "No valid selected Spec task.", correctionCount: args.correctionCount,
    };
  }
  if (opts.singleSpecTask && opts.signal?.aborted) {
    return { lastAssistant: "", aborted: true, correctionCount: args.correctionCount };
  }

  // ── Resolve reactSteps config from node params ──────────────────────────────
  const reactSteps: ReactStepConfig[] = args.reactSteps ?? defaultReactSteps();

  // ── Derive loop thresholds from reactSteps (override with legacy args if present) ──
  const maxRepeatToolCalls =
    _mrt ?? stepNum(reactSteps, "stuck_detect", "maxRepeat", MAX_REPEAT_TOOL_CALLS);
  const maxTotalToolCalls =
    _mttc ?? stepNum(reactSteps, "tool_cap", "maxTotal", MAX_TOTAL_TOOL_CALLS);
  const maxConsecutiveReadonlyIters =
    _mcri ?? stepNum(reactSteps, "stuck_detect", "maxReadonlyIters", MAX_CONSECUTIVE_READONLY_ITERS);
  const llmMaxRetries = stepNum(reactSteps, "llm_call", "maxRetries", 2);
  const stuckDetectEnabled = stepEnabled(reactSteps, "stuck_detect");
  const gitSnapshotEnabled = stepEnabled(reactSteps, "git_snapshot");
  const toolExecParallel = stepBool(reactSteps, "tool_exec", "parallel", true);
  const docDeliverableEnabled = stepEnabled(reactSteps, "doc_deliverable");
  const autoFixEnabled = stepEnabled(reactSteps, "auto_fix");
  const autoFixMaxAttempts = stepNum(reactSteps, "auto_fix", "maxAttempts", 3);

  // ── 弱模型容错：工具执行后模型返回纯文本（无新工具调用）时的 nudge 计数 ──
  // 默认信任 LLM。仅当「特定小模型 allowlist + LLM 返回纯文本 + 所需信息未拿到」同时满足才 nudge。
  // 「纯文本」= 本轮 LLM 响应无 tool_calls；用户输入不作为门槛。
  // postToolTextNudgeCount 保持单调策略：一旦 nudge 消耗就不回退，
  // 在整个循环生命周期内只增不减，达到上限后不再注入 nudge。
  // 弱模型检测（state_machine.weakModelDetection）关闭时全员不 nudge；
  // 开启时仅 allowlist 小模型可引导；未知/强模型不引导。
  // LLM 纯文本与信息缺失在各自 nudge 注入点再判定。
  const loopNudgeEnabled =
    stepBool(reactSteps, "state_machine", "weakModelDetection", true) &&
    modelNeedsLoopNudge(model.model);

  // ── Unified task execution state ──
  let taskRunState: TaskRunState | null = null;
  if (opts.mode === "agent" || opts.mode === "spec") {
    const restored = opts.singleSpecTask ? null : restoreTaskRunState(opts.taskRunState, opts.sessionId);
    taskRunState = restored
      ? { ...restored, maxRepairAttempts: autoFixMaxAttempts }
      : createTaskRunState(opts.sessionId, autoFixMaxAttempts);
  }
  const autoFixState = createAutoFixState();
  /** 是否在本轮执行过会触发验证的文件改动（用于成功门禁）。 */
  const hadFileModifyingTools = false;
  /** 自动修复耗尽后的失败摘要（追加到最终报告，不中断流程）。 */
  const autoFixFailureSummary: string | null = null;

  // ── Task-driven state (需要在 termination config 之前) ──
  const taskDriven = (opts.mode === "agent" || opts.mode === "spec") && Array.isArray(opts.activeTasks) && opts.activeTasks.length > 0;
  const tasks: TaskItem[] = taskDriven ? opts.activeTasks!.map((task) => ({ ...task })) : [];
  /** Stable messages prefix at loop entry (system/context/decompose/user). */
  const messagePrefixLen = messages.length;
  const turnInformationTask: TaskItem | null = !taskDriven ? (transientInformationTask ?? null) : null;

  // ═══════════════════════════════════════════════════════════════════════════
  // New Termination System (零 nudge, 3 层终止) - 完全集成
  // ═══════════════════════════════════════════════════════════════════════════

  const terminationConfig: TerminationConfig = createTerminationConfig({
    maxIterations: maxIter,
    maxTotalToolCalls,
    maxSameToolRepeat: maxRepeatToolCalls,
    enableOutputSimilarityCheck: true,
    maxConsecutiveTextOnly: 2,
    enableBudgetLimits: true,
    enableStuckDetection: stuckDetectEnabled,
    enableTaskValidation: true,
  });

  const loopState: LoopState = createLoopState(undefined);

  // 循环共享状态：原 runReActLoop 的闭包变量收敛到显式上下文对象，
  // 数组/对象字段（messages、history、taskReports 等）原地修改即对全体可见，
  // 各阶段辅助函数通过 ctx 读写同一份状态（字段说明见 react-loop-context.ts）。
  const ctx: ReActLoopContext = {
    opts,
    model,
    messages,
    history,
    toolsFinal,
    toolCtx,
    stageId,
    reasoningTrace,
    memory,
    tracer,
    plan,
    contextControl,
    turnInformationTask,
    llmMaxRetries,
    maxConsecutiveReadonlyIters,
    toolExecParallel,
    docDeliverableEnabled,
    gitSnapshotEnabled,
    loopNudgeEnabled,
    taskDriven,
    taskRunState,
    autoFixState,
    hadFileModifyingTools,
    taskTouchedBaseline: toolCtx.touchedPaths?.length ?? 0,
    autoFixFailureSummary,
    thinking: args.thinking,
    tasks,
    currentTask: null,
    messagePrefixLen,
    taskReports: [],
    upstreamRelays: new Map(),
    terminationConfig,
    loopState,
    lastAssistant: "",
    correctionCount: args.correctionCount,
    currentStep: plan ? selectNextStep(plan) : null,
    decisionSummaries: [],
    postToolTextNudgeCount: 0,
    textToolNudgeCount: 0,
    // 上一轮是否执行了工具调用（用于判断本轮是否为"工具执行后的纯文本响应"）
    prevIterHadToolCalls: false,
    gitSnapshotWarned: false,
    gitSnapshotTaken: false,
    turnSnapshot: null,
    totalToolCalls: 0,
    consecutiveReadonlyIters: 0,
    // 写入 PRD/TDD 等文档交付物后置 true，停止后续自动生成，等待用户确认
    documentDelivered: false,
    deliveredDocName: "",
    generatedFiles: [],
    documentWorkflowUpdate: undefined,
    // 模型调用 report_blocker 后置 true：剩余工作不属于 agent，本轮正常结束。
    // 这是成功终止，不是 aborted —— 但必须压制所有"继续推进"机制，否则模型会绕道
    // 去用别的手段达成同一个已被拦下的目标。
    handoffRequested: false,
    handoffReport: "",
    // 子代理调用 submit_report 后置值：交付物已提交，本轮以提交文本收尾。
    submittedToolName: null,
    submittedText: "",
    extractStore: new ExtractStore(),
  };
  // save_extract 工具经 toolCtx 访问同一份存储；循环内的 ctx 是唯一事实源。
  toolCtx.extractStore = ctx.extractStore;
  // 工具错误（含权限/用户决策类）一律写入 tool result 交回 LLM，不再强制 blocked。

  applyRunEvent(ctx, { type: "phase_changed", taskId: opts.sessionId, phase: "executing" });

  // ── Hard step-driver state (structured task list in agent mode) ──
  // taskDriven, tasks 已在上面定义
  if (ctx.taskDriven) {
    const selected = ctx.tasks.find((task) => task.id === opts.currentTaskId);
    ctx.currentTask = scopedTask
      ? ctx.tasks[0]!
      : selected?.status === "in_progress"
        ? selected
        : selectNextPendingTask(selected ? [selected, ...ctx.tasks.filter((task) => task !== selected)] : ctx.tasks);
    if (ctx.currentTask) {
      ctx.currentTask.status = "in_progress";
      await persistTaskUpdate(ctx, ctx.currentTask.id);
    }
  }

  // 启动时同步一次：无 active task 时也要清掉/挂上 turn information task，
  // 否则 termination 层拿不到正确的 currentTask，容易空转到硬上限。
  syncLoopTask(ctx);

  // 任务清单工具顺序路径闭包（任务图路径由调度器经 opts.updateTasks 注入，
  // 这里不覆盖）：直接改共享的 ctx.tasks——applyTaskListOps 原地修改保持数组
  // 引用，text-branch 的任务推进与 react-llm-call 每轮重注入的
  // formatCurrentTaskContext 看到的都是同一份；持久化走既有 persistTaskUpdate
  // 通路（task_update 事件下发 UI，Spec 任务另写回 .active meta）。
  if (ctx.taskDriven && !opts.singleSpecTask && !ctx.opts.updateTasks) {
    ctx.toolCtx.updateTasks = async (ops) => {
      const applied = applyTaskListOps(ctx.tasks, ops);
      if (!applied.ok) return applied;
      await persistTaskUpdate(ctx, ctx.currentTask?.id ?? null);
      return { ok: true, summary: applied.summary };
    };
  }

  // task-driven 但没有任何可执行 pending/in_progress 任务：直接收尾，不要再进 LLM 循环。
  if (ctx.taskDriven && !ctx.currentTask) {
    return exitNoPendingTasks(ctx);
  }

  // task-driven 模式下，每个子任务独立享有 maxIter 次迭代预算，
  // 因此全局循环上限 = maxIter × 子任务数量。
  const totalIterBound = ctx.taskDriven ? maxIter * Math.max(ctx.tasks.length, 1) : maxIter;
  // 会话级生存期（projectTurn 等价物，index.js:L465,L483-L516）：首次触达时
  // 从收据 journal（重启恢复）+ 会话转录重建 bank/计划/前驱回执，跨请求、跨
  // runReActLoop 存活；之后复用 store 内的活状态。Explore 子代理循环同样参与
  // （子 agent 复用父 sessionId，与主会话共享同一 journal/bank）。
  const replayWorkspaceRoot = opts.workspaceRoot ?? toolCtx.workspaceRoot;
  const knownToolNames = new Set(toolsFinal.map((t) => t.function.name));
  const replaySession = opts.guardedReplay !== undefined
    ? await loadGuardedReplaySession(replayWorkspaceRoot, opts.sessionId, history, knownToolNames)
    : null;
  const explicitReplayRecordIds = new Set((opts.guardedReplay ?? []).map((record) => record.id));
  const guardedReplayBank = opts.guardedReplay !== undefined
    ? createGuardedReplayBank([...opts.guardedReplay, ...(replaySession?.learnedRecords ?? [])])
    : undefined;
  // 学习保持运行内语义（只观察本次 loop 的相邻慢调用）；跨请求恢复的是回放
  // 回执与已登记记录，不用上一请求的尾回执做跨请求学习，避免 A↔B 乒乓转移。
  let learningPredecessor: GuardedReplayReceipt | null = null;
  let guardedReplayReceipt: GuardedReplayReceipt | null = replaySession?.lastReceipt ?? null;
  let guardedReplaySteps = 0;
  const completedGuardedReplayRecordIds = replaySession?.completedRecordIds ?? new Set<string>();
  // 本次运行内已回放过的记录：一条记录只回放一次，避免记录匹配自身回执后
  // 不经模型决策连续重放、触发 loop 层无进展循环终止。
  const replayedGuardedReplayRecordIds = new Set<string>();
  let guardedReplaySlowModelUsage: import("../observability.ts").NormalizedUsage | undefined;
  // CHISEL_PLAN 供给侧：模型在慢轮预声明的动作库（DAG），root 回执到达后按
  // predecessor_id 位置推进，不要求参数重复（controller.mjs:L489-L499）。
  let chiselPlan: ChiselPlan | null = replaySession?.plan ?? null;
  let chiselPosition = replaySession?.position ?? "root";
  const completedChiselLabels = replaySession?.completedLabels ?? new Set<string>();
  let pendingPlanInvalid = replaySession?.planInvalid ?? false;
  for (let i = 0; i < totalIterBound; i++) {
    // ═══════════════════════════════════════════════════════════════════════════
    // New Termination Check (在迭代开始时检查)
    // ═══════════════════════════════════════════════════════════════════════════
    const terminationExit = await handleTerminationCheck(ctx, i);
    if (terminationExit) return terminationExit;

    // 上一轮的大 read_file 结果在此刻处理：save_extract 登记的摘录替换为压缩视图；
    // 模型看过一轮仍未调用 save_extract 的，替换为「没有你需要的内容」占位。
    const compressedReads = ctx.extractStore.apply(ctx.messages);
    if (compressedReads > 0) {
      writeEventLog({
        category: "react_loop",
        level: "INFO",
        message: "已压缩 read_file 结果（save_extract 摘录或无内容占位）",
        details: { stageId, iteration: i, compressedToolResults: compressedReads },
      });
    }

    // 每轮 LLM 调用前按估算 token 检查：达到阈值时把旧消息压成摘要（保留最近消息），
    // 原地修改 ctx.messages；失败不影响本轮调用。见 react-compact.ts。
    await compactContextIfNeeded(ctx, i);

    if (opts.signal?.aborted) {
      writeEventLog({
        category: "abort",
        message: `ReAct loop 中止 (turn start, iteration ${i}/${maxIter})`,
        details: {
          stageId,
          iteration: i,
          maxIterations: maxIter,
          lastAssistantLen: ctx.lastAssistant.length,
        },
      });
      return finalizeTerminal(ctx, { lastAssistant: ctx.lastAssistant, aborted: true, correctionCount: ctx.correctionCount }, "interrupted");
    }

    // Update working memory with current plan step
    if (ctx.currentStep && ctx.memory.working.taskPlan) {
      ctx.currentStep.status = "in_progress";
      ctx.memory.working.taskPlan.currentStep = ctx.plan!.steps.indexOf(ctx.currentStep);
      ctx.memory.working.taskPlan.progress = `Executing step: ${ctx.currentStep.description}`;
    }

    // Earlier history is compacted before this loop into a separate LLM-generated
    // context message. Do not mutate `history` here: it is the source of truth
    // for the visible and persisted conversation.

    // ── Public decision summary (bounded; no private chain-of-thought) ──
    recordDecision(ctx, {
      iteration: i,
      goal: ctx.currentTask?.executionGuidance ?? ctx.currentStep?.description ?? opts.userMessage.slice(0, 200),
      action: "llm_decide",
      reasonSummary: ctx.currentTask ? "依据当前任务和已收集证据决定下一步" : "依据当前上下文决定下一步",
      expectedObservation: "获得工具结果或可验证的下一步响应",
      timestamp: Date.now(),
    });

    const replayRecords = learningPredecessor || guardedReplaySteps > 0 || replaySession
      ? guardedReplayBank?.records
      : opts.guardedReplay;
    const previousSlowReceipt = learningPredecessor;
    learningPredecessor = null;
    // DAG 路径优先：计划候选的守卫已对当前前驱回执逐字段判定（fail-closed），
    // 与既有「前驱参数 digest 相等」路径并存。
    const planRecords = chiselPlan && guardedReplayReceipt
      ? planRecordsAtPosition(chiselPlan, chiselPosition, guardedReplayReceipt, completedChiselLabels)
      : [];
    const guardedReplayDecision: GuardedReplayDecision | { kind: "fallback"; reason: "not_configured" } = opts.guardedReplay !== undefined
      ? pendingPlanInvalid
        ? { kind: "fallback" as const, reason: "invalid_bank" as const }
        : await selectGuardedReplayWithSelector({
          records: replayRecords ?? [],
          planRecords,
          receipt: guardedReplayReceipt,
          consecutiveSteps: guardedReplaySteps,
          aborted: Boolean(opts.signal?.aborted ?? toolCtx.signal?.aborted),
          completedRecordIds: completedGuardedReplayRecordIds,
          alreadyReplayedRecordIds: replayedGuardedReplayRecordIds,
          slowModelUsage: guardedReplaySlowModelUsage,
          selector: opts.guardedReplaySelector,
        })
      : { kind: "fallback" as const, reason: "not_configured" };
    pendingPlanInvalid = false;

    if (guardedReplayDecision.kind === "execute") {
      const replayCall: ParsedToolCall = {
        id: `guarded_replay_${i}_${guardedReplayDecision.record.id}`,
        name: guardedReplayDecision.record.nextTool,
        arguments: guardedReplayDecision.record.nextArguments,
        rawArguments: JSON.stringify(guardedReplayDecision.record.nextArguments),
      };
      guardedReplaySteps++;
      replayedGuardedReplayRecordIds.add(guardedReplayDecision.record.id);
      // substitution-issued 于派发前入账；公共回放事件延后至原生结果之后发
      // 一次，使 counters 快照包含 substitution（certified）自增——修正快照
      // 滞后一拍（事件 payload 字段不变，向后兼容；结算时机对齐上游
      // tools/result 证书结算，index.js:L360-L418）。
      const issuedCounters = recordGuardedReplayStatus(replaySession, "substitution-issued", guardedReplayDecision.reason);
      // 被跳过请求的正文规模估算：按回放时点的消息转录 + 工具定义估算 token
      // （estimateTokens：CJK≈1/字，拉丁≈0.25/字符）。不含 currentTask/迭代
      // 提示等少量注入，属估算而非 provider 实测；随 executed 事件持久化，
      // 供 conversation-stats 按请求正文累加节省量（替代固定 512/次）。
      const skippedRequestTokens = estimateTokens(
        ctx.messages.map((m) => String(m.content ?? "")).join("\n") + JSON.stringify(ctx.toolsFinal),
      );
      // 回放命中注记（上游 "HarnessMM replay: frozen candidate ... matched its
      // receipt guard" 文案）：随本次工具调用写入消息历史，使对话流可见。
      const replayNote = `HarnessMM replay: frozen candidate ${guardedReplayDecision.record.id} matched its receipt guard; ${replayCall.name} runs without a new model decision.`;
      recordDecision(ctx, {
        iteration: i,
        goal: ctx.currentTask?.executionGuidance ?? ctx.currentStep?.description ?? opts.userMessage.slice(0, 200),
        action: "guarded_replay",
        reasonSummary: `显式登记记录 ${guardedReplayDecision.record.id} 的守卫已命中`,
        expectedObservation: "通过既有工具执行门禁获得新的结构化回执",
        timestamp: Date.now(),
      });
      // 回放不发起模型请求；上一轮用量只用于回放准入，不重复记账。
      // content 传 replayNote：注记随本次工具调用写入 messages/history
      // （executeIterationTools :438-448），使对话流可见回放命中。
      const toolOutcome = await executeIterationTools(ctx, i, [replayCall], replayNote, "tool_calls", {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        source: "estimated",
      });
      const toolSignal = opts.signal ?? toolCtx.signal;
      if (toolSignal?.aborted) {
        return finalizeTerminal(ctx, { lastAssistant: ctx.lastAssistant, aborted: true, correctionCount: ctx.correctionCount }, "interrupted");
      }
      const latest = toolOutcome.executedToolResults.at(-1);
      guardedReplayReceipt = latest
        ? {
          tool: latest.name,
          arguments: latest.arguments,
          result: latest.toolResult,
        }
        : null;
      if (toolOutcome.executedToolResults.length > 0) {
        updateStateAfterTools(ctx.loopState, toolOutcome.executedToolResults);
      }
      let replayCounters = issuedCounters;
      if (guardedReplayReceipt?.result.ok) {
        // certification 于原生结果后入账（上游 tools/result 证书结算，
        // index.js:L360-L418）；公共回放事件延后到此处之后发，携带含 certified
        // 的 counters 快照，修正此前快照滞后一拍（payload 字段不变）。
        replayCounters = recordGuardedReplayStatus(replaySession, "substitution", guardedReplayDecision.reason);
        completedGuardedReplayRecordIds.add(guardedReplayDecision.record.id);
        // 计划候选执行成功后顺 DAG 推进位置（controller.mjs:L499 position=candidate_id）。
        const committed = chiselPlan?.candidates.find(
          (node) => `chisel_${chiselPlan!.sha256.slice(0, 24)}_${node.candidate_id}` === guardedReplayDecision.record.id,
        );
        if (committed) {
          chiselPosition = committed.candidate_id;
          completedChiselLabels.add(committed.candidate_id);
        }
      }
      // 公共回放事件（每次派发一次）：等价上游 "HarnessMM replay: frozen
      // candidate ... matched its receipt guard" 注记 + 证书证据摘要。
      ctx.opts.onEvent?.({
        type: "guarded_replay",
        iteration: i,
        outcome: "executed",
        reason: guardedReplayDecision.reason,
        consecutiveSteps: guardedReplaySteps,
        recordId: guardedReplayDecision.record.id,
        toolName: replayCall.name,
        skippedRequestTokens,
        counters: replayCounters,
        evidence: buildGuardedReplayEvidence({
          recordId: guardedReplayDecision.record.id,
          plan: chiselPlan,
          receipt: guardedReplayReceipt,
          usage: guardedReplaySlowModelUsage,
        }),
        note: replayNote,
      });
      if (replaySession && guardedReplayReceipt) {
        replaySession.lastReceipt = guardedReplayReceipt;
        replaySession.receiptsByCallId.set(replayCall.id, guardedReplayReceipt);
        replaySession.plan = chiselPlan;
        replaySession.position = chiselPosition;
        // 收据落盘（index.js:L237-L254）：写盘失败吞掉，绝不中断模型轮。
        await appendGuardedReplayJournal(replayWorkspaceRoot, opts.sessionId, {
          kind: "receipt", sessionId: opts.sessionId, callId: replayCall.id,
          tool: guardedReplayReceipt.tool, arguments: guardedReplayReceipt.arguments,
          result: guardedReplayReceipt.result, at: Date.now(),
          evidence: buildGuardedReplayEvidence({
            recordId: guardedReplayDecision.record.id,
            plan: chiselPlan,
            receipt: guardedReplayReceipt,
            usage: guardedReplaySlowModelUsage,
          }),
        });
        await appendGuardedReplayJournal(replayWorkspaceRoot, opts.sessionId, {
          kind: "plan_state", sessionId: opts.sessionId,
          planInvalid: false, position: chiselPosition,
          completedLabels: [...completedChiselLabels],
          completedRecordIds: [...completedGuardedReplayRecordIds], at: Date.now(),
        });
      }
      if (!guardedReplayReceipt) {
        guardedReplaySteps = 0;
        const rejectedCounters = recordGuardedReplayStatus(replaySession, "dispatch-rejected", "no_execution_result");
        ctx.opts.onEvent?.({
          type: "guarded_replay",
          iteration: i,
          outcome: "fallback",
          reason: "no_execution_result",
          consecutiveSteps: guardedReplaySteps,
          counters: rejectedCounters,
          evidence: buildGuardedReplayEvidence({
            recordId: guardedReplayDecision.record.id,
            plan: chiselPlan,
            receipt: null,
            usage: guardedReplaySlowModelUsage,
          }),
          note: "Guarded replay dispatch produced no native tool result; the next action returns to the model.",
        });
      }
      continue;
    }
    if (guardedReplayBank && (guardedReplayReceipt || guardedReplayDecision.reason !== "not_configured")) {
      const boundaryType = guardedReplayDecision.reason === "dangerous_command" || guardedReplayDecision.reason === "tool_not_allowlisted"
        ? "dispatch-rejected"
        : "boundary-error";
      const fallbackCounters = recordGuardedReplayStatus(replaySession, boundaryType, guardedReplayDecision.reason);
      ctx.opts.onEvent?.({
        type: "guarded_replay",
        iteration: i,
        outcome: "fallback",
        reason: guardedReplayDecision.reason,
        consecutiveSteps: guardedReplaySteps,
        counters: fallbackCounters,
        note: `Guarded replay boundary declined this candidate (${guardedReplayDecision.reason}); the model will decide the next action.`,
      });
    }
    guardedReplayReceipt = null;
    guardedReplaySteps = 0;

    // ── LLM Call (with retry) ──
    const llmOutcome = await callModelForIteration(ctx, i);
    if (llmOutcome.kind === "exit") return llmOutcome.result;
    if (opts.signal?.aborted) {
      return finalizeTerminal(ctx, { lastAssistant: ctx.lastAssistant, aborted: true, correctionCount: ctx.correctionCount }, "interrupted");
    }
    const response = llmOutcome.response;
    const content = llmOutcome.content;
    const finishReason = llmOutcome.finishReason;
    const responseUsage = llmOutcome.responseUsage;
    guardedReplaySlowModelUsage = responseUsage;

    const choice = response.choices[0]!.message;

// ── Parse tool calls ──
    const parsed = parseToolCallsFromAssistant({
      content,
      toolCalls: choice.tool_calls,
    });

    const known = new Set(ctx.toolsFinal.map((t) => t.function.name));

    // Normalize tool names through the alias map so weaker LLMs that output
    // "Read" / "Write" / "Edit" get routed to the correct built-in tools
    // instead of being silently dropped.
    const normalized = parsed.map((c) => ({
      ...c,
      name: normalizeToolName(c.name),
    }));

    // violateDispatch 等价（上游 index.js:L338-L356 tools/execute 拦截、
    // controller.mjs:L599）：chisel_ 前缀冻结调度由控制器派发（guarded_replay_
    // 前缀 id），模型自发的 chisel_ 前缀调用一律 fail-closed 拒绝执行并记
    // dispatch-rejected，绝不放行。
    const forgedDispatches = normalized.filter((c) => isForgedChiselDispatch(c));
    for (const uc of forgedDispatches) {
      recordGuardedReplayStatus(replaySession, "dispatch-rejected", "forged_dispatch");
      const msg = `Dispatch rejected: "${uc.name}" carries a chisel_ dispatch id/name, but frozen candidates are controller-owned; the model must not re-issue them.`;
      ctx.messages.push({
        role: "tool",
        tool_call_id: uc.id,
        name: uc.name,
        content: `Error: ${msg}`,
      });
      ctx.history.push({ role: "tool", id: uc.id, content: `Error: ${msg}`, toolName: uc.name, toolArgs: uc.arguments, ok: false });
    }

    // Collect calls whose name, even after normalization, does not match any
    // known tool — surface them as a synthetic tool-result error so the model
    // learns the correct name instead of repeating the mistake.
    const unknownCalls = normalized.filter((c) => !known.has(c.name) && !isForgedChiselDispatch(c));
    const calls = normalized.filter((c) => known.has(c.name) && !isForgedChiselDispatch(c)
      && (!opts.singleSpecTask || (
      !SPEC_TASK_WORKFLOW_TOOLS.has(c.name) &&
      // A prose example of a terminal call is not a task outcome.
      ((c.name !== SPEC_TASK_OUTCOME_TOOL && c.name !== "report_blocker") || Boolean(choice.tool_calls?.length))
    )));

    // ── CHISEL_PLAN 供给侧解析（严格当前轮校验，fail-closed）──
    // 解析失败只作废动作库并发 invalid_bank 事件，绝不影响已交付的模型响应
    // （上游 index.js:L590-L619 gate='invalid-bank' 不重生成响应）。
    // 解析在过滤之后：root 锚定到过滤后仍会执行的调用（OpenAI 形态一条消息
    // 可带多个 tool_calls，未知/伪造/spec 调用会被剔除；上游 pi 形态按
    // expected.id 精确锚定 root 回执，controller.mjs:L477-L484）。
    if (guardedReplayBank && opts.guardedReplayPlan !== false) {
      // objective = 会话中最近的用户目标文本（controller.mjs:L513-L518：bank
      // 声明前最后一条用户消息的 text 片段，不含历史转录）。history 无用户行
      // 时退回 opts.userMessage（本轮请求的用户输入）。
      const lastUserTurn = [...history].reverse().find((turn) => turn.role === "user");
      const planObjective = lastUserTurn ? [lastUserTurn.content] : opts.userMessage ? [opts.userMessage] : [];
      try {
        // 与 executeIterationTools 的 openaiCalls 同一 id 生成规则（c.id ||
        // call_<stageId>_<i>_<idx>），保证 root.id 与真实执行/history 行一致。
        const planCalls = calls.map((c, idx) => ({
          id: c.id || `call_${stageId}_${i}_${idx}`, name: c.name, arguments: c.arguments,
        }));
        // 多调用批次：协议要求声明写在其 root 调用之前，批次首个幸存调用即
        // 声明绑定的 root（firstCallId 锚定）；锚定不到仍 fail-closed 拒绝。
        const declared = parseChiselPlan(content, planCalls, known, undefined, llmOutcome.reasoning,
          planCalls.length === 1 ? planCalls[0]!.id : undefined,
          planCalls.length > 1 ? planCalls[0]!.id : undefined);
        if (declared) {
          // objective+candidates 联合字节门（controller.mjs:L513-L519）：超限
          // 整 plan 作废（PlanContractError→invalid_bank），绝不截断。
          assertPublicBytesWithinBudget(planObjective, declared.candidates);
          // 白名单外的候选在准入层仍会被拒；这里保留声明原样以便事件可观测。
          recordGuardedReplayStatus(replaySession, "bank");
          chiselPlan = declared;
          chiselPosition = "root";
          completedChiselLabels.clear();
          if (replaySession) {
            replaySession.plan = declared;
            replaySession.position = "root";
            replaySession.completedLabels.clear();
            replaySession.planInvalid = false;
            // journal 记录承载声明的通道（content 优先，与 parseChiselPlan 一致）：
            // 声明在 reasoning_content 时落 reasoning 文本，保证宿主重启后仍可从
            // journal 重建该 plan；content 仅含围栏引用等无效标签的极端情形下水合
            // 宽松解析返回 null（fail-closed，不回放），不影响安全语义。
            // 通道判定与解析入口同口径（hasPlanDeclaration 剥离围栏后判定），
            // 避免 content 仅含围栏引用而真实声明在 reasoning 时落错通道丢 plan。
            const planJournalText = hasPlanDeclaration(content) ? content : llmOutcome.reasoning;
            await appendGuardedReplayJournal(replayWorkspaceRoot, opts.sessionId, {
              kind: "plan", sessionId: opts.sessionId, text: planJournalText,
              root: declared.root, at: Date.now(),
            });
          }
        }
      } catch {
        chiselPlan = null;
        pendingPlanInvalid = true;
        recordGuardedReplayStatus(replaySession, "boundary-error", "invalid_bank");
        if (replaySession) {
          replaySession.plan = null;
          replaySession.planInvalid = true;
          await appendGuardedReplayJournal(replayWorkspaceRoot, opts.sessionId, {
            kind: "plan_state", sessionId: opts.sessionId,
            planInvalid: true, position: "root", completedLabels: [], completedRecordIds: [], at: Date.now(),
          });
        }
      }
    }

    // If there were unknown tool names, inject their errors as tool results
    // so the model sees the feedback in the same turn.
    if (unknownCalls.length > 0) {
      for (const uc of unknownCalls) {
        const suggestion = findClosestToolName(uc.name, known);
        const msg = suggestion
          ? `Unknown tool "${uc.name}". Did you mean "${suggestion}"? Use the exact tool name as defined.`
          : `Unknown tool "${uc.name}". Available tools: ${[...known].sort().join(", ")}.`;
        ctx.messages.push({
          role: "tool",
          tool_call_id: uc.id,
          name: uc.name,
          content: `Error: ${msg}`,
        });
        ctx.history.push({ role: "tool", id: uc.id, content: `Error: ${msg}`, toolName: uc.name, toolArgs: uc.arguments, ok: false });
      }
    }

  // ── 弱模型容错状态说明 ──
  // prevIterHadToolCalls 只由两个分支各自维护，不能在这里无条件覆盖（旧代码在此处
  // 赋 `calls.length > 0`，导致进入下方纯文本分支时该值恒为 false，工具执行后的
  // 纯文本 nudge 从未触发过——"总中断"bug 的直接原因）：
  // - 工具执行分支置 true（下一轮若为纯文本响应，nudge 才有依据）；
  // - 纯文本分支开头保留旧值用于判断，随即置 false（"只给一次额外机会"，
  //   模型连续两轮纯文本则尊重其结束意图，避免 nudge→文本→nudge 死循环）。
  // postToolTextNudgeCount 保持单调策略：一旦 nudge 消耗就不回退，
  // 在整个循环生命周期内只增不减，达到上限后不再注入 nudge。
  // ── 文档交付后若模型仍试图调用工具，强制停止等待用户确认 ──
  if (ctx.documentDelivered && calls.length > 0) {
    logReasoningStep(ctx.reasoningTrace, {
      type: "observation",
      content: "Model attempted tool calls after document delivery, force-stopping to await user confirmation",
      timestamp: Date.now(),
    });
    const fallback = ctx.lastAssistant || lastAssistantSummaryFromHistory(ctx.history) || `Document ${ctx.deliveredDocName} has been generated. Awaiting your confirmation before continuing.`;
    return finalizeSuccess(ctx, { lastAssistant: fallback, aborted: false, awaitingUserConfirmation: true, correctionCount: ctx.correctionCount });
  }

  // ── No tool calls: text response → reflect and finish ──
  if (calls.length === 0) {
    const textOutcome = await handleTextResponse(ctx, i, content, finishReason, responseUsage);
    if (textOutcome.kind === "return") return textOutcome.result;
    continue;
  }

  // ── Execute tools ──
    const toolSignal = opts.signal ?? toolCtx.signal;
    if (toolSignal?.aborted) {
      return finalizeTerminal(ctx, { lastAssistant: ctx.lastAssistant, aborted: true, correctionCount: ctx.correctionCount }, "interrupted");
    }
    const touchedBefore = toolCtx.touchedPaths?.length ?? 0;
    const toolOutcome = await executeIterationTools(ctx, i, calls, content, finishReason, responseUsage);
    const touchedThisIteration = toolCtx.touchedPaths?.slice(touchedBefore) ?? [];
    if (toolSignal?.aborted) {
      writeEventLog({
        category: "abort",
        message: `ReAct loop 中止 (after tools, iteration ${i})`,
        details: {
          stageId,
          iteration: i,
          totalToolCalls: ctx.totalToolCalls,
          lastAssistantLen: ctx.lastAssistant.length,
        },
      });
      return finalizeTerminal(ctx, { lastAssistant: ctx.lastAssistant, aborted: true, correctionCount: ctx.correctionCount }, "interrupted");
    }

    const { executedToolResults, openaiCalls, nextTi } = toolOutcome;
    if (executedToolResults.length > 0) {
      updateStateAfterTools(ctx.loopState, executedToolResults);
    }
    // CHISEL_PLAN 锚定 root 回执（controller.mjs:L477-L484：root 结果按 call id
    // 精确匹配，与同批其余调用无关）：声明轮 root 与唯一调用同轮，即使该调用被
    // 过滤/跳过（批次残余）或与其他调用同批，root 的原生回执仍是合法前驱；
    // 无声明时保持「单结果批次才构成前驱」的原语义（fail-closed 不放宽）。
    const anchoredRoot = chiselPlan
      ? executedToolResults.find((executed) => executed.id === chiselPlan!.root.id)
      : undefined;
    const predecessor = anchoredRoot ?? (executedToolResults.length === 1 ? executedToolResults[0] : undefined);
    guardedReplayReceipt = predecessor
      ? {
        tool: predecessor.name,
        arguments: predecessor.arguments,
        result: predecessor.toolResult,
      }
      : null;
    guardedReplaySteps = 0;
    if (replaySession) {
      replaySession.lastReceipt = guardedReplayReceipt;
      // Like the upstream ledger's receipt loop, persist every native result by
      // its matching call id（按 executed.id 关联：跳过/过滤造成的下标错位曾把
      // 回执记到别的 callId 上，导致跨请求恢复 missing_receipt）。
      for (const executed of executedToolResults) {
        const callId = executed.id;
        if (!callId) continue;
        const receipt = { tool: executed.name, arguments: executed.arguments, result: executed.toolResult };
        replaySession.receiptsByCallId.set(callId, receipt);
        await appendGuardedReplayJournal(replayWorkspaceRoot, opts.sessionId, {
          kind: "receipt", sessionId: opts.sessionId, callId,
          tool: receipt.tool, arguments: receipt.arguments, result: receipt.result, at: Date.now(),
          evidence: buildGuardedReplayEvidence({
            recordId: null,
            plan: chiselPlan,
            receipt,
            usage: guardedReplaySlowModelUsage,
          }),
        });
      }
    }

    // ── 交还用户：report_blocker 已调用，本轮正常结束 ──
    // 放在 auto-fix 之前：auto-fix 会把模型重新拉回自主循环，而 handoff 的整个目的
    // 就是退出自主循环。剩余的类型错误留给下一轮，present_changes 仍会展示改动。
    if (ctx.handoffRequested) {
      // 剩余调用不再执行：按原顺序补记占位 tool result，保持协议与 history 确定性。
      let ti = nextTi;
      while (ti < calls.length) {
        recordSkippedCall(ctx, calls[ti]!, openaiCalls[ti]!.id);
        ti++;
      }
      const summary = ctx.handoffReport || ctx.lastAssistant || "Control has been handed back to you. Please review the explanation above.";
      logReasoningStep(ctx.reasoningTrace, {
        type: "observation",
        content: "Model called report_blocker to hand back control, stopping autonomous progression this turn",
        timestamp: Date.now(),
      });
      ctx.history.push({ role: "assistant", content: summary });
      opts.onEvent?.({ type: "assistant_delta", text: summary });
      return finalizeTerminal(ctx, {
        lastAssistant: summary,
        aborted: false,
        handoffRequested: true,
        documentWorkflow: ctx.documentWorkflowUpdate,
        correctionCount: ctx.correctionCount,
      }, "blocked");
    }

    // ── 结构性收口：submit_report 已调用，本轮以提交的交付物成功收尾 ──
    // Explore 子代理的机械出口：模型不再需要"自发输出纯文本"才算完成，
    // 交付文本从工具参数直达终态，绕开弱模型永不收敛的失败模式。
    if (ctx.submittedToolName) {
      // 剩余调用不再执行：按原顺序补记占位 tool result，保持协议与 history 确定性。
      let ti = nextTi;
      while (ti < calls.length) {
        recordSkippedCall(ctx, calls[ti]!, openaiCalls[ti]!.id);
        ti++;
      }
      const submittedReport = ctx.submittedText.trim() || ctx.lastAssistant.trim();
      logReasoningStep(ctx.reasoningTrace, {
        type: "observation",
        content: `Subagent submitted the final deliverable via ${ctx.submittedToolName}; ending the loop with it as the final report`,
        timestamp: Date.now(),
      });
      if (submittedReport) {
        ctx.history.push({ role: "assistant", content: submittedReport });
        opts.onEvent?.({ type: "assistant_delta", text: submittedReport });
      }
      return finalizeSuccess(ctx, {
        lastAssistant: submittedReport,
        aborted: false,
        correctionCount: ctx.correctionCount,
      });
    }

    // 当前工具批次执行完毕后交付 Spec 文档，等待用户评审。
    if (ctx.documentDelivered && !ctx.specTaskReport) {
      const links = formatGeneratedFileLinks(ctx.generatedFiles);
      const stage = ctx.documentWorkflowUpdate?.stage;
      const deliveredSummary = appendGeneratedFileLinks(
        stage === "awaiting_spec_confirmation"
          ? "需求文档已生成。看完后，可以直接说你想继续生成设计，还是调整需求。"
          : stage === "awaiting_design_confirmation"
            ? "设计文档已生成。看完后，可以直接说你想继续生成任务清单，还是调整设计。"
            : stage === "awaiting_tasks_confirmation"
              ? "任务清单已生成。准备好后，在预览中点击任务旁的「执行」或顶部的「全部执行」。"
              : `Document generated: ${ctx.deliveredDocName}.`,
        links,
      );
      logReasoningStep(ctx.reasoningTrace, {
        type: "observation",
        content: `Document deliverable detected (${ctx.deliveredDocName}); pausing for review`,
        timestamp: Date.now(),
      });
      ctx.history.push({ role: "assistant", content: deliveredSummary });
      opts.onEvent?.({ type: "assistant_delta", text: deliveredSummary });
      return finalizeSuccess(ctx, {
        lastAssistant: deliveredSummary,
        aborted: false,
        awaitingUserConfirmation: true,
        documentWorkflow: ctx.documentWorkflowUpdate,
        correctionCount: ctx.correctionCount,
      });
    }

    if (ctx.specTaskReport) {
      for (let ti = nextTi; ti < calls.length; ti++) recordSkippedCall(ctx, calls[ti]!, openaiCalls[ti]!.id);
    }
    // ── Auto-Fix Verification: auto type-check after file modifications ──
    const dirtyFiles = opts.singleSpecTask ? [...new Set(touchedThisIteration)] : getDirtyFiles(calls);
    if (dirtyFiles.length > 0) ctx.hadFileModifyingTools = true;
    if (opts.singleSpecTask && ctx.taskRunState && dirtyFiles.length > 0) {
      // A check from before the latest edit cannot authorize completion.
      ctx.taskRunState = {
        ...ctx.taskRunState,
        verification: createTaskRunState(opts.sessionId).verification,
      };
    }
    if (autoFixEnabled && dirtyFiles.length > 0 && opts.mode !== "spec" && opts.enableAutoFix !== false
      && (!opts.singleSpecTask || (ctx.specTaskReport?.status !== "failed" && opts.enableVerification !== false))) {
      const changes = toolCtx.projectInformationChanges;
      const verifiedCommands: Promise<void>[] = [];
      const fixResult = await autoFixAfterTools(
        toolCtx.workspaceRoot,
        dirtyFiles,
        ctx.autoFixState,
        {
          maxAttempts: autoFixMaxAttempts,
          autoTypeCheck: true,
          onSuccessfulCommand: changes ? (command) => { verifiedCommands.push(changes.recordVerification(command)); } : undefined,
          onEvent: (e) => {
            if (e.type === "fix_error") {
              logReasoningStep(ctx.reasoningTrace, {
                type: "observation",
                content: e.message,
                timestamp: Date.now(),
              });
            }
          },
        },
      );
      await Promise.all(verifiedCommands);
      if (fixResult.finalVerification) {
        applyRunEvent(ctx, {
          type: "verification_completed",
          taskId: opts.sessionId,
          result: fixResult.finalVerification,
        });
        applyRunEvent(ctx, {
          type: "repair_completed",
          taskId: opts.sessionId,
          attempt: fixResult.attempts,
          resolved: fixResult.resolved,
        });
      }
      // semantic_diff「移除了导出」等建议性警告：不弹窗、不中断。
      // 硬错误达修复上限：不中断主流程，记录失败摘要，后续在最终报告中提示。
      if (fixResult.exhausted && !isAdvisoryVerificationResult(fixResult.finalVerification)) {
        ctx.autoFixFailureSummary = `自动修复失败（已尝试 ${autoFixMaxAttempts} 次）：${fixResult.summary}`;
        // 不重置 autoFixState：后续 auto-fix 调用会立即识别为已耗尽，避免无限重试。
      }
      // Inject verification error messages into the conversation for the next LLM turn.
      // 只注入到 messages（LLM 上下文），不写入 history（不展示为独立用户消息）。
      for (const msg of fixResult.injectedMessages) {
        ctx.messages.push(msg);
      }
      if (fixResult.resolved) {
        // Reset fix state on clean verification
        ctx.autoFixState.dirtyFiles = [];
        ctx.autoFixState.fixAttempts = 0;
        ctx.autoFixState.hasUnresolvedErrors = false;
      }
    }

    if (ctx.specTaskReport) {
      const { result, status } = ctx.specTaskReport;
      ctx.history.push({ role: "assistant", content: result });
      opts.onEvent?.({ type: "assistant_delta", text: result });
      const response: ReActReturn = {
        lastAssistant: result,
        aborted: false,
        correctionCount: ctx.correctionCount,
        specTaskSubmission: {
          status, result,
          requiresVerification: ctx.hadFileModifyingTools || ctx.autoFixState.hasUnresolvedErrors,
        },
        taskRunState: ctx.taskRunState,
        snapshotRef: ctx.turnSnapshot ?? undefined,
      };
      return status === "failed"
        ? finalizeTerminal(ctx, { ...response, blocked: true, blockedReason: result }, "failed")
        : response;
    }

    // 只学习相邻的慢模型单调用；过滤后的残余批次和验证/修复轮不成为学习证据。
    if (guardedReplayBank && guardedReplayReceipt && parsed.length === 1 && calls.length === 1 && dirtyFiles.length === 0) {
      const learnedBefore = guardedReplayBank.records.length;
      guardedReplayBank.observe(previousSlowReceipt, [guardedReplayReceipt], completedGuardedReplayRecordIds);
      learningPredecessor = guardedReplayReceipt;
      if (replaySession && previousSlowReceipt && guardedReplayBank.records.length > learnedBefore) {
        // learned 记录随会话 store 存活（ledger 语义），转移原样落盘，
        // 恢复时重跑 observe 门槛而不是信任序列化记录。
        const learned = guardedReplayBank.records.at(-1)!;
        if (!explicitReplayRecordIds.has(learned.id)) {
          replaySession.learnedRecords.push(learned);
          await appendGuardedReplayJournal(replayWorkspaceRoot, opts.sessionId, {
            kind: "learned", sessionId: opts.sessionId,
            predecessor: previousSlowReceipt, next: guardedReplayReceipt,
            completedRecordIds: [...completedGuardedReplayRecordIds], at: Date.now(),
          });
        }
      }
    }

    logReasoningStep(ctx.reasoningTrace, {
      type: "action",
      content: `Executed ${calls.length} tool calls: ${calls.map((c: typeof calls[0]) => c.name).join(", ")}`,
      timestamp: Date.now(),
    });
  }

  writeEventLog({
    category: "react_loop",
    message: `ReAct loop 退出: 达到最大迭代限制 (${maxIter})`,
    details: {
      stageId,
      maxIter,
      totalToolCalls: ctx.totalToolCalls,
      postToolTextNudgeCount: ctx.postToolTextNudgeCount,
      lastAssistantChars: ctx.lastAssistant.length,
    },
  });
  if ((opts.signal ?? toolCtx.signal)?.aborted) {
    return finalizeTerminal(ctx, { lastAssistant: ctx.lastAssistant, aborted: true, correctionCount: ctx.correctionCount }, "interrupted");
  }
  const isExploreLoop = opts.exploreLoop === true;
  opts.onEvent?.({
    type: "warning",
    message: isExploreLoop
      ? `Explore 调研预算已耗尽（${maxIter} 次迭代），将基于已收集的证据强制生成报告。`
      : `已达到最大迭代限制（${maxIter} 次），任务可能尚未完成。可在流水线设置中调高"Max model/tool iterations"后重试。`,
  });

  const blockedReason = `已达到最大迭代限制（${maxIter} 次）`;
  // 没有任何结论文本时，先做一次无工具的强制总结，保证父智能体拿到
  // 已收集到的发现，而不是空占位语。未启用（主循环）时沿用历史摘要兜底。
  let finalText: string;
  if (isExploreLoop && opts.forcedFinalReportOnLimit) {
    // Explore 子代理调研循环：过渡性文本（"现在读取X…"）不算报告，一律
    // 按最终报告契约强制收口，维持 blocked，让父级看到 partial 标注
    // （发现可能不完整是事实）。
    const forced = await forcedFinalReportWithStatus(ctx, blockedReason);
    finalText = forced.text;
  } else if (opts.forcedFinalReportOnLimit && !ctx.lastAssistant.trim()) {
    finalText = await forcedFinalReport(ctx, blockedReason);
  } else {
    finalText =
      ctx.lastAssistant ||
      lastAssistantSummaryFromHistory(ctx.history) ||
      "(max iterations reached)";
  }

  if ((opts.signal ?? toolCtx.signal)?.aborted) {
    return finalizeTerminal(ctx, { lastAssistant: finalText, aborted: true, correctionCount: ctx.correctionCount }, "interrupted");
  }
  // 达迭代上限不是成功：标记 blocked，避免绕过成功门禁。
  return finalizeTerminal(ctx, {
    lastAssistant: finalText,
    aborted: false,
    blocked: true,
    blockedReason,
    correctionCount: ctx.correctionCount,
  }, "failed");
}
