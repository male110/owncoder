/**
 * Shared types for stage handlers.
 * 
 * These types define the context and state passed between stage handlers in the
 * pipeline scheduler.
 */

import type { ChatMessage, ToolDef } from "@owncoder/llm";
import type { ModelRef, PipelineNode } from "@owncoder/settings";
import type { contextBudgets, ContextBudget, FixedSegments } from "../../budget.ts";
import type { Tracer } from "../../observability.ts";
import type { ToolContext } from "../../execute.ts";
import type { AgentPlan, ReasoningTrace } from "../../agent-reasoning.ts";
import type { MemoryManager } from "../../memory.ts";
import type { classifyTask } from "../../model-coordinator.ts";
import type { AgentLoopOpts, ChatTurn, DocumentWorkflowState } from "../types.ts";
import type { GitSnapshotAnchor } from "../../checkpoint.ts";
import type { ContextControlState } from "../context-control.ts";
import type { TaskItem, TaskRelevantHistory } from "../../../plans.ts";

// ── Scheduler State (shared mutable across handlers) ───────────

export interface SchedulerState {
  lastAssistant: string;
  correctionCount: number;
  currentPlan: AgentPlan | null;
  /** Per-turn evidence-backed information requirements; never persisted to an active plan. */
  turnInformationTask: TaskItem | null;
  /** Set true once history + user message have been pushed into `messages`. */
  userMessageInjected: boolean;
  budgetUsed: number;
  /** Per-turn indexed-source receipts and output projection settings. */
  contextControl?: ContextControlState;
  aborted: boolean;
  /** A document deliverable was written; do not run later autonomous stages. */
  awaitingUserConfirmation: boolean;
  /**
   * The turn was handed back to the user via report_blocker. Suppresses the
   * autonomous follow-up stages (verify / post_verify) but still lets
   * present_changes run, so the user sees any diff alongside the blocker.
   */
  handoffRequested: boolean;
  /** Cross-turn document workflow update emitted by ReAct after a PRD/TDD write. */
  documentWorkflow?: DocumentWorkflowState | null;
  /**
   * 本轮首个文件修改工具执行前所建 git 快照的锚点（ZCode 式 hidden ref）；
   * turn 层 persistCheckpoint 引用它替代复制文件。
   */
  snapshotRef?: GitSnapshotAnchor | null;
  /** A stage produced the whole reply locally; stop all remaining pipeline stages. */
  shortCircuited: boolean;
  /**
   * First verify node visited during this turn. The single endpoint in
   * `loop.ts` uses it to issue ONE final LLM verification report (instead of
   * one per verify node). Null if no verify node ran.
   */
  verifyNodeForReport: PipelineNode | null;
  /** A ReAct stage could not proceed without additional user input/context. */
  blocked: boolean;
  blockedReason?: string;
  /** Native dispatch_agent tool call requested by the decomposition model. */
  planRequested?: boolean;
  /** 本轮计划审批结果；保存成功后等待下一轮批准。 */
  planApproval?: "pending_approval" | "approved" | "rejected" | "needs_revision" | "unavailable" | null;
  /** 已保存并回读验证的当前计划版本。 */
  plannerPlan?: import("../../../plans.ts").PlannerPlan;
  /** User feedback returned while revising or rejecting the generated plan. */
  planApprovalFeedback?: string;
  /** 仅在具体文件版本获批后设置的完整正文；执行前须再次校验。 */
  approvedAgentPlan?: string;
  /** 实际采用的计划及成功任务快照；后置验证通过后才能归档。 */
  executedPlan?: { path: string; tasks: import("../../../plans.ts").TaskItem[]; requiresPlanSeal?: boolean };
  /** 仅记录已满足的普通 Planner 后验契约；缺省时不能归档。 */
  planPostVerify?: "passed" | "no_changed_files";
  /** 本轮统一任务运行状态（由 ReAct 回写）。 */
  taskRunState?: import("../../../task-run.ts").TaskRunState | null;
  specTaskSubmission?: import("../single-spec-task.ts").SpecTaskSubmission;
  specTaskApprovalBlocked?: boolean;
  /** 成功门禁拒绝。 */
  successRejected?: boolean;
  /** post_verify 发生硬失败；禁止随后生成成功型验证报告。 */
  postVerifyFailed?: boolean;
  /** Fixed segment sizes measured during context_gather. */
  fixedSegments?: FixedSegments;
  /** Token-based context budget from context_gather (taskDecomposition=0). */
  tokenBudget?: ContextBudget;
  /** Token count of the task decomposition output (set by task_decompose). */
  decomposeTokens: number;
  /** 任务分解重试次数（用于控制历史召回工具提供次数：前两次提供，第三次不提供）。 */
  decomposeCount: number;
  /** Index of this turn in `.owncoder/sessions/{id}.rounds.json` after decompose persist. */
  roundIndex?: number;
  /** Raw task decomposition result (for history recall). */
  rawDecompose?: {
    intent: string;
    userConstraints?: string[];
    /** 任务相关历史：与 tasks 同级，简单任务无分解时仍有历史可复用。 */
    relevantHistory?: TaskRelevantHistory;
    tasks: Array<{
      id: string;
      title?: string;
      /** 执行指引：指导下属如何完成该任务。 */
      executionGuidance: string;
      kind?: "implementation" | "verification";
      dependsOn?: string[];
    }>;
  };
}

// ── Handler Context ────────────────────────────────────────────

export interface SchedulerContext {
  opts: AgentLoopOpts;
  /** 原始聊天输入；执行计划时 opts.userMessage 可能包含仅供模型使用的计划正文。 */
  readonly originalUserMessage?: string;
  messages: ChatMessage[];
  history: ChatTurn[];
  memory: MemoryManager;
  tracer: Tracer;
  reasoningTrace: ReasoningTrace;
  toolCtx: ToolContext;
  toolsFinal: ToolDef[];
  model: ModelRef;
  budgets: ReturnType<typeof contextBudgets>;
  state: SchedulerState;
  hasToolStage: boolean;
  hasExecute: boolean;

  taskClassification: ReturnType<typeof classifyTask>;
  /** Legacy load_anchors node (undefined after migration; kept for backward compat). */
  anchorsNode: PipelineNode | undefined;
}

export interface StageHandlerContext extends SchedulerContext {
  node: PipelineNode;
}

export interface StageHandler {
  run(ctx: StageHandlerContext): Promise<void>;
}
