import { useChatStore, type ChatSessionRuntime } from "../../store/chat-store";
import { getFocusSessionId } from "../../store/focus-session";
import { isQueueRunning } from "../queue-controller";

export function isSessionBusy(sid: string, runtime = useChatStore.getState().bySession[sid]): boolean {
  return isQueueRunning(sid) || !!(
    runtime?.sending || runtime?.stopping || runtime?.pendingDelete ||
    runtime?.status === "running" || runtime?.status === "needs_confirmation"
  );
}

export function watchIdleSession(sid: string, isCurrent: () => boolean): () => boolean {
  const snapshot: ChatSessionRuntime | undefined = useChatStore.getState().bySession[sid];
  const wasBusy = isSessionBusy(sid, snapshot);
  // 历史和轮次字段都参与比较，也能检测到等待期间已经结束的轮次。
  return () => {
    const current = useChatStore.getState().bySession[sid];
    return isCurrent() && getFocusSessionId() === sid && !wasBusy && !isSessionBusy(sid, current) &&
      current?.history === snapshot?.history && current?.liveEvents === snapshot?.liveEvents &&
      current?.historyBeforeSeq === snapshot?.historyBeforeSeq &&
      current?.historyHasMore === snapshot?.historyHasMore && current?.historyLoading === snapshot?.historyLoading &&
      current?.status === snapshot?.status && current?.liveStatus === snapshot?.liveStatus &&
      current?.taskRun === snapshot?.taskRun && current?.errorAlert === snapshot?.errorAlert &&
      current?.llmRetry === snapshot?.llmRetry;
  };
}
