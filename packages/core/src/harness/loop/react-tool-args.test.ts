import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultReactSteps } from "@owncoder/settings";
import { chatCompletionStream } from "@owncoder/llm";
import { executeTool } from "../execute.ts";
import { createGuardedReplayArgumentsDigest } from "../decision-replay.ts";
import { clearGuardedReplaySessions } from "../decision-replay-store.ts";
import { runReActLoop } from "./react.ts";
import * as toolExecution from "./react-tool-exec.ts";
import type { ChatTurn, ReActLoopArgs, TurnEvent } from "./types.ts";
import { MessageProjector } from "../../message-projector.ts";

vi.mock("@owncoder/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("@owncoder/llm")>(),
  chatCompletionStream: vi.fn(),
  writeEventLog: vi.fn(),
}));
vi.mock("../execute.ts", () => ({ executeTool: vi.fn() }));

type Call = { id: string; name: string; arguments: Record<string, unknown> };

async function runCalls(
  calls: Call[],
  extra: Partial<Omit<ReActLoopArgs, "opts">> & { opts?: Partial<ReActLoopArgs["opts"]> } = {},
  usage?: Awaited<ReturnType<typeof chatCompletionStream>>["usage"],
  subsequentBatches: Call[][] = [],
) {
  const history: ChatTurn[] = [{ role: "user", content: "检查工具参数" }];
  const events: TurnEvent[] = [];
  for (const batch of [calls, ...subsequentBatches]) {
    vi.mocked(chatCompletionStream).mockResolvedValueOnce({
      usage,
      choices: [{
        message: {
          role: "assistant",
          content: "",
          tool_calls: batch.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        },
        finish_reason: "tool_calls",
      }],
    } as Awaited<ReturnType<typeof chatCompletionStream>>);
  }
  const { opts, ...rest } = extra;
  const args = {
    opts: { mode: "spec", sessionId: "args-test", userMessage: "检查工具参数", onEvent: (ev: TurnEvent) => events.push(ev), ...opts },
    model: { model: "test-model" },
    messages: [{ role: "user", content: "检查工具参数" }],
    history,
    toolsFinal: calls.filter((call) => call.name !== "unknown_tool").map((call) => ({
      type: "function", function: { name: call.name, parameters: { type: "object", properties: {} } },
    })),
    toolCtx: { workspaceRoot: mkdtempSync(join(tmpdir(), "replay-args-")) },
    maxIter: 1,
    stageId: "react",
    reasoningTrace: { steps: [] },
    memory: { addToolOutput: vi.fn() },
    tracer: { startSpan: vi.fn(), endSpan: vi.fn(), recordTokenUsage: vi.fn(), addEvent: vi.fn(), recordError: vi.fn() },
    plan: null,
    correctionCount: 0,
    reactSteps: defaultReactSteps().map((step) => ({ ...step, enabled: !["git_snapshot", "auto_fix"].includes(step.id) })),
    ...rest,
  } as ReActLoopArgs;
  const result = await runReActLoop(args);
  return { history, events, result };
}

describe("ReAct 工具历史参数", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGuardedReplaySessions();
    vi.mocked(executeTool).mockResolvedValue({ ok: true, output: "完成" });
  });

  it("守卫命中时执行回放工具，但只记一次慢模型的 Token 和成本", async () => {
    const executeIterationTools = toolExecution.executeIterationTools;
    const totals: Array<{ tokens: number; cost: number; iteration: number }> = [];
    const spy = vi.spyOn(toolExecution, "executeIterationTools").mockImplementation(async (...args) => {
      const outcome = await executeIterationTools(...args);
      const { totalTokens, totalCost, iteration } = args[0].loopState;
      totals.push({ tokens: totalTokens, cost: totalCost, iteration });
      return outcome;
    });
    const firstArgs = { file_path: "src/first.ts" };
    const nextArgs = { file_path: "src/next.ts" };
    try {
      const { events } = await runCalls([{ id: "first", name: "read_file", arguments: firstArgs }], {
        maxIter: 2,
        opts: { guardedReplay: [{
          id: "next-file",
          predecessorTool: "read_file",
          predecessorArgumentsDigest: createGuardedReplayArgumentsDigest(firstArgs),
          guard: { kind: "ok" },
          nextTool: "read_file",
          nextArguments: nextArgs,
          maxConsecutiveSteps: 1,
          expectedReplayCostTokens: 0,
        }] },
      }, { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 });

      expect(chatCompletionStream).toHaveBeenCalledTimes(1);
      expect(executeTool).toHaveBeenCalledTimes(2);
      expect(events).toContainEqual(expect.objectContaining({
        type: "guarded_replay", outcome: "executed", reason: "guard_matched", recordId: "next-file",
      }));
      expect(totals).toEqual([
        { tokens: 2000, cost: 0.012, iteration: 1 },
        { tokens: 2000, cost: 0.012, iteration: 2 },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([true, false])("重复遇到前驱时仅在配置后回放已观察到的后继：启用=%s", async (enabled) => {
    const first = { id: "first", name: "read_file", arguments: { file_path: "src/first.ts" } };
    const next = { id: "next", name: "read_file", arguments: { file_path: "src/next.ts" } };
    const batches = [[next], [{ ...first, id: "first-again" }]];
    if (!enabled) batches.push([{ ...next, id: "next-again" }]);

    const { events, history } = await runCalls([first], {
      maxIter: 4,
      opts: { guardedReplay: enabled ? [] : undefined },
    }, { prompt_tokens: 1900, completion_tokens: 100, total_tokens: 2000 }, batches);

    expect(chatCompletionStream).toHaveBeenCalledTimes(enabled ? 3 : 4);
    expect(history.filter((turn) => turn.role === "tool").map((turn) => turn.toolArgs))
      .toEqual([first.arguments, next.arguments, first.arguments, next.arguments]);
    const replayEvents = events.filter((event) => event.type === "guarded_replay");
    if (enabled) {
      expect(replayEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ outcome: "fallback", reason: "no_matching_record" }),
        expect.objectContaining({ outcome: "executed", iteration: 3, reason: "guard_matched" }),
      ]));
    } else {
      expect(replayEvents).toEqual([]);
    }
  });

  it("空回放配置进入匹配，无记录时为 no_matching_record；未配置时不发回放事件", async () => {
    const first = { id: "first", name: "read_file", arguments: { file_path: "src/first.ts" } };

    const enabled = await runCalls([first], {
      maxIter: 2,
      opts: { guardedReplay: [] },
    }, undefined, [[{ ...first, id: "first-again" }]]);
    expect(enabled.events).toContainEqual(expect.objectContaining({
      type: "guarded_replay", outcome: "fallback", reason: "no_matching_record",
    }));
    expect(enabled.events).not.toContainEqual(expect.objectContaining({
      type: "guarded_replay", reason: "not_configured",
    }));

    const disabled = await runCalls([first], {
      maxIter: 2,
      opts: { guardedReplay: undefined },
    }, undefined, [[{ ...first, id: "first-again" }]]);
    expect(disabled.events.filter((event) => event.type === "guarded_replay")).toEqual([]);
  });

  it.each([true, false])("工具成功或失败后保留参数，且与事件投影一致：ok=%s", async (ok) => {
    vi.mocked(executeTool).mockResolvedValue({ ok, output: ok ? "完成" : "Error: failed" });
    const calls: Call[] = [
      { id: "outline", name: "read_outline", arguments: { file_path: "src/index.ts" } },
      { id: "read", name: "read_file", arguments: { file_path: "src/index.ts", offset: 12, limit: 8 } },
      { id: "deps", name: "project_deps", arguments: {} },
    ];
    const { history, events } = await runCalls(calls);
    const tools = history.filter((turn) => turn.role === "tool");
    expect(tools.map((turn) => ({ id: turn.id, toolArgs: turn.toolArgs }))).toEqual(
      calls.map((call) => ({ id: call.id, toolArgs: call.arguments })),
    );
    const projector = new MessageProjector();
    for (const event of events) projector.handleEvent(event);
    const projected = MessageProjector.partsToChatTurns(projector.finalize().parts).filter((turn) => turn.role === "tool");
    expect(tools.map((turn) => turn.toolArgs)).toEqual(projected.map((turn) => turn.toolArgs));
  });

  it("交还用户后跳过的工具仍保留同一调用的参数", async () => {
    const calls: Call[] = [
      { id: "blocker", name: "report_blocker", arguments: { reason: "needs_user_decision", summary: "需要选择", userAction: "选择配置" } },
      { id: "skipped", name: "read_outline", arguments: { file_path: "src/skipped.ts" } },
    ];
    const { history, events } = await runCalls(calls);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(history.find((turn) => turn.id === "skipped")?.toolArgs).toEqual(calls[1]!.arguments);
    expect(events.some((event) => event.type === "tool_end" && event.id === "skipped" && event.skipped)).toBe(true);
  });

  it("普通模式在工具中止后保留已开始的记录，不调用下一工具或模型", async () => {
    const controller = new AbortController();
    vi.mocked(executeTool).mockImplementationOnce(async () => {
      controller.abort();
      return { ok: true, output: "迟到的结果" };
    });
    const { history, events, result } = await runCalls([
      { id: "first", name: "ask_user", arguments: {} },
      { id: "next", name: "read_file", arguments: { file_path: "src/index.ts" } },
    ], {
      opts: { mode: "agent", signal: controller.signal },
      maxIter: 2,
    });
    expect(result.aborted).toBe(true);
    expect(history.filter((turn) => turn.role === "tool")).toMatchObject([{ id: "first", content: "操作已停止" }]);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === "tool_start" || event.type === "tool_end")).toMatchObject([
      { type: "tool_start", id: "first" },
      { type: "tool_end", id: "first", output: "操作已停止" },
    ]);
    expect(events.some((event) => event.type === "recovery")).toBe(false);
  });

  it("未知工具错误也保留输入参数", async () => {
    const { history } = await runCalls([{ id: "unknown", name: "unknown_tool", arguments: { file_path: "src/file.ts" } }]);
    expect(history.find((turn) => turn.id === "unknown")?.toolArgs).toEqual({ file_path: "src/file.ts" });
  });
});

describe("无进展工具循环与回放的边界", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGuardedReplaySessions();
    vi.mocked(executeTool).mockResolvedValue({ ok: true, output: "完成" });
  });

  it("记录的后继与前驱相同时只回放一次，随后交还模型而不是连续重放触发循环终止", async () => {
    const self = { id: "self", name: "read_file", arguments: { file_path: "src/self.ts" } };
    const other = { id: "other", name: "read_file", arguments: { file_path: "src/other.ts" } };
    const { events, result } = await runCalls([self], {
      maxIter: 4,
      opts: { guardedReplay: [{
        id: "self-repeat",
        predecessorTool: "read_file",
        predecessorArgumentsDigest: createGuardedReplayArgumentsDigest(self.arguments),
        guard: { kind: "ok" },
        nextTool: "read_file",
        nextArguments: self.arguments,
        maxConsecutiveSteps: 3,
        expectedReplayCostTokens: 0,
      }] },
    }, { prompt_tokens: 1900, completion_tokens: 100, total_tokens: 2000 }, [[other], [other]]);

    // it0 模型→self；it1 回放 self（唯一一次）；it2 record_already_completed→交还模型→other；
    // it3 no_matching_record→交还模型→other。模型共 3 次、工具共 4 次。
    expect(executeTool).toHaveBeenCalledTimes(4);
    expect(chatCompletionStream).toHaveBeenCalledTimes(3);
    expect(events).toContainEqual(expect.objectContaining({
      type: "guarded_replay", outcome: "executed", iteration: 1, recordId: "self-repeat",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "guarded_replay", outcome: "fallback", reason: "record_already_completed",
    }));
    expect(events.some((event) => event.type === "error" && String(event.message).includes("Tool loop detected"))).toBe(false);
    expect(result.aborted).toBe(false);
  });

  it("模型连续三次发出相同调用时先注入提醒并继续，而不是直接报错终止", async () => {
    vi.mocked(chatCompletionStream).mockResolvedValue({
      choices: [{ message: { role: "assistant", content: "已根据提醒改为给出结论" }, finish_reason: "stop" }],
    } as Awaited<ReturnType<typeof chatCompletionStream>>);
    const same = (id: string) => ({ id, name: "read_file", arguments: { file_path: "src/same.ts" } });
    const { events, result } = await runCalls([same("a")], { maxIter: 6 }, undefined, [[same("b")], [same("c")]]);

    expect(executeTool).toHaveBeenCalledTimes(3);
    const llmCalls = vi.mocked(chatCompletionStream).mock.calls;
    expect(llmCalls.length).toBeGreaterThan(3);
    expect(llmCalls[3]![1].some((message) => String(message.content ?? "").includes("Do not repeat the same call"))).toBe(true);
    expect(events.some((event) => event.type === "error" && String(event.message).includes("Tool loop detected"))).toBe(false);
    expect(result.aborted).toBe(false);
  });
});
