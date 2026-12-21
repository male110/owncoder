/**
 * useChatActions
 *
 * Owns the send / regenerate / slash-command / spec-task / changes /
 * rollback logic that previously lived inline in App.tsx.
 * Reads from stores; dispatches IPC calls; writes back to stores.
 */
import { useCallback, useEffect, useRef } from "react";
import { modelDisplayName } from "@owncoder/settings";
import { customConfirm } from "../utils/customConfirm";
import { useChatStore } from "../store/chat-store";
import { useSessionStore } from "../store/session-store";
import { getFocusSessionId } from "../store/focus-session";
import { resolveComposerDraftText, useUiStore } from "../store/ui-store";
import { isVerificationGateError, toAppError } from "../components/ErrorBanner";
import { isDefaultSessionTitle } from "../utils/sessionTitle";
import { retainCompletionEvents } from "./apply-chat-event";
import { dropDeletedTurns } from "../store/chat-store";
import {
  dequeueMessage,
  enqueueMessage,
  enqueueMessageFront,
  hasQueuedMessages,
  isQueueRunning,
  markQueueRunning,
  setQueueRunner,
  clearQueueRunner,
  isStopRequested,
  requestStop,
  clearStopRequest,
  sendQueuedMessage,
  type QueuedMessage,
} from "./queue-controller";
import type { ChatTurnDto, SpecTaskDocumentDto, SpecTaskRefDto, TaskStatusDto } from "../../../preload/index";
import { t } from "../../../shared/i18n/core";

// ── helpers ───────────────────────────────────────────────────────────────────

function chatTurnKey(turn: ChatTurnDto): string {
  return `${turn.role}:${turn.id ?? ""}:${turn.content}`;
}

function hasDurableId(turn: ChatTurnDto): boolean {
  return Boolean(turn.turnId || turn.id);
}

function identityMatch(a: ChatTurnDto, b: ChatTurnDto): boolean {
  if (a.role !== b.role) return false;
  if (a.turnId && b.turnId) return a.turnId === b.turnId;
  if (a.id && b.id) return a.id === b.id;
  return false;
}

function sameChatTurn(a: ChatTurnDto, b: ChatTurnDto): boolean {
  if (identityMatch(a, b)) return true;
  if (a.role !== b.role) return false;
  // Optimistic rows have no durable identity. Match them by content so the
  // persisted copy replaces the local placeholder — but never treat a
  // previous persisted turn as the in-flight one (repeated prompts / Stop).
  if (hasDurableId(a)) return false;
  return (a.role === "user" || a.role === "assistant") && a.content === b.content;
}

function finishHistoryMerge(
  current: ChatTurnDto[],
  incoming: ChatTurnDto[],
  found: number,
  incomingIndex: number,
): ChatTurnDto[] {
  const incomingTail = incoming.slice(incomingIndex);
  const merged = [...current.slice(0, found), ...incomingTail];
  // Stop / abort may return only the already-persisted prefix. Keep the local
  // tail (optimistic user, partial assistant, abort placeholder) so the
  // in-flight round does not evaporate.
  if (merged.length >= current.length) return merged;
  const extra = current.slice(found + incomingTail.length);
  return extra.length > 0 ? [...merged, ...extra] : merged;
}

/** Keep prepended older turns and apply the backend tail (including the new reply). */
export function mergeIncomingHistory(current: ChatTurnDto[], incoming: ChatTurnDto[]): ChatTurnDto[] {
  if (current.length === 0) return incoming;
  if (incoming.length === 0) return current;

  for (let i = 0; i < incoming.length; i++) {
    const incomingTurn = incoming[i]!;
    const identity = current.findIndex((turn) => identityMatch(turn, incomingTurn));
    if (identity >= 0) return finishHistoryMerge(current, incoming, identity, i);
    // 只把尚未落盘的乐观行按正文对齐。已落盘的上一轮即使文案相同
    // 也不能当成当前轮的起点，否则 Stop 会把上一轮和当前轮一起切掉。
    let found = -1;
    for (let j = 0; j < current.length; j++) {
      if (!hasDurableId(current[j]!) && sameChatTurn(current[j]!, incomingTurn)) found = j;
    }
    if (found >= 0) return finishHistoryMerge(current, incoming, found, i);
  }

  const existing = new Set(current.map(chatTurnKey));
  const extra = incoming.filter(
    (turn) => !existing.has(chatTurnKey(turn)) && !current.some((item) => sameChatTurn(item, turn)),
  );
  return extra.length > 0 ? [...current, ...extra] : current;
}

type SendResult = Awaited<ReturnType<Window["owncoder"]["sendChat"]>>;

function replyText(parts?: readonly { type: string; text?: string }[]): string {
  const content = parts?.filter((part) => part.type === "text").map((part) => part.text).join("");
  return content?.trim() ? content : "";
}

const specActionsRunning = new Set<string>();

// 键是会话 ID，值标识该会话当前的发送、重生成或 Spec 批次。
const activeChatRuns = new Map<string, { stopping: boolean; kind: "send" | "regenerate" | "spec" }>();

function lastUserTurn(history: ChatTurnDto[]): ChatTurnDto | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i]!;
    if (turn.role === "user" && turn.metadata?.source !== "interrupt_marker") return turn;
  }
}

function specTaskRef(document: SpecTaskDocumentDto, taskId: string): SpecTaskRefDto | undefined {
  const { path, version, approvedAt } = document;
  return approvedAt ? { path, version, approvedAt, taskId } : undefined;
}

function tryStartSpecAction(sid: string, execute = false): boolean {
  if (specActionsRunning.has(sid) || isQueueRunning(sid) || useChatStore.getState().isSessionSending(sid)) return false;
  if (execute) clearStopRequest(sid);
  specActionsRunning.add(sid);
  markQueueRunning(sid, true);
  return true;
}

function selectSpecTask(document: SpecTaskDocumentDto, retryable: Set<string>, attempted: Set<string>, taskId?: string) {
  if (document.tasks.some((task) => task.status === "in_progress")) return;
  const statuses = new Map(document.tasks.map((task) => [task.id, task.status]));
  return document.tasks.find((task) =>
    (taskId === undefined || task.id === taskId) && !attempted.has(task.id) &&
    (task.status === "pending" || ((task.status === "failed" || task.status === "partial") && retryable.has(task.id))) &&
    task.dependsOn.every((id) => statuses.get(id) === "completed" || statuses.get(id) === "skipped"),
  );
}

// 保留首条消息的完整标题，显示省略号由侧栏的可用宽度决定。
function provisionalTitle(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// 仅当会话仍持有默认标题（"新会话"或空）时，立即用首条用户消息更新侧栏标题，
// 让"新建会话"在发送瞬间即反映主题，无需等待后端回合结束返回标题。
// 标题一旦被设置为非"新会话"后，不再自动更新，保持稳定以便用户查找历史会话。
function applyProvisionalTitleIfNeeded(sid: string, text: string) {
  const cur = useSessionStore.getState();
  const curSessions = useSessionStore.getState().sessions;
  const currentItem = curSessions.find((s) => s.id === sid);
  
  // 只在标题仍为默认占位（空 / "新会话" / "新建会话"）时更新，已设置的标题不再修改
  if (!isDefaultSessionTitle(currentItem?.title)) return;

  const title = provisionalTitle(text);
  if (cur.activeSessionId === sid) cur.setSessionTitle(title);

  // `sessions` mirrors the CURRENT project only. Never insert a foreign
  // session here — a background turn from project A must not appear under
  // project B while the user has already switched. If the session belongs
  // to the current project it is already in the list (createPendingSession /
  // refreshSessions); update in place. Otherwise leave `sessions` alone.
  if (currentItem) {
    cur.setSessions(curSessions.map((it) => (it.id === sid ? { ...it, title } : it)));
  }

  // Update the session title in ALL projects that already contain this session.
  // Do NOT add the session to a project list if it doesn't already belong
  // there — that would cause a session from project A to appear in project
  // B's sidebar after the user switches projects during a running turn.
  cur.setSessionsByProject((projects) => {
    let changed = false;
    const next = { ...projects };
    for (const [r, list] of Object.entries(projects)) {
      const listItem = list.find((s) => s.id === sid);
      if (listItem && isDefaultSessionTitle(listItem.title)) {
        next[r] = list.map((it) => (it.id === sid ? { ...it, title } : it));
        changed = true;
      }
    }
    return changed ? next : projects;
  });
}

export function useChatActions(deps: {
  applySessionState: () => Promise<import("../../../preload/index").SessionStateDto | null>;
  refreshChanges: (sessionId?: string) => Promise<void>;
  refreshGit: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  refreshSpecs: (sessionId?: string) => Promise<void>;
  refreshActivePlan: (sessionId?: string) => Promise<import("../../../preload/index").ActivePlanMetaDto | null>;
  // 方案B: deferred session creation
  pendingNewSessionRef: React.MutableRefObject<boolean>;
  createPendingSession: () => Promise<string | null>;
  // Used by onSend when the active session was just removed — Enter on a non-empty
  // composer should materialise a new session on first send rather than
  // silently no-op (the composer would otherwise appear stuck on top).
  onNewSession: () => Promise<void>;
}) {
  // Subscribe only to actions. Zustand actions are stable; all mutable values
  // are read with getState at call time so background updates do not rebuild
  // this hook or its queue runner.
  const chat = useChatStore.getState();
  const session = useSessionStore.getState();
  const ui = useUiStore.getState();
  const depsRef = useRef(deps);
  depsRef.current = deps;


  // ── Error helper ─────────────────────────────────────────────────────────

  const showError = useCallback((raw: unknown, sid?: string) => {
    // 验证门禁失败只在 LLM 正文区提示，不弹顶部「出错了」条。
    if (isVerificationGateError(raw)) return;
    chat.setErrorAlert(toAppError(raw), sid);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onCancel = useCallback(async (sid: string) => {
    const run = activeChatRuns.get(sid);
    if (!run || run.stopping || !chat.isSessionSending(sid)) return;
    run.stopping = true;
    requestStop(sid);
    chat.sealAllStreaming(sid);
    chat.setStopFailed(false, sid);
    chat.setStopping(true, sid);
    try {
      // 返回值只表示主进程是否命中轮次；例如 Spec 批次仍可能在两轮之间。
      await window.owncoder.cancelChat(sid);
    } catch (error) {
      console.warn("[onCancel] 停止请求失败", error);
      if (activeChatRuns.get(sid) !== run) return;
      run.stopping = false;
      chat.setStopping(false, sid);
      chat.setStopFailed(true, sid);
    }
  }, [chat]);

  const startChatRun = useCallback((sid: string, kind: "send" | "regenerate" | "spec") => {
    activeChatRuns.set(sid, { kind, stopping: false });
    chat.setSending(true, sid);
  }, [chat]);

  const finishChatRun = useCallback((sid: string) => {
    activeChatRuns.delete(sid);
    chat.sealAllStreaming(sid);
    chat.clearPendingDelete(sid);
    chat.setSending(false, sid);
  }, [chat]);

  // ── Post-send ─────────────────────────────────────────────────────────────

  // 分解卡片在轮次结束后仍需常驻，但同一轮的分解快照已由 sendChat 返回的
  // 持久化 history 挂在本轮 assistant 行上（buildLogBlocks 出 decompose 块）；
  // 再保留实时卡会与历史区的卡片重复。
  const applyChatResult = useCallback(async (
    res: SendResult,
    sid: string,
    previousUser?: ChatTurnDto,
    optimisticUser?: ChatTurnDto,
  ) => {
    console.log(`[applyChatResult] sid=${sid} ok=${res.ok} incoming.length=${res.history.length}`);
    
    // 返回值可能只包含上一轮，不能据此清除本轮的实时回复。
    // 保留 decompose 事件：任务分解折叠条在回合结束、最终报告之后仍常驻
    // （与 apply-chat-event 的 turn_complete 分支保持一致），下一次分解会经
    // pushDecompose 替换旧卡片。
    // 工具 / subagent 过程由已提交 history 出块，不留在 liveEvents，否则会在
    // 最终报告下方重复渲染。本轮分解快照同样已挂在返回 history 的 assistant 行上
    // （buildLogBlocks 出 decompose 块），历史区没有时才保留实时卡，避免重复。
    const incoming = dropDeletedTurns(
      res.history.filter((t) => !(t.role === "assistant" && t.content.startsWith("Error:"))),
      useChatStore.getState().bySession[sid]?.deletedTurnIds ?? [],
    );
    const returnedUser = lastUserTurn(incoming);
    const incomingHasNewUser = returnedUser !== undefined &&
      (previousUser === undefined || (returnedUser.turnId && previousUser.turnId
        ? returnedUser.turnId !== previousUser.turnId
        : !sameChatTurn(returnedUser, previousUser)));


    const currentHistory = useChatStore.getState().bySession[sid]?.history ?? [];
    // 在合并前读取删除意图：用户在「正在停止…」窗口已删除本轮，乐观行已被
    // 本地移除，待这次返回的持久化 history 把 cancelled 轮带回来后补做物理删除。
    const wasPendingDelete = useChatStore.getState().bySession[sid]?.pendingDelete === true;
    let merged = mergeIncomingHistory(currentHistory, incoming);

    const tailTurnId = returnedUser?.turnId;
    // 用返回 history 的最新轮 turnId 回填尾部无 turnId 的乐观 user 行，缩小
    // 「乐观行无 turnId」窗口：后续首页合并不会再把它当作旧轮丢弃或盖错轮。
    // 仅当返回 history 确实带回了本轮（incomingHasNewUser）时才回填；Stop /
    // 中止可能只返回已落盘的上一轮前缀，此时 lastUserTurn 是上一轮，若照样
    // 回填会把本轮乐观行盖上上一轮的 turnId（后续首页合并会丢弃它，整轮删除
    // 还会删错轮）。
    if (tailTurnId && incomingHasNewUser && optimisticUser && !optimisticUser.turnId &&
      returnedUser?.content === optimisticUser.content) {
      const tailUser = lastUserTurn(merged);
      const at = tailUser && !tailUser.turnId && tailUser.content === optimisticUser.content
        ? merged.lastIndexOf(tailUser) : -1;
      if (at >= 0) merged = merged.map((turn, i) => (i === at ? { ...turn, turnId: tailTurnId } : turn));
    }
    // pendingDelete 为真时无论乐观行是否存在（regenerate 不传 optimisticUser），
    // 都裁掉返回历史里的当前轮并补做物理删除；否则被中止轮会原样留在历史里。
    if (wasPendingDelete && incomingHasNewUser && tailTurnId) {
      // 只删除已落盘的当前轮。若取消发生在落盘前，返回历史的最后一轮是上一轮。
      const start = merged.findIndex((turn) => turn.role === "user" && turn.turnId === tailTurnId);
      if (start >= 0) merged = merged.slice(0, start);
      // 墓碑先行：即使下面的分页刷新先于删除落盘返回，也不会把这一轮带回来。
      chat.markTurnDeleted(tailTurnId, sid);
      try {
        await window.owncoder.deleteChatTurn(tailTurnId, sid);
      } catch (error) {
        console.warn("[applyChatResult] 补删被中止轮失败", error);
      }
    } else if (wasPendingDelete && !incomingHasNewUser) {
      // 停止窗口里已丢弃本轮、且返回历史并未带回本轮（尚未落盘即被取消）：
      // 此时没有可补删的 turnId，但乐观行可能已被历史合并换成带 turnId 的落盘行。
      // 以乐观行内容为线索定位该轮，登记墓碑并补做物理删除。
      const discarded = lastUserTurn(merged);
      if (discarded?.turnId && previousUser && discarded.turnId !== previousUser.turnId) {
        const start = merged.findIndex((turn) => turn.role === "user" && turn.turnId === discarded.turnId);
        if (start >= 0) merged = merged.slice(0, start);
        chat.markTurnDeleted(discarded.turnId, sid);
        try {
          await window.owncoder.deleteChatTurn(discarded.turnId, sid);
        } catch (error) {
          console.warn("[applyChatResult] 补删被中止轮失败", error);
        }
      }
    }

    console.log(`[applyChatResult] current.length=${currentHistory.length} incoming.length=${incoming.length} merged.length=${merged.length}`);
    const latestRuntime = useChatStore.getState().bySession[sid];
    merged = dropDeletedTurns(merged, latestRuntime?.deletedTurnIds ?? []);
    // 后续轮次可能再次返回只有结构、没有正文的历史快照。
    const repliesById = new Map(currentHistory.flatMap((turn) =>
      turn.role === "assistant" && turn.id && turn.content.trim() ? [[turn.id, turn.content] as const] : []));
    merged = merged.map((turn) => {
      if (turn.role !== "assistant" || turn.content.trim()) return turn;
      const content = replyText(turn.parts) || (turn.id && repliesById.get(turn.id));
      return content ? { ...turn, content } : turn;
    });
    const user = lastUserTurn(merged);
    const round = user ? merged.slice(merged.lastIndexOf(user) + 1) : [];
    const assistant = round.filter((turn) => turn.role === "assistant").at(-1);
    let hasReply = !!assistant?.content.trim() && !assistant.content.startsWith("Error:");
    if (!hasReply && res.ok && !wasPendingDelete && optimisticUser && user &&
      user.content === optimisticUser.content && user !== previousUser) {
      const events = latestRuntime?.liveEvents ?? [];
      const final = events.filter((event) => event.kind === "structured").at(-1);
      const text = events.filter((event) => event.kind === "text").at(-1);
      const content = [res.assistantText, replyText(final?.parts), text?.text]
        .find((value) => value?.trim() && !value.startsWith("Error:"));
      if (content) {
        if (assistant && !assistant.content.trim()) {
          merged[merged.lastIndexOf(assistant)] = { ...assistant, content };
        } else {
          merged.push({
            role: "assistant", turnId: user.turnId, content,
            ...(final ? { parts: final.parts, metadata: final.metadata } : {}),
          });
        }
        hasReply = true;
      }
    }
    chat.setHistory(merged, sid);
    if (hasReply) chat.setLiveEvents([], sid);
    else if (round.some((turn) => turn.taskDecomposition)) chat.setLiveEvents(retainCompletionEvents, sid);

    // Refresh pagination metadata from the durable conversation store. Live
    // turns append to runtime history without updating historyHasMore; without
    // this, the "加载更早消息" control stays hidden after the conversation grows
    // past the first page (or after a truncated first-page seed).
    const requestedHistory = useChatStore.getState().bySession[sid]?.history;
    void window.owncoder.getChatHistoryPage(sid, undefined, 10).then((page) => {
      const rt = useChatStore.getState().bySession[sid];
      if (!rt || rt.history !== requestedHistory) return;
      // 请求期间该会话又开始了新一轮（队列连发 / 立即发送）：进行中的乐观行和
      // 流式输出只在 runtime，SQLite 首页不含它，此时替换会丢掉本轮输入。
      if (rt?.sending) return;
      // User may have already scrolled up and loaded older pages; never move
      // the cursor forward or clear hasMore in that case.
      if (rt?.historyBeforeSeq != null && page.beforeSeq != null && rt.historyBeforeSeq < page.beforeSeq) {
        if (!rt.historyHasMore && page.hasMore) {
          useChatStore.getState().setHistoryPageState({ historyHasMore: true }, sid);
        }
        return;
      }
      // 首页与界面历史同源：用页面替换尾部 runtime 历史，游标随之对齐，
      // 不再出现「history 是 runtime 尾部、游标却是另一页边界」的错配。
      useChatStore.getState().replaceHistoryPage(page.turns, page.beforeSeq, page.hasMore, sid);
    }).catch((error) => {
      console.warn("[applyChatResult] 刷新历史分页状态失败", error);
    });
    if (!res.ok) {
      if (res.aborted) {
        // 用户主动停止：不是故障，仅清空状态文案，不弹顶部错误条。
        chat.setLiveStatus("", sid);
      } else if (isVerificationGateError(res.error)) {
        chat.setLiveStatus("", sid);
      } else {
        showError(res.error, sid);
      }
    } else {
      chat.setLiveStatus("", sid);
    }
    // The main process persists the title before returning. Apply that exact
    // session result immediately instead of waiting for slower list/project
    // refreshes, which may still contain the temporary "新会话" title.
    // 标题固定策略：只在当前标题为"新会话"时才接受后端的标题更新
    if (res.sessionId && res.sessionTitle) {
      const current = useSessionStore.getState();
      const curSessions = useSessionStore.getState().sessions;
      const currentItem = curSessions.find((item) => item.id === res.sessionId);
      
      // 检查是否应该更新标题：仅当标题仍为默认占位时
      const shouldUpdateTitle = isDefaultSessionTitle(currentItem?.title);

      if (shouldUpdateTitle) {
        if (current.activeSessionId === res.sessionId) {
          current.setSessionTitle(res.sessionTitle);
        }
        // Only rewrite the current-project mirror when this session already
        // belongs there. Never insert a foreign session into `sessions`.
        if (curSessions.some((item) => item.id === res.sessionId)) {
          current.setSessions(
            curSessions.map((item) =>
              item.id === res.sessionId ? { ...item, title: res.sessionTitle! } : item,
            ),
          );
        }
        // Update every project cache that already owns this session. Using the
        // current workspace root alone would miss the owning project after the
        // user switches mid-turn, and could no-op the final title sync.
        current.setSessionsByProject((projects) => {
          let changed = false;
          const next = { ...projects };
          for (const [r, list] of Object.entries(projects)) {
            const listItem = list.find((item) => item.id === res.sessionId);
            if (listItem && isDefaultSessionTitle(listItem.title)) {
              next[r] = list.map((item) =>
                item.id === res.sessionId ? { ...item, title: res.sessionTitle! } : item,
              );
              changed = true;
            }
          }
          return changed ? next : projects;
        });
      }
    }

    // Fire-and-forget: refreshSessions runs in the background so it doesn't
    // delay setSending(false) or the immediately-following refreshChanges.
    void depsRef.current.refreshSessions().catch(() => {});
    // **REMOVED**: No longer call applySessionState() after applyChatResult.
    // The backend has already returned the authoritative history in res.history,
    // which we applied above with history-protection. Calling applySessionState
    // immediately after creates a race: if the backend's persist queue hasn't
    // flushed yet, getChatHistory() reads stale (empty) data and overwrites the
    // just-applied history. Leave session-state reconciliation to user-driven
    // events (session switch, app restore) where staleness is acceptable; here
    // we already have the fresh result in hand.
    //
    // if (useSessionStore.getState().activeSessionId === sid) {
    //   await deps.applySessionState();
    // }
  }, [showError]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Slash commands ────────────────────────────────────────────────────────

  const runSlash = useCallback(async (text: string, sid: string): Promise<boolean> => {
    const cmd = text.trim().toLowerCase();
    if (cmd === "/compact") {
      chat.setHistory(await window.owncoder.compactHistory(sid), sid);
      chat.setLiveStatus(t("已保留原始历史；下次请求将由模型生成任务摘要"), sid);
      ui.clearSentDrafts(sid);
      return true;
    }
    if (cmd === "/clear") {
      await window.owncoder.clearChat(sid);
      chat.setHistory([], sid);
      chat.resetTurnState(sid);
      chat.setErrorAlert(null, sid);
      chat.setLiveStatus("", sid);
      ui.clearSentDrafts(sid);
      return true;
    }
    if (cmd === "/spec" || cmd === "/plan") {
      session.setMode(await window.owncoder.setMode("spec", sid));
      ui.clearSentDrafts(sid);
      chat.setLiveStatus(t("已切换到 Spec 模式"), sid);
      return true;
    }
    if (cmd === "/agent") {
      session.setMode(await window.owncoder.setMode("agent", sid));
      ui.clearSentDrafts(sid);
      chat.setLiveStatus(t("已切换到 Agent 模式"), sid);
      return true;
    }
    if (cmd === "/undo") {
      await onRollback(sid);
      ui.clearSentDrafts(sid);
      return true;
    }
    if (cmd === "/help") {
      chat.setHistory((h) => [
        ...h,
        {
          role: "assistant",
          content:
            t("可用命令：\n/compact — 压缩历史\n/clear — 清空对话\n/plan — Plan 模式\n/agent — Agent 模式\n/undo — 撤销上次改动\n/help — 显示帮助"),
        },
      ], sid);
      ui.clearSentDrafts(sid);
      return true;
    }
    return false;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Chat turn and queue runner ──────────────────────────────────────────────

  const sendTurn = useCallback(async (sid: string, next: QueuedMessage, taskRef?: SpecTaskRefDto) => {
    const previousUser = lastUserTurn(useChatStore.getState().bySession[sid]?.history ?? []);
    const optimisticUser: ChatTurnDto = {
      role: "user",
      content: next.text,
      ...(next.attachments?.length ? { attachments: next.attachments } : {}),
    };
    try {
      chat.resetTurnState(sid);
      chat.setHistory((h) => [...h, optimisticUser], sid);
      if (!taskRef) startChatRun(sid, "send");
      else chat.setSending(true, sid);
      // 真实阶段由 stage_start 事件覆盖。
      chat.setLiveStatus(t("正在思考…"), sid);
      applyProvisionalTitleIfNeeded(sid, next.text);
      const res = taskRef
        ? await window.owncoder.sendChat(next.text, sid, next.attachments, taskRef)
        : await window.owncoder.sendChat(next.text, sid, next.attachments);
      if (getFocusSessionId() === sid) {
        void depsRef.current.refreshChanges(sid).catch(() => {});
      }
      await applyChatResult(res, sid, previousUser, optimisticUser);
      if (getFocusSessionId() === sid) {
        void depsRef.current.refreshGit().catch(() => {});
      }
      return res;
    } catch (e) {
      if (!taskRef || !isStopRequested(sid)) showError(e, sid);
      else chat.setLiveStatus("", sid);
      return null;
    } finally {
      if (!taskRef) finishChatRun(sid);
    }
  }, [applyChatResult, finishChatRun, showError, startChatRun]); // eslint-disable-line react-hooks/exhaustive-deps

  const runQueue = useCallback(async (sid: string) => {
    if (isQueueRunning(sid) || isStopRequested(sid)) return;
    markQueueRunning(sid, true);
    try {
      if (isStopRequested(sid)) return;
      const next = dequeueMessage(sid);
      if (next) await sendTurn(sid, next);
    } finally {
      markQueueRunning(sid, false);
      if (
        hasQueuedMessages(sid)
        && !isStopRequested(sid)
        && !specActionsRunning.has(sid)
        && !activeChatRuns.has(sid)
        && !chat.isSessionSending(sid)
      ) {
        void runQueue(sid);
      }
    }
  }, [sendTurn, chat]);

  const startQueue = useCallback((sid: string) => {
    if (specActionsRunning.has(sid) || activeChatRuns.has(sid)) return;
    clearStopRequest(sid);
    void runQueue(sid);
  }, [runQueue]);

  const finishSpecAction = useCallback((sid: string) => {
    specActionsRunning.delete(sid);
    markQueueRunning(sid, false);
  }, []);

  const sendQueued = useCallback((sid: string, index: number) => {
    sendQueuedMessage(sid, index);
  }, []);

  useEffect(() => {
    const owner = setQueueRunner(runQueue);
    return () => clearQueueRunner(owner);
  }, [runQueue]);

  const onSend = useCallback(async (attachments?: import("../../../preload/index").ChatAttachmentDto[]) => {
    try {
      console.log("[onSend] called");
      let sid = getFocusSessionId();
    // No active session (e.g. the user just deleted the last session, or
    // deleted one while another was in-flight). The composer must still be
    // usable: typing + Enter should materialise a new session on first send
    // (create-on-first-input). When the composer is empty we still no-op,
    // so deletion itself never auto-spawns anything.
    // Drafts are keyed by sessionId or PENDING_DRAFT_KEY. Composer display
    // and handleDraft must use the same resolution as here — otherwise the
    // box shows text while onSend silently returns on empty text.
    const draftsSnap = useUiStore.getState().drafts;
    const pendingNew = depsRef.current.pendingNewSessionRef.current;
    let text = resolveComposerDraftText(draftsSnap, sid, pendingNew);
    console.log("[onSend] sid=", sid, "pendingNew=", pendingNew, "text.length=", text?.length);

    // ── ask_user routing ─────────────────────────────────────────────────
    // Only when ALL of the following hold:
    //   1. There is an active session (sid is set) — the focus mirror
    //      `chatState.askRequests` is stale when activeSessionId is null,
    //      so we MUST NOT consult it there. A pending-new session must
    //      never have its first send routed to ask_user.
    //   2. That session's per-session array has a non-empty head (a real,
    //      locally-known ask_user request).
    //   3. The session is actively sending — a turn is in progress and
    //      blocked on the ask_user. This is the only case where the
    //      composer's draft is plausibly the user's answer. Without this
    //      guard, stale ask_requests left over from a previous turn (e.g.
    //      the model called ask_user during plan-mode doc generation and
    //      the renderer never received a cleanup when the backend settled
    //      with empty / the user already dismissed it) would intercept
    //      every subsequent send: the draft gets eaten by respondAskUser,
    //      no LLM turn starts, the user sees "no response".
    //   4. The pending ask explicitly allows free-text answers
    //      (allowFreeText === true). With this strict check, ask_user
    //      prompts that present a fixed list of options don't accidentally
    //      capture arbitrary user text.
    if (text && sid) {
      const chatState = useChatStore.getState();
      const pendingAsk = chatState.bySession[sid]?.askRequests?.[0] ?? null;
      const isSending = chatState.isSessionSending(sid);
      console.log("[onSend] ask_user check: pendingAsk=", !!pendingAsk, "allowFreeText=", pendingAsk?.allowFreeText, "isSending=", isSending);
      if (
        pendingAsk &&
        pendingAsk.allowFreeText === true &&
        isSending
      ) {
        console.log("[onSend] intercepted by ask_user routing → return");
        ui.clearSentDrafts(sid);
        chatState.removeAskRequest(pendingAsk.requestId, sid);
        try {
          window.owncoder.respondAskUser(pendingAsk.requestId, text);
        } catch {
          /* respondAskUser is a fire-and-forget IPC send; swallow errors */
        }
        return;
      }
      if (pendingAsk && !isSending) {
        console.log("[onSend] removing stale ask_request");
        chatState.removeAskRequest(pendingAsk.requestId, sid);
      }
    }

    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

    if (!sid) {
      if (!text && !hasAttachments) { console.log("[onSend] no sid, no text → return"); return; }
      await depsRef.current.onNewSession();
      // onNewSession detaches the active session and arms `pendingNewSessionRef`
      // (it deliberately leaves `activeSessionId` null so the new session's
      // focus is materialised on first send). If it couldn't arm the
      // pending-new state — typically because there is no workspace and
      // onNewSession fell through to `onAddProject` — there's nothing we can
      // send to, so bail out.
      if (!depsRef.current.pendingNewSessionRef.current) return;
      // Fall through to the `pendingNewSessionRef.current` branch below to
      // actually create the backend session and send.
    }
    // 二次读取：onNewSession / 异步间隙后 drafts 可能只剩 pending 键或旧 sid 键。
    if (!text) {
      text = resolveComposerDraftText(
        useUiStore.getState().drafts,
        sid,
        depsRef.current.pendingNewSessionRef.current,
      );
    }
    if (!text && !hasAttachments) { console.log("[onSend] text still empty after re-read → return"); return; }
    text = text ?? "";

    // 方案B: if a new-session click is pending, create the real session now.
    const currentSession = useSessionStore.getState();
    console.log("[onSend] pendingNewSession=", depsRef.current.pendingNewSessionRef.current, "sid=", sid, "workspace=", !!currentSession.workspace, "llmConfigured=", currentSession.llmConfigured);
    if (depsRef.current.pendingNewSessionRef.current) {
      // Save the text before switching sessions (draft keyed to old sid).
      const oldSid = sid as string | null;
      let newSid: string | null = null;
      try {
        newSid = await depsRef.current.createPendingSession();
      } catch (err) {
        console.error("[onSend] createPendingSession threw:", err);
        showError(err, sid ?? undefined);
        return;
      }
      console.log("[onSend] createPendingSession result: newSid=", newSid);
      if (!newSid) {
        // Creation failed — restore pending flag and abort.
        depsRef.current.pendingNewSessionRef.current = true;
        console.log("[onSend] createPendingSession failed → return");
        return;
      }
      // 发送即消费草稿：旧会话、新会话、pending 键都不再保留。
      if (oldSid) ui.clearSentDrafts(oldSid);
      ui.clearSentDrafts(newSid);
      sid = newSid;
      // text is already captured; fall through to the normal send path.
    }

    // After the new-session block above, `sid` is guaranteed non-null:
    // either it was already non-null entering this callback, or it was
    // assigned `newSid` from createPendingSession() above.
    if (!sid) return;

    console.log("[onSend] after sid check, text=", text?.substring(0, 50), "session=", session);
    // 只有已执行的命令才消费消息；粘贴的绝对路径、块注释等仍按普通文本发送。
    if (text && text.startsWith("/") && !text.startsWith("//") && await runSlash(text, sid)) return;
    console.log("[onSend] checking workspace...");
    const sendSession = useSessionStore.getState();
    if (!sendSession.workspace) { console.log("[onSend] workspace not ready → return"); chat.setLiveStatus(t("工作区尚未就绪，请稍候…"), sid); return; }

    console.log("[onSend] checking llmConfigured...");
    if (!sendSession.llmConfigured) { console.log("[onSend] LLM not configured → return"); showError(t("未配置 LLM API Key"), sid); return; }

    try {
      console.log("[onSend] past all checks, clearing draft...");
      // 立即清空输入框并丢掉持久化草稿，避免关闭重开后把已发送内容恢复回来。
      ui.clearSentDrafts(sid);
      console.log("[onSend] enqueueing message, sid=", sid);
      // busy 与 sendQueuedMessage 同口径：spec 批次 / regenerate 等没经过
      // runQueue 的发送同样持有后端「当前会话正在执行」锁。
      const busy = isQueueRunning(sid) || chat.isSessionSending(sid)
        || specActionsRunning.has(sid) || activeChatRuns.get(sid)?.kind === "regenerate";
      if (busy && isStopRequested(sid)) {
        // 异常收口中（已请求停止但轮次尚未落盘）：当前输入插队首，走
        // sendQueuedMessage 的抢占语义——等在飞轮次收口、清除 stop 标记后
        // 只发这一条；残留旧队列保持暂停，不被自动 flush。
        enqueueMessageFront(sid, text, attachments);
        useSessionStore.getState().touchSessionUpdatedAt(sid);
        void sendQueuedMessage(sid, 0);
      } else if (busy) {
        // 忙时只保存待发送项，结束事件不代表用户重新确认发送。
        enqueueMessage(sid, text, attachments);
        useSessionStore.getState().touchSessionUpdatedAt(sid);
      } else {
        // 空闲 / 异常结束（abort、报错、中断）后残留队列：手动回车必须立即
        // 发送当前输入，而不是让 runQueue 从队头把旧消息先发、当前输入滞留
        // 队尾。插到队首后经 startQueue 清除残留 stop 标记并从队头发送；
        // 只执行本次提交，保留其他待发送项。
        enqueueMessageFront(sid, text, attachments);
        useSessionStore.getState().touchSessionUpdatedAt(sid);
        startQueue(sid);
      }
    } catch (err) {
      console.error("[onSend] INNER ERROR:", err);
    }
  } catch (err) {
    console.error("[onSend] OUTER ERROR:", err);
    // 确保在出错时也能看到错误信息
    const sid = getFocusSessionId();
    if (sid) {
      showError(err, sid);
    }
  }
  }, [runSlash, startQueue, showError]); // eslint-disable-line react-hooks/exhaustive-deps

  const onRegenerate = useCallback(async () => {
    const sid = getFocusSessionId();
    const currentSession = useSessionStore.getState();
    if (!sid) return;
    if (chat.isSessionSending(sid) || isQueueRunning(sid)) return;
    if (!currentSession.workspace) return;
    if (!currentSession.llmConfigured) { showError(t("未配置 LLM API Key"), sid); return; }
    markQueueRunning(sid, true);
    startChatRun(sid, "regenerate");
    try {
      chat.resetTurnState(sid);
      chat.setLiveStatus(t("正在思考…"), sid);
      chat.setHistory((h) => {
        const user = lastUserTurn(h);
        return user ? h.slice(0, h.lastIndexOf(user) + 1) : h;
      }, sid);
      const res = await window.owncoder.regenerateChat(sid);
      // Kick off refreshChanges IMMEDIATELY — same pattern as runQueue.
      depsRef.current.refreshChanges(sid).catch(() => {});
      await applyChatResult(res, sid);
      depsRef.current.refreshGit().catch(() => {});
    } catch (e) {
      showError(e, sid);
    } finally {
      finishChatRun(sid);
      markQueueRunning(sid, false);
    }
  }, [applyChatResult, finishChatRun, showError, startChatRun]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Spec task execution ───────────────────────────────────────────────────

  const onExecuteSpecTasks = useCallback(async (sid: string, document: SpecTaskDocumentDto, taskId?: string) => {
    const { workspace, llmConfigured } = useSessionStore.getState();
    if (!workspace) {
      chat.setLiveStatus(t("工作区尚未就绪，请稍候…"), sid);
      return;
    }
    if (!llmConfigured) {
      showError(t("未配置 LLM API Key"), sid);
      return;
    }
    const queueWasPaused = isStopRequested(sid);
    if (!tryStartSpecAction(sid, true)) return;

    const { path, version } = document;
    const attempted = new Set<string>();
    // 准备阶段和任务之间也允许停止整个批次。
    startChatRun(sid, "spec");
    try {
      const initial = await window.owncoder.getSpecTaskDocument(path, sid);
      if (isStopRequested(sid) || initial?.path !== path || initial.version !== version) return;
      // A fresh click can retry pre-existing failures. A task that fails during
      // this batch must not be retried automatically.
      // Failed / partially completed tasks may be retried when the click is the
      // user's explicit retry; a task that fails during a batch is not retried.
      const retryable = new Set(initial.tasks.filter((task) => task.status === "failed" || task.status === "partial").map((task) => task.id));
      if (!selectSpecTask(initial, retryable, attempted, taskId)) return;

      const state = await window.owncoder.prepareSpecTaskExecution(path, version, sid);
      if (state.mode !== "agent") return;
      if (getFocusSessionId() === sid) session.setMode(state.mode);
      session.setCurrentFeature(state.currentFeature, sid);
      let [latest] = await Promise.all([
        window.owncoder.getSpecTaskDocument(path, sid),
        depsRef.current.refreshActivePlan(sid),
        depsRef.current.refreshSpecs(sid),
      ]);
      const approvedAt = latest?.approvedAt;
      if (!approvedAt || (initial.approvedAt && initial.approvedAt !== approvedAt)) return;

      while (!isStopRequested(sid) && latest?.path === path && latest.version === version && latest.approvedAt === approvedAt) {
        const task = selectSpecTask(latest, retryable, attempted, taskId);
        if (!task) break;
        attempted.add(task.id);
        useSessionStore.getState().touchSessionUpdatedAt(sid);
        const res = await sendTurn(sid, { text: `${t("开始执行")} ${task.id}` }, { path, version, approvedAt, taskId: task.id });
        if (res?.ok ? res.taskOutcome?.status === "cancelled" : res?.aborted) requestStop(sid);
        // Re-read authority even on failure/cancellation; never change task
        // status locally, or treat a normal assistant reply as completion.
        [latest] = await Promise.all([
          window.owncoder.getSpecTaskDocument(path, sid),
          depsRef.current.refreshActivePlan(sid),
        ]);
        if (taskId !== undefined || !res?.ok || res.taskOutcome?.status !== "completed" || latest?.tasks.find((item) => item.id === task.id)?.status !== "completed") break;
      }
    } catch (e) {
      if (!isStopRequested(sid)) showError(e, sid);
    } finally {
      // 执行 Spec 任务不自动恢复此前暂停的普通消息。
      if (queueWasPaused) requestStop(sid);
      finishChatRun(sid);
      finishSpecAction(sid);
    }
  }, [finishChatRun, finishSpecAction, sendTurn, showError, startChatRun]); // eslint-disable-line react-hooks/exhaustive-deps

  const onUpdateTask = useCallback(async (
    taskId: string,
    status: TaskStatusDto,
    sidOverride?: string,
    document?: SpecTaskDocumentDto,
  ) => {
    const sid = sidOverride ?? getFocusSessionId();
    if (!sid || specActionsRunning.has(sid)) return;
    const taskRef = document && specTaskRef(document, taskId);
    if (document && (!taskRef || !tryStartSpecAction(sid))) return;
    if (!document) ui.setBusy(true);
    try {
      const meta = taskRef
        ? await window.owncoder.updateTask(taskId, status, undefined, sid, taskRef)
        : await window.owncoder.updateTask(taskId, status, undefined, sid);
      session.setActivePlanMetaBySession(sid, meta);
    } catch (e) {
      showError(e, sid);
    } finally {
      if (document) finishSpecAction(sid);
      else ui.setBusy(false);
    }
  }, [finishSpecAction, showError]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Changes / rollback ────────────────────────────────────────────────────

  const onRollback = useCallback(async (sidOverride?: string) => {
    const sid = sidOverride ?? getFocusSessionId();
    if (!sid) return;
    if (!(await customConfirm(t("撤销上次 Agent 改动？将恢复文件与对话到检查点。")))) return;
    ui.setBusy(true);
    try {
      const res = await window.owncoder.undoAllChanges(sid);
      chat.setHistory(res.history, sid);
      session.setChanges(sid, res.changes.files);
      await depsRef.current.applySessionState();
    } catch (e) {
      chat.setLiveStatus(e instanceof Error ? e.message : String(e), sid);
    } finally {
      ui.setBusy(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onKeepAll = useCallback(async () => {
    const sid = getFocusSessionId();
    if (!sid) return;
    ui.setKeepAllBusy(true);
    try {
      const pending = await window.owncoder.keepAllChanges(sid);
      session.setChanges(sid, pending.files);
    } finally {
      ui.setKeepAllBusy(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onKeepFile = useCallback(async (path: string) => {
    const sid = getFocusSessionId();
    if (!sid) return;
    const pending = await window.owncoder.keepChange(path, sid);
    session.setChanges(sid, pending.files);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onUndoFile = useCallback(async (path: string) => {
    const sid = getFocusSessionId();
    if (!sid) return;
    const pending = await window.owncoder.undoChange(path, sid);
    session.setChanges(sid, pending.files);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Model selection ───────────────────────────────────────────────────────

  const onSelectModel = useCallback(async (modelId: string, providerId: string) => {
    const snap = await window.owncoder.getSettings();
    const config = { ...snap.effective };
    const available = useSessionStore.getState().availableModels;
    const model = available.find((m) => m.providerId === providerId && m.id === modelId);
    if (model) {
      const others = available.filter(
        (m) => m.providerId !== model.providerId || m.id !== model.id,
      );
      config.selectedModels = [model, ...others];
      await window.owncoder.saveSettings(config);
      session.setModelLabel(modelDisplayName(model));
      session.setAvailableModels(config.selectedModels);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onMode = useCallback(async (next: import("@owncoder/shared").AgentMode) => {
    const modeState = useSessionStore.getState();
    const sid = getFocusSessionId();
    if (modeState.pendingMode || modeState.creatingDraftSession ||
        (sid !== null && modeState.loadingModeSessionId === sid)) return;
    ui.setModeMenuOpen(false);
    if (!sid || depsRef.current.pendingNewSessionRef.current) {
      useSessionStore.setState({ draftMode: next });
      return;
    }
    useSessionStore.setState({ pendingMode: { sessionId: sid, mode: next } });
    ui.setModeSwitchPending(true);
    try {
      const mode = await window.owncoder.setMode(next, sid);
      useSessionStore.setState({
        ...(getFocusSessionId() === sid ? { mode } : {}),
        lastModeSelection: { sessionId: sid },
      });
    } catch (error) {
      showError(error, sid);
    } finally {
      useSessionStore.setState({ pendingMode: null });
      ui.setModeSwitchPending(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onSelectThinkingEffort = useCallback(async (effort: import("@owncoder/settings").ThinkingEffort) => {
    const snap = await window.owncoder.getSettings();
    const config = { ...snap.effective };
    if (!config.thinking) {
      config.thinking = { defaultEffort: effort };
    } else {
      config.thinking.defaultEffort = effort;
    }
    await window.owncoder.saveSettings(config);
    session.setThinkingEffort(effort);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onSelectReactThinkingEffort = useCallback(async (effort: import("@owncoder/settings").ThinkingEffort) => {
    const snap = await window.owncoder.getSettings();
    const config = { ...snap.effective };
    config.harness = {
      ...config.harness,
      reactThinkingEffort: effort
    };
    await window.owncoder.saveSettings(config);
    session.setReactThinkingEffort(effort);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    onSend,
    onRegenerate,
    onCancel,
    onExecuteSpecTasks,
    onUpdateTask,
    onRollback,
    onKeepAll,
    onKeepFile,
    onUndoFile,
    onSelectModel,
    onMode,
    onSelectThinkingEffort,
    onSelectReactThinkingEffort,
    sendQueued,
    showError,
  };
}
