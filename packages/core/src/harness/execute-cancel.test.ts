import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeEventLog } from "@owncoder/llm";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { executeTool, type ToolContext } from "./execute.ts";


vi.mock("@owncoder/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("@owncoder/llm")>(),
  writeEventLog: vi.fn(),
}));

function makeContext(signal: AbortSignal, extra: Partial<ToolContext>): ToolContext {
  return {
    workspaceRoot: process.cwd(), mode: "agent", workflow: BUILTIN_WORKFLOW, signal,
    index: { status: () => ({ kind: "disabled" }) } as unknown as ToolContext["index"],
    readSet: new Set(), maxOutputChars: 24_000, bashMaxChars: 10_000,
    ...extra,
  };
}

describe("工具统一出口取消", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([true, false])("提问中止不记工具异常，宿主拒绝=%s", async (rejectOnAbort) => {
    const controller = new AbortController();
    let signalInHost: AbortSignal | undefined;
    const askUser = vi.fn<NonNullable<ToolContext["askUser"]>>(({ signal }) => {
      signalInHost = signal;
      return new Promise((resolve, reject) => {
        signal!.addEventListener("abort", () => {
          if (rejectOnAbort) reject(signal!.reason);
          else resolve("迟到的回答");
        }, { once: true });
      });
    });
    const ctx = makeContext(controller.signal, { askUser, askUserTurnCache: new Map<string, string>() });
    const call = {
      id: "ask-1", name: "ask_user", arguments: { question: "继续吗？", allowFreeText: true },
      rawArguments: '{"question":"继续吗？","allowFreeText":true}',
    };

    const pending = executeTool(ctx, call);
    expect(signalInHost).toBe(controller.signal);
    controller.abort(new Error("用户停止"));
    await expect(pending).resolves.toMatchObject({ ok: false, output: "Error: 操作已停止" });

    expect(ctx.askUserTurnCache?.size).toBe(0);
    expect(writeEventLog).not.toHaveBeenCalledWith(expect.objectContaining({ category: "tool_error" }));
  });

  it("终端开始事件中取消时结清同一条目，不执行读取", async () => {
    const controller = new AbortController();
    const onTerminal = vi.fn<NonNullable<ToolContext["onTerminal"]>>((entry) => {
      if (entry.status === "running") controller.abort();
    });
    const ctx = makeContext(controller.signal, { onTerminal });

    await expect(executeTool(ctx, {
      id: "read-1", name: "read_file", arguments: { file_path: "unused.txt" }, rawArguments: "{}",
    })).resolves.toMatchObject({ ok: false, output: "Error: 操作已停止" });
    expect(onTerminal.mock.calls).toMatchObject([
      [{ id: "tool-read-1", status: "running" }],
      [{ id: "tool-read-1", status: "error", stderr: "Error: 操作已停止" }],
    ]);
    expect(writeEventLog).not.toHaveBeenCalled();
  });
});
