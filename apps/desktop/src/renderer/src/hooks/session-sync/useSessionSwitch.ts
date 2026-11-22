/**
 * useSessionSwitch
 *
 * Session switching: switchSessionInternal performs the full optimistic +
 * backend-backed switch (state-machine serialized, navigation-version
 * guarded), and onSwitchSession is its queue-serialized public wrapper.
 *
 * switchSessionInternal is also reused by the project fast path through
 * switchSessionInternalRef, so cross-project clicks load history exactly like
 * a manual session click.
 */
import { useCallback } from "react";
import { useChatStore } from "../../store/chat-store";
import { useSessionStore } from "../../store/session-store";
import { getFocusSessionId, syncFocusSession } from "../../store/focus-session";
import { dropQueue, hasLocalQueueChanges, hydrateQueue, resumeQueue } from "../queue-controller";
import { isSessionBusy, watchIdleSession } from "./session-snapshot";
import { sessionStateMachine } from "../../store/session-state-machine";
import type { SessionSyncContext } from "./types";
import type { SyncRefreshers } from "./useSyncRefreshers";

export function useSessionSwitch(
  ctx: SessionSyncContext,
  refreshers: SyncRefreshers,
  applyHistory: (turns: import("../../../../preload/index").ChatTurnDto[], sid?: string) => void,
) {
  const {
    session,
    chat,
    workspaceRef,
    pendingNewSessionRef,
    pendingProjectRef,
    previousSessionIdRef,
    setPendingNewSession,
    enqueueNavigation,
    isNavigationCurrent,
  } = ctx;
  const { refreshChanges, refreshPlans, refreshSpecs, refreshActivePlan, refreshSessions } = refreshers;

  const switchSessionInternal = useCallback(
    async (
      id: string,
      navigationVersion: number,
      rollbackId = getFocusSessionId(),
      projectRoot?: string,
    ) => {
      previousSessionIdRef.current = rollbackId;
      // 取消 pending-new 状态
      pendingNewSessionRef.current = false;
      pendingProjectRef.current = null;
      useSessionStore.setState({ draftMode: null });
      setPendingNewSession(false);

      // 使用状态机确保串行执行，避免并发切换导致的状态混乱
      return sessionStateMachine.executeForSession(id, "switch", async () => {
        try {
          const modeSelectionAtStart = useSessionStore.getState().lastModeSelection;
          // 主进程加载前写模式会提前创建空运行时，导致会话恢复跳过读盘。
          useSessionStore.setState({ loadingModeSessionId: id });
          // 1. 立即更新 UI 状态（乐观更新）- 让用户感觉切换很快
          syncFocusSession(id);

          const isCurrent = () => isNavigationCurrent(navigationVersion) && getFocusSessionId() === id;
          const canApplySwitchSnapshot = watchIdleSession(id, isCurrent);
          const terminalAtStart = useChatStore.getState().bySession[id]?.terminal;
          const queueAtStart = useChatStore.getState().bySession[id]?.queuedMessages;
          const planPathAtStart = useSessionStore.getState().activePlanPathBySession[id];
          const titleAtStart = useSessionStore.getState().sessionTitle;

          // 3. Always notify main so it can persist+unload the previous idle
          // runtime. Skipping this on cache hits was the multi-session OOM path:
          // renderer kept bySession forever and main never called unloadIdleRuntime.
          const targetRoot = projectRoot ?? workspaceRef.current?.root;
          if (targetRoot && workspaceRef.current?.root !== targetRoot) {
            await window.owncoder.switchWorkspacePath(targetRoot);
            if (!isCurrent()) return;
            const targetProject = useSessionStore.getState().projects.find((p) => p.root === targetRoot);
            const targetWorkspace = { root: targetRoot, name: targetProject?.name ?? targetRoot };
            session.setWorkspace(targetWorkspace);
            session.setSessions(useSessionStore.getState().sessionsByProject[targetRoot] ?? []);
            // 手风琴侧栏：聚焦某个会话时必须同时打开它所属的项目，
            // 否则 sidebar 停留在项目列表模式，用户看不到刚切到的会话。
            session.setExpanded((e) => ({ ...e, [targetRoot]: true }));
            workspaceRef.current = targetWorkspace;
          }
          const backendData = await window.owncoder.switchChatSession(id, targetRoot);
          if (!isCurrent()) return;
          useSessionStore.setState({ loadingModeSessionId: null });
          const canRestore = canApplySwitchSnapshot();
          const runtime = useChatStore.getState().bySession[id];
          if (canRestore && planPathAtStart === useSessionStore.getState().activePlanPathBySession[id]) {
            session.setActivePlanPath(backendData.state.activePlanPath, id);
          }
          if (canRestore && runtime?.terminal === terminalAtStart && !runtime?.terminal.length) {
            chat.setTerminal(backendData.terminal, id);
          }
          if (canRestore && runtime?.queuedMessages === queueAtStart &&
              !runtime?.queuedMessages.length && !hasLocalQueueChanges(id)) {
            hydrateQueue(id, backendData.state.queuedMessages ?? []);
          }
          const canLoadHistory = watchIdleSession(id, isCurrent);

          // 3b. 刷新变更列表（总是刷新，因为可能在其他会话中修改了文件）
          await refreshChanges(id).catch((err) => {
            console.warn("[onSwitchSession] 刷新变更列表失败:", err);
          });
          if (!isCurrent()) return;

          // 历史只从 SQLite 恢复，旧页与其分页游标必须一起丢弃。
          if (canRestore && canLoadHistory()) {
            const canApplyPage = watchIdleSession(id, isCurrent);
            const page = await window.owncoder.getChatHistoryPage(id, undefined, 10);
            if (!isCurrent()) return;
            if (canApplyPage() && (page.turns.length > 0 || !useChatStore.getState().bySession[id]?.history.length)) {
              applyHistory(page.turns, id);
              chat.setHistoryPageState(
                { historyBeforeSeq: page.beforeSeq, historyHasMore: page.hasMore, historyLoading: false },
                id,
              );
            }
          }
          const latestSelection = useSessionStore.getState().lastModeSelection;
          if (getFocusSessionId() === id &&
              (latestSelection === modeSelectionAtStart || latestSelection?.sessionId !== id)) {
            session.setMode(backendData.state.mode);
          }
          if (useSessionStore.getState().sessionTitle === titleAtStart) {
            session.setSessionTitle(backendData.state.sessionTitle);
          }
          if (useSessionStore.getState().llmConfigured && workspaceRef.current && !isSessionBusy(id)) {
            resumeQueue(id);
          }

          // Bound renderer heap: drop idle session runtimes with no in-flight work.
          const store = useChatStore.getState();
          const keep = Object.keys(store.bySession).filter((sid) => sid === id || isSessionBusy(sid));
          const dropped = store.pruneIdleSessions(keep);
          for (const droppedId of dropped) {
            dropQueue(droppedId);
            session.setChanges(droppedId, []);
            session.setActivePlanMetaBySession(droppedId, null);
            session.setActivePlanPath(null, droppedId);
            session.setPlans([], droppedId);
          }

          // 5. 后台刷新其他数据（不阻塞切换完成）
          // 这些操作失败不影响会话切换的成功
          // 显式传入会话ID，避免竞态条件导致获取到旧的activeSessionId
          if (!isCurrent()) return;
          const canApplyPlan = watchIdleSession(id, isCurrent);
          void Promise.all([
            refreshPlans(id).catch((err) => console.warn("[onSwitchSession] 刷新计划列表失败:", err)),
            refreshSpecs(id).catch((err) => console.warn("[onSwitchSession] 刷新 spec 列表失败:", err)),
            refreshActivePlan(id, canApplyPlan).catch((err) => console.warn("[onSwitchSession] 刷新活动计划失败:", err)),
            refreshSessions().catch((err) => console.warn("[onSwitchSession] 刷新会话列表失败:", err)),
          ]);
        } catch (error) {
          console.error("[onSwitchSession] 会话切换失败:", error);
          // 切换失败时，回滚 UI 状态
          const previousSessionId = previousSessionIdRef.current;
          if (!isNavigationCurrent(navigationVersion) || getFocusSessionId() !== id) {
            throw error;
          }
          if (previousSessionId) {
            syncFocusSession(previousSessionId);
          } else {
            syncFocusSession(null);
          }
          throw error;
        } finally {
          if (useSessionStore.getState().loadingModeSessionId === id) {
            useSessionStore.setState({ loadingModeSessionId: null });
          }
        }
      });
    },
    [applyHistory, isNavigationCurrent, refreshPlans, refreshActivePlan, refreshSessions, refreshChanges],
  ); // eslint-disable-line react-hooks/exhaustive-deps

  const onSwitchSession = useCallback(
    (id: string, projectRoot?: string) =>
      enqueueNavigation((navigationVersion) =>
        switchSessionInternal(id, navigationVersion, getFocusSessionId(), projectRoot),
      ),
    [enqueueNavigation, switchSessionInternal],
  );

  return { switchSessionInternal, onSwitchSession };
}
