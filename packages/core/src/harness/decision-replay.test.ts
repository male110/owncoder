import { describe, expect, it } from "vitest";

import {
  DEFAULT_GUARDED_REPLAY_MAX_STEPS,
  createGuardedReplayArgumentsDigest,
  selectGuardedReplay,
  type GuardedReplayRecord,
} from "./decision-replay.ts";

const predecessorArguments = { file_path: "packages/core/src/main.ts", offset: 1 };
const providerUsage = { promptTokens: 2000, completionTokens: 0, totalTokens: 2000, source: "provider" } as const;

function record(overrides: Partial<GuardedReplayRecord> = {}): GuardedReplayRecord {
  return {
    id: "read-next-range",
    predecessorTool: "read_file",
    predecessorArgumentsDigest: createGuardedReplayArgumentsDigest(predecessorArguments),
    guard: { kind: "ok" },
    nextTool: "read_file",
    nextArguments: { file_path: "packages/core/src/main.ts", offset: 101 },
    maxConsecutiveSteps: DEFAULT_GUARDED_REPLAY_MAX_STEPS,
    expectedReplayCostTokens: 100,
    ...overrides,
  };
}

describe("selectGuardedReplay", () => {
  it("在守卫命中时选择唯一的显式登记续跑记录", () => {
    expect(selectGuardedReplay({
      records: [record()],
      receipt: { tool: "read_file", arguments: predecessorArguments, result: { ok: true, output: "source" } },
      consecutiveSteps: 0,
      aborted: false,
      slowModelUsage: providerUsage,
    })).toMatchObject({ kind: "execute", reason: "guard_matched", record: { id: "read-next-range" } });
  });

  it("命令非零退出码时回退模型", () => {
    const commandArguments = { command: "dir" };
    expect(selectGuardedReplay({
      records: [record({
        predecessorTool: "bash",
        predecessorArgumentsDigest: createGuardedReplayArgumentsDigest(commandArguments),
        guard: { kind: "command_exit_zero" },
      })],
      receipt: {
        tool: "bash",
        arguments: commandArguments,
        result: { ok: true, output: "failed", metadata: { kind: "command_exit", exitCode: 1, foreground: true } },
      },
      consecutiveSteps: 0,
      aborted: false,
    })).toEqual({ kind: "fallback", reason: "guard_not_matched" });
  });

  it("达到记录上限时回退模型", () => {
    expect(selectGuardedReplay({
      records: [record({ maxConsecutiveSteps: 1 })],
      receipt: { tool: "read_file", arguments: predecessorArguments, result: { ok: true, output: "source" } },
      consecutiveSteps: 1,
      aborted: false,
    })).toEqual({ kind: "fallback", reason: "step_limit_reached" });
  });

  it("中止时不选择自动续跑", () => {
    expect(selectGuardedReplay({
      records: [record()],
      receipt: { tool: "read_file", arguments: predecessorArguments, result: { ok: true, output: "source" } },
      consecutiveSteps: 0,
      aborted: true,
    })).toEqual({ kind: "fallback", reason: "aborted" });
  });

  it("拒绝不在低风险白名单中的工具", () => {
    expect(selectGuardedReplay({
      records: [record({ nextTool: "write_file", nextArguments: { file_path: "x", content: "x" } })],
      receipt: { tool: "read_file", arguments: predecessorArguments, result: { ok: true, output: "source" } },
      consecutiveSteps: 0,
      aborted: false,
    })).toEqual({ kind: "fallback", reason: "tool_not_allowlisted" });
  });

  it("拒绝危险 bash 的自动续跑", () => {
    expect(selectGuardedReplay({
      records: [record({ nextTool: "bash", nextArguments: { command: "Remove-Item -Recurse ." } })],
      receipt: { tool: "read_file", arguments: predecessorArguments, result: { ok: true, output: "source" } },
      consecutiveSteps: 0,
      aborted: false,
    })).toEqual({ kind: "fallback", reason: "dangerous_command" });
  });

  it("依赖记录尚未完成时回退模型", () => {
    expect(selectGuardedReplay({
      records: [record({ dependencyIds: ["inspect-parent"] })],
      receipt: { tool: "read_file", arguments: predecessorArguments, result: { ok: true, output: "source" } },
      consecutiveSteps: 0,
      aborted: false,
      completedRecordIds: new Set(),
    })).toEqual({ kind: "fallback", reason: "dependency_missing" });
  });

  it("多个合格候选时回退模型而不选择其一", () => {
    expect(selectGuardedReplay({
      records: [record(), record({ id: "another-next-range" })],
      receipt: { tool: "read_file", arguments: predecessorArguments, result: { ok: true, output: "source" } },
      consecutiveSteps: 0,
      aborted: false,
      slowModelUsage: providerUsage,
    })).toEqual({ kind: "fallback", reason: "ambiguous_record" });
  });

  it("估算 token 用量不能准入成本受控的自动续跑", () => {
    expect(selectGuardedReplay({
      records: [record({ expectedReplayCostTokens: 1 })],
      receipt: { tool: "read_file", arguments: predecessorArguments, result: { ok: true, output: "source" } },
      consecutiveSteps: 0,
      aborted: false,
      slowModelUsage: { promptTokens: 2000, completionTokens: 0, totalTokens: 2000, source: "estimated" },
    })).toEqual({ kind: "fallback", reason: "usage_not_provider" });
  });

  it("command_exit_zero 在缺少结构化 metadata 时拒绝", () => {
    expect(selectGuardedReplay({
      records: [record({ guard: { kind: "command_exit_zero" } })],
      receipt: { tool: "read_file", arguments: predecessorArguments, result: { ok: true, output: "source" } },
      consecutiveSteps: 0,
      aborted: false,
    })).toEqual({ kind: "fallback", reason: "guard_not_matched" });
  });
});
