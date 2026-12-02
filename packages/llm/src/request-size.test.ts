import { afterEach, describe, expect, it, vi } from "vitest";

import { chatCompletion, chatCompletionStream, type ModelRef } from "./index.ts";
import type { ChatMessage } from "./types.ts";

const ref: ModelRef = {
  baseUrl: "https://gateway.example.com/v1",
  model: "ling-3.1-flash",
  apiKey: "sk-test",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("request body size precheck", () => {
  it("chatCompletion：超过 16MB 上限的请求体在发送前直接拒绝，不发起 fetch", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("fetch should not be called");
    });
    vi.stubGlobal("fetch", fetchMock);

    const huge: ChatMessage[] = [
      { role: "user", content: "x".repeat(16 * 1024 * 1024) },
    ];

    await expect(chatCompletion(ref, huge)).rejects.toThrow(/LLM HTTP 413/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("chatCompletionStream：超过 16MB 上限的请求体在发送前直接拒绝，不发起 fetch", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("fetch should not be called");
    });
    vi.stubGlobal("fetch", fetchMock);

    const huge: ChatMessage[] = [
      { role: "user", content: "x".repeat(16 * 1024 * 1024) },
    ];

    await expect(chatCompletionStream(ref, huge)).rejects.toThrow(/LLM HTTP 413/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
