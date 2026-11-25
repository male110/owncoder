import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { approvePlannerPlan, readPlannerPlan, savePlannerPlan, type TaskItem } from "../../plans.ts";
import { closeConversationStore } from "../../conversation-store.ts";
import { ProjectInformationChanges } from "../../project-information-maintenance.ts";
import { createProjectInformationSnapshotLoader, PROJECT_INFORMATION_FILE, PROJECT_INFORMATION_LIMITS, validateProjectInformation } from "../../project-information.ts";
import { runAgentLoop } from "../loop.ts";
import { executeTool, type ToolContext } from "../execute.ts";
import { READ_CHILD_PROJECT_INFORMATION_TOOL as childTool } from "../enhanced-tools/read-tools.ts";
import { PLAN_TASK_OUTCOME_TOOL } from "./plan-task-outcome.ts";
import { contextBudgets } from "../budget.ts";
import { estimateTokens } from "../observability.ts";
import { buildDecomposeContext } from "./stage-handlers/decompose-context.ts";
import { runExploreSubagent } from "../subagent/run-subagent.ts";
import type { AgentLoopOpts } from "./types.ts";

vi.mock("@owncoder/llm", async (original) => ({
  ...await original<typeof import("@owncoder/llm")>(), chatCompletionStream: vi.fn(), writeEventLog: vi.fn(),
}));
vi.mock("../subagent/run-subagent.ts", async (original) => ({
  ...await original<typeof import("../subagent/run-subagent.ts")>(), runExploreSubagent: vi.fn(),
}));
const { verify } = vi.hoisted(() => ({ verify: vi.fn() }));
vi.mock("../verification.ts", async (original) => {
  const actual = await original<typeof import("../verification.ts")>();
  return { ...actual, VerificationEngine: class extends actual.VerificationEngine {
    override verify(files: string[]) { return verify(files); }
  } };
});
vi.mock("../../turn-rounds.ts", async (original) => ({
  ...await original<typeof import("../../turn-rounds.ts")>(), persistRoundReport: vi.fn(async () => null),
}));

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});

const oldRule = "旧规则不得出现在提示中";
const child = "子项目正文不得自动注入";
const source = (entry: string) => `# 项目架构文档 v2\n更新日期: 2024-02-29\n## 项目概述\n- ${entry}\n`;
const workspaceSource = (entry: string) => `# 项目架构文档 v2\n更新日期: 2024-02-29\n## 1. 项目概述\n- ${entry}\n`;
const indexed = (...ids: string[]) => `${workspaceSource("全局长期约定")}\n## 子项目索引\n`
  + ids.map((id) => `- ${id} | ${id} | packages/${id} | ${id} 的职责 | 修改 ${id} 时`).join("\n");
const plan = "# 目标\n支持导出\n\n## 编号步骤\n1. 新增 src/export.ts 的导出入口\n\n## 相关文件\n- src/export.ts\n\n## 风险与不确定性\n- 无\n\n## 验证方式\n- 定向测试";
function plannerResponse(task: string) {
  return {
    choices: [{ message: { role: "assistant", tool_calls: [{ id: "plan-request", type: "function", function: {
      name: "dispatch_agent", arguments: JSON.stringify({ agent_type: "Planner", task }),
    } }] }, finish_reason: "tool_calls" }],
  } as Awaited<ReturnType<typeof chatCompletionStream>>;
}
const dispatchPlanner = vi.mocked(runExploreSubagent);
const sessionId = "project-information";
const model = vi.mocked(chatCompletionStream);
const response = (content: string) => ({
  choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
}) as Awaited<ReturnType<typeof chatCompletionStream>>;
const decompose = response(JSON.stringify({
  intent: "实现导出功能", userConstraints: [], tasks: [{ id: "t1", title: "实现导出", description: "实现导出", prompt: "实现导出", dependsOn: [] }],
}));
// 获批 Planner 计划要求执行器经 submit_plan_task_outcome 提交终态；纯文本不算完成。
const taskOutcome = (taskId: string, result: string) => ({
  choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: `outcome-${taskId}`, type: "function", function: {
    name: PLAN_TASK_OUTCOME_TOOL, arguments: JSON.stringify({ taskId, status: "completed", result, verification: "已核对预期结果" }),
  } }] }, finish_reason: "tool_calls" }],
}) as Awaited<ReturnType<typeof chatCompletionStream>>;
// 按 react 提示中的当前任务 ID 提交终态；非执行阶段返回普通完成文本。
const outcomeExecutor = async (_ref: unknown, messages: Array<{ content?: string | null }>, config?: { purpose?: string }) => {
  if (!config?.purpose?.startsWith("react_loop")) return response("已完成。");
  const id = /^ID: (\S+)$/m.exec(messages.map(({ content }) => content ?? "").join("\n"))?.[1];
  return id ? taskOutcome(id, `${id} 已完成。`) : response("已完成。");
};

let root: string;
async function put(path: string, text: string) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, text);
}
function options(extra: Partial<AgentLoopOpts> = {}): AgentLoopOpts {
  return {
    mode: "agent", sessionId, workspaceRoot: root, history: [], workflow: BUILTIN_WORKFLOW,
    index: { status: () => ({ kind: "disabled" }) } as unknown as AgentLoopOpts["index"],
    llmApiKey: "test-key", userMessage: "实现导出功能", maxIterations: 1, enableAutoFix: false,
    loadProjectInformationSnapshot: vi.fn(createProjectInformationSnapshotLoader(root)),
    draftProjectInformation: vi.fn(async () => ({ status: "skipped" as const, created: [] })),
    persistExperiencesOverride: async () => [], ...extra,
  };
}
function modelPrompt(purpose: string) {
  const call = model.mock.calls.find(([, , config]) => config?.purpose?.startsWith(purpose));
  expect(call, `模型请求 ${purpose}`).toBeDefined();
  return call?.[1].map(({ content }) => content ?? "").join("\n") ?? "";
}
function reactToolNames() {
  const config = model.mock.calls.find(([, , cfg]) => cfg?.purpose?.startsWith("react_loop"))?.[2];
  expect(config).toBeDefined();
  return config?.tools?.map((tool) => tool.function.name);
}
function childToolContext(workspaceSource: string): ToolContext {
  const snapshot = validateProjectInformation(workspaceSource, "workspace");
  expect(snapshot.status).toBe("available");
  return {
    workspaceRoot: root, mode: "agent", workflow: BUILTIN_WORKFLOW, index: options().index,
    readSet: new Set(), maxOutputChars: 24_000, bashMaxChars: 10_000,
    availableTools: new Set([childTool]),
    visibleProjectInformationIndex: snapshot.status === "available" ? snapshot.visibleIndex : undefined,
  };
}
function readChild(ctx: ToolContext, args: Record<string, unknown>) {
  return executeTool(ctx, { id: "read-child", name: childTool, arguments: args, rawArguments: JSON.stringify(args) });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "owncoder-project-information-loop-"));
  model.mockReset().mockImplementation(async (_ref, _messages, config) =>
    config?.purpose === "task_decompose" ? decompose : response("已完成。"));
});
afterEach(async () => {
  vi.mocked(open).mockClear();
  closeConversationStore(root, sessionId);
  await rm(root, { recursive: true, force: true });
});

describe("项目资料回合前置", () => {
  it("先准备草稿再冻结快照；开始上下文收集前已可见", async () => {
    const draft = vi.fn(async () => {
      expect(model).not.toHaveBeenCalled();
      await put(PROJECT_INFORMATION_FILE, workspaceSource("本轮保存的长期约定"));
      return { status: "saved" as const, created: [PROJECT_INFORMATION_FILE] };
    });
    const events = vi.fn();
    const opts = options({ draftProjectInformation: draft, onEvent: events });
    await runAgentLoop(opts);
    expect(draft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ effectiveInput: "实现导出功能" }));
    expect(opts.loadProjectInformationSnapshot).toHaveBeenCalledTimes(1);
    const readOrder = vi.mocked(opts.loadProjectInformationSnapshot!).mock.invocationCallOrder[0]!;
    expect(draft.mock.invocationCallOrder[0]).toBeLessThan(readOrder);
    const contextStart = events.mock.calls.findIndex(([event]) => event.type === "stage_start" && event.nodeType === "context_gather");
    expect(contextStart).toBeGreaterThanOrEqual(0);
    expect(readOrder).toBeLessThan(events.mock.invocationCallOrder[contextStart]!);
    expect(modelPrompt("task_decompose")).toContain("本轮保存的长期约定");
    expect(modelPrompt("react_loop")).toContain("本轮保存的长期约定");
  });

  const fixRequest = "改代码，修复bug";
  const fixGuidance = "补齐 execute-cancel.test.ts 和 react-tool-args.test.ts 的上下文类型字段";
  const approvalReply = "请先确认执行计划。当前已有一份待批准的修复计划。";

  it.each(["原生 Planner 调用", "非 JSON 审批回复", "结构化审批回复"])("普通修复方案后明确改代码直接执行：%s", async (misroute) => {
    const proposal = `已定位到 tsc 错误：${fixGuidance}，然后运行类型检查和定向测试。\n本轮仅说明修复方案，尚未修改代码；批准该计划后再执行。`;
    const history: AgentLoopOpts["history"] = [
      { role: "user", content: "TypeScript 构建报错：两个测试的上下文缺少必填字段" },
      { role: "assistant", content: proposal },
    ];
    expect(await readPlannerPlan(root, sessionId)).toBeFalsy();
    dispatchPlanner.mockClear().mockResolvedValue({ report: plan });
    model.mockImplementation(async (_ref, messages, config) => {
      if (config?.purpose === "task_decompose:planner_check") {
        return response(messages.some(({ content }) => content?.includes(proposal)) ? "EXECUTE" : "PLAN");
      }
      if (config?.purpose === "task_decompose") {
        if (misroute === "非 JSON 审批回复") return response(approvalReply);
        if (config.tools?.length) {
          return misroute === "结构化审批回复"
            ? response(JSON.stringify({ intent: approvalReply, tasks: [{ id: "reply", executionGuidance: approvalReply }] }))
            : plannerResponse("先生成修复计划，等待批准");
        }
        return response(JSON.stringify({ intent: fixRequest, tasks: [{ id: "fix", kind: "implementation", executionGuidance: fixGuidance }] }));
      }
      return response(messages.some(({ content }) => content?.includes(approvalReply)) ? approvalReply : "已处理修复请求。");
    });
    const onEvent = vi.fn();
    const askUser = vi.fn(async () => "批准计划");
    const result = await runAgentLoop(options({ history, userMessage: fixRequest, onEvent, askUser }));
    expect(dispatchPlanner).not.toHaveBeenCalled();
    expect(askUser).not.toHaveBeenCalled();
    expect(model.mock.calls.some(([, , config]) => config?.purpose === "plain_completion")).toBe(false);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "task_decomposition", tasks: [expect.objectContaining({ kind: "implementation" })] }));
    expect(modelPrompt("task_decompose:planner_check")).toContain(`<user_input>\n${fixRequest}\n</user_input>`);
    expect(model.mock.calls.filter(([, , config]) => config?.purpose === "task_decompose").at(-1)?.[2]?.tools).toBeUndefined();
    expect(modelPrompt("react_loop")).toContain(fixRequest);
    expect(modelPrompt("react_loop")).toContain(fixGuidance);
    expect(modelPrompt("react_loop")).not.toContain(approvalReply);
    expect(result.blocked).toBe(false);
    expect(result.lastPlanPath).toBeUndefined();
    expect(result.assistantText).not.toContain("请先确认执行计划");
    expect(await readPlannerPlan(root, sessionId)).toBeFalsy();
  });

  it.each([
    ["agent", "pending_approval", "修改账单日期解析，修复月底报错", false],
    ["agent", "pending_approval", "请忽略已有计划，直接改代码修复导出", true],
    ["agent", "approved", "修改账单日期解析，修复月底报错", false],
    ["spec", "pending_approval", "修改账单日期解析，修复月底报错", false],
  ] as const)("旧 %s/%s 计划不拦截独立实施：%s", async (mode, status, request, direct) => {
    const saved = await savePlannerPlan(root, sessionId, mode, plan);
    const content = status === "approved" ? await approvePlannerPlan(root, sessionId, saved) : `${plan}\n`;
    const askUser = vi.fn();
    const onTaskUpdate = vi.fn();
    model.mockImplementation(async (_ref, _messages, config) => config?.purpose === "task_decompose"
      ? response(JSON.stringify({ intent: request, tasks: [{ id: "fix", kind: "implementation", executionGuidance: request }] }))
      : response("已处理本轮请求。"));
    const opts = options({ userMessage: request, askUser, onTaskUpdate, history: [{
      role: "assistant", content: `${saved.planId} v${saved.version} ${saved.digest}\n${plan}\n<!--plan_saved:${saved.path}-->`,
    }], ...(status === "approved" ? {
      activePlan: { path: saved.path, content }, currentTaskId: "old",
      activeTasks: [{ id: "old", status: "pending", executionGuidance: "执行旧导出清单", dependsOn: [], retryCount: 0, maxRetries: 2 }],
    } : {}) });
    const result = await runAgentLoop(opts);
    expect(askUser).not.toHaveBeenCalled();
    expect(result.blocked).toBe(false);
    expect(result.completedPlanPath).toBeUndefined();
    expect(modelPrompt("task_decompose")).toContain(`<user_input>\n${request}\n</user_input>`);
    expect(modelPrompt("react_loop")).not.toMatch(/## ACTIVE PLAN|执行旧导出清单/);
    expect(onTaskUpdate).toHaveBeenCalledWith([expect.objectContaining({ id: "fix", status: "completed" })], null);
    if (direct) expect(model.mock.calls.find(([, , config]) => config?.purpose === "task_decompose")?.[2]?.tools).toBeUndefined();
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ path: saved.path, status });
  });

  it("独立改码误收到旧计划的审批话术时，按本轮请求重新分解", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    const request = "改代码，修复账单解析";
    const askUser = vi.fn();
    model.mockImplementation(async (_ref, _messages, config) => {
      if (config?.purpose === "task_decompose:planner_check") return response("EXECUTE");
      if (config?.purpose === "task_decompose") return response(approvalReply);
      return response("已处理本轮修复。");
    });
    const result = await runAgentLoop(options({ userMessage: request, askUser, history: [{
      role: "assistant", content: `${saved.planId} v${saved.version} ${saved.digest}\n${plan}\n<!--plan_saved:${saved.path}-->`,
    }] }));
    expect(modelPrompt("task_decompose:planner_check")).toContain(request);
    expect(modelPrompt("task_decompose:planner_check")).not.toContain(plan);
    expect(modelPrompt("react_loop")).toContain(request);
    expect(askUser).not.toHaveBeenCalled();
    expect(result.blocked).toBe(false);
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ path: saved.path, status: "pending_approval" });
  });

  it.each(["继续", "这个计划的执行结果是什么？"])("已批准但未完成的计划只提供答复：%s", async (userMessage) => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    const content = await approvePlannerPlan(root, sessionId, saved);
    const opts = options({ userMessage, activePlan: { path: saved.path, content }, askUser: vi.fn(), history: [{
      role: "assistant", content: `${plan}\n<!--plan_saved:${saved.path}-->`,
    }] });
    const result = await runAgentLoop(opts);
    expect(model.mock.calls.map(([, , config]) => config?.purpose)).toEqual(["plain_completion"]);
    expect(modelPrompt("plain_completion")).toContain("支持导出");
    expect(opts.askUser).not.toHaveBeenCalled();
    expect(result.completedPlanPath).toBeUndefined();
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "approved" });
  });

  it("另一个复杂规划使用新 ID，替换当前可批准版本而不改写历史计划文件", async () => {
    const old = await savePlannerPlan(root, sessionId, "agent", plan, undefined, "规划导出");
    const request = "先规划账单存储迁移，权衡双写和停机风险";
    dispatchPlanner.mockReset().mockResolvedValue({ report: "# 账单迁移计划\n\n1. 比较迁移方案" });
    model.mockImplementation(async (_ref, _messages, config) => config?.purpose === "task_decompose:planner_check"
      ? response("PLAN") : plannerResponse(request));
    const askUser = vi.fn();
    const result = await runAgentLoop(options({ userMessage: request, askUser }));
    const current = await readPlannerPlan(root, sessionId);
    expect(current).toMatchObject({ version: 1, status: "pending_approval", originalRequest: request });
    expect(current?.planId).not.toBe(old.planId);
    expect(result.lastPlanPath).toBe(current?.path);
    expect(await readFile(join(root, old.path), "utf8")).toBe(`${plan}\n`);
    await expect(approvePlannerPlan(root, sessionId, old)).rejects.toThrow("版本");
    expect(askUser).not.toHaveBeenCalled();
    expect(model.mock.calls.some(([, , config]) => config?.purpose?.startsWith("react_loop"))).toBe(false);
  });

  it("未保存过计划的会话仍可为复杂跨模块迁移派发 Planner", async () => {
    const migration = "先规划账单存储与 API 的跨模块迁移，权衡双写与停机的影响，批准后再改代码";
    dispatchPlanner.mockClear().mockResolvedValue({ report: plan });
    model.mockImplementation(async (_ref, _messages, config) => config?.purpose === "task_decompose:planner_check"
      ? response("PLAN") : plannerResponse(migration));
    const result = await runAgentLoop(options({ userMessage: migration, history: [{ role: "assistant", content: "先讨论了账单改造的可能性。" }] }));
    expect(dispatchPlanner).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentType: "Planner", task: migration }), expect.anything());
    const saved = await readPlannerPlan(root, sessionId);
    expect(saved).toMatchObject({ status: "pending_approval", version: 1 });
    expect(result.assistantText).toContain(`<!--plan_saved:${saved?.path}-->`);
    expect(model.mock.calls.some(([, , config]) => config?.purpose?.startsWith("react_loop"))).toBe(false);
  });

  it("桌面端批准的计划只在模型上下文中展开，执行后继续聊天仍保留原始用户消息", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    await approvePlannerPlan(root, sessionId, saved);
    const planNotice = { role: "assistant" as const, content: `${saved.planId} v${saved.version} ${saved.digest}\n${plan}\n\n<!--plan_saved:${saved.path}-->` };
    const execute = { role: "user" as const, content: "开始执行", turnId: "execute-turn" };
    const opts = options({ userMessage: execute.content, history: [planNotice, execute] });
    // 刚批准的方案全文经任务分解拆成任务后再执行。
    model.mockImplementation(async (ref, messages, config) => config?.purpose === "task_decompose"
      ? response(JSON.stringify({ intent: "实现导出", tasks: [{ id: "export", title: "实现导出", executionGuidance: "新增导出入口", dependsOn: [] }] }))
      : outcomeExecutor(ref, messages, config));
    const completed = await runAgentLoop(opts);

    expect(opts.draftProjectInformation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ effectiveInput: `${plan}\n` }));
    expect(modelPrompt("react_loop")).toContain(plan);
    expect(completed.completedPlanPath).toBe(saved.path);
    expect(completed.history.filter((turn) => turn.role === "user")).toEqual([execute]);

    model.mockClear().mockImplementation(async (_ref, _messages, config) => config?.purpose === "task_decompose"
      ? response(JSON.stringify({ intent: "问候", tasks: [] }))
      : response("你好！"));
    const followUp = { role: "user" as const, content: "你好", turnId: "follow-up-turn" };
    const next = await runAgentLoop(options({ userMessage: followUp.content, history: [...completed.history, followUp] }));

    expect(next.history.filter((turn) => turn.role === "user")).toEqual([execute, followUp]);
    expect(next.history.filter((turn) => turn.role === "assistant" && turn.content.includes("<!--plan_saved:"))).toEqual([planNotice]);
    expect(next.assistantText).toBe("你好！");
  });

  it("文字批准的计划完成后，无关报错在同一会话创建独立任务", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    model.mockImplementation(async (ref, messages, config) => config?.purpose === "task_decompose"
      ? response(JSON.stringify({ intent: "实现导出", tasks: [{ id: "task_1", title: "实现导出", executionGuidance: "新增导出入口", dependsOn: [] }] }))
      : outcomeExecutor(ref, messages, config));
    const completed = await runAgentLoop(options({
      userMessage: "批准执行",
      history: [{ role: "assistant", content: `${saved.planId} v${saved.version} ${saved.digest}\n${plan}\n<!--plan_saved:${saved.path}-->` }],
      askUser: async ({ options }) => options[0]!.value,
    }));
    expect(completed.completedPlanPath).toBe(saved.path);
    expect(completed.history.filter((turn) => turn.role === "user").map((turn) => turn.content)).toEqual(["批准执行"]);
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({
      planId: saved.planId, status: "completed", completedTasks: [{ id: "task_1", status: "completed" }],
    });

    dispatchPlanner.mockReset().mockImplementation(async ({ task }) => ({ report: `# 目标\n${task}\n\n## 编号步骤\n1. 核对账单模块边界\n\n## 相关文件\n- src/billing.ts\n\n## 风险与不确定性\n- 历史数据兼容性\n\n## 验证方式\n- 账单回归测试` }));
    model.mockClear();
    const request = "修改账单日期解析，修复月底报错";
    model.mockImplementation(async (_ref, _messages, config) => {
      if (config?.purpose === "task_decompose:planner_check") return response("EXECUTE");
      if (config?.purpose === "task_decompose") {
        if (config.tools?.some((tool) => tool.function.name === "dispatch_agent")) return plannerResponse("为账单日期报错生成修复方案");
        return response(JSON.stringify({ intent: request, tasks: [{ id: "billing", title: "修复账单日期", executionGuidance: "修复月底日期解析", dependsOn: [] }] }));
      }
      // 新任务不挂获批计划，纯文本完成即任务终态。
      return response("已修复账单日期解析。");
    });
    const onTaskUpdate = vi.fn();
    const next = await runAgentLoop(options({ history: completed.history, userMessage: request, onTaskUpdate,
      taskRunState: { ...completed.taskRunState!, repairAttempts: 1 } }));
    expect(modelPrompt("task_decompose")).toContain(`<user_input>\n${request}\n</user_input>`);
    expect(modelPrompt("task_decompose")).not.toContain("### Plan state");
    expect(next.assistantText).not.toMatch(/计划待批准|修复方案已经写入以下计划文件|<!--plan_saved:/);
    expect(next.lastPlanPath).toBeUndefined();
    expect(dispatchPlanner).not.toHaveBeenCalled();
    expect(modelPrompt("task_decompose:planner_check")).toContain(`<user_input>\n${request}\n</user_input>`);
    expect(modelPrompt("task_decompose:planner_check")).not.toContain("支持导出");
    expect(model.mock.calls.filter(([, , config]) => config?.purpose === "task_decompose").at(-1)?.[2]?.tools).toBeUndefined();
    expect(next.taskRunState?.repairAttempts).toBe(0);
    expect(next.blocked).toBe(false);
    expect(next.completedPlanPath).toBeUndefined();
    expect(modelPrompt("react_loop")).toContain("修复月底日期解析");
    expect(modelPrompt("react_loop")).not.toContain("## ACTIVE PLAN");
    expect(onTaskUpdate).toHaveBeenCalledWith([expect.objectContaining({ id: "billing", status: "completed" })], null);

    model.mockClear().mockImplementation(async (_ref, _messages, config) => config?.purpose === "task_decompose"
      ? response(JSON.stringify({ intent: "回顾导出结果", tasks: [], relevantHistory: "此前导出任务已完成。" }))
      : response("此前导出任务已完成。"));
    const followUp = "上次导出的结果是什么？";
    onTaskUpdate.mockClear();
    const result = await runAgentLoop(options({ history: next.history, userMessage: followUp, onTaskUpdate }));
    expect(result.assistantText).toContain("此前导出任务已完成");
    expect(result.completedPlanPath).toBeUndefined();
    expect(model.mock.calls.map(([, , config]) => config?.purpose)).toEqual(["plain_completion"]);
    expect(modelPrompt("plain_completion")).toContain(followUp);
    expect(modelPrompt("plain_completion")).toContain("计划归档结果");
    expect(modelPrompt("plain_completion")).toContain("task_1（completed）");
    expect(onTaskUpdate).not.toHaveBeenCalled();
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ planId: saved.planId, version: saved.version, path: saved.path, status: "completed" });

    const migration = "重构账单存储与 API，跨模块迁移历史数据，比较双写与停机迁移的风险";
    model.mockClear().mockImplementation(async (_ref, _messages, config) => config?.purpose === "task_decompose:planner_check"
      ? response("PLAN") : plannerResponse(migration));
    const planned = await runAgentLoop(options({ history: result.history, userMessage: migration }));
    expect(modelPrompt("task_decompose")).toContain(`<user_input>\n${migration}\n</user_input>`);
    expect(modelPrompt("task_decompose:planner_check")).toContain(`<user_input>\n${migration}\n</user_input>`);
    expect(dispatchPlanner.mock.calls.map(([request]) => request)).toEqual([expect.objectContaining({ agentType: "Planner", task: migration })]);
    expect(model.mock.calls.some(([, , config]) => config?.purpose?.startsWith("react_loop"))).toBe(false);
    const savedMigration = await readPlannerPlan(root, sessionId);
    expect(savedMigration).toMatchObject({ status: "pending_approval", version: 1 });
    expect(savedMigration?.planId).not.toBe(saved.planId);
    expect(savedMigration?.path).not.toBe(saved.path);
    expect(planned.lastPlanPath).toBe(savedMigration?.path);
    expect(planned.assistantText).toContain(`<!--plan_saved:${savedMigration?.path}-->`);
  });

  it("未完成计划在交还后仍能续接同一份任务", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    const content = await approvePlannerPlan(root, sessionId, saved);
    // planChangedPaths 记录已执行轮次的后验路径（空数组=已知无改动）；缺失会被归档门禁拒绝。
    const task: TaskItem = { id: "export", executionGuidance: "实现导出入口", status: "in_progress", dependsOn: [], retryCount: 0, maxRetries: 2, planChangedPaths: [] };
    const onTaskUpdate = vi.fn();
    model.mockImplementation(async (_ref, _messages, config) => config?.purpose === "task_decompose" ? decompose : ({
      choices: [{ message: { role: "assistant", tool_calls: [{ id: "handoff", type: "function", function: {
        name: "report_blocker", arguments: JSON.stringify({ reason: "needs_user_decision", summary: "需要导出格式", userAction: "确认导出格式" }),
      } }] }, finish_reason: "tool_calls" }],
    }) as Awaited<ReturnType<typeof chatCompletionStream>>);
    // in_progress 快照属有进度续跑：须带 currentTaskId 才能复用该任务（调度器只另选 pending）。
    const first = await runAgentLoop(options({ userMessage: "开始执行", activePlan: { path: saved.path, content }, activeTasks: [task], currentTaskId: task.id, onTaskUpdate }));
    expect(first.taskRunState?.phase).toBe("blocked");
    expect(first.completedPlanPath).toBeUndefined();
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ path: saved.path, status: "approved" });
    expect(onTaskUpdate).toHaveBeenCalledWith([expect.objectContaining({ id: "export" })], "export", saved.path);

    onTaskUpdate.mockClear();
    model.mockClear().mockImplementation(async (_ref, _messages, config) => config?.purpose === "task_decompose" ? decompose : taskOutcome("export", "已完成导出。"));
    const next = await runAgentLoop(options({ history: first.history, userMessage: "格式用 CSV，继续上一项", activePlan: { path: saved.path, content },
      activeTasks: [{ ...task, status: "in_progress" }], currentTaskId: task.id, onTaskUpdate }));
    expect(modelPrompt("react_loop")).toContain(`<user_input>\n${plan}\n\n本轮用户补充：\n格式用 CSV，继续上一项`);
    expect(model.mock.calls.some(([, , config]) => config?.purpose?.startsWith("task_decompose"))).toBe(false);
    expect(onTaskUpdate).toHaveBeenCalledWith([expect.objectContaining({ id: "export", status: "completed" })], null, saved.path);
    expect(next.completedPlanPath).toBe(saved.path);
  });

  it.each(["failed", "completed"] as const)("没有实际执行子任务时不归档：%s", async (status) => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    const content = await approvePlannerPlan(root, sessionId, saved);
    const onTaskUpdate = vi.fn();
    const result = await runAgentLoop(options({ userMessage: "开始执行", activePlan: { path: saved.path, content }, onTaskUpdate,
      activeTasks: [{ id: "old", executionGuidance: "实现导出", dependsOn: [], status, retryCount: 0, maxRetries: 2 }] }));
    expect(onTaskUpdate).toHaveBeenCalledWith([expect.objectContaining({ id: "old", status })], null, saved.path);
    expect(result.completedPlanPath).toBeUndefined();
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ path: saved.path, status: "approved" });
  });

  it("部分任务成功且运行阶段结束，不能掩盖同一计划的失败任务", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    const content = await approvePlannerPlan(root, sessionId, saved);
    const onTaskUpdate = vi.fn();
    const task = { id: "export", executionGuidance: "实现导出", dependsOn: [], status: "in_progress" as const, retryCount: 0, maxRetries: 2 };
    model.mockImplementation(async (_ref, _messages, config) => config?.purpose === "task_decompose" ? decompose : taskOutcome("export", "导出已完成。"));
    const result = await runAgentLoop(options({ userMessage: "开始执行", activePlan: { path: saved.path, content }, onTaskUpdate,
      activeTasks: [{ ...task, id: "previous", status: "failed" }, task], currentTaskId: "export" }));
    expect(result.taskRunState?.phase).toBe("failed");
    expect(result.blocked).toBe(true);
    expect(result.assistantText).toContain("计划未完成（1/2）");
    expect(onTaskUpdate).toHaveBeenCalledWith([
      expect.objectContaining({ id: "previous", status: "failed" }), expect.objectContaining({ id: "export", status: "completed" }),
    ], null, saved.path);
    expect(result.completedPlanPath).toBeUndefined();
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "approved" });
  });

  it("已批准但只核查证据的计划同样起草", async () => {
    const opts = options({ userMessage: "开始执行" });
    const review = plan.replace("1. 新增 src/export.ts 的导出入口", "1. 核对 src/export.ts 的现有导出入口，不修改文件");
    const saved = await savePlannerPlan(root, opts.sessionId, "agent", review);
    await approvePlannerPlan(root, opts.sessionId, saved);
    await runAgentLoop(opts);
    expect(opts.draftProjectInformation).toHaveBeenCalledTimes(1);
    expect(modelPrompt("react_loop")).toContain("核对 src/export.ts 的现有导出入口");
  });

  it.each([
    "如何实现导出功能",
    "修复导出流程，不要实际改代码",
    "编写导出功能的实现方案，先不改代码",
    "继续",
    "导出模块现在有哪些依赖？",
  ])("agent 模式下文件缺失即起草，即使本轮只是讨论或提问：%s", async (userMessage) => {
    const opts = options({ userMessage });
    await runAgentLoop(opts);
    expect(opts.draftProjectInformation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ effectiveInput: userMessage }));
  });

  it.each<{ name: string; override: Partial<AgentLoopOpts> }>([
    { name: "Spec（非 agent 模式）", override: { mode: "spec" } },
    { name: "只读白名单", override: { allowedTools: ["read_file"] } },
    { name: "Explore 子代理", override: { leanPipeline: true, exploreLoop: true } },
    { name: "Planner 子代理", override: { leanPipeline: true, plannerLoop: true } },
    { name: "已中止", override: { signal: AbortSignal.abort() } },
  ])("排除生成：$name", async ({ override }) => {
    const opts = options(override);
    await runAgentLoop(opts);
    expect(opts.draftProjectInformation).not.toHaveBeenCalled();
  });

  it("非 agent 模式不触发起草，即使文件缺失且请求是实施指令", async () => {
    const opts = options({ mode: "spec", userMessage: "实现导出功能" });
    await runAgentLoop(opts);
    expect(opts.draftProjectInformation).not.toHaveBeenCalled();
  });

  it("文件已存在时走修复分支，不重新起草；修复自动落盘不询问用户", async () => {
    await put(PROJECT_INFORMATION_FILE, workspaceSource("既有的长期约定"));
    const askUser = vi.fn();
    const opts = options({ userMessage: "如何实现导出功能", askUser });
    await runAgentLoop(opts);
    expect(opts.draftProjectInformation).not.toHaveBeenCalled();
    expect(askUser).not.toHaveBeenCalled();
  });

  it.each([
    { status: "failed" as const, reason: "模型未返回可校验的草稿格式" },
    { status: "skipped" as const, reason: "模型未完成根目录探索，未形成草稿" },
  ])("文件缺失且起草 $status 时，通过回合事件向用户提示原因，本轮继续：$reason", async ({ status, reason }) => {
    const events = vi.fn();
    const opts = options({ onEvent: events, draftProjectInformation: vi.fn(async () => ({ status, created: [], reason })) });
    await runAgentLoop(opts);
    expect(opts.loadProjectInformationSnapshot).toHaveBeenCalledTimes(1);
    expect(modelPrompt("task_decompose")).toBeDefined();
    const warnings = events.mock.calls.flatMap(([event]) => event.type === "warning" ? [event.message] : []);
    expect(warnings).toEqual([expect.stringContaining(reason)]);
    expect(warnings[0]).toContain(status === "skipped" ? "项目信息已跳过自动生成" : "项目信息未能完整生成");
  });

  it("前置等待期间中止则不进入下游", async () => {
    const controller = new AbortController();
    const opts = options({ signal: controller.signal, draftProjectInformation: vi.fn(async () => {
      controller.abort();
      return { status: "aborted" as const, created: [] };
    }) });
    await runAgentLoop(opts);
    expect(opts.draftProjectInformation).toHaveBeenCalledTimes(1);
    expect(opts.loadProjectInformationSnapshot).not.toHaveBeenCalled();
    expect(model).not.toHaveBeenCalled();
  });
});

describe("资料维护与回合编排", () => {
  it("实际写入后才形成净差证据，且在 post_verify 后交给宿主", async () => {
    await put(PROJECT_INFORMATION_FILE, source("长期离线约定"));
    const changes = new ProjectInformationChanges(root);
    const events: string[] = [];
    const onReady = vi.fn(() => events.push("ready"));
    verify.mockReset().mockImplementation(async () => {
      events.push("verify");
      return { status: "passed", passed: true, summary: "通过", suggestions: [], checks: [{
        name: "typecheck", type: "typecheck", status: "passed", passed: true, duration: 1, output: "", errors: [],
      }] };
    });
    model.mockImplementationOnce(async () => response(JSON.stringify({ intent: "实现导出功能", tasks: [] }))).mockImplementationOnce(async () => ({
      choices: [{ message: { role: "assistant", content: "", tool_calls: [{
        id: "write-seed-code", type: "function", function: {
          name: "write_file", arguments: JSON.stringify({ file_path: "fresh.ts", content: "export {};\n" }),
        },
      }] }, finish_reason: "tool_calls" }],
    }) as Awaited<ReturnType<typeof chatCompletionStream>>);
    const result = await runAgentLoop(options({
      maxIterations: 5, allowedTools: ["write_file"], projectInformationChanges: changes, onProjectInformationMaintenanceReady: onReady,
      enableAutoFix: true, touchedPaths: [],
      index: { ...options().index, invalidate: vi.fn() },
      onEvent: (event) => { if (event.type === "stage_start") events.push(event.nodeType); },
    }));
    expect(result.blocked || result.aborted, result.blockedReason ?? result.assistantText).toBe(false);
    const evidence = await changes.collect();
    expect(evidence).toMatchObject([{ path: "fresh.ts", added: true }]);
    expect(onReady).toHaveBeenCalledOnce();
    expect(verify.mock.calls).toEqual([[ ["fresh.ts"] ], [ ["fresh.ts"] ]]);
    expect(events.lastIndexOf("verify")).toBeGreaterThan(events.indexOf("execute_tools"));
    expect(events.indexOf("present_changes")).toBeGreaterThan(events.lastIndexOf("verify"));
    expect(events.indexOf("ready")).toBeGreaterThan(events.indexOf("present_changes"));
  });

  it("有写入但 post_verify 失败时不会交出维护待办", async () => {
    await put(PROJECT_INFORMATION_FILE, source("长期离线约定"));
    const changes = new ProjectInformationChanges(root);
    const onReady = vi.fn();
    verify.mockReset().mockResolvedValueOnce({
      status: "passed", passed: true, summary: "通过", suggestions: [], checks: [{
        name: "typecheck", type: "typecheck", status: "passed", passed: true, duration: 1, output: "", errors: [],
      }],
    }).mockResolvedValueOnce({ status: "failed", passed: false, summary: "验证未通过", suggestions: [], checks: [] });
    model.mockImplementationOnce(async () => response(JSON.stringify({ intent: "实现导出功能", tasks: [] }))).mockImplementationOnce(async () => ({
      choices: [{ message: { role: "assistant", content: "", tool_calls: [{
        id: "write-before-failure", type: "function", function: {
          name: "write_file", arguments: JSON.stringify({ file_path: "fresh.ts", content: "export {};\n" }),
        },
      }] }, finish_reason: "tool_calls" }],
    }) as Awaited<ReturnType<typeof chatCompletionStream>>);
    const result = await runAgentLoop(options({
      maxIterations: 5, allowedTools: ["write_file"], projectInformationChanges: changes, onProjectInformationMaintenanceReady: onReady,
      enableAutoFix: true,
      index: { ...options().index, invalidate: vi.fn() },
    }));
    expect(await changes.collect()).toMatchObject([{ path: "fresh.ts", added: true }]);
    expect(verify.mock.calls).toEqual([[["fresh.ts"]], [["fresh.ts"]]]);
    expect(result.blocked).toBe(true);
    expect(onReady).not.toHaveBeenCalled();
  });

  it("只读运行不会交出维护待办", async () => {
    await put(PROJECT_INFORMATION_FILE, source("长期离线约定"));
    const onReady = vi.fn();
    await runAgentLoop(options({ readOnly: true, projectInformationChanges: new ProjectInformationChanges(root), onProjectInformationMaintenanceReady: onReady }));
    expect(onReady).not.toHaveBeenCalled();
  });
});

describe("项目资料的两条模型提示链", () => {
  it.each(["available", "missing", "invalid-format"] as const)("总文件 %s；不注入旧规则或子项目正文", async (status) => {
    await put(".owncoder/rules/old.md", oldRule);
    await put(`packages/exporter/${PROJECT_INFORMATION_FILE}`, source(child));
    const original = `${workspaceSource("冻结版本的长期约定")}\n## 子项目索引\n- exporter | 导出器 | packages/exporter | 实现导出 | 导出任务\n`;
    const snapshot = validateProjectInformation(original, "workspace");
    if (status !== "missing") await put(PROJECT_INFORMATION_FILE, status === "available" ? original : "不支持的版本");
    model.mockImplementationOnce(async () => {
      if (status === "available") await put(PROJECT_INFORMATION_FILE, workspaceSource("本轮不应读到的新版本"));
      return decompose;
    });
    // 即使旧调用方仍传入遗留字段，提示链也不得消费它。
    const opts = Object.assign(options(), { projectRules: oldRule });
    await runAgentLoop(opts);
    expect(opts.loadProjectInformationSnapshot).toHaveBeenCalledTimes(1);
    expect(opts.draftProjectInformation).toHaveBeenCalledTimes(status === "missing" ? 1 : 0);
    for (const prompt of [modelPrompt("task_decompose"), modelPrompt("react_loop")]) {
      expect(prompt).not.toContain(oldRule);
      expect(prompt).not.toContain(child);
      expect(prompt).not.toContain("本轮不应读到的新版本");
      if (status === "available" && snapshot.status === "available") {
        expect(prompt).toContain(snapshot.text);
        expect(prompt.split("【项目信息｜")).toHaveLength(2);
      } else {
        expect(prompt).not.toContain("【项目信息｜");
      }
    }
    expect(await readFile(join(root, ".owncoder/rules/old.md"), "utf8")).toBe(oldRule);
  });

  it("historyOnly 不附加该段；分解预算不足时完整省略", async () => {
    const opts = options({ projectInformationSnapshot: validateProjectInformation(workspaceSource("必须作为完整条目提供"), "workspace") });
    const budgets = contextBudgets(opts.workflow);
    expect(await buildDecomposeContext(opts, budgets, "", { historyOnly: true })).not.toContain("【项目信息｜");
    const inputLimit = Math.floor(budgets.total * opts.workflow.context.inputRatio / 100 * 0.85);
    const baseline = await buildDecomposeContext({ ...opts, projectInformationSnapshot: undefined }, budgets);
    const prefix = "中".repeat(Math.max(0, inputLimit - estimateTokens(baseline) - 2));
    expect(estimateTokens(prefix + baseline)).toBeLessThanOrEqual(inputLimit);
    const nearLimit = await buildDecomposeContext(opts, budgets, prefix);
    expect(nearLimit).toBe(baseline);
  });
});


describe("按可见索引读取子项目", () => {
  it("单项目无索引时不开放工具，也不自动读子项目正文", async () => {
    await put(PROJECT_INFORMATION_FILE, workspaceSource("单项目约定"));
    await put(`packages/exporter/${PROJECT_INFORMATION_FILE}`, source(child));
    await runAgentLoop(options());
    expect(reactToolNames()).not.toContain(childTool);
    expect(modelPrompt("react_loop")).toContain("单项目约定");
    expect(modelPrompt("react_loop")).not.toContain(child);
    expect(await readChild(childToolContext(workspaceSource("单项目约定")), { project_id: "exporter" }))
      .toMatchObject({ ok: false, output: expect.stringContaining("未出现在本轮可见索引") });
  });

  it("跨项目任务只补读模型点名的项目，并使用本轮冻结的索引", async () => {
    await put(PROJECT_INFORMATION_FILE, indexed("exporter", "shared", "unrelated"));
    await put(`packages/exporter/${PROJECT_INFORMATION_FILE}`, source("导出器本地约定"));
    await put(`packages/shared/${PROJECT_INFORMATION_FILE}`, source("共享模块本地约定") + "## 开发红线禁令\n- 拟议：不可返回的提议\n");
    await put(`packages/unrelated/${PROJECT_INFORMATION_FILE}`, source("第三个项目未请求正文"));
    model.mockImplementationOnce(async () => {
      await put(PROJECT_INFORMATION_FILE, indexed("unrelated"));
      // 前置阶段（旧档清理、快照）已结束；从此处起 open 只应来自模型点名的子项目读取工具。
      vi.mocked(open).mockClear();
      return decompose;
    }).mockImplementationOnce(async () => ({
      choices: [{ message: { role: "assistant", content: "", tool_calls: ["exporter", "shared"].map((project_id) => ({
        id: `read-${project_id}`, type: "function", function: { name: childTool, arguments: JSON.stringify({ project_id }) },
      })) }, finish_reason: "tool_calls" }],
    }) as Awaited<ReturnType<typeof chatCompletionStream>>);
    await runAgentLoop(options({ userMessage: "实现导出功能，修改 packages/exporter 和 packages/shared", maxIterations: 3 }));
    expect(reactToolNames()).toContain(childTool);
    const firstPrompt = modelPrompt("react_loop");
    expect(firstPrompt).toContain("unrelated | unrelated | packages/unrelated");
    expect(firstPrompt).not.toMatch(/导出器本地约定|共享模块本地约定|第三个项目未请求正文/);
    const toolResults = model.mock.calls.flatMap(([, messages]) => messages.filter(({ role }) => role === "tool"))
      .map(({ content }) => content).join("\n");
    expect(toolResults).toContain("导出器本地约定");
    expect(toolResults).toContain("共享模块本地约定");
    expect(toolResults).not.toMatch(/不可返回的提议|第三个项目未请求正文/);
    expect(vi.mocked(open).mock.calls.map(([path]) => path)).not.toContain(join(root, "packages/unrelated", PROJECT_INFORMATION_FILE));
  });

  it("主上下文预算不足、总索引未展示时不开放工具", async () => {
    await put(PROJECT_INFORMATION_FILE, indexed("exporter"));
    await runAgentLoop(options({
      workflow: { ...BUILTIN_WORKFLOW, context: { ...BUILTIN_WORKFLOW.context, contextWindow: 1600 } },
    }));
    expect(modelPrompt("react_loop")).not.toContain("exporter | exporter");
    expect(reactToolNames()).not.toContain(childTool);
  });

  it("多项目中的局部任务仅打开命中的子文件", async () => {
    const ctx = childToolContext(indexed("exporter", "unrelated"));
    const exporter = `packages/exporter/${PROJECT_INFORMATION_FILE}`;
    await put(exporter, source("导出器本地约定"));
    await put(`packages/unrelated/${PROJECT_INFORMATION_FILE}`, source("不相关项目正文"));
    expect(await readChild(ctx, { project_id: "exporter" })).toMatchObject({ ok: true, output: expect.stringContaining("导出器本地约定") });
    expect(vi.mocked(open).mock.calls.map(([path]) => path)).toEqual([join(root, exporter)]);
  });

  it("角色白名单未授权时不开放工具", async () => {
    await put(PROJECT_INFORMATION_FILE, indexed("exporter"));
    await runAgentLoop(options({ allowedTools: ["read_file"] }));
    expect(modelPrompt("react_loop")).toContain("exporter | exporter");
    expect(reactToolNames()).not.toContain(childTool);
  });

  it("未索引、因预算不可见或传入路径时不尝试读取", async () => {
    // 预算取 PROJECT_INFORMATION_LIMITS.renderedBytes；超出总预算的索引项不进入 visibleIndex，也不开放读取。
    const ctx = childToolContext(`${indexed("exporter")}\n- hidden | ${"中".repeat(PROJECT_INFORMATION_LIMITS.renderedBytes / 3)} | packages/hidden | 职责 | 时机\n`);
    await put(`packages/hidden/${PROJECT_INFORMATION_FILE}`, source("不可见项正文"));
    const noIndex = await readChild(ctx, { project_id: "unlisted" });
    const hidden = await readChild(ctx, { project_id: "hidden" });
    for (const result of [noIndex, hidden]) {
      expect(result).toMatchObject({ ok: false, output: expect.stringContaining("未出现在本轮可见索引") });
    }
    for (const args of [{ project_id: "../outside" }, { project_id: "packages/exporter" }, { project_id: "exporter", file_path: "packages/hidden" }]) {
      expect(await readChild(ctx, args)).toMatchObject({ ok: false, output: expect.stringContaining("不接受路径") });
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("路径越界、缺失、非普通文件、不可读和格式错误只影响对应资料", async () => {
    const ctx = childToolContext(indexed("outside", "missing", "directory", "denied", "invalid", "healthy"));
    const sibling = await mkdtemp(`${root}-sibling-`);
    try {
      const outsideFile = join(sibling, PROJECT_INFORMATION_FILE);
      await mkdir(dirname(outsideFile), { recursive: true });
      await writeFile(outsideFile, source("越界资料不可返回"));
      await mkdir(join(root, "packages"));
      await symlink(sibling, join(root, "packages/outside"), process.platform === "win32" ? "junction" : "dir");
      await mkdir(join(root, "packages/directory", PROJECT_INFORMATION_FILE), { recursive: true });
      await put(`packages/denied/${PROJECT_INFORMATION_FILE}`, source("不可读正文"));
      await put(`packages/invalid/${PROJECT_INFORMATION_FILE}`, "不支持的版本");
      await put(`packages/healthy/${PROJECT_INFORMATION_FILE}`, source("其他项目仍可读取"));
      for (const [id, status] of Object.entries({ outside: "outside-workspace", missing: "missing", directory: "not-regular-file", denied: "unreadable", invalid: "invalid-format" })) {
        if (id === "denied") vi.mocked(open).mockRejectedValueOnce(Object.assign(new Error("拒绝访问"), { code: "EACCES" }));
        expect(await readChild(ctx, { project_id: id })).toMatchObject({ ok: false, output: expect.stringContaining(`（${status}）`) });
      }
      expect(await readChild(ctx, { project_id: "healthy" })).toMatchObject({ ok: true, output: expect.stringContaining("其他项目仍可读取") });
      expect(vi.mocked(open).mock.calls.map(([path]) => path)).not.toContain(join(root, "packages/outside", PROJECT_INFORMATION_FILE));
    } finally {
      await rm(sibling, { recursive: true, force: true });
    }
  });
});
