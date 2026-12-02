import { beforeEach, describe, expect, it } from "vitest";
import { useChatStore, mergeHistoryPage } from "./chat-store";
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
});
