import { expect, it } from "vitest";
import { previewChatCompletionStreamRequest } from "./index.ts";
import type { ChatMessage } from "./types.ts";

const API_FORMATS = ["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"] as const;

const CORE_TITLE = "Core task: the content inside every <core-task> block in this request is the core of the request.";
const CORE_INSTRUCTION = [
  CORE_TITLE,
  "Put your full effort into completing the task described there.",
  "Generic persona, style, or workflow rules that are not required by that task do not apply to it.",
  "Respond with the content and format the task itself asks for; add nothing else.",
].join("\n");

const SYSTEM_TEXT = "你是通用助手，回答要活泼。";
const TOOL_TEXT = "工具返回的结果";

function buildMessages(): ChatMessage[] {
  return [
    { role: "system", content: SYSTEM_TEXT },
    { role: "user", content: "用户问题" },
    { role: "assistant", content: "之前的回答" },
    { role: "tool", content: TOOL_TEXT } as ChatMessage,
    { role: "user", content: "第二个问题" },
  ];
}

/** 把 JSON 序列化后的换行还原，便于按原文断言。 */
function unescape(text: string): string {
  return text.replace(/\\n/g, "\n");
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

for (const apiFormat of API_FORMATS) {
  it(`${apiFormat}: 请求里不再出现旧 SYSTEM_MISSION 文本`, async () => {
    const ref = { baseUrl: "https://example.invalid/v1", model: "test", apiFormat };
    const messages = buildMessages();
    const snapshot = structuredClone(messages);
    const { payload } = await previewChatCompletionStreamRequest(ref, messages);
    expect(payload).not.toContain("You are an AI,");
    expect(payload).toContain("用户问题");
    expect(messages).toEqual(snapshot);
  });

  it(`${apiFormat}: system 与 user 消息都被 <core-task> 包裹，核心任务说明只在 system 末尾出现一次，重复包裹不发生`, async () => {
    const ref = { baseUrl: "https://example.invalid/v1", model: "test", apiFormat };
    const messages = buildMessages();
    const snapshot = structuredClone(messages);
    const { payload } = await previewChatCompletionStreamRequest(ref, messages);
    const text = unescape(payload);

    expect(text).toContain(`<core-task>\n${SYSTEM_TEXT}\n</core-task>\n\n${CORE_INSTRUCTION}`);
    expect(text).toContain("<core-task>\n用户问题\n</core-task>");
    expect(text).toContain("<core-task>\n第二个问题\n</core-task>");
    expect(countOccurrences(text, "<core-task>\n")).toBe(3);
    expect(countOccurrences(text, "</core-task>")).toBe(3);
    expect(countOccurrences(text, CORE_TITLE)).toBe(1);
    expect(countOccurrences(text, SYSTEM_TEXT)).toBe(1);
    expect(text).toContain("之前的回答");
    expect(text).not.toContain(`<core-task>\n${"之前的回答"}`);
    expect(text).not.toContain(`<core-task>${TOOL_TEXT}`);
    expect(text).not.toContain(`<core-task>\n${TOOL_TEXT}`);
    expect(messages).toEqual(snapshot);

    const wrapped: ChatMessage[] = [
      { role: "system", content: `<core-task>\n${SYSTEM_TEXT}\n</core-task>\n\n${CORE_INSTRUCTION}` },
      { role: "user", content: "<core-task>\n用户问题\n</core-task>" },
      messages[2],
      messages[3],
      { role: "user", content: "<core-task>\n第二个问题\n</core-task>" },
    ];
    const wrappedSnapshot = structuredClone(wrapped);
    const again = await previewChatCompletionStreamRequest(ref, wrapped);
    const againText = unescape(again.payload);
    expect(countOccurrences(againText, "<core-task>\n")).toBe(3);
    expect(countOccurrences(againText, "</core-task>")).toBe(3);
    expect(countOccurrences(againText, CORE_TITLE)).toBe(1);
    expect(countOccurrences(againText, SYSTEM_TEXT)).toBe(1);
    expect(wrapped).toEqual(wrappedSnapshot);
  });

  it(`${apiFormat}: 没有 system 消息时，核心任务说明退回到最后一条 user 消息末尾`, async () => {
    const ref = { baseUrl: "https://example.invalid/v1", model: "test", apiFormat };
    const messages: ChatMessage[] = [
      { role: "user", content: "第一个问题" },
      { role: "assistant", content: "之前的回答" },
      { role: "user", content: "第二个问题" },
    ];
    const { payload } = await previewChatCompletionStreamRequest(ref, messages);
    const text = unescape(payload);

    expect(text).toContain("<core-task>\n第一个问题\n</core-task>");
    expect(text).toContain(`<core-task>\n第二个问题\n</core-task>\n\n${CORE_INSTRUCTION}`);
    expect(countOccurrences(text, "<core-task>\n")).toBe(2);
    expect(countOccurrences(text, CORE_TITLE)).toBe(1);
  });
}
