import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCompletionStream } from "@owncoder/llm";
import { BUILTIN_WORKFLOW, type ModelRef } from "@owncoder/settings";
import { beginTurn, closeConversationStore, loadTurn } from "./conversation-store.ts";
import { runAgentLoop, type AgentLoopOpts } from "./harness/loop.ts";
import type { TaskItem } from "./plans.ts";
import { PROJECT_INFORMATION_FILE } from "./project-information.ts";
import { createSessionRuntime } from "./session-runtime.ts";
import { keepAllChanges, keepChange, undoChange, type PlansHost } from "./session-plans.ts";
import { executeAgentTurn, INTERRUPT_MARKER_SOURCE, INTERRUPT_MARKER_TEXT, type AgentTurnContext } from "./turn-execution.ts";

vi.mock("./harness/loop.ts", () => ({ runAgentLoop: vi.fn() }));
vi.mock("@owncoder/llm", async (original) => ({ ...await original<typeof import("@owncoder/llm")>(), chatCompletionStream: vi.fn() }));

const sid = "abort-session";
let root: string;

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), "owncoder-abort-marker-"));
});
afterEach(async () => {
  closeConversationStore(root, sid);
  await rm(root, { recursive: true, force: true });
});

/** 与 spec-task-turns.test.ts 同款的最小 AgentTurnContext（无 taskRef）。 */
async function runTurn(abort: "before" | "during" | false, inspectLoopOptions?: (options: AgentLoopOpts) => Promise<void>, text = "写一个长文件") {
  const runtime = createSessionRuntime(sid, "agent");
  const turnId = "turn-abort-1";
  const user = { role: "user" as const, content: text, turnId };
  await beginTurn(root, sid, user, turnId);
  runtime.history.push(user);
  const abortController = new AbortController();
  if (abort === "before") abortController.abort();
  vi.mocked(runAgentLoop).mockImplementationOnce(async (options) => {
    await inspectLoopOptions?.(options);
    if (abort === "during") {
      options.onEvent?.({ type: "assistant_delta", text: "已收到的部分回复" });
      abortController.abort();
    }
    throw new Error("代理执行失败");
  });
  const ctx: AgentTurnContext = {
    sessionId: sid,
    text: user.content,
    turnId,
    runtime,
    workspaceRoot: root,
    workflow: BUILTIN_WORKFLOW,
    checkpointEnabled: false,
    attachments: [],
    abortController,
    onEvent: vi.fn(),
    enqueueActivePlanUpdate: <T>(work: () => Promise<T>) => work(),
  } as unknown as AgentTurnContext;
  if (abort) {
    await expect(executeAgentTurn(ctx)).rejects.toMatchObject({ name: "AbortError" });
    expect(runAgentLoop).toHaveBeenCalledTimes(abort === "before" ? 0 : 1);
    expect(await loadTurn(root, sid, turnId)).toMatchObject({ status: "cancelled" });
  } else {
    await expect(executeAgentTurn(ctx)).rejects.toThrow("代理执行失败");
  }
  return runtime;
}

it("独立回合不预采用任务清单，task_update 仍按快照下发给界面", async () => {
  const task: TaskItem = { id: "export", executionGuidance: "实现导出", dependsOn: [], retryCount: 0, maxRetries: 2, status: "in_progress" };
  await runTurn(false, async ({ activeTasks, taskRunState, onTaskUpdate }) => {
    expect(activeTasks).toBeUndefined();
    expect(taskRunState).toBeNull();
    await onTaskUpdate!([task], task.id);
  }, "直接修复账单解析");
  expect(runAgentLoop).toHaveBeenCalledTimes(1);
});

it("将本轮工作区绑定的惰性资料快照传入代理循环", async () => {
  await runTurn(false, async ({ workspaceRoot, loadProjectInformationSnapshot, draftProjectInformation }) => {
    expect(workspaceRoot).toBe(root);
    expect(draftProjectInformation).toBeTypeOf("function");
    const target = join(root, PROJECT_INFORMATION_FILE);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, "# 项目架构文档 v2\n更新日期: 2024-02-29\n## 1. 项目概述\n- 本轮长期资料\n");
    const current = loadProjectInformationSnapshot!();
    expect(await current).toMatchObject({ status: "available", text: expect.stringContaining("本轮长期资料") });
    expect(loadProjectInformationSnapshot!()).toBe(current);
  });
});

it("agent 回合在普通目录下传入的起草器真实落盘 project-information.md，并可被快照读到", async () => {
  await writeFile(join(root, "config.ts"), "export {};\n");
  vi.mocked(chatCompletionStream).mockImplementation(async (_model, messages, config) => {
    if (config?.purpose === "project_information_draft") {
      const round = messages.filter(({ role }) => role === "assistant").length;
      return {
        choices: [{ message: round === 0
          ? { role: "assistant", content: null, tool_calls: [{ id: "root", type: "function", function: { name: "list_dir", arguments: JSON.stringify({ path: "." }) } }] }
          : { role: "assistant", content: JSON.stringify({ workspace: { overview: ["介绍这个项目"] } }) } }],
      } as Awaited<ReturnType<typeof chatCompletionStream>>;
    }
    return { choices: [{ message: { role: "assistant", content: "已完成。" } }] } as Awaited<ReturnType<typeof chatCompletionStream>>;
  });
  await runTurn(false, async ({ workspaceRoot, draftProjectInformation, loadProjectInformationSnapshot, mode }) => {
    expect(mode).toBe("agent");
    const result = await draftProjectInformation!({ model: {} as ModelRef, effectiveInput: "介绍这个项目" });
    expect(result.status).toBe("saved");
    const target = join(workspaceRoot, PROJECT_INFORMATION_FILE);
    expect((await readFile(target, "utf8")).startsWith("# 项目架构文档 v2")).toBe(false);
    expect(await readFile(target, "utf8")).toContain("- 介绍这个项目");
    expect(await loadProjectInformationSnapshot!()).toMatchObject({ status: "available", omitted: false });
  });
});

describe("用户手动中断的中断标记", () => {
  it("中止时向历史追加合成 user 标记（对 LLM 可见、带 source 与 turnId）", async () => {
    const runtime = await runTurn("before");
    const tail = runtime.history[runtime.history.length - 1]!;
    expect(tail.role).toBe("user");
    expect(tail.content).toBe(INTERRUPT_MARKER_TEXT);
    expect(tail.metadata?.source).toBe(INTERRUPT_MARKER_SOURCE);
    expect(tail.metadata?.aborted).toBe(true);
    // 归属同一轮次：整轮删除时随轮次一起处理。
    expect(tail.turnId).toBe("turn-abort-1");
    // 助理的 [用户已中止] 后缀仍在（界面可见反馈）。
    const assistant = runtime.history[runtime.history.length - 2]!;
    expect(assistant.role).toBe("assistant");
    expect(assistant.content).toContain("[用户已中止]");
  });

  it("执行中取消会保留已收到的回复，并将普通异常归一为 AbortError", async () => {
    const runtime = await runTurn("during");
    expect(runtime.history.at(-2)?.content).toContain("已收到的部分回复");
    expect(runtime.history.at(-1)?.content).toBe(INTERRUPT_MARKER_TEXT);
  });

  it("非用户中止（普通失败）不产生中断标记", async () => {
    const runtime = await runTurn(false);
    const tail = runtime.history[runtime.history.length - 1]!;
    expect(tail.role).toBe("assistant");
    expect(tail.content).toContain("[执行失败:");
    expect(runtime.history.some((turn) => turn.metadata?.source === INTERRUPT_MARKER_SOURCE)).toBe(false);
  });

  it("中止收尾时本轮已被删除：不写回历史，且磁盘上的轮次行被清除", async () => {
    const runtime = createSessionRuntime(sid, "agent");
    const turnId = "turn-abort-deleted";
    const user = { role: "user" as const, content: "暂停后删除", turnId };
    await beginTurn(root, sid, user, turnId);
    runtime.history.push({ role: "user", content: "更早的一轮", turnId: "turn-earlier" }, user);
    const abortController = new AbortController();
    // 模拟「暂停 → 删除」：删除已登记，但本轮收尾尚未完成。
    runtime.deletedTurnIds.add(turnId);
    vi.mocked(runAgentLoop).mockImplementationOnce(async (options) => {
      options.onEvent?.({ type: "assistant_delta", text: "部分回复" });
      abortController.abort();
      throw new Error("代理执行失败");
    });
    const ctx = {
      sessionId: sid,
      text: user.content,
      turnId,
      runtime,
      workspaceRoot: root,
      workflow: BUILTIN_WORKFLOW,
      checkpointEnabled: false,
      attachments: [],
      abortController,
      onEvent: vi.fn(),
      enqueueActivePlanUpdate: <T>(work: () => Promise<T>) => work(),
    } as unknown as AgentTurnContext;
    await expect(executeAgentTurn(ctx)).rejects.toMatchObject({ name: "AbortError" });
    expect(runtime.history.map((turn) => turn.content)).toEqual(["更早的一轮"]);
    expect(runtime.history.some((turn) => turn.metadata?.source === INTERRUPT_MARKER_SOURCE)).toBe(false);
    expect(await loadTurn(root, sid, turnId)).toBeNull();
  });
});

async function runModifiedTurn(review: boolean, checkpointEnabled = true) {
  const runtime = createSessionRuntime(sid, "agent");
  const turnId = "turn-maintenance";
  const user = { role: "user" as const, content: "新增账目入口", turnId };
  await beginTurn(root, sid, user, turnId);
  const file = join(root, PROJECT_INFORMATION_FILE);
  const seed = "# 离线账本 架构与代码生成约定\n\n仅保留会影响代码生成正确性的架构约束、技术版本与定位信息。\n\n## 概览与依赖方向\n\n- 目标：离线账本\n";
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, seed);
  const events: string[] = [];
  const factFiles = { "ledger.ts": "export const ledger = [];\n", "account.ts": "export const account = [];\n" };
  // 维护为全自动落盘，askUser 只作守卫，不应被调用。
  const askUser = vi.fn<NonNullable<AgentTurnContext["askUser"]>>(() => new Promise(() => {}));
  vi.mocked(chatCompletionStream).mockResolvedValue({ choices: [{ message: { content: JSON.stringify({
    updates: [{ directory: "", locations: ["ledger.ts：离线账本数据入口", "account.ts：账目入口"] }],
  }) } }] } as Awaited<ReturnType<typeof chatCompletionStream>>);
  vi.mocked(runAgentLoop).mockImplementationOnce(async (opts) => {
    for (const path of ["ledger.ts", "account.ts"]) {
      opts.fileSnapshots?.push({ path, existed: false });
      opts.touchedPaths?.push(path);
      await opts.projectInformationChanges!.before(path);
      await writeFile(join(root, path), factFiles[path as keyof typeof factFiles]);
      opts.projectInformationChanges!.after(path, factFiles[path as keyof typeof factFiles]);
    }
    opts.onProjectInformationMaintenanceReady?.({} as ModelRef, opts.userMessage);
    return { history: [user, { role: "assistant", content: "已完成", turnId }], assistantText: "已完成", presentChanges: review };
  });
  const ctx = {
    sessionId: sid, text: user.content, turnId, runtime, workspaceRoot: root, workflow: BUILTIN_WORKFLOW, checkpointEnabled,
    attachments: [], abortController: new AbortController(), askUser,
    onEvent: (event: Parameters<NonNullable<AgentTurnContext["onEvent"]>>[0]) => events.push(event.type),
  } as unknown as AgentTurnContext;
  await executeAgentTurn(ctx);
  const host = {
    workspaceRoot: () => root, sessionWorkspaceRoot: () => root, rtOpt: () => runtime,
    persist: async () => {}, index: { invalidate: vi.fn() },
  } as unknown as PlansHost;
  return { runtime, host, file, events, askUser };
}

it("自动保留时先交付回合，随后全自动落盘维护，不询问用户，也不依赖检查点开关", async () => {
  const { runtime, file, events, askUser } = await runModifiedTurn(false, false);
  expect(runtime.lastCheckpointId).toBeNull();
  await vi.waitFor(async () => expect(await readFile(file, "utf8")).toContain("ledger.ts：离线账本数据入口"));
  // 回合先交付结束，维护在交付后全自动落盘。
  expect(events.indexOf("turn_complete")).toBeGreaterThanOrEqual(0);
  expect(askUser).not.toHaveBeenCalled();
});

it("人工保留全部后才起草，重复保留不会重复请求；校验通过后自动落盘", async () => {
  const { host, file, askUser } = await runModifiedTurn(true);
  expect(chatCompletionStream).not.toHaveBeenCalled();
  await keepAllChanges(host, sid);
  await keepAllChanges(host, sid);
  await vi.waitFor(async () => expect(await readFile(file, "utf8")).toContain("account.ts：账目入口"));
  expect(chatCompletionStream).toHaveBeenCalledOnce();
  expect(askUser).not.toHaveBeenCalled();
});

it("人工审阅先保留一项、再撤销另一项，只用最终保留的证据", async () => {
  const { host, file, askUser } = await runModifiedTurn(true);
  vi.mocked(chatCompletionStream).mockResolvedValue({ choices: [{ message: { content: JSON.stringify({
    updates: [{ directory: "", locations: ["ledger.ts：离线账本数据入口"] }],
  }) } }] } as Awaited<ReturnType<typeof chatCompletionStream>>);
  await keepChange(host, "ledger.ts", sid);
  expect(chatCompletionStream).not.toHaveBeenCalled();
  await undoChange(host, "account.ts", sid);
  await vi.waitFor(() => expect(chatCompletionStream).toHaveBeenCalledOnce());
  const input = vi.mocked(chatCompletionStream).mock.calls[0]![1][1]?.content;
  expect(input).toContain("ledger.ts");
  expect(input).not.toContain("account.ts");
  await vi.waitFor(async () => expect(await readFile(file, "utf8")).toContain("ledger.ts：离线账本数据入口"));
  expect(askUser).not.toHaveBeenCalled();
});
