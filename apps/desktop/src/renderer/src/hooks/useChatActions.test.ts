import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEffect as ReactUseEffect, type ChangeEvent, type ComponentProps, type ReactElement, type RefObject } from "react";

// 在 Node 中执行真实事件回调、草稿存储、新会话创建与发送链路。
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [initial, vi.fn()],
  useEffect: vi.fn(),
}));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (text: string) => text }) }));

import { mergeIncomingHistory, useChatActions } from "./useChatActions";
import { useSessionSync } from "./useSessionSync";
import { ComposerInput } from "../components/composer/ComposerInput";
import { useContextMenu } from "../components/composer/useContextMenu";
import { useSessionStore } from "../store/session-store";
import { useChatStore } from "../store/chat-store";
import { syncFocusSession } from "../store/focus-session";
import { getComposerDraftKey, PENDING_DRAFT_KEY, useUiStore } from "../store/ui-store";
import { shouldInitHistoryPage } from "../components/chat-log-model";
import type { ChatTurnDto, SpecTaskDocumentDto, TaskItemDto } from "../../../preload/index";
import { dropQueue, hydrateQueue, requestStop, resumeQueue } from "./queue-controller";

describe("mergeIncomingHistory", () => {
  it("replaces an optimistic user turn when the persisted turn has an id", () => {
    const merged = mergeIncomingHistory(
      [{ role: "user", content: "hello" }],
      [
        { role: "user", id: "turn-1", content: "hello" },
        { role: "assistant", id: "reply-1", content: "world" },
      ],
    );

    expect(merged).toEqual([
      { role: "user", id: "turn-1", content: "hello" },
      { role: "assistant", id: "reply-1", content: "world" },
    ]);
  });

  it("does not duplicate a committed reply already present in local history", () => {
    const reply = { role: "assistant" as const, id: "reply-1", content: "world" };
    const merged = mergeIncomingHistory(
      [
        { role: "user", content: "hello" },
        reply,
      ],
      [
        { role: "user", id: "turn-1", content: "hello" },
        { role: "assistant", id: "reply-1", content: "world" },
      ],
    );

    expect(merged).toEqual([
      { role: "user", id: "turn-1", content: "hello" },
      reply,
    ]);
  });

  it("停止时即使两轮文案相同也保留上一轮和当前乐观轮", () => {
    const previousUser = { role: "user" as const, turnId: "t1", content: "hello" };
    const previousReply = { role: "assistant" as const, turnId: "t1", content: "world" };
    const optimisticUser = { role: "user" as const, content: "hello" };
    const merged = mergeIncomingHistory(
      [previousUser, previousReply, optimisticUser],
      [previousUser, previousReply],
    );

    expect(merged).toEqual([previousUser, previousReply, optimisticUser]);
  });

  it("停止后返回的中止轮不得覆盖上一轮", () => {
    const previousUser = { role: "user" as const, turnId: "t1", content: "hello" };
    const previousReply = { role: "assistant" as const, turnId: "t1", content: "world" };
    const stoppedUser = { role: "user" as const, turnId: "t2", content: "hello" };
    const stoppedReply = { role: "assistant" as const, turnId: "t2", content: "[用户已中止]" };
    const optimisticUser = { role: "user" as const, content: "hello" };
    const merged = mergeIncomingHistory(
      [previousUser, previousReply, optimisticUser],
      [previousUser, previousReply, stoppedUser, stoppedReply],
    );

    expect(merged).toEqual([previousUser, previousReply, stoppedUser, stoppedReply]);
  });
});

describe("新会话输入到发送载荷", () => {
  const workspace = { root: "E:/project", name: "project" };
  let sync: ReturnType<typeof useSessionSync>;
  let actions: ReturnType<typeof useChatActions>;
  let ipc: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.useFakeTimers();
    useUiStore.setState({ drafts: {}, modeMenuOpen: false, modeSwitchPending: false });
    useChatStore.setState({ bySession: {} });
    useSessionStore.setState({
      workspace,
      mode: "agent",
      draftMode: null,
      pendingMode: null,
      lastModeSelection: null,
      llmConfigured: true,
      sessions: [],
      sessionsByProject: { [workspace.root]: [] },
      activePlanMetaBySession: {},
    });
    syncFocusSession(null);
    ipc = {
      switchWorkspacePath: vi.fn(async () => {}),
      createChatSession: vi.fn(async (_title, mode = "agent") => ({
        meta: { id: "new", title: "新会话", updatedAt: "2026-01-01", pinned: false },
        history: [],
        state: { mode },
      })),
      setMode: vi.fn(async (mode) => mode),
      sendChat: vi.fn(async (text: string, sid: string) => ({
        ok: true, history: [{ role: "user", content: text }], sessionId: sid, sessionTitle: text,
      })),
      getChatHistoryPage: vi.fn(async () => ({ turns: [], hasMore: false })),
      setQueuedMessages: vi.fn(async () => {}),
      listChatSessions: vi.fn(async () => ({ activeId: null, sessions: [] })),
      clearChat: vi.fn(async () => {}),
    };
    vi.stubGlobal("window", { owncoder: ipc });
    sync = useSessionSync();
    actions = useChatActions({
      ...sync,
      refreshChanges: vi.fn(async () => {}),
      refreshGit: vi.fn(async () => {}),
      refreshSessions: vi.fn(async () => {}),
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function input() {
    const key = getComposerDraftKey(useSessionStore.getState().activeSessionId, sync.pendingNewSessionRef.current);
    const onDraft = (text: string) => useUiStore.getState().setDraft(text, key);
    const draft = useUiStore.getState().drafts[key] ?? "";
    const textareaRef: RefObject<HTMLTextAreaElement | null> = { current: null };
    const ctx = useContextMenu(draft, onDraft, textareaRef);
    const tree = ComposerInput({
      draft, onDraft, textareaRef, ctx, mode: "agent", disabled: false,
      mention: { isOpen: false, mentionHits: [], mentionIndex: 0, syncMention: vi.fn(), insertMention: vi.fn(), handleKeyDown: () => false },
      attachments: [], attachmentImageSrc: () => null,
      onRemoveAttachment: vi.fn(), onRetryUpload: vi.fn(), onPreviewAttachment: vi.fn(), onNewSession: vi.fn(),
    });
    const textarea = (tree.props.children as ReactElement[]).find((child) => child?.type === "textarea")!;
    const props = textarea.props as ComponentProps<"textarea">;
    return {
      change: (value: string, inputType = "insertText") => props.onChange!({
        target: { value, selectionStart: value.length }, nativeEvent: { inputType },
      } as unknown as ChangeEvent<HTMLTextAreaElement>),
      ctx, textareaRef,
    };
  }

  it.each([
    ["仅粘贴普通文本", "粘贴的任务\n第二行", "insertFromPaste"],
    ["仅粘贴代码注释", "/* 修复输入同步 */\nconst value = 1;", "insertFromPaste"],
    ["仅粘贴绝对路径", "/home/user/project/file.ts", "insertFromPaste"],
    ["普通键盘输入", "键盘输入的任务", "insertText"],
    ["双斜杠注释", "// 注释内容", "insertFromPaste"],
  ])("%s 保留共享草稿并提交新会话", async (_name, text, inputType) => {
    await sync.onNewSession();
    input().change(text, inputType);
    expect(useUiStore.getState().drafts[PENDING_DRAFT_KEY]).toBe(text);
    await actions.onSend();
    await vi.runAllTimersAsync();
    expect(ipc.createChatSession).toHaveBeenCalledTimes(1);
    expect(ipc.sendChat).toHaveBeenCalledWith(text, "new", undefined);
    expect(useChatStore.getState().bySession.new?.history).toEqual([{ role: "user", content: text }]);
    expect(useUiStore.getState().drafts).toEqual({});
  });

  it("新会话未发送时可来回选择模式，首次发送使用最后一次选择", async () => {
    await sync.onNewSession();
    useUiStore.getState().setModeMenuOpen(true);
    await actions.onMode("spec");
    expect(useSessionStore.getState().draftMode).toBe("spec");
    expect(useUiStore.getState().modeMenuOpen).toBe(false);
    await actions.onMode("agent");
    expect(useSessionStore.getState().draftMode).toBe("agent");
    await actions.onMode("spec");
    expect(ipc.createChatSession).not.toHaveBeenCalled();
    expect(ipc.setMode).not.toHaveBeenCalled();

    input().change("按选中的模式发送");
    await actions.onSend();
    await vi.runAllTimersAsync();
    expect(ipc.createChatSession).toHaveBeenCalledExactlyOnceWith("新会话", "spec");
    expect(ipc.sendChat).toHaveBeenCalledExactlyOnceWith("按选中的模式发送", "new", undefined);
    expect(useSessionStore.getState().mode).toBe("spec");
    expect(useSessionStore.getState().draftMode).toBeNull();
  });

  it("当前会话立即显示待确认的模式，返回结果不会覆盖另一个会话", async () => {
    syncFocusSession("A");
    const result = deferred<"spec">();
    ipc.setMode.mockReturnValueOnce(result.promise);
    const selecting = actions.onMode("spec");
    expect(useSessionStore.getState().pendingMode).toEqual({ sessionId: "A", mode: "spec" });
    syncFocusSession("B");
    result.resolve("spec");
    await selecting;
    expect(ipc.setMode).toHaveBeenCalledExactlyOnceWith("spec", "A");
    expect(useSessionStore.getState().mode).toBe("agent");
    expect(useSessionStore.getState().pendingMode).toBeNull();
    expect(useUiStore.getState().modeSwitchPending).toBe(false);
  });

  it("切换会话时迟到的旧模式快照不会覆盖已经确认的模式选择", async () => {
    const loading = deferred<void>();
    const snapshot = deferred<unknown>();
    const loadingHistory = deferred<void>();
    const history = deferred<unknown>();
    ipc.switchChatSession = vi.fn(() => {
      loading.resolve();
      return snapshot.promise;
    });
    ipc.getChatHistoryPage = vi.fn(() => {
      loadingHistory.resolve();
      return history.promise;
    });
    const switching = sync.onSwitchSession("B");
    await loading.promise;
    expect(useSessionStore.getState().loadingModeSessionId).toBe("B");
    await actions.onMode("spec");
    expect(ipc.setMode).not.toHaveBeenCalled();

    snapshot.resolve({ state: { mode: "agent", queuedMessages: [] }, terminal: [] });
    await loadingHistory.promise;
    await actions.onMode("spec");
    history.resolve({ turns: [], hasMore: false });
    await switching;
    expect(useSessionStore.getState().mode).toBe("spec");
  });

  it("模式保存失败后恢复原选项，并允许再次切换", async () => {
    syncFocusSession("A");
    ipc.setMode.mockRejectedValueOnce(new Error("切换失败"));
    await actions.onMode("spec");
    expect(useSessionStore.getState().mode).toBe("agent");
    expect(useSessionStore.getState().pendingMode).toBeNull();
    expect(useUiStore.getState().modeSwitchPending).toBe(false);
    await actions.onMode("spec");
    expect(useSessionStore.getState().mode).toBe("spec");
  });

  it.each([
    ["awaiting_spec_approval", "下一步"],
    ["awaiting_design_approval", "这个方案我看过了，可以拆成可执行的清单了"],
    ["awaiting_design_approval", "接下来会做什么？"],
    ["awaiting_design_approval", "先修改设计，不要生成任务"],
    ["awaiting_tasks_approval", "继续"],
    ["awaiting_tasks_approval", "next!"],
  ])("在 %s 阶段原样发送 %s，不走桌面端审批或执行", async (stage, text) => {
    const sid = "review-spec";
    syncFocusSession(sid);
    useSessionStore.getState().setMode("spec");
    ipc.getSessionState = vi.fn(async () => ({ currentFeature: "login" }));
    ipc.listSpecs = vi.fn(async () => [{ name: "login", stage }]);
    ipc.keepAllChanges = vi.fn(async () => {});
    ipc.approveSpec = vi.fn();
    ipc.prepareSpecTaskExecution = vi.fn();
    const attachments = [{ name: "design.png", mimeType: "image/png", url: "data:image/png;base64,AA==" }];
    input().change(text);
    await actions.onSend(attachments);
    await vi.runAllTimersAsync();
    expect(ipc.getSessionState).not.toHaveBeenCalled();
    expect(ipc.listSpecs).not.toHaveBeenCalled();
    expect(ipc.approveSpec).not.toHaveBeenCalled();
    expect(ipc.keepAllChanges).not.toHaveBeenCalled();
    expect(ipc.prepareSpecTaskExecution).not.toHaveBeenCalled();
    expect(ipc.sendChat).toHaveBeenCalledExactlyOnceWith(text, sid, attachments);
    expect(useSessionStore.getState().mode).toBe("spec");
  });

  it("粘贴后继续编辑，发送最后一次编辑的值", async () => {
    await sync.onNewSession();
    input().change("粘贴", "insertFromPaste");
    input().change("粘贴后继续编辑");
    await actions.onSend();
    await vi.runAllTimersAsync();
    expect(ipc.sendChat).toHaveBeenCalledWith("粘贴后继续编辑", "new", undefined);
  });

  it("纯空白不创建会话也不发送", async () => {
    await sync.onNewSession();
    input().change(" \n\t ", "insertFromPaste");
    await actions.onSend();
    await vi.runAllTimersAsync();
    expect(ipc.createChatSession).not.toHaveBeenCalled();
    expect(ipc.sendChat).not.toHaveBeenCalled();
  });

  it("右键菜单仅粘贴后直接发送，不依赖键盘事件", async () => {
    await sync.onNewSession();
    const text = "/* 从剪贴板粘贴 */\n任务正文";
    vi.stubGlobal("navigator", { clipboard: { readText: vi.fn(async () => text) } });
    vi.stubGlobal("requestAnimationFrame", vi.fn());
    const editor = input();
    editor.textareaRef.current = { selectionStart: 0, selectionEnd: 0 } as HTMLTextAreaElement;
    editor.ctx.execCtxAction("paste");
    await Promise.resolve();
    expect(useUiStore.getState().drafts[PENDING_DRAFT_KEY]).toBe(text);
    await actions.onSend();
    await vi.runAllTimersAsync();
    expect(ipc.sendChat).toHaveBeenCalledWith(text, "new", undefined);
  });

  it("新会话创建期间清空草稿也不会改变已捕获的发送文本和附件", async () => {
    await sync.onNewSession();
    input().change("/path/to/file", "insertFromPaste");
    const attachments = [{ name: "file.txt", mimeType: "text/plain", url: "attachment://file-1", size: 10 }];
    ipc.createChatSession!.mockImplementationOnce(async () => {
      useUiStore.getState().clearSentDrafts();
      return { meta: { id: "new", title: "新会话", updatedAt: "2026-01-01", pinned: false }, history: [], state: { mode: "agent" } };
    });
    await actions.onSend(attachments);
    await vi.runAllTimersAsync();
    expect(ipc.sendChat).toHaveBeenCalledWith("/path/to/file", "new", attachments);
  });

  it("已识别的斜杠命令仍执行且不发送给模型", async () => {
    await sync.onNewSession();
    useUiStore.getState().setDraft("/clear", PENDING_DRAFT_KEY);
    await actions.onSend();
    await vi.runAllTimersAsync();
    expect(ipc.clearChat).toHaveBeenCalledWith("new");
    expect(ipc.sendChat).not.toHaveBeenCalled();
    expect(useUiStore.getState().drafts).toEqual({});
  });

  it("发送新一轮后清空上一轮任务分解卡片，待新分解到达再展示", async () => {
    await sync.onNewSession();
    input().change("执行任务", "insertText");
    const decomposition = {
      intent: "整理任务",
      userConstraints: [],
      tasks: [{ id: "t1", executionGuidance: "完成整理" }],
      relevantHistory: "",
      fallback: false,
    };
    useChatStore.getState().pushDecompose(decomposition, "new");
    expect(useChatStore.getState().bySession.new?.liveEvents).toEqual([
      expect.objectContaining({ kind: "decompose", decomposition }),
    ]);
    await actions.onSend();
    await vi.runAllTimersAsync();
    expect(ipc.sendChat).toHaveBeenCalledWith("执行任务", "new", undefined);
    // 第二轮已发送、新分解未到：不得残留第一轮分解
    expect(useChatStore.getState().bySession.new?.liveEvents).toEqual([]);
    useChatStore.getState().pushDecompose({ ...decomposition, intent: "第二轮" }, "new");
    const live = useChatStore.getState().bySession.new?.liveEvents ?? [];
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ kind: "decompose", decomposition: { intent: "第二轮" } });
  });

  it("发送接口只返回旧历史时保留本轮回复，下一轮开始前后顺序不变", async () => {
    const sid = "missing-tail";
    syncFocusSession(sid);
    useChatStore.setState({ bySession: {} });
    const history = [
      { role: "user" as const, turnId: "turn-1", content: "第一轮" },
      { role: "assistant" as const, turnId: "turn-1", content: "第一轮回复" },
    ];
    const response = { ok: true as const, history, sessionId: sid, sessionTitle: null };
    const pending = deferred<typeof response>();
    ipc.sendChat = vi.fn(() => pending.promise);
    const runtime = () => useChatStore.getState().bySession[sid];
    const contents = () => runtime()?.history.map((turn) => turn.content);
    useChatStore.getState().setHistory(history, sid);

    input().change("第二轮");
    const sending = actions.onSend();
    await vi.runAllTimersAsync();
    expect(runtime()?.sending).toBe(true);
    expect(contents()).toEqual(["第一轮", "第一轮回复", "第二轮"]);
    useChatStore.getState().setLiveEvents([
      { kind: "text", id: "live-reply", text: "第二轮回复", streaming: false },
    ], sid);

    pending.resolve(response);
    await sending;
    expect(contents()).toEqual(["第一轮", "第一轮回复", "第二轮", "第二轮回复"]);
    expect(runtime()?.liveEvents).toEqual([]);
  });

  it("第 2 轮进行中切回会话：首轮对齐不覆盖本轮输入，返回历史带分解时实时卡不重复", async () => {
    const sid = "running-session";
    syncFocusSession(sid);
    useChatStore.setState({ bySession: {} });
    const decomposition = {
      intent: "第二轮任务",
      userConstraints: [],
      tasks: [{ id: "t1", executionGuidance: "继续执行" }],
      relevantHistory: "",
      fallback: false,
    };
    const firstRound = [
      { role: "user" as const, id: "u1", turnId: "turn-1", content: "第一轮" },
      { role: "assistant" as const, id: "a1", turnId: "turn-1", content: "第一轮回复" },
    ];
    const sendResult = {
      ok: true as const,
      history: [
        ...firstRound,
        { role: "user" as const, id: "u2", turnId: "turn-2", content: "第二轮" },
        { role: "assistant" as const, id: "a2", turnId: "turn-2", content: "第二轮回复", taskDecomposition: decomposition },
      ],
      sessionId: sid,
      sessionTitle: null,
    };
    const send = deferred<typeof sendResult>();
    ipc.sendChat = vi.fn(() => send.promise);
    ipc.getChatHistoryPage = vi.fn(async () => ({ turns: firstRound, beforeSeq: 1, hasMore: false }));

    useChatStore.getState().setHistory(firstRound, sid);
    input().change("第二轮");
    const sending = actions.onSend();
    await vi.runAllTimersAsync();
    // 进行中：乐观用户行 + 流式正文 + 分解卡都只在 runtime；首页对齐必须跳过。
    const mid = useChatStore.getState().bySession[sid]!;
    expect(mid.sending).toBe(true);
    expect(mid.history).toEqual([...firstRound, { role: "user", content: "第二轮" }]);
    useChatStore.getState().pushDecompose(decomposition, sid);
    useChatStore.getState().upsertText("第二轮流式输出", sid);
    expect(
      shouldInitHistoryPage(
        { isActive: true, historyLength: mid.history.length, historyBeforeSeq: null, historyHasMore: false, historyLoading: false, sending: mid.sending },
        null,
        sid,
      ),
    ).toBe(false);
    // 模拟会话切换时的首页对齐：sending 会话的乐观行与尾部必须保留。
    useChatStore.getState().replaceHistoryPage(firstRound, 1, false, sid);
    const switched = useChatStore.getState().bySession[sid]!;
    expect(switched.history).toEqual([...firstRound, { role: "user", content: "第二轮" }]);
    expect(switched.liveEvents.map((e) => e.kind)).toEqual(["decompose", "text"]);

    // 轮次结束：返回 history 已带本轮分解快照 → 实时卡清空，避免与历史区重复。
    send.resolve(sendResult);
    await sending;
    await vi.runAllTimersAsync();
    const done = useChatStore.getState().bySession[sid]!;
    expect(done.sending).toBe(false);
    expect(done.history.map((t) => t.content)).toEqual(["第一轮", "第一轮回复", "第二轮", "第二轮回复"]);
    expect(done.liveEvents).toEqual([]);
  });

  it("applyChatResult 删除等待期间被删的历史轮次，不用旧合并快照复活", async () => {
    const sid = "deleted-round-race";
    syncFocusSession(sid);
    const firstRound = [
      { role: "user" as const, id: "u1", turnId: "turn-1", content: "第一轮" },
      { role: "assistant" as const, id: "a1", turnId: "turn-1", content: "第一轮回复" },
    ];
    const sendResult = {
      ok: true as const,
      history: [
        ...firstRound,
        { role: "user" as const, id: "u2", turnId: "turn-2", content: "新请求" },
        { role: "assistant" as const, id: "a2", turnId: "turn-2", content: "新回复" },
      ],
      sessionId: sid,
      sessionTitle: null,
    };
    const send = deferred<typeof sendResult>();
    const deleteRequest = deferred<void>();
    ipc.sendChat = vi.fn(() => send.promise);
    ipc.deleteChatTurn = vi.fn(() => deleteRequest.promise);
    ipc.getChatHistoryPage = vi.fn(async () => ({ turns: [], beforeSeq: 1, hasMore: false }));

    useChatStore.getState().setHistory(firstRound, sid);
    input().change("新请求");
    const sending = actions.onSend();
    await vi.runAllTimersAsync();
    useChatStore.getState().setStopping(true, sid);
    useChatStore.getState().discardInflightTurn(sid);
    send.resolve(sendResult);
    await vi.waitFor(() => expect(ipc.deleteChatTurn).toHaveBeenCalledWith("turn-2", sid));

    useChatStore.getState().removeTurnFromHistory("turn-1", sid);
    deleteRequest.resolve();
    await sending;
    await vi.runAllTimersAsync();

    const runtime = useChatStore.getState().bySession[sid]!;
    expect(runtime.history).toEqual([]);
    expect(runtime.deletedTurnIds).toContain("turn-1");
    expect(runtime.deletedTurnIds).toContain("turn-2");
    expect(ipc.deleteChatTurn).toHaveBeenCalledWith("turn-2", sid);
  });

  it("applyChatResult 用返回最新轮 turnId 回填尾部无 turnId 的乐观 user 行", async () => {
    const sid = "backfill-session";
    syncFocusSession(sid);
    useChatStore.setState({ bySession: {} });
    const firstRound = [
      { role: "user" as const, id: "u1", turnId: "turn-1", content: "第一轮" },
      { role: "assistant" as const, id: "a1", turnId: "turn-1", content: "第一轮回复" },
    ];
    const sendResult = {
      ok: true as const,
      history: [
        ...firstRound,
        { role: "user" as const, id: "u2", turnId: "turn-2", content: "第二轮" },
        { role: "assistant" as const, id: "a2", turnId: "turn-2", content: "第二轮回复" },
      ],
      sessionId: sid,
      sessionTitle: null,
    };
    const send = deferred<typeof sendResult>();
    ipc.sendChat = vi.fn(() => send.promise);
    ipc.getChatHistoryPage = vi.fn(async () => ({ turns: sendResult.history, beforeSeq: 1, hasMore: false }));

    useChatStore.getState().setHistory(firstRound, sid);
    input().change("第二轮");
    const sending = actions.onSend();
    await vi.runAllTimersAsync();
    const mid = useChatStore.getState().bySession[sid]!;
    expect(mid.history.at(-1)).toEqual({ role: "user", content: "第二轮" });

    send.resolve(sendResult);
    await sending;
    await vi.runAllTimersAsync();
    const done = useChatStore.getState().bySession[sid]!;
    expect(done.sending).toBe(false);
    expect(done.history.at(-2)).toMatchObject({ role: "user", turnId: "turn-2", content: "第二轮" });
  });

  it("不切换会话连续发送，结构化正文和发送结果都能接管空历史行", async () => {
    const { buildLogBlocks } = await import("../components/chat-log-model");
    const sid = "current-reply";
    syncFocusSession(sid);
    useChatStore.setState({ bySession: {} });
    useChatStore.getState().setHistory([], sid);
    const history: ReturnType<typeof useChatStore.getState>["history"] = [];
    ipc.getChatHistoryPage = vi.fn(async () => ({ turns: [], beforeSeq: 1, hasMore: false }));
    for (const n of [1, 2, 3]) {
      if (n === 3) {
        syncFocusSession("other");
        syncFocusSession(sid);
      }
      const before = useChatStore.getState().bySession[sid]!.history;
      const turnId = `turn-${n}`;
      ipc.sendChat = vi.fn(async () => {
        history.push({ role: "user", turnId, content: `问题${n}` }, {
          role: "assistant", id: `a${n}`, turnId, content: "",
          parts: n === 1 ? [{ type: "text", text: "答" }, { type: "text", text: "案1" }] : [{ type: "thinking", text: "思考" }],
        });
        useChatStore.getState().setLiveEvents([
          { kind: "text", id: `live-${n}`, text: n === 3 ? "答案3" : "部分输出", streaming: false },
        ], sid);
        return { ok: true as const, history: [...history], assistantText: n === 2 ? "答案2" : "", sessionId: sid, sessionTitle: null };
      });
      input().change(`问题${n}`);
      await actions.onSend();
      await vi.runAllTimersAsync();
      const done = useChatStore.getState().bySession[sid]!;
      expect(done.sending).toBe(false);
      expect(done.history).not.toBe(before);
      expect(done.history.filter(t => t.role === "assistant").map(t => t.content)).toEqual(["答案1", "答案2", "答案3"].slice(0, n));
      expect(done.liveEvents).toEqual([]);
      expect(buildLogBlocks(done.history, done.sending, done.liveEvents.length).filter(b => b.kind === "assistant")).toHaveLength(n);
    }
  });

  it("发送后首页缺最后一轮真实 assistant 行时，runtime 回复不被页面占位替换", async () => {
    const sid = "last-turn-guard-session";
    syncFocusSession(sid);
    useChatStore.setState({ bySession: {} });
    const sendResult = {
      ok: true as const,
      history: [
        { role: "user" as const, id: "u1", turnId: "turn-1", content: "第一轮" },
        { role: "assistant" as const, id: "a1", turnId: "turn-1", content: "第一轮回复" },
        { role: "user" as const, id: "u2", turnId: "turn-2", content: "第二轮" },
        { role: "assistant" as const, id: "a2", turnId: "turn-2", content: "runtime 回复" },
      ],
      sessionId: sid,
      sessionTitle: null,
    };
    ipc.sendChat = vi.fn(async () => sendResult);
    // 首页投影该轮只剩 user 行（无真实 assistant），模拟 interruptedReplyFor / slim 投影。
    ipc.getChatHistoryPage = vi.fn(async () => ({
      turns: [
        { role: "user", turnId: "turn-1", content: "第一轮" },
        { role: "assistant", turnId: "turn-1", content: "第一轮回复" },
        { role: "user", turnId: "turn-2", content: "第二轮" },
      ],
      beforeSeq: 1,
      hasMore: false,
    }));

    useChatStore.getState().setHistory(
      [
        { role: "user", id: "u1", turnId: "turn-1", content: "第一轮" },
        { role: "assistant", id: "a1", turnId: "turn-1", content: "第一轮回复" },
      ],
      sid,
    );
    input().change("第二轮");
    const sending = actions.onSend();
    await sending;
    await vi.runAllTimersAsync();
    const done = useChatStore.getState().bySession[sid]!;
    expect(done.sending).toBe(false);
    const contents = done.history.map((t) => t.content);
    expect(contents).toContain("runtime 回复");
    expect(done.history.at(-1)).toMatchObject({ role: "assistant", turnId: "turn-2", content: "runtime 回复" });
  });

  it("返回 history 只含已落盘的上一轮时，不得把本轮乐观行盖上上一轮的 turnId", async () => {
    const sid = "abort-prefix-session";
    syncFocusSession(sid);
    useChatStore.setState({ bySession: {} });
    const firstRound = [
      { role: "user" as const, id: "u1", turnId: "turn-1", content: "第一轮" },
      { role: "assistant" as const, id: "a1", turnId: "turn-1", content: "第一轮回复" },
    ];
    // Stop / 中止：本轮尚未落盘，返回的只是已持久化的上一轮前缀。
    const sendResult = { ok: true as const, history: firstRound, sessionId: sid, sessionTitle: null };
    const send = deferred<typeof sendResult>();
    ipc.sendChat = vi.fn(() => send.promise);
    ipc.getChatHistoryPage = vi.fn(async () => ({ turns: firstRound, beforeSeq: 1, hasMore: false }));

    useChatStore.getState().setHistory(firstRound, sid);
    input().change("第二轮");
    const sending = actions.onSend();
    await vi.runAllTimersAsync();

    send.resolve(sendResult);
    await sending;
    await vi.runAllTimersAsync();
    const done = useChatStore.getState().bySession[sid]!;
    expect(done.history.at(-1)).toEqual({ role: "user", content: "第二轮" });
    expect(done.history.at(-1)?.turnId).toBeUndefined();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function task(id: string, status: TaskItemDto["status"] = "pending", dependsOn: string[] = []): TaskItemDto {
  return { id, status, dependsOn, executionGuidance: id, retryCount: 0, maxRetries: 2 };
}

describe("spec task orchestration", () => {
  const sid = "spec-task-session";
  const otherSid = "other-spec-task-session";
  const path = ".owncoder/specs/sessions/spec-task-session/login/tasks.md";
  const version = "revision-1";
  const approvedAt = "2026-01-01T00:00:00.000Z";
  const doc = (...tasks: TaskItemDto[]): SpecTaskDocumentDto => ({ path, version, approvedAt, tasks, currentTaskId: null });
  const ref = (taskId: string) => ({ path, version, approvedAt, taskId });
  const completed = (sessionId = sid, history: ChatTurnDto[] = []) => ({
    ok: true as const, history, sessionId, sessionTitle: null, taskOutcome: { status: "completed" as const },
  });
  const deps = {
    applySessionState: vi.fn(async () => null),
    refreshChanges: vi.fn(async () => {}),
    refreshGit: vi.fn(async () => {}),
    refreshSessions: vi.fn(async () => {}),
    refreshSpecs: vi.fn(async () => {}),
    refreshActivePlan: vi.fn(async () => null),
    pendingNewSessionRef: { current: false },
    createPendingSession: vi.fn(async () => null),
    onNewSession: vi.fn(async () => {}),
  };
  let actions: ReturnType<typeof useChatActions>;
  let ipc: Record<string, ReturnType<typeof vi.fn>>;
  let latest: SpecTaskDocumentDto | null;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ReactUseEffect).mockImplementation((effect) => { cleanup = effect(); });
    useChatStore.setState({ bySession: {} });
    useUiStore.setState({ drafts: {} });
    useSessionStore.setState({
      workspace: { root: "E:/project", name: "project" },
      llmConfigured: true,
      mode: "agent",
      activePlanMetaBySession: {},
    });
    syncFocusSession(sid);
    latest = doc(task("first"), task("second", "pending", ["first"]));
    ipc = {
      keepAllChanges: vi.fn(async () => {}),
      getChatHistory: vi.fn(async () => []),
      getSpecTaskDocument: vi.fn(async () => latest),
      getChatHistoryPage: vi.fn(async () => ({ turns: [], hasMore: false })),
      prepareSpecTaskExecution: vi.fn(async () => {
        if (latest && !latest.approvedAt) latest = { ...latest, approvedAt };
        return { mode: "agent", currentFeature: "login" };
      }),
      updateTask: vi.fn(async () => null),
      sendChat: vi.fn(async () => completed()),
      setQueuedMessages: vi.fn(async () => {}),
    };
    vi.stubGlobal("window", { owncoder: ipc });
    actions = useChatActions(deps);
  });

  let cleanup: ReturnType<Parameters<typeof ReactUseEffect>[0]>;
  afterEach(() => {
    if (typeof cleanup === "function") cleanup();
    vi.mocked(ReactUseEffect).mockReset();
    dropQueue(sid);
    dropQueue(otherSid);
    vi.unstubAllGlobals();
  });

  it("runs dependency-ready pending tasks serially as chat turns using refreshed state", async () => {
    latest = doc(task("second", "pending", ["first", "skipped"]), task("first"), task("skipped", "skipped"));
    const initial = latest;
    const firstTurn = deferred<ReturnType<typeof completed>>();
    const persisted: ChatTurnDto[] = [];
    ipc.sendChat!.mockImplementationOnce((text: string) => {
      persisted.push({ role: "user", id: "user-1", content: text });
      return firstTurn.promise;
    }).mockImplementationOnce(async (text: string) => {
      persisted.push({ role: "user", id: "user-2", content: text });
      latest = doc(task("first", "completed"), task("second", "completed"));
      return completed(sid, [...persisted]);
    });

    const run = actions.onExecuteSpecTasks(sid, initial);
    await vi.waitFor(() => expect(ipc.sendChat).toHaveBeenCalledExactlyOnceWith(expect.any(String), sid, undefined, ref("first")));
    expect(useChatStore.getState().isSessionSending(sid)).toBe(true);
    expect(deps.refreshActivePlan).toHaveBeenCalledExactlyOnceWith(sid);
    latest = doc(task("second", "pending", ["first", "skipped"]), task("first", "completed"), task("skipped", "skipped"));
    firstTurn.resolve(completed(sid, [...persisted]));
    await run;

    expect(ipc.sendChat).toHaveBeenNthCalledWith(2, expect.any(String), sid, undefined, ref("second"));
    expect(ipc.sendChat).toHaveBeenCalledTimes(2);
    expect(ipc.getSpecTaskDocument).toHaveBeenCalledTimes(4);
    expect(deps.refreshActivePlan).toHaveBeenCalledTimes(3);
    expect(useChatStore.getState().bySession[sid]?.history).toEqual(persisted);
    expect(useChatStore.getState().isSessionSending(sid)).toBe(false);
    expect(ipc.setQueuedMessages).not.toHaveBeenCalled();
  });

  it("runs only the selected row without prior activation and does not start its dependent", async () => {
    const initial = { ...doc(task("unrelated"), task("selected"), task("dependent", "pending", ["selected"])), approvedAt: null };
    latest = initial;
    ipc.sendChat!.mockImplementationOnce(async () => {
      latest = doc(task("unrelated"), task("selected", "completed"), task("dependent", "pending", ["selected"]));
      return completed();
    });
    await actions.onExecuteSpecTasks(sid, initial, "selected");
    expect(ipc.prepareSpecTaskExecution).toHaveBeenCalledExactlyOnceWith(path, version, sid);
    expect(ipc.sendChat).toHaveBeenCalledExactlyOnceWith(expect.any(String), sid, undefined, ref("selected"));
  });

  it("does not run a different row when the selected row is blocked by a prerequisite", async () => {
    const initial = doc(task("prerequisite"), task("selected", "pending", ["prerequisite"]));
    latest = initial;
    await actions.onExecuteSpecTasks(sid, initial, "selected");
    expect(ipc.prepareSpecTaskExecution).not.toHaveBeenCalled();
    expect(ipc.sendChat).not.toHaveBeenCalled();
  });

  it("stops on failure and retries it only on another explicit batch start", async () => {
    latest = doc(task("retry", "pending", ["done"]), task("unrelated"), task("done", "completed"));
    ipc.sendChat!.mockImplementationOnce(async () => {
      latest = doc(task("retry", "failed", ["done"]), task("unrelated"), task("done", "completed"));
      return { ...completed(), taskOutcome: { status: "failed" } };
    }).mockImplementationOnce(async () => {
      latest = doc(task("retry", "completed"), task("unrelated"), task("done", "completed"));
      return completed();
    });

    await actions.onExecuteSpecTasks(sid, latest);
    expect(ipc.sendChat).toHaveBeenCalledExactlyOnceWith(expect.any(String), sid, undefined, ref("retry"));

    await actions.onExecuteSpecTasks(sid, latest);
    expect(ipc.sendChat).toHaveBeenCalledTimes(3);
    expect(ipc.sendChat).toHaveBeenNthCalledWith(2, expect.any(String), sid, undefined, ref("retry"));
    expect(ipc.sendChat).toHaveBeenNthCalledWith(3, expect.any(String), sid, undefined, ref("unrelated"));
  });

  it.each([
    ["empty", []],
    ["missing dependency", [task("blocked", "pending", ["missing"])]],
    ["failed dependency", [task("blocked", "pending", ["dependency"]), task("dependency", "failed", ["missing"])]],
    ["in-progress task", [task("busy", "in_progress"), task("ready")]],
    ["finished tasks", [task("done", "completed"), task("skipped", "skipped")]],
  ] as const)("does not prepare or execute a document with %s", async (_reason, tasks) => {
    const initial = doc(...tasks);
    latest = initial;
    await actions.onExecuteSpecTasks(sid, initial);
    expect(ipc.prepareSpecTaskExecution).not.toHaveBeenCalled();
    expect(ipc.sendChat).not.toHaveBeenCalled();
  });

  it.each(["failed", "blocked", "cancelled", "missing", "error", "rejected", "not persisted"] as const)(
    "does not advance after a %s outcome", async (status) => {
      const initial = doc(task("first"), task("independent"));
      latest = initial;
      ipc.sendChat!.mockImplementationOnce(async () => {
        latest = doc(task("first", status === "not persisted" ? "failed" : "completed"), task("independent"));
        if (status === "rejected") throw new Error("IPC rejected");
        if (status === "error") return { ...completed(), ok: false, error: "Send failed" };
        if (status === "not persisted") return completed();
        return { ...completed(), taskOutcome: status === "missing" ? undefined : { status } };
      });
      await actions.onExecuteSpecTasks(sid, initial);
      expect(ipc.sendChat).toHaveBeenCalledTimes(1);
      expect(ipc.getSpecTaskDocument).toHaveBeenCalledTimes(3);
      expect(useChatStore.getState().isSessionSending(sid)).toBe(false);
    },
  );

  it.each([
    ["unavailable", null],
    ["different path", { path: "other/tasks.md" }],
    ["changed version", { version: "revision-2" }],
    ["changed approval", { approvedAt: "2026-01-02T00:00:00.000Z" }],
    ["unapproved", { approvedAt: null }],
  ] as const)("stops at a %s document", async (_reason, change) => {
    const initial = doc(task("first"), task("independent"));
    const changed = change && { ...doc(task("first", "completed"), task("independent")), ...change };
    if (!change || "path" in change || "version" in change) {
      latest = changed;
      await actions.onExecuteSpecTasks(sid, initial);
      expect(ipc.prepareSpecTaskExecution).not.toHaveBeenCalled();
      expect(ipc.sendChat).not.toHaveBeenCalled();
    }

    latest = initial;
    ipc.sendChat!.mockImplementationOnce(async () => {
      latest = changed;
      return completed();
    });
    await actions.onExecuteSpecTasks(sid, initial);
    expect(ipc.sendChat).toHaveBeenCalledTimes(1);
  });

  it("locks duplicate runs per session without blocking another session", async () => {
    const initial = latest!;
    const loading = deferred<SpecTaskDocumentDto>();
    ipc.getSpecTaskDocument!.mockImplementationOnce(() => loading.promise);
    const run = actions.onExecuteSpecTasks(sid, initial);
    await actions.onExecuteSpecTasks(sid, initial);
    await actions.onExecuteSpecTasks(otherSid, initial);
    expect(ipc.sendChat).toHaveBeenCalledExactlyOnceWith(expect.any(String), otherSid, undefined, ref("first"));
    loading.resolve(initial);
    await run;
    expect(ipc.sendChat).toHaveBeenNthCalledWith(2, expect.any(String), sid, undefined, ref("first"));
  });

  it("honors Stop during document refresh without waking queued ordinary messages", async () => {
    const initial = latest!;
    const reloading = deferred<SpecTaskDocumentDto>();
    ipc.getSpecTaskDocument!.mockResolvedValueOnce(initial).mockResolvedValueOnce(initial).mockImplementationOnce(() => reloading.promise);
    const run = actions.onExecuteSpecTasks(sid, initial);
    await vi.waitFor(() => expect(ipc.getSpecTaskDocument).toHaveBeenCalledTimes(3));
    requestStop(sid);
    useChatStore.getState().setStopping(true, sid);
    useUiStore.getState().setDraft("ordinary", sid);
    await actions.onSend();
    reloading.resolve(doc(task("first", "completed"), task("second")));
    await run;
    resumeQueue(sid);
    expect(ipc.sendChat).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().bySession[sid]).toMatchObject({ sending: false, stopping: false, queuedMessages: [{ text: "ordinary" }] });

    actions.sendQueued(sid, 0);
    await vi.waitFor(() => expect(ipc.sendChat).toHaveBeenNthCalledWith(2, "ordinary", sid, undefined));
  });

  it("自动继续发送切换会话期间剩余的待发送消息", async () => {
    const turn = deferred<ReturnType<typeof completed>>();
    ipc.sendChat!.mockImplementationOnce(() => turn.promise);
    hydrateQueue(sid, [{ text: "first" }, { text: "second" }]);
    useUiStore.getState().setDraft("", sid);

    syncFocusSession(sid);
    useUiStore.getState().setDraft("trigger", sid);
    await actions.onSend();
    await vi.waitFor(() => expect(ipc.sendChat).toHaveBeenCalledTimes(1));
    expect(ipc.sendChat).toHaveBeenNthCalledWith(1, "trigger", sid, undefined);

    syncFocusSession(otherSid);
    turn.resolve(completed());
    await vi.waitFor(() => expect(ipc.sendChat).toHaveBeenCalledTimes(3));
    expect(ipc.sendChat).toHaveBeenNthCalledWith(2, "first", sid, undefined);
    expect(ipc.sendChat).toHaveBeenNthCalledWith(3, "second", sid, undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ipc.sendChat).toHaveBeenCalledTimes(3);
  });

  it("批量任务结束后保留待发送项和新草稿", async () => {
    const initial = latest!;
    const turn = deferred<ReturnType<typeof completed>>();
    ipc.sendChat!.mockImplementationOnce(() => turn.promise);
    const run = actions.onExecuteSpecTasks(sid, initial);
    await vi.waitFor(() => expect(ipc.sendChat).toHaveBeenCalledTimes(1));
    useUiStore.getState().setDraft("ordinary", sid);
    await actions.onSend();
    expect(ipc.sendChat).toHaveBeenCalledTimes(1);
    turn.resolve(completed());
    useUiStore.getState().setDraft("继续编辑", sid);
    await run;
    expect(ipc.sendChat).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().bySession[sid]?.queuedMessages).toMatchObject([{ text: "ordinary" }]);
    expect(useUiStore.getState().drafts[sid]).toBe("继续编辑");
  });

  it("does not unpause ordinary messages when starting a fresh spec action", async () => {
    hydrateQueue(sid, [{ text: "paused ordinary message" }]);
    requestStop(sid);

    await actions.onExecuteSpecTasks(sid, latest!);
    resumeQueue(sid);
    expect(ipc.sendChat).toHaveBeenCalledExactlyOnceWith(expect.any(String), sid, undefined, ref("first"));
    expect(useChatStore.getState().bySession[sid]?.queuedMessages).toMatchObject([{ text: "paused ordinary message" }]);
  });

  it.each(["first activation", "switched back to Spec"])("prepares the exact document on %s and refreshes progress before sending", async (reason) => {
    const initial = { ...latest!, approvedAt: reason === "first activation" ? null : approvedAt };
    latest = initial;
    useSessionStore.getState().setMode("spec");
    const refreshing = deferred<null>();
    deps.refreshActivePlan.mockImplementationOnce(() => refreshing.promise);
    const run = actions.onExecuteSpecTasks(sid, initial);
    await vi.waitFor(() => expect(deps.refreshActivePlan).toHaveBeenCalledExactlyOnceWith(sid));
    expect(ipc.prepareSpecTaskExecution).toHaveBeenCalledExactlyOnceWith(path, version, sid);
    expect(deps.refreshSpecs).toHaveBeenCalledExactlyOnceWith(sid);
    expect(useSessionStore.getState().mode).toBe("agent");
    expect(ipc.sendChat).not.toHaveBeenCalled();
    refreshing.resolve(null);
    await run;
    expect(ipc.sendChat).toHaveBeenCalledExactlyOnceWith(expect.any(String), sid, undefined, ref("first"));
  });

  it("preserves the new session's focused mode when focus changes during preparation", async () => {
    const initial = latest!;
    const preparation = deferred<{ mode: string; currentFeature: string }>();
    ipc.prepareSpecTaskExecution!.mockImplementationOnce(() => preparation.promise);
    const run = actions.onExecuteSpecTasks(sid, initial);
    await vi.waitFor(() => expect(ipc.prepareSpecTaskExecution).toHaveBeenCalledOnce());
    syncFocusSession(otherSid);
    useSessionStore.getState().setMode("spec");
    preparation.resolve({ mode: "agent", currentFeature: "login" });
    await run;
    expect(useSessionStore.getState().mode).toBe("spec");
    expect(deps.refreshSpecs).toHaveBeenCalledExactlyOnceWith(sid);
    expect(ipc.sendChat).toHaveBeenCalledExactlyOnceWith(expect.any(String), sid, undefined, ref("first"));
  });

  it("reports preparation errors and releases the lock for another click", async () => {
    const initial = latest!;
    ipc.prepareSpecTaskExecution!.mockRejectedValueOnce(new Error("Stale version"));
    await actions.onExecuteSpecTasks(sid, initial);
    expect(useChatStore.getState().bySession[sid]?.errorAlert).toMatchObject({ message: "Stale version" });
    expect(deps.refreshActivePlan).not.toHaveBeenCalled();
    expect(ipc.sendChat).not.toHaveBeenCalled();
    await actions.onExecuteSpecTasks(sid, initial);
    expect(ipc.prepareSpecTaskExecution).toHaveBeenCalledTimes(2);
    expect(ipc.sendChat).toHaveBeenCalledTimes(1);
  });

  it("honors Stop while the initial document is loading without preparing it", async () => {
    const initial = latest!;
    const loading = deferred<SpecTaskDocumentDto>();
    ipc.getSpecTaskDocument!.mockImplementationOnce(() => loading.promise);
    const run = actions.onExecuteSpecTasks(sid, initial);
    requestStop(sid);
    loading.resolve(initial);
    await run;
    expect(ipc.prepareSpecTaskExecution).not.toHaveBeenCalled();
    expect(ipc.sendChat).not.toHaveBeenCalled();
  });

  it("anchors document task updates to the approval and preserves the legacy call shape", async () => {
    await actions.onUpdateTask("first", "skipped", sid, { ...latest!, approvedAt: null });
    expect(ipc.updateTask).not.toHaveBeenCalled();
    await actions.onUpdateTask("first", "skipped", sid, latest!);
    await actions.onUpdateTask("first", "pending", sid);
    expect(ipc.updateTask).toHaveBeenNthCalledWith(1, "first", "skipped", undefined, sid, ref("first"));
    expect(ipc.updateTask).toHaveBeenNthCalledWith(2, "first", "pending", undefined, sid);
  });
});
