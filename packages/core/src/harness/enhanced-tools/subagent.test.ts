/**
 * dispatch_agent 工具端到端测试：relevantHistory 参数从工具参数流入子代理系统提示。
 *
 * 锁住的语义：
 * - 传入 relevantHistory → 请求携带原值 → 系统提示出现「任务分解阶段相关历史」背景块
 * - 缺失或空白 → 请求不带 relevantHistory（loop.ts 兜底路径不受影响），
 *   loop.ts 式兜底（activeTasks 首个非空）仍能注入；无兜底时不产生空占位段落
 * - schema 中 relevantHistory 为可选参数，不得进入 required
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IndexClient } from "@owncoder/index";
import { executeTool } from "../execute.ts";
import type { ToolContext } from "../tools/types.ts";
import { DISPATCH_AGENT_TOOL_DEF } from "./subagent.ts";
import { runExploreSubagent } from "../subagent/run-subagent.ts";
import type { DispatchSubagentRequest } from "../subagent/run-subagent.ts";
import type { AgentLoopResult } from "../loop/types.ts";

vi.mock("../loop.ts", () => ({
  runAgentLoop: vi.fn(),
}));
vi.mock("../../git.ts", () => ({
  isGitRepo: vi.fn(async () => false),
}));

import { runAgentLoop } from "../loop.ts";
const mockedRunAgentLoop = vi.mocked(runAgentLoop);

function call(args: Record<string, unknown>) {
  return { id: "call-1", name: "dispatch_agent", arguments: args, rawArguments: JSON.stringify(args) };
}

const emptyIndex = { ftsSearch: vi.fn(async () => []) } as unknown as IndexClient;

function deps() {
  return {
    workspaceRoot: "/tmp/ws",
    sessionId: "sess-e2e",
    workflow: {} as never,
    mode: "agent" as const,
    index: emptyIndex,
    llmApiKey: "test-key",
  };
}

/** 复刻 loop.ts L296-299 的兜底：请求未带非空历史时取 activeTasks 首个非空值。 */
function withLoopFallback(request: DispatchSubagentRequest, activeTasks?: { relevantHistory?: string }[]) {
  const relevantHistory = request.relevantHistory?.trim()
    ? request.relevantHistory
    : activeTasks?.find((task) => task.relevantHistory?.trim())?.relevantHistory;
  return runExploreSubagent({ ...request, relevantHistory }, deps());
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedRunAgentLoop.mockResolvedValue({
    assistantText: "## Final Report\n\n结论：登录失败",
  } as AgentLoopResult);
});

describe("dispatch_agent — relevantHistory 端到端", () => {
  it("任务分解相关历史随工具参数透传到子代理系统提示背景块", async () => {
    const requestSpy = vi.fn((request: DispatchSubagentRequest) => runExploreSubagent(request, deps()));
    const ctx = { dispatchSubagent: requestSpy, workflow: {} } as unknown as ToolContext;
    const result = await executeTool(ctx, call({
      agent_type: "Explore",
      task: "检查实现",
      relevantHistory: "src/auth.ts:42 已确认 validateToken 入口",
    }));
    expect(result.ok).toBe(true);
    expect(requestSpy.mock.calls[0]![0].relevantHistory).toBe("src/auth.ts:42 已确认 validateToken 入口");
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).toContain("任务分解阶段相关历史");
    expect(prompt).toContain("src/auth.ts:42 已确认 validateToken 入口");
    expect(prompt).toContain("不是当前指令");
  });

  it.each([
    { label: "参数缺失", args: {} },
    { label: "空字符串", args: { relevantHistory: "" } },
    { label: "纯空白", args: { relevantHistory: "   " } },
  ])("$label：请求不带历史，兜底注入行为不变", async ({ args }) => {
    const requestSpy = vi.fn((request: DispatchSubagentRequest) =>
      withLoopFallback(request, [{ relevantHistory: "activeTasks 兜底历史" }]));
    const ctx = { dispatchSubagent: requestSpy, workflow: {} } as unknown as ToolContext;
    const result = await executeTool(ctx, call({ agent_type: "Explore", task: "检查实现", ...args }));
    expect(result.ok).toBe(true);
    // 请求不带 relevantHistory，loop.ts 兜底仍按原逻辑生效
    expect(requestSpy.mock.calls[0]![0].relevantHistory).toBeUndefined();
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).toContain("任务分解阶段相关历史");
    expect(prompt).toContain("activeTasks 兜底历史");
  });

  it("参数缺失且无兜底历史：不产生空占位段落", async () => {
    const requestSpy = vi.fn((request: DispatchSubagentRequest) => withLoopFallback(request, undefined));
    const ctx = { dispatchSubagent: requestSpy, workflow: {} } as unknown as ToolContext;
    const result = await executeTool(ctx, call({ agent_type: "Explore", task: "检查实现" }));
    expect(result.ok).toBe(true);
    expect(requestSpy.mock.calls[0]![0].relevantHistory).toBeUndefined();
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).not.toContain("任务分解阶段相关历史");
  });

  it("schema 暴露可选 relevantHistory / continueAgentId 参数，required 不变", () => {
    const params = DISPATCH_AGENT_TOOL_DEF.function.parameters as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(params.properties.relevantHistory).toBeDefined();
    expect(params.properties.continueAgentId).toBeDefined();
    expect(params.required).toEqual(["task"]);
  });
});

describe("dispatch_agent — 派发入口收敛", () => {
  it("executeTool 层拒绝 Explore 之外的 agent_type，不触达派发回调", async () => {
    const requestSpy = vi.fn(async () => "## Final Report");
    const ctx = { dispatchSubagent: requestSpy, workflow: {} } as unknown as ToolContext;
    const result = await executeTool(ctx, call({ agent_type: "Planner", task: "生成执行计划" }));
    expect(result.ok).toBe(false);
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('agent_type="Explore" 正常派发', async () => {
    const requestSpy = vi.fn((request: DispatchSubagentRequest) => runExploreSubagent(request, deps()));
    const ctx = { dispatchSubagent: requestSpy, workflow: {} } as unknown as ToolContext;
    const result = await executeTool(ctx, call({ agent_type: "Explore", task: "检查实现" }));
    expect(result.ok).toBe(true);
    expect(requestSpy).toHaveBeenCalledTimes(1);
  });

  it("schema 的 agent_type enum 不再暴露 Planner", () => {
    const params = DISPATCH_AGENT_TOOL_DEF.function.parameters as {
      properties: { agent_type: { enum: string[] } };
    };
    expect(params.properties.agent_type.enum).toEqual(["Explore"]);
  });

  it("executeTool 把 continueAgentId 透传进派发请求", async () => {
    const requestSpy = vi.fn(async (_request: DispatchSubagentRequest) => "## Final Report");
    const ctx = { dispatchSubagent: requestSpy, workflow: {} } as unknown as ToolContext;
    const result = await executeTool(ctx, call({
      agent_type: "Explore", task: "追问", continue_agent_id: "explore-2",
    }));
    expect(result.ok).toBe(true);
    expect(requestSpy.mock.calls[0]![0].continueAgentId).toBe("explore-2");
  });

  it("空白 continueAgentId 不进入请求（走全新派发）", async () => {
    const requestSpy = vi.fn(async (_request: DispatchSubagentRequest) => "## Final Report");
    const ctx = { dispatchSubagent: requestSpy, workflow: {} } as unknown as ToolContext;
    await executeTool(ctx, call({ agent_type: "Explore", task: "新问题", continue_agent_id: "  " }));
    expect(requestSpy.mock.calls[0]![0].continueAgentId).toBeUndefined();
  });
});

describe("dispatch_agent — 探索合并引导", () => {
  it("工具描述要求单一交付的调研合并为一次综合简报，禁止为并行拆分", () => {
    const description = DISPATCH_AGENT_TOOL_DEF.function.description;
    // 一次任务一次派发：单一报告的调研/审查是同一个综合 brief。
    expect(description).toMatch(/one deliverable per dispatch/);
    expect(description).toMatch(/ONE consolidated brief/);
    expect(description).toMatch(/do not split it into parallel briefs/);
    // 并行只保留给真正独立的问题（互不相干的领域、各自独立交付）。
    expect(description).toMatch(/genuinely independent questions with disjoint areas/);
    // 旧的「每派发一个问题 + 批量并行」表述不得回潮。
    expect(description).not.toContain("one concrete question per dispatch");
  });
});

describe("dispatch_agent — 简报范围引导（对齐 Codex well-scoped delegation）", () => {
  it("工具描述要求点名锚点、声明范围、收窄产出、不重复已答问题", () => {
    const description = DISPATCH_AGENT_TOOL_DEF.function.description;
    // 范围完全由 task 措辞决定 → 委派侧必须把任务写窄。
    expect(description).toMatch(/the subagent's scope comes entirely from how you word the `task`/);
    expect(description).toMatch(/narrow the ask to the concrete output you need next/);
    // 点名锚点：子代理直奔目标而不是搜索。
    expect(description).toMatch(/name the anchors you already know/);
    // 宽泛问题必须声明 in-scope，未点名者可视为范围外。
    expect(description).toMatch(/declare the in-scope files or modules/);
    expect(description).toMatch(/may be treated as out of scope/);
    // 已有 path:line 引用的答案直接采用，不再重复派发。
    expect(description).toMatch(/Do not duplicate work/);
    expect(description).toMatch(/act on those citations instead of dispatching the same question again/);
  });

  it("task 参数描述要求宽泛问题声明范围、已知时点名锚点", () => {
    const params = DISPATCH_AGENT_TOOL_DEF.function.parameters as {
      properties: { task: { description: string } };
    };
    const desc = params.properties.task.description;
    expect(desc).toMatch(/Include exact symbols, file paths, or identifiers when known/);
    expect(desc).toMatch(/Name the in-scope files or modules when the question touches a broad area/);
    expect(desc).toMatch(/treats the rest of the repository as out of scope/);
  });

  it("task 参数描述允许单一明确问题用 3-5 行短 brief，复杂探索仍需完整 brief", () => {
    const params = DISPATCH_AGENT_TOOL_DEF.function.parameters as {
      properties: { task: { description: string } };
    };
    const desc = params.properties.task.description;
    expect(desc).toMatch(/a short 3-5 line brief is enough/);
    expect(desc).toMatch(/goal \(what to answer\) \+ known anchors \(path:line, if any\) \+ the question\/expected output/);
    expect(desc).toMatch(/multi-file, cross-module or unclear-scope explorations still need the full brief/);
  });
});
