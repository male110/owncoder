import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultReactSteps } from "@owncoder/settings";
import { chatCompletionStream } from "@owncoder/llm";
import { executeTool } from "../execute.ts";
import { runReActLoop } from "./react.ts";
import { clearGuardedReplaySessions } from "../decision-replay-store.ts";
import type { ReActLoopArgs } from "./types.ts";

vi.mock("@owncoder/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("@owncoder/llm")>(),
  chatCompletionStream: vi.fn(),
  writeEventLog: vi.fn(),
}));
vi.mock("../execute.ts", () => ({ executeTool: vi.fn() }));

function response(content: string, toolCalls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>) {
  return {
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    choices: [{ message: { role: "assistant" as const, content, ...(toolCalls ? { tool_calls: toolCalls } : {}) }, finish_reason: toolCalls ? "tool_calls" : "stop" }],
  } as Awaited<ReturnType<typeof chatCompletionStream>>;
}

function args(overrides: { exploreLoop?: boolean; allowedTools?: string[]; signal?: AbortSignal; maxIter?: number; toolsFinal?: ReActLoopArgs["toolsFinal"] } = {}): ReActLoopArgs {
  const { maxIter = 4, toolsFinal, ...opts } = overrides;
  return {
    opts: { mode: "agent", sessionId: "text-fallback", userMessage: "Read the file and report findings", ...opts },
    model: { model: "test-model" },
    messages: [{ role: "user", content: "Read the file and report findings" }],
    history: [{ role: "user", content: "Read the file and report findings" }],
    toolsFinal: toolsFinal ?? [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } } }],
    toolCtx: { workspaceRoot: mkdtempSync(join(tmpdir(), "text-fallback-")) },
    maxIter,
    stageId: "react",
    reasoningTrace: { steps: [] },
    memory: { addToolOutput: vi.fn() },
    tracer: { startSpan: vi.fn(), endSpan: vi.fn(), recordTokenUsage: vi.fn(), addEvent: vi.fn(), recordError: vi.fn() },
    plan: null,
    correctionCount: 0,
    reactSteps: defaultReactSteps().map((step) => ({ ...step, enabled: !["git_snapshot", "auto_fix"].includes(step.id) })),
  } as unknown as ReActLoopArgs;
}

const textCall = '<tool_call name="read_file">{"file_path":"src/main.ts"}</tool_call>';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(chatCompletionStream).mockReset();
  clearGuardedReplaySessions();
  vi.mocked(executeTool).mockResolvedValue({ ok: true, output: "file contents" });
});

describe("ReAct 文本工具兜底", () => {
  it("首轮文字引导后通过原有文本解析器执行工具", async () => {
    vi.mocked(chatCompletionStream)
      .mockResolvedValueOnce(response("I should inspect the file first."))
      .mockResolvedValueOnce(response(textCall))
      .mockResolvedValueOnce(response("Searched\n- src/main.ts\nFindings\n- file contents\nGaps\n- None"));
    const input = args({ exploreLoop: true });
    const result = await runReActLoop(input);
    expect(executeTool).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(chatCompletionStream).mock.calls[1])).toContain("required parameters: file_path");
    expect(result.lastAssistant).toContain("file contents");
    expect(vi.mocked(chatCompletionStream).mock.calls[1]?.[2]?.tools).toHaveLength(1);
  });

  it("任务驱动的待执行文本也能经协议引导恢复工具调用", async () => {
    vi.mocked(chatCompletionStream).mockResolvedValueOnce(response("I will read the file next."))
      .mockResolvedValueOnce(response(textCall))
      .mockResolvedValueOnce(response("Done"));
    const input = args();
    input.opts.activeTasks = [{ id: "t1", title: "Read file", status: "pending", kind: "implementation", dependsOn: [] }] as unknown as ReActLoopArgs["opts"]["activeTasks"];
    const result = await runReActLoop(input);
    expect(executeTool).toHaveBeenCalled();
    expect(result.lastAssistant).toContain("Done");
  });

  it("任务驱动连续规划文本不会被当作已完成任务", async () => {
    vi.mocked(chatCompletionStream).mockResolvedValueOnce(response("I will read the file next."))
      .mockResolvedValueOnce(response("Still planning."))
      .mockResolvedValueOnce(response("Done."));
    const input = args();
    input.opts.activeTasks = [{ id: "t1", title: "Read file", status: "pending", kind: "implementation", dependsOn: [] }] as unknown as ReActLoopArgs["opts"]["activeTasks"];
    const result = await runReActLoop(input);
    expect(chatCompletionStream).toHaveBeenCalledTimes(3);
    expect(result.blocked).toBe(true);
    expect(result.lastAssistant).toContain("Done.");
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("连续文本引导次数有限，无证据时只作一次无工具部分总结", async () => {
    vi.mocked(chatCompletionStream)
      .mockResolvedValueOnce(response("I will search."))
      .mockResolvedValueOnce(response("Still planning."))
      .mockResolvedValueOnce(response("Done."))
      .mockResolvedValueOnce(response("Searched\n- No tools or search executed.\nFindings\n- No verified findings.\nGaps\n- Investigation not performed."));
    const result = await runReActLoop(args({ exploreLoop: true }));
    expect(chatCompletionStream).toHaveBeenCalledTimes(4);
    expect(vi.mocked(chatCompletionStream).mock.calls[3]?.[2]?.tools).toEqual([]);
    expect(executeTool).not.toHaveBeenCalled();
    expect(result.blocked).toBe(true);
    expect(result.lastAssistant).toMatch(/^\[Explore partial result/);
    expect(result.lastAssistant).toContain("Gaps");
  });

  it("总结失败时输出确定性无证据报告", async () => {
    vi.mocked(chatCompletionStream).mockResolvedValueOnce(response("I will search."))
      .mockRejectedValueOnce(new Error("offline"));
    const result = await runReActLoop(args({ exploreLoop: true, maxIter: 1 }));
    expect(result.lastAssistant).toContain("No verified findings");
    expect(result.lastAssistant).toContain("Searched");
    expect(result.lastAssistant).toContain("Gaps");
  });

  it("拒绝无证据的虚构总结", async () => {
    vi.mocked(chatCompletionStream).mockResolvedValueOnce(response("I will search."))
      .mockResolvedValueOnce(response("Searched\n- I read the repository.\nFindings\n- No verified findings.\nGaps\n- No tools were used."));
    const result = await runReActLoop(args({ exploreLoop: true, maxIter: 1 }));
    expect(result.lastAssistant).toContain("None (no tool calls were executed)");
    expect(result.lastAssistant).not.toContain("I read the repository");
  });

  it("不引导无权限工具，也不把无证据文本判成功", async () => {
    vi.mocked(chatCompletionStream).mockResolvedValueOnce(response("I will search."))
      .mockResolvedValueOnce(response("not a report"));
    const result = await runReActLoop(args({ exploreLoop: true, allowedTools: [] }));
    expect(result.blocked).toBe(true);
    expect(executeTool).not.toHaveBeenCalled();
    expect(vi.mocked(chatCompletionStream).mock.calls[1]?.[2]?.tools).toEqual([]);
  });

  it("取消时不做额外总结", async () => {
    const controller = new AbortController();
    vi.mocked(chatCompletionStream).mockImplementationOnce(async () => {
      controller.abort();
      return response("I will search.");
    });
    const result = await runReActLoop(args({ exploreLoop: true, signal: controller.signal }));
    expect(result.aborted).toBe(true);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
  });

  it("原生调用及正常纯文本答复不受影响", async () => {
    vi.mocked(chatCompletionStream).mockResolvedValueOnce(response("", [{ id: "native-1", type: "function", function: { name: "read_file", arguments: '{"file_path":"src/main.ts"}' } }]))
      .mockResolvedValueOnce(response("Done"));
    const native = await runReActLoop(args());
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(native.lastAssistant).toBe("Done");
    vi.mocked(chatCompletionStream).mockResolvedValueOnce(response("Hello."));
    const plain = await runReActLoop(args());
    expect(plain.lastAssistant).toBe("Hello.");
  });
});
