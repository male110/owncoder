import { describe, expect, it } from "vitest";
import { anthropicMessagesCodec, googleGeminiCodec, openaiChatCodec, openaiResponsesCodec } from "./index.js";
import type { ProtocolCodec } from "./types.js";
import type { ChatAttachment } from "../types.js";

const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const image = { name: "pixel.png", mimeType: "image/png", url: `data:image/png;base64,${data}` };

async function encode(codec: ProtocolCodec, content: string, attachments: ChatAttachment[]) {
  const body = await codec.encodeRequest({
    model: "test", stream: true, messages: [{ role: "user", content, attachments }],
  });
  return JSON.parse(JSON.stringify(body));
}

const openai = [
  { name: "Chat", codec: openaiChatCodec, key: "messages", block: (url: string) => ({ type: "image_url", image_url: { url } }) },
  { name: "Responses", codec: openaiResponsesCodec, key: "input", block: (url: string) => ({ type: "input_image", image_url: url, detail: "auto" }) },
];

describe.each(openai)("OpenAI $name", ({ codec, key, block }) => {
  it("同时保留文本、内联图片、远程图片和普通文件", async () => {
    const remote = "https://example.org/a.png";
    const file = { name: "a.txt", mimeType: "text/plain", url: "https://example.org/a.txt" };
    const body = await encode(codec, "看图", [image, { ...image, url: remote }, file]);
    expect(body[key][0].content).toEqual([
      expect.objectContaining({ text: "看图" }), block(image.url), block(remote),
      expect.objectContaining({ text: expect.stringContaining(file.url) }),
    ]);
  });

  it("本地路径及无效内联数据不作为图片，也不把载荷写入文本", async () => {
    const body = await encode(codec, "", [
      ...["file:///a.png", "data:text/plain;base64,YWJj", "data:image/png;base64,!!!!", "data:image/png;base64,"].map(url => ({ ...image, url })),
      { ...image, mimeType: "text/plain" },
    ]);
    const parts = body[key][0].content;
    expect(parts).toHaveLength(5);
    for (const part of parts) expect(part.text).toContain(image.name);
    expect(JSON.stringify(parts)).not.toContain("base64,");
  });
});

it.each(["", "描述图片"])("四种协议的图片字段与前缀：文本为‘%s’", async text => {
  for (const { codec, key, block } of openai) {
    const body = await encode(codec, text, [image]);
    expect(body[key][0].content).toContainEqual(block(image.url));
    expect(JSON.stringify(body).split(data)).toHaveLength(2);
  }
  const anthropic = await encode(anthropicMessagesCodec, text, [image]);
  expect(anthropic.messages[0].content).toContainEqual({
    type: "image", source: { type: "base64", media_type: image.mimeType, data },
  });
  const gemini = await encode(googleGeminiCodec, text, [image]);
  expect(gemini.contents[0].parts).toContainEqual({ inlineData: { mimeType: image.mimeType, data } });
  for (const body of [anthropic, gemini]) {
    expect(JSON.stringify(body).split(data)).toHaveLength(2);
    if (text) expect(JSON.stringify(body)).toContain(text);
  }
});
