import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCompletion, type ChatMessage } from "@owncoder/llm";
import { BUILTIN_WORKFLOW, SystemWorkflowConfigSchema, type SystemWorkflowConfig } from "@owncoder/settings";
import {
  approxTokenCount,
  buildSummaryMessage,
  compactContextIfNeeded,
  COMPACT_SUMMARY_TAG,
  findCompactSplitIndex,
  renderTranscript,
  resolveAutoCompactTokenLimit,
} from "./react-compact.ts";
import type { ReActLoopContext } from "./react-loop-context.ts";

vi.mock("@owncoder/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("@owncoder/llm")>(),
  chatCompletion: vi.fn(),
}));

const workflowWithLimit = (autoCompactTokenLimit: number, compactKeepRecentMessages = 6): SystemWorkflowConfig =>
  SystemWorkflowConfigSchema.parse({
    ...BUILTIN_WORKFLOW,
    context: { ...BUILTIN_WORKFLOW.context, autoCompactTokenLimit, compactKeepRecentMessages },
  });

function makeCtx(messages: ReActLoopContext["messages"], workflow: SystemWorkflowConfig, prefixLen = 2): ReActLoopContext {
  return {
    model: { providerId: "p", model: "m" },
    stageId: "exec",
    messages,
    history: [],
    messagePrefixLen: prefixLen,
    opts: { workflow, sessionId: "s1" },
  } as unknown as ReActLoopContext;
}

const big = (seed: string, chars = 8000): string => seed.repeat(chars / seed.length);
const summaryText = "摘要：用户要求修改 A 文件，已读取 B，测试通过。";

afterEach(() => { vi.mocked(chatCompletion).mockReset(); });

describe("approxTokenCount / resolveAutoCompactTokenLimit", () => {
  it("英文约 4 字符 1 token，中文每字 1 token", () => {
    expect(approxTokenCount([{ role: "user", content: "a".repeat(400) }])).toBeGreaterThanOrEqual(100);
    expect(approxTokenCount([{ role: "user", content: "中".repeat(100) }])).toBeGreaterThanOrEqual(100);
  });

  it("阈值为 0 时按 contextWindow × inputRatio × 0.75 推导；配置值优先", () => {
    expect(resolveAutoCompactTokenLimit(BUILTIN_WORKFLOW)).toBe(Math.floor(131072 * 0.8 * 0.75));
    expect(resolveAutoCompactTokenLimit(workflowWithLimit(12345))).toBe(12345);
  });
});

describe("findCompactSplitIndex（不拆散 tool_calls 配对）", () => {
  const prefix: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "task" },
  ];
  const chain = (id: string): ChatMessage[] => [
    { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: id, name: "read_file", content: "out" },
  ];

  it("保留段不能以孤儿 tool 结果开头", () => {
    const recent: ChatMessage = { role: "user", content: "recent" };
    const messages = [...prefix, ...chain("c1"), ...chain("c2"), recent];
    const cut = findCompactSplitIndex(messages, 2, 3);
    expect(cut).toBe(4);
    expect(messages[cut]!.role).toBe("assistant");
    expect(messages[cut]!.tool_calls).toHaveLength(1);
  });

  it("摘要段末尾不能留下没有结果的 tool_calls", () => {
    const done: ChatMessage = { role: "assistant", content: "done" };
    const messages = [...prefix, ...chain("c1"), done, ...chain("c2")];
    // 最早候选 6 是 tool 结果；5 之前是纯文本 assistant，切在 5 不留下悬空 tool_calls
    expect(findCompactSplitIndex(messages, 2, 2)).toBe(5);
    // 至少保留 1 条时候选 6 落在 tool 结果上且之后无安全点：不压缩
    expect(findCompactSplitIndex(messages, 2, 1)).toBe(-1);
  });

  it("整段是一条不断的工具链时不压缩", () => {
    const messages = [...prefix, ...chain("c1")];
    expect(findCompactSplitIndex(messages, 2, 1)).toBe(-1);
  });
});

describe("renderTranscript / buildSummaryMessage", () => {
  it("长工具输出按上限截断，tool_call 带工具名与参数", () => {
    const text = renderTranscript([
      { role: "user", content: "u" },
      { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "bash", arguments: "{\"cmd\":\"ls\"}" } }] },
      { role: "tool", tool_call_id: "c", name: "bash", content: big("x", 5000), is_error: true },
    ], 1000);
    expect(text).toContain("[user]");
    expect(text).toContain("[assistant tool_call bash] {\"cmd\":\"ls\"}");
    expect(text).toContain("[tool result bash (error)]");
    expect(text).toContain("截断，原长 5000 字符");
    expect(text.length).toBeLessThan(2000);
  });

  it("摘要消息带专用标签", () => {
    const message = buildSummaryMessage(summaryText);
    expect(message.role).toBe("user");
    expect(message.content).toContain(`<${COMPACT_SUMMARY_TAG}>`);
    expect(message.content).toContain(summaryText);
  });
});

describe("compactContextIfNeeded", () => {
  it("低于阈值不触发压缩，不调用 LLM", async () => {
    const ctx = makeCtx([
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "ok" },
    ], workflowWithLimit(100_000));
    const outcome = await compactContextIfNeeded(ctx, 0);
    expect(outcome).toEqual({ kind: "skipped", reason: "below_threshold" });
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(ctx.messages).toHaveLength(3);
  });

  it("超过阈值触发压缩：摘要位于前缀之后，最近消息保留，token 下降", async () => {
    vi.mocked(chatCompletion).mockResolvedValue({ choices: [{ message: { role: "assistant", content: summaryText } }] } as never);
    const ctx = makeCtx([
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", name: "read_file", content: big("a") },
      { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "bash", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c2", name: "bash", content: big("b") },
      { role: "assistant", content: "found it" },
    ], workflowWithLimit(3000, 4));
    const before = approxTokenCount(ctx.messages);
    const messagesRef = ctx.messages;

    const outcome = await compactContextIfNeeded(ctx, 3);

    expect(outcome.kind).toBe("compacted");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    const [model, messages, opts] = vi.mocked(chatCompletion).mock.calls[0]!;
    expect(model).toEqual(ctx.model);
    expect(messages![0]!.role).toBe("system");
    expect(messages![1]!.content).toContain("[assistant tool_call read_file]");
    expect(messages![1]!.content).not.toContain("tool_call bash");
    expect(opts!.purpose).toContain("react_compact#exec#3");
    expect(opts!.maxTokens).toBe(2000);

    expect(ctx.messages).toBe(messagesRef);
    expect(ctx.messages.slice(0, 2)).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
    ]);
    expect(ctx.messages[2]!.content).toContain(COMPACT_SUMMARY_TAG);
    expect(ctx.messages.slice(3)).toEqual([
      { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "bash", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c2", name: "bash", content: big("b") },
      { role: "assistant", content: "found it" },
    ]);
    expect(approxTokenCount(ctx.messages)).toBeLessThan(before);
    expect(ctx.messagePrefixLen).toBe(2);
  });

  it("摘要为空或 LLM 失败时保持原消息不变", async () => {
    vi.mocked(chatCompletion).mockResolvedValue({ choices: [{ message: { role: "assistant", content: "  " } }] } as never);
    const original: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", name: "read_file", content: big("a", 12000) },
      { role: "assistant", content: "done" },
    ];
    const ctx = makeCtx(structuredClone(original), workflowWithLimit(1000, 1));
    expect((await compactContextIfNeeded(ctx, 0)).kind).toBe("failed");
    expect(ctx.messages).toEqual(original);

    vi.mocked(chatCompletion).mockRejectedValue(new Error("network"));
    expect((await compactContextIfNeeded(ctx, 0)).kind).toBe("failed");
    expect(ctx.messages).toEqual(original);
  });

  it("可移除部分不超过摘要上限时跳过，不白耗 LLM 调用", async () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "user", content: "small" },
      { role: "assistant", content: big("h", 20000) },
    ];
    const ctx = makeCtx(messages, workflowWithLimit(3000, 1));
    expect(approxTokenCount(ctx.messages)).toBeGreaterThan(3000);
    const outcome = await compactContextIfNeeded(ctx, 0);
    expect(outcome).toEqual({ kind: "skipped", reason: "insufficient_gain" });
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(ctx.messages).toEqual(messages);
  });

  it("摘要异常超长导致 token 未下降时恢复原消息", async () => {
    vi.mocked(chatCompletion).mockResolvedValue({ choices: [{ message: { role: "assistant", content: big("z", 12000) } }] } as never);
    const original: ChatMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", name: "read_file", content: big("a", 12000) },
      { role: "assistant", content: "done" },
    ];
    const ctx = makeCtx(structuredClone(original), workflowWithLimit(1000, 1));
    const outcome = await compactContextIfNeeded(ctx, 0);
    expect(outcome.kind).toBe("failed");
    expect(ctx.messages).toEqual(original);
  });
});
