import { describe, expect, it, vi, beforeEach } from "vitest";
import { executeTool } from "../execute.ts";
import { createLoopState } from "./termination.ts";
import { ExtractStore, EXTRACT_COMPRESS_THRESHOLD_CHARS } from "./extract-store.ts";
import { executeIterationTools } from "./react-tool-exec.ts";
import type { ReActLoopContext } from "./react-loop-context.ts";
import type { TurnEvent } from "./types.ts";

vi.mock("../execute.ts", () => ({ executeTool: vi.fn() }));

const READ_FILE_METADATA = {
  kind: "read_file" as const,
  path: "src/big.ts",
  startLine: 1,
  endLine: 900,
  totalLines: 900,
  hasMore: false,
  size: 20000,
  mtimeMs: 0,
};

function makeContext() {
  const events: TurnEvent[] = [];
  const ctx = {
    opts: { mode: "agent", userMessage: "Read the file", sessionId: "extract-test", onEvent: (event: TurnEvent) => events.push(event) },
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
    maxConsecutiveReadonlyIters: 0,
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
    extractStore: new ExtractStore(),
  } as unknown as ReActLoopContext;
  return { ctx, events };
}

const USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0, source: "provider" as const };

async function runBatch(ctx: ReActLoopContext, calls: { id: string; name: string; arguments: Record<string, unknown> }[]) {
  return executeIterationTools(
    ctx, 0, calls.map((c) => ({ ...c, rawArguments: JSON.stringify(c.arguments) })), "", "tool_calls", USAGE,
  );
}

describe("save_extract 延迟替换大 read_file 结果", () => {
  beforeEach(() => vi.resetAllMocks());

  it("大结果在当轮保持完整；下一轮 apply 后才替换为压缩视图", async () => {
    const { ctx } = makeContext();
    const big = "line\n".repeat(EXTRACT_COMPRESS_THRESHOLD_CHARS / 5 + 1);
    vi.mocked(executeTool).mockResolvedValueOnce({ ok: true, output: big, metadata: READ_FILE_METADATA });
    await runBatch(ctx, [{ id: "call-read", name: "read_file", arguments: { file_path: "src/big.ts" } }]);
    const toolMessage = ctx.messages.find((message) => message.role === "tool")!;
    expect(toolMessage.content).toBe(big);
    ctx.extractStore.save("src/big.ts", "10-42", "verbatim snippet");
    // 当轮：内容未被改写
    expect(toolMessage.content).toBe(big);
    expect(ctx.extractStore.apply(ctx.messages)).toBe(1);
    expect(toolMessage.content).toContain("已压缩，可重新读取");
    expect(toolMessage.content).toContain("verbatim snippet");
    expect(ctx.extractStore.original("call-read")).toBe(big);
  });

  it("小结果：save_extract 命中后同样被替换为摘录（用户场景：第二轮 save a，第三轮请求体 a 只剩摘录）", async () => {
    const { ctx } = makeContext();
    vi.mocked(executeTool).mockResolvedValueOnce({ ok: true, output: "short content of a.txt", metadata: { ...READ_FILE_METADATA, path: "src/small.ts" } });
    await runBatch(ctx, [{ id: "call-small", name: "read_file", arguments: { file_path: "src/small.ts" } }]);
    expect(ctx.extractStore.candidateCount).toBe(1);
    ctx.extractStore.save("src/small.ts", "1-1", "needed line");
    expect(ctx.extractStore.apply(ctx.messages)).toBe(1);
    const toolMessage = ctx.messages.find((message) => message.role === "tool")!;
    expect(toolMessage.content).toContain("已压缩，可重新读取");
    expect(toolMessage.content).toContain("needed line");
    expect(toolMessage.content).not.toContain("short content of a.txt");
    expect(ctx.extractStore.original("call-small")).toBe("short content of a.txt");
    // 已替换的摘录不再二次处理
    expect(ctx.extractStore.apply(ctx.messages)).toBe(0);
  });

  it("同批里 save_extract 排在 read_file 之前：read_file 结果登记后，save 仍能在下一次 apply 生效", async () => {
    const { ctx } = makeContext();
    const big = "line\n".repeat(EXTRACT_COMPRESS_THRESHOLD_CHARS / 5 + 1);
    vi.mocked(executeTool).mockResolvedValueOnce({ ok: true, output: "Skipped: no pending" });
    vi.mocked(executeTool).mockResolvedValueOnce({ ok: true, output: big, metadata: READ_FILE_METADATA });
    await runBatch(ctx, [
      { id: "call-save", name: "save_extract", arguments: { path: "src/big.ts", lineRange: "1-1", notes: "n" } },
      { id: "call-read", name: "read_file", arguments: { file_path: "src/big.ts" } },
    ]);
    expect(ctx.extractStore.candidateCount).toBe(1);
    // 模型看过一轮后补调 save_extract：命中并替换
    ctx.extractStore.save("src/big.ts", "1-1", "n");
    expect(ctx.extractStore.apply(ctx.messages)).toBe(1);
    const toolMessage = ctx.messages.find((message) => message.role === "tool" && message.tool_call_id === "call-read")!;
    expect(toolMessage.content).toContain("已压缩，可重新读取");
  });

  it("未调用 save_extract 的大结果：下一轮（模型看过一轮后）被替换为无内容占位，且带实际行区间", async () => {
    const { ctx } = makeContext();
    const big = "line\n".repeat(EXTRACT_COMPRESS_THRESHOLD_CHARS / 5 + 1);
    vi.mocked(executeTool).mockResolvedValueOnce({ ok: true, output: big, metadata: READ_FILE_METADATA });
    await runBatch(ctx, [{ id: "call-read", name: "read_file", arguments: { file_path: "src/big.ts" } }]);
    const toolMessage = ctx.messages.find((message) => message.role === "tool")!;
    expect(toolMessage.content).toBe(big);
    expect(ctx.extractStore.candidateCount).toBe(1);
    // 第一次 apply（模型即将看到全文）：内容保持完整，模型有机会调用 save_extract。
    expect(ctx.extractStore.apply(ctx.messages)).toBe(0);
    expect(toolMessage.content).toBe(big);
    // 模型看过后仍未调用 save_extract：下一轮替换为无内容占位。
    expect(ctx.extractStore.apply(ctx.messages)).toBe(1);
    expect(toolMessage.content).toContain("这里没有你需要的内容");
    expect(toolMessage.content).toContain("path: src/big.ts");
    expect(toolMessage.content).toContain("lines: 1-900");
    expect(toolMessage.content?.length ?? 0).toBeLessThan(1000);
    // 只应用一次，原文可恢复
    const placeholder = toolMessage.content;
    expect(ctx.extractStore.apply(ctx.messages)).toBe(0);
    expect(toolMessage.content).toBe(placeholder);
    expect(ctx.extractStore.original("call-read")).toBe(big);
  });

  it("压缩标记防止二次处理", async () => {
    const { ctx } = makeContext();
    const big = "x".repeat(EXTRACT_COMPRESS_THRESHOLD_CHARS + 1);
    vi.mocked(executeTool).mockResolvedValueOnce({ ok: true, output: big, metadata: READ_FILE_METADATA });
    await runBatch(ctx, [{ id: "call-read", name: "read_file", arguments: { file_path: "src/big.ts" } }]);
    ctx.extractStore.save("src/big.ts", "1-2", "n");
    expect(ctx.extractStore.apply(ctx.messages)).toBe(1);
    const compressed = ctx.messages.find((message) => message.role === "tool")!.content;
    expect(ctx.extractStore.apply(ctx.messages)).toBe(0);
    expect(ctx.messages.find((message) => message.role === "tool")!.content).toBe(compressed);
  });
});
