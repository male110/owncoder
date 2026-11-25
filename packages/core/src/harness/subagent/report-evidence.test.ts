/**
 * extractReadEvidence / renderEvidenceBlock 单元测试。
 *
 * 锁住的语义：
 * - assistant.tool_calls(read_file) 与 role:"tool" 结果按 tool_call_id 配对
 * - 只保留 report 文本中出现的路径（探索噪声不内联）
 * - 8 条 / 800 / 4000 字符硬上限
 * - transcript 结构异常静默降级为空，不输出空块
 */
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@owncoder/llm";
import {
  EVIDENCE_BLOCK_MAX_CHARS,
  EVIDENCE_ENTRY_MAX_CHARS,
  extractReadEvidence,
  renderEvidenceBlock,
} from "./report-evidence.ts";

function call(id: string, path: string, offset?: number, limit?: number): ChatMessage {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{
      id,
      type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ file_path: path, offset, limit }) },
    }],
  };
}

function result(id: string, content: string): ChatMessage {
  return { role: "tool", tool_call_id: id, content };
}

const BODY_A = "[lines 40-42 of 100] — file continues (58 more lines)\n  40|export function foo(\n  41|  return 1;\n  42|}";
const REPORT = "foo 入口在 src/a.ts:L40-L42，调用方见 src/b.ts。";

describe("extractReadEvidence", () => {
  it("配对 tool_calls 与 tool 结果，解析行范围与正文", () => {
    const ev = extractReadEvidence([
      { role: "user", content: "找 foo" },
      call("t1", "src/a.ts", 40, 3),
      result("t1", BODY_A),
      { role: "assistant", content: REPORT },
    ], REPORT);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ path: "src/a.ts", startLine: 40, endLine: 42, totalLines: 100 });
    expect(ev[0]!.body).toContain("export function foo(");
  });

  it("路径不在 report 中 → 过滤（探索噪声不内联）", () => {
    const ev = extractReadEvidence([
      call("t1", "src/noise.ts"),
      result("t1", "[lines 1-1 of 1]\n   1|x"),
    ], REPORT);
    expect(ev).toEqual([]);
  });

  it("is_error 的结果、无 tool 结果、非法 arguments 都静默跳过", () => {
    const transcript: ChatMessage[] = [
      { role: "assistant", tool_calls: [{ id: "bad", type: "function", function: { name: "read_file", arguments: "{not json" } }] },
      call("t1", "src/a.ts"),
      { role: "tool", tool_call_id: "t1", content: "File not found", is_error: true },
      call("t2", "src/a.ts"),
      { role: "tool", tool_call_id: "t2", content: "   " },
      call("t3", "src/a.ts"),
    ];
    expect(extractReadEvidence(transcript, REPORT)).toEqual([]);
  });

  it("transcript 缺失 / 非数组 / 报告为空 → 空数组", () => {
    expect(extractReadEvidence(undefined, REPORT)).toEqual([]);
    expect(extractReadEvidence(null as never, REPORT)).toEqual([]);
    expect(extractReadEvidence([call("t1", "src/a.ts"), result("t1", BODY_A)], "")).toEqual([]);
  });

  it("最多 8 条", () => {
    const transcript: ChatMessage[] = [];
    for (let i = 0; i < 12; i++) {
      transcript.push(call(`t${i}`, `src/a.ts`, i + 1, 1), result(`t${i}`, `[lines ${i + 1}-${i + 1} of 200]\n ${i + 1}|x`));
    }
    expect(extractReadEvidence(transcript, REPORT)).toHaveLength(8);
  });
});

describe("renderEvidenceBlock", () => {
  it("无证据 → 空串（不输出空块/多余标题）", () => {
    expect(renderEvidenceBlock([])).toBe("");
  });

  it("输出标题 + path:Lx-Ly + 带行号正文", () => {
    const block = renderEvidenceBlock(extractReadEvidence([call("t1", "src/a.ts", 40, 3), result("t1", BODY_A)], REPORT)!);
    expect(block).toContain("[Inline excerpts from subagent reads — may be stale; ALWAYS read_file a file before patching it]");
    expect(block).toContain("src/a.ts:L40-L42");
    expect(block).toContain("40|export function foo(");
  });

  it("单条 ≤800 字符、总额 ≤4000 字符", () => {
    const big = "x".repeat(5000);
    const single = renderEvidenceBlock([{ path: "src/big.ts", startLine: 1, endLine: 1, totalLines: 1, body: big }]);
    expect(single.length).toBeLessThanOrEqual(EVIDENCE_ENTRY_MAX_CHARS + 200);
    expect(single).toContain("[truncated]");

    const many = Array.from({ length: 8 }, (_, i) => ({
      path: `src/f${i}.ts`, startLine: 1, endLine: 1, totalLines: 1, body: "y".repeat(780),
    }));
    const block = renderEvidenceBlock(many);
    expect(block.length).toBeLessThanOrEqual(EVIDENCE_BLOCK_MAX_CHARS);
    expect(block).toContain("src/f0.ts:L1-L1");
    expect(block).not.toContain("src/f7.ts");
  });
});
