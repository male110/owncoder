/**
 * 验证/测试失败先归因再定状态的行为测试：
 * - 无关（既有/基线）验证失败：只记录为证据，不判任务失败；
 * - 无法确证（unknown）的验证失败：按无关处理，同样不判失败；
 * - 无关失败不因 dependsOn 级联阻塞下游任务；
 * - 确证回归（失败涉及本任务改动文件）或交付物缺失（无落盘的实现失败）仍判 failed。
 */
import { describe, expect, it } from "vitest";
import { createReasoningTrace } from "../agent-reasoning.ts";
import type { TaskItem } from "../../plans.ts";
import { advanceTask } from "./react-text-branch.ts";
import { attributeVerificationFailure } from "./task-reports.ts";
import type { ReActLoopContext } from "./react-loop-context.ts";
import type { LoopState } from "./termination.ts";

function makeTask(id: string, dependsOn: string[] = []): TaskItem {
  return { id, executionGuidance: `执行 ${id}`, status: "pending", dependsOn, retryCount: 0, maxRetries: 2 };
}

function makeCtx(tasks: TaskItem[]): ReActLoopContext {
  const ctx = {
    opts: { sessionId: "s1", onTaskUpdate: async () => {} },
    taskDriven: true,
    tasks,
    currentTask: tasks[0] ?? null,
    turnInformationTask: null,
    taskReports: [],
    upstreamRelays: new Map<string, string>(),
    history: [],
    messages: [],
    messagePrefixLen: 0,
    loopState: {} as LoopState,
    reasoningTrace: createReasoningTrace(),
    taskRunState: null,
    autoFixState: { hasUnresolvedErrors: false },
    hadFileModifyingTools: false,
    toolCtx: { touchedPaths: [] as string[] },
    taskTouchedBaseline: 0,
    autoFixFailureSummary: null,
    decisionSummaries: [],
    correctionCount: 0,
    postToolTextNudgeCount: 0,
    consecutiveReadonlyIters: 0,
    prevIterHadToolCalls: false,
    documentWorkflowUpdate: undefined,
    stageId: "test",
  };
  return ctx as unknown as ReActLoopContext;
}

describe("attributeVerificationFailure — 归因判定", () => {
  it("报告自证既有/基线失败 → unrelated", () => {
    expect(attributeVerificationFailure(
      "修复已落盘。vitest: 55 passed, 6 failed (pre-existing failures, same as baseline).",
      ["src/a.ts"],
    )).toBe("unrelated");
    expect(attributeVerificationFailure(
      "6 个失败与基线一致，均为既有用例。",
      ["src/a.ts"],
    )).toBe("unrelated");
  });

  it("失败报告提及本任务改动文件 → regression", () => {
    expect(attributeVerificationFailure(
      "测试失败：src/a.ts 中 3 个用例未通过。",
      ["src/a.ts", "src/b.ts"],
    )).toBe("regression");
  });

  it("无改动文件或无法确证 → unknown", () => {
    expect(attributeVerificationFailure("测试失败：3 个用例未通过。", [])).toBe("unknown");
    expect(attributeVerificationFailure("测试失败：3 个用例未通过。", ["src/a.ts"])).toBe("unknown");
  });
});

describe("advanceTask — 无关验证失败不判 failed、不级联阻塞下游", () => {
  it("无关（unrelated）测试失败：status=completed，证据保留归因标注", async () => {
    const ctx = makeCtx([makeTask("t1"), makeTask("t2", ["t1"])]);
    ctx.currentTask!.status = "in_progress";
    const outcome = await advanceTask(ctx, {
      status: "failed",
      report: "测试失败：6 个用例未通过，与基线一致（pre-existing failures）。",
      failureKind: "verification",
    });
    expect(outcome.kind).toBe("continue");
    expect(ctx.tasks[0]!.status).toBe("completed");
    expect(ctx.tasks[0]!.failureKind).toBeUndefined();
    expect(ctx.taskReports[0]!.failureAttribution).toBe("unrelated");
    expect(ctx.tasks[0]!.result).toBe("测试失败：6 个用例未通过，与基线一致（pre-existing failures）。");
  });

  it("归因未确证（unknown）的测试失败：同样不判 failed，标注不确定性", async () => {
    const ctx = makeCtx([makeTask("t1"), makeTask("t2", ["t1"])]);
    ctx.currentTask!.status = "in_progress";
    await advanceTask(ctx, {
      status: "failed",
      report: "测试失败：3 个用例未通过。",
      failureKind: "verification",
    });
    expect(ctx.tasks[0]!.status).toBe("completed");
    expect(ctx.taskReports[0]!.failureAttribution).toBe("unknown");
    expect(ctx.tasks[0]!.result).toBe("测试失败：3 个用例未通过。");
  });

  it("无关失败不级联阻塞下游：t2 仍被选中执行", async () => {
    const ctx = makeCtx([makeTask("t1"), makeTask("t2", ["t1"]), makeTask("t3", ["t1"])]);
    ctx.currentTask!.status = "in_progress";
    const outcome = await advanceTask(ctx, {
      status: "failed",
      report: "测试失败：6 个用例未通过，与基线一致（pre-existing failures）。",
      failureKind: "verification",
    });
    expect(outcome.kind).toBe("continue");
    expect(ctx.currentTask?.id).toBe("t2");
    expect(ctx.currentTask?.status).toBe("in_progress");
    expect(ctx.tasks[1]!.status).not.toBe("blocked");
    expect(ctx.tasks[2]!.status).toBe("pending");
  });
});

describe("advanceTask — 确证回归/交付物缺失仍判 failed", () => {
  it("确证回归（失败涉及本任务改动文件且已落盘）：归为待修复警告，归因 regression", async () => {
    const ctx = makeCtx([makeTask("t1"), makeTask("t2", ["t1"])]);
    ctx.currentTask!.status = "in_progress";
    ctx.toolCtx.touchedPaths!.push("src/a.ts");
    const outcome = await advanceTask(ctx, {
      status: "failed",
      report: "测试失败：src/a.ts 中 3 个用例未通过。",
      failureKind: "verification",
    });
    expect(outcome.kind).toBe("continue");
    // 回归已确证但改动已落盘：按既有规则降级 completed + 待修复警告，
    // regression 归因保留为任务内继续修复的信号。
    expect(ctx.tasks[0]!.status).toBe("completed");
    expect(ctx.taskReports[0]!.verificationWarning).toBe("verification");
    expect(ctx.taskReports[0]!.failureAttribution).toBe("regression");
    expect(ctx.tasks[0]!.result).toBe("测试失败：src/a.ts 中 3 个用例未通过。");
  });

  it("交付物缺失（无落盘的实现失败）：仍判 failed", async () => {
    const ctx = makeCtx([makeTask("t1"), makeTask("t2", ["t1"])]);
    ctx.currentTask!.status = "in_progress";
    await advanceTask(ctx, {
      status: "failed",
      report: "无法完成：入口文件不存在。",
      failureKind: "implementation",
    });
    expect(ctx.tasks[0]!.status).toBe("failed");
    expect(ctx.tasks[0]!.failureKind).toBe("implementation");
    expect(ctx.taskReports[0]!.failureAttribution).toBeUndefined();
  });
});
