import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { beginTurn, closeConversationStore, loadTurn } from "./conversation-store.ts";
import { approvePlannerPlan, readActiveMeta, readPlannerPlan, savePlannerPlan } from "./plans.ts";
import { PROJECT_INFORMATION_FILE } from "./project-information.ts";
import { approvePlan, type PlansHost } from "./session-plans.ts";
import { createSessionRuntime } from "./session-runtime.ts";
import { executeAgentTurn, type AgentTurnContext } from "./turn-execution.ts";

vi.mock("@owncoder/llm", async (original) => ({
  ...await original<typeof import("@owncoder/llm")>(), chatCompletionStream: vi.fn(), writeEventLog: vi.fn(),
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
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "owncoder-approved-plan-"));
  const informationFile = join(root, PROJECT_INFORMATION_FILE);
  await mkdir(dirname(informationFile), { recursive: true });
  await writeFile(informationFile, "# 项目信息 v1\n更新日期: 2024-02-29\n## 已确认决定\n- 保持现有导出约定\n");
  model.mockReset();
});
afterEach(async () => {
  closeConversationStore(root, sessionId);
  await rm(root, { recursive: true, force: true });
});

async function runTurn(runtime: AgentTurnContext["runtime"], turnId: string, content: string,
  onEvent: NonNullable<AgentTurnContext["onEvent"]>, abortController = new AbortController()) {
  const user = { role: "user" as const, content, turnId };
  await beginTurn(root, sessionId, user, turnId);
  runtime.history.push(user);
  return executeAgentTurn({
    sessionId, turnId, text: content, runtime, workspaceRoot: root, abortController, onEvent,
    workflow: BUILTIN_WORKFLOW, llmApiKey: "test-key", checkpointEnabled: false, attachments: [],
    index: { status: () => ({ kind: "disabled" }) } as unknown as AgentTurnContext["index"],
    askUser: async ({ options }: Parameters<NonNullable<AgentTurnContext["askUser"]>>[0]) => options![0]!.value,
    enqueueActivePlanUpdate: <T>(work: () => Promise<T>) => work(),
  } as unknown as AgentTurnContext);
}

function mockExecutor(replies: () => string) {
  const seen: string[] = [];
  model.mockImplementation(async (_ref, messages, config) => {
    if (config?.purpose?.startsWith("react_loop")) {
      const prompt = messages.map(({ content }) => content).join("\n");
      seen.push(/^ID: (task_\d+)$/m.exec(prompt)?.[1] ?? "missing");
      return response(replies());
    }
    return response("无额外发现。");
  });
  return seen;
}

function taskTransitions(events: ReturnType<typeof vi.fn<NonNullable<AgentTurnContext["onEvent"]>>>) {
  return events.mock.calls.flatMap(([event]) => event.type === "task_update"
    ? [[event.currentTaskId, event.tasks.map((task) => task.status)]] : []);
}

describe("获批计划连续执行", () => {
  it("文字批准后保留完整步骤，同一回合顺序执行且仅在末步后结束", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    const runtime = createSessionRuntime(sessionId, "agent");
    runtime.history.push({ role: "assistant", content: `${saved.planId} v${saved.version} ${saved.digest}\n<!--plan_saved:${saved.path}-->` });
    let cursor = 0;
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    const seen = mockExecutor(() => {
      expect(events.mock.calls.some(([event]) => event.type === "turn_complete")).toBe(false);
      return reports[cursor++]!;
    });
    const result = await runTurn(runtime, "success", "批准执行", events);
    expect(seen).toEqual(["task_1", "task_2", "task_3"]);
    expect(taskTransitions(events)).toEqual([
      ["task_1", ["in_progress", "pending", "pending"]],
      ["task_2", ["completed", "in_progress", "pending"]],
      ["task_3", ["completed", "completed", "in_progress"]],
      [null, ["completed", "completed", "completed"]],
    ]);
    expect(result.assistantText).toBe(reports.join("\n\n"));
    expect(result.completedPlanPath).toBe(saved.path);
    const finalEvents = events.mock.calls.flatMap(([event]) => event.type === "turn_complete" ? [event] : []);
    expect(finalEvents).toHaveLength(1);
    expect(finalEvents[0]?.parts).toContainEqual({ type: "text", text: result.assistantText });
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "completed", currentTaskId: null });
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "completed" });
  });

  it("桌面批准后第二步真实失败即停止，保留部分报告和剩余任务", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    const runtime = createSessionRuntime(sessionId, "agent");
    const host = {
      rt: () => runtime, sessionWorkspaceRoot: () => root, focusSessionId: () => null,
      persist: vi.fn(), getState: vi.fn(),
    } as unknown as PlansHost;
    await approvePlan(host, { path: saved.path }, sessionId);
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ tasks: [
      { id: "task_1", status: "pending" }, { id: "task_2", status: "pending" }, { id: "task_3", status: "pending" },
    ] });
    let cursor = 0;
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    const seen = mockExecutor(() => cursor++ === 0 ? reports[0]! : "验证失败：字段缺失。");
    const result = await runTurn(runtime, "failure", "开始执行", events);
    expect(seen).toEqual(["task_1", "task_2"]);
    expect(taskTransitions(events).at(-1)).toEqual([null, ["completed", "failed", "pending"]]);
    expect(result).toMatchObject({ blocked: true, taskRunState: { phase: "failed" } });
    expect(result.assistantText).toContain("计划未完成（1/3）");
    expect(result.assistantText).toContain("验证失败：字段缺失。");
    expect(result.completedPlanPath).toBeUndefined();
    expect(await loadTurn(root, sessionId, "failure")).toMatchObject({ status: "failed" });
    expect(await readPlannerPlan(root, sessionId)).toMatchObject({ status: "approved" });
  });

  it("第二步取消后不执行第三步，恢复时从磁盘继续而不重跑成功步骤", async () => {
    const saved = await savePlannerPlan(root, sessionId, "agent", plan);
    await approvePlannerPlan(root, sessionId, saved);
    const abort = new AbortController();
    const events = vi.fn<NonNullable<AgentTurnContext["onEvent"]>>();
    let firstCursor = 0;
    const firstSeen = mockExecutor(() => {
      if (firstCursor === 1) abort.abort();
      return reports[firstCursor++]!;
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
    const resumed = mockExecutor(() => reports[cursor++]!);
    const result = await runTurn(runtime, "resume", "继续处理下一步", events);
    expect(result.blockedReason).toBeUndefined();
    expect(resumed).toEqual(["task_2", "task_3"]);
    expect(taskTransitions(events).at(-1)).toEqual([null, ["completed", "completed", "completed"]]);
    expect(result.completedPlanPath).toBe(saved.path);
    expect(await readActiveMeta(root, sessionId)).toMatchObject({ status: "completed", currentTaskId: null });
  });
});
