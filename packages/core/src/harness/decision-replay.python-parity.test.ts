/*
 * 根据采用 Apache-2.0 许可的 HarnessMM 上游 Python 测试改写：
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
  type GuardedReplayReceipt,
  type GuardedReplayRecord,
} from "./decision-replay.ts";

type ReplayInput = Parameters<typeof selectGuardedReplay>[0];

const receipt: GuardedReplayReceipt = {
  tool: "read_file",
  arguments: { file_path: "fixtures/example.txt", offset: 1 },
  result: { ok: true, output: "ready alpha" },
};

function record(overrides: Partial<GuardedReplayRecord> = {}): GuardedReplayRecord {
  return {
    id: "next-range",
    predecessorTool: receipt.tool,
    predecessorArgumentsDigest: createGuardedReplayArgumentsDigest(receipt.arguments),
    guard: { kind: "ok" },
    nextTool: "read_file",
    nextArguments: { ...receipt.arguments, offset: 101 },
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

describe("上游 Python 用例：回执与守卫", () => {
  // .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:445–455 test_guard_uses_actual_feedback_not_initial_observation_or_model_reasoning
  it("没有实际回执时不重放", () => {
    expect(decide({ receipt: null })).toEqual(fallback("missing_receipt"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:445–455 test_guard_uses_actual_feedback_not_initial_observation_or_model_reasoning
  it("回执失败时，正文看似就绪也不能通过守卫", () => {
    expect(decide({ receipt: { ...receipt, result: { ok: false, output: "ready alpha" } } }))
      .toEqual(fallback("guard_not_matched"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:485–515 test_stale_or_substituted_feedback_cannot_satisfy_a_guard
  it("拒绝来自不同工具的替换回执", () => {
    expect(decide({ receipt: { ...receipt, tool: "grep" } })).toEqual(fallback("no_matching_record"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:576–587 test_actual_executed_action_must_match_pending_action_and_cannot_be_repaired
  it("拒绝工具相同但参数不同的回执", () => {
    expect(decide({ receipt: { ...receipt, arguments: { ...receipt.arguments, offset: 2 } } }))
      .toEqual(fallback("no_matching_record"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:598–611 test_non_native_actual_feedback_is_logged_and_clears_the_plan
  it("失败的回执不能靠零退出码通过守卫", () => {
    expect(decide({
      records: [record({ guard: { kind: "command_exit_zero" } })],
      receipt: {
        ...receipt,
        result: { ok: false, output: "", metadata: { kind: "command_exit", exitCode: 0, foreground: true } },
      },
    })).toEqual(fallback("guard_not_matched"));
  });

  // DIVERGENCE(vs upstream .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:657–664)
  // test_empty_observations_are_real_feedback_not_repaired 预期 observation_guard_failed；TS 的 ok 守卫不检查正文。
  it("空正文不是缺失回执，且 ok 守卫只检查成功标志", () => {
    const candidate = record();
    expect(decide({ records: [candidate], receipt: { ...receipt, result: { ok: true, output: "" } } }))
      .toEqual(execute(candidate));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:459–471 test_whitespace_is_normalized_only_for_literal_contains_checks
  it("有可读正文但缺失退出元数据时，退出守卫不通过", () => {
    expect(decide({ records: [record({ guard: { kind: "command_exit_zero" } })] }))
      .toEqual(fallback("guard_not_matched"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_consumer_evidence.py:111–120 test_json_pointer_keeps_null_false_zero_and_escaped_keys_distinct
  it("正文中的 JSON 零值不能替代结构化退出码", () => {
    expect(decide({
      records: [record({ guard: { kind: "command_exit_zero" } })],
      receipt: { ...receipt, result: { ok: true, output: '{"exitCode":0}' } },
    })).toEqual(fallback("guard_not_matched"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_codex_terminal_bank.py:40–48 test_stale_ambiguous_or_changed_native_surface_never_supplies_a_fast_packet
  it("上层已拒收变化的回执时，重放不会自行补齐回执", () => {
    expect(decide({ receipt: null })).toEqual(fallback("missing_receipt"));
  });
});

describe("上游 Python 用例：续跑边界与中止", () => {
  // .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:544–573 test_exactly_one_local_continuation_then_mandatory_actor_boundary
  it("上限为一时，首次续跑获准", () => {
    const candidate = record({ maxConsecutiveSteps: 1 });
    expect(decide({ records: [candidate], consecutiveSteps: 0 })).toEqual(execute(candidate));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_conditional_microplans.py:544–573 test_exactly_one_local_continuation_then_mandatory_actor_boundary
  it("已续跑一次且达到上限时，回退到慢路径", () => {
    expect(decide({ records: [record({ maxConsecutiveSteps: 1 })], consecutiveSteps: 1 }))
      .toEqual(fallback("step_limit_reached"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_completion_guard.py:43–51 test_native_stops_and_failures_are_not_overridden
  it("中止优先于缺失回执", () => {
    expect(decide({ aborted: true, receipt: null })).toEqual(fallback("aborted"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_completion_guard.py:54–59 test_recovery_is_bounded_and_unfinished_is_reported
  it("尚未达到配置的两步上限时仍能续跑", () => {
    const candidate = record({ maxConsecutiveSteps: 2 });
    expect(decide({ records: [candidate], consecutiveSteps: 1 })).toEqual(execute(candidate));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_completion_guard.py:54–59 test_recovery_is_bounded_and_unfinished_is_reported
  it("达到两步上限时不再续跑", () => {
    expect(decide({ records: [record({ maxConsecutiveSteps: 2 })], consecutiveSteps: 2 }))
      .toEqual(fallback("step_limit_reached"));
  });
});

describe("上游 Python 用例：准入与候选选择", () => {
  // .owncoder/tmp/HarnessMM-main/tests/test_codex_chisel.py:1146–1161 test_unknown_usage_remains_unknown_and_cannot_manufacture_a_routing_advantage
  // 单候选按 controller.mjs:L253-L261 豁免用量门；此处用多候选保持原拒绝语义。
  it("缺少用量时不能判定多候选重放有净节约", () => {
    expect(decide({ records: [record(), record({ id: "alt" })], slowModelUsage: undefined }))
      .toEqual(fallback("usage_not_provider"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_codex_chisel.py:1146–1161 test_unknown_usage_remains_unknown_and_cannot_manufacture_a_routing_advantage
  it("估算用量再高也不作为多候选净节约证据", () => {
    expect(decide({ records: [record(), record({ id: "alt" })], slowModelUsage: { ...providerUsage(2000), source: "estimated" } }))
      .toEqual(fallback("usage_not_provider"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_chisel.py:34–45 test_domain_shift_gate_fails_closed_on_external_tie
  it("两条合格候选存在歧义时不擅自重放", () => {
    expect(decide({ records: [record(), record({ id: "alternative" })] }))
      .toEqual(fallback("ambiguous_record"));
  });

  // .owncoder/tmp/HarnessMM-main/tests/test_chisel.py:34–45 test_domain_shift_gate_fails_closed_on_external_tie（适配为 TS 候选准入）
  it("排除缺失依赖的候选后，直接使用唯一合格项", () => {
    const candidate = record();
    expect(decide({ records: [record({ id: "blocked", dependencyIds: ["missing"] }), candidate] }))
      .toEqual(execute(candidate));
  });
});
