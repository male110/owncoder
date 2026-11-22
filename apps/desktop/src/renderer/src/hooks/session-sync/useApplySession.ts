/**
 * useApplySession
 *
 * Full state sync (called on open/switch/restore):
 *   - applySessionState: pulls the whole backend session state into the stores
 *   - applyHistory: writes a history page into the chat store
 *   - applyOpened: applySessionState + history/terminal/queue restore
 *
 * While suppressReapplyRef is set, applyOpened is a no-op. That guards the
 * pending-new creation flow against the workspace:restored event that fires
 * while createPendingSession is still materialising the new session (it would
 * otherwise revert the UI to the stale backend activeId and flood the backend
 * with refresh IPCs that trip the rate limiter).
 */
import { useCallback } from "react";
import { modelDisplayName } from "@owncoder/settings";
import { useSessionStore } from "../../store/session-store";
import { useChatStore } from "../../store/chat-store";
import { getFocusSessionId, syncFocusSession } from "../../store/focus-session";
import { extractHistoryError } from "../../components/ErrorBanner";
import { hasLocalQueueChanges, hydrateQueue, resumeQueue } from "../queue-controller";
import { isSessionBusy, watchIdleSession } from "./session-snapshot";
import { setLocalePref } from "../../i18n";
import { t, type LocalePref } from "../../../../shared/i18n/core";
import type { ChatTurnDto } from "../../../../preload/index";
import type { SessionSyncContext } from "./types";
import type { SyncRefreshers } from "./useSyncRefreshers";

export function useApplySession(ctx: SessionSyncContext, refreshers: SyncRefreshers) {
  const {
    session,
    workspaceRef,
    pendingNewSessionRef,
    suppressReapplyRef,
    navigationVersionRef,
    isNavigationCurrent,
    enqueueNavigation,
  } = ctx;
  const { refreshChanges, refreshPlans, refreshSpecs, refreshActivePlan, refreshGit, refreshProjects, refreshSessions } = refreshers;

  const applySessionState = useCallback(
    async (
      targetWorkspace?: import("@owncoder/shared").WorkspaceInfo,
      navigationVersion?: number,
      onFocusReady?: (sid: string) => void,
    ): Promise<import("../../../../preload/index").SessionStateDto | null> => {
      const {
        lastModeSelection: modeSelectionAtStart,
        sessionTitle: titleAtStart,
        activePlanPathBySession,
      } = useSessionStore.getState();
      const runtimesAtStart = useChatStore.getState().bySession;
      const state = await window.owncoder.getSessionState();
      if (navigationVersion !== undefined && !isNavigationCurrent(navigationVersion)) return null;
      const ws = targetWorkspace ?? state.workspace;
      workspaceRef.current = ws;
      session.setWorkspace(ws);
      const stateSid = state.activeSessionId;
      const canApplyPlanPath = stateSid && !isSessionBusy(stateSid) &&
        useChatStore.getState().bySession[stateSid] === runtimesAtStart[stateSid] &&
        useSessionStore.getState().activePlanPathBySession[stateSid] === activePlanPathBySession[stateSid];
      // 用户刚切到 B1 时，后端 getSessionState 可能仍报告 A1。
      // renderer 已有明确焦点时，禁止用后端旧 id 把 UI/读写路径拽回去。
      // pending-new / suppressReapply 窗口里同样只对齐 renderer 当前焦点。
      const rendererFocus = getFocusSessionId();
      const targetSid = rendererFocus ?? stateSid;
      const targetUnchanged = targetSid && useChatStore.getState().bySession[targetSid] === runtimesAtStart[targetSid];
      if (pendingNewSessionRef.current || suppressReapplyRef.current) {
        if (rendererFocus) syncFocusSession(rendererFocus);
      } else if (rendererFocus) {
        syncFocusSession(rendererFocus);
      } else {
        syncFocusSession(state.activeSessionId);
      }
      const focusAfterSync = getFocusSessionId();
      if (targetUnchanged && focusAfterSync === targetSid) onFocusReady?.(targetSid);
      const latestSelection = useSessionStore.getState().lastModeSelection;
      if (!pendingNewSessionRef.current && !suppressReapplyRef.current &&
          focusAfterSync === state.activeSessionId &&
          (latestSelection === modeSelectionAtStart || latestSelection?.sessionId !== focusAfterSync)) {
        session.setMode(state.mode);
      }
      // 后端焦点仍停在 A1 时，不要把 A1 的标题/计划写到已经展示 B1 的界面上。
      if ((!focusAfterSync || focusAfterSync === stateSid) &&
          useSessionStore.getState().sessionTitle === titleAtStart) {
        session.setSessionTitle(state.sessionTitle);
      }
      if (canApplyPlanPath && focusAfterSync === stateSid) {
        session.setActivePlanPath(state.activePlanPath, stateSid);
      }

      // 历史重载持久化：后端 getSessionState 返回 lastPlanPath（最近一次保存的计划文件）。
      // 若该计划尚未在前端 plansBySession 缓存中（injectPlanNotification 注入的是临时消息，
      // 重载后丢失），则用 lastPlanPath 补登记一条最小 PlanInfoDto，
      // 使所属助手轮次的 PlanCard 重新匹配到计划元数据并恢复批准按钮。
      const persistedPlanPath = state.lastPlanPath;
      const persistedSid = state.activeSessionId;
      if (persistedPlanPath && persistedSid) {
        const existing = session.getPlansForSession(persistedSid);
        if (!existing.some((p) => p.path === persistedPlanPath)) {
          const fileName = persistedPlanPath.split("/").pop() ?? persistedPlanPath;
          session.setPlans(
            [...existing, { path: persistedPlanPath, title: fileName, kind: "plan", sessionId: persistedSid, mtimeMs: 0, size: 0 }],
            persistedSid,
          );
        }
      }

      const snap = await window.owncoder.getSettings();
      if (navigationVersion !== undefined && !isNavigationCurrent(navigationVersion)) return null;
      setLocalePref((snap.effective.harness.locale ?? "system") as LocalePref);
      const sel = snap.effective.selectedModels ?? [];
      session.setAvailableModels(sel);
      session.setProviders(snap.effective.providers ?? []);
      session.setModelLabel(sel.length > 0 ? modelDisplayName(sel[0]) : t("未配置"));
      session.setThinkingEffort(snap.effective.thinking?.defaultEffort ?? "high");

      // 同步执行阶段单独配置（向后兼容旧配置）
      const separateEnabled = snap.effective.harness?.separateStageModels ?? false;
      session.setSeparateStageModels(separateEnabled);

      // 向后兼容：如果启用执行阶段单独配置但模型字段为空，从统一配置回退
      const unifiedModelName = sel.length > 0 ? sel[0]!.name : null;

      const reactModel = snap.effective.harness?.reactModel ?? (separateEnabled ? unifiedModelName : null);
      const reactProviderId =
        snap.effective.harness?.reactProviderId ??
        sel.find((model) => model.name === reactModel || model.id === reactModel)?.providerId ??
        null;
      // 执行阶段思考等级默认“中强度”：未单独配置时固定回退到 medium，
      // 不再跟随任务分解的 defaultEffort（high）。
      const reactEffort = snap.effective.harness?.reactThinkingEffort ?? "medium";

      session.setReactModelId(reactModel);
      session.setReactProviderId(reactProviderId);
      session.setReactThinkingEffort(reactEffort);

      const auth = await window.owncoder.getLlmAuthStatus();
      if (navigationVersion !== undefined && !isNavigationCurrent(navigationVersion)) return null;
      session.setLlmConfigured(auth.configured);

      // 用 renderer 当前焦点，而不是后端可能过期的 activeSessionId。
      const sid = getFocusSessionId();
      const isCurrent = () => getFocusSessionId() === sid &&
        (navigationVersion === undefined || isNavigationCurrent(navigationVersion));
      const canClearPlan = !ws && (sid ? watchIdleSession(sid, isCurrent) : isCurrent);
      await refreshChanges(sid ?? undefined);
      if (navigationVersion !== undefined && !isNavigationCurrent(navigationVersion)) return null;
      if (ws) {
        // 显式传入 sessionId 避免竞态条件
        const canApplyPlan = sid ? watchIdleSession(sid, isCurrent) : isCurrent;
        await Promise.all([
          refreshPlans(sid ?? undefined),
          refreshSpecs(sid ?? undefined),
          refreshActivePlan(sid ?? undefined, canApplyPlan),
          refreshGit(ws.root),
        ]);
      } else {
        if (canClearPlan && canClearPlan()) {
          session.setPlans([]);
          session.setActivePlanMeta(null);
        }
        session.setGitStatus(null);
      }
      await refreshProjects();
      if (navigationVersion !== undefined && !isNavigationCurrent(navigationVersion)) return null;
      if (ws) await refreshSessions();
      else session.setSessions([]);
      return state;
    },
    [refreshChanges, refreshPlans, refreshSpecs, refreshActivePlan, refreshGit, refreshProjects, refreshSessions],
  ); // eslint-disable-line react-hooks/exhaustive-deps

  const applyHistory = useCallback((turns: ChatTurnDto[], sid?: string) => {
    ctx.chat.setHistory(turns, sid);
    const histErr = extractHistoryError(turns);
    if (histErr) ctx.chat.setErrorAlert(histErr, sid);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const applyOpenedInternal = useCallback(
    async (
      targetWorkspace?: import("@owncoder/shared").WorkspaceInfo,
      opts?: { sanitize?: boolean; navigationVersion?: number },
    ) => {
      const navigationVersion = opts?.navigationVersion ?? ++navigationVersionRef.current;
      // 新建草稿期间只选择项目，不恢复后端已有会话的焦点和历史。
      if (suppressReapplyRef.current || pendingNewSessionRef.current) return;

      try {
        // 启动清理必须在异步恢复前完成，不能清掉等待 IPC 时新启动的轮次。
        if (opts?.sanitize) ctx.chat.sanitizeAllSessionStatuses();
        const focusAtStart = getFocusSessionId();
        const navigationIsCurrent = () => isNavigationCurrent(navigationVersion);
        const restoreGuard: { canApply?: () => boolean } = {};
        const state = await applySessionState(targetWorkspace, navigationVersion, (sid) => {
          if (!focusAtStart || focusAtStart === sid) {
            restoreGuard.canApply = watchIdleSession(sid, navigationIsCurrent);
          }
        });
        const sid = getFocusSessionId();
        if (!state || !sid || !restoreGuard.canApply?.()) return;

        const isCurrent = () => navigationIsCurrent() && getFocusSessionId() === sid;
        const canApplyPage = watchIdleSession(sid, isCurrent);
        if (!canApplyPage()) return;
        const page = await window.owncoder.getChatHistoryPage(sid, undefined, 10);
        if (!canApplyPage()) return;
        const runtime = useChatStore.getState().bySession[sid];
        if (page.turns.length || !runtime?.history.length) {
          applyHistory(page.turns, sid);
          ctx.chat.setHistoryPageState(
            { historyBeforeSeq: page.beforeSeq, historyHasMore: page.hasMore, historyLoading: false },
            sid,
          );
        }

        const canApplyTerminal = watchIdleSession(sid, isCurrent);
        const terminalAtStart = useChatStore.getState().bySession[sid]?.terminal;
        const terminal = await window.owncoder.getTerminalLog(sid);
        if (!canApplyTerminal()) return;
        if (useChatStore.getState().bySession[sid]?.terminal === terminalAtStart) {
          ctx.chat.setTerminal(terminal, sid);
        }

        // 后端焦点可能尚未切换；已在本地消费完的队列也不能用旧快照回填。
        if (state.activeSessionId === sid && !hasLocalQueueChanges(sid)) {
          hydrateQueue(sid, state.queuedMessages ?? []);
        }
        if (useSessionStore.getState().llmConfigured && workspaceRef.current && !isSessionBusy(sid)) {
          resumeQueue(sid);
        }

        const canApplyPlan = watchIdleSession(sid, isCurrent);
        const planState = useSessionStore.getState();
        const previousPlan = planState.activePlanMetaBySession[sid];
        const previousPath = planState.activePlanPathBySession[sid];
        const meta = await window.owncoder.getActivePlan(sid);
        const latestPlanState = useSessionStore.getState();
        if (!canApplyPlan() || latestPlanState.activePlanMetaBySession[sid] !== previousPlan ||
            latestPlanState.activePlanPathBySession[sid] !== previousPath) return;
        if (meta && meta.tasks.length > 0) {
          const done = meta.tasks.filter(
            (t) => t.status === "completed" || t.status === "skipped",
          ).length;
          ctx.chat.setLiveStatus(
            done === 0
              ? t("计划已批准，共 {{count}} 个任务。在下方输入框发送消息即可开始执行。", { count: meta.tasks.length })
              : t("任务执行中：{{done}}/{{total}} 已完成", { done, total: meta.tasks.length }),
            sid,
          );
        } else {
          ctx.chat.setLiveStatus("", sid);
        }
      } catch (error) {
        console.error("[applyOpened] 执行失败:", error);
      }
    },
    [applySessionState, applyHistory, isNavigationCurrent],
  ); // eslint-disable-line react-hooks/exhaustive-deps

  const applyOpened = useCallback(
    (
      targetWorkspace?: import("@owncoder/shared").WorkspaceInfo,
      opts?: { sanitize?: boolean; navigationVersion?: number },
    ) => {
      if (opts?.navigationVersion !== undefined) {
        return applyOpenedInternal(targetWorkspace, opts);
      }
      return enqueueNavigation((navigationVersion) =>
        applyOpenedInternal(targetWorkspace, { ...opts, navigationVersion }),
      );
    },
    [applyOpenedInternal, enqueueNavigation],
  );

  return { applySessionState, applyHistory, applyOpened, applyOpenedInternal };
}
