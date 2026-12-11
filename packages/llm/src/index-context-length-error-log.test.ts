import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "./types.ts";
import {
  chatCompletion,
  chatCompletionStream,
  getLlmLogDir,
  initLlmLogger,
  isContextLengthExceededError,
  setFileLogEnabled,
} from "./index.ts";

const CONTEXT_ERROR_BODY = JSON.stringify({
  error: {
    code: "context_length_exceeded",
    message: "Prompt exceeds max length",
    param: null,
    type: "context_length_exceeded",
  },
});

const ref = {
  baseUrl: "http://127.0.0.1:9/v1",
  model: "test-model",
  apiKey: "sk-test",
};

const messages: ChatMessage[] = [
  { role: "system", content: "a".repeat(400) },
  { role: "user", content: "b".repeat(1200) },
];

async function readErrorLog(): Promise<string | null> {
  const dir = getLlmLogDir();
  if (!dir) return null;
  // 写入是 fire-and-forget，轮询等待落盘
  for (let i = 0; i < 50; i++) {
    try {
      return await readFile(join(dir, "llm-error.log"), "utf8");
    } catch {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  return null;
}

describe("context_length_exceeded 独立 error 日志", () => {
  let workspace: string;

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "llm-error-log-"));
    setFileLogEnabled(false);
    initLlmLogger(workspace);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(workspace, { recursive: true, force: true });
  });

  it("isContextLengthExceededError 仅匹配 400/413 的上下文超限错误", () => {
    expect(isContextLengthExceededError(400, CONTEXT_ERROR_BODY)).toBe(true);
    expect(isContextLengthExceededError(400, '{"error":{"message":"prompt is too long"}}')).toBe(true);
    expect(isContextLengthExceededError(400, '{"error":{"message":"bad parameter foo"}}')).toBe(false);
    expect(isContextLengthExceededError(500, CONTEXT_ERROR_BODY)).toBe(false);
    expect(isContextLengthExceededError(401, CONTEXT_ERROR_BODY)).toBe(false);
  });

  it("非流式 400 context_length_exceeded 写入 llm-error.log（含来源、错误码、prompt 长度、model）", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(CONTEXT_ERROR_BODY, { status: 400 })),
    );

    await expect(
      chatCompletion(ref, messages, { purpose: "react_compact#s1", taskId: "task-1", maxRetries: 0 }),
    ).rejects.toThrow(/LLM HTTP 400/);

    const log = await readErrorLog();
    expect(log).not.toBeNull();
    expect(log).toContain("ERROR");
    expect(log).toContain("context_length_exceeded");
    expect(log).toContain("Prompt exceeds max length");
    expect(log).toContain("purpose       : react_compact#s1");
    expect(log).toContain("taskId        : task-1");
    expect(log).toContain("model         : test-model");
    expect(log).toContain("prompt_chars  : 1600");
    expect(log).toContain("prompt_tokens : ~400");
    expect(log).toContain("messages      : 2 (system=1/400chars, user=1/1200chars)");
    expect(log).toContain("streaming     : false");
  });

  it("流式 400 context_length_exceeded 同样写入 llm-error.log", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(CONTEXT_ERROR_BODY, { status: 400 })),
    );

    await expect(
      chatCompletionStream(ref, messages, { purpose: "react_loop#stage#0", maxRetries: 0 }),
    ).rejects.toThrow(/LLM HTTP 400/);

    const log = await readErrorLog();
    expect(log).not.toBeNull();
    expect(log).toContain("purpose       : react_loop#stage#0");
    expect(log).toContain("streaming     : true");
    expect(log).toContain("taskId        : (none)");
  });

  it("普通 LLM 错误不会写入 llm-error.log", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"error":{"message":"bad parameter"}}', { status: 400 })),
    );

    await expect(
      chatCompletion(ref, messages, { purpose: "react_loop#stage#0", maxRetries: 0 }),
    ).rejects.toThrow(/LLM HTTP 400/);

    // 给 fire-and-forget 写入留出时间，确认文件始终不存在
    await new Promise((r) => setTimeout(r, 100));
    const dir = getLlmLogDir()!;
    await expect(stat(join(dir, "llm-error.log"))).rejects.toThrow();
  });

  it("未传 purpose 时来源记为 unknown，日志文件不受 fileLogEnabled 影响", async () => {
    const dir = getLlmLogDir()!;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(CONTEXT_ERROR_BODY, { status: 400 })),
    );

    await expect(chatCompletion(ref, messages, { maxRetries: 0 })).rejects.toThrow(/LLM HTTP 400/);

    const log = await readErrorLog();
    expect(log).toContain("purpose       : unknown");
    // 普通日志受 fileLogEnabled=false 控制不生成，error 日志独立生成
    await expect(stat(join(dir, "llm-error.log"))).resolves.toBeDefined();
    const { readdir } = await import("node:fs/promises");
    const files = await readdir(dir);
    expect(files).toEqual(["llm-error.log"]);
  });
});

