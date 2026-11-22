import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeTool } from "../execute.ts";
import { createLoopState } from "./termination.ts";
import { executeIterationTools, recordSkippedCall } from "./react-tool-exec.ts";
import type { ReActLoopContext } from "./react-loop-context.ts";
import type { TurnEvent } from "./types.ts";

vi.mock("../execute.ts", () => ({ executeTool: vi.fn() }));

const file = "src/plans.ts";

function makeContext() {
  const events: TurnEvent[] = [];
  const ctx = {
    opts: { mode: "agent", userMessage: "Read the file", sessionId: "read-test", onEvent: (event: TurnEvent) => events.push(event) },
    toolCtx: { workspaceRoot: process.cwd() },
    messages: [],
    history: [],
    decisionSummaries: [],
    memory: { addToolOutput: vi.fn() },
    tracer: { startSpan: vi.fn(() => "span"), endSpan: vi.fn() },
    reasoningTrace: { steps: [] },
    currentTask: null,
    turnInformationTask: null,
    currentStep: null,
    taskRunState: null,
    loopState: createLoopState(undefined),
    maxSameFileReads: 0,
    maxConsecutiveReadonlyIters: 0,
    sameFileReads: new Map<string, number>(),
    loopNudgeEnabled: false,
    toolExecParallel: false,
    gitSnapshotEnabled: false,
    docDeliverableEnabled: false,
    documentDelivered: false,
    handoffRequested: false,
    submittedToolName: null,
    submittedText: "",
    totalToolCalls: 0,
    consecutiveReadonlyIters: 0,
  } as unknown as ReActLoopContext;
  return { ctx, events };
}

async function call(ctx: ReActLoopContext, name: string, args: Record<string, unknown>, iteration: number) {
  return executeIterationTools(
    ctx, iteration, [{ id: `call-${iteration}`, name, arguments: args, rawArguments: JSON.stringify(args) }], "", "tool_calls",
    { promptTokens: 0, completionTokens: 0, totalTokens: 0, source: "provider" },
  );
}

function mockRead(offset: number) {
  vi.mocked(executeTool).mockResolvedValueOnce({
    ok: true,
    output: `lines ${offset}-${offset + 4}`,
    metadata: { kind: "read_file", path: file, startLine: offset, endLine: offset + 4, totalLines: 900, hasMore: true, nextOffset: offset + 5 },
  } as Awaited<ReturnType<typeof executeTool>>);
}

function nudges(ctx: ReActLoopContext) {
  return ctx.messages.filter((message) => message.role === "system" && String(message.content).includes("Unread lines"));
}

describe("同文件小范围读取软守卫", () => {
  beforeEach(() => vi.clearAllMocks());

  it("第 4 次成功读取后仅提示一次，不跳过工具调用", async () => {
    const { ctx, events } = makeContext();
    for (let i = 0; i < 5; i++) {
      const offset = 712 + i * 5;
      mockRead(offset);
      await call(ctx, "read_file", { file_path: file, offset, limit: 5 }, i);
      expect(nudges(ctx)).toHaveLength(i < 3 ? 0 : 1);
    }
    expect(nudges(ctx)[0]?.content).toContain(file);
    expect(nudges(ctx)[0]?.content).toContain("732-900");
    expect(nudges(ctx)[0]?.content).toContain("limit=169");
    expect(events.filter((event) => event.type === "tool_end")).toHaveLength(5);
    expect(events.some((event) => event.type === "tool_end" && event.skipped)).toBe(false);
    expect(executeTool).toHaveBeenCalledTimes(5);
  });

  it("文件写入或任务切换清零后允许重新累计提示", async () => {
    const { ctx, events } = makeContext();
    let iteration = 0;
    async function fourReads() {
      for (let i = 0; i < 4; i++) {
        const offset = 712 + i * 5;
        mockRead(offset);
        await call(ctx, "read_file", { file_path: file, offset, limit: 5 }, iteration++);
      }
    }
    await fourReads();
    expect(nudges(ctx)).toHaveLength(1);
    vi.mocked(executeTool).mockResolvedValueOnce({ ok: true, output: "edited", metadata: { kind: "file_mutation", paths: [file] } } as Awaited<ReturnType<typeof executeTool>>);
    await call(ctx, "write_file", { file_path: file, content: "edited" }, iteration++);
    expect(ctx.sameFileReads.size).toBe(0);
    await fourReads();
    expect(nudges(ctx)).toHaveLength(2);
    ctx.sameFileReads.clear();
    await fourReads();
    expect(nudges(ctx)).toHaveLength(3);
    expect(events.some((event) => event.type === "tool_end" && event.skipped)).toBe(false);
  });
});

describe("ReAct 执行阶段禁止派发 Planner 子代理", () => {
  beforeEach(() => vi.clearAllMocks());

  it('dispatch_agent agent_type="Planner" 被硬拒：不触达 executeTool，返回工具级错误且不断裂循环', async () => {
    const { ctx, events } = makeContext();
    await call(ctx, "dispatch_agent", { agent_type: "Planner", task: "生成执行计划" }, 0);
    expect(executeTool).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "tool_end" && event.ok === false && String(event.output).includes("任务分解"))).toBe(true);
  });

  it('dispatch_agent agent_type="Explore" 不受影响，正常派发', async () => {
    const { ctx, events } = makeContext();
    vi.mocked(executeTool).mockResolvedValueOnce({
      ok: true,
      output: "## Final Report\n结论",
    } as Awaited<ReturnType<typeof executeTool>>);
    await call(ctx, "dispatch_agent", { agent_type: "Explore", task: "调研入口" }, 0);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(events.some((event) => event.type === "tool_end" && event.ok === true)).toBe(true);
  });
});

describe("子代理结构性收口（submit_plan / submit_report）", () => {
  beforeEach(() => vi.clearAllMocks());

  it("submit_plan 成功：捕获计划文本并置位提交标志", async () => {
    const { ctx, events } = makeContext();
    vi.mocked(executeTool).mockResolvedValueOnce({
      ok: true,
      output: "Plan submitted. The planning loop ends here; do not call any further tools.",
    } as Awaited<ReturnType<typeof executeTool>>);
    const plan = "## Final Report\n### 目标\n修复收口。\n### 编号步骤\n1. …";
    await call(ctx, "submit_plan", { plan }, 0);
    expect(ctx.submittedToolName).toBe("submit_plan");
    expect(ctx.submittedText).toBe(plan);
    expect(events.some((event) => event.type === "tool_end" && event.ok === true)).toBe(true);
  });

  it("submit_report 成功：与 submit_plan 共用同一提交机制（report 参数）", async () => {
    const { ctx } = makeContext();
    vi.mocked(executeTool).mockResolvedValueOnce({
      ok: true,
      output: "Report submitted. The exploration loop ends here; do not call any further tools.",
    } as Awaited<ReturnType<typeof executeTool>>);
    const report = "## Final Report\n- `src/a.ts:12` 确认入口";
    await call(ctx, "submit_report", { report }, 0);
    expect(ctx.submittedToolName).toBe("submit_report");
    expect(ctx.submittedText).toBe(report);
  });

  it("submit_plan 失败：不置位提交标志（错误交回模型自行纠错重试）", async () => {
    const { ctx } = makeContext();
    vi.mocked(executeTool).mockResolvedValueOnce({
      ok: false,
      output: "Error: plan required: pass the complete plan text",
    } as Awaited<ReturnType<typeof executeTool>>);
    await call(ctx, "submit_plan", { plan: "  " }, 0);
    expect(ctx.submittedToolName).toBeNull();
    expect(ctx.submittedText).toBe("");
  });

  it("提交后同批剩余调用不再执行：nextTi 停在提交调用之后，由编排层补记占位", async () => {
    const { ctx, events } = makeContext();
    vi.mocked(executeTool)
      .mockResolvedValueOnce({ ok: true, output: "Plan submitted." } as Awaited<ReturnType<typeof executeTool>>)
      .mockResolvedValueOnce({ ok: true, output: "lines 1-50" } as Awaited<ReturnType<typeof executeTool>>);
    const plan = "## Final Report\n计划";
    // 同一批：先 submit_plan，再一个本会执行的读取调用。
    const outcome = await executeIterationTools(
      ctx, 0,
      [
        { id: "call-submit", name: "submit_plan", arguments: { plan }, rawArguments: JSON.stringify({ plan }) },
        { id: "call-read", name: "read_file", arguments: { file_path: "src/a.ts" }, rawArguments: '{"file_path":"src/a.ts"}' },
      ],
      "", "tool_calls",
      { promptTokens: 0, completionTokens: 0, totalTokens: 0, source: "provider" },
    );
    // 只执行了 submit_plan；读取调用既不执行也不在工具层补记——
    // 提前 break 后 nextTi=1，占位 tool result 由 react.ts 终态分支按序补记。
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(ctx.submittedToolName).toBe("submit_plan");
    expect(outcome.nextTi).toBe(1);
    expect(events.some((event) => event.type === "tool_end" && event.skipped)).toBe(false);
    expect(skippedCallPlaceholder(ctx)).toContain("submit_plan");
  });
});

describe("ReAct 工具取消", () => {
  beforeEach(() => vi.resetAllMocks());

  function batch(ctx: ReActLoopContext, ...names: string[]) {
    return executeIterationTools(
      ctx, 0,
      names.map((name, index) => ({ id: `tool-${index}`, name, arguments: {}, rawArguments: "{}" })),
      "", "tool_calls", { promptTokens: 0, completionTokens: 0, totalTokens: 0, source: "provider" },
    );
  }

  it.each([false, true])("已取消时不启动任何工具：并行=%s", async (parallel) => {
    const { ctx, events } = makeContext();
    const controller = new AbortController();
    ctx.toolCtx.signal = controller.signal;
    ctx.toolExecParallel = parallel;
    controller.abort();

    const outcome = await batch(ctx, "read_file", "read_file");
    expect(outcome.nextTi).toBe(0);
    expect(executeTool).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("串行工具取消后收口，不启动后续工具或报告恢复", async () => {
    const { ctx, events } = makeContext();
    const controller = new AbortController();
    ctx.opts.signal = controller.signal;
    vi.mocked(executeTool).mockImplementationOnce(async ({ signal }) => {
      controller.abort(new Error("用户停止"));
      signal?.throwIfAborted();
      return { ok: true, output: "不会返回" };
    });

    const outcome = await batch(ctx, "ask_user", "read_file");
    expect(outcome.nextTi).toBe(1);
    expect(outcome.executedToolResults).toEqual([]);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(events).toMatchObject([
      { type: "tool_start", id: "tool-0" },
      { type: "tool_end", id: "tool-0", output: "操作已停止" },
    ]);
    expect(ctx.tracer.endSpan).toHaveBeenCalledWith("span", "unset", { aborted: true });
    expect(ctx.history.filter((turn) => turn.role === "tool")).toMatchObject([{ id: "tool-0" }]);
    expect(ctx.memory.addToolOutput).not.toHaveBeenCalled();
    expect(ctx.decisionSummaries).toEqual([]);
  });

  it("正常并行批次按调用顺序记录，而不是按完成顺序", async () => {
    const { ctx, events } = makeContext();
    ctx.toolExecParallel = true;
    let finishFirst!: () => void;
    const firstExit = new Promise<void>((resolve) => { finishFirst = resolve; });
    vi.mocked(executeTool)
      .mockImplementationOnce(async () => {
        await firstExit;
        return { ok: true, output: "第一个" };
      })
      .mockResolvedValueOnce({ ok: true, output: "第二个" });

    const pending = batch(ctx, "read_file", "read_file");
    try {
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "tool_end", id: "tool-1" })));
    } finally {
      finishFirst();
    }
    const outcome = await pending;
    expect(outcome.executedToolResults.map(({ result }) => result)).toEqual(["第一个", "第二个"]);
    expect(ctx.history.filter((turn) => turn.role === "tool").map((turn) => turn.id)).toEqual(["tool-0", "tool-1"]);
  });

  it("并行组等待已启动工具退出，保留原顺序，不启动下一工具", async () => {
    const { ctx, events } = makeContext();
    const controller = new AbortController();
    ctx.opts.signal = controller.signal;
    ctx.toolExecParallel = true;
    let finishSlow!: () => void;
    const slowExit = new Promise<void>((resolve) => { finishSlow = resolve; });
    vi.mocked(executeTool)
      .mockImplementationOnce(async () => {
        await slowExit;
        return { ok: true, output: "取消后才返回的数据" };
      })
      .mockImplementationOnce(({ signal }) => new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      }));

    const pending = batch(ctx, "read_file", "read_file", "ask_user");
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    controller.abort(new Error("用户停止"));
    try {
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "tool_end", id: "tool-1" })));
      expect(settled).toBe(false);
    } finally {
      finishSlow();
    }
    const outcome = await pending;
    expect(outcome.nextTi).toBe(2);
    expect(outcome.executedToolResults).toEqual([]);
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.type === "tool_end")).toMatchObject([
      { id: "tool-1", output: "操作已停止" },
      { id: "tool-0", output: "操作已停止" },
    ]);
    expect(ctx.history.filter((turn) => turn.role === "tool").map((turn) => turn.id)).toEqual(["tool-0", "tool-1"]);
    expect(events.some((event) => event.type === "recovery")).toBe(false);
  });
});

/** react.ts 终态分支对剩余调用补记的占位文案（recordSkippedCall 的 planner 分支）。 */
function skippedCallPlaceholder(ctx: ReActLoopContext): string {
  const before = ctx.messages.length;
  recordSkippedCall(ctx, { id: "call-read", name: "read_file", arguments: { file_path: "src/a.ts" }, rawArguments: "{}" }, "call-read");
  return String(ctx.messages[before]!.content);
}
