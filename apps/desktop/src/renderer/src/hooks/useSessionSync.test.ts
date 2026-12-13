import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 在 Node 环境执行操作回调，保留真实 store 和 IPC 调用顺序。
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [initial, vi.fn()],
  useEffect: vi.fn(),
}));

import { useSessionSync } from "./useSessionSync";
import { useSessionStore } from "../store/session-store";
import { useChatStore } from "../store/chat-store";
import { syncFocusSession } from "../store/focus-session";

const projectA = { root: "E:/projectA", name: "projectA" };
const projectB = { root: "E:/projectB", name: "projectB" };
const originalSession = {
  id: "A1", title: "已有对话", updatedAt: "2026-01-01", pinned: false, projectRoot: projectA.root,
};

describe("新建对话的项目归属", () => {
  let backendRoot: string;
  let api: ReturnType<typeof useSessionSync>;
  let ipc: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    vi.useFakeTimers();
    backendRoot = projectA.root;
    useSessionStore.setState({
      workspace: projectA,
      projects: [projectA, projectB],
      sessions: [originalSession],
      sessionsByProject: { [projectA.root]: [originalSession] },
      activeSessionIdByProject: {},
      gitStatus: null,
    });
    useChatStore.setState({ bySession: {} });
    syncFocusSession("A1");
    ipc = {
      openWorkspaceDialog: vi.fn(async () => {
        backendRoot = projectB.root;
        // 模拟打开项目时，主进程先于 IPC 返回触发恢复事件。
        await api.applyOpened(undefined, { sanitize: true });
        return projectB;
      }),
      listProjects: vi.fn(async () => [projectA, projectB]),
      listChatSessions: vi.fn(async (root: string) => ({
        sessions: root === projectA.root ? [originalSession] : [],
      })),
      switchWorkspacePath: vi.fn(async (root: string) => { backendRoot = root; }),
      openWorkspacePath: vi.fn(async (root: string) => { backendRoot = root; }),
      createChatSession: vi.fn(async () => ({
        meta: { id: "new", title: "新会话", updatedAt: "2026-01-02", pinned: false, projectRoot: backendRoot },
        history: [],
        state: { mode: "agent" },
      })),
      getSessionState: vi.fn(() => { throw new Error("新建草稿不应恢复旧会话"); }),
      getGitStatus: vi.fn(async (root?: string) => ({
        isRepo: true, branch: root === projectB.root ? "feature-b" : "main",
        dirty: false, staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0, summary: "",
      })),
    };
    vi.stubGlobal("window", { owncoder: ipc });
    api = useSessionSync();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("重命名后忽略迟到的旧列表，重新加载仍读取保存的名称", async () => {
    let resolveOld!: (value: unknown) => void;
    ipc.listChatSessions.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    const refreshing = api.refreshSessions();
    const renamed = { ...originalSession, title: "用户输入的名称", customTitle: true };
    ipc.renameChatSession = vi.fn(async () => renamed);
    await api.onRenameSession(originalSession.id, renamed.title, projectA.root);
    resolveOld({ sessions: [originalSession] });
    await refreshing;
    expect(useSessionStore.getState().sessions[0].title).toBe(renamed.title);
    expect(useSessionStore.getState().sessionsByProject[projectA.root][0].title).toBe(renamed.title);
    expect(useSessionStore.getState().sessionTitle).toBe(renamed.title);
    ipc.listChatSessions.mockResolvedValue({ sessions: [renamed] });
    useSessionStore.setState({ sessions: [], sessionsByProject: {} });
    await useSessionSync().refreshSessions();
    expect(useSessionStore.getState().sessions[0].title).toBe(renamed.title);
    expect(ipc.renameChatSession).toHaveBeenCalledWith(originalSession.id, renamed.title, projectA.root);
  });

  it("选择已有项目后，首条消息在该项目创建会话", async () => {
    await api.onNewSession();
    await api.onSelectProject(projectB.root);
    expect(ipc.createChatSession).not.toHaveBeenCalled();
    await api.createPendingSession();
    expect(backendRoot).toBe(projectB.root);
    expect(useSessionStore.getState().sessionsByProject[projectB.root][0].projectRoot).toBe(projectB.root);
    expect(useSessionStore.getState().sessionsByProject[projectA.root]).toEqual([originalSession]);
  });

  it("pending-new 时跨项目点击已有会话，必须切换到该会话而不是只记项目归属", async () => {
    const b1 = { id: "B1", title: "B 的任务", updatedAt: "2026-01-01", pinned: false, projectRoot: projectB.root };
    useSessionStore.setState({
      sessionsByProject: { [projectA.root]: [originalSession], [projectB.root]: [b1] },
      activeSessionIdByProject: { [projectB.root]: "B1" },
    });
    ipc.switchChatSession = vi.fn(async () => ({
      state: { mode: "agent", sessionTitle: b1.title, queuedMessages: [] },
      history: [],
      terminal: [],
    }));
    ipc.getChatHistoryPage = vi.fn(async () => ({ turns: [], beforeSeq: null, hasMore: false }));

    await api.onNewSession();
    expect(api.pendingNewSessionRef.current).toBe(true);

    // AgentSidebar 跨项目点会话的原子路径：onSelectProject(root, sessionId)
    await api.onSelectProject(projectB.root, "B1");

    expect(useSessionStore.getState().activeSessionId).toBe("B1");
    expect(api.pendingNewSessionRef.current).toBe(false);
    expect(ipc.switchChatSession).toHaveBeenCalledWith("B1", projectB.root);
  });

  it("跨项目切走后继续更新运行会话，切回仍使用原运行状态", async () => {
    const b1 = { id: "B1", title: "B 的任务", updatedAt: "2026-01-01", pinned: false, projectRoot: projectB.root };
    useSessionStore.getState().setSessionsByProject((prev) => ({ ...prev, [projectB.root]: [b1] }));
    ipc.switchChatSession = vi.fn(async () => ({
      state: { mode: "agent", sessionTitle: b1.title, queuedMessages: [] },
      history: [],
      terminal: [],
    }));
    ipc.getChatHistoryPage = vi.fn(async () => ({ turns: [], beforeSeq: null, hasMore: false }));
    const chat = useChatStore.getState();
    chat.setSending(true, "A1");
    chat.setLiveEvents([{ kind: "text", id: "live-1", text: "开始", streaming: true }], "A1");

    await api.onSelectProject(projectB.root, "B1");
    expect(useSessionStore.getState().activeSessionId).toBe("B1");
    expect(ipc.getChatHistoryPage).toHaveBeenCalledWith("B1", undefined, 10);
    expect(useChatStore.getState().bySession.A1.liveEvents).toEqual([
      expect.objectContaining({ text: "开始" }),
    ]);

    chat.setLiveEvents([{ kind: "text", id: "live-1", text: "继续输出", streaming: true }], "A1");
    expect(useChatStore.getState().bySession.B1.liveEvents).toEqual([]);
    await api.onSelectProject(projectA.root, "A1");

    expect(useSessionStore.getState().activeSessionId).toBe("A1");
    expect(ipc.switchChatSession).toHaveBeenCalledWith("A1", projectA.root);
    expect(ipc.getChatHistoryPage).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().bySession.A1).toMatchObject({
      sending: true,
      liveEvents: [{ id: "live-1", text: "继续输出", streaming: true }],
    });

    chat.setSending(false, "A1");
    await api.onSelectProject(projectB.root, "B1");
    expect(useChatStore.getState().bySession.A1).toMatchObject({
      sending: false,
      status: "completed",
    });
    await api.onSelectProject(projectA.root, "A1");
    expect(ipc.getChatHistoryPage).toHaveBeenLastCalledWith("A1", undefined, 10);
  });

  it("切换会话时历史一律取 sqlite 分页，不应用 runtime/session.json 快照", async () => {
    useSessionStore.setState({
      sessionsByProject: { [projectA.root]: [originalSession] },
      activeSessionIdByProject: {},
    });
    // 模拟 runtime 快照与 sqlite 不一致：快照是旧数据
    ipc.switchChatSession = vi.fn(async () => ({
      state: { mode: "agent", sessionTitle: "旧标题", queuedMessages: [] },
      history: [{ role: "user", content: "STALE-RUNTIME-SNAPSHOT" }],
      terminal: [],
    }));
    ipc.getChatHistoryPage = vi.fn(async () => ({
      turns: [
        { role: "user", content: "sqlite-input" },
        { role: "assistant", content: "sqlite-reply" },
      ],
      beforeSeq: null,
      hasMore: false,
    }));

    await api.onSwitchSession("A1", projectA.root);

    const rt = useChatStore.getState().bySession["A1"];
    expect(rt.history.some((t) => t.content === "STALE-RUNTIME-SNAPSHOT")).toBe(false);
    expect(rt.history.map((t) => `${t.role}:${t.content}`)).toEqual(["user:sqlite-input", "assistant:sqlite-reply"]);
  });

  it("目标会话进行中时切换，不用首页替换 runtime 历史、不清空实时事件", async () => {
    useSessionStore.setState({
      sessionsByProject: { [projectA.root]: [originalSession] },
      activeSessionIdByProject: {},
    });
    useChatStore.setState({
      bySession: {
        A1: {
          ...useChatStore.getState().bySession["A1"]!,
          sending: true,
          status: "running",
          history: [
            { role: "user", turnId: "t1", content: "q1" },
            { role: "assistant", turnId: "t1", content: "a1" },
            { role: "user", content: "in-flight input" },
          ],
          liveEvents: [{ kind: "text", id: "live-1", text: "streaming", streaming: true }],
        },
      },
    });
    ipc.switchChatSession = vi.fn(async () => ({
      state: { mode: "agent", sessionTitle: originalSession.title, queuedMessages: [] },
      history: [],
      terminal: [],
    }));
    ipc.getChatHistoryPage = vi.fn(async () => ({
      turns: [
        { role: "user", turnId: "t1", content: "q1" },
        { role: "assistant", turnId: "t1", content: "a1" },
      ],
      beforeSeq: null,
      hasMore: false,
    }));

    await api.onSwitchSession("A1", projectA.root);

    const rt = useChatStore.getState().bySession["A1"]!;
    expect(rt.history.some((t) => t.content === "in-flight input")).toBe(true);
    expect(rt.liveEvents.some((e) => e.kind === "text")).toBe(true);
    expect(ipc.getChatHistoryPage).not.toHaveBeenCalled();
  });

  it.each([false, true])("打开新项目 B 后保留草稿并归属 B（先选择 A：%s）", async (selectAFirst) => {
    await api.onNewSession();
    if (selectAFirst) await api.onSelectProject(projectA.root);
    await api.onAddProject();
    expect(api.pendingNewSessionRef.current).toBe(true);
    expect(useSessionStore.getState().workspace?.root).toBe(projectB.root);
    expect(useSessionStore.getState().activeSessionId).toBeNull();
    expect(ipc.getSessionState).not.toHaveBeenCalled();
    expect(ipc.createChatSession).not.toHaveBeenCalled();
    await api.createPendingSession();
    expect(backendRoot).toBe(projectB.root);
    expect(useSessionStore.getState().sessionsByProject[projectB.root][0].projectRoot).toBe(projectB.root);
    expect(useSessionStore.getState().sessionsByProject[projectA.root]).toEqual([originalSession]);
  });

  it("草稿切换项目后按所选路径读取分支，后端仍保留原项目", async () => {
    await api.onNewSession();
    await api.refreshGit(projectA.root);
    expect(useSessionStore.getState().gitStatus?.branch).toBe("main");
    await api.onSelectProject(projectB.root);
    expect(backendRoot).toBe(projectA.root);
    expect(ipc.getGitStatus).toHaveBeenLastCalledWith(projectB.root);
    expect(useSessionStore.getState().gitStatus?.branch).toBe("feature-b");
  });

  it("切换项目时清空旧分支，非 Git 项目不残留分支", async () => {
    await api.onNewSession();
    await api.refreshGit(projectA.root);
    let resolveStatus!: (status: unknown) => void;
    ipc.getGitStatus.mockImplementationOnce(() => new Promise((resolve) => { resolveStatus = resolve; }));
    const switching = api.onSelectProject(projectB.root);
    await Promise.resolve();
    expect(useSessionStore.getState().workspace?.root).toBe(projectB.root);
    expect(useSessionStore.getState().gitStatus).toBeNull();
    resolveStatus({ isRepo: false, branch: null });
    await switching;
    expect(useSessionStore.getState().gitStatus?.isRepo).toBe(false);
    expect(useSessionStore.getState().gitStatus?.branch).toBeNull();
  });

  it("连续切换项目后忽略旧请求的迟到分支", async () => {
    await api.onNewSession();
    let resolveOld!: (status: unknown) => void;
    ipc.getGitStatus.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    const oldRefresh = api.refreshGit(projectA.root);
    await api.onSelectProject(projectB.root);
    await api.onSelectProject(projectA.root);
    resolveOld({ isRepo: true, branch: "stale" });
    await oldRefresh;
    expect(useSessionStore.getState().workspace?.root).toBe(projectA.root);
    expect(useSessionStore.getState().gitStatus?.branch).toBe("main");
  });

  it("缓存项目切换后刷新分支", async () => {
    useSessionStore.setState({ sessionsByProject: { [projectA.root]: [originalSession], [projectB.root]: [] } });
    await api.refreshGit(projectA.root);
    await api.onSelectProject(projectB.root);
    expect(backendRoot).toBe(projectB.root);
    expect(useSessionStore.getState().gitStatus?.branch).toBe("feature-b");
  });

  it("取消打开新项目后保留原先选择的项目", async () => {
    ipc.openWorkspaceDialog.mockResolvedValue(null);
    await api.onNewSession();
    await api.onSelectProject(projectA.root);
    await api.onAddProject();
    await api.createPendingSession();
    expect(backendRoot).toBe(projectA.root);
    expect(useSessionStore.getState().sessionsByProject[projectA.root][0].id).toBe("new");
  });
});
