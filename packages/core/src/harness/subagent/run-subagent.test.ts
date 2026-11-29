/**
 * runExploreSubagent 索引导航引导块（检索优先探索起点）测试。
 *
 * 锁住的语义：
 * - ftsSearch 有命中 → systemPromptOverride 拼接 "Starting points from the index" 引导块
 * - ftsSearch 空结果 / 索引无 ftsSearch（stub）→ prompt 与现状逐字一致（降级不注入）
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IndexClient, SymbolSearchResult } from "@owncoder/index";
import { extractConfirmedAnchors, runExploreSubagent } from "./run-subagent.ts";
import type { AgentLoopResult } from "../loop/types.ts";

vi.mock("../loop.ts", () => ({
  runAgentLoop: vi.fn(),
}));
vi.mock("../../git.ts", () => ({
  isGitRepo: vi.fn(async () => false),
}));

import { runAgentLoop } from "../loop.ts";
const mockedRunAgentLoop = vi.mocked(runAgentLoop);

function sym(path: string, name: string, line = 12): SymbolSearchResult {
  return { path, name, kind: "function", line, score: 0.9 };
}

function fakeIndex(results: SymbolSearchResult[] | undefined): IndexClient {
  return {
    ftsSearch: results === undefined ? undefined : vi.fn(async () => results),
  } as unknown as IndexClient;
}

function baseDeps(index: IndexClient) {
  return {
    workspaceRoot: "/tmp/ws",
    sessionId: "sess-nav",
    workflow: {} as never,
    mode: "agent" as const,
    index,
    llmApiKey: "test-key",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedRunAgentLoop.mockResolvedValue({
    assistantText: "## Final Report\n\n结论：登录失败",
  } as AgentLoopResult);
});

describe("runExploreSubagent — 分解历史注入", () => {
  it("向 Explore 提示词注入背景证据", async () => {
    await runExploreSubagent(
      { agentType: "Explore", task: "检查实现", relevantHistory: "src/auth.ts:42 已确认 validateToken 入口" },
      baseDeps(fakeIndex([])),
    );
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).toContain("任务分解阶段相关历史");
    expect(prompt).toContain("src/auth.ts:42 已确认 validateToken 入口");
    expect(prompt).toContain("不是当前指令");
  });

  it.each([undefined, "", "   "])("空历史不产生占位段落：%s", async (relevantHistory) => {
    await runExploreSubagent(
      { agentType: "Explore", task: "检查实现", relevantHistory },
      baseDeps(fakeIndex([])),
    );
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).not.toContain("任务分解阶段相关历史");
  });
});

describe("runExploreSubagent — Explore 循环配置", () => {
  it("Explore：exploreLoop 标志 + submit_report 白名单，预算固定 40", async () => {
    await runExploreSubagent({ agentType: "Explore", task: "调研入口" }, baseDeps(fakeIndex([])));
    const opts = mockedRunAgentLoop.mock.calls[0]![0];
    expect(opts.exploreLoop).toBe(true);
    expect(opts.allowedTools).toContain("submit_report");
    expect(opts.maxIterations).toBe(40);
    expect(opts.forcedFinalReportOnLimit).toBe(true);
  });
});

describe("runExploreSubagent — 假成功修复（aborted 终态）", () => {
  it("工具循环检测中止（aborted 且无 blocked）：标 partial 而非完整报告", async () => {
    // 历史 bug：detectToolLoop 终止只带 aborted 不带 blocked，过渡文本被
    // 当成完整 ## Final Report 交付且无任何未完成标注。
    mockedRunAgentLoop.mockResolvedValueOnce({
      assistantText: "现在读取下一个文件…",
      aborted: true,
    } as AgentLoopResult);
    const result = await runExploreSubagent({ agentType: "Explore", task: "调研入口" }, baseDeps(fakeIndex([])));
    expect(result.report).toMatch(/^\[Explore partial result: loop terminated early;/);
    expect(result.report).toContain("现在读取下一个文件");
  });

});

describe("runExploreSubagent — Explore 部分结果", () => {
  it.each([
    { assistantText: "", blocked: true, marker: "without producing a report" },
    { assistantText: "## Final Report\n### Findings\n未完成", blocked: true, marker: "reached the iteration limit" },
  ])("不会把未完成的报告伪装为完整报告：$marker", async ({ assistantText, blocked, marker }) => {
    mockedRunAgentLoop.mockResolvedValueOnce({ assistantText, blocked, blockedReason: assistantText ? marker : undefined } as AgentLoopResult);
    const result = await runExploreSubagent({ agentType: "Explore", task: "调研跨文件改动" }, baseDeps(fakeIndex([])));
    if (assistantText) {
      expect(result.report).toMatch(/^\[Explore partial result:/);
    }
    expect(result.report).toContain(marker);
    expect(mockedRunAgentLoop.mock.calls[0]![0].allowedTools).not.toContain("dispatch_agent");
  });
});

describe("runExploreSubagent — 索引导航引导块", () => {
  it("ftsSearch 有命中 → systemPromptOverride 含引导块与命中符号", async () => {
    const index = fakeIndex([sym("src/auth.ts", "validateToken", 42), sym("src/auth.ts", "login", 88)]);
    await runExploreSubagent(
      { agentType: "Explore", task: "为什么 UserService 的 validateToken 登录失败" },
      baseDeps(index),
    );
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).toContain("Starting points from the index");
    expect(prompt).toContain("validateToken");
    expect(prompt).toContain("src/auth.ts:42");
    // 引导块位于 Explore 纪律 prompt 之后（拼接，不替换）
    expect(prompt.indexOf("You are OwnCoder Explore")).toBeLessThan(prompt.indexOf("Starting points from the index"));
  });

  it("ftsSearch 空结果 → 不注入引导块（降级为现状）", async () => {
    const index = fakeIndex([]);
    await runExploreSubagent(
      { agentType: "Explore", task: "排查 validateToken" },
      baseDeps(index),
    );
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).not.toContain("Starting points from the index");
    // 基础 Explore prompt 不受影响
    expect(prompt).toContain("You are OwnCoder Explore");
  });

  it("索引无 ftsSearch（stub 索引）→ 同样降级", async () => {
    await runExploreSubagent(
      { agentType: "Explore", task: "排查 validateToken" },
      baseDeps({} as IndexClient),
    );
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).not.toContain("Starting points from the index");
  });

  it("brief 已点名文件锚点 → 跳过索引查询与引导块注入", async () => {
    const index = fakeIndex([sym("src/billing.ts", "charge", 5)]);
    await runExploreSubagent(
      { agentType: "Explore", task: "读取 packages/core/src/harness/loop.ts:369-371 确认派发逻辑" },
      baseDeps(index),
    );
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).not.toContain("Starting points from the index");
    expect(index.ftsSearch).not.toHaveBeenCalled();
  });

  it("无锚点且命中与 task 无词元重叠 → 不注入引导块", async () => {
    const index = fakeIndex([sym("website/cn/pricing.ts", "renderPricingTable", 8)]);
    await runExploreSubagent(
      { agentType: "Explore", task: "排查 validateToken 登录失败" },
      baseDeps(index),
    );
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).not.toContain("Starting points from the index");
  });

  it("无锚点且高相关命中 → 仍注入，且最多保留 3 个文件", async () => {
    const index = fakeIndex([
      sym("src/auth/validate-token.ts", "validateToken", 10),
      sym("src/auth/token-store.ts", "tokenStore", 20),
      sym("src/auth/token-refresh.ts", "refreshToken", 30),
      sym("src/auth/token-audit.ts", "auditToken", 40),
    ]);
    await runExploreSubagent(
      { agentType: "Explore", task: "排查 validateToken 与 tokenStore 的登录失败" },
      baseDeps(index),
    );
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).toContain("Starting points from the index");
    expect(prompt).toContain("validateToken");
    expect(prompt).not.toContain("token-audit.ts");
  });

  it("ftsSearch 抛错 → 降级不注入，子代理仍正常运行", async () => {
    const index = { ftsSearch: vi.fn(async () => { throw new Error("index corrupt"); }) } as unknown as IndexClient;
    const run = await runExploreSubagent(
      { agentType: "Explore", task: "排查 validateToken" },
      baseDeps(index),
    );
    expect(typeof run.report).toBe("string");
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).not.toContain("Starting points from the index");
  });
});

describe("extractConfirmedAnchors — 分解锚点自动提取", () => {
  it("提取 workspace 相对路径与行段后缀，并携带紧随符号名", () => {
    const text = "先 read_file `packages/core/src/harness/loop.ts:369-371` 的 dispatchSubagent；再看 packages/core/src/harness/tools/fs-shared.ts#L28-L45。";
    expect(extractConfirmedAnchors(text)).toEqual([
      "packages/core/src/harness/loop.ts:369-371 (dispatchSubagent)",
      "packages/core/src/harness/tools/fs-shared.ts#L28-L45",
    ]);
  });

  it("与 brief 已出现的锚点去重，同文件多区间只保留首个", () => {
    const text = "packages/core/src/harness/loop.ts:369 与 packages/core/src/harness/loop.ts:397 以及 apps/desktop/src/main.ts";
    expect(extractConfirmedAnchors(text, "已知 apps/desktop/src/main.ts")).toEqual([
      "packages/core/src/harness/loop.ts:369",
    ]);
  });

  it("无路径文本返回空数组，且限量 12 条", () => {
    expect(extractConfirmedAnchors("没有任何文件锚点的纯文字描述")).toEqual([]);
    const many = Array.from({ length: 20 }, (_, i) => `packages/core/src/f${i}.ts`).join(" ");
    expect(extractConfirmedAnchors(many)).toHaveLength(12);
  });
});

describe("runExploreSubagent — 已确认锚点注入", () => {
  it("confirmedAnchors 渲染进系统提示词独立小节", async () => {
    await runExploreSubagent(
      { agentType: "Explore", task: "确认派发逻辑", confirmedAnchors: ["packages/core/src/harness/loop.ts:369-371"] },
      baseDeps(fakeIndex([])),
    );
    const prompt = mockedRunAgentLoop.mock.calls[0]![0].systemPromptOverride as string;
    expect(prompt).toContain("=== 任务分解阶段已确认锚点 ===");
    expect(prompt).toContain("packages/core/src/harness/loop.ts:369-371");
  });
});
