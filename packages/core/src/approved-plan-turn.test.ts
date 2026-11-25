import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import { BUILTIN_WORKFLOW, removePipelineNode } from "@owncoder/settings";
import { beginTurn, closeConversationStore, loadTurn } from "./conversation-store.ts";
import { activeMetaPath, approvePlannerPlan, parseTasksFromMarkdown, readActiveMeta, readPlannerPlan, savePlannerPlan, writeActiveMeta } from "./plans.ts";
import { PLAN_TASK_OUTCOME_TOOL } from "./harness/loop/plan-task-outcome.ts";
import { isFailureReport } from "./harness/loop/task-reports.ts";
import { runAgentPlanner } from "./harness/loop/stage-handlers/planner.ts";
import type { StageHandlerContext } from "./harness/loop/stage-handlers/types.ts";
import { VerificationEngine } from "./harness/verification.ts";
import { PROJECT_INFORMATION_FILE } from "./project-information.ts";
import { approvePlan, type PlansHost } from "./session-plans.ts";
import { createSessionRuntime } from "./session-runtime.ts";
import { executeAgentTurn, type AgentTurnContext } from "./turn-execution.ts";

vi.mock("@owncoder/llm", async (original) => ({
  ...await original<typeof import("@owncoder/llm")>(), chatCompletionStream: vi.fn(), writeEventLog: vi.fn(),
  // 历史语义压缩走非流式入口；不 mock 会发起真实请求并按 3/6/9s 退避重试。
  chatCompletion: vi.fn(),
}));

const sessionId = "approved-plan";
const model = vi.mocked(chatCompletionStream);
const response = (content: string) => ({
  choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
}) as Awaited<ReturnType<typeof chatCompletionStream>>;
const plan = [
  "# 目标", "补齐导出流程", "## 1. 步骤", "1. 接入导出入口", "（2）核对导出字段", "3. 检查导出结果",
  "## 验证方式", "1. 比较预期结果",
].join("\n");
const reports = ["已完成第 1 步：接入导出入口。尝试限制为 15 次（失败也计入）。覆盖失败计入配额。", "已核对导出字段。", "已检查导出结果。"];
const toolResponse = (name: string, args: Record<string, unknown>) => ({
  choices: [{ message: { role: "assistant", content: null,
    tool_calls: [{ id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
}) as Awaited<ReturnType<typeof chatCompletionStream>>;
const outcome = (taskId: string, result: string, status = "completed", extra = {}) => toolResponse(PLAN_TASK_OUTCOME_TOOL, {
  taskId, status, result, ...(status === "completed" ? { verification: "已核对预期结果" } : {}), ...extra,
});
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "owncoder-approved-plan-"));
  const informationFile = join(root, PROJECT_INFORMATION_FILE);
  await mkdir(dirname(informationFile), { recursive: true });
  await writeFile(informationFile, "# 项目架构文档 v2\n更新日期: 2024-02-29\n## 1. 项目概述\n- 保持现有导出约定\n");
  model.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  closeConversationStore(root, sessionId);
  await rm(root, { recursive: true, force: true });
});

async function runTurn(runtime: AgentTurnContext["runtime"], turnId: string, content: string,
  onEvent: NonNullable<AgentTurnContext["onEvent"]>, abortController = new AbortController(),
  overrides: Partial<Pick<AgentTurnContext, "workflow" | "checkpointEnabled" | "sessionChanges">> = {}) {
  const user = { role: "user" as const, content, turnId };
  await beginTurn(root, sessionId, user, turnId);
  runtime.history.push(user);
  return executeAgentTurn({
    sessionId, turnId, text: content, runtime, workspaceRoot: root, abortController, onEvent,
    workflow: BUILTIN_WORKFLOW, llmApiKey: "test-key", checkpointEnabled: false, attachments: [],
    index: { status: () => ({ kind: "disabled" }), invalidate: vi.fn() } as unknown as AgentTurnContext["index"],
    askUser: async ({ options }: Parameters<NonNullable<AgentTurnContext["askUser"]>>[0]) => options![0]!.value,
    enqueueActivePlanUpdate: <T>(work: () => Promise<T>) => work(), ...overrides,
  } as unknown as AgentTurnContext);
}

/** 模型把已批准方案拆成可执行任务时返回的分解 JSON。 */
const splitDecompose = (tasks: Array<{ id: string; dependsOn?: string[]; kind?: string }>) => response(JSON.stringify({
  intent: "实施已批准的导出方案",
  userConstraints: [],
  tasks: tasks.map(({ id, dependsOn, kind }) => ({
    id, title: `执行 ${id}`, description: `执行 ${id}`, prompt: `按方案完成 ${id}`, dependsOn: dependsOn ?? [], kind: kind ?? "implementation",
  })),
}));

function mockExecutor(replies: (taskId: string, prompt: string) => Awaited<ReturnType<typeof chatCompletionStream>>) {
  const seen: string[] = [];
  model.mockImplementation(async (_ref, messages, config) => {
    if (config?.purpose?.startsWith("react_loop")) {
      const prompt = messages.map(({ content }) => content).join("\n");
      const taskId = /^ID: (task_\d+)$/m.exec(prompt)?.[1] ?? "missing";
      seen.push(taskId);
      return replies(taskId, prompt);
    }
    return response("无额外发现。");
  });
  return seen;
}

/**
 * 历史活动快照：新方案不再拆成 task_N，但磁盘上已有的多任务执行快照仍按
 * 原样逐条续跑（turn-execution.ts 只重建“全 pending 且无结果”的旧清单）。
 * 这里显式注入带进度的快照，用于覆盖调度、依赖阻断与续跑机制。
 */
async function seedSnapshot(path: string, createdAt: string, tasks: Record<string, unknown>[], currentTaskId: string | null) {
  const seeded = tasks.map((task, i) => ({
    id: `task_${i + 1}`, executionGuidance: `历史任务 ${i + 1}`, status: "pending",
    dependsOn: [], retryCount: 0, maxRetries: 2, planChangedPaths: [], ...task,
  }));
  await writeActiveMeta(root, { path, sessionId, status: "executing", approvedAt: createdAt,
    tasks: seeded as never, currentTaskId }, sessionId);
  return seeded;
}

function taskTransitions(events: ReturnType<typeof vi.fn<NonNullable<AgentTurnContext["onEvent"]>>>) {
  return events.mock.calls.flatMap(([event]) => event.type === "task_update"
    ? [[event.currentTaskId, event.tasks.map((task) => task.status)]] : []);
}

describe("获批计划连续执行", () => {
  it("文字批准后方案全文经任务分解拆成多个任务，按顺序执行并在末项后结束", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    const runtime = createSessionRuntime(sessionId, "agent");
    runtime.history.push({ role: "assistant", content: `${saved.planId} v${saved.version} ${saved.digest}\n<!--plan_saved:${saved.path}-->` });
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    const seen: string[] = [];
    model.mockImplementation(async (_ref, messages, config) => {
      if (config?.purpose === "task_decompose") return splitDecompose([{ id: "task_1" }, { id: "task_2", dependsOn: ["task_1"] }]);
      if (!config?.purpose?.startsWith("react_loop")) return response("无额外发现。");
      const prompt = messages.map(({ content }) => content).join("\n");
      const id = /^ID: (task_\d+)$/m.exec(prompt)?.[1] ?? "missing";
      seen.push(id);
      expect(events.mock.calls.some(([event]) => event.type === "turn_complete")).toBe(false);
      // 方案全文作为用户输入进入分解；执行提示包含方案正文。
      expect(prompt).toContain("3. 检查导出结果");
      return outcome(id, reports[Number(id.slice(5)) - 1] ?? `${id} 已完成`);
    });
    const result = await runTurn(runtime, "success", "批准执行", events);
    expect(seen).toEqual(["task_1", "task_2"]);
    expect(taskTransitions(events)).toEqual([
      ["task_1", ["in_progress", "pending"]],
      ["task_2", ["completed", "in_progress"]],
      [null, ["completed", "completed"]],
    ]);
    expect(result.assistantText).toContain(reports[0]);
    expect(result.assistantText).not.toContain("计划未完成");
    expect(result.completedPlanPath).toBe(saved.path);
    const finalEvents = events.mock.calls.flatMap(([event]) => event.type === "turn_complete" ? [event] : []);
    expect(finalEvents).toHaveLength(1);
    expect(finalEvents[0]?.parts).toContainEqual({ type: "text", text: result.assistantText });
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "completed", currentTaskId: null, tasks: [
      { id: "task_1", status: "completed", dependsOn: [] }, { id: "task_2", status: "completed", dependsOn: ["task_1"] },
    ] });
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "completed" });
  });

  it("历史多任务快照仍按原顺序逐条执行，仅在末项后结束", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    await approvePlannerPlan(root, sessionId, saved);
    await seedSnapshot(saved.path, saved.createdAt, [{ status: "in_progress" }, {}, {}], "task_1");
    const runtime = createSessionRuntime(sessionId, "agent");
    let cursor = 0;
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    const seen = mockExecutor((id) => {
      expect(events.mock.calls.some(([event]) => event.type === "turn_complete")).toBe(false);
      return outcome(id, reports[cursor++]!);
    });
    const result = await runTurn(runtime, "legacy-sequence", "开始执行", events);
    expect(seen).toEqual(["task_1", "task_2", "task_3"]);
    expect(taskTransitions(events)).toEqual([
      ["task_1", ["in_progress", "pending", "pending"]],
      ["task_2", ["completed", "in_progress", "pending"]],
      ["task_3", ["completed", "completed", "in_progress"]],
      [null, ["completed", "completed", "completed"]],
    ]);
    for (const report of reports) expect(result.assistantText).toContain(report);
    expect(result.assistantText).not.toContain("计划未完成");
    expect(result.completedPlanPath).toBe(saved.path);
    const finalEvents = events.mock.calls.flatMap(([event]) => event.type === "turn_complete" ? [event] : []);
    expect(finalEvents).toHaveLength(1);
    expect(finalEvents[0]?.parts).toContainEqual({ type: "text", text: result.assistantText });
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "completed", currentTaskId: null });
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "completed" });
  });

  it("桌面批准自由格式方案只生成单个条目；历史快照仍只阻断失败任务的依赖者", async () => {
    const withDependency = plan.replace("3. 检查导出结果", "3. 检查导出结果\n   - 依赖: task_2\n4. 核对独立文档");
    const saved = await savePlannerPlan(root, sessionId, "agent", withDependency);
    const runtime = createSessionRuntime(sessionId, "agent");
    const host = {
      rt: () => runtime, sessionWorkspaceRoot: () => root, focusSessionId: () => null,
      persist: vi.fn(), getState: vi.fn(),
    } as unknown as PlansHost;
    await approvePlan(host, { path: saved.path }, sessionId);
    // 批准不再拆解方案：活动清单只有承载整份方案的一个条目。
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ tasks: [
      { id: "task_1", status: "pending", dependsOn: [] },
    ] });
    await seedSnapshot(saved.path, saved.createdAt, [
      { status: "in_progress" }, {}, { dependsOn: ["task_2"] }, {},
    ], "task_1");
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    const seen = mockExecutor((id) => id === "task_2" ? outcome(id, "验证失败：字段缺失。", "failed") : outcome(id, `已完成 ${id}`));
    const result = await runTurn(runtime, "failure", "开始执行", events);
    expect(seen).toEqual(["task_1", "task_2", "task_4"]);
    expect(taskTransitions(events).at(-1)).toEqual([null, ["completed", "failed", "pending", "completed"]]);
    expect(result).toMatchObject({ blocked: true, taskRunState: { phase: "failed" } });
    expect(result.assistantText).toContain("计划未完成（2/4）");
    expect(result.assistantText).toContain("未满足的依赖：task_3 ← task_2");
    expect(result.assistantText).toContain("验证失败：字段缺失。");
    expect(result.completedPlanPath).toBeUndefined();
    expect(await loadTurn(root, sessionId, "failure")).toMatchObject({ status: "failed" });
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "approved" });
  });

  it("尚未运行的旧多任务快照从获批方案重建为单个条目，不保留隐式依赖链", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    await approvePlannerPlan(root, sessionId, saved);
    const legacyTasks = parseTasksFromMarkdown(plan);
    expect(legacyTasks[1]?.dependsOn).toEqual(["task_1"]);
    await writeActiveMeta(root, { path: saved.path, sessionId, status: "approved", approvedAt: saved.createdAt,
      tasks: legacyTasks, currentTaskId: "task_1" }, sessionId);
    const runtime = createSessionRuntime(sessionId, "agent");
    runtime.activePlanPath = saved.path;
    const seen = mockExecutor((id) => outcome(id, `${id} 已完成`));
    await runTurn(runtime, "rebuild-old-tasks", "开始执行", vi.fn());
    expect(seen).toEqual(["task_1"]);
    const meta = await readActiveMeta(root, sessionId);
    expect(meta?.tasks.map((task) => task.dependsOn)).toEqual([[]]);
    expect(meta?.tasks[0]?.executionGuidance).toBe(plan);
  });

  it("历史快照第二项取消后不执行第三项，恢复时从磁盘继续而不重跑成功项", async () => {
    const withDependency = plan.replace("（2）核对导出字段", "（2）核对导出字段\n   - 依赖: task_1");
    const saved = await savePlannerPlan(root, sessionId, "agent", withDependency);
    await approvePlannerPlan(root, sessionId, saved);
    await seedSnapshot(saved.path, saved.createdAt, [
      { status: "in_progress" }, { dependsOn: ["task_1"] }, {},
    ], "task_1");
    const abort = new AbortController();
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    let firstCursor = 0;
    const firstSeen = mockExecutor((id) => {
      if (firstCursor === 1) abort.abort();
      return outcome(id, reports[firstCursor++]!);
    });
    const runtime = createSessionRuntime(sessionId, "agent");
    await expect(runTurn(runtime, "cancel", "开始执行", events, abort)).rejects.toMatchObject({ name: "AbortError" });
    expect(firstSeen).toEqual(["task_1", "task_2"]);
    expect(await loadTurn(root, sessionId, "cancel")).toMatchObject({ status: "cancelled" });
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ currentTaskId: "task_2", tasks: [
      { status: "completed" }, { status: "in_progress" }, { status: "pending" },
    ] });
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "approved" });

    let cursor = 1;
    events.mockClear();
    const resumed = mockExecutor((id, prompt) => {
      if (id === "task_2") {
        expect(prompt).toContain("### Upstream results (verified; do not re-verify)");
        expect(prompt).toContain(reports[0]);
      }
      return outcome(id, reports[cursor++]!);
    });
    const result = await runTurn(runtime, "resume", "把没完成的部分完成掉", events);
    expect(result.blockedReason).toBeUndefined();
    expect(resumed).toEqual(["task_2", "task_3"]);
    for (const report of reports) expect(result.assistantText).toContain(report);
    expect(taskTransitions(events).at(-1)).toEqual([null, ["completed", "completed", "completed"]]);
    expect(result.completedPlanPath).toBe(saved.path);
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "completed", currentTaskId: null });
  });
});

const acceptanceCommand = `node -e "require('node:assert/strict').equal(require('node:fs').readFileSync('acceptance.txt','utf8'),'ready')"`;
const extraCommand = `node -e "process.exit(1)"`;
const structuredStep = (n: number, result: string, files: string, depends = "无", command?: string) => [
  `${n}. ${result}`, `   - 成果: ${result}`, `   - 写入文件: ${files}`, `   - 依赖: ${depends}`,
  `   - 实现: ${files === "无" ? "只读核对结果" : `写入 ${files} 后核对`}`, `   - 验收: ${result}必须可核对，否则失败`,
  ...(command ? [`   - 验证命令: ${command}`] : []),
].join("\n");
const structuredPlan = ["# 目标", "修复导出兼容性。", "## 编号步骤",
  structuredStep(1, "验收标记落盘", "acceptance.txt", "无", acceptanceCommand),
  structuredStep(5, "文档与原约定一致", "无"),
  structuredStep(7, "验收标记可用于交付", "无", "task_1 => 验收标记落盘"),
  "## 相关文件", "acceptance.txt 是本轮产物。", "## 风险与不确定性", "不覆盖已有导出约定。",
  "## 验证方式", `首项按原样执行：${acceptanceCommand}。`,
].join("\n");
/** 历史三任务快照（带进度），用于覆盖门禁、后验与结果协议机制。 */
const seedStructured = (saved: { path: string; createdAt: string }) => seedSnapshot(saved.path, saved.createdAt, [
  { status: "in_progress", planDeliverable: "验收标记落盘", planWriteFiles: ["acceptance.txt"], verificationCommands: [acceptanceCommand] },
  { planDeliverable: "文档与原约定一致" },
  { planDeliverable: "验收标记可用于交付", dependsOn: ["task_1"] },
], "task_1");

async function generate(runtime: AgentTurnContext["runtime"]) {
  const context = {
    opts: { workspaceRoot: root, sessionId, mode: "agent", userMessage: "先生成计划", activePlan: null },
    state: { planRequested: true }, history: runtime.history,
    toolCtx: { workspaceRoot: root, workflow: BUILTIN_WORKFLOW, availableTools: new Set(["dispatch_agent"]),
      dispatchSubagent: async () => structuredPlan },
  } as unknown as StageHandlerContext;
  await runAgentPlanner(context, { id: "generate", type: "function", function: { name: "dispatch_agent",
    arguments: JSON.stringify({ agent_type: "Planner", task: "输出按成果拆分的验证计划" }) } });
  expect(context.state.planApproval).toBe("pending_approval");
  return context.state.plannerPlan!;
}

function mockGate(passed: boolean) {
  return vi.spyOn(VerificationEngine.prototype, "verify").mockResolvedValue({
    passed, status: passed ? "passed" : "failed", checks: [{ name: "自动类型检查", type: "typecheck",
      status: passed ? "passed" : "failed", passed, output: passed ? "ok" : "本任务的类型错误", duration: 0,
      errors: passed ? [] : [{ message: "类型不兼容", severity: "error", file: "acceptance.txt" }],
    }], summary: passed ? "自动门禁通过" : "自动门禁失败", suggestions: [],
  });
}

describe("成果生成 → 批准 → 写入、验收与终态", () => {
  it("首项落盘和规定验证通过，额外既有失败不覆盖成功，后续产物正常执行", async () => {
    const runtime = createSessionRuntime(sessionId, "agent");
    const generated = await generate(runtime);
    await seedStructured(generated);
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    let stage = 0;
    const prose = "已写入并通过规定验证，额外检查仍有既有失败。";
    expect(isFailureReport(prose)).toBe(true);
    mockGate(true);
    const seen = mockExecutor((id, prompt) => {
      if (id === "task_1") {
        expect(prompt).toContain(acceptanceCommand);
        expect(prompt).toContain("声明的写入文件：acceptance.txt");
        if (++stage === 1) return toolResponse("bash", { command: extraCommand });
        if (stage === 2) return toolResponse("write_file", { file_path: "acceptance.txt", content: "ready" });
        if (stage === 3) return toolResponse("bash", { command: acceptanceCommand });
        if (stage === 4) return toolResponse("bash", { command: extraCommand });
        if (stage === 5) return response(prose);
        expect(prompt).toContain("请补交当前任务的结构化结果，不要重做已验证工作");
        return outcome(id, "首项已落盘并通过定向验收。", "completed", {
          verification: `${acceptanceCommand}：退出码 0`, existingFailures: "额外检查失败，修改前后均为退出码 1，不属于批准验收范围。",
        });
      }
      return outcome(id, `${id} 已核对。`);
    });
    const result = await runTurn(runtime, "acceptance", "批准执行", events);
    expect(await readFile(join(root, "acceptance.txt"), "utf8")).toBe("ready");
    const exits = events.mock.calls.flatMap(([event]) => event.type === "terminal" && event.entry.exitCode !== undefined
      ? [[event.entry.command, event.entry.exitCode]] : []);
    expect(exits).toEqual([[extraCommand, 1], [acceptanceCommand, 0], [extraCommand, 1]]);
    expect(seen).toEqual([...Array(6).fill("task_1"), "task_2", "task_3"]);
    expect(taskTransitions(events)).toContainEqual(["task_2", ["completed", "in_progress", "pending"]]);
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "completed", tasks: [
      { status: "completed", dependsOn: [], planDeliverable: "验收标记落盘", planWriteFiles: ["acceptance.txt"], verificationCommands: [acceptanceCommand],
        planTaskOutcome: { submittedStatus: "completed", result: "首项已落盘并通过定向验收。",
          verification: `${acceptanceCommand}：退出码 0`, existingFailures: expect.stringContaining("修改前后均为退出码 1") } },
      { status: "completed", dependsOn: [] }, { status: "completed", dependsOn: ["task_1"] },
    ] });
    expect(result.assistantText).toContain("非门禁的既有失败");
    expect(result.assistantText).toContain("计划任务进度：3/3");
    expect(result.assistantText).not.toContain("计划未完成");
    expect(result.completedPlanPath).toBe(generated.path);
  });

  it.each(["漏跑规定检查", "命令非零退出", "检查后再次写入", "自动门禁失败"])("%s 时不写成成功，只挡真实依赖", async (scenario) => {
    const runtime = createSessionRuntime(sessionId, "agent");
    await seedStructured(await generate(runtime));
    mockGate(scenario !== "自动门禁失败");
    let stage = 0;
    const seen = mockExecutor((id) => {
      if (id !== "task_1") return outcome(id, "独立验收已完成");
      if (++stage === 1) return toolResponse("write_file", { file_path: "acceptance.txt", content: scenario === "命令非零退出" ? "invalid" : "ready" });
      if (stage === 2 && scenario !== "漏跑规定检查") return toolResponse("bash", { command: acceptanceCommand });
      if (stage === 3 && scenario === "检查后再次写入") return toolResponse("write_file", { file_path: "acceptance.txt", content: "invalid" });
      return outcome(id, "已提交完成但需要执行器复核");
    });
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    const result = await runTurn(runtime, "gate-failed", "批准执行", events);
    expect(seen).not.toContain("task_7");
    expect(taskTransitions(events).at(-1)).toEqual([null, ["failed", "completed", "pending"]]);
    expect(result.assistantText).toContain("计划未完成（1/3）");
    expect(result.assistantText).toContain(scenario === "自动门禁失败" ? "相关自动验证门禁未通过"
      : scenario === "命令非零退出" ? "退出码 1" : "未取得当前任务的前台执行证据");
    expect(result.completedPlanPath).toBeUndefined();
    const meta = await readActiveMeta(root, sessionId);
    expect(meta?.tasks[0]?.planTaskOutcome).toMatchObject({ submittedStatus: "completed", gateFailure: expect.any(String) });
  });

  it("后验失败后续跑重验原变更，不复做已落盘成果", async () => {
    const runtime = createSessionRuntime(sessionId, "agent");
    const generated = await generate(runtime);
    await seedStructured(generated);
    const gate = mockGate(true);
    const passed = await gate([]);
    const failed = { ...passed, passed: false, status: "failed" as const,
      checks: [{ ...passed.checks[0]!, passed: false, status: "failed" as const }], summary: "后验失败" };
    gate.mockClear();
    gate.mockResolvedValueOnce(passed).mockResolvedValueOnce(failed);
    let stage = 0;
    mockExecutor((id) => {
      if (id === "task_1" && ++stage === 1) return toolResponse("write_file", { file_path: "acceptance.txt", content: "ready" });
      if (id === "task_1" && stage === 2) return toolResponse("bash", { command: acceptanceCommand });
      return outcome(id, `${id} 验收记录。`);
    });
    const firstResult = await runTurn(runtime, "post-verify-fail", "批准执行", vi.fn());
    expect(firstResult).toMatchObject({ blocked: true });
    expect(firstResult.assistantText).toContain("计划未归档：后验验证未通过");
    expect(runtime.history.at(-1)?.content).toBe(firstResult.assistantText);
    expect(firstResult.completedPlanPath).toBeUndefined();
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "executing", tasks: [
      { status: "completed", planChangedPaths: ["acceptance.txt"] }, { status: "completed" }, { status: "completed" },
    ] });
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "approved" });

    gate.mockClear();
    const seen = mockExecutor(() => response("不应重跑已完成的步骤。"));
    const resumed = await runTurn(runtime, "post-verify-resume", "继续处理下一步", vi.fn());
    expect(seen).toEqual([]);
    expect(gate).toHaveBeenCalledTimes(1);
    expect(gate).toHaveBeenCalledWith(["acceptance.txt"]);
    expect(resumed.completedPlanPath).toBe(generated.path);
    expect(resumed.assistantText).toContain("计划任务进度：3/3");
    expect(resumed.assistantText).toContain("task_1 验收记录。");
    const active = await readActiveMeta(root, sessionId);
    const archived = await readPlannerPlan(root, sessionId);
    expect(active?.status).toBe("completed");
    expect(archived?.status).toBe("completed");
    for (const task of [...active!.tasks, ...archived!.completedTasks!]) {
      expect(task).not.toHaveProperty("planChangedPaths");
      expect(task).not.toHaveProperty("planChangeBaselines");
    }
  });

  it("后验执行中取消不归档，恢复后不复做已完成任务", async () => {
    const runtime = createSessionRuntime(sessionId, "agent");
    const saved = await generate(runtime);
    await seedStructured(saved);
    const abort = new AbortController();
    const gate = mockGate(true);
    const passed = await gate([]);
    gate.mockClear();
    gate.mockResolvedValueOnce(passed).mockImplementationOnce(async () => {
      abort.abort();
      return passed;
    });
    let stage = 0;
    mockExecutor((id) => {
      if (id === "task_1" && ++stage === 1) return toolResponse("write_file", { file_path: "acceptance.txt", content: "ready" });
      if (id === "task_1" && stage === 2) return toolResponse("bash", { command: acceptanceCommand });
      return outcome(id, `${id} 已验收`);
    });
    await expect(runTurn(runtime, "abort-post-verify", "批准执行", vi.fn(), abort)).rejects.toMatchObject({ name: "AbortError" });
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "approved" });
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "executing", tasks: [
      { status: "completed", planChangedPaths: ["acceptance.txt"] }, { status: "completed" }, { status: "completed" },
    ] });
    gate.mockClear();
    const seen = mockExecutor(() => response("不应重做"));
    const actual = await runTurn(runtime, "after-abort-post-verify", "把没完成的部分完成掉", vi.fn());
    expect(seen).toEqual([]);
    expect(gate.mock.calls.map(([paths]) => paths)).toEqual([["acceptance.txt"]]);
    expect(actual.completedPlanPath).toBe(saved.path);
  });

  it("归档提交后即使活动快照仍执行中，回读以同版本归档为准", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    await approvePlannerPlan(root, sessionId, saved);
    await seedSnapshot(saved.path, saved.createdAt, [{ status: "in_progress" }, {}, {}], "task_1");
    mockExecutor((id) => outcome(id, `${id} 已核对`));
    const runtime = createSessionRuntime(sessionId, "agent");
    expect((await runTurn(runtime, "archive-first", "开始执行", vi.fn())).completedPlanPath).toBe(saved.path);
    const archived = (await readPlannerPlan(root, sessionId))!;
    await writeActiveMeta(root, { path: saved.path, sessionId, status: "executing", approvedAt: saved.createdAt,
      tasks: archived.completedTasks!.map((task) => ({ ...task, planChangedPaths: ["stale.txt"] })), currentTaskId: null }, sessionId);
    const file = activeMetaPath(root, sessionId);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ status: "executing" });
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "completed", tasks: archived.completedTasks });
    const seen = mockExecutor(() => response("不应重做"));
    const result = await runTurn(runtime, "archive-resume", "把没完成的部分完成掉", vi.fn());
    expect(seen).toEqual([]);
    expect(result.blocked).toBe(false);
  });

  it("缺少后验阶段时保留本版本路径，补回阶段后只重验并归档", async () => {
    const runtime = createSessionRuntime(sessionId, "agent");
    const saved = await generate(runtime);
    await seedStructured(saved);
    const workflow = structuredClone(BUILTIN_WORKFLOW);
    workflow.modes.agent.pipeline = removePipelineNode(workflow.modes.agent.pipeline, "postverify");
    const gate = mockGate(true);
    let stage = 0;
    mockExecutor((id) => {
      if (id === "task_1" && ++stage === 1) return toolResponse("write_file", { file_path: "acceptance.txt", content: "ready" });
      if (id === "task_1" && stage === 2) return toolResponse("bash", { command: acceptanceCommand });
      return outcome(id, `${id} 已验收`);
    });
    const pending = await runTurn(runtime, "no-post-verify", "批准执行", vi.fn(), undefined, { workflow });
    expect(pending).toMatchObject({ blocked: true, successRejected: true, blockedReason: expect.stringContaining("后验阶段尚未通过") });
    expect(pending.completedPlanPath).toBeUndefined();
    expect(gate).toHaveBeenCalledTimes(1);
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "executing", tasks: [
      { planChangedPaths: ["acceptance.txt"] }, { planChangedPaths: [] }, { planChangedPaths: [] },
    ] });
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "approved" });

    gate.mockClear();
    const seen = mockExecutor(() => response("不应调用模型"));
    const resumed = await runTurn(createSessionRuntime(sessionId, "agent"), "restore-post-verify", "继续处理下一步", vi.fn());
    expect(seen).toEqual([]);
    expect(gate.mock.calls.map(([paths]) => paths)).toEqual([["acceptance.txt"]]);
    expect(resumed).toMatchObject({ completedPlanPath: saved.path, taskRunState: { phase: "completed" } });
    expect(resumed.assistantText).toContain("task_1 已验收");
  });

  it.each(["已知无改动", "缺失旧路径", "只有旧自由文本"])("全终态续跑：%s", async (scenario) => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    await approvePlannerPlan(root, sessionId, saved);
    const tasks = parseTasksFromMarkdown(plan).map((task, i) => ({ ...task, status: "completed" as const, result: reports[i]!,
      ...(i || scenario !== "缺失旧路径" ? { planChangedPaths: [] } : {}),
      ...(i || scenario !== "只有旧自由文本" ? { planTaskOutcome: {
        submittedStatus: "completed" as const, result: reports[i]!, verification: "已核对",
      } } : {}),
    }));
    await writeActiveMeta(root, { path: saved.path, sessionId, status: "executing", approvedAt: saved.createdAt, tasks, currentTaskId: null }, sessionId);
    const seen = mockExecutor(() => response("不应重跑任务"));
    const gate = mockGate(true);
    const result = await runTurn(createSessionRuntime(sessionId, "agent"), "terminal-snapshot", "继续处理下一步", vi.fn());
    expect(seen).toEqual([]);
    expect(gate).not.toHaveBeenCalled();
    for (const report of reports) expect(result.assistantText).toContain(report);
    if (scenario === "已知无改动") {
      expect(result.completedPlanPath).toBe(saved.path);
      expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "completed" });
    } else {
      expect(result.blockedReason).toContain(scenario === "缺失旧路径" ? "缺少后验路径记录" : "缺少可核对的结构化成功结果");
      expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "approved" });
    }
  });

  it("脚本内写入在交还时持久化，即使脚本结果没有文件 metadata", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    await approvePlannerPlan(root, sessionId, saved);
    await seedSnapshot(saved.path, saved.createdAt, [{ status: "in_progress" }], "task_1");
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    let step = 0;
    mockExecutor(() => ++step === 1 ? toolResponse("run_script", {
      code: `tools.call("write_file", {file_path:"nested.txt",content:"nested"}); console.log("已发出写入");`,
    }) : toolResponse("report_blocker", {
      reason: "needs_user_decision", summary: "已写入脚本产物", userAction: "检查脚本产物后继续。",
    }));
    mockGate(true);
    await runTurn(createSessionRuntime(sessionId, "agent"), "script-write", "开始执行", events);
    expect(await readFile(join(root, "nested.txt"), "utf8")).toBe("nested");
    const script = events.mock.calls.map(([event]) => event).find((event) => event.type === "tool_end" && event.name === "run_script");
    expect(script).toMatchObject({ ok: true });
    expect(script).not.toHaveProperty("metadata.kind");
    expect((await readActiveMeta(root, sessionId))?.tasks[0]).toMatchObject({ status: "in_progress", planChangedPaths: ["nested.txt"],
      planChangeBaselines: { "nested.txt": null } });
  });

  it("工作区外绝对与相对写入均不进入后验路径", async () => {
    const outside = await mkdtemp(join(tmpdir(), "owncoder-planner-external-"));
    try {
      const saved = await savePlannerPlan(root, sessionId, "agent", plan);
      await approvePlannerPlan(root, sessionId, saved);
      await seedSnapshot(saved.path, saved.createdAt, [{ status: "in_progress" }], "task_1");
      let step = 0;
      const absolute = join(outside, "abs.txt");
      const relativePath = `../${outside.split(/[/\\]/).at(-1)}/rel.txt`;
      const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
      const gate = mockGate(true);
      mockExecutor((id) => {
        if (id === "task_1" && ++step <= 2) return toolResponse("write_file", { file_path: step === 1 ? absolute : relativePath, content: "external" });
        return outcome(id, `${id} 已核对`);
      });
      const result = await runTurn(createSessionRuntime(sessionId, "agent"), "external-write", "开始执行", events);
      expect(await readFile(absolute, "utf8")).toBe("external");
      expect(await readFile(join(outside, "rel.txt"), "utf8")).toBe("external");
      expect(events.mock.calls.filter(([event]) => event.type === "tool_end" && event.metadata?.kind === "file_mutation")).toHaveLength(2);
      expect(gate).not.toHaveBeenCalled();
      expect(result.completedPlanPath).toBe(saved.path);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it.each(["原始基线", "上轮中间态"])("脚本内撤销恢复到%s后，按指纹保留正确的后验路径", async (restoreTo) => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    await approvePlannerPlan(root, sessionId, saved);
    await seedSnapshot(saved.path, saved.createdAt, [{ status: "in_progress" }], "task_1");
    const target = join(root, "undo.txt");
    await writeFile(target, "original");
    const runtime = createSessionRuntime(sessionId, "agent");
    const gate = mockGate(true);
    let step = 0;
    const blocker = () => toolResponse("report_blocker", { reason: "needs_user_decision", summary: "准备核对", userAction: "请确认后继续。" });
    mockExecutor(() => ++step === 1 ? toolResponse("write_file", { file_path: "undo.txt", content: "first" }) : blocker());
    await runTurn(runtime, "undo-write-first", "开始执行", vi.fn());
    if (restoreTo === "上轮中间态") {
      step = 0;
      mockExecutor(() => ++step === 1 ? toolResponse("write_file", { file_path: "undo.txt", content: "second" }) : blocker());
      await runTurn(runtime, "undo-write-second", "继续处理下一步", vi.fn());
    }
    let undone = false;
    const baseline = restoreTo === "原始基线" ? "original" : "first";
    const sessionChanges: NonNullable<AgentTurnContext["sessionChanges"]> = {
      getPendingChanges: async () => ({ checkpointId: "undo-checkpoint", files: undone ? [] : [
        { path: "undo.txt", kind: "modified", before: baseline, after: await readFile(target, "utf8"), preview: "" },
      ] }),
      undoChange: async (path) => {
        expect(path).toBe("undo.txt");
        await writeFile(target, baseline);
        undone = true;
      },
    };
    step = 0;
    mockExecutor((id) => ++step === 1 ? toolResponse("run_script", {
      code: `const r = await tools.call("undo_session_change", {file_path:"undo.txt"}); console.log(r.ok);`,
    }) : outcome(id, `${id} 已核对`));
    gate.mockClear();
    const result = await runTurn(runtime, "undo-resume", "继续处理下一步", vi.fn(), undefined, { sessionChanges });
    expect(undone).toBe(true);
    expect(await readFile(target, "utf8")).toBe(baseline);
    expect(gate.mock.calls.map(([paths]) => paths)).toEqual(restoreTo === "原始基线" ? [] : [["undo.txt"], ["undo.txt"]]);
    expect(result.completedPlanPath).toBe(saved.path);
  });

  it("不能夹带其他工具提交结果，也不能重复提交已完成步骤", async () => {
    const runtime = createSessionRuntime(sessionId, "agent");
    await seedStructured(await generate(runtime));
    let attempts = 0;
    const seen = mockExecutor((id) => {
      if (++attempts === 1) {
        const batched = outcome(id, "不应提交");
        batched.choices[0]!.message.tool_calls!.push(...toolResponse("write_file", {
          file_path: "acceptance.txt", content: "不应写入",
        }).choices[0]!.message.tool_calls!);
        return batched;
      }
      if (attempts === 2) return outcome(id, "首项未达成。", "failed");
      if (attempts === 3) return outcome("task_1", "不能覆盖首项结果");
      return response("没有当前任务的验收结果。");
    });
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    const result = await runTurn(runtime, "mixed", "批准执行", events);
    expect(seen).toEqual(["task_1", "task_1", "task_2", "task_2"]);
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ currentTaskId: "task_2", tasks: [
      { status: "failed", result: "首项未达成。" }, { status: "in_progress" }, { status: "pending" },
    ] });
    expect(events.mock.calls.some(([event]) => event.type === "tool_start" && event.name === "write_file")).toBe(false);
    await expect(readFile(join(root, "acceptance.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.blockedReason).toContain("任务结果协议错误（task_2）");
  });

  it("跳过不在提交协议内；需要用户接手时保持任务可续跑", async () => {
    const runtime = createSessionRuntime(sessionId, "agent");
    await seedStructured(await generate(runtime));
    let attempts = 0;
    const seen = mockExecutor((id) => ++attempts === 1 ? outcome(id, "不应跳过", "skipped") : toolResponse("report_blocker", {
      reason: "needs_user_decision", summary: "验收前需要用户确认输入文件。", userAction: "确认现有文件后继续执行。",
    }));
    const result = await runTurn(runtime, "handoff", "批准执行", vi.fn());
    expect(seen).toEqual(["task_1", "task_1"]);
    expect(result.assistantText).toContain("验收前需要用户确认输入文件");
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ currentTaskId: "task_1", tasks: [
      { status: "in_progress" }, { status: "pending" }, { status: "pending" },
    ] });
  });

  it.each(["纯文本", "错误任务 ID", "截断的工具结果"])("%s 未提供合法终态时暂停，不伪装成代码失败", async (invalid) => {
    const runtime = createSessionRuntime(sessionId, "agent");
    await seedStructured(await generate(runtime));
    let calls = 0;
    const seen = mockExecutor(() => {
      if (++calls === 1 && invalid === "错误任务 ID") return outcome("task_99", "任务 ID 错误");
      if (calls === 1 && invalid === "截断的工具结果") {
        const truncated = outcome("task_1", "不应接受这个结果");
        truncated.choices[0]!.finish_reason = "length";
        return truncated;
      }
      return response("规定检查通过，已完成。");
    });
    const result = await runTurn(runtime, "protocol", "批准执行", vi.fn());
    expect(seen).toEqual(Array(invalid === "截断的工具结果" ? 3 : 2).fill("task_1"));
    expect(result.blockedReason).toContain("任务结果协议错误（task_1）");
    expect(result.assistantText).not.toContain("失败步骤");
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ currentTaskId: "task_1", tasks: [
      { status: "in_progress" }, { status: "pending" }, { status: "pending" },
    ] });
  });
});
