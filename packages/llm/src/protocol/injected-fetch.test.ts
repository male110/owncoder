import { expect, test, vi } from "vitest";
import { chatCompletion, chatCompletionStream, setLlmFetch } from "../index.ts";

test("普通对话和流式对话共用注入的请求函数", async () => {
  const ref = { baseUrl: "http://127.0.0.1:1/v1", model: "test", apiKey: "test" };
  const messages = [{ role: "user" as const, content: "你好" }];
  const transport = vi.fn(async (_url: string, init: RequestInit) => {
    if (JSON.parse(String(init.body)).stream) {
      return new Response('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n', {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return Response.json({ choices: [{ message: { role: "assistant", content: "你好" } }] });
  });
  setLlmFetch(transport);
  try {
    await chatCompletion(ref, messages);
    const onDelta = vi.fn();
    await chatCompletionStream(ref, messages, { onDelta });
    expect(onDelta).toHaveBeenCalledWith("你好");
    expect(transport).toHaveBeenCalledTimes(2);
  } finally {
    setLlmFetch(undefined);
  }
});
