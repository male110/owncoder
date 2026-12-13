import { describe, expect, it } from "vitest";
import {
  ExtractStore,
  EXTRACT_COMPRESS_THRESHOLD_CHARS,
  renderCompressedExtract,
  renderUnsavedExtract,
} from "./extract-store.ts";

function largeOutput(seed = "x"): string {
  return seed.repeat(EXTRACT_COMPRESS_THRESHOLD_CHARS + 1);
}

describe("ExtractStore（save_extract 摘录压缩）", () => {
  it("小结果：save_extract 命中后同样替换为摘录，未保存时保持原样", () => {
    const store = new ExtractStore();
    const small = "1| const a = 1;\n2| const b = 2;";
    store.registerCandidate("call-small", "src/a.ts", small, "1-2");
    expect(store.candidateCount).toBe(1);
    const messages = [{ role: "tool", tool_call_id: "call-small", content: small }];
    // 未保存：多次 apply 都保持原样，不会被自动替换为无内容占位
    expect(store.apply(messages)).toBe(0);
    expect(store.apply(messages)).toBe(0);
    expect(messages[0]!.content).toBe(small);
    expect(store.candidateCount).toBe(1);
    // save 命中：下一次 apply 替换为摘录
    expect(store.save("src/a.ts", "1-1", "1| const a = 1;")).toEqual({ toolCallId: "call-small" });
    expect(store.apply(messages)).toBe(1);
    expect(messages[0]!.content).toContain("已压缩，可重新读取");
    expect(messages[0]!.content).toContain("1| const a = 1;");
    expect(store.original("call-small")).toBe(small);
  });

  it("替换推迟到 apply：登记后内容不变，apply 后为压缩视图且原文可恢复", () => {
    const store = new ExtractStore();
    const big = largeOutput();
    store.registerCandidate("call-big", "src/big.ts", big, "1-900");
    expect(store.save("src/big.ts", "10-42", "10| const a = 1;")).toEqual({ toolCallId: "call-big" });
    const messages = [{ role: "tool", tool_call_id: "call-big", content: big }];
    // 登记后、下一轮开始前：模型当轮仍看到完整内容。
    expect(messages[0]!.content).toBe(big);
    expect(store.apply(messages)).toBe(1);
    expect(messages[0]!.content).toContain("已压缩，可重新读取");
    expect(messages[0]!.content).toContain("path: src/big.ts");
    expect(messages[0]!.content).toContain("lines: 10-42");
    expect(messages[0]!.content).toContain("10| const a = 1;");
    expect(store.original("call-big")).toBe(big);
  });

  it("未调用 save_extract 的大结果：模型看过一轮后被替换为无内容占位，只应用一次，原文可恢复", () => {
    const store = new ExtractStore();
    const big = largeOutput("z");
    store.registerCandidate("call-big", "src/big.ts", big, "1-900");
    const messages = [{ role: "tool", tool_call_id: "call-big", content: big }];
    // 第一次 apply（模型即将第一次看到全文）：保持完整内容。
    expect(store.apply(messages)).toBe(0);
    expect(messages[0]!.content).toBe(big);
    // 模型看过之后仍未调用 save_extract：下一轮替换为无内容占位。
    expect(store.apply(messages)).toBe(1);
    const placeholder = messages[0]!.content;
    expect(placeholder).toContain("这里没有你需要的内容");
    expect(placeholder).toContain("没有调用 save_extract");
    expect(placeholder).toContain("path: src/big.ts");
    expect(placeholder).toContain("lines: 1-900");
    expect(placeholder).toContain("read_file");
    expect(placeholder.length).toBeLessThan(1000);
    // 只应用一次
    expect(store.apply(messages)).toBe(0);
    expect(messages[0]!.content).toBe(placeholder);
    expect(store.candidateCount).toBe(0);
    // 原文可恢复
    expect(store.original("call-big")).toBe(big);
  });

  it("已应用的摘录不二次处理：再次 apply 返回 0 且内容不变", () => {
    const store = new ExtractStore();
    const big = largeOutput("y");
    store.registerCandidate("call-big", "src/big.ts", big);
    store.save("src/big.ts", "1-2", "s");
    const messages = [{ role: "tool", tool_call_id: "call-big", content: big }];
    expect(store.apply(messages)).toBe(1);
    const compressed = messages[0]!.content;
    expect(store.apply(messages)).toBe(0);
    expect(messages[0]!.content).toBe(compressed);
    expect(store.candidateCount).toBe(0);
  });

  it("同一路径多次大读取：save 命中最近一次未压缩的结果，其余（已看过一轮的）按无内容占位处理", () => {
    const store = new ExtractStore();
    store.registerCandidate("call-1", "src/a.ts", largeOutput("a"));
    // call-1 已被模型看过一轮（经历一次 apply 仍完整）
    const messages = [
      { role: "tool", tool_call_id: "call-1", content: largeOutput("a") },
      { role: "tool", tool_call_id: "call-2", content: largeOutput("b") },
    ];
    store.apply(messages);
    store.registerCandidate("call-2", "src/a.ts", largeOutput("b"));
    expect(store.save("src/a.ts", "1-1", "n")).toEqual({ toolCallId: "call-2" });
    expect(store.apply(messages)).toBe(2);
    expect(messages[0]!.content).toContain("这里没有你需要的内容");
    expect(messages[1]!.content).toContain("已压缩，可重新读取");
    expect(messages[1]!.content).toContain("n");
  });

  it("路径归一：./src/a.ts、src\\b.ts 与规范形式指向同一候选", () => {
    const store = new ExtractStore();
    store.registerCandidate("call-1", "src/a.ts", largeOutput());
    expect(store.save("./src/a.ts", "1-1", "n")).toEqual({ toolCallId: "call-1" });
    store.registerCandidate("call-2", "src\\b.ts", largeOutput());
    expect(store.save("src/b.ts", "1-1", "n")).toEqual({ toolCallId: "call-2" });
  });

  it("模型传绝对路径、元数据为相对路径时按路径段后缀命中同一候选", () => {
    const store = new ExtractStore();
    store.registerCandidate("call-1", "a.txt", largeOutput());
    expect(store.save("E:/owncoder/a.txt", "1-1", "n")).toEqual({ toolCallId: "call-1" });
    store.registerCandidate("call-2", "src/deep/a.ts", largeOutput());
    expect(store.save("E:/ws/src/deep/a.ts", "1-1", "n")).toEqual({ toolCallId: "call-2" });
  });

  it("精确匹配优先于后缀匹配", () => {
    const store = new ExtractStore();
    store.registerCandidate("call-rel", "src/a.ts", largeOutput());
    store.registerCandidate("call-abs", "other/src/a.ts", largeOutput());
    expect(store.save("src/a.ts", "1-1", "n")).toEqual({ toolCallId: "call-rel" });
  });

  it("对应 tool 消息已不在历史中：摘录标记为已应用，不抛错", () => {
    const store = new ExtractStore();
    store.registerCandidate("call-gone", "src/a.ts", largeOutput());
    store.save("src/a.ts", "1-1", "n");
    expect(store.apply([])).toBe(0);
    expect(store.apply([{ role: "tool", tool_call_id: "call-gone", content: largeOutput() }])).toBe(0);
  });

  it("未保存候选的 tool 消息已不在历史中：候选被清理，不抛错", () => {
    const store = new ExtractStore();
    store.registerCandidate("call-gone", "src/a.ts", largeOutput());
    expect(store.apply([])).toBe(0);
    expect(store.candidateCount).toBe(0);
  });

  it("用户场景：第一轮读 a.txt，第二轮 save_extract(a) + 读 b.txt，第三轮请求体中 a 只剩摘录", () => {
    const store = new ExtractStore();
    const a = largeOutput("a");
    const b = largeOutput("b");
    const messages: { role: string; tool_call_id?: string; content?: string | null }[] = [
      { role: "user", content: "读 a.txt" },
      { role: "assistant", content: null },
      { role: "tool", tool_call_id: "call-a", content: a },
    ];
    store.registerCandidate("call-a", "a.txt", a, "1-900");
    // 第二轮 LLM 调用前：a 全文放行一轮
    expect(store.apply(messages)).toBe(0);
    expect(messages[2]!.content).toBe(a);
    // 第二轮：模型调用 save_extract(a.txt) + read_file(b.txt)
    store.save("a.txt", "10-42", "10| need this line");
    messages.push({ role: "assistant", content: null });
    messages.push({ role: "tool", tool_call_id: "call-save-a", content: "Extract saved for a.txt (10-42)." });
    messages.push({ role: "tool", tool_call_id: "call-b", content: b });
    store.registerCandidate("call-b", "b.txt", b, "1-900");
    // 第三轮 LLM 调用前：a 已是摘录，b 全文放行一轮
    expect(store.apply(messages)).toBe(1);
    expect(messages[2]!.content).toContain("已压缩，可重新读取");
    expect(messages[2]!.content).toContain("10| need this line");
    expect(messages[2]!.content).not.toContain("aaaaaaaaaa");
    expect(messages[5]!.content).toBe(b);
    expect(store.apply(messages)).toBe(1);
    expect(messages[5]!.content).toContain("这里没有你需要的内容");
  });
});

describe("renderCompressedExtract", () => {
  it("输出包含压缩声明、路径、行区间与逐字摘录", () => {
    const text = renderCompressedExtract({ path: "p.ts", lineRange: "5-9", notes: "verbatim" });
    for (const needle of ["已压缩，可重新读取", "path: p.ts", "lines: 5-9", "verbatim"]) {
      expect(text).toContain(needle);
    }
  });
});

describe("renderUnsavedExtract", () => {
  it("输出包含压缩声明、路径、行区间与「没有你需要的内容」说明", () => {
    const text = renderUnsavedExtract("p.ts", "5-9");
    for (const needle of ["已压缩，可重新读取", "path: p.ts", "lines: 5-9", "这里没有你需要的内容", "save_extract"]) {
      expect(text).toContain(needle);
    }
  });
});
