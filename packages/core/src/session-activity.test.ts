import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionOrchestrator } from "./index.ts";
import { beginTurn, closeConversationStore, loadRecentTurns, loadTurn } from "./conversation-store.ts";
import { runAgentLoop } from "./harness/loop.ts";
import { createSessionFile, listSessionMetas, loadSessionById, saveSessionById } from "./session-store.ts";

vi.mock("./conversation-store.ts", async (importOriginal) => {
  const store = await importOriginal<typeof import("./conversation-store.ts")>();
  return { ...store, beginTurn: vi.fn(store.beginTurn) };
});

vi.mock("./harness/loop.ts", () => ({ runAgentLoop: vi.fn(async ({ history }) => ({ history, assistantText: "已完成" })) }));

const sessions: Array<{ root: string; ids: string[] }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(runAgentLoop).mockClear();
  await Promise.all(sessions.splice(0).map(({ root, ids }) => {
    for (const id of ids) closeConversationStore(root, id);
    return rm(root, { recursive: true, force: true });
  }));
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "session-activity-"));
  const ids: string[] = [];
  sessions.push({ root, ids });
  for (const title of ["1", "2", "3"]) {
    const { meta, session } = await createSessionFile(root, { title });
    ids.push(meta.id);
    await saveSessionById(root, meta.id, session, `2026-01-0${4 - Number(title)}T00:00:00.000Z`);
  }
  const orch = new SessionOrchestrator();
  const internal = orch as unknown as {
    state: { workspace: { root: string; name: string } | null };

  };
  internal.state.workspace = { root, name: "test" };

  await orch.switchChatSession(ids[1]!);
  return { root, ids, orch };
}

function holdNextPersist(orch: SessionOrchestrator) {
  const persist = orch.persist.bind(orch);
  let release!: () => void;
  let markStarted!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  vi.spyOn(orch, "persist").mockImplementationOnce(async (...args) => {
    markStarted();
    await gate;
    await persist(...args);
  });
  return { started, release };
}

describe("轮次准备期间取消", () => {
  it("发送立即登记；已建轮次只收尾一次、排队输入不落盘、下一轮可运行", async () => {
    const { root, ids, orch } = await setup();
    const sid = ids[1]!;
    const { started, release } = holdNextPersist(orch);
    const onEvent = vi.fn();
    const sending = orch.sendMessage("当前输入", onEvent, sid);
    const queued = orch.sendMessage("排队输入", undefined, sid);
    const sendAborted = expect(sending).rejects.toMatchObject({ name: "AbortError" });
    const queueAborted = expect(queued).rejects.toMatchObject({ name: "AbortError" });
    try {
      expect(orch.cancelTurn(ids[0]!)).toBe(false);
      expect(orch.cancelTurn(sid)).toBe(true);
      await started;
      expect(orch.cancelTurn(sid)).toBe(true);
      const user = orch.getHistory(sid).find((turn) => turn.content === "当前输入");
      expect(await loadTurn(root, sid, user!.turnId!)).toMatchObject({ status: "running" });
    } finally {
      release();
    }
    await Promise.all([sendAborted, queueAborted]);
    expect(runAgentLoop).not.toHaveBeenCalled();
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "turn_complete", metadata: expect.objectContaining({ aborted: true }) }));
    expect((await loadRecentTurns(root, sid)).turns.map((turn) => turn.status)).toEqual(["cancelled"]);
    expect(orch.getHistory(sid).some((turn) => turn.content === "排队输入")).toBe(false);
    expect(orch.cancelTurn(sid)).toBe(false);
    await orch.sendMessage("下一轮", undefined, sid);
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect((await loadRecentTurns(root, sid)).turns.map((turn) => turn.status)).toEqual(["cancelled", "completed"]);
  });

  it("重新生成在裁剪快照保存前已登记，取消后不调用模型", async () => {
    const { root, ids, orch } = await setup();
    const sid = ids[1]!;
    await orch.sendMessage("原始输入", undefined, sid);
    const { started, release } = holdNextPersist(orch);
    const regenerating = orch.regenerateLastReply(undefined, sid);
    const aborted = expect(regenerating).rejects.toMatchObject({ name: "AbortError" });
    try {
      expect(orch.cancelTurn(sid)).toBe(true);
      await started;
    } finally {
      release();
    }
    await aborted;
    expect(runAgentLoop).toHaveBeenCalledTimes(1);
    expect(orch.getHistory(sid).filter((turn) => turn.content === "原始输入")).toHaveLength(1);
    expect((await loadRecentTurns(root, sid)).turns.map((turn) => turn.status)).toEqual(["completed", "cancelled"]);
  });
});

describe("session activity ordering", () => {
  it("keeps 1,2,3 on switching 2 to 1 and saving, then promotes 3 only on a new message", async () => {
    const { root, ids, orch } = await setup();
    const before = (await listSessionMetas(root)).sessions;
    expect(before.map((s) => s.id)).toEqual(ids);

    await orch.switchChatSession(ids[0]!);
    await orch.persist(ids[0]!);
    await orch.drainPersists();
    expect((await listSessionMetas(root)).sessions).toEqual(before);
    expect((await loadSessionById(root, ids[1]!))?.updatedAt).toBe(before[1]!.updatedAt);

    await orch.switchChatSession(ids[2]!);
    await expect(orch.sendMessage("  ", undefined, ids[2]!)).rejects.toThrow("消息不能为空");
    expect((await listSessionMetas(root)).sessions).toEqual(before);

    vi.mocked(beginTurn).mockRejectedValueOnce(new Error("记录消息失败"));
    await expect(orch.sendMessage("not recorded", undefined, ids[2]!)).rejects.toThrow("记录消息失败");
    expect((await listSessionMetas(root)).sessions).toEqual(before);

    await orch.sendMessage("new task", undefined, ids[2]!);
    const after = (await listSessionMetas(root)).sessions;
    expect(after.map((s) => s.id)).toEqual([ids[2], ids[0], ids[1]]);
    expect(after[0]!.updatedAt > before[0]!.updatedAt).toBe(true);
    expect((await loadSessionById(root, ids[2]!))?.updatedAt).toBe(after[0]!.updatedAt);
    await orch.persist(ids[2]!);
    await orch.switchChatSession(ids[0]!);
    expect((await listSessionMetas(root)).sessions).toEqual(after);
  });

  it("updates on queue admission but not queue removal, restore or regeneration", async () => {
    const { root, ids, orch } = await setup();
    orch.setQueuedMessages([{ text: "queued task" }], ids[1]!);
    await orch.drainPersists();
    const queued = (await listSessionMetas(root)).sessions;
    expect(queued[0]!.id).toBe(ids[1]);
    orch.setQueuedMessages([{ text: "queued task" }], ids[1]!);
    orch.setQueuedMessages([], ids[1]!);
    await orch.drainPersists();
    expect((await listSessionMetas(root)).sessions).toEqual(queued);

    await orch.sendMessage("original task", undefined, ids[1]!);
    const sent = (await listSessionMetas(root)).sessions;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await orch.regenerateLastReply(undefined, ids[1]!);
    expect((await listSessionMetas(root)).sessions).toEqual(sent);
  });
});
