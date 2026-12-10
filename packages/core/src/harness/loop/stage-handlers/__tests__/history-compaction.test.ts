import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chatCompletion } from "@owncoder/llm";
import { BUILTIN_WORKFLOW } from "@owncoder/settings";
import { contextBudgets } from "../../../budget.ts";
import { estimateTokens } from "../../../observability.ts";
import type { AgentLoopOpts } from "../../types.ts";
import { buildDecomposeContext } from "../task-decompose.ts";
import { loadDecomposeHistory, persistDecomposeHistory, persistRoundReport, dropLastRound, deleteDecomposeRound, roundsFilePath } from "../../../../turn-rounds.ts";

vi.mock("@owncoder/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("@owncoder/llm")>(),
  chatCompletion: vi.fn(),
}));

let root: string;
const sessionId = "semantic-history";
const budgets = { ...contextBudgets(BUILTIN_WORKFLOW), total: 16000 };
// 与 decompose-context 一致：inputRatio 预留输出后再留 15% 估算余量。
const inputBudget = (b: typeof budgets) => Math.floor(b.total * BUILTIN_WORKFLOW.context.inputRatio / 100 * 0.85);
const prefix = "s".repeat(14000);
const opts = (): AgentLoopOpts => ({
  mode: "agent", workspaceRoot: root, sessionId, workflow: BUILTIN_WORKFLOW,
  index: {} as AgentLoopOpts["index"], history: [], userMessage: "继续", llmApiKey: "test-key",
});
const response = (content: string) => ({
  choices: [{ message: { role: "assistant", content } }],
}) as Awaited<ReturnType<typeof chatCompletion>>;
const add = async (n: number, size = 50) => {
  await persistRoundReport(root, sessionId, `input-${n}-${"x".repeat(size)}`, `report-${n}`);
};
const seed = async () => { for (let i = 1; i <= 7; i++) await add(i, 4000); };

// 只模拟模型输出；预算计算、原始轮次及检查点均使用真实实现。
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "compact-test-"));
  vi.mocked(chatCompletion).mockReset();
  vi.mocked(chatCompletion).mockResolvedValue(response("合并摘要：目标与验证结果"));
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe("预算触发语义压缩", () => {
  it("预算充足时超过13轮也不摘要，保留全部未压缩原文", async () => {
    for (let i = 1; i <= 15; i++) await add(i);
    const result = await buildDecomposeContext(opts(), budgets);
    expect(result.match(/## Round /g)).toHaveLength(15);
    expect(chatCompletion).not.toHaveBeenCalled();
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint).toBeUndefined();
  });

  it("复用检查点并带上所有未覆盖轮次，不重新提取旧摘要", async () => {
    for (let i = 1; i <= 9; i++) await add(i);
    await persistDecomposeHistory(root, sessionId, 0, 2, "已有摘要");
    const result = await buildDecomposeContext(opts(), budgets);
    expect(result).toContain("已有摘要");
    expect(result).not.toContain("input-2-");
    expect(result.match(/## Round /g)).toHaveLength(7);
    expect(await buildDecomposeContext(opts(), budgets)).toBe(result);
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it("接近预算才压缩，保留最近五轮及附件，重载复用摘要且原始存储不变", async () => {
    await seed();
    const input = { ...opts(), attachments: [{ url: "https://example.com/image.png" }] } as AgentLoopOpts;
    const result = await buildDecomposeContext(input, budgets, prefix);
    const saved = await loadDecomposeHistory(root, sessionId);
    expect(saved.checkpoint?.throughIndex).toBe(2);
    expect(saved.checkpoint?.summary).toBe("合并摘要：目标与验证结果");
    expect(saved.rounds).toHaveLength(7);
    expect(result.match(/## Round /g)).toHaveLength(5);
    expect(result).toContain("https://example.com/image.png");
    expect(result).not.toContain("input-1-");
    for (let i = 3; i <= 7; i++) expect(result).toContain(`input-${i}-${"x".repeat(4000)}`);
    expect(await buildDecomposeContext(input, budgets, prefix)).toBe(result);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it("把旧摘要与新增原文交给模型覆盖合并，明确按新决定纠正冲突", async () => {
    await seed();
    await add(8, 4000);
    // 纠正必须落在本次压缩覆盖的新增历史中。
    await persistRoundReport(root, sessionId, "改用方案B，撤销方案A", "已确认新决定");
    for (let i = 10; i <= 14; i++) await add(i);
    await persistDecomposeHistory(root, sessionId, 0, 1, "旧决定：方案A");
    vi.mocked(chatCompletion).mockResolvedValueOnce(response("当前决定：方案B，方案A已撤销"));
    const result = await buildDecomposeContext(opts(), budgets, prefix);
    const [, messages, config] = vi.mocked(chatCompletion).mock.calls[0];
    expect(JSON.stringify(messages)).toContain("旧决定：方案A");
    // 合并指令不再含消歧引导：旧决定与新决定作为数据交给模型自行裁决。
    expect(JSON.stringify(messages)).not.toContain("a newer explicit decision supersedes an older one");
    expect(JSON.stringify(messages)).toContain("input-2-");
    expect(JSON.stringify(messages)).toContain("改用方案B，撤销方案A");
    expect(config?.purpose).toBe("history_compact");
    expect(result).not.toContain("旧决定：方案A");
    const saved = (await loadDecomposeHistory(root, sessionId)).checkpoint;
    expect(saved?.throughIndex).toBe(9);
    expect(saved?.summary).toBe("当前决定：方案B，方案A已撤销");
  });

  // 摘要上限按 token 计量（1632 token）；"摘" 每字约 1 token，故 2000 字超限。
  it.each(["", "摘".repeat(2000)])("空或超长摘要安全回退且不推进检查点", async (text) => {
    await seed();
    vi.mocked(chatCompletion).mockResolvedValueOnce(response(text));
    const result = await buildDecomposeContext(opts(), budgets, prefix);
    expect(result.match(/## Round /g)).toHaveLength(7);
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint).toBeUndefined();
  });

  it("前缀（本轮输入+附件）计入触发条件：历史自身未超阈值但总和超出时也压缩", async () => {
    // 7 轮 × 2000 字符 ≈ 3500 token，低于触发阈值（约 5366 token）：无前缀时不压缩。
    for (let i = 1; i <= 7; i++) await add(i, 2000);
    await buildDecomposeContext(opts(), budgets);
    expect(chatCompletion).not.toHaveBeenCalled();
    // 本轮前缀 ≈ 5000 token：仅历史未超阈值，但 prefix + 历史超出阈值 → 压缩。
    const result = await buildDecomposeContext(opts(), budgets, "s".repeat(20000));
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(result.match(/## Round /g)).toHaveLength(5);
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint?.throughIndex).toBe(2);
  });

  it("无 sessionId 时也允许内存内压缩，且不持久化检查点", async () => {
    const history = Array.from({ length: 7 }, (_, i) => ({
      role: "user" as const,
      content: `input-${i + 1}-${"y".repeat(4000)}`,
    }));
    const input = { ...opts(), sessionId: undefined, history } as unknown as AgentLoopOpts;
    const result = await buildDecomposeContext(input, budgets, prefix);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(vi.mocked(chatCompletion).mock.calls[0]?.[2]?.purpose).toBe("history_compact");
    expect(result.match(/## Round /g)).toHaveLength(5);
    expect(result).toContain("合并摘要：目标与验证结果");
  });

  it("压缩接口失败且原文超限时硬截断兜底，不发送超限请求", async () => {
    await seed();
    vi.mocked(chatCompletion).mockRejectedValueOnce(new Error("service unavailable"));
    const result = await buildDecomposeContext(opts(), budgets, "s".repeat(40000));
    expect(estimateTokens(result)).toBeLessThanOrEqual(inputBudget(budgets) - estimateTokens("s".repeat(40000)));
    expect(result).toContain("input-7-");
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint).toBeUndefined();
  });

  it("近期原文仍超预算时保留有效摘要并硬截断近期历史", async () => {
    await seed();
    // 历史预算 = 输入预算 - 本轮输入（40000 字符 ≈ 10000 token），历史需裁进该剩余空间。
    const prefix = "s".repeat(40000);
    const result = await buildDecomposeContext(opts(), budgets, prefix);
    expect(estimateTokens(result)).toBeLessThanOrEqual(inputBudget(budgets) - estimateTokens(prefix));
    expect(result).toContain("合并摘要：目标与验证结果");
    expect(result).toContain("input-7-");
    expect(result).toContain("content truncated");
    expect(result).not.toContain("input-1-");
    // 语义压缩本身成功且摘要有效：检查点照常推进，避免下次重复压缩。
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint?.throughIndex).toBe(2);
  });

  it("并发更新检查点时不覆盖较新的摘要", async () => {
    await seed();
    vi.mocked(chatCompletion).mockImplementationOnce(async () => {
      await persistDecomposeHistory(root, sessionId, 0, 1, "并发摘要");
      return response("本次摘要");
    });
    const result = await buildDecomposeContext(opts(), budgets, prefix);
    expect(result.match(/## Round /g)).toHaveLength(7);
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint?.summary).toBe("并发摘要");
  });

  it("旧历史超过单次压缩预算时分批合并，所有批次完成后才推进检查点", async () => {
    for (let i = 1; i <= 20; i++) await add(i, 4000);
    const result = await buildDecomposeContext(opts(), budgets);
    expect(chatCompletion).toHaveBeenCalledTimes(2);
    const secondPayload = JSON.stringify(vi.mocked(chatCompletion).mock.calls[1][1]);
    expect(secondPayload).toContain("合并摘要：目标与验证结果");
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint?.throughIndex).toBe(15);
    expect(result.match(/## Round /g)).toHaveLength(5);
  });

  it("遗留超大摘要无法装入压缩请求时硬截断兜底，不推进检查点", async () => {
    await seed();
    await persistDecomposeHistory(root, sessionId, 0, 1, "大".repeat(20000));
    const result = await buildDecomposeContext(opts(), budgets);
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(estimateTokens(result)).toBeLessThanOrEqual(inputBudget(budgets));
    expect(result).toContain("input-7-");
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint?.throughIndex).toBe(1);
  });

  it.each([false, true])("超过60轮后最旧轮次折叠进摘要、最近60轮保留原文（已有摘要：%s）", async (compressed) => {
    for (let i = 1; i <= 60; i++) await add(i);
    if (compressed) {
      expect(await persistDecomposeHistory(root, sessionId, 0, 55, "前55轮摘要")).toBe(true);
    }
    await add(61);
    const disk = JSON.parse(await fs.readFile(roundsFilePath(root, sessionId), "utf8"));
    // 最近 60 轮保留原文（第 2..61 轮，索引不重排）
    expect(disk.rounds).toHaveLength(60);
    expect(disk.rounds[0]!.index).toBe(2);
    expect(disk.rounds[59]!.index).toBe(61);
    if (compressed) {
      // 被逐出的第 1 轮已被现有摘要（throughIndex=55）覆盖：直接丢弃，检查点不变
      expect(disk.decomposeHistory).toEqual({ throughIndex: 55, summary: "前55轮摘要" });
    } else {
      // 无现有摘要：被折叠的第 1 轮进入启发式摘要
      expect(disk.decomposeHistory.throughIndex).toBe(1);
      expect(disk.decomposeHistory.summary).toContain("input-1");
    }
    expect((await loadDecomposeHistory(root, sessionId)).rounds).toEqual(disk.rounds);
  });

  it.each([1, 30, 60])("超过50轮后删除第%s轮，其余历史仍可完整恢复", async (deleted) => {
    for (let i = 1; i <= 60; i++) await add(i, 0);
    const original = (await loadDecomposeHistory(root, sessionId)).rounds;
    const checkpoint = { throughIndex: 55, summary: "前55轮摘要" };
    await persistDecomposeHistory(root, sessionId, 0, checkpoint.throughIndex, checkpoint.summary);
    expect(await deleteDecomposeRound(root, sessionId, "legacy-id", `input-${deleted}-`)).toBe(true);
    const saved = await loadDecomposeHistory(root, sessionId);
    expect(saved.rounds).toEqual(original.filter((round) => round.index !== deleted));
    expect(saved.checkpoint).toEqual(deleted <= 55 ? undefined : checkpoint);
    // 大预算下直接检查原文回退；预算触发、摘要合并行为由其余用例覆盖。
    const context = await buildDecomposeContext(opts(), { ...budgets, total: 1000000 });
    expect(context).not.toContain(`input-${deleted}-`);
    if (deleted <= 55) {
      expect(context).not.toContain(checkpoint.summary);
      for (const round of saved.rounds) {
        expect(context).toContain(round.userInput);
        expect(context).toContain(round.assistantReport);
      }
    } else {
      expect(context).toContain(checkpoint.summary);
      for (let i = 56; i < 60; i++) expect(context).toContain(`input-${i}-`);
    }
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it("删除不存在的轮次不会清空检查点或改变磁盘原文", async () => {
    await seed();
    await persistDecomposeHistory(root, sessionId, 0, 2, "保留摘要");
    const before = await fs.readFile(roundsFilePath(root, sessionId), "utf8");
    expect(await deleteDecomposeRound(root, sessionId, "missing-turn")).toBe(false);
    expect(await fs.readFile(roundsFilePath(root, sessionId), "utf8")).toBe(before);
  });

  it("回退轮次会清除越界检查点", async () => {
    await seed();
    await buildDecomposeContext(opts(), budgets, prefix);
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint).toBeDefined();
    for (let i = 0; i < 7; i++) await dropLastRound(root, sessionId);
    expect((await loadDecomposeHistory(root, sessionId)).checkpoint).toBeUndefined();
  });
});
