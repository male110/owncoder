import { describe, it, expect } from "vitest";
import type { ChatMessage } from "@owncoder/llm";
import { fitMessagesToRequestBody, REQUEST_BODY_SOFT_LIMIT_BYTES } from "../react-llm-call.ts";

const bytes = (messages: ChatMessage[]) => new TextEncoder().encode(JSON.stringify({ messages })).length;

describe("fitMessagesToRequestBody", () => {
  it("未超限时原样返回", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "hi" }, { role: "tool", tool_call_id: "c1", content: "x".repeat(50_000) }];
    const out = fitMessagesToRequestBody(messages, undefined, REQUEST_BODY_SOFT_LIMIT_BYTES);
    expect(out.messages).toBe(messages);
    expect(out.truncatedToolOutputs).toBe(0);
  });

  it("按 UTF-8 JSON 序列化字节适配转义和多字节文本", () => {
    const content = '\\\\"\n😀é'.repeat(100_000);
    const messages: ChatMessage[] = [{ role: "system", content: "keep" }, { role: "tool", tool_call_id: "big", content }];
    const out = fitMessagesToRequestBody(messages, undefined, 32_000);
    expect(bytes(out.messages)).toBeLessThanOrEqual(32_000);
    expect(out.messages[0]!.content).toBe("keep");
    expect(out.truncatedToolOutputs).toBeGreaterThan(0);
  });

  it("超大工具输出被截断到上限内且结构保留", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "tool", tool_call_id: "c1", name: "bash", content: "a".repeat(6_000_000) },
      { role: "tool", tool_call_id: "c2", name: "read_file", content: "b".repeat(1_000) },
    ];
    const out = fitMessagesToRequestBody(messages, undefined, 1024 * 1024);
    expect(bytes(out.messages)).toBeLessThanOrEqual(1024 * 1024);
    expect(out.truncatedToolOutputs).toBeGreaterThanOrEqual(1);
    const tool = out.messages[2]!;
    expect(tool.role).toBe("tool");
    expect(tool.tool_call_id).toBe("c1");
    expect((tool.content as string).length).toBeLessThan(6_000_000);
    expect((tool.content as string).startsWith("aaa")).toBe(true);
    expect((tool.content as string).endsWith("aaa")).toBe(true);
    // 小工具结果不动，原数组不被修改
    expect(out.messages[3]!.content).toBe("b".repeat(1_000));
    expect(messages[2]!.content).toBe("a".repeat(6_000_000));
  });

  it("工具输出裁不动时移除附件，旧 user 先于最近 user", () => {
    const big = `data:image/png;base64,${"A".repeat(3_000_000)}`;
    const messages: ChatMessage[] = [
      { role: "user", content: "old", attachments: [{ name: "o.png", mimeType: "image/png", url: big }] },
      { role: "user", content: "new", attachments: [{ name: "n.png", mimeType: "image/png", url: big }, { name: "n2.png", mimeType: "image/png", url: big }] },
    ];
    const out = fitMessagesToRequestBody(messages, undefined, 4_000_000);
    expect(bytes(out.messages)).toBeLessThanOrEqual(4_000_000);
    expect(out.droppedAttachments).toBe(3);
    expect(out.messages[0]!.attachments).toBeUndefined();
    expect(out.messages[1]!.attachments).toBeUndefined();
    expect(out.messages[1]!.content).toContain("2 个附件因请求体超限未发送");
    expect(messages[1]!.attachments).toHaveLength(2);
  });

  it("只裁旧附件即可达标时保留最近附件", () => {
    const big = `data:image/png;base64,${"A".repeat(3_000_000)}`;
    const messages: ChatMessage[] = [
      { role: "user", content: "old", attachments: [{ name: "o.png", mimeType: "image/png", url: big }] },
      { role: "user", content: "new", attachments: [{ name: "n.png", mimeType: "image/png", url: big }] },
    ];
    const out = fitMessagesToRequestBody(messages, undefined, 4_000_000);
    expect(out.droppedAttachments).toBe(1);
    expect(out.messages[1]!.attachments).toHaveLength(1);
  });
});
