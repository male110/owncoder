import type { StageHandlerContext } from "./types.ts";
import type { AgentLoopOpts } from "../types.ts";
import { executeTool } from "../../execute.ts";
import type { ToolCall } from "@owncoder/llm";
import { PLANNER_SUBAGENT_TYPE } from "../../subagent/planner-subagent.ts";
import { isPlanStart, planTurnIntent } from "../plan-intent.ts";
import { pushCurrentUserMessageOnce } from "./history.ts";
import { approvePlannerPlan, completePlannerPlan, isActivePlanCompleted, isPlannerPlanPath, parseApprovedPlanTasks, readActiveMeta, readPlannerPlan, revisePlannerPlan, savePlannerPlan, selectNextPendingTask, validatePlannerPlan, type PlannerPlan } from "../../../plans.ts";

// `toolCtx` 是必需成员：planner 交付计划走非工具路径（直接调 savePlannerPlan），
// 不会经过 save-plan/write-file 等工具的 `ctx.lastPlanPath` 赋值点。若不在这里
// 补写，`AgentLoopResult.lastPlanPath`（loop.ts 中 `finish()` 读取 toolCtx）恒为空，
// 渲染端 `useChatActions` 的 `refreshPlans(sid)` 就不会被触发，计划卡片拿不到
// 计划元数据，「批准计划」按钮只能靠切换会话重新枚举磁盘才出现。
type PlanContext = Pick<StageHandlerContext, "opts" | "state" | "history" | "toolCtx">;

function failPlan(ctx: PlanContext, error: unknown): void {
  ctx.state.planApproval = "unavailable";
  ctx.state.approvedAgentPlan = undefined;
  ctx.state.blocked = true;
  ctx.state.blockedReason = `计划校验或保存失败，未授权执行：${error instanceof Error ? error.message : String(error)}`;
  ctx.state.lastAssistant = ctx.state.blockedReason;
  ctx.history.push({ role: "assistant", content: ctx.state.lastAssistant });
  ctx.opts.onEvent?.({ type: "assistant_delta", text: ctx.state.lastAssistant });
}

function deliverPlan(ctx: PlanContext, plan: PlannerPlan, content: string): void {
  ctx.state.plannerPlan = plan;
  ctx.state.planApproval = "pending_approval";
  ctx.state.approvedAgentPlan = undefined;
  ctx.state.awaitingUserConfirmation = true;
  ctx.state.lastAssistant = [
    `计划已保存：${plan.planId}，版本 v${plan.version}，摘要 ${plan.digest}。`,
    content.trim(),
    "你可以批准、修订这份计划，也可以跳过它或提出其他任务。本轮未实施计划内容。",
  ].join("\n\n") + `\n\n<!--plan_saved:${plan.path}-->`;
  // 计划刚刚保存成功：把路径记到本轮 toolCtx 上，`AgentLoopResult.lastPlanPath`
  // 会随之带值返回渲染端，触发 plansBySession 的即时刷新，使计划卡片的
  // 「批准计划」按钮无需切换会话即可出现。
  ctx.toolCtx.lastPlanPath = plan.path;
  ctx.history.push({ role: "assistant", content: ctx.state.lastAssistant });
  ctx.opts.onEvent?.({ type: "assistant_delta", text: ctx.state.lastAssistant });
}

async function answerPlanQuestion(
  ctx: Omit<StageHandlerContext, "node">,
  plan: PlannerPlan,
): Promise<void> {
  const { opts, state } = ctx;
  if (opts.signal?.aborted) { state.aborted = true; return; }
  const pending = plan.status === "pending_approval" || plan.status === "revising";
  if (pending) state.planApproval = "pending_approval";
  const { injectHistoryAndUserMessage, doPlainCompletion } = await import("./index.js");
  const { tagConversationHistory } = await import("../../message-tags.js");
  const card = [...opts.history].reverse().find((turn) => turn.role === "assistant"
    && turn.content.includes(`<!--plan_saved:${plan.path}-->`));
  const recent = opts.history.filter((turn) => turn.role === "user" || turn.role === "assistant").slice(-4);
  const context = [...(card && !recent.includes(card) ? [card] : []), ...recent]
    .map((turn) => `${turn.role}: ${turn.content.slice(0, 2400)}`).join("\n\n");
  const results = plan.completedTasks?.map((task) => `${task.id}（${task.status}）：${task.result ?? task.executionGuidance}`).join("\n").slice(0, 4000);
  const background = [context, results && `计划归档结果：\n${results}`].filter(Boolean).join("\n\n");
  if (background) ctx.messages.push({ role: "user", content: tagConversationHistory(background) });
  if (!state.userMessageInjected) {
    await injectHistoryAndUserMessage(ctx);
    state.userMessageInjected = true;
  }
  const status = plan.status === "completed" ? "当前计划已完成"
    : plan.status === "approved" ? "当前计划已批准，但未归档完成" : "当前有计划待批准";
  ctx.messages.push({
    role: "system",
    content: `${status}（${plan.path}，v${plan.version}）。本轮只回答问题或澄清意图，不要把询问或模糊回复视为批准，不要承诺或实施代码变更。`,
  });
  state.lastAssistant = await doPlainCompletion(ctx);
  if (pending) state.awaitingUserConfirmation = true;
  else state.shortCircuited = true;
}

export async function requestAgentPlanApproval(ctx: PlanContext, planText: string, supersede?: PlannerPlan): Promise<void> {
  const { opts, state } = ctx;
  if (opts.signal?.aborted) {
    state.aborted = true;
    return;
  }
  try {
    if (opts.mode !== "agent") return;
    const plan = await savePlannerPlan(opts.workspaceRoot, opts.sessionId, opts.mode, planText, state.plannerPlan, opts.userMessage, supersede);
    const content = await validatePlannerPlan(opts.workspaceRoot, opts.sessionId, plan);
    if (opts.signal?.aborted) {
      state.aborted = true;
      return;
    }
    deliverPlan(ctx, plan, content);
  } catch (error) {
    failPlan(ctx, error);
  }
}

export function needsAgentPlanApproval(
  opts: Pick<AgentLoopOpts, "mode" | "activePlan">,
  requested: boolean | undefined,
): boolean {
  return opts.mode === "agent" && !opts.activePlan && requested === true;
}

/** 即使流水线省略任务分解，也在进入工具循环前重新校验磁盘版本和批准。 */
export async function requireAgentPlanApproval(ctx: Pick<StageHandlerContext, "opts" | "state">): Promise<boolean> {
  const { opts, state } = ctx;
  if (opts.mode !== "agent" || opts.singleSpecTask) return true;
  const path = opts.activePlan?.path;
  if (!state.planRequested && !state.plannerPlan && !state.approvedAgentPlan && !(path && isPlannerPlanPath(path))) return true;
  try {
    if (state.planApproval === "approved" && state.plannerPlan?.mode === opts.mode
      && state.plannerPlan.path === path && state.approvedAgentPlan?.trim()) {
      const content = await validatePlannerPlan(opts.workspaceRoot, opts.sessionId, state.plannerPlan, true);
      if (content === state.approvedAgentPlan && content === opts.activePlan?.content) return true;
    }
    throw new Error("本轮选用的计划未完成当前版本的有效审批");
  } catch (error) {
    state.planApproval = "unavailable";
    state.blocked = true;
    state.blockedReason = `执行已暂停：${error instanceof Error ? error.message : String(error)}`;
    return false;
  }
}

async function generatePlanRevision(ctx: Omit<StageHandlerContext, "node">, plan: PlannerPlan, content: string, feedback: string): Promise<void> {
  await revisePlannerPlan(ctx.opts.workspaceRoot, ctx.opts.sessionId, plan);
  ctx.state.planApproval = "needs_revision";
  ctx.state.approvedAgentPlan = undefined;
  ctx.state.planApprovalFeedback = feedback;
  await runAgentPlanner(ctx, {
    id: `revise-${plan.planId}-${plan.version}`, type: "function",
    function: { name: "dispatch_agent", arguments: JSON.stringify({ agent_type: PLANNER_SUBAGENT_TYPE, task: [
      "只读修改下列完整计划，融合用户修改要求，返回完整新版而非增量。保留目标、编号步骤、相关文件与证据、风险与不确定性、验证方式五段结构。不得实施计划。",
      `当前计划 v${plan.version}：\n${content}`, `用户修改要求：\n${feedback}`,
    ].join("\n\n") }) },
  });
}

/** 从既有计划目录恢复；计划生成轮不调用此处的审批分支。 */
async function bindApprovedAgentPlan(ctx: Omit<StageHandlerContext, "node">, plan: PlannerPlan, content: string): Promise<void> {
  const { opts, state } = ctx;
  const sameActivePlan = opts.activePlan?.path === plan.path;
  if (!sameActivePlan) {
    opts.activeTasks = undefined;
    opts.currentTaskId = null;
    opts.taskRunState = null;
    state.taskRunState = null;
  }
  const tasks = opts.activeTasks?.length ? opts.activeTasks : parseApprovedPlanTasks(content);
  const bound = await opts.bindApprovedPlan?.(plan, content, tasks);
  if (opts.signal?.aborted) { state.aborted = true; return; }
  if (bound) {
    opts.activeTasks = bound.tasks;
    opts.currentTaskId = bound.currentTaskId;
  } else if (!opts.activeTasks?.length && tasks.length) {
    opts.activeTasks = tasks;
    opts.currentTaskId = selectNextPendingTask(tasks)?.id ?? null;
  }
  state.approvedAgentPlan = content;
  state.planApproval = "approved";
  state.plannerPlan = plan;
  opts.activePlan = { path: plan.path, content };
}

export async function resumeAgentPlan(ctx: Omit<StageHandlerContext, "node">): Promise<void> {
  const { opts, state } = ctx;
  if (opts.leanPipeline || opts.readOnly || opts.mode !== "agent") return;
  const input = opts.userMessage.trim();
  const intent = planTurnIntent(input);
  const activePath = opts.activePlan?.path;
  if (activePath && !isPlannerPlanPath(activePath) && intent === "resume") return;
  if (intent === "direct_implementation") return;
  const recordUser = () => pushCurrentUserMessageOnce(ctx.history, ctx.originalUserMessage ?? opts.userMessage, opts.attachments);
  const replyWithoutExecution = (reply: string) => {
    state.shortCircuited = true;
    state.lastAssistant = reply;
    ctx.history.push({ role: "assistant", content: reply });
    opts.onEvent?.({ type: "assistant_delta", text: reply });
  };
  if (intent === "ignore") {
    recordUser();
    replyWithoutExecution("本轮不采用已有计划。你可以直接告诉我下一项要做什么。");
    return;
  }
  if (intent === "new_request") {
    if (opts.taskRunState?.phase === "completed") {
      opts.taskRunState = null;
      state.taskRunState = null;
    }
    return;
  }
  try {
    const plan = await readPlannerPlan(opts.workspaceRoot, opts.sessionId);
    const viewed = [...opts.history].reverse().find((turn) =>
      turn.role === "assistant" && turn.content.includes("<!--plan_saved:"));

    if (!plan) {
      if (intent === "discuss") return;
      if (activePath && !isPlannerPlanPath(activePath) && intent === "approve") return;
      if (viewed || (activePath && isPlannerPlanPath(activePath))) {
        throw new Error("会话存在计划引用，但当前版本元数据缺失");
      }
      if (intent !== "approve" && intent !== "resume") return;
      recordUser();
      replyWithoutExecution("当前没有可执行的计划。你可以直接告诉我这轮要做什么，或先生成一份计划。");
      return;
    }
    if (intent === "discuss") {
      await answerPlanQuestion(ctx, plan);
      return;
    }

    if (activePath && isPlannerPlanPath(activePath) && activePath !== plan.path && intent === "resume") {
      throw new Error("活动计划不是当前版本，请在计划卡片上选用当前计划");
    }
    if (plan.mode === "agent" && plan.status === "approved") {
      const meta = await readActiveMeta(opts.workspaceRoot, opts.sessionId);
      if (meta?.path === plan.path && isActivePlanCompleted(meta)) {
        await completePlannerPlan(opts.workspaceRoot, opts.sessionId, plan, meta.tasks);
        plan.status = "completed";
      }
    }
    if (plan.status === "completed") {
      const matchesActivePlan = opts.activePlan?.path === plan.path;
      if (matchesActivePlan) {
        opts.activePlan = null;
        opts.activeTasks = undefined;
        opts.currentTaskId = null;
      }
      // 已结束的验证证据不能流入新任务。
      if (matchesActivePlan || (!opts.activePlan && opts.taskRunState?.phase === "completed")) {
        opts.taskRunState = null;
        state.taskRunState = null;
      }
      await answerPlanQuestion(ctx, plan);
      return;
    }
    if (plan.mode !== opts.mode) throw new Error("计划模式不匹配，请回到原模式处理；Spec 批准不授权代码实施");
    const matchesCard = viewed?.content.includes(`<!--plan_saved:${plan.path}-->`)
      && viewed.content.includes(plan.digest) && viewed.content.includes(plan.planId)
      && viewed.content.includes(`v${plan.version}`);
    const startsApprovedPlan = intent === "resume" && isPlanStart(input) && plan.status === "approved"
      && viewed?.content.includes(`<!--plan_saved:${plan.path}-->`);
    if (viewed && !matchesCard && !startsApprovedPlan && activePath !== plan.path) {
      throw new Error("请求未对应当前展示的计划版本，请重新查看当前计划");
    }
    state.planRequested = true;
    state.plannerPlan = plan;
    const content = await validatePlannerPlan(opts.workspaceRoot, opts.sessionId, plan, false, true);
    if (opts.signal?.aborted) { state.aborted = true; return; }
    if (intent === "revise") {
      recordUser();
      await generatePlanRevision(ctx, plan, content, input);
      return;
    }
    if (intent === "reject") {
      recordUser();
      await revisePlannerPlan(opts.workspaceRoot, opts.sessionId, plan);
      state.planApproval = "rejected";
      replyWithoutExecution("已放弃执行这份计划，旧批准已失效。你可以开始其他任务，或要求修订这份计划。");
      return;
    }
    if (plan.status === "approved") {
      const approvedContent = await validatePlannerPlan(opts.workspaceRoot, opts.sessionId, plan, true);
      if (opts.signal?.aborted) { state.aborted = true; return; }
      await bindApprovedAgentPlan(ctx, plan, approvedContent);
      if (state.aborted) return;
      opts.userMessage = intent === "approve" || isPlanStart(input)
        ? approvedContent : `${approvedContent.trimEnd()}\n\n本轮用户补充：\n${input}`;
      return;
    }
    if (plan.status === "revising" || !matchesCard) throw new Error("批准未对应当前展示的计划版本，请重新查看当前计划");
    if (!opts.askUser) throw new Error("当前宿主未提供用户确认通道");
    const token = `approve:${encodeURIComponent(opts.sessionId)}:${plan.planId}:${plan.version}:${plan.digest}`;
    const answer = await opts.askUser({
      question: `批准后进入代码实施：${plan.path}（v${plan.version}，摘要 ${plan.digest}）。`,
      options: [
        { label: "批准执行", value: token },
        { label: "拒绝计划", value: "reject" },
      ],
      allowFreeText: true, placeholder: "输入修改意见将生成完整新版，并重新等待批准",
    });
    if (opts.signal?.aborted) { state.aborted = true; return; }
    if (answer !== token) {
      recordUser();
      if (answer.trim() && answer !== "reject" && !/^(?:approve|approved|批准(?:执行|计划)?|同意)$/i.test(answer.trim())) {
        await generatePlanRevision(ctx, plan, content, answer);
        return;
      }
      await revisePlannerPlan(opts.workspaceRoot, opts.sessionId, plan);
      state.planApprovalFeedback = answer;
      state.planApproval = answer === "reject" ? "rejected" : "needs_revision";
      state.blocked = true;
      state.blockedReason = "未批准当前版本，已撤销旧批准；请下一轮提交修改要求";
      state.lastAssistant = state.blockedReason;
      ctx.history.push({ role: "assistant", content: state.lastAssistant });
      opts.onEvent?.({ type: "assistant_delta", text: state.lastAssistant });
      return;
    }
    const approvedContent = await approvePlannerPlan(opts.workspaceRoot, opts.sessionId, plan);
    const approved = { ...plan, status: "approved" as const, approval: {
      sessionId: opts.sessionId, planId: plan.planId, version: plan.version, path: plan.path, digest: plan.digest,
    } };
    await bindApprovedAgentPlan(ctx, approved, approvedContent);
    if (!state.aborted) opts.userMessage = approvedContent;
  } catch (error) {
    failPlan(ctx, error);
  }
}


export async function runAgentPlanner(ctx: Omit<StageHandlerContext, "node">, call: ToolCall): Promise<void> {
  const { opts, state } = ctx;
  if (opts.mode !== "agent") return;
  if (state.planApproval === "approved" && state.approvedAgentPlan?.trim()) return;
  if (!state.plannerPlan && !needsAgentPlanApproval(opts, state.planRequested)) return;
  if (opts.signal?.aborted) {
    state.aborted = true;
    return;
  }
  let report: string;
  let supersede: PlannerPlan | undefined;
  try {
    if (call.type !== "function" || call.function.name !== "dispatch_agent") throw new Error("只允许 dispatch_agent 工具调用");
    const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("无效工具参数");
    // 任务分解阶段只允许计划子代理（Planner）；Explore 等其他类型直接拒绝，
    // 避免把只读调研结果当作计划交付。
    if (args.agent_type !== PLANNER_SUBAGENT_TYPE) {
      throw new Error(`任务分解阶段只允许调用计划子代理（agent_type="${PLANNER_SUBAGENT_TYPE}"），不允许调用 "${String(args.agent_type)}"`);
    }
    if (typeof args.task !== "string" || !args.task.trim()) throw new Error("缺少计划任务");
    if (!state.plannerPlan) {
      // 新任务的计划使用新的 ID；调研期间若当前计划已换版，保存时拒绝覆盖。
      supersede = (await readPlannerPlan(opts.workspaceRoot, opts.sessionId)) ?? undefined;
    }
    const result = await executeTool({
      ...ctx.toolCtx,
      dispatchSubagent: ctx.toolCtx.dispatchSubagent
        ? (request) => ctx.toolCtx.dispatchSubagent!({
            ...request,
            relevantHistory: state.rawDecompose?.relevantHistory,
          })
        : undefined,
    }, {
      id: call.id, name: call.function.name, arguments: args, rawArguments: call.function.arguments,
    });
    if (!result.ok) throw new Error(result.output);
    report = result.output;
  } catch (error) {
    if (opts.signal?.aborted) {
      state.aborted = true;
      return;
    }
    state.planApproval = "unavailable";
    state.blocked = true;
    state.blockedReason = `只读 Planner 失败，执行已暂停：${error instanceof Error ? error.message : String(error)}`;
    return;
  }
  if (opts.signal?.aborted) {
    state.aborted = true;
    return;
  }
  if (report.startsWith("[Explore partial result") || report.startsWith("[Planner partial result")) {
    const detail = /^\[(?:Planner|Explore) partial result:[^\]]*\]/.exec(report.trim())?.[0] ?? "";
    state.planApproval = "unavailable";
    state.blocked = true;
    state.blockedReason = `只读 Planner 未完成计划，执行已暂停${detail ? `（${detail.slice(1, -1)}）` : ""}`;
    return;
  }
  const reportText = report.trim();
  const content = !reportText || /^## Final Report$/i.test(reportText)
    ? "Planner 未提供计划正文；批准后将按原任务要求继续。"
    : reportText;
  // 提前补上标题，避免写入器自动加标题后与保存时的摘要、回读校验不一致。
  const plan = content.startsWith("#") ? content : `## Final Report\n\n${content}`;
  await requestAgentPlanApproval(ctx, plan, supersede);
}
