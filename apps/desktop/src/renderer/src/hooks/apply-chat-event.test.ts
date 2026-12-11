import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyChatEvent, toolStatusLabel } from "./apply-chat-event";
import { useChatStore } from "../store/chat-store";
import { useSessionStore } from "../store/session-store";
import type { ChatEventDto } from "../../../preload/index";

function resetChat(sessionId = "s1") {
  useChatStore.setState({
    activeSessionId: sessionId,
    bySession: {},
    history: [],
    historyBeforeSeq: null,
    historyHasMore: false,
    historyLoading: false,
    sending: false,
    queuedMessages: [],
    liveEvents: [],
    terminal: [],
    liveStatus: "",
    errorAlert: null,
    taskRun: null,
    dangerousConfirmations: [],
    askRequests: [],
    status: "idle",
    currentStage: null,
    llmRetry: null,
    decomposeFailureNotified: false,
    stopping: false,
    pendingDelete: false,
  });
}

function apply(ev: ChatEventDto, sessionId: string | null = "s1") {
  applyChatEvent(useChatStore.getState(), useSessionStore.getState(), sessionId, ev);
}

describe("error event keeps the running icon while the session is still sending", () => {
  afterEach(() => {
    useChatStore.getState().sanitizeAllSessionStatuses();
  });

  it("keeps a background session running when a forwarded error arrives mid-turn", () => {
    resetChat("focus");
    useChatStore.getState().ensureSession("bg");
    useChatStore.getState().setSending(true, "bg");
    apply({ type: "error", sessionId: "bg", message: "Task may be incomplete: subagent limit reached" }, "bg");

    expect(useChatStore.getState().bySession["bg"]?.status).toBe("running");
    expect(useChatStore.getState().bySession["bg"]?.sending).toBe(true);
    expect(useChatStore.getState().status).toBe("idle");

    useChatStore.getState().setSending(false, "bg");
    expect(useChatStore.getState().bySession["bg"]?.status).toBe("completed");
  });

  it("still resets a stale running icon when no turn is in flight", () => {
    resetChat("s1");
    useChatStore.setState({ status: "running", bySession: { s1: { ...useChatStore.getState().bySession["s1"]!, status: "running" } } });
    apply({ type: "error", sessionId: "s1", message: "boom" }, "s1");

    expect(useChatStore.getState().bySession["s1"]?.status).toBe("idle");
    expect(useChatStore.getState().errorAlert?.message).toBe("boom");
  });
});

describe("task_update progress", () => {
  it("ignores unscoped progress for a versioned Spec document and applies it otherwise", () => {
    const sid = "spec-progress";
    const store = useSessionStore.getState();
    const task = { id: "task_1", executionGuidance: "Verify the change", status: "pending" as const, dependsOn: [], retryCount: 0, maxRetries: 1 };
    const path = ".owncoder/specs/sessions/hash/feature/tasks.md";
    const event = { type: "task_update" as const, sessionId: sid, tasks: [{ ...task, status: "completed" as const }], currentTaskId: null };
    store.setActivePlanMetaBySession(sid, { path, approvedAt: "now", documentDigest: "current", tasks: [task], currentTaskId: null });
    try {
      apply(event);
      expect(store.getActivePlanMetaForSession(sid)?.tasks[0]?.status).toBe("pending");
      store.setActivePlanMetaBySession(sid, { path, approvedAt: "now", tasks: [task], currentTaskId: null });
      apply(event);
      expect(store.getActivePlanMetaForSession(sid)?.tasks[0]?.status).toBe("completed");
    } finally {
      store.setActivePlanMetaBySession(sid, null);
    }
  });
});

describe("applyChatEvent task_run_state", () => {
  beforeEach(() => resetChat());

  it("mirrors task_run_state into taskRun + liveStatus", () => {
    apply({
      type: "task_run_state",
      sessionId: "s1",
      phase: "repairing",
      taskId: "s1",
      verificationStatus: "failed",
      verificationPassed: false,
      verificationSummary: "typecheck failed",
      repairAttempts: 1,
      maxRepairAttempts: 3,
      label: "自动修复中",
      totalDurationMs: 1200,
      metrics: {
        startedAt: "2020-01-01T00:00:00.000Z",
        phaseStartedAtMs: 1,
        phaseDurationsMs: { executing: 800 },
        modelSampleCount: 3,
        toolCallCount: 5,
        retryCount: 1,
        contextCompressionCount: 0,
        verificationFailureReasons: ["typecheck failed"],
        repairCompletedCount: 1,
        repairResolvedCount: 0,
        repairSuccessRate: 0,
        terminalReason: null,
      },
    });

    const next = useChatStore.getState();
    expect(next.liveStatus).toBe("自动修复中");
    expect(next.taskRun).toMatchObject({
      phase: "repairing",
      taskId: "s1",
      verificationStatus: "failed",
      repairAttempts: 1,
      label: "自动修复中",
      totalDurationMs: 1200,
      metrics: {
        modelSampleCount: 3,
        toolCallCount: 5,
        retryCount: 1,
        verificationFailureReasons: ["typecheck failed"],
      },
    });
  });

  it("updates phase snapshot on successive task_run_state events", () => {
    apply({
      type: "task_run_state",
      sessionId: "s1",
      phase: "executing",
      taskId: "s1",
      verificationStatus: "not_run",
      verificationPassed: false,
      verificationSummary: "尚未验证",
      repairAttempts: 0,
      maxRepairAttempts: 3,
      label: "执行中",
    });
    apply({
      type: "task_run_state",
      sessionId: "s1",
      phase: "failed",
      taskId: "s1",
      verificationStatus: "failed",
      verificationPassed: false,
      verificationSummary: "gate",
      repairAttempts: 2,
      maxRepairAttempts: 2,
      label: "失败",
    });

    const next = useChatStore.getState();
    expect(next.taskRun?.phase).toBe("failed");
    expect(next.liveStatus).toBe("失败");
  });
});

describe("applyChatEvent streaming / turn_complete", () => {
  beforeEach(() => resetChat());

  it("atomically upserts thinking and seals before text", () => {
    apply({ type: "thinking_delta", sessionId: "s1", text: "想" });
    apply({ type: "thinking_delta", sessionId: "s1", text: "想一下" });
    apply({ type: "assistant_delta", sessionId: "s1", text: "你好" });

    const events = useChatStore.getState().liveEvents;
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ kind: "thinking", text: "想一下", streaming: false });
    expect(events[1]).toMatchObject({ kind: "text", text: "你好", streaming: true });
  });

  it("分解思考可见但结构化正文不混入聊天流", () => {
    apply({
      type: "stage_start",
      sessionId: "s1",
      id: "d1",
      nodeType: "task_decompose",
      label: "分解",
    });
    apply({ type: "thinking_delta", sessionId: "s1", text: "secret" });
    apply({ type: "assistant_delta", sessionId: "s1", text: "leak" });

    const next = useChatStore.getState();
    expect(next.liveStatus).toBe("");
    expect(next.liveEvents).toEqual([
      expect.objectContaining({ kind: "thinking", text: "secret", stage: "decompose" }),
    ]);
  });

  it("任务分解快照在生产环境同样可见", () => {
    apply({
      type: "task_decomposition",
      sessionId: "s1",
      intent: "理解任务",
      userConstraints: ["仅开发模式显示"],
      relevantHistory: "上次讨论的定位结论",
      tasks: [
        {
          id: "task_1",
          description: "定位任务",
          guidance: "定位",
        },
      ],
      fallback: false,
    });

    const next = useChatStore.getState();
    expect(next.liveStatus).toBe("");
    expect(next.liveEvents).toHaveLength(1);
    expect(next.liveEvents[0]).toMatchObject({
      kind: "decompose",
      decomposition: {
        intent: "理解任务",
        userConstraints: ["仅开发模式显示"],
        fallback: false,
      },
    });
  });

  it("suppresses verification-gate warnings from the top error banner", () => {
    apply({
      type: "warning",
      sessionId: "s1",
      message: "无法报告成功：验证门禁未通过（phase=failed, verification=failed）",
    });
    expect(useChatStore.getState().errorAlert).toBeNull();

    apply({
      type: "warning",
      sessionId: "s1",
      message: "自动修复达到上限（3 次）；## semantic_diff (semantic_diff) ⚠️ packages/core/src/harness/loop/context.ts: 移除了导出 export function isMeaningfulRepoMap",
    });
    expect(useChatStore.getState().errorAlert).toBeNull();

    apply({
      type: "warning",
      sessionId: "s1",
      message: "自动修复达到上限（3 次）；## semantic_diff (semantic_diff) ⚠️ packages/core/src/harness/loop/context.ts: 移除了导出 export function isMeaningfulRepoMap",
    });
    expect(useChatStore.getState().errorAlert).toBeNull();

    apply({ type: "warning", sessionId: "s1", text: "其他警告" } as ChatEventDto);
    apply({ type: "warning", sessionId: "s1", message: "其他警告" });
    expect(useChatStore.getState().errorAlert?.message).toBe("其他警告");
  });

  it("suppresses verification-gate errors from the top error banner", () => {
    apply({
      type: "error",
      sessionId: "s1",
      message: "无法报告成功：验证门禁未通过（phase=failed, verification=failed）",
    });
    expect(useChatStore.getState().errorAlert).toBeNull();
    expect(useChatStore.getState().liveStatus).toBe("");
  });

  it("suppresses JSON-serialized verification-gate errors from the top error banner", () => {
    apply({
      type: "error",
      sessionId: "s1",
      message: JSON.stringify({
        code: "UNKNOWN",
        message: "无法报告成功：验证门禁未通过（phase=failed, verification=failed, checks=2, repairAttempts=3/3）",
      }),
    });
    expect(useChatStore.getState().errorAlert).toBeNull();
  });

  it("shows verification failure only in the LLM body, not the error banner", () => {
    apply({
      type: "assistant_delta",
      sessionId: "s1",
      text: "src/foo.ts 验证失败",
    });
    const next = useChatStore.getState();
    expect(next.errorAlert).toBeNull();
    expect(next.liveEvents).toEqual([
      expect.objectContaining({ kind: "text", text: "src/foo.ts 验证失败", streaming: true }),
    ]);
  });

  it("回合完成清理回合内确认，但不清理交付后的资料确认", () => {
    const store = useChatStore.getState();
    const request = { sessionId: "s1", question: "确认？", options: [], allowFreeText: false };
    store.setSending(true, "s1");
    store.pushAskRequest({ ...request, requestId: "ordinary" }, "s1");
    store.pushAskRequest({ ...request, requestId: "maintenance", afterTurn: true }, "s1");
    apply({ type: "turn_complete", sessionId: "s1", parts: [], metadata: {} });
    expect(useChatStore.getState().askRequests.map(({ requestId }) => requestId)).toEqual(["maintenance"]);
    store.removeAskRequest("maintenance", "s1");
    expect(useChatStore.getState().askRequests).toEqual([]);
  });

  it("turn_complete keeps the final report and removes prior process events", () => {
    apply({
      type: "task_decomposition",
      sessionId: "s1",
      intent: "任务意图",
      userConstraints: [],
      relevantHistory: "",
      tasks: [],
      fallback: false,
    });
    apply({ type: "thinking_delta", sessionId: "s1", text: "t" });
    apply({ type: "assistant_delta", sessionId: "s1", text: "a" });
    useChatStore.getState().setSending(true, "s1");

    apply({
      type: "turn_complete",
      sessionId: "s1",
      parts: [{ type: "text", text: "done" }],
      metadata: {},
    });

    const next = useChatStore.getState();
    expect(next.sending).toBe(true);
    expect(next.liveEvents).toHaveLength(1);
    expect(next.liveEvents[0]).toMatchObject({ kind: "decompose" });
    expect(next.liveEvents.some((event) => event.kind === "text" || event.kind === "thinking" || event.kind === "structured")).toBe(false);
  });

  it("轮次收口后迟到的 thinking_delta 不重建 streaming 思考块", () => {
    useChatStore.getState().ensureSession("s1");
    useChatStore.getState().setSending(true, "s1");
    apply({ type: "thinking_delta", sessionId: "s1", text: "想" });
    expect(useChatStore.getState().bySession["s1"]?.liveEvents.some((e) => e.kind === "thinking" && e.streaming)).toBe(true);

    // 收尾：turn_complete seal 掉 thinking，随后 finishChatRun 把 sending 翻 false。
    apply({ type: "turn_complete", sessionId: "s1", parts: [{ type: "text", text: "done" }], metadata: {} });
    useChatStore.getState().setSending(false, "s1");
    // 已提交历史由 sendChat IPC 结果写入（applyChatResult），此处 seed 一条模拟收尾完成。
    useChatStore.getState().setHistory([{ role: "assistant", content: "done", turnId: "t1" }], "s1");
    const sealed = useChatStore.getState().bySession["s1"]!;
    expect(sealed.sending).toBe(false);
    expect(sealed.history.length).toBeGreaterThan(0);
    expect(sealed.liveEvents.some((e) => e.kind === "thinking")).toBe(false);

    // 迟到的思考 / 正文 delta：不得重新创建 streaming 块（否则「思考中…」残留）。
    apply({ type: "thinking_delta", sessionId: "s1", text: "迟到的思考" });
    apply({ type: "assistant_delta", sessionId: "s1", text: "迟到的正文" });
    const rt = useChatStore.getState().bySession["s1"]!;
    expect(rt.liveEvents.some((e) => e.kind === "thinking" && e.streaming)).toBe(false);
    expect(rt.liveEvents.some((e) => e.kind === "text" && e.streaming)).toBe(false);
  });
});

/**
 * Closest-to-E2E path available without Electron Playwright:
 * simulate agent file edit -> verification failure -> UI taskRun/liveStatus
 * (failed / repairing) via the same applyChatEvent entry the hook uses.
 */
describe("applyChatEvent 工具失败详情", () => {
  beforeEach(() => resetChat());

  it.each([false, true])("完整保留失败输出，包括头部原因；子代理=%s", (grouped) => {
    const subagent = grouped ? { id: "sub-1", agentType: "Explore", task: "find" } : undefined;
    const output = "Error: ENOENT: maku-framework 不存在\n" + "诊断详情\n".repeat(10_000);
    apply({ type: "tool_start", sessionId: "s1", id: "t-1", name: "glob", args: { file_path: "maku-framework", pattern: "**/BaseEntity.java" }, subagent });
    apply({ type: "tool_end", sessionId: "s1", id: "t-1", name: "glob", ok: false, output, subagent });

    const event = useChatStore.getState().liveEvents[0];
    const tool = event?.kind === "tool" ? event.tool : event?.kind === "subagent" ? event.group.tools[0] : undefined;
    expect(tool).toMatchObject({ status: "error", output });
  });

  it.each([false, true])("后到空失败事件不会覆盖已有原因，新的真实原因仍会更新；子代理=%s", (grouped) => {
    const subagent = grouped ? { id: "sub-1", agentType: "Explore", task: "find" } : undefined;
    const output = "Error: glob 路径不存在：maku-framework (ENOENT)";
    const result = { type: "tool_end" as const, sessionId: "s1", id: "t-1", name: "glob", ok: false, subagent };
    const currentTool = () => {
      const event = useChatStore.getState().liveEvents[0];
      return event?.kind === "tool" ? event.tool : event?.kind === "subagent" ? event.group.tools[0] : undefined;
    };
    apply({ type: "tool_start", sessionId: "s1", id: "t-1", name: "glob", args: {}, subagent });
    apply({ ...result, output });
    for (const empty of ["", " \n\t"]) {
      apply({ ...result, output: empty });
      expect(currentTool()).toMatchObject({ status: "error", output });
    }
    apply({ ...result, output: "Error: 新的真实原因" });
    expect(currentTool()?.output).toBe("Error: 新的真实原因");
  });
});

describe("applyChatEvent subagent grouping", () => {
  beforeEach(() => resetChat());

  it.each(["Planner finished", "Planner partial result: subagent finished without producing a report"])(
    "保留 Planner 输入，即使没有工具或报告：%s", (report) => {
      const input = { userMessage: "完整任务\n第二行", systemPromptOverride: "系统提示词\n索引导航" };
      apply({ type: "stage_start", sessionId: "s1", id: "planner-1", nodeType: "subagent", label: "Planner", subagentInput: input });
      expect(useChatStore.getState().liveEvents[0]).toMatchObject({ kind: "subagent", group: { input, status: "running" } });
      const ok = report === "Planner finished";
      apply({ type: "stage_done", sessionId: "s1", id: "planner-1", nodeType: "subagent", label: "Planner finished", ok });
      expect(useChatStore.getState().liveEvents[0]).toMatchObject({ kind: "subagent", group: { input, status: ok ? "done" : "error" } });
      apply({ type: "turn_complete", sessionId: "s1", parts: [], metadata: {} } as ChatEventDto);
      // 轮次收口只保留 decompose：subagent / 工具过程改由已提交 history 出块，
      // 否则会在最终报告下方重复渲染探索卡片。
      expect(useChatStore.getState().liveEvents).toEqual([]);
    },
  );

  it("routes Explore tool events into a grouped card", () => {
    const subagent = { id: "sub-1", agentType: "Explore", task: "find the loop" };
    apply({
      type: "tool_start",
      sessionId: "s1",
      id: "t-1",
      name: "read_file",
      args: { file_path: "a.ts" },
      subagent,
    });
    apply({
      type: "tool_end",
      sessionId: "s1",
      id: "t-1",
      name: "read_file",
      ok: true,
      output: "content",
      subagent,
    });

    const events = useChatStore.getState().liveEvents;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "subagent",
      group: {
        id: "sub-1",
        agentType: "Explore",
        task: "find the loop",
        status: "running",
        tools: [
          { id: "t-1", name: "read_file", status: "done", output: "content" },
        ],
      },
    });
  });

  it("单个工具失败不把分组标 error，终态由 stage_done 成败决定", () => {
    const subagent = { id: "sub-1", agentType: "Explore", task: "find" };
    apply({
      type: "tool_start",
      sessionId: "s1",
      id: "t-1",
      name: "grep",
      args: { pattern: "x" },
      subagent,
    });
    apply({
      type: "tool_end",
      sessionId: "s1",
      id: "t-1",
      name: "grep",
      ok: false,
      output: "Error: boom",
      subagent,
    });

    // 工具自身标 error，但组保持 running（LLM 可能下一步自行修正重试）
    const group = useChatStore.getState().liveEvents.find((e) => e.kind === "subagent");
    expect(group).toMatchObject({
      group: { status: "running", tools: [{ status: "error" }] },
    });

    // 节点结束时按 stage_done 的 ok 收口为 error
    apply({
      type: "stage_done",
      sessionId: "s1",
      id: "sub-1",
      nodeType: "subagent",
      label: "Explore failed",
      ok: false,
    });
    expect(useChatStore.getState().liveEvents[0]).toMatchObject({ group: { status: "error" } });
  });

  it("closes the group on the matching subagent stage_done", () => {
    const subagent = { id: "sub-1", agentType: "Explore", task: "find" };
    apply({
      type: "tool_start",
      sessionId: "s1",
      id: "t-1",
      name: "grep",
      args: { pattern: "x" },
      subagent,
    });
    apply({
      type: "tool_end",
      sessionId: "s1",
      id: "t-1",
      name: "grep",
      ok: true,
      output: "hit",
      subagent,
    });
    apply({
      type: "stage_done",
      sessionId: "s1",
      id: "sub-1",
      nodeType: "subagent",
      label: "Explore finished",
    });

    const events = useChatStore.getState().liveEvents;
    expect(events[0]).toMatchObject({ group: { status: "done" } });
  });
});

describe("E2E-ish: agent edit -> verification fail -> UI failed/repairing", () => {
  beforeEach(() => {
    resetChat("s-e2e");
    useChatStore.getState().setSending(true, "s-e2e");
  });

  it("surfaces repairing after file-modifying tool + failed verification", () => {
    const sid = "s-e2e";

    // Agent starts executing
    apply(
      {
        type: "task_run_state",
        sessionId: sid,
        phase: "executing",
        taskId: sid,
        verificationStatus: "not_run",
        verificationPassed: false,
        verificationSummary: "尚未验证",
        repairAttempts: 0,
        maxRepairAttempts: 3,
        label: "执行中…",
      },
      sid,
    );

    // Real agent edits a file
    apply(
      {
        type: "tool_start",
        sessionId: sid,
        id: "tool-1",
        name: "apply_patch",
        args: { path: "src/foo.ts" },
      },
      sid,
    );
    expect(useChatStore.getState().liveStatus).toBe(
      toolStatusLabel("running", "apply_patch", { path: "src/foo.ts" }),
    );

    apply(
      {
        type: "tool_end",
        sessionId: sid,
        id: "tool-1",
        name: "apply_patch",
        ok: true,
        output: "patched",
      },
      sid,
    );

    // Post-edit verification
    apply(
      {
        type: "task_run_state",
        sessionId: sid,
        phase: "verifying",
        taskId: sid,
        verificationStatus: "not_run",
        verificationPassed: false,
        verificationSummary: "运行验证…",
        repairAttempts: 0,
        maxRepairAttempts: 3,
        label: "验证中…",
      },
      sid,
    );
    expect(useChatStore.getState().taskRun?.phase).toBe("verifying");
    expect(useChatStore.getState().liveStatus).toBe("验证中…");

    // Verification failed -> auto-repair
    apply(
      {
        type: "task_run_state",
        sessionId: sid,
        phase: "repairing",
        taskId: sid,
        verificationStatus: "failed",
        verificationPassed: false,
        verificationSummary: "typecheck failed: Cannot find name 'x'",
        repairAttempts: 1,
        maxRepairAttempts: 3,
        label: "自动修复中…",
      },
      sid,
    );

    let ui = useChatStore.getState();
    expect(ui.taskRun).toMatchObject({
      phase: "repairing",
      verificationStatus: "failed",
      verificationPassed: false,
      verificationSummary: "typecheck failed: Cannot find name 'x'",
      repairAttempts: 1,
      label: "自动修复中…",
    });
    expect(ui.liveStatus).toBe("自动修复中…");
    // File-modifying tool still visible in the live stream
    expect(ui.liveEvents.some((e) => e.kind === "tool" && e.tool.name === "apply_patch")).toBe(true);

    // Exhausted repairs -> failed (UI must show 失败)
    apply(
      {
        type: "task_run_state",
        sessionId: sid,
        phase: "failed",
        taskId: sid,
        verificationStatus: "failed",
        verificationPassed: false,
        verificationSummary: "typecheck failed: Cannot find name 'x'",
        repairAttempts: 3,
        maxRepairAttempts: 3,
        label: "失败",
      },
      sid,
    );

    ui = useChatStore.getState();
    expect(ui.taskRun?.phase).toBe("failed");
    expect(ui.liveStatus).toBe("失败");
    expect(ui.taskRun?.verificationStatus).toBe("failed");
  });
});


describe("最终报告历史回填去重", () => {
  beforeEach(() => resetChat("report-session"));

  it("对话结束首次回填时同一最终报告只显示一份", () => {
    const report = {
      id: "final-report-1",
      role: "assistant" as const,
      content: "最终报告：修复完成",
    };

    useChatStore.getState().setHistory([
      { role: "user", id: "user-1", content: "修复问题" },
      report,
      report,
    ], "report-session");

    const history = useChatStore.getState().bySession["report-session"]?.history ?? [];
    expect(history.filter((turn) => turn.id === "final-report-1")).toHaveLength(1);
    expect(history).toEqual([
      { role: "user", id: "user-1", content: "修复问题" },
      report,
    ]);
  });

  it("切换到其它会话再返回后最终报告仍只有一份", () => {
    const report = {
      id: "final-report-2",
      role: "assistant" as const,
      content: "最终报告：验证通过",
    };

    useChatStore.getState().setHistory([report, report], "report-session");
    useChatStore.getState().setActiveSession("other-session");
    useChatStore.getState().setActiveSession("report-session");

    const history = useChatStore.getState().history;
    expect(history.filter((turn) => turn.id === "final-report-2")).toHaveLength(1);
    expect(history[0]).toEqual(report);
  });
});


describe("任务分解失败提示", () => {
  beforeEach(() => resetChat());
  const failureMessage = "任务分解失败，未能生成可靠计划。可检查模型配置或网络后重新发送请求。";
  const start: ChatEventDto = { type: "stage_start", id: "d1", nodeType: "task_decompose", label: "分解" };
  const failed: ChatEventDto = { type: "stage_done", id: "d1", nodeType: "task_decompose", label: "分解", ok: false };
  const result = (fallback: boolean): ChatEventDto => ({
    type: "task_decomposition", intent: "任务意图", userConstraints: [], relevantHistory: "", tasks: [], fallback,
  });

  it.each([false, true])("生产模式=%s 时回退均显示可操作提示且不中断执行", (production) => {
    const oldDev = import.meta.env.DEV;
    import.meta.env.DEV = !production;
    try {
      useChatStore.getState().setSending(true, "s1");
      apply(start);
      apply(result(true));
      const state = useChatStore.getState();
      expect(state.errorAlert?.message).toBe(failureMessage);
      expect(state.errorAlert?.detail).toBeUndefined();
      expect(state.sending).toBe(true);
      expect(state.liveEvents.filter((e) => e.kind === "decompose")).toHaveLength(1);
    } finally {
      import.meta.env.DEV = oldDev;
    }
  });

  it("明确阶段失败会提示，重复事件及关闭后的重复处理不重弹", () => {
    apply(start);
    apply(result(true));
    const first = useChatStore.getState().errorAlert;
    apply(failed);
    expect(useChatStore.getState().errorAlert).toBe(first);
    useChatStore.getState().setErrorAlert(null, "s1");
    apply(result(true));
    apply(failed);
    expect(useChatStore.getState().errorAlert).toBeNull();
    apply(start);
    apply(failed);
    expect(useChatStore.getState().errorAlert?.message).toBe(failureMessage);
  });

  it("分解异常使用安全文案，即使思考清空状态文字也能识别分解阶段", () => {
    apply(start);
    apply({ type: "thinking_delta", text: "分析" });
    apply({ type: "error", message: "private-stack: secret token" });
    expect(useChatStore.getState().errorAlert?.message).toBe(failureMessage);
    expect(useChatStore.getState().errorAlert?.detail).toBeUndefined();
    useChatStore.getState().setErrorAlert(null, "s1");
    apply(failed);
    expect(useChatStore.getState().errorAlert).toBeNull();
  });

  it("成功和合法无需任务不提示，也不覆盖其它错误", () => {
    apply(start);
    apply(result(false));
    apply({ ...failed, ok: true });
    expect(useChatStore.getState().errorAlert).toBeNull();
    useChatStore.getState().setErrorAlert({ code: "UNKNOWN", message: "其它错误" } as never, "s1");
    apply(result(false));
    expect(useChatStore.getState().errorAlert?.message).toBe("其它错误");
  });

  it("后台会话失败只通知对应会话，切换后仍不重复弹出", () => {
    apply(start, "s2");
    apply(failed, "s2");
    expect(useChatStore.getState().errorAlert).toBeNull();
    expect(useChatStore.getState().bySession.s2?.errorAlert?.message).toBe(failureMessage);
    useChatStore.getState().setActiveSession("s2");
    useChatStore.getState().setErrorAlert(null, "s2");
    apply(failed, "s2");
    expect(useChatStore.getState().errorAlert).toBeNull();
  });

  it("停止和删除中的请求不提示分解失败", () => {
    apply(start);
    useChatStore.getState().patchLiveState(() => ({ stopping: true }), "s1");
    apply(result(true));
    apply(failed);
    expect(useChatStore.getState().errorAlert).toBeNull();
    useChatStore.getState().patchLiveState(() => ({ stopping: false, pendingDelete: true }), "s1");
    apply(failed);
    expect(useChatStore.getState().errorAlert).toBeNull();
  });

  it("非分解错误保持原有行为", () => {
    apply({ type: "error", message: "其它异常" });
    expect(useChatStore.getState().errorAlert?.message).toBe("其它异常");
  });
});


describe("LLM 失败重试提示", () => {
  beforeEach(() => {
    resetChat();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2020-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const retryEvent = {
    type: "llm_retry",
    attempt: 1,
    maxRetries: 3,
    delayMs: 3000,
    reason: "timeout",
  } as const;

  it("记录重试次数与绝对重试时刻，并清空「思考中…」状态文字", () => {
    apply({ type: "thinking_delta", text: "想" });
    useChatStore.getState().patchLiveState(() => ({ liveStatus: "思考中…" }), "s1");

    apply({ ...retryEvent });

    const next = useChatStore.getState();
    expect(next.liveStatus).toBe("");
    expect(next.llmRetry).toEqual({
      attempt: 1,
      maxRetries: 3,
      // delayMs 转成绝对时间戳，界面据此每秒刷新倒计时
      retryAt: Date.now() + 3000,
      reason: "timeout",
    });
  });

  it("连续重试事件以后到者为准", () => {
    apply({ ...retryEvent });
    apply({ ...retryEvent, attempt: 2, delayMs: 6000, reason: "http_503" });

    expect(useChatStore.getState().llmRetry).toMatchObject({
      attempt: 2,
      maxRetries: 3,
      retryAt: Date.now() + 6000,
      reason: "http_503",
    });
  });

  it("模型重新出字或开始工具调用即撤掉倒计时", () => {
    apply({ ...retryEvent });
    apply({ type: "thinking_delta", text: "继续想" });
    expect(useChatStore.getState().llmRetry).toBeNull();

    apply({ ...retryEvent });
    apply({ type: "assistant_delta", text: "回答" });
    expect(useChatStore.getState().llmRetry).toBeNull();

    apply({ ...retryEvent });
    apply({ type: "tool_start", id: "c1", name: "read_file", args: {} });
    expect(useChatStore.getState().llmRetry).toBeNull();
  });

  it("封口流式内容时清空重试提示", () => {
    apply({ ...retryEvent });
    useChatStore.getState().sealAllStreaming("s1");
    expect(useChatStore.getState().llmRetry).toBeNull();
  });

  it("后台会话的重试只写入该会话运行时，不污染焦点镜像", () => {
    apply({ ...retryEvent }, "s2");

    expect(useChatStore.getState().llmRetry).toBeNull();
    expect(useChatStore.getState().bySession.s2?.llmRetry).toMatchObject({ attempt: 1, reason: "timeout" });
  });
});


describe("applyChatEvent project_information stage_done", () => {
  beforeEach(() => resetChat());

  const stage = {
    sessionId: "s1",
    id: "project-information-t1",
    nodeType: "project_information",
    label: "生成项目信息",
  } as const;

  function seedDraftProcess() {
    apply({ type: "stage_start", ...stage });
    apply({ type: "thinking_delta", sessionId: "s1", text: "分析项目结构" });
    apply({ type: "tool_start", sessionId: "s1", id: "c1", name: "read_file", args: { path: "package.json" } });
    apply({ type: "tool_end", sessionId: "s1", id: "c1", name: "read_file", ok: true, output: "{}" });
    expect(useChatStore.getState().liveEvents.length).toBeGreaterThan(0);
  }

  it("成功终态（ok: true）清空生成过程与进度态", () => {
    seedDraftProcess();

    apply({ type: "stage_done", ...stage, ok: true });

    const next = useChatStore.getState();
    expect(next.liveEvents).toEqual([]);
    expect(next.liveStatus).toBe("");
    expect(next.currentStage).toBeNull();
  });

  it("失败/中止终态（无 ok 字段）保留过程供排查", () => {
    seedDraftProcess();

    apply({ type: "stage_done", ...stage });

    const next = useChatStore.getState();
    expect(next.liveEvents.map((e) => e.kind)).toEqual(["thinking", "tool"]);
    expect(next.currentStage).toBeNull();
  });

  it("其他阶段的成功终态不清空 live 过程", () => {
    seedDraftProcess();

    apply({ type: "stage_done", sessionId: "s1", id: "react-t1", nodeType: "react", label: "执行", ok: true });

    expect(useChatStore.getState().liveEvents.length).toBeGreaterThan(0);
  });
});
