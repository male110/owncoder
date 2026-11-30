/**
 * 多任务最终报告聚合的行为测试：
 * - 多任务时确实发起且仅发起一次额外 LLM 调用，最终正文来自该调用；
 * - 输入仅固定指令 + 用户原始输入 + 各任务报告拼接，不含任何历史消息；
 * - 请求无工具且思考关闭（thinking.effort === "none"）；
 * - 单任务不发起额外调用，仍取最后一个任务的报告；
 * - LLM 失败/空结果/输出截断/中止时降级不抛错。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import { aggregateTaskReports } from "./task-report-aggregate.ts";
import { exitNoPendingTasks } from "./react-finalize.ts";
import type { TaskReport } from "./task-reports.ts";
import type { TaskItem } from "../../plans.ts";
import type { ReActLoopContext } from "./react-loop-context.ts";

vi.mock("@owncoder/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("@owncoder/llm")>(),
  chatCompletionStream: vi.fn(),
}));

function report(taskId: string, text: string, extra: Partial<TaskReport> = {}): TaskReport {
  return { taskId, executionGuidance: `执行 ${taskId}`, status: "completed", report: text, ...extra };
}

/** 带历史哨兵内容的 ctx：聚合调用绝不能把这些内容带进 messages。 */
function makeCtx(reports: TaskReport[], extra: Record<string, unknown> = {}): ReActLoopContext {
  return {
    model: { model: "test-model" },
    stageId: "react",
    taskReports: reports,
    messages: [
      { role: "system", content: "HISTORY_SYSTEM_SENTINEL" },
      { role: "user", content: "HISTORY_USER_SENTINEL" },
    ],
    history: [
      { role: "user", content: "HISTORY_USER_SENTINEL" },
      { role: "assistant", content: "HISTORY_ASSISTANT_SENTINEL" },
    ],
    upstreamRelays: new Map([["t2", "UPSTREAM_RELAY_SENTINEL"]]),
    opts: {
      sessionId: "aggregate-test",
      userMessage: "用户的原始输入：修复登录并补测试",
      llmApiKey: "key",
      signal: undefined,
      onEvent: vi.fn(),
    },
    ...extra,
  } as unknown as ReActLoopContext;
}

function mockResponse(content: string, finishReason = "stop") {
  vi.mocked(chatCompletionStream).mockResolvedValueOnce({
    choices: [{ message: { role: "assistant", content }, finish_reason: finishReason }],
  } as Awaited<ReturnType<typeof chatCompletionStream>>);
}

describe("aggregateTaskReports", () => {
  beforeEach(() => {
    vi.mocked(chatCompletionStream).mockReset();
  });

  it("多任务仅发起一次调用，最终正文来自该调用并同步 history 末条 assistant", async () => {
    mockResponse("## 最终报告\n两个任务均完成。");
    const ctx = makeCtx([report("t1", "t1 完成"), report("t2", "t2 完成")]);
    const out = await aggregateTaskReports(ctx);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    expect(out).toBe("## 最终报告\n两个任务均完成。");
    expect(ctx.history.at(-1)).toEqual({ role: "assistant", content: "## 最终报告\n两个任务均完成。" });
  });

  it("messages 仅两条：固定指令 + 用户原始输入与报告拼接，不含任何历史内容", async () => {
    mockResponse("聚合正文");
    const ctx = makeCtx([report("t1", "t1 完成"), report("t2", "t2 完成")]);
    await aggregateTaskReports(ctx);
    const [, messages] = vi.mocked(chatCompletionStream).mock.calls[0]!;
    const msgs = messages as { role: string; content: string }[];
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.role).toBe("system");
    // 复用最终报告契约（report-contract.ts），而非另写一套。
    expect(msgs[0]!.content).toContain("Reports are for people to read");
    expect(msgs[1]!.role).toBe("user");
    expect(msgs[1]!.content).toContain("用户的原始输入：修复登录并补测试");
    expect(msgs[1]!.content).toContain("t1 完成");
    expect(msgs[1]!.content).toContain("t2 完成");
    // 报告按执行顺序拼接。
    expect(msgs[1]!.content.indexOf("t1 完成")).toBeLessThan(msgs[1]!.content.indexOf("t2 完成"));
    // 不携带 ctx.messages / ctx.history / upstreamRelays 的任何内容。
    const all = msgs.map((m) => m.content).join("\n");
    expect(all).not.toContain("HISTORY_SYSTEM_SENTINEL");
    expect(all).not.toContain("HISTORY_USER_SENTINEL");
    expect(all).not.toContain("HISTORY_ASSISTANT_SENTINEL");
    expect(all).not.toContain("UPSTREAM_RELAY_SENTINEL");
  });

  it("请求无工具且思考关闭（effort=none，不是低思考）", async () => {
    mockResponse("聚合正文");
    const ctx = makeCtx([report("t1", "a"), report("t2", "b")]);
    await aggregateTaskReports(ctx);
    const options = vi.mocked(chatCompletionStream).mock.calls[0]![2] as {
      tools: unknown[];
      thinking: { effort: string };
    };
    expect(options.tools).toEqual([]);
    expect(options.thinking).toEqual({ effort: "none" });
  });

  it("失败/警告任务在拼接中保留标注，不被伪装成完成", async () => {
    mockResponse("聚合正文");
    const ctx = makeCtx([
      report("t1", "入口不存在", { status: "failed", failureKind: "implementation" }),
      report("t2", "测试未过但已落盘", { verificationWarning: "verification" }),
    ]);
    await aggregateTaskReports(ctx);
    const user = (vi.mocked(chatCompletionStream).mock.calls[0]![1] as { content: string }[])[1]!.content;
    expect(user).toContain("status: failed");
    expect(user).toContain("failure: implementation");
    expect(user).toContain("verification warning: verification");
  });

  it("超长单份报告全文传入，不截断、不丢尾部内容", async () => {
    mockResponse("聚合正文");
    const long = "x".repeat(5000) + "REPORT_TAIL_SENTINEL";
    const ctx = makeCtx([report("t1", long), report("t2", "t2 完成")]);
    await aggregateTaskReports(ctx);
    const user = (vi.mocked(chatCompletionStream).mock.calls[0]![1] as { content: string }[])[1]!.content;
    expect(user).toContain(long);
    expect(user).toContain("REPORT_TAIL_SENTINEL");
  });

  it("流式 delta 经 assistant_delta 透出到 UI", async () => {
    vi.mocked(chatCompletionStream).mockImplementationOnce((async (_model: unknown, _messages: unknown, options: { onDelta?: (text: string) => void }) => {
      options.onDelta?.("聚合正文");
      return { choices: [{ message: { role: "assistant", content: "聚合正文" }, finish_reason: "stop" }] };
    }) as never);
    const ctx = makeCtx([report("t1", "a"), report("t2", "b")]);
    await aggregateTaskReports(ctx);
    expect(ctx.opts.onEvent).toHaveBeenCalledWith({ type: "assistant_delta", text: "聚合正文" });
  });

  it("调用失败时降级为最后一个任务的报告，不抛错", async () => {
    vi.mocked(chatCompletionStream).mockRejectedValueOnce(new Error("network down"));
    const ctx = makeCtx([report("t1", "t1 完成"), report("t2", "t2 完成")]);
    expect(await aggregateTaskReports(ctx)).toBe("t2 完成");
  });

  it("空回答时降级为最后一个任务的报告", async () => {
    mockResponse("   ");
    const ctx = makeCtx([report("t1", "t1 完成"), report("t2", "t2 完成")]);
    expect(await aggregateTaskReports(ctx)).toBe("t2 完成");
  });

  it("输出达到模型上限（finish_reason=length）时降级", async () => {
    mockResponse("被截断的聚合正文", "length");
    const ctx = makeCtx([report("t1", "t1 完成"), report("t2", "t2 完成")]);
    expect(await aggregateTaskReports(ctx)).toBe("t2 完成");
  });

  it("已中止时不发起调用，直接降级", async () => {
    const aborted = new AbortController();
    aborted.abort();
    const ctx = makeCtx([report("t1", "t1 完成"), report("t2", "t2 完成")]);
    (ctx.opts as { signal?: AbortSignal }).signal = aborted.signal;
    expect(await aggregateTaskReports(ctx)).toBe("t2 完成");
    expect(chatCompletionStream).not.toHaveBeenCalled();
  });
});

describe("exitNoPendingTasks — 聚合接线", () => {
  beforeEach(() => {
    vi.mocked(chatCompletionStream).mockReset();
  });

  function makeFinalizeCtx(reports: TaskReport[]): ReActLoopContext {
    const tasks: TaskItem[] = reports.map((r) => ({
      id: r.taskId,
      executionGuidance: r.executionGuidance,
      status: r.status === "failed" ? "failed" : "completed",
      dependsOn: [],
      retryCount: 0,
      maxRetries: 2,
    }));
    const ctx = makeCtx(reports);
    return Object.assign(ctx, {
      tasks,
      currentTask: null,
      taskRunState: null,
      autoFixState: { hasUnresolvedErrors: false },
      hadFileModifyingTools: false,
      toolCtx: { touchedPaths: [] as string[] },
      decisionSummaries: [],
      correctionCount: 0,
      documentWorkflowUpdate: undefined,
      opts: { ...ctx.opts, onTaskUpdate: async () => {} },
    }) as ReActLoopContext;
  }

  it("单任务不发起额外调用，正文仍为该任务报告", async () => {
    const ctx = makeFinalizeCtx([report("t1", "唯一任务的报告")]);
    const result = await exitNoPendingTasks(ctx);
    expect(chatCompletionStream).not.toHaveBeenCalled();
    expect(result.lastAssistant).toBe("唯一任务的报告");
    expect(result.aborted).toBe(false);
  });

  it("多任务发起一次聚合调用，正文为聚合结果且非 blocked", async () => {
    mockResponse("## 最终报告\n全部完成。");
    const ctx = makeFinalizeCtx([report("t1", "t1 完成"), report("t2", "t2 完成")]);
    const result = await exitNoPendingTasks(ctx);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    expect(result.lastAssistant).toBe("## 最终报告\n全部完成。");
    expect(result.blocked).toBeFalsy();
    expect(result.successRejected).toBeFalsy();
  });

  it("多任务聚合失败时降级为最后任务报告，收尾不中断", async () => {
    vi.mocked(chatCompletionStream).mockRejectedValueOnce(new Error("timeout"));
    const ctx = makeFinalizeCtx([report("t1", "t1 完成"), report("t2", "t2 完成")]);
    const result = await exitNoPendingTasks(ctx);
    expect(result.lastAssistant).toBe("t2 完成");
    expect(result.aborted).toBe(false);
    expect(result.blocked).toBeFalsy();
  });
});
