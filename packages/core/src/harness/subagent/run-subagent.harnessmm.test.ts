/**
 * HarnessMM 全 agent 默认接入的结构性测试。
 *
 * 锁住的语义：
 * - 子代理派发对任何 agentType（含未来新增的伪造类型）传给 runAgentLoop
 *   的 opts 完全一致，不含任何关闭 guarded replay / CHISEL_PLAN 的字段——
 *   HarnessMM 由 loop.ts 公共兜底默认注入（guardedReplay ?? []、
 *   guardedReplayPlan 默认 true），禁止按 agent 类型加排除分支。
 * - 子循环的 guarded_replay 决策事件原样透传给父回合（无 id 需改写），
 *   进入主会话事件流 / conversation-stats。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IndexClient } from "@owncoder/index";
import { runExploreSubagent } from "./run-subagent.ts";
import type { AgentLoopOpts, AgentLoopResult, TurnEventInput } from "../loop/types.ts";

vi.mock("../loop.ts", () => ({
  runAgentLoop: vi.fn(),
}));
vi.mock("../../git.ts", () => ({
  isGitRepo: vi.fn(async () => false),
}));

import { runAgentLoop } from "../loop.ts";
const mockedRunAgentLoop = vi.mocked(runAgentLoop);

function baseDeps(onEvent?: (ev: TurnEventInput) => void) {
  return {
    workspaceRoot: "/tmp/ws",
    sessionId: "sess-harnessmm",
    workflow: {} as never,
    mode: "agent" as const,
    index: {} as IndexClient,
    llmApiKey: "test-key",
    onEvent,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockedRunAgentLoop.mockResolvedValue({
    assistantText: "## Final Report\n\n结论：ok",
  } as AgentLoopResult);
});

describe("HarnessMM 默认接入 — 任何 agentType 自动继承", () => {
  it.each(["Explore", "future-agent-xxx", "AnotherNewAgent"])(
    "agentType=%s：opts 不含关闭回放/plan 的字段，走 loop.ts 公共兜底",
    async (agentType) => {
      await runExploreSubagent({ agentType, task: "调研入口" }, baseDeps());
      expect(mockedRunAgentLoop).toHaveBeenCalledTimes(1);
      const opts = mockedRunAgentLoop.mock.calls[0]![0];
      // 未显式传 guardedReplay → loop.ts 兜底为 []（回放开启）。
      expect(opts.guardedReplay).toBeUndefined();
      // 未显式关闭 plan / selector → loop.ts 默认注入 CHISEL_PLAN 与 selector。
      expect(opts.guardedReplayPlan).not.toBe(false);
      expect(opts.guardedReplaySelector).toBeUndefined();
      // 复用父 sessionId：journal/bank 与父循环共享，写入路径一致。
      expect(opts.sessionId).toBe("sess-harnessmm");
    },
  );

  it("不同 agentType 传给 runAgentLoop 的 HarnessMM 相关配置逐字段一致", async () => {
    await runExploreSubagent({ agentType: "Explore", task: "调研入口" }, baseDeps());
    await runExploreSubagent({ agentType: "future-agent-xxx", task: "调研入口" }, baseDeps());
    const [a, b] = mockedRunAgentLoop.mock.calls.map((c) => c[0]);
    const pick = (o: AgentLoopOpts) => ({
      guardedReplay: o.guardedReplay,
      guardedReplayPlan: o.guardedReplayPlan,
      guardedReplaySelector: o.guardedReplaySelector,
      sessionId: o.sessionId,
      exploreLoop: o.exploreLoop,
      leanPipeline: o.leanPipeline,
    });
    expect(pick(a!)).toEqual(pick(b!));
  });

  it("guarded_replay 决策事件原样透传给父回合（任意 agentType）", async () => {
    const received: TurnEventInput[] = [];
    type LoopEvent = Parameters<NonNullable<AgentLoopOpts["onEvent"]>>[0];
    mockedRunAgentLoop.mockImplementation(async (opts: AgentLoopOpts) => {
      opts.onEvent?.({
        type: "guarded_replay",
        iteration: 1,
        outcome: "executed",
        reason: "guard_matched",
        consecutiveSteps: 1,
        recordId: "r1",
        toolName: "read_file",
      } as LoopEvent);
      return { assistantText: "## Final Report\n\n结论：ok" } as AgentLoopResult;
    });
    await runExploreSubagent(
      { agentType: "future-agent-xxx", task: "调研入口" },
      baseDeps((ev) => received.push(ev)),
    );
    expect(received).toContainEqual(expect.objectContaining({
      type: "guarded_replay",
      outcome: "executed",
      reason: "guard_matched",
      recordId: "r1",
    }));
  });
});
