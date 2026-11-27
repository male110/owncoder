import { describe, expect, it } from "vitest";

import { createGuardedReplayBank } from "./decision-replay-bank.ts";
import {
  DEFAULT_GUARDED_REPLAY_MAX_STEPS,
  selectGuardedReplay,
  type GuardedReplayReceipt,
  type GuardedReplayRecord,
} from "./decision-replay.ts";

function receipt(file: string): GuardedReplayReceipt {
  return { tool: "read_file", arguments: { file_path: file }, result: { ok: true, output: "正文" } };
}

const predecessor = receipt("src/first.ts");
const next = receipt("src/next.ts");
const completed = new Set<string>(["required-record"]);
const selection = {
  receipt: predecessor,
  completedRecordIds: completed,
  consecutiveSteps: 0,
  aborted: false,
  slowModelUsage: { promptTokens: 1900, completionTokens: 100, totalTokens: 2000, source: "provider" } as const,
};

describe("运行内守卫回放登记", () => {
  it("登记已完成的相邻单调用，候选可经现有选择器准入", () => {
    const bank = createGuardedReplayBank([]);
    bank.observe(predecessor, [next], completed);
    expect(bank.records).toEqual([expect.objectContaining({
      predecessorTool: "read_file",
      nextTool: "read_file",
      nextArguments: next.arguments,
      guard: { kind: "ok" },
      dependencyIds: ["required-record"],
      maxConsecutiveSteps: DEFAULT_GUARDED_REPLAY_MAX_STEPS,
      expectedReplayCostTokens: 512,
    })]);
    expect(bank.records[0]?.nextArguments).not.toBe(next.arguments);
    expect(selectGuardedReplay({ ...selection, records: bank.records })).toMatchObject({ kind: "execute" });
    expect(selectGuardedReplay({ ...selection, records: bank.records, completedRecordIds: new Set() }))
      .toEqual({ kind: "fallback", reason: "dependency_missing" });
  });

  it("缺前驱、批次不唯一或工具未成功时不登记", () => {
    const bank = createGuardedReplayBank([]);
    const failed = { ...next, result: { ok: false, output: "失败" } };
    bank.observe(null, [next], completed);
    bank.observe(predecessor, [], completed);
    bank.observe(predecessor, [next, next], completed);
    bank.observe(failed, [next], completed);
    bank.observe(predecessor, [failed], completed);
    expect(bank.records).toEqual([]);
  });

  it("不登记非白名单后继，不用危险命令作为前驱", () => {
    const bank = createGuardedReplayBank([]);
    const command = {
      tool: "bash", arguments: { command: "Remove-Item temp" },
      result: { ok: true, output: "", metadata: { kind: "command_exit", exitCode: 0, foreground: true } as const },
    };
    bank.observe(predecessor, [{ ...next, tool: "write_file" }], completed);
    bank.observe(predecessor, [command], completed);
    bank.observe(command, [next], completed);
    expect(bank.records).toEqual([]);
  });

  it("仅接受有结构化零退出码的非危险命令前驱", () => {
    const bank = createGuardedReplayBank([]);
    const command = { tool: "bash", arguments: { command: "dir" }, result: { ok: true, output: "" } };
    bank.observe(command, [next], completed);
    expect(bank.records).toEqual([]);
    bank.observe({ ...command, result: { ...command.result, metadata: { kind: "command_exit", exitCode: 0, foreground: true } } }, [next], completed);
    expect(bank.records[0]?.guard).toEqual({ kind: "command_exit_zero" });
  });

  it("按规范化参数去重，且不覆盖宿主登记或复用其记录 ID", () => {
    const arguments_ = { file_path: "src/next.ts", offset: 1 };
    const seedBank = createGuardedReplayBank([]);
    seedBank.observe(predecessor, [{ ...next, arguments: arguments_ }], completed);
    const explicit = seedBank.records[0]!;
    const bank = createGuardedReplayBank([explicit]);
    bank.observe(predecessor, [{ ...next, arguments: { offset: 1, file_path: "src/next.ts" } }], completed);
    bank.observe(predecessor, [next], completed);
    bank.observe(predecessor, [next], completed);
    expect(bank.records).toHaveLength(2);
    expect(bank.records[0]).toBe(explicit);
    expect(bank.records[1]?.id).not.toBe(explicit.id);
  });

  it("仅保留前 16 条运行内记录", () => {
    const bank = createGuardedReplayBank([]);
    for (let i = 0; i < 20; i++) bank.observe(predecessor, [receipt(`src/file-${i}.ts`)], completed);
    expect(bank.records).toHaveLength(16);
    expect(bank.records.at(-1)?.nextArguments).toEqual({ file_path: "src/file-15.ts" });
  });

  it("选择器对缺成本的记录仍然回退", () => {
    const bank = createGuardedReplayBank([]);
    bank.observe(predecessor, [next], completed);
    const { expectedReplayCostTokens: _, ...incomplete } = bank.records[0]!;
    expect(selectGuardedReplay({ ...selection, records: [incomplete as GuardedReplayRecord] }))
      .toEqual({ kind: "fallback", reason: "replay_cost_missing" });
  });
});
