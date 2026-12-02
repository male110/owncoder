/*
 * 根据采用 Apache-2.0 许可的 HarnessMM 参考实现改写测试场景：
 * https://github.com/YuhuaJiang2002/HarnessMM
 * 本地参考：.owncoder/tmp/HarnessMM-main（提交未知）。
 * 上游 NOTICE 归属 PhiAgent-0 contributors。
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_GUARDED_REPLAY_MAX_STEPS,
  createGuardedReplayArgumentsDigest,
  selectGuardedReplay,
  type GuardedReplayFallbackReason,
  type GuardedReplayGuard,
  type GuardedReplayReceipt,
  type GuardedReplayRecord,
} from "./decision-replay.ts";

type ReplayInput = Parameters<typeof selectGuardedReplay>[0];

const predecessorArguments = { file_path: "fixtures/example.txt", offset: 1 };
const receipt: GuardedReplayReceipt = {
  tool: "read_file",
  arguments: predecessorArguments,
  result: { ok: true, output: "example" },
};
const zeroExit = { kind: "command_exit", exitCode: 0, foreground: true } as const;

function record(overrides: Partial<GuardedReplayRecord> = {}): GuardedReplayRecord {
  return {
    id: "next-range",
    predecessorTool: receipt.tool,
    predecessorArgumentsDigest: createGuardedReplayArgumentsDigest(receipt.arguments),
    guard: { kind: "ok" },
    nextTool: "read_file",
    nextArguments: { ...predecessorArguments, offset: 101 },
    maxConsecutiveSteps: DEFAULT_GUARDED_REPLAY_MAX_STEPS,
    expectedReplayCostTokens: 100,
    ...overrides,
  };
}

function providerUsage(totalTokens: number): NonNullable<ReplayInput["slowModelUsage"]> {
  return { promptTokens: totalTokens, completionTokens: 0, totalTokens, source: "provider" };
}

function decide(overrides: Partial<ReplayInput> = {}) {
  return selectGuardedReplay({
    records: [record()],
    receipt,
    consecutiveSteps: 0,
    aborted: false,
    slowModelUsage: providerUsage(2000),
    ...overrides,
  });
}

function fallback(reason: GuardedReplayFallbackReason) {
  return { kind: "fallback", reason };
}

function execute(candidate: GuardedReplayRecord) {
  return { kind: "execute", record: candidate, reason: "guard_matched" };
}

describe("与上游对应的守卫和准入场景", () => {
  // pi-harnessmm/tests/admission.test.ts:56、71
  it("只选择通过准入的唯一候选，即使另一个候选也匹配前驱", () => {
    const eligible = record();
    const waiting = record({ id: "waiting", dependencyIds: ["not-completed"] });
    expect(decide({ records: [waiting, eligible] })).toEqual(execute(eligible));
  });

  it.each([
    { completed: ["first"], eligible: false },
    { completed: ["first", "second"], eligible: true },
  ])("要求所有依赖完成：$completed", ({ completed, eligible }) => {
    const candidate = record({ dependencyIds: ["first", "second"] });
    expect(decide({ records: [candidate], completedRecordIds: new Set(completed) }))
      .toEqual(eligible ? execute(candidate) : fallback("dependency_missing"));
  });

  // pi-harnessmm/tests/guard.test.ts:44、50、55
  it.each([
    { result: { ok: true, output: "", metadata: zeroExit }, eligible: true },
    { result: { ok: false, output: "", metadata: zeroExit }, eligible: false },
    { result: { ok: true, output: "", metadata: { ...zeroExit, exitCode: 1 } }, eligible: false },
    { result: { ok: true, output: "" }, eligible: false },
  ])("按结构化退出码和工具成功状态判定：$result", ({ result, eligible }) => {
    const candidate = record({ guard: { kind: "command_exit_zero" } });
    expect(decide({ records: [candidate], receipt: { ...receipt, result } }))
      .toEqual(eligible ? execute(candidate) : fallback("guard_not_matched"));
  });

  // pi-harnessmm/tests/guard.test.ts:24；admission.test.ts:71 在不同层拒绝未知守卫。
  it("未知守卫不能因为退出码为 0 而通过", () => {
    const candidate = record({ guard: { kind: "unknown" } as unknown as GuardedReplayGuard });
    expect(decide({
      records: [candidate],
      receipt: { ...receipt, result: { ok: true, output: "", metadata: zeroExit } },
    })).toEqual(fallback("guard_not_matched"));
  });

  // pi-harnessmm/tests/guard.test.ts:30–42；非命令回执把整个 output 视作 stdout。
  it("上游 stdout 包含守卫应匹配输出文本", () => {
    const candidate = record({ guard: { kind: "stdout_contains", value: "example" } });
    expect(decide({ records: [candidate] })).toEqual(execute(candidate));
  });

  it("上游 stdout 相等守卫应匹配完整输出文本", () => {
    const candidate = record({ guard: { kind: "stdout_equals", value: "example" } });
    expect(decide({ records: [candidate] })).toEqual(execute(candidate));
  });

  it("合并 bash 回执未包含 stderr 段时按空 stderr 准入", () => {
    const candidate = record({ guard: { kind: "stderr_empty", value: true } });
    expect(decide({ records: [candidate], receipt: { ...receipt, result: { ok: true, output: "", metadata: zeroExit } } }))
      .toEqual(execute(candidate));
  });

  it("上游 JSON 路径相等守卫应解析并匹配输出字段", () => {
    const candidate = record({ guard: { kind: "json_equals", path: ["count"], value: 3 } });
    expect(decide({ records: [candidate], receipt: { ...receipt, result: { ok: true, output: '{"count":3}' } } }))
      .toEqual(execute(candidate));
  });

  // pi-harnessmm/tests/admission.test.ts:64；pi-harnessmm/src/admission.ts:83–92
  // 阈值门只对非单候选生效（controller.mjs:L253-L261 single 豁免），因此用一条
  // 高成本陪跑候选保持多候选形态，验证阈值本身。
  it.each([1023, 1024, 1025])("净节约 %i token 时只允许严格超过 1024 的候选", (saving) => {
    const candidate = record({ expectedReplayCostTokens: 100 });
    const expensive = record({ id: "expensive", expectedReplayCostTokens: 100_000 });
    expect(decide({ records: [candidate, expensive], slowModelUsage: providerUsage(saving + 100) }))
      .toEqual(saving > 1024 ? execute(candidate) : fallback("net_saving_below_threshold"));
  });

  // controller.mjs:L253-L261：单候选确定性提交完全豁免用量与阈值（fastUpper=0）。
  it("单候选在缺少 provider 用量时仍确定性提交并报告豁免原因", () => {
    const candidate = record();
    expect(decide({ records: [candidate], slowModelUsage: undefined }))
      .toEqual({ kind: "execute", record: candidate, reason: "single_candidate_exempt" });
    expect(decide({ records: [candidate], slowModelUsage: providerUsage(1) }))
      .toEqual({ kind: "execute", record: candidate, reason: "single_candidate_exempt" });
  });

  // 保留上游门槛的拒绝语义；上游成本由准入层计算，TS 拒绝缺成本的运行时记录。
  it("缺少成本字段时，即使用量足够也不应跳过净节约检查", () => {
    const { expectedReplayCostTokens: _cost, ...incomplete } = record();
    expect(decide({ records: [incomplete as GuardedReplayRecord] }))
      .toEqual(fallback("replay_cost_missing"));
  });

  // pi-harnessmm/tests/admission.test.ts:107 拒绝高风险命令；TS 对 bash 还有更严格的白名单。
  it("拒绝上游危险 shell 命令，并报告当前首个准入失败原因", () => {
    expect(decide({ records: [record({ nextTool: "bash", nextArguments: { command: "sudo rm -rf /" } })] }))
      .toEqual(fallback("dangerous_command"));
  });

  // admission.ts:L108-L110：echo 属于 edit_or_build；不属于三类的命令才拒绝。
  it("允许上游 edit_or_build 命令，并拒绝不属于三类的 shell 命令", () => {
    const echoCandidate = record({ nextTool: "bash", nextArguments: { command: "echo OK" } });
    expect(decide({ records: [echoCandidate] })).toEqual(execute(echoCandidate));
    expect(decide({ records: [record({ nextTool: "bash", nextArguments: { command: "whoami" } })] }))
      .toEqual(fallback("tool_not_allowlisted"));
  });

  // OwnCoder 本地白名单回归，不是上游 Python 用例。
  it("拒绝未注册的 list_dir", () => {
    expect(decide({ records: [record({ nextTool: "list_dir" })] }))
      .toEqual(fallback("tool_not_allowlisted"));
  });
});

describe("TS 移植版边界", () => {
  it.each([7, 8, 9])("已有 %i 次连续续跑时应用全局 8 步上限", (consecutiveSteps) => {
    const candidate = record({ maxConsecutiveSteps: 99 });
    expect(decide({ records: [candidate], consecutiveSteps }))
      .toEqual(consecutiveSteps < 8 ? execute(candidate) : fallback("step_limit_reached"));
  });

  it("取消优先于缺少回执，未取消时报告缺少回执", () => {
    expect(decide({ aborted: true, receipt: null })).toEqual(fallback("aborted"));
    expect(decide({ receipt: null })).toEqual(fallback("missing_receipt"));
  });

  it.each([
    { tool: "grep" },
    { arguments: { ...predecessorArguments, offset: 2 } },
  ])("前驱工具或参数不匹配时回退：%o", (overrides) => {
    expect(decide({ receipt: { ...receipt, ...overrides } })).toEqual(fallback("no_matching_record"));
  });

  it("两个合格候选使用相同 ID 时仍按歧义回退", () => {
    expect(decide({ records: [record(), record({ nextArguments: { offset: 201 } })] }))
      .toEqual(fallback("ambiguous_record"));
  });

  it("未完成的自依赖不能触发首次续跑", () => {
    expect(decide({ records: [record({ dependencyIds: ["next-range"] })] }))
      .toEqual(fallback("dependency_missing"));
  });

  it("多个匹配候选均被拒绝时返回首条候选的首个失败原因", () => {
    const waiting = record({ dependencyIds: ["missing"], maxConsecutiveSteps: 0 });
    const capped = record({ id: "capped", maxConsecutiveSteps: 0 });
    expect(decide({ records: [waiting, capped] })).toEqual(fallback("dependency_missing"));
    expect(decide({ records: [capped, waiting] })).toEqual(fallback("step_limit_reached"));
  });

  it("有成本字段但缺少用量数据时拒绝多候选准入（单候选豁免另测）", () => {
    expect(decide({ records: [record(), record({ id: "alt" })], slowModelUsage: undefined }))
      .toEqual(fallback("usage_not_provider"));
  });

  // 非法成本属于不可豁免的完整性检查，单候选也拒绝。
  it.each([-1, NaN, Infinity])("拒绝非法候选成本 %s", (cost) => {
    expect(decide({ records: [record({ expectedReplayCostTokens: cost })] }))
      .toEqual(fallback("net_saving_below_threshold"));
  });

  it("非布尔的真值不应作为成功回执", () => {
    expect(decide({
      receipt: { ...receipt, result: { ok: "true" as unknown as boolean, output: "" } },
    })).toEqual(fallback("guard_not_matched"));
  });

  it.each([NaN, Infinity])("拒绝连续步数上限 %s", (maxConsecutiveSteps) => {
    const records = [record({ maxConsecutiveSteps })];
    expect(decide({ records, consecutiveSteps: 8 })).toEqual(fallback("step_limit_reached"));
    expect(decide({ records, consecutiveSteps: 0 })).toEqual(fallback("step_limit_reached"));
  });

  // 对照 .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:544–573 的续跑边界。
  it.each([NaN, Infinity, -1, 0.5])("拒绝非法已续跑步数 %s", (consecutiveSteps) => {
    expect(decide({ consecutiveSteps })).toEqual(fallback("step_limit_reached"));
  });

  it.each([NaN, Infinity])("非有限 provider 用量 %s 应拒绝多候选准入", (totalTokens) => {
    expect(decide({ records: [record(), record({ id: "alt" })], slowModelUsage: providerUsage(totalTokens) }))
      .toEqual(fallback("net_saving_below_threshold"));
  });
});

describe("前驱参数摘要", () => {
  it("递归忽略对象键顺序，但保留数组元素顺序", () => {
    const digest = createGuardedReplayArgumentsDigest({ b: [{ y: 2, x: 1 }, 3], a: 0 });
    expect(digest).toBe('{"a":0,"b":[{"x":1,"y":2},3]}');
    expect(createGuardedReplayArgumentsDigest({ a: 0, b: [{ x: 1, y: 2 }, 3] })).toBe(digest);
    expect(createGuardedReplayArgumentsDigest({ a: 0, b: [3, { x: 1, y: 2 }] })).not.toBe(digest);
  });

  it("记录当前 JSON 序列化的碰撞行为，不把它视作无损摘要", () => {
    expect(createGuardedReplayArgumentsDigest({ value: undefined })).toBe("{}");
    expect(createGuardedReplayArgumentsDigest({})).toBe("{}");
    for (const value of [NaN, Infinity, -Infinity, null]) {
      expect(createGuardedReplayArgumentsDigest({ value })).toBe('{"value":null}');
    }
  });
});
