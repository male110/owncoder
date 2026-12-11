import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import {
  forcedFinalReport,
  forcedFinalReportWithStatus,
} from "./react-forced-report.ts";
import type { ReActLoopContext } from "./react-loop-context.ts";

vi.mock("@owncoder/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("@owncoder/llm")>(),
  chatCompletionStream: vi.fn(),
}));

function makeCtx(extra: Record<string, unknown> = {}): ReActLoopContext {
  return {
    model: { model: "test-model" },
    stageId: "react",
    messages: [{ role: "system", content: "system" }, { role: "user", content: "q" }],
    history: [],
    taskReports: [],
    lastAssistant: "",
    opts: {
      sessionId: "forced-test",
      signal: undefined,
      llmApiKey: "key",
      userMessage: "用户原始问题",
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

describe("forcedFinalReport", () => {
  beforeEach(() => {
    vi.mocked(chatCompletionStream).mockReset();
  });

  it("提示词要求停止搜索、基于已有证据写报告，报告原样返回", async () => {
    const report = [
      "## Searched",
      "- `src/` glob",
      "## Findings",
      "- `src/a.ts:12` 找到入口",
      "## Gaps",
      "- 下游调用未确认",
    ].join("\n");
    mockResponse(report);
    const out = await forcedFinalReport(makeCtx(), "iteration cap");
    expect(out).toBe(report);
    const callMessages = vi.mocked(chatCompletionStream).mock.calls[0]![1] as { role: string; content: string }[];
    // 独立请求：仅 system + user，不带历史与工具结果。
    expect(callMessages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(callMessages.some((message) => message.content === "system" || message.content === "q")).toBe(false);
    expect(vi.mocked(chatCompletionStream).mock.calls[0]![2]?.tools).toEqual([]);
    const instruction = callMessages.at(-1)!;
    expect(callMessages[0]!.content).toContain("Do not call any tools");
    expect(instruction.content).toContain("## User request");
    // 行为约束：停止搜索、不调用工具、仅基于提供的素材、partial 标注。
    expect(instruction.content).toContain("Stop searching now");
    expect(instruction.content).toContain("Do not call any tools");
    expect(instruction.content).toContain("ONLY on the material provided");
    // 无已有助手文本时不输出空的 notes 段。
    expect(instruction.content).not.toContain("## Assistant notes so far");
    // 报告风格已被 Codex 最终消息规则整体替换，旧通用措辞不再保留。
    const system = callMessages[0]!.content;
    expect(system).not.toContain("Reports are for people to read");
    expect(system).not.toContain("concise, plain language");
    expect(system).not.toContain("Format the reply as Markdown");
    expect(system).not.toContain("Never claim that something passed unless it was verified");
    expect(system).not.toContain("label them as partial");
    expect(instruction.content).not.toContain("in Markdown");
    expect(system).not.toContain("fixed order, four parts");
    expect(system).not.toContain("Markdown headings");
    expect(system).toContain("FINAL MESSAGE STYLE");
    expect(system).toContain("**Title Case**");
    expect(system).toContain("never nested");
    expect(system).toContain("ADAPT VERBOSITY TO THE RESULT");
    expect(system).toContain("numbered list of options");
    expect(system).not.toContain("## Findings");
    expect(system).not.toContain("## Gaps");
  });

  it("有子任务报告时拼入 user 素材，不带工具结果", async () => {
    mockResponse("## Findings\n- ok");
    const ctx = makeCtx({
      history: [{ role: "user", content: "q" }, { role: "assistant", content: "之前的发现：src/a.ts" }],
      taskReports: [{ taskId: "t1", executionGuidance: "改 A", status: "completed", report: "A 已改完" }],
    });
    await forcedFinalReport(ctx, "iteration cap");
    const callMessages = vi.mocked(chatCompletionStream).mock.calls[0]![1] as { role: string; content: string }[];
    expect(callMessages).toHaveLength(2);
    expect(callMessages[1]!.content).toContain("## Sub-task reports");
    expect(callMessages[1]!.content).toContain("改 A");
    expect(callMessages[1]!.content).toContain("A 已改完");
  });

  it("空回答时回退到历史中已有的 assistant 文本", async () => {
    mockResponse("   ");
    const ctx = makeCtx({
      lastAssistant: "",
      history: [
        { role: "user", content: "q" },
        { role: "assistant", content: "之前的发现：src/a.ts" },
      ],
    });
    const out = await forcedFinalReport(ctx, "iteration cap");
    expect(out).toBe("之前的发现：src/a.ts");
  });

  it("调用异常时回退到已有文本并发出 warning，不抛错", async () => {
    vi.mocked(chatCompletionStream).mockRejectedValueOnce(new Error("network down"));
    const ctx = makeCtx({ lastAssistant: "已有结论" });
    const out = await forcedFinalReport(ctx, "iteration cap");
    expect(out).toBe("已有结论");
    expect(ctx.opts.onEvent).toHaveBeenCalled();
  });

  it("无任何已有文本且调用失败时返回占位说明", async () => {
    vi.mocked(chatCompletionStream).mockRejectedValueOnce(new Error("boom"));
    const out = await forcedFinalReport(makeCtx(), "iteration cap");
    expect(out).toContain("no report text was produced");
  });

  it("中止时保留已收集文本，不强行总结", async () => {
    const aborted = new AbortController();
    aborted.abort();

    const ctx = makeCtx({
      lastAssistant: "中断前文本",
      opts: { sessionId: "x", signal: aborted.signal, llmApiKey: "k", onEvent: vi.fn() },
    });
    const out = await forcedFinalReport(ctx, "cap");
    expect(out).toBe("中断前文本");
    expect(chatCompletionStream).not.toHaveBeenCalled();
  });
});

describe("forcedFinalReportWithStatus — 产出状态", () => {
  beforeEach(() => {
    vi.mocked(chatCompletionStream).mockReset();
  });

  it.each(["先检查登录重试逻辑，再补回归测试。", "## Searched\n## Findings\n## Gaps"])("自由格式的非空报告 %# 不因缺少章节被判为不完整", async (text) => {
    mockResponse(text);
    const out = await forcedFinalReportWithStatus(makeCtx(), "iteration cap");
    expect(out.fromModel).toBe(true);
    expect(out.text).toBe(text);
  });

  it("空文本不算模型产出，回退占位说明", async () => {
    mockResponse("   ");
    const out = await forcedFinalReportWithStatus(makeCtx(), "iteration cap");
    expect(out.fromModel).toBe(false);
    expect(out.text).toContain("no report text was produced");
  });

  it("达到模型输出上限的报告不能作为完整报告交付", async () => {
    mockResponse("## Findings\n已输出第一条发现，但后续被截断", "length");
    const out = await forcedFinalReportWithStatus(makeCtx({ lastAssistant: "仍在调研" }), "iteration cap");
    expect(out).toEqual({ text: "仍在调研", fromModel: false });
  });

  it("强制调用失败回退到历史文本时 fromModel=false（维持 blocked 终态）", async () => {
    vi.mocked(chatCompletionStream).mockRejectedValueOnce(new Error("network down"));
    const ctx = makeCtx({ lastAssistant: "现在读取下一个文件…" });
    const out = await forcedFinalReportWithStatus(ctx, "iteration cap");
    expect(out.fromModel).toBe(false);
    expect(out.text).toBe("现在读取下一个文件…");
  });
});
