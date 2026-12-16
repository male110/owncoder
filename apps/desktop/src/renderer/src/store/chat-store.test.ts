import { beforeEach, describe, expect, it } from "vitest";
import { useChatStore, mergeHistoryPage, dropDeletedTurns } from "./chat-store";
import type { ChatTurnDto } from "../../../preload/index";

/**
 * 历史分页合并回归：
 * - 「加载更早」拿到的一页与界面已有历史重叠时，按轮（turnId）整轮去重，不复制、不错位；
 * - 首页（会话切换 / applyOpened / 发送后刷新）替换尾部 runtime 历史，同时让游标与 history 同源。
 */
function round(turnId: string, user: string, reply: string): ChatTurnDto[] {
  return [
    { role: "user", turnId, content: user },
    { role: "assistant", turnId, content: reply },
  ];
}

describe("mergeHistoryPage", () => {
  it("older 页与已有轮重叠时按 turnId 去重，页面整体放到最前", () => {
    const current = [...round("t3", "q3", "a3"), ...round("t4", "q4", "a4")];
    const page = [...round("t2", "q2", "a2"), ...round("t3", "q3", "a3")];
    const merged = mergeHistoryPage(current, page, "older").turns;
    expect(merged.map((t) => t.turnId)).toEqual(["t2", "t2", "t3", "t3", "t4", "t4"]);
  });

  it("runtime 尾部只有 user 行带 turnId 时，先把 turnId 传播到本轮其余行再去重", () => {
    const current: ChatTurnDto[] = [
      { role: "user", turnId: "t3", content: "q3" },
      { role: "assistant", id: "msg-3", content: "a3" },
    ];
    const page = round("t3", "q3", "a3");
    const merged = mergeHistoryPage(current, page, "older").turns;
    expect(merged).toHaveLength(2);
    expect(merged.every((t) => t.turnId === "t3")).toBe(true);
  });

  it("latest 页替换尾部 runtime 历史并保留已加载的更早页与执行中的行", () => {
    const current = [
      ...round("t1", "q1", "a1"),
      ...round("t2", "q2", "a2"),
      { role: "user", content: "optimistic" },
    ];
    const page = [...round("t2", "q2", "a2"), ...round("t3", "q3", "a3")];
    const result = mergeHistoryPage(current, page, "latest");
    expect(result.turns.map((t) => t.turnId ?? "none")).toEqual(["t1", "t1", "t2", "t2", "t3", "t3", "none"]);
    expect(result.hasOlderPages).toBe(true);
  });

  it("空页保持原历史不变", () => {
    const current = round("t1", "q1", "a1");
    expect(mergeHistoryPage(current, [], "older").turns).toBe(current);
  });

  it("latest 页与当前历史无重叠时，尾部未落盘轮的回复行不会被丢弃", () => {
    const current: ChatTurnDto[] = [
      ...round("t1", "q1", "a1"),
      { role: "user", content: "optimistic" },
      { role: "assistant", id: "m-live", content: "streamed reply" },
    ];
    const page = round("t1", "q1", "a1");
    const result = mergeHistoryPage(current, page, "latest");
    expect(result.turns.map((t) => t.content)).toEqual(["q1", "a1", "optimistic", "streamed reply"]);
    expect(result.hasOlderPages).toBe(false);
  });

  it("第 2 轮进行中（尾部无 turnId 乐观 user 行）时 latest 页合并不丢第 2 轮输入且不盖上一轮 turnId", () => {
    const current: ChatTurnDto[] = [
      ...round("t1", "q1", "a1"),
      { role: "user", content: "q2 in-flight" },
      { role: "assistant", id: "m-live-2", content: "streamed 2" },
    ];
    const page = [...round("t1", "q1", "a1"), ...round("t2", "q2 persisted", "a2 persisted")];
    const merged = mergeHistoryPage(current, page, "latest").turns;
    const users = merged.filter((t) => t.role === "user");
    expect(users.map((t) => t.content)).toEqual(["q1", "q2 persisted", "q2 in-flight"]);
    const inflight = merged.find((t) => t.content === "q2 in-flight");
    expect(inflight?.turnId).toBeUndefined();
    expect(merged.filter((t) => t.content === "streamed 2")).toHaveLength(1);
  });

  it("停止后短首页缺少当前中止轮时，不得丢掉上一轮和当前轮", () => {
    const current = [
      ...round("t1", "q1", "a1"),
      ...round("t2", "q2", "[用户已中止]"),
    ];
    const page = round("t1", "q1", "a1");
    const result = mergeHistoryPage(current, page, "latest");
    expect(result.turns.map((t) => t.content)).toEqual(["q1", "a1", "q2", "[用户已中止]"]);
  });

  it("停止后首页尚未盖章的上一轮不得在重叠替换时被丢弃", () => {
    const current: ChatTurnDto[] = [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", turnId: "t2", content: "q2" },
      { role: "assistant", turnId: "t2", content: "[用户已中止]" },
    ];
    const page = [{ role: "user", turnId: "t2", content: "q2" }];
    const result = mergeHistoryPage(current, page, "latest");
    expect(result.turns.map((t) => t.content)).toEqual(["q1", "a1", "q2", "[用户已中止]"]);
  });

  it("首页带回新一轮时，保留本地完整的上一轮不能把它移到新一轮之后", () => {
    const earlier = round("t1", "q1", "a1");
    const previous = round("t2", "q2", "a2");
    const latest = round("t3", "q3", "a3");
    const current = [...earlier, ...previous];
    const page = [...round("t2", "q2", ""), ...latest];

    const merged = mergeHistoryPage(current, page, "latest");
    expect(merged.turns).toEqual([...earlier, ...previous, ...latest]);

    const refreshed = mergeHistoryPage(merged.turns, [...previous, ...latest], "latest");
    expect(refreshed.turns).toEqual(merged.turns);
  });

  it("停止后首页缺少被中止轮时，中止轮留在原位置，不得排到之后完成的轮次之后", () => {
    const earlier = round("t1", "q1", "a1");
    // 停止后 runtime 尾部：中止回复与写给 LLM 的中断标记行都归属 t2
    const stopped: ChatTurnDto[] = [
      { role: "user", turnId: "t2", content: "q2" },
      { role: "assistant", content: "部分回复\n\n[用户已中止]" },
      { role: "user", turnId: "t2", content: "[中断]", metadata: { source: "interrupt_marker", aborted: true } },
    ];
    const latest = round("t3", "q3", "a3");
    const current = [...earlier, ...stopped, ...latest];
    // 首页在被中止轮落盘前读取：只带回 t1 与之后完成的 t3
    const page = [...earlier, ...latest];

    const merged = mergeHistoryPage(current, page, "latest");
    expect(merged.turns.map((t) => t.content)).toEqual([
      "q1", "a1", "q2", "部分回复\n\n[用户已中止]", "[中断]", "q3", "a3",
    ]);
    expect(merged.turns.every((t) => t.turnId === "t1" || t.turnId === "t2" || t.turnId === "t3")).toBe(true);
    expect(merged.hasOlderPages).toBe(false);
  });

  it("停止后本地最新轮比页面更完整时，原位替换也不得把页面缺失的中止轮甩到末尾", () => {
    const earlier = round("t1", "q1", "a1");
    const stopped = round("t2", "q2", "[用户已中止]");
    const latest: ChatTurnDto[] = [
      { role: "user", turnId: "t3", content: "q3" },
      { role: "assistant", turnId: "t3", content: "过程" },
      { role: "assistant", turnId: "t3", content: "a3" },
    ];
    const current = [...earlier, ...stopped, ...latest];
    const page = [...earlier, ...round("t3", "q3", "a3")];

    const merged = mergeHistoryPage(current, page, "latest");
    expect(merged.turns).toEqual([...earlier, ...stopped, ...latest]);
  });

  it("页面版尾轮没有真实 assistant 行时，保留 runtime 版的真实回复", () => {
    const current: ChatTurnDto[] = [
      ...round("t1", "q1", "a1"),
      { role: "user", turnId: "t2", content: "q2" },
      { role: "assistant", turnId: "t2", content: "runtime 回复" },
    ];
    const page: ChatTurnDto[] = [
      ...round("t1", "q1", "a1"),
      { role: "user", turnId: "t2", content: "q2" },
    ];
    const merged = mergeHistoryPage(current, page, "latest").turns;
    expect(merged.map((t) => t.content)).toEqual(["q1", "a1", "q2", "runtime 回复"]);
    expect(merged.filter((t) => t.content === "runtime 回复")).toHaveLength(1);
  });

  it("页面版尾轮只有空串占位 assistant 行时，仍保留 runtime 版的真实回复", () => {
    const current: ChatTurnDto[] = [
      { role: "user", turnId: "t2", content: "q2" },
      { role: "assistant", turnId: "t2", content: "runtime 回复" },
    ];
    const page: ChatTurnDto[] = [
      { role: "user", turnId: "t2", content: "q2" },
      { role: "assistant", turnId: "t2", content: "" },
    ];
    const merged = mergeHistoryPage(current, page, "latest").turns;
    expect(merged.map((t) => t.content)).toEqual(["q2", "runtime 回复"]);
  });

  it("页面版尾轮含真实 assistant 行时，仍按整轮替换为页面版本", () => {
    const current: ChatTurnDto[] = [
      { role: "user", turnId: "t2", content: "q2" },
      { role: "assistant", turnId: "t2", content: "runtime 回复" },
    ];
    const page: ChatTurnDto[] = [
      { role: "user", turnId: "t2", content: "q2" },
      { role: "assistant", turnId: "t2", content: "persisted 回复" },
    ];
    const merged = mergeHistoryPage(current, page, "latest").turns;
    expect(merged.map((t) => t.content)).toEqual(["q2", "persisted 回复"]);
  });
});

describe("per-session running status", () => {
  const reset = () => useChatStore.setState({ activeSessionId: "a", bySession: {}, status: "idle", sending: false });

  it("turn_complete 早于 IPC 返回到达时，发送中的后台会话保持 running", () => {
    reset();
    useChatStore.getState().setSending(true, "b");
    useChatStore.getState().markSessionCompleted("b");
    expect(useChatStore.getState().bySession["b"]?.status).toBe("running");
    useChatStore.getState().setSending(false, "b");
    expect(useChatStore.getState().bySession["b"]?.status).toBe("completed");
  });

  it("不在发送中的会话收到 turn_complete 直接标记 completed", () => {
    reset();
    useChatStore.getState().markSessionCompleted("b");
    expect(useChatStore.getState().bySession["b"]?.status).toBe("completed");
  });

  it("后台会话 running 不受焦点会话切换影响", () => {
    reset();
    useChatStore.getState().setSending(true, "b");
    useChatStore.getState().setActiveSession("c");
    expect(useChatStore.getState().bySession["b"]?.status).toBe("running");
    expect(useChatStore.getState().bySession["b"]?.sending).toBe(true);
  });
});

describe("chat-store history pagination", () => {
  beforeEach(() => {
    useChatStore.setState({
      activeSessionId: "s1",
      bySession: {},
      history: [],
      historyBeforeSeq: null,
      historyHasMore: false,
      historyLoading: false,
      deletedTurnIds: [],
    });
  });

  it("prependHistory 合并重叠轮并推进游标", () => {
    const store = useChatStore.getState();
    store.replaceHistoryPage([...round("t3", "q3", "a3"), ...round("t4", "q4", "a4")], 3, true, "s1");
    store.prependHistory([...round("t2", "q2", "a2"), ...round("t3", "q3", "a3")], 2, false, "s1");

    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId)).toEqual(["t2", "t2", "t3", "t3", "t4", "t4"]);
    expect(rt.historyBeforeSeq).toBe(2);
    expect(rt.historyHasMore).toBe(false);
    expect(rt.historyLoading).toBe(false);
    // 顶层镜像与 bySession 保持一致
    expect(useChatStore.getState().history).toEqual(rt.history);
  });

  it("replaceHistoryPage 用首页替换 runtime 尾部并重置游标", () => {
    const store = useChatStore.getState();
    store.setHistory([{ role: "user", content: "optimistic" }], "s1");
    store.replaceHistoryPage([...round("t3", "q3", "a3"), ...round("t4", "q4", "a4")], 3, true, "s1");

    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId ?? "none")).toEqual(["t3", "t3", "t4", "t4", "none"]);
    expect(rt.historyBeforeSeq).toBe(3);
    expect(rt.historyHasMore).toBe(true);
  });

  it("replaceHistoryPage 在已加载更早页时保留原游标", () => {
    const store = useChatStore.getState();
    store.replaceHistoryPage([...round("t3", "q3", "a3"), ...round("t4", "q4", "a4")], 3, true, "s1");
    store.prependHistory([...round("t1", "q1", "a1"), ...round("t2", "q2", "a2")], 1, false, "s1");
    store.replaceHistoryPage([...round("t3", "q3", "a3"), ...round("t4", "q4", "a4")], 3, true, "s1");

    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId)).toEqual(["t1", "t1", "t2", "t2", "t3", "t3", "t4", "t4"]);
    expect(rt.historyBeforeSeq).toBe(1);
    expect(rt.historyHasMore).toBe(false);
  });

  it("setHistory 的乐观行在随后的 replaceHistoryPage 中保留", () => {
    const store = useChatStore.getState();
    store.replaceHistoryPage(round("t3", "q3", "a3"), 3, false, "s1");
    store.setHistory((h) => [...h, { role: "user", content: "sending" }], "s1");
    store.replaceHistoryPage([...round("t3", "q3", "a3"), ...round("t4", "q4", "a4")], 3, true, "s1");
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.at(-1)?.content).toBe("sending");
    expect(rt.history.filter((t) => t.content === "sending")).toHaveLength(1);
  });

  it("第 2 轮进行中时 replaceHistoryPage 合并后保留第 2 轮乐观 user 行且不带第 1 轮 turnId", () => {
    const store = useChatStore.getState();
    store.setHistory(
      [
        ...round("t1", "q1", "a1"),
        { role: "user", content: "q2 optimistic" },
      ],
      "s1",
    );
    store.replaceHistoryPage(
      [...round("t1", "q1", "a1"), ...round("t2", "q2 persisted", "a2 persisted")],
      2,
      true,
      "s1",
    );
    const rt = useChatStore.getState().bySession.s1!;
    const optimistic = rt.history.find((t) => t.content === "q2 optimistic");
    expect(optimistic).toBeDefined();
    expect(optimistic?.turnId).not.toBe("t1");
    expect(rt.history.map((t) => t.turnId ?? "none")).toEqual(["t1", "t1", "t2", "t2", "none"]);
  });

  it("已加载更早页后发送新消息：首页刷新不丢更早页、不重置游标", () => {
    const store = useChatStore.getState();
    store.replaceHistoryPage([...round("t3", "q3", "a3"), ...round("t4", "q4", "a4")], 3, true, "s1");
    store.prependHistory([...round("t1", "q1", "a1"), ...round("t2", "q2", "a2")], 1, false, "s1");
    // 模拟 applyChatResult：runtime 尾部（含新落盘的 t5）与更早页合并后整体 setHistory
    store.setHistory(
      [...round("t1", "q1", "a1"), ...round("t2", "q2", "a2"), ...round("t3", "q3", "a3"), ...round("t4", "q4", "a4"), ...round("t5", "q5", "a5")],
      "s1",
    );
    // 发送完成后首页是 t3..t5，游标 3 比已加载的更早页游标 1 更新，必须保留旧游标
    store.replaceHistoryPage([...round("t3", "q3", "a3"), ...round("t4", "q4", "a4"), ...round("t5", "q5", "a5")], 3, true, "s1");
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId)).toEqual(["t1", "t1", "t2", "t2", "t3", "t3", "t4", "t4", "t5", "t5"]);
    expect(rt.historyBeforeSeq).toBe(1);
    expect(rt.historyHasMore).toBe(false);
  });

  it("发送后首页刷新：乐观行已被落盘轮替换，不再残留", () => {
    const store = useChatStore.getState();
    store.replaceHistoryPage(round("t3", "q3", "a3"), 3, false, "s1");
    store.setHistory((h) => [...h, { role: "user", content: "sending" }], "s1");
    // 发送完成：applyChatResult 已用 runtime 尾部（含落盘的 t4）覆盖 history
    store.setHistory([...round("t3", "q3", "a3"), ...round("t4", "q4", "a4")], "s1");
    store.replaceHistoryPage([...round("t3", "q3", "a3"), ...round("t4", "q4", "a4")], 3, true, "s1");
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId ?? "none")).toEqual(["t3", "t3", "t4", "t4"]);
  });

  it("连续追加的消息在切换会话前后保持顺序", () => {
    const store = useChatStore.getState();
    const first = round("t1", "q1", "a1");
    const second = round("t2", "q2", "a2");
    const third = round("t3", "q3", "a3");
    const other = round("t4", "q4", "a4");

    store.setActiveSession("s1");
    store.setHistory(first, "s1");
    store.setHistory([...first, ...second], "s1");
    store.setHistory([...first, ...second, ...third], "s1");
    expect(useChatStore.getState().bySession.s1.history).toEqual([...first, ...second, ...third]);

    store.setActiveSession("s2");
    store.setHistory(other, "s2");
    store.setActiveSession("s1");
    expect(useChatStore.getState().bySession.s1.history).toEqual([...first, ...second, ...third]);
    expect(useChatStore.getState().bySession.s2.history).toEqual(other);
  });

  it("removeTurnFromHistory 删除中止轮时连同中断标记行一起移除并登记墓碑", () => {
    const store = useChatStore.getState();
    store.setHistory(
      [
        ...round("t1", "q1", "a1"),
        { role: "user", turnId: "t2", content: "q2" },
        { role: "assistant", content: "a2 [用户已中止]" },
        { role: "user", turnId: "t2", content: "[用户已中止]", metadata: { source: "interrupt_marker" } as never },
      ],
      "s1",
    );
    store.removeTurnFromHistory("t2", "s1");
    let rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId ?? "none")).toEqual(["t1", "t1"]);
    expect(rt.deletedTurnIds).toEqual(["t2"]);

    // 之后任何迟到的历史快照（sendChat 返回或分页刷新）再带回 t2，都应被丢弃
    store.setHistory([...round("t1", "q1", "a1"), ...round("t2", "q2", "a2")], "s1");
    store.replaceHistoryPage([...round("t2", "q2", "a2"), ...round("t3", "q3", "a3")], 3, true, "s1");
    rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId ?? "none")).toEqual(["t1", "t1", "t3", "t3"]);
    expect(rt.history.some((t) => t.turnId === "t2")).toBe(false);
  });

  it("removeTurnFromHistory 删除中止轮时一并清除残留在 liveEvents 的分解卡", () => {
    const store = useChatStore.getState();
    store.setHistory(
      [
        ...round("d1", "q1", "a1"),
        { role: "user", turnId: "d2", content: "q2" },
        { role: "assistant", content: "a2 [用户已中止]" },
      ],
      "s1",
    );
    store.pushDecompose({ tasks: [] } as never, "s1");
    store.removeTurnFromHistory("d2", "s1");
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId ?? "none")).toEqual(["d1", "d1"]);
    expect(rt.liveEvents.some((e) => e.kind === "decompose")).toBe(false);
  });

  it("删除最后一轮后清除已结束回合遗留的分解状态", () => {
    const store = useChatStore.getState();
    const history = [...round("turn-1", "问题", "回复"), ...round("turn-2", "q2", "a2"), ...round("turn-3", "q3", "a3")];
    store.setHistory(history, "session-1");
    useChatStore.setState((state) => ({
      bySession: {
        ...state.bySession,
        "session-1": {
          ...state.bySession["session-1"],
          liveEvents: [{ kind: "decompose", id: "decompose-1" } as never],
        },
      },
    }));
    expect(useChatStore.getState().bySession["session-1"].history).toEqual(history);
    store.removeTurnFromHistory("turn-2", "session-1");
    expect(useChatStore.getState().bySession["session-1"].history).toEqual([
      ...history.slice(0, 2),
      ...history.slice(4),
    ]);
    store.removeTurnFromHistory("turn-3", "session-1");
    expect(useChatStore.getState().bySession["session-1"].history).toEqual(history.slice(0, 2));
    store.setHistory(history, "session-1");
    expect(useChatStore.getState().bySession["session-1"].history).toEqual(history.slice(0, 2));

    useChatStore.getState().removeTurnFromHistory("turn-1", "session-1");

    const runtime = useChatStore.getState().bySession["session-1"];
    expect(runtime?.history).toEqual([]);
    expect(runtime?.liveEvents).toEqual([]);
    expect(runtime?.taskRun).toBeNull();
  });

  it("分页刷新先于删除落盘返回时，墓碑阻止已删轮重新出现在列表末尾", () => {
    const store = useChatStore.getState();
    store.replaceHistoryPage([...round("t1", "q1", "a1"), ...round("t2", "q2", "a2")], 1, true, "s1");
    // 用户删除 t2：本地立即移除并登记墓碑，主进程物理删除尚在进行
    store.removeTurnFromHistory("t2", "s1");
    // 迟到的分页快照（删除尚未落盘）仍含 t2，且此时用户又发了新消息 t3
    store.replaceHistoryPage([...round("t1", "q1", "a1"), ...round("t2", "q2", "a2"), ...round("t3", "q3", "a3")], 1, true, "s1");
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId ?? "none")).toEqual(["t1", "t1", "t3", "t3"]);
  });

  it("setHistory 收到 runtime 尾部快照时丢弃墓碑轮内不带 turnId 的后续行", () => {
    const store = useChatStore.getState();
    store.setHistory([...round("t1", "q1", "a1")], "s1");
    store.markTurnDeleted("t2", "s1");
    // runtime 尾部：user 行带 turnId，assistant 行不带
    store.setHistory(
      [
        ...round("t1", "q1", "a1"),
        { role: "user", turnId: "t2", content: "q2" },
        { role: "assistant", content: "a2 [用户已中止]" },
      ],
      "s1",
    );
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId ?? "none")).toEqual(["t1", "t1"]);
  });

  it("中止轮删除后再发新消息：合并前剔除 incoming 里的墓碑轮，不带 turnId 的中止回复不会落到列表底部", () => {
    const store = useChatStore.getState();
    store.replaceHistoryPage([...round("t1", "q1", "a1"), ...round("t2", "q2", "a2")], 1, true, "s1");
    // 用户删除 t2（本地移除 + 墓碑），再发新消息 t3
    store.removeTurnFromHistory("t2", "s1");
    store.setHistory((h) => [...h, { role: "user", content: "q3" }], "s1");
    // sendChat 返回的 runtime 尾部：t1、t2(已删，主进程 runtime 尚未同步)、t3；
    // mergeIncomingHistory 会把 current 中找不到的行追加到末尾，所以必须先过滤
    const incoming = dropDeletedTurns(
      [
        ...round("t1", "q1", "a1"),
        { role: "user", turnId: "t2", content: "q2" },
        { role: "assistant", content: "a2 [用户已中止]" },
        { role: "user", turnId: "t3", content: "q3" },
        { role: "assistant", id: "reply-3", content: "a3" },
      ],
      useChatStore.getState().bySession.s1!.deletedTurnIds,
    );
    store.setHistory(incoming, "s1");
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.content)).toEqual(["q1", "a1", "q3", "a3"]);
    expect(rt.history.some((t) => t.content.includes("用户已中止"))).toBe(false);
  });

  it("墓碑轮的 user 行已被移除、其不带 turnId 的回复被追加到新轮之后时按孤儿行丢弃", () => {
    const store = useChatStore.getState();
    store.setHistory([...round("t1", "q1", "a1")], "s1");
    store.markTurnDeleted("t2", "s1");
    // 合并前先过滤 incoming：墓碑轮 t2 整轮（含不带 turnId 的 assistant 行）不会进入合并
    const incoming = dropDeletedTurns(
      [
        ...round("t1", "q1", "a1"),
        { role: "user", turnId: "t2", content: "q2" },
        { role: "assistant", content: "a2 [用户已中止]" },
        ...round("t3", "q3", "a3"),
      ],
      useChatStore.getState().bySession.s1!.deletedTurnIds,
    );
    expect(incoming.map((t) => t.content)).toEqual(["q1", "a1", "q3", "a3"]);
    store.setHistory(incoming, "s1");
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.content)).toEqual(["q1", "a1", "q3", "a3"]);
  });

  it("墓碑轮的回复排在墓碑 user 行之前（孤儿行）且新轮紧随其后时不误删新轮", () => {
    const store = useChatStore.getState();
    store.setHistory([...round("t1", "q1", "a1")], "s1");
    store.markTurnDeleted("t2", "s1");
    // setHistory 对合并结果兜底：墓碑 user 行本身一定被丢弃，其后的新轮完整保留
    store.setHistory(
      [
        ...round("t1", "q1", "a1"),
        { role: "assistant", content: "a2 [用户已中止]" },
        { role: "user", turnId: "t2", content: "q2" },
        ...round("t3", "q3", "a3"),
      ],
      "s1",
    );
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.some((t) => t.turnId === "t2")).toBe(false);
    expect(rt.history.map((t) => t.turnId ?? "none")).toEqual(["t1", "t1", "none", "t3", "t3"]);
  });

  it("有墓碑时没有孤儿行的新轮历史完整保留", () => {
    const store = useChatStore.getState();
    store.setHistory([...round("t1", "q1", "a1")], "s1");
    store.markTurnDeleted("t2", "s1");
    store.setHistory([...round("t1", "q1", "a1"), ...round("t3", "q3", "a3")], "s1");
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => t.turnId)).toEqual(["t1", "t1", "t3", "t3"]);
  });

  it("第 2 轮进行中 replaceHistoryPage 合并后不丢弃第 2 轮输入且不盖上第 1 轮 turnId", () => {
    const store = useChatStore.getState();
    store.setHistory(
      [
        { role: "user", turnId: "t1", content: "q1" },
        { role: "assistant", turnId: "t1", content: "a1" },
        { role: "user", content: "q2" },
      ],
      "s1",
    );
    store.replaceHistoryPage([...round("t1", "q1", "a1")], 1, false, "s1");
    const rt = useChatStore.getState().bySession.s1!;
    expect(rt.history.map((t) => `${t.role}:${t.turnId ?? "none"}:${t.content}`)).toEqual([
      "user:t1:q1",
      "assistant:t1:a1",
      "user:none:q2",
    ]);
  });
});
