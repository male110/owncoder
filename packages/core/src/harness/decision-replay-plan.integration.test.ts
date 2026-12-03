import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defaultReactSteps } from "@owncoder/settings";
import { chatCompletionStream } from "@owncoder/llm";
import { executeTool } from "./execute.ts";
import { runReActLoop } from "./loop/react.ts";
import { clearGuardedReplaySessions, getGuardedReplayStatus } from "./decision-replay-store.ts";
import type { ChatTurn, ReActLoopArgs, TurnEvent } from "./loop/types.ts";

vi.mock("@owncoder/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("@owncoder/llm")>(),
  chatCompletionStream: vi.fn(),
  writeEventLog: vi.fn(),
}));
vi.mock("./execute.ts", () => ({ executeTool: vi.fn() }));

const PLAN_BODY = JSON.stringify({
  candidates: [
    {
      candidate_id: "A", predecessor_id: "root", tool: "read_file",
      arguments: { file_path: "src/second.ts" },
      guard: { stdout_contains: "marker" }, required_receipt_fields: ["stdout"],
      expected_local_cost: { selector_upper_tokens: 512 }, dependency_ids: [],
    },
    {
      candidate_id: "B", predecessor_id: "A", tool: "read_file",
      arguments: { file_path: "src/third.ts" },
      guard: { stdout_contains: "marker" }, required_receipt_fields: ["stdout"],
      expected_local_cost: { selector_upper_tokens: 512 }, dependency_ids: ["A"],
    },
  ],
});

interface SharedLoop {
  root?: string;
  sessionId?: string;
  history?: ChatTurn[];
  rootFile?: string;
  moreToolCalls?: string[];
  firstResponseText?: string;
  firstResponse?: Awaited<ReturnType<typeof chatCompletionStream>>;
}

function toolResponse(file: string) {
  return {
    usage: undefined,
    choices: [{
      message: {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: `call_${file.replace(/[^\w]/g, "_")}`, type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ file_path: file }) },
        }],
      },
      finish_reason: "tool_calls",
    }],
  } as Awaited<ReturnType<typeof chatCompletionStream>>;
}

async function runLoop(content: string, opts: Partial<ReActLoopArgs["opts"]> = {}, maxIter = 4, shared: SharedLoop = {}) {
  const root = shared.root ?? mkdtempSync(join(tmpdir(), "replay-loop-"));
  const history: ChatTurn[] = shared.history ?? [{ role: "user", content: "按已知计划读取文件" }];
  const events: TurnEvent[] = [];
  vi.mocked(chatCompletionStream).mockResolvedValue({
    usage: undefined,
    choices: [{ message: { role: "assistant", content: "收尾。" }, finish_reason: "stop" }],
  } as Awaited<ReturnType<typeof chatCompletionStream>>);
  vi.mocked(chatCompletionStream).mockResolvedValueOnce(shared.firstResponse ?? (shared.firstResponseText !== undefined
    ? {
      usage: undefined,
      choices: [{ message: { role: "assistant", content: shared.firstResponseText }, finish_reason: "stop" }],
    } as Awaited<ReturnType<typeof chatCompletionStream>>
    : {
      usage: undefined,
      choices: [{
        message: {
          role: "assistant",
          content,
          tool_calls: [{
            id: "call_root", type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ file_path: shared.rootFile ?? "src/root.ts" }) },
          }],
        },
        finish_reason: "tool_calls",
      }],
    } as Awaited<ReturnType<typeof chatCompletionStream>>));
  for (const file of shared.moreToolCalls ?? []) {
    vi.mocked(chatCompletionStream).mockResolvedValueOnce(toolResponse(file));
  }
  const args = {
    opts: {
      mode: "spec", sessionId: shared.sessionId ?? "plan-test", userMessage: "按已知计划读取文件",
      onEvent: (ev: TurnEvent) => events.push(ev), guardedReplay: [], ...opts,
    },
    model: { model: "test-model", baseUrl: "http://localhost" },
    messages: [{ role: "user", content: "按已知计划读取文件" }],
    history,
    toolsFinal: [{ type: "function", function: { name: "read_file", description: "读取文件", parameters: { type: "object", properties: {} } } }],
    toolCtx: { workspaceRoot: root },
    maxIter,
    stageId: "react",
    reasoningTrace: { steps: [] },
    memory: { addToolOutput: vi.fn() },
    tracer: { startSpan: vi.fn(), endSpan: vi.fn(), recordTokenUsage: vi.fn(), addEvent: vi.fn(), recordError: vi.fn() },
    plan: null,
    correctionCount: 0,
    reactSteps: defaultReactSteps().map((step) => ({ ...step, enabled: !["git_snapshot", "auto_fix"].includes(step.id) })),
  } as unknown as ReActLoopArgs;
  const result = await runReActLoop(args);
  return { history, events, result, root };
}

function executedEvents(events: TurnEvent[]) {
  return events.filter((ev): ev is Extract<TurnEvent, { type: "guarded_replay" }> =>
    ev.type === "guarded_replay" && ev.outcome === "executed");
}

describe("CHISEL_PLAN 供给侧集成", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGuardedReplaySessions();
    delete process.env.OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE;
    vi.mocked(executeTool).mockResolvedValue({ ok: true, output: "file content with marker" });
  });

  it("模型声明 CHISEL_PLAN 后按 DAG 连续命中 replay，不再发模型请求", async () => {
    const { events, history } = await runLoop(`计划如下。\n<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`, {}, 3);
    // 3 轮迭代 = root 慢轮 + A/B 两次 replay；DAG 耗尽前不发第二次模型请求。
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    expect(executeTool).toHaveBeenCalledTimes(3);
    const executed = executedEvents(events);
    expect(executed).toHaveLength(2);
    expect(executed[0]).toMatchObject({ reason: "single_candidate_exempt", toolName: "read_file" });
    expect(executed[0]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_A$/);
    expect(executed[1]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_B$/);
    // counters 快照含本次 certified 自增（修正滞后一拍：事件延后至证书结算后发）。
    expect(executed[0]!.counters).toMatchObject({ substitutions_issued: 1, substitutions_certified: 1 });
    expect(executed[1]!.counters).toMatchObject({ substitutions_issued: 2, substitutions_certified: 2 });
    expect(history.filter((turn) => turn.role === "tool").map((turn) => turn.toolArgs)).toEqual([
      { file_path: "src/root.ts" }, { file_path: "src/second.ts" }, { file_path: "src/third.ts" },
    ]);
  });

  it("守卫不成立时不回放，回到慢模型路径", async () => {
    vi.mocked(executeTool).mockResolvedValue({ ok: true, output: "no matching evidence" });
    const { events } = await runLoop(`<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`, {}, 2);
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(expect.objectContaining({
      type: "guarded_replay", outcome: "fallback", reason: "no_matching_record",
    }));
  });

  it("非法声明 fail-closed：invalid_bank 事件，root 工具照常执行，响应不受影响", async () => {
    const bad = JSON.stringify({ candidates: [{ candidate_id: "A", predecessor_id: "Z", tool: "read_file", arguments: {}, guard: { stdout_contains: "x" }, required_receipt_fields: ["stdout"], expected_local_cost: { selector_upper_tokens: 1 }, dependency_ids: [] }] });
    const { events } = await runLoop(`<CHISEL_PLAN>${bad}</CHISEL_PLAN>`, {}, 2);
    expect(events).toContainEqual(expect.objectContaining({
      type: "guarded_replay", outcome: "fallback", reason: "invalid_bank",
    }));
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
  });

  it("guardedReplayPlan=false 时忽略声明，不产生计划回放", async () => {
    const { events } = await runLoop(`<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`, { guardedReplayPlan: false }, 2);
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executedEvents(events)).toEqual([]);
  });

  it("声明轮 root 成功执行但同批含被过滤调用时，仍按 root id 锚定回执顺 DAG 回放", async () => {
    // 真实宿主常见形态：声明 CHISEL_PLAN 的同一轮里，root 之外还有一个会被
    // 过滤的调用（此处用未知工具）。root 原生回执必须按 id 锚定为前驱，
    // 不因「解析出多个调用 / 批次残余」而断供（missing_receipt 回归用例）。
    const multiRoot = {
      usage: undefined,
      choices: [{
        message: {
          role: "assistant",
          content: `计划如下。\n<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`,
          tool_calls: [
            { id: "call_root", type: "function", function: { name: "read_file", arguments: JSON.stringify({ file_path: "src/root.ts" }) } },
            { id: "call_bogus", type: "function", function: { name: "not_a_real_tool", arguments: "{}" } },
          ],
        },
        finish_reason: "tool_calls",
      }],
    } as Awaited<ReturnType<typeof chatCompletionStream>>;
    const { events } = await runLoop("", {}, 3, { firstResponse: multiRoot, sessionId: "s-multi-root" });
    const executed = executedEvents(events);
    expect(executed).toHaveLength(2);
    expect(executed[0]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_A$/);
    expect(executed[1]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_B$/);
    // root 一次慢调用 + A/B 两次回放 = 3 次工具执行，仅 1 次模型请求。
    expect(executeTool).toHaveBeenCalledTimes(3);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
  });

  it("声明轮同批多个合法调用：按声明前首个调用锚定 root，下一轮命中回放（hit≥1）", async () => {
    // 真实宿主最常见形态：模型声明 CHISEL_PLAN 后同批发起多个并行 read_file。
    // 此前该形态整声明作废（invalid_bank），后续轮全部 no_matching_record。
    const multiNative = {
      usage: undefined,
      choices: [{
        message: {
          role: "assistant",
          content: `计划如下。\n<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`,
          tool_calls: [
            { id: "call_root", type: "function", function: { name: "read_file", arguments: JSON.stringify({ file_path: "src/root.ts" }) } },
            { id: "call_sibling", type: "function", function: { name: "read_file", arguments: JSON.stringify({ file_path: "src/sibling.ts" }) } },
          ],
        },
        finish_reason: "tool_calls",
      }],
    } as Awaited<ReturnType<typeof chatCompletionStream>>;
    const { events } = await runLoop("", {}, 3, { firstResponse: multiNative, sessionId: "s-multi-native" });
    const executed = executedEvents(events);
    expect(executed.length).toBeGreaterThanOrEqual(1);
    expect(executed[0]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_A$/);
    expect(executed[1]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_B$/);
    expect(events.some((ev) => ev.type === "guarded_replay" && ev.outcome === "fallback" && ev.reason === "invalid_bank")).toBe(false);
    // root+同批调用 2 次慢执行 + A/B 两次回放 = 4 次工具执行，仅 1 次模型请求。
    expect(executeTool).toHaveBeenCalledTimes(4);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
  });

  it("exploreLoop 子代理同样走 HarnessMM：声明后顺 DAG 回放，不再发模型请求", async () => {
    const { events } = await runLoop(`计划如下。\n<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`, { exploreLoop: true }, 3, { sessionId: "s-explore" });
    // 子 agent 循环：root 慢轮 + A/B 两次回放，仅 1 次模型请求；
    // banks_authored ≥1 证明 replaySession 已加载（bank 计数依赖非 null session）。
    const executed = executedEvents(events);
    expect(executed.length).toBeGreaterThanOrEqual(1);
    expect(executed[0]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_A$/);
    expect(executed[0]!.counters!.banks_authored).toBeGreaterThanOrEqual(1);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    expect(executeTool).toHaveBeenCalledTimes(3);
  });

  it("exploreLoop 子代理的 plan 落 journal：store 清空、无转录后仍顺 DAG 回放", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-explore-life-"));
    // 首循环只执行 root（maxIter=1），plan 已声明但未消费，落 journal。
    const first = await runLoop(`<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`, { exploreLoop: true }, 1, { root, sessionId: "s-explore-life" });
    expect(executedEvents(first.events)).toEqual([]);
    clearGuardedReplaySessions();
    vi.mocked(chatCompletionStream).mockClear();
    vi.mocked(executeTool).mockClear();
    // 第二次 exploreLoop 循环（无转录）：从 journal 恢复 plan，迭代 0/1 直接
    // 回放 A/B，迭代 2 才发模型请求收尾——证明子 agent 的持久化链路生效。
    const second = await runLoop("", { exploreLoop: true }, 3, { root, sessionId: "s-explore-life", history: [], firstResponseText: "收尾。" });
    const resumed = executedEvents(second.events);
    expect(resumed).toHaveLength(2);
    expect(resumed[0]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_A$/);
    expect(resumed[1]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_B$/);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    expect(executeTool).toHaveBeenCalledTimes(2);
  });
});

describe("reasoning 双通道与 objective 联合字节门接线（controller.mjs:L323-326 / L513-519）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGuardedReplaySessions();
    delete process.env.OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE;
    vi.mocked(executeTool).mockResolvedValue({ ok: true, output: "file content with marker" });
  });

  function reasoningResponse(reasoning: string) {
    return {
      usage: undefined,
      choices: [{
        message: {
          role: "assistant",
          content: "",
          reasoning_content: reasoning,
          tool_calls: [{
            id: "call_root", type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ file_path: "src/root.ts" }) },
          }],
        },
        finish_reason: "tool_calls",
      }],
    } as Awaited<ReturnType<typeof chatCompletionStream>>;
  }

  it("声明只在 reasoning_content 通道时同样进入 DAG 回放，reasoning 不并入助手输出", async () => {
    const { events, history } = await runLoop("", {}, 3, {
      firstResponse: reasoningResponse(`思考：<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`),
      sessionId: "s-reasoning",
    });
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    const executed = executedEvents(events);
    expect(executed).toHaveLength(2);
    expect(executed[0]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_A$/);
    expect(history.some((turn) => turn.role === "assistant" && turn.content.includes("<CHISEL_PLAN>"))).toBe(false);
  });

  it("reasoning 声明落 journal：store 清空、无转录后仍可恢复 plan 顺 DAG 回放", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-reason-life-"));
    await runLoop("", {}, 1, {
      root, sessionId: "s-reason-life",
      firstResponse: reasoningResponse(`<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`),
    });
    clearGuardedReplaySessions();
    vi.mocked(chatCompletionStream).mockClear();
    vi.mocked(executeTool).mockClear();
    const second = await runLoop("", {}, 3, {
      root, sessionId: "s-reason-life", history: [], firstResponseText: "收尾。",
    });
    const executed = executedEvents(second.events);
    expect(executed).toHaveLength(2);
    expect(executed[0]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_A$/);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
  });

  it("objective+candidates 超联合预算：invalid_bank fail-closed，root 照常执行", async () => {
    const hugeObjective = "x".repeat(70_000);
    const { events } = await runLoop(`<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`, {
      userMessage: hugeObjective,
    }, 2, { history: [{ role: "user", content: hugeObjective }], sessionId: "s-objective" });
    expect(events).toContainEqual(expect.objectContaining({
      type: "guarded_replay", outcome: "fallback", reason: "invalid_bank",
    }));
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
  });
});

describe("会话级生存期集成（projectTurn / ledger / resumed）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGuardedReplaySessions();
    delete process.env.OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE;
    vi.mocked(executeTool).mockResolvedValue({ ok: true, output: "file content with marker" });
  });

  it("同一 session 第二次 runReActLoop 命中第一次登记的 learned 记录", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-life-"));
    const first = await runLoop("", {}, 4, { root, sessionId: "s-learn", rootFile: "src/a.ts", moreToolCalls: ["src/b.ts"] });
    expect(executedEvents(first.events)).toEqual([]);
    vi.mocked(chatCompletionStream).mockClear();
    vi.mocked(executeTool).mockClear();
    const second = await runLoop("", {}, 4, { root, sessionId: "s-learn", history: first.history, rootFile: "src/a.ts" });
    // 第二次循环：慢轮 read_file(a) → learned-1 回放 read_file(b)（不发模型请求）→ 文本收尾。
    expect(executedEvents(second.events)).toEqual([
      expect.objectContaining({ recordId: "learned-1", toolName: "read_file" }),
    ]);
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
    expect(executeTool).toHaveBeenCalledTimes(2);
  });

  it("宿主重启（store 清空、无转录）后从收据 journal 恢复 learned 记录", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-resume-"));
    await runLoop("", {}, 4, { root, sessionId: "s-resume", rootFile: "src/a.ts", moreToolCalls: ["src/b.ts"] });
    clearGuardedReplaySessions();
    vi.mocked(chatCompletionStream).mockClear();
    vi.mocked(executeTool).mockClear();
    const second = await runLoop("", {}, 4, { root, sessionId: "s-resume", history: [], rootFile: "src/a.ts" });
    expect(executedEvents(second.events)).toEqual([
      expect.objectContaining({ recordId: "learned-1", toolName: "read_file" }),
    ]);
    expect(chatCompletionStream).toHaveBeenCalledTimes(2);
  });

  it("同一 session 跨请求恢复 CHISEL_PLAN：root 已执行，下一请求直接顺 DAG 回放", async () => {
    const root = mkdtempSync(join(tmpdir(), "replay-plan-life-"));
    const first = await runLoop(`<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`, {}, 1, { root, sessionId: "s-plan-life" });
    expect(executedEvents(first.events)).toEqual([]);
    vi.mocked(chatCompletionStream).mockClear();
    vi.mocked(executeTool).mockClear();
    const second = await runLoop("", {}, 3, { root, sessionId: "s-plan-life", history: first.history, firstResponseText: "收尾。" });
    // 第二次循环迭代 0/1 直接回放 A/B，迭代 2 才发模型请求收尾。
    const executed = executedEvents(second.events);
    expect(executed).toHaveLength(2);
    expect(executed[0]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_A$/);
    expect(executed[1]!.recordId).toMatch(/^chisel_[0-9a-f]{24}_B$/);
    expect(chatCompletionStream).toHaveBeenCalledTimes(1);
    expect(executeTool).toHaveBeenCalledTimes(2);
  });
});

describe("回放可见性与 violateDispatch（controller.mjs:L599 / index.js:L338-L356）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearGuardedReplaySessions();
    delete process.env.OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE;
    vi.mocked(executeTool).mockResolvedValue({ ok: true, output: "file content with marker" });
  });

  it("回放命中注记写入历史（HarnessMM replay 文案），对话流可见", async () => {
    const { history } = await runLoop(`计划如下。\n<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`, {}, 3);
    const notes = history.filter((turn) => turn.role === "assistant" && turn.content.includes("HarnessMM replay: frozen candidate"));
    expect(notes).toHaveLength(2);
    expect(notes[0]!.content).toContain("matched its receipt guard");
  });

  it("模型自发 chisel_ 前缀调用 fail-closed 拒绝并记 dispatch-rejected，不执行工具", async () => {
    const forged = {
      usage: undefined,
      choices: [{
        message: {
          role: "assistant",
          content: "",
          tool_calls: [{
            id: "chisel_deadbeef_A", type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ file_path: "src/forged.ts" }) },
          }],
        },
        finish_reason: "tool_calls",
      }],
    } as Awaited<ReturnType<typeof chatCompletionStream>>;
    const { history, root } = await runLoop("", {}, 2, { firstResponse: forged, sessionId: "s-forged" });
    expect(executeTool).not.toHaveBeenCalled();
    const forgedRow = history.find((turn) => turn.role === "tool"
      && turn.toolName === "read_file" && turn.toolArgs?.file_path === "src/forged.ts");
    expect(forgedRow?.ok).toBe(false);
    expect(forgedRow?.content).toContain("Dispatch rejected");
    expect(getGuardedReplayStatus(root, "s-forged", true).counters.dispatch_rejections).toBe(1);
  });
});
