import { useMemo, useRef, useEffect, useCallback, useState } from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import { useChatStore } from "../store/chat-store";
import type { ChatSessionRuntime } from "../store/chat-store";
import { useSessionStore } from "../store/session-store";
import { editMessage, removeMessage } from "../hooks/queue-controller";
import type { TabId } from "../SettingsPanel";
import { ChatLog } from "./ChatLog";
import { shouldInitHistoryPage } from "./chat-log-model";
import { isSessionBusy } from "../hooks/session-sync/session-snapshot";
import { ErrorBanner } from "./ErrorBanner";
import { useI18n } from "../i18n";


interface Props {
  sessionId: string;
  isActive: boolean;
  llmConfigured: boolean;
  onRegenerate: () => void;
  onOpenFile: (path: string) => void;
  workspaceRoot?: string;
  onOpenSettings: (tab: TabId) => void;
  onSendQueuedMessage: (index: number) => void;
}

const EMPTY_RUNTIME: ChatSessionRuntime = {
  history: [],
  historyBeforeSeq: null,
  historyHasMore: false,
  historyLoading: false,
  sending: false,
  queuedMessages: [],
  liveEvents: [],
  terminal: [],
  liveStatus: "",
  errorAlert: null,
  taskRun: null,
  dangerousConfirmations: [],
  askRequests: [],
  status: "idle",
  currentStage: null,
  llmRetry: null,
  decomposeFailureNotified: false,
  stopping: false,
  stopFailed: false,
  pendingDelete: false,
  deletedTurnIds: [],
};

function useSessionRuntime(sessionId: string) {
  return useChatStore((s) => s.bySession[sessionId] ?? EMPTY_RUNTIME);
}

export function SessionChatPanel({
  sessionId,
  isActive,
  llmConfigured,
  onRegenerate,
  onOpenFile,
  workspaceRoot,
  onOpenSettings,
  onSendQueuedMessage,
}: Props) {
  const { t } = useI18n();
  const greeting = useMemo(() => {
    const h = new Date().getHours();
    if (h < 6) return t("夜深了");
    if (h < 12) return t("早上好呀");
    if (h < 14) return t("中午好");
    if (h < 18) return t("下午好");
    if (h < 22) return t("晚上好呀，今天辛苦啦");
    return t("夜深了，注意休息");
  }, [t]);

  const rt = useSessionRuntime(sessionId);
  // 本会话活动计划的任务（含执行状态），供任务分解卡片联动执行进度。
  const planTasks = useSessionStore((s) => s.activePlanMetaBySession[sessionId]?.tasks);
  const {
    history,
    historyBeforeSeq,
    historyHasMore,
    historyLoading,
    sending,
    status,
    queuedMessages,
    liveEvents,
    liveStatus,
    llmRetry,
    errorAlert,
    stopping,
  } = rt;


  const virtuosoRef = useRef<VirtuosoHandle | null>(null);
  const pageInitSessionRef = useRef<string | null>(null);

  // 待执行条目的内联编辑态：editingIndex 指向正在编辑的条目下标。
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const editorRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (editingIndex !== null) editorRef.current?.focus();
  }, [editingIndex]);

  const visible = useMemo(
    () =>
      history.filter(
        (t) =>
          (t.role === "user" || t.role === "assistant" || t.role === "tool") &&
          !(t.role === "assistant" && t.content.startsWith("Error:")) &&
          // 中断标记是写给 LLM 的合成用户消息（用户手动中止、任务未完成），
          // 对用户隐藏；助理消息上的 [用户已中止] 后缀已是可见反馈。
          !(t.role === "user" && t.metadata?.source === "interrupt_marker"),
      ),
    [history],
  );

  const isEmpty = visible.length === 0 && liveEvents.length === 0 && !sending;


  const onLoadOlder = useCallback(async () => {
    if (historyLoading || !historyHasMore) return;
    const store = useChatStore.getState();
    store.setHistoryPageState({ historyLoading: true }, sessionId);
    try {
      const page = await window.owncoder.getChatHistoryPage(sessionId, historyBeforeSeq ?? undefined, 10);
      store.prependHistory(page.turns, page.beforeSeq, page.hasMore, sessionId);
    } catch (error) {
      console.warn("加载更早历史失败", error);
      store.setHistoryPageState({ historyLoading: false }, sessionId);
    }
  }, [historyBeforeSeq, historyHasMore, historyLoading, sessionId]);

  // 分页从未初始化时（history 来自 sendChat 结果而非分页接口），拉一次首页
  // 把 history 与游标一起对齐，"加载更早消息"才会出现在正确的位置。
  // 进行中的轮次（乐观用户行 + 流式输出）尚未落盘，SQLite 首页不含它；
  // 此时若用首页覆盖 history，切回会话就会丢失本轮输入，因此等轮次结束再对齐。
  useEffect(() => {
    if (!shouldInitHistoryPage(
      { isActive, historyLength: history.length, historyBeforeSeq, historyHasMore, historyLoading, sending },
      pageInitSessionRef.current,
      sessionId,
    )) return;
    // 运行中（sending / stopping / needs_confirmation / 队列执行中）的会话跳过：
    // 首页只含已落盘的轮，用它覆盖会把进行中的输入与流式输出抹掉。
    // 此处不记录已初始化，轮次状态变化（sending / status）后本 effect 会重新评估。
    if (isSessionBusy(sessionId)) return;
    pageInitSessionRef.current = sessionId;
    let cancelled = false;
    void (async () => {
      try {
        const page = await window.owncoder.getChatHistoryPage(sessionId, undefined, 10);
        if (cancelled) {
          pageInitSessionRef.current = null;
          return;
        }
        const current = useChatStore.getState().bySession[sessionId];
        if (current?.historyBeforeSeq != null || current?.historyHasMore) return;
        // 请求期间轮次又开始/结束变化时，首页可能已落后于本地状态，放弃本次对齐。
        if (current?.sending || isSessionBusy(sessionId, current)) { pageInitSessionRef.current = null; return; }
        if (page.turns.length === 0) return;
        useChatStore.getState().replaceHistoryPage(
          page.turns,
          page.beforeSeq,
          page.hasMore,
          sessionId,
        );
      } catch (error) {
        pageInitSessionRef.current = null;
        console.warn("同步历史分页状态失败", error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isActive, sessionId, history.length, historyBeforeSeq, historyHasMore, historyLoading, sending, status]);

  const historyHeader = useMemo(() => {
    if (!historyHasMore && !historyLoading) return null;
    return (
      <div className="chat-history-load-more">
        <button
          type="button"
          className="chat-history-load-more-btn"
          onClick={() => void onLoadOlder()}
          disabled={historyLoading || !historyHasMore}
        >
          {historyLoading ? t("加载中…") : t("加载更早消息")}
        </button>
      </div>
    );
  }, [historyHasMore, historyLoading, onLoadOlder]);

  const onRemoveQueuedMessage = useCallback((index: number) => {
    removeMessage(sessionId, index);
    setEditingIndex((cur: number | null) =>
      cur === null ? null : cur === index ? null : cur > index ? cur - 1 : cur);
  }, [sessionId]);

  const onStartEditQueuedMessage = useCallback((index: number) => {
    const item = useChatStore.getState().bySession[sessionId]?.queuedMessages?.[index];
    setEditingText(item?.text ?? "");
    setEditingIndex(index);
  }, [sessionId]);

  // 保存编辑：原地保位，附件保持不变；空文本或未修改直接退出编辑态。
  const onSaveEditQueuedMessage = useCallback((index: number) => {
    const trimmed = editingText.trim();
    if (trimmed) editMessage(sessionId, index, trimmed);
    setEditingIndex(null);
  }, [editingText, sessionId]);

  const onDeleteTurn = useCallback((turnId: string) => {
    // 墓碑先行：无论主进程删除何时落盘，之后任何迟到的历史快照都不能把这一轮带回来。
    useChatStore.getState().removeTurnFromHistory(turnId, sessionId);
    void window.owncoder.deleteChatTurn(turnId, sessionId).catch((error) => {
      console.warn("[onDeleteTurn] 删除轮次失败", error);
    });
  }, [sessionId]);

  // 「正在停止…」窗口删除刚发出的消息：乐观行还没有 turnId，先本地丢弃，
  // 落盘轮由 applyChatResult 在 sendChat 返回后补做物理删除。
  const onDiscardInflight = useCallback(() => {
    useChatStore.getState().discardInflightTurn(sessionId);
  }, [sessionId]);

  return (
    <div className="session-chat-panel" style={isActive ? undefined : { display: "none" }}>
      {isEmpty ? (
        <div className="hero-empty">
          <div className="hero-watermark" aria-hidden>A</div>
          <h1>{greeting}</h1>
          <p className="hero-sub">
            {t("向 OwnCoder 描述任务，@ 引用文件，/ 使用命令，切换 Plan / Agent 模式")}
          </p>
          {!llmConfigured ? (
            <ErrorBanner
              error={{ code: "AUTH_MISSING_KEY", message: t("模型 API Key 尚未配置，请先完成设置后再开始对话。") }}
              onDismiss={() => useChatStore.getState().setErrorAlert(null, sessionId)}
              onOpenSettings={() => onOpenSettings("models")}
            />
          ) : !sending && errorAlert ? (
            <ErrorBanner
              error={errorAlert}
              onDismiss={() => useChatStore.getState().setErrorAlert(null, sessionId)}
              onOpenSettings={() => { onOpenSettings("models"); useChatStore.getState().setErrorAlert(null, sessionId); }}
            />
          ) : null}
        </div>
          ) : (
        <>
          {!sending && errorAlert ? (
            <ErrorBanner
              error={errorAlert}
              onDismiss={() => useChatStore.getState().setErrorAlert(null, sessionId)}
              onOpenSettings={() => { onOpenSettings("models"); useChatStore.getState().setErrorAlert(null, sessionId); }}
            />
          ) : null}
          <ChatLog
            sessionId={sessionId}
            turns={visible}
            liveEvents={liveEvents}
            liveStatus={liveStatus}
            sending={sending}
            stopping={stopping}
            virtuosoRef={virtuosoRef}
            onRegenerate={() => void onRegenerate()}
            onDeleteTurn={onDeleteTurn}
            onDiscardInflight={onDiscardInflight}
            onOpenFile={onOpenFile}
            workspaceRoot={workspaceRoot}
            header={historyHeader}
            onStartReached={() => {
              if (historyHasMore && !historyLoading) void onLoadOlder();
            }}
            active={isActive}
            planTasks={planTasks}
            llmRetry={llmRetry}
          />
        </>
      )}


      {queuedMessages.length > 0 ? (
        <div className="queued-messages-bar">
          <span className="queued-messages-icon" aria-hidden>⏳</span>
          <span className="queued-messages-label">
            {t("待执行 {{count}} 条", { count: queuedMessages.length })}
          </span>
          <ol className="queued-messages-list">
            {queuedMessages.map((msg, i) => {
              const label = msg.text.trim()
                || (msg.attachments?.length ? msg.attachments.map((a) => a.name).join(", ") : "");
              const preview = label.length > 80 ? `${label.slice(0, 80)}…` : label;
              const isEditing = editingIndex === i;
              return (
              <li key={`${msg.text}-${i}-${msg.attachments?.map((a) => a.url).join("|") ?? ""}`} className="queued-messages-item">
                {isEditing ? (
                  <>
                    <textarea
                      ref={editorRef}
                      className="queued-messages-editor"
                      value={editingText}
                      onChange={(e) => setEditingText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") { e.preventDefault(); setEditingIndex(null); }
                        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); onSaveEditQueuedMessage(i); }
                      }}
                      rows={2}
                      aria-label={t("编辑待执行消息")}
                    />
                    <button
                      type="button"
                      className="queued-messages-save"
                      onClick={() => onSaveEditQueuedMessage(i)}
                    >
                      {t("保存")}
                    </button>
                    <button
                      type="button"
                      className="queued-messages-remove"
                      onClick={() => setEditingIndex(null)}
                    >
                      {t("取消")}
                    </button>
                  </>
                ) : (
                  <>
                <span className="queued-messages-text">
                  {preview || "（附件）"}
                </span>
                <button
                  type="button"
                  className="queued-messages-send"
                  onClick={() => onSendQueuedMessage(i)}
                  title={sending ? t("中止当前任务并立即发送这条消息") : t("发送")}
                >
                  {sending ? t("立即发送") : t("发送")}
                </button>
                <button
                  type="button"
                  className="queued-messages-edit"
                  onClick={() => onStartEditQueuedMessage(i)}
                  title={t("编辑")}
                >
                  {t("编辑")}
                </button>
                <button
                  type="button"
                  className="queued-messages-remove"
                  onClick={() => onRemoveQueuedMessage(i)}
                  title={t("删除该待执行消息")}
                >
                  {t("删除")}
                </button>
                  </>
                )}
              </li>
              );
            })}
          </ol>
        </div>
      ) : null}
    </div>
  );
}