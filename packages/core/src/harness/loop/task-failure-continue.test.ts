/**
 * 任务失败不中断清单的行为测试：
 * - t1 失败（含 implementation / verification）后 t2…t6 仍被依次执行；
 * - 依赖上游失败的下游任务不被「未满足的依赖」跳过；
 * - 收尾结果不是 blocked/failed 错误，而是带失败明细的警告汇总。
 */
import { describe, expect, it } from "vitest";
import { createReasoningTrace } from "../agent-reasoning.ts";
import type { TaskItem } from "../../plans.ts";
import { advanceTask } from "./react-text-branch.ts";
import { exitNoPendingTasks, finalizeSuccess, planWarningSummary } from "./react-finalize.ts";
import type { ReActLoopContext } from "./react-loop-context.ts";
import type { LoopState } from "./termination.ts";

function makeTask(id: string, dependsOn: string[] = []): TaskItem {
  return { id, executionGuidance: `执行 ${id}`, status: "pending", dependsOn, retryCount: 0, maxRetries: 2 };
}

/** 用户报错场景的依赖图：t2←t1；t3←t1；t4←t1、t3；t5 无依赖；t6←t1…t5。 */
function makeSixTasks(): TaskItem[] {
  return [
    makeTask("t1"),
    makeTask("t2", ["t1"]),
    makeTask("t3", ["t1"]),
    makeTask("t4", ["t1", "t3"]),
    makeTask("t5"),
    makeTask("t6", ["t1", "t2", "t3", "t4", "t5"]),
  ];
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

describe("advanceTask — 单任务失败后继续执行剩余任务", () => {
  it("t1 implementation 失败后 t2…t6 仍被依次执行", async () => {
    const ctx = makeCtx(makeSixTasks());
    ctx.currentTask!.status = "in_progress";
    const first = await advanceTask(ctx, { status: "failed", report: "无法完成：入口文件不存在。", failureKind: "implementation" });
    expect(first.kind).toBe("continue");
    expect(ctx.currentTask?.id).toBe("t2");

    const executed: string[] = ["t1"];
    while (ctx.currentTask) {
      executed.push(ctx.currentTask.id);
      const outcome = await advanceTask(ctx, { status: "completed", report: `${ctx.currentTask.id} 完成` });
      if (outcome.kind === "return") break;
    }
    expect(executed).toEqual(["t1", "t2", "t3", "t4", "t5", "t6"]);
    expect(ctx.tasks.map((t) => t.status)).toEqual(["failed", "completed", "completed", "completed", "completed", "completed"]);
  });

  it("t1 verification（测试）失败后同样继续推进", async () => {
    const ctx = makeCtx(makeSixTasks());
    ctx.currentTask!.status = "in_progress";
    const outcome = await advanceTask(ctx, { status: "failed", report: "测试失败：3 个用例未通过。", failureKind: "verification" });
    expect(outcome.kind).toBe("continue");
    expect(ctx.currentTask?.id).toBe("t2");
    // 验证失败先归因：无法确证与本任务改动相关（无落盘、报告未提及改动文件），
    // 按无关失败处理——不判 failed，只保留归因证据。
    expect(ctx.tasks[0]!.status).toBe("completed");
    expect(ctx.tasks[0]!.failureKind).toBeUndefined();
    expect(ctx.taskReports[0]!.failureAttribution).toBe("unknown");
  });

  it("依赖上游失败的下游任务拿到失败接力说明", async () => {
    const ctx = makeCtx(makeSixTasks());
    ctx.currentTask!.status = "in_progress";
    await advanceTask(ctx, { status: "failed", report: "无法完成：入口文件不存在。", failureKind: "implementation" });
    const relay = ctx.upstreamRelays.get("t2");
    expect(relay).toContain("Upstream task: 执行 t1 (failed)");
    expect(relay).not.toContain("Upstream task t1");
    expect(relay).toContain("该上游任务失败但已放行");
    expect(relay).toContain("入口文件不存在");
  });
});

describe("advanceTask — 已执行且落盘的任务不标记 failed", () => {
  it("有落盘 + 测试失败：status=completed，明细保留测试失败警告", async () => {
    const ctx = makeCtx(makeSixTasks());
    ctx.currentTask!.status = "in_progress";
    ctx.toolCtx.touchedPaths!.push("src/a.ts");
    const outcome = await advanceTask(ctx, { status: "failed", report: "测试失败：3 个用例未通过。", failureKind: "verification" });
    expect(outcome.kind).toBe("continue");
    expect(ctx.tasks[0]!.status).toBe("completed");
    expect(ctx.tasks[0]!.failureKind).toBeUndefined();
    expect(ctx.tasks[0]!.result).toContain("测试失败：3 个用例未通过");
    expect(ctx.tasks[0]!.result).toContain("改动已落盘");
    expect(ctx.taskReports[0]!.status).toBe("completed");
    expect(ctx.taskReports[0]!.verificationWarning).toBe("verification");
    expect(ctx.currentTask?.id).toBe("t2");
    // 下一任务的落盘基线已推进：t2 未写入时不算落盘。
    expect(ctx.taskTouchedBaseline).toBe(1);
  });

  it("有落盘 + implementation 失败也不判 failed", async () => {
    const ctx = makeCtx(makeSixTasks());
    ctx.currentTask!.status = "in_progress";
    ctx.toolCtx.touchedPaths!.push("src/a.ts");
    await advanceTask(ctx, { status: "failed", report: "无法完成剩余部分。", failureKind: "implementation" });
    expect(ctx.tasks[0]!.status).toBe("completed");
    expect(ctx.taskReports[0]!.verificationWarning).toBe("implementation");
  });

  it("无落盘 + 失败：仍标记 failed", async () => {
    const ctx = makeCtx(makeSixTasks());
    ctx.currentTask!.status = "in_progress";
    await advanceTask(ctx, { status: "failed", report: "无法完成：入口文件不存在。", failureKind: "implementation" });
    expect(ctx.tasks[0]!.status).toBe("failed");
    expect(ctx.tasks[0]!.failureKind).toBe("implementation");
    expect(ctx.taskReports[0]!.verificationWarning).toBeUndefined();
  });

  it("上一任务的落盘不算到下一任务头上（按任务快照差值）", async () => {
    const ctx = makeCtx(makeSixTasks());
    ctx.currentTask!.status = "in_progress";
    ctx.toolCtx.touchedPaths!.push("src/a.ts");
    await advanceTask(ctx, { status: "failed", report: "测试失败。", failureKind: "verification" });
    expect(ctx.currentTask?.id).toBe("t2");
    await advanceTask(ctx, { status: "failed", report: "无法完成：缺少凭据。", failureKind: "implementation" });
    expect(ctx.tasks[1]!.status).toBe("failed");
  });

  it("落盘待修复项进入非错误警告汇总，且不出现旧中断文案", async () => {
    const tasks = makeSixTasks();
    for (const t of tasks) t.status = "completed";
    const ctx = makeCtx(tasks);
    ctx.currentTask = null;
    ctx.taskReports.push({
      taskId: "t1", executionGuidance: "执行 t1", status: "completed",
      verificationWarning: "verification", report: "测试失败：3 个用例未通过。",
    });
    const summary = planWarningSummary(ctx);
    expect(summary).toContain("待修复 1");
    expect(summary).not.toContain("任务清单未完成");
    expect(summary).not.toContain("/6");
    const result = finalizeSuccess(ctx, { lastAssistant: "本轮报告", aborted: false, correctionCount: 0 });
    expect(result.blocked).toBeFalsy();
    expect(result.successRejected).toBeFalsy();
    expect(result.lastAssistant).toContain("待修复");
  });
});

describe("planWarningSummary / finalizeSuccess — 失败汇总是警告而非错误", () => {
  it("失败明细以非错误警告汇总，不再输出「任务清单未完成/未满足的依赖」", () => {
    const tasks = makeSixTasks();
    tasks[0]!.status = "failed";
    tasks[0]!.failureKind = "implementation";
    tasks[0]!.result = "无法完成：入口文件不存在。";
    tasks[1]!.status = "completed";
    tasks[2]!.status = "failed";
    tasks[2]!.failureKind = "verification";
    const ctx = makeCtx(tasks);
    ctx.currentTask = null;
    const summary = planWarningSummary(ctx);
    expect(summary).toBeDefined();
    expect(summary).not.toContain("完成 1/6");
    expect(summary).not.toContain("/6");
    expect(summary).toContain("失败 2");
    expect(summary).toContain("未执行 3");
    expect(summary).not.toContain("任务清单未完成");
    expect(summary).not.toContain("未满足的依赖");
  });

  it("全部完成时不产生警告", () => {
    const tasks = makeSixTasks();
    for (const t of tasks) t.status = "completed";
    const ctx = makeCtx(tasks);
    ctx.currentTask = null;
    expect(planWarningSummary(ctx)).toBeUndefined();
  });

  it("exitNoPendingTasks 收尾：结果非 blocked/aborted，警告进入正文", async () => {
    const tasks = makeSixTasks();
    tasks[0]!.status = "failed";
    tasks[0]!.failureKind = "implementation";
    tasks[0]!.result = "无法完成：入口文件不存在。";
    for (const t of tasks.slice(1)) t.status = "completed";
    const ctx = makeCtx(tasks);
    ctx.currentTask = null;
    ctx.taskReports.push(
      { taskId: "t1", executionGuidance: "执行 t1", status: "failed", failureKind: "implementation", report: "无法完成：入口文件不存在。" },
      { taskId: "t2", executionGuidance: "执行 t2", status: "completed", report: "t2 完成" },
    );
    const result = await exitNoPendingTasks(ctx);
    expect(result.blocked).toBeFalsy();
    expect(result.aborted).toBe(false);
    expect(result.successRejected).toBeFalsy();
    expect(result.blockedReason).toBeUndefined();
  expect(result.lastAssistant).toContain("（任务失败）");
  expect(result.lastAssistant).toContain("失败 1");
  expect(result.lastAssistant).not.toContain("1/6");
  expect(result.lastAssistant).not.toContain("任务清单未完成");
    expect(result.lastAssistant).not.toContain("t2 完成");
  });

  it("finalizeSuccess 对失败清单不再返回 blocked/failed 终态", () => {
    const tasks = makeSixTasks();
    tasks[0]!.status = "failed";
    tasks[0]!.failureKind = "implementation";
    tasks[0]!.result = "无法完成：入口文件不存在。";
    const ctx = makeCtx(tasks);
    ctx.currentTask = null;
    const result = finalizeSuccess(ctx, { lastAssistant: "本轮报告", aborted: false, correctionCount: 0 });
    expect(result.blocked).toBeFalsy();
    expect(result.blockedReason).toBeUndefined();
    expect(result.lastAssistant).toContain("本轮报告");
    expect(result.lastAssistant).toContain("⚠️ 任务清单未全部完成");
  });
});
