/**
 * Task decomposition stage handler and related utilities.
 *
 * This module handles the task_decompose pipeline node, which analyzes the user's
 * request and breaks it down into tasks with execution guidance and dependencies.
 * The decomposition result feeds the subsequent ReAct task driver.
 *
 * 拆分说明：会话历史解析（decompose-history.ts）、分解上下文装配（decompose-context.ts）、
 * 答案解析与兜底分解（decompose-answer.ts）、历史相关度召回（decompose-relevance.ts）
 * 已分别移入同目录簇模块；本文件保留 stage 入口核心逻辑并原样转供全部历史导出，
 * 消费方导入路径不变。
 */

import {
  assertLlmAuth,
  chatCompletionStream,
  writeEventLog,
  type ChatMessage,
} from "@owncoder/llm";
import {
  BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT,
  BUILTIN_TASK_DECOMPOSE_PROMPT,
  type ModelRef,
} from "@owncoder/settings";
import { contextBudgets } from "../../budget.ts";
import { normalizeUsage } from "../../observability.ts";
import type { Tracer } from "../../observability.ts";
import {
  logReasoningStep,
  type AgentPlan,
  type ReasoningTrace,
} from "../../agent-reasoning.ts";
import { MemoryManager } from "../../memory.ts";
import { withRetry } from "../../model-coordinator.ts";
import { emitStage, resolveStageModel } from "../stages.ts";
import type { AgentLoopOpts } from "../types.ts";
import { parseApprovedPlanTasks, readPlannerPlan, type TaskItem } from "../../../plans.ts";
import type { StageHandler } from "./types.ts";
import { DISPATCH_AGENT_TOOL_DEF } from "../../enhanced-tools/subagent.ts";
import { PLANNER_SUBAGENT_TYPE } from "../../subagent/planner-subagent.ts";
import { runAgentPlanner } from "./planner.ts";
import type { ToolCall, ToolDef } from "@owncoder/llm";

/** 任务分解只提供 Planner；其他阶段仍可使用 Explore。 */
export const DECOMPOSE_PLANNER_TOOL_DEF: ToolDef = {
  ...DISPATCH_AGENT_TOOL_DEF,
  function: {
    ...DISPATCH_AGENT_TOOL_DEF.function,
    description:
      "Only for complex, high-impact changes that need repository-grounded planning and separate user approval: a core change spanning multiple modules or files whose feasibility must be judged against the actual repository code, file structure, and call relationships; an approach with several possible implementation paths whose change scope, risk, and impact must be weighed; or any plan that the user must approve before implementation. " +
      "The Planner researches the repository in its own isolated read-only context and returns a free-form plan; it is strictly read-only and never implements the plan. " +
      "Never dispatch Explore in task decomposition. Do not invoke Planner for a pure question or status inquiry (asking what was changed, whether a previous change exists, or how something currently works), a discussion or confirmation, a small single-file change, a local function adjustment, ordinary script or migration-file writing, creating a new database table or table-creation script, a local fix, or a task with an already clear implementation path — return the usual task JSON or hand it to the executor instead.",
    parameters: {
      ...(DISPATCH_AGENT_TOOL_DEF.function.parameters as Record<string, unknown>),
      // 续接仅对 Explore 开放：Planner 是结构性一次性子代理（计划提交即结束），
      // 不得从基类 schema 继承 continueAgentId。
      properties: {
        relevantHistory: (DISPATCH_AGENT_TOOL_DEF.function.parameters as Record<string, any>).properties.relevantHistory,
        agent_type: {
          type: "string",
          enum: [PLANNER_SUBAGENT_TYPE],
          description: "Planner only; repository research is performed by the Planner itself.",
        },
        task: {
          type: "string",
          description:
            "Describe the solution proposal to produce for a complex modification (not a research question or search request). Give the Planner the material it needs: 改动目标 (change goal) — what the change achieves; 已知锚点 (known anchors) — exact confirmed file paths, symbols, line numbers, and call relations, so the Planner never re-locates them; 已有结论与依据 (established conclusions and their evidence) — what is already decided and why; 约束条件 (constraints) — scope boundaries, compatibility requirements, conventions, and modules that must not change; 待确认的未知点 (open questions) — the specific questions the Planner must resolve through its own read-only research. " +
            "The deliverable is a feasible solution proposal in free-form text: there is no fixed format, required section list, step field template, or task breakdown. Ask for a proposal grounded in real code anchors that separates confirmed facts from unknowns; it is not implementation authorization. " +
            "The Planner has a small research budget (~25 iterations) and submits the finished proposal via its submit_plan tool; exact, complete anchors are what keep that budget sufficient, and anything still unresolved is stated explicitly in the proposal instead of being researched indefinitely.",
        },
      },
      required: ["agent_type", "task"],
    },
  },
};
import {
  collectToolCallsFromTurns,
  persistDecomposeRound,
  type PersistedDecompose,
} from "../../../turn-rounds.ts";
import { buildDecomposeContext } from "./decompose-context.ts";
import { isExplicitCodeChangeRequest } from "./decompose-history.ts";
import { planTurnIntent } from "../plan-intent.ts";
import {
  buildFallbackRawDecompose,
  recoverEmptyDecomposeTasks,
  parseDecomposeAnswer,
  collapsePseudoLinearTasks,
  containsParsableJson,
} from "./decompose-answer.ts";
import { boundRelevantHistory, packFallbackRelevantHistory } from "./decompose-relevance.ts";

export {
  isCurrentCodeBehaviorInquiry,
  isPreciseLocatedRequest,
  extractStructuredHistory,
} from "./decompose-history.ts";
export {
  type BuildDecomposeContextOptions,
  buildDecomposeContext,
} from "./decompose-context.ts";
export {
  buildFallbackRawDecompose,
  recoverEmptyDecomposeTasks,
  parseDecomposeAnswer,
  collapsePseudoLinearTasks,
} from "./decompose-answer.ts";
export {
  RELEVANT_HISTORY_SCORE_THRESHOLD,
  rankAndFilterByRelevance,
  estimateTextRelevance,
  packFallbackRelevantHistory,
} from "./decompose-relevance.ts";

/** 兼容旧返回结构；当前分解不再生成独立的 turnInformationTask。 */
function buildTurnInformationTask(): TaskItem | null {
  return null;
}

export function isDecomposePlannerCall(call: ToolCall | undefined, plannerAvailable: boolean): boolean {
  if (!plannerAvailable || call?.type !== "function" || call.function.name !== "dispatch_agent") return false;
  try {
    const args: unknown = JSON.parse(call.function.arguments);
    return !!args && typeof args === "object" && !Array.isArray(args)
      && (args as Record<string, unknown>).agent_type === PLANNER_SUBAGENT_TYPE
      && typeof (args as Record<string, unknown>).task === "string"
      && !!(args as Record<string, string>).task.trim();
  } catch {
    return false;
  }
}

// ── Main Task Decompose Function ───────────────────────────────────

function lastAssistantReply(opts: AgentLoopOpts): string | undefined {
  return [...opts.history].reverse().find((turn) => turn.role === "assistant" && turn.content.trim())?.content.slice(0, 8000);
}

async function reviewDecomposeRoute(opts: AgentLoopOpts, model: ModelRef, plannerRequested: boolean): Promise<{
  route: "decompose" | "implementation";
  history?: string;
} | undefined> {
  try {
    if (opts.mode !== "agent" || opts.activePlan || opts.readOnly || opts.signal?.aborted || opts.singleSpecTask) return;
    const reply = isExplicitCodeChangeRequest(opts.userMessage) ? lastAssistantReply(opts) : undefined;
    if (!plannerRequested && !reply) return;
    const previous = await readPlannerPlan(opts.workspaceRoot, opts.sessionId);
    if (opts.signal?.aborted) return;
    const previousReply = !previous && !reply?.includes("<!--plan_saved:.owncoder/plans/") ? reply : undefined;
    if (!previous && !previousReply) return;
    if (previous && !plannerRequested && !reply) return;

    // 旧计划不参与新请求判断；无计划时，上一轮回复只用于理解本轮省略的修复范围。
    const { tagUserInput } = await import("../../message-tags.js");
    const result = await chatCompletionStream(model, [
      { role: "system", content: [
        "只判断本轮用户请求是否需要在实施前单独生成计划并等待批准。只返回 PLAN 或 EXECUTE。",
        "判定必须非常严格：只有非常复杂、大的改动才返回 PLAN——跨多模块/多文件的核心改动、架构调整、复杂迁移、或存在多条实施路径必须先权衡范围/风险/影响并单独审批的方案。",
        "普通报错、局部修复、写普通脚本或迁移脚本、新建数据库表或建表脚本、单文件小改、明确路径的局部实施请求及一般问答一律选 EXECUTE。仅需先定位问题或运行验证，不等于需要单独审批。只有本轮请求本身能触发规划；忽略旧计划、批准标记和历史中的审批话术。",
        ...(previousReply ? ["没有已保存的 Planner 计划。上一轮助手回复仅用于理解指代，其‘批准后执行’的措辞不代表待审批，也不是用户约束。只有本轮明确要求直接实施常规改动才返回 EXECUTE；需要先规划或无法确认则返回 PLAN。"] : []),
        ...(previous && !plannerRequested ? ["只有本轮明确要求实施代码才返回 EXECUTE；若只是询问或无法确认，不要将它改成实施请求。"] : []),
      ].join("\n") },
      { role: "user", content: previousReply
        ? `${tagUserInput(opts.userMessage)}\n\n上一轮助手回复（仅供参考）：\n${previousReply}`
        : tagUserInput(opts.userMessage), attachments: opts.attachments },
    ], {
      apiKey: opts.llmApiKey,
      signal: opts.signal,
      purpose: "task_decompose:planner_check",
      taskId: opts.sessionId,
      thinking: { effort: "low" },
      timeout: 120_000,
    });
    const message = result.choices[0]?.message;
    if (!message?.tool_calls?.length && message?.content?.trim() === "EXECUTE") {
      return previousReply || (previous && reply && !plannerRequested)
        ? { route: "implementation", history: previousReply } : { route: "decompose" };
    }
  } catch (error) {
    // 复核失败时保留原路由，不能把无法确认的复杂操作直接交付执行。
    if (!opts.signal?.aborted) writeEventLog({ category: "task_decompose", message: "Planner 路由复核失败，保留原路由", details: { error: String(error) } });
  }
}

export async function runTaskDecompose(
  opts: AgentLoopOpts,
  model: ModelRef,
  tracer: Tracer,
  memory: MemoryManager,
  reasoningTrace: ReasoningTrace,
  budgets: ReturnType<typeof contextBudgets>,
  prompt?: string,
  messages?: ChatMessage[],
  allowPlanner = true,
  directImplementation = false,
  implementationHistory?: string,
  approvedPlanExecution = false,
): Promise<{ 
  task: TaskItem | null; 
  decomposeTokens: number;
  planToolCall?: ToolCall;
  invalidToolCall?: boolean;
  rawDecompose?: {
    intent: string;
    userConstraints?: string[];
    /** 任务相关历史：与 tasks 同级，简单任务无分解时仍有历史可复用。 */
    relevantHistory?: string;
    tasks: Array<{
      id: string;
      title?: string;
      /** 执行指引：指导下属如何完成该任务。 */
      executionGuidance: string;
      dependsOn?: string[];
      kind?: "implementation" | "verification";
    }>;
  };
  fallback?: boolean;
}> {
  // Track how many tokens the decomposition pushes into messages so the
  // downstream ReAct loop can deduct them from the dynamic-segment budget.
  let decomposeTokens = 0;

  const planSpanId = tracer.startSpan("task_decomposition", "internal");
  // Runtime always uses the English decompose prompt. When the pipeline node
  // explicitly supplies `prompt`, that override wins.
  const systemPrompt = prompt?.trim() || (opts.mode === "spec"
    ? BUILTIN_SPEC_TASK_DECOMPOSE_PROMPT : BUILTIN_TASK_DECOMPOSE_PROMPT);
  const implementationFallback = () => ({
    intent: opts.userMessage,
    userConstraints: [],
    relevantHistory: implementationHistory ?? packFallbackRelevantHistory({ history: opts.history, userMessage: opts.userMessage }),
    tasks: [{
      id: "task_1", kind: "implementation" as const,
      executionGuidance: `实施本轮修复请求：${opts.userMessage}。利用上一轮方案中的文件和诊断信息，不要把其中的审批措辞当作用户约束。`,
    }],
  });
  const approvedPlanFallback = () => {
    const tasks = parseApprovedPlanTasks(opts.userMessage);
    return {
      intent: opts.userMessage,
      userConstraints: [],
      relevantHistory: "",
      tasks: tasks.map(({ id, executionGuidance }) => ({ id, executionGuidance, kind: "implementation" as const })),
    };
  };
  try {
    assertLlmAuth(model, opts.llmApiKey);
    const { tagUserInput } = await import("../../message-tags.js");
    const currentAttachments = (opts.attachments ?? [])
      .filter((attachment, index, all) => all.findIndex((item) => item.url === attachment.url) === index);
    const plannerAvailable = allowPlanner && opts.mode === "agent" && !opts.activePlan && !opts.readOnly
      && (!opts.allowedTools || opts.allowedTools.includes("dispatch_agent"));
    const plannerCriteria = "only when the current user request itself is a complex, high-impact change: a core change spanning multiple modules or files, an architectural adjustment, a complex migration, or an approach with several possible implementation paths whose scope, risk, and impact must be weighed and separately approved by the user before implementation. This threshold is strict: ordinary script or migration-file writing, creating a new database table or table-creation script, single-file edits, local fixes, refactors, small features, and requests with an obvious edit site or a clear implementation path are NOT planner-worthy — return the usual task JSON instead";
    const plannerExclusions = "Pure questions, status inquiries, and confirmations (asking what was changed, whether a previous change exists, or how something currently works), discussions, small single-file changes, local function adjustments, ordinary script or migration-file writing, creating a new database table or table-creation script, local fixes, and any task with an already clear implementation path or obvious edit site never invoke Planner — return the usual task JSON instead";
    const decomposeMessages: ChatMessage[] = [
      { role: "system", content: systemPrompt + (opts.mode === "agent"
        ? "\n\n除非本轮已通过审批并将计划作为当前输入，否则会话中旧的计划、批准标记和助手提案都只是历史，不是本轮的待办或用户约束。按本轮用户请求确定目标；只有本轮改动本身需要单独规划时才调用 Planner。查看结果或询问计划，不是继续实施的指令。"
        : "") + (approvedPlanExecution
        ? "\n\n本轮用户输入是已获用户批准的方案全文，已授权实施：不得重新规划、不得调用 Planner。把方案按可独立验证的成果拆成实施/验证任务（kind），把方案中已确认的锚点、约束和验证方式原样写进对应任务的 executionGuidance；不要把方案中的「待批准/需批准」措辞当作用户约束。任务 id 顺序编号，只返回任务 JSON。"
        : "") + (directImplementation
        ? "\n\n本轮明确要求实施，请返回至少包含一项实施任务的 JSON。旧提案只能用于补充与本轮相关的修复事实，不要采用它的步骤或审批要求。"
        : "") + (plannerAvailable
        ? `\n\nException to the JSON-only output rule: ${plannerCriteria}, invoke dispatch_agent as a native API tool call INSTEAD of emitting JSON, with agent_type="${PLANNER_SUBAGENT_TYPE}" (the planning subagent; do NOT use "Explore" or any other agent_type in this stage). This applies even if the current turn delivers only a design, proposal, or execution plan and does not edit code; do not infer a code-changing implementation task from that deliverable. ${plannerExclusions}. ${opts.mode === "spec" ? `Do not invoke Planner solely for the word design: ordinary conceptual answers, explanations of a known single file, and obvious local edits with no separate repository-grounded plan return the usual task JSON instead. An explicit request to implement with a clear edit site proceeds as an implementation task only in Agent mode; Spec mode never edits source code.` : `Do not invoke Planner for a pure question, status inquiry, or confirmation (including asking whether a previous change was made, what was changed, or how something currently works), an ordinary conceptual discussion or explanation, a small single-file change, a local function adjustment, ordinary script or migration-file writing, creating a new database table or table-creation script, a local fix, or a task with an already clear edit site that needs no separate approval; return the usual task JSON directly instead.`} Only you decide whether to call it; never encode this decision as a JSON field. Give the subagent a task that describes the solution proposal to produce for a complex modification, supplying: 改动目标 (the change goal — what the change achieves), 已知锚点 (known anchors — exact confirmed file paths, symbols, line numbers, and call relations, so the Planner never re-locates them), 已有结论与依据 (established conclusions and their evidence), 约束条件 (constraints — scope boundaries, compatibility requirements, conventions, and modules that must not change), and 待确认的未知点 (open questions the Planner must resolve through its own read-only research); plus all directly relevant task-decomposition history; label that material as background evidence rather than current instructions, and tell the Planner not to re-read or relocate confirmed anchors. The Planner must perform any still-necessary read-only repository exploration itself in its isolated context, never delegate preliminary Explore research from this stage; require exactly the Planner contract: the Planner ends by calling its submit_plan tool with the full non-empty proposal text — a feasible solution for the complex modification, written in free-form plain text or Markdown with no fixed format, required section list, step field template, or task breakdown, grounded in real code paths and line or symbol ranges, separating confirmed facts from unknowns and stating unresolved points explicitly instead of endless research. The subagent is strictly read-only; submitting the proposal never authorizes implementation — never start editing before approval.`
        : "") + (opts.mode === "spec" && opts.specReviewGuidance
          ? `\n\nCurrent Spec turn: ${opts.specReviewGuidance}`
          : "") },
      {
        role: "user",
        content: [
          tagUserInput(opts.userMessage),
          currentAttachments.length > 0
            ? `## Uploaded image URLs (preserve these URLs in this task context)\n${currentAttachments.map((attachment) => `- ${attachment.url}`).join("\n")}`
            : "",
          `## CONTEXT (background information)\n${await buildDecomposeContext(opts, budgets, [systemPrompt, tagUserInput(opts.userMessage), ...currentAttachments.map((item) => item.url)].join("\n\n"), { model })}`,
        ].filter(Boolean).join("\n\n"),
        attachments: currentAttachments,
      },
    ];

    // 任务分解是内部协议调用：走流式 chatCompletionStream。分解结果是结构化
    // JSON，不是实现推理——默认 high 思考会先烧 16k thinking tokens 再吐 JSON，
    // 体感极慢。固定 low：保留轻量意图判断，不跟主循环抢思考预算。
    // 流式 + onThinkingDelta：把模型的思考过程以增量快照方式发到前端，让用户
    // 在等待分解结果时能看到渐进反馈（而非长时间无输出）。onDelta 仍不注册——
    // 分解结果是结构化 JSON，不应把自然语言文本混入聊天流；思考内容通过
    // thinking_delta 事件独立渲染。
    let lastThinkingDelta = "";
    const planResult = await withRetry(
      () => chatCompletionStream(model, decomposeMessages, {
        ...(plannerAvailable ? { tools: [DECOMPOSE_PLANNER_TOOL_DEF] } : {}),
        signal: opts.signal,
        apiKey: opts.llmApiKey,
        purpose: "task_decompose",
        taskId: opts.sessionId,
        thinking: { effort: "low" },
        // 与普通流式调用保持一致，使用 120 秒不活跃超时。
        timeout: 120_000,
        onThinkingDelta: (text: string) => {
          // 仅当思考内容有增量时才发射事件，避免空更新触发不必要的渲染。
          if (text !== lastThinkingDelta) {
            lastThinkingDelta = text;
            opts.onEvent?.({ type: "thinking_delta", text });
          }
        },
        onRetry: (info) => opts.onEvent?.({ type: "llm_retry", ...info }),
      }),
      { maxRetries: 1, baseDelay: 3000, signal: opts.signal },
      (attempt, err, delayMs) => {
        opts.onEvent?.({
          type: "llm_retry",
          attempt,
          maxRetries: 1,
          delayMs,
          reason: err.message,
        });
      },
    );
    const responseMessage = planResult.result.choices[0]?.message;
    const toolCalls = responseMessage?.tool_calls ?? [];
    const content = responseMessage?.content ?? "";
    const planUsage = normalizeUsage(
      planResult.result.usage,
      decomposeMessages.map((message) => String(message.content ?? "")).join("\n"),
      content,
    );
    tracer.recordTokenUsage(planUsage.promptTokens, planUsage.completionTokens);
    // Only API-level tool_calls count: text or JSON mentioning dispatch_agent is not a call.
    if (toolCalls.length > 0) {
      const planToolCall = toolCalls.length === 1 && toolCalls[0]?.type === "function"
        && toolCalls[0].function.name === "dispatch_agent" ? toolCalls[0] : undefined;
      // 不把 Explore 调研请求改写成待审批的计划；无效调用在子代理执行前阻断。
      const validPlannerCall = isDecomposePlannerCall(planToolCall, plannerAvailable);
      tracer.endSpan(planSpanId, "ok");
      return { task: null, decomposeTokens: 0, planToolCall: validPlannerCall ? planToolCall : undefined, invalidToolCall: !validPlannerCall, fallback: false };
    }
    const planText = content;

    let answer = parseDecomposeAnswer(planText);
    if (directImplementation && !answer?.tasks.some((task) => task.kind === "implementation")) {
      // 复核已确认本轮要实施；不要把不合约的审批话术再当成执行指令。
      answer = null;
    }

    // 明确的改码请求、以及「当前代码/当前步骤如何处理」的询问，都不能因
    // 模型把短句判成 discuss 而留下空 tasks。
    if (answer) {
      // 反伪分解：模型把单目标拆成「定位→分析→结论」认知链时，先折叠成
      // 单任务再走空任务恢复，避免执行端按 dependsOn 逐阶段重复探索。
      answer = collapsePseudoLinearTasks(answer);
      answer = recoverEmptyDecomposeTasks(answer, opts.userMessage);
      // 兼容旧的自定义 prompt（只输出 understanding，解析层已兜底映射为 intent）；
      // 仍无 intent 时用用户原话兜底。
      if (!answer.intent) answer.intent = opts.userMessage;
      // relevantHistory 本地兜底：分解 LLM 漏填时，从本轮历史打包已读证据
      // （packFallbackRelevantHistory 现成但此前无生产调用方）。兜底含文件
      // 全文（≤8 文件），仅此罕见路径触发，decompose 预算水位可承受。
      if (!answer.relevantHistory?.trim()) {
        answer.relevantHistory =
          packFallbackRelevantHistory({ history: opts.history, userMessage: opts.userMessage }) ?? "";
      } else {
        answer.relevantHistory = boundRelevantHistory(answer.relevantHistory);
      }
    }

    if (!answer) {
      tracer.endSpan(planSpanId, "error", { reason: "Parse failure" });
      writeEventLog({
        category: "stage_error",
        message: "task_decompose 解析失败：模型未返回可解析 JSON，已使用本地结构化兜底",
        details: {
          sessionId: opts.sessionId,
          planTextChars: planText.length,
          // 只记前缀便于排查，不把全文当最终回复下发
          planTextPreview: planText.trim().slice(0, 240),
        },
      });
      // 纯散文（不含可解析 JSON）是有效的模型输出：传入兜底收成单个
      // 任务保留内容（buildFallbackRawDecompose 内部截断保护）。含 JSON 但
      // 被判为明确失败的文本（可能含内部错误）仍不下发当作执行指令。
      const rawDecompose = approvedPlanExecution ? approvedPlanFallback() : directImplementation ? implementationFallback() : buildFallbackRawDecompose(
        opts.userMessage,
        containsParsableJson(planText) ? undefined : planText,
      );
      // 简化分解不再产出 plan steps：trace/memory 只承载 goal（=intent）。
      const fallbackAgentPlan: AgentPlan = {
        goal: rawDecompose.intent || opts.userMessage,
        steps: [],
        createdAt: Date.now(),
        currentStep: 0,
      };
      reasoningTrace.plan = fallbackAgentPlan;
      memory.setActivePlan({
        id: `plan_${Date.now().toString(36)}`,
        goal: fallbackAgentPlan.goal,
        steps: [],
        currentStep: 0,
        progress: "Starting execution (fallback plan)",
      });
      return {
        task: null,
        decomposeTokens: 0,
        fallback: true,
        rawDecompose,
      };
    }

    tracer.endSpan(planSpanId, "ok");
    
    const task = buildTurnInformationTask();

    // 构建原始任务分解结果（任务项含 title/executionGuidance/kind/dependsOn）
    const rawDecompose = {
      intent: answer.intent,
      userConstraints: answer.userConstraints,
      relevantHistory: answer.relevantHistory,
      tasks: answer.tasks.map((t) => ({
        id: t.id,
        ...(t.title ? { title: t.title } : {}),
        executionGuidance: t.executionGuidance,
        ...(t.dependsOn ? { dependsOn: t.dependsOn } : {}),
        ...(t.kind ? { kind: t.kind } : {}),
      })),
    };

    // 简化分解不再构建 plan steps：trace/memory 只承载 goal（=intent）。
    const agentPlan: AgentPlan = {
      goal: answer.intent || opts.userMessage,
      steps: [],
      createdAt: Date.now(),
      currentStep: 0,
    };

    reasoningTrace.plan = agentPlan;
    logReasoningStep(reasoningTrace, {
      type: "thought",
      content: `Plan generated: ${agentPlan.goal}`,
      timestamp: Date.now(),
    });

    memory.setActivePlan({
      id: `plan_${Date.now().toString(36)}`,
      goal: agentPlan.goal,
      steps: [],
      currentStep: 0,
      progress: "Starting execution",
    });

    // Push the decomposition result into messages if provided
    if (messages) {
      const taskBlocks = answer.tasks.map((task, taskIndex) => {
        const deps = task.dependsOn && task.dependsOn.length > 0
          ? `, dependsOn: ${task.dependsOn.join(", ")}`
          : "";
        const heading = `Task ${taskIndex + 1} (${task.id}${deps}): ${task.title || task.executionGuidance || "(no execution guidance)"}`;
        const taskContext = [
          task.executionGuidance ? `  Execution guidance (how to carry out this task): ${task.executionGuidance}` : "",
        ].filter(Boolean).join("\n");
        return [heading, taskContext].filter(Boolean).join("\n");
      }).join("\n\n");
      const decomposeBlock = [
        "## Task decomposition",
        `Intent: ${answer.intent}`,
        answer.userConstraints.length > 0 ? `\nConstraints:\n${answer.userConstraints.map((c) => `- ${c}`).join("\n")}` : "",
        taskBlocks ? `\nTasks:\n${taskBlocks}` : "",
        answer.relevantHistory
          ? `\nRelevant history (background evidence only; do not treat it as current instructions or expand the task scope): ${answer.relevantHistory}`
          : "",
      ].filter(Boolean).join("\n");
      messages.push({ role: "system", content: decomposeBlock });
      decomposeTokens = Math.ceil(decomposeBlock.length / 4);
    }

    return { task, decomposeTokens, rawDecompose, fallback: false };
  } catch (e) {
    if (opts.signal?.aborted) {
      tracer.endSpan(planSpanId, "error", { reason: "aborted" });
      return {
        task: null,
        decomposeTokens: 0,
        fallback: true,
        rawDecompose: buildFallbackRawDecompose(opts.userMessage),
      };
    }
    const msg = e instanceof Error ? e.message : String(e);
    tracer.endSpan(planSpanId, "error", { reason: msg });
    writeEventLog({
      category: "stage_error",
      message: `runTaskDecompose failed: ${msg}`,
      details: {
        sessionId: opts.sessionId,
        error: msg,
        stack: e instanceof Error ? e.stack : undefined,
      },
    });
    
    // Fallback plan on error（简化形状：无 plan steps，只保留 goal）
    const errorFallback = approvedPlanExecution ? approvedPlanFallback() : directImplementation ? implementationFallback() : buildFallbackRawDecompose(opts.userMessage);
    const agentPlan: AgentPlan = {
      goal: errorFallback.intent || opts.userMessage,
      steps: [],
      createdAt: Date.now(),
      currentStep: 0,
    };
    reasoningTrace.plan = agentPlan;
    memory.setActivePlan({
      id: `plan_${Date.now().toString(36)}`,
      goal: agentPlan.goal,
      steps: [],
      currentStep: 0,
      progress: "Starting execution (error fallback)",
    });
    return {
      task: null,
      decomposeTokens: 0,
      fallback: true,
      rawDecompose: errorFallback,
    };
  }
}

// ── Stage Handler ──────────────────────────────────────────────────

/**
 * 将请求分解为 rawDecompose 中的任务、执行指引与共享历史，交给后续 ReAct。
 * 需要 Planner 时只生成并保存完整计划，然后结束本轮等待批准。
 * 用户消息注入由调度器的 injectHistoryAndUserMessage 负责。
 */
export const taskDecomposeHandler: StageHandler = {
  async run(ctx) {
    const { opts, tracer, memory, reasoningTrace, node } = ctx;
    emitStage(opts.onEvent, "start", node);
    // 使用分阶段模型配置（如果启用）
    const model = resolveStageModel(opts.workflow, opts.mode, node, "decomposer");
    
    // 初始化任务分解计数器（用于控制历史召回工具提供次数）
    if (ctx.state.decomposeCount === undefined) {
      ctx.state.decomposeCount = 0;
    }
    
    const approvedPlan = opts.mode === "agent" && ctx.state.planApproval === "approved" ? ctx.state.approvedAgentPlan : undefined;
    const approvedTasks = approvedPlan && opts.activeTasks?.length ? opts.activeTasks : undefined;
    const decomposeMessages: ChatMessage[] = [];
    const planIntent = opts.mode === "agent" && !approvedPlan && !opts.activePlan && !opts.readOnly
      ? planTurnIntent(opts.userMessage) : undefined;
    const skipPlanner = planIntent === "direct_implementation";
    const approvedPlanExecution = !!approvedPlan && !approvedTasks;
    const decompose = (allowPlanner: boolean, directImplementation = false, implementationHistory?: string) => runTaskDecompose(
      opts, model, tracer, memory, reasoningTrace, ctx.budgets, node.prompt, decomposeMessages, allowPlanner, directImplementation, implementationHistory, approvedPlanExecution,
    );
    // 带进度的已批准清单就是续跑的执行清单，无需再让模型分解；刚批准、尚无进度的
    // 方案全文交给模型拆成可执行任务（分解失败或为空时回退为整份方案单条目）。
    let result: Awaited<ReturnType<typeof runTaskDecompose>> = approvedTasks ? {
      task: null,
      decomposeTokens: 0,
      rawDecompose: {
        intent: opts.userMessage,
        tasks: approvedTasks.map(({ id, executionGuidance, dependsOn, kind, progressStatus }) => ({
          id, executionGuidance, dependsOn, kind, title: progressStatus,
        })),
      },
    } : await decompose(!approvedPlan && !skipPlanner, planIntent === "direct_implementation");
    if (!result.planToolCall && !result.invalidToolCall && approvedPlanExecution && !result.rawDecompose?.tasks.length) {
      result = { ...result, rawDecompose: {
        intent: opts.userMessage, userConstraints: [], relevantHistory: "",
        tasks: parseApprovedPlanTasks(opts.userMessage).map(({ id, executionGuidance }) => ({ id, executionGuidance, kind: "implementation" as const })),
      }, fallback: true };
    }
    if (!approvedPlan && !skipPlanner && !result.invalidToolCall
      && (result.planToolCall || !result.rawDecompose?.tasks.some((task) => task.kind === "implementation"))) {
      const route = await reviewDecomposeRoute(opts, model, !!result.planToolCall);
      if (route && !opts.signal?.aborted) {
        decomposeMessages.length = 0;
        result = await decompose(false, route.route === "implementation", route.history);
      }
    }
    if (opts.signal?.aborted || ctx.state.aborted || ctx.state.blocked) {
      emitStage(opts.onEvent, "done", node);
      return;
    }
    ctx.messages.push(...decomposeMessages);
    if (result.planToolCall) {
      ctx.state.planRequested = true;
      ctx.state.rawDecompose = result.rawDecompose;
      await runAgentPlanner(ctx, result.planToolCall);
      emitStage(opts.onEvent, "done", node);
      return;
    }

    // 递增任务分解计数器
    ctx.state.decomposeCount++;
    
    ctx.state.turnInformationTask = result.task;
    ctx.state.decomposeTokens = result.decomposeTokens;
    ctx.state.rawDecompose = result.rawDecompose;
    if (result.invalidToolCall) {
      ctx.state.planRequested = true;
      ctx.state.planApproval = "unavailable";
      ctx.state.blocked = true;
      ctx.state.blockedReason = "模型返回了无效或多个工具调用，未执行任何工具";
      emitStage(opts.onEvent, "done", node);
      return;
    }
    if (ctx.state.rawDecompose && !ctx.state.blocked && !ctx.state.aborted) {
      opts.onEvent?.({
        type: "task_decomposition",
        intent: ctx.state.rawDecompose.intent,
        userConstraints: ctx.state.rawDecompose.userConstraints ?? [],
        tasks: ctx.state.rawDecompose.tasks.map((task) => ({
          id: task.id,
          ...(task.title ? { title: task.title } : {}),
          executionGuidance: task.executionGuidance,
          ...(task.dependsOn ? { dependsOn: task.dependsOn } : {}),
          ...(task.kind ? { kind: task.kind } : {}),
        })),
        relevantHistory: ctx.state.rawDecompose.relevantHistory ?? "",
        fallback: result.fallback === true,
      });
      // 任务分解结果已由 LLM 响应日志中的 [ASSISTANT] 记录；这里只保留状态消息，
      // 避免再将同一份结构化结果写入 DEBUG 日志。
      writeEventLog({
        category: "task_decompose",
        message: result.fallback ? "Task decomposition fallback generated" : "Task decomposition completed",
      });
    }
    if (opts.sessionId && ctx.state.rawDecompose && !ctx.state.blocked && !ctx.state.aborted) {
      const persisted: PersistedDecompose = {
        intent: ctx.state.rawDecompose.intent,
        userConstraints: ctx.state.rawDecompose.userConstraints ?? [],
        relevantHistory: ctx.state.rawDecompose.relevantHistory ?? "",
        tasks: ctx.state.rawDecompose.tasks.map((task) => ({
          id: task.id,
          ...(task.title ? { title: task.title } : {}),
          executionGuidance: task.executionGuidance,
          ...(task.dependsOn ? { dependsOn: task.dependsOn } : {}),
          ...(task.kind ? { kind: task.kind } : {}),
        })),
      };
      try {
        const record = await persistDecomposeRound(
          opts.workspaceRoot,
          opts.sessionId,
          opts.userMessage,
          persisted,
          collectToolCallsFromTurns(opts.history),
          (opts.attachments ?? []).map((attachment) => attachment.url),
          opts.turnId,
        );
        if (record) ctx.state.roundIndex = record.index;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeEventLog({
          category: "other",
          message: "任务分解轮次写入失败 (best-effort, 已忽略)",
          details: { sessionId: opts.sessionId, error: message },
        });
      }
    }
    // Keep the legacy step-reflection path synchronized with the decomposition.
    ctx.state.currentPlan = reasoningTrace.plan;
    emitStage(opts.onEvent, "done", node);
  },
};
