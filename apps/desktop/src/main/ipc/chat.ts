/**
 * IPC handlers: chat send/regenerate/history/clear/cancel, and streaming events.
 *
 * Streaming events are broadcast as `{ sessionId, ev }` so the renderer can route
 * them to the correct per-session store even when multiple sessions run concurrently.
 */
import { ipcMain } from "electron";
import { classifyError, serializeError } from "@owncoder/shared";
import {
  getSessionEventStats,
  getTurnEventStats,
  type SpecTaskRef,
  type TurnEventInput,
} from "@owncoder/core";
import { sendToRenderer } from "../renderer-send";
import type { IpcContext } from "./types";
import { createChatEventBuffer } from "./chat-event-buffer";
import type { ChatEventInputDto } from "../../preload/index";

export function registerChatHandlers(ctx: IpcContext): void {
  const { session, getWindow, isRendererReady } = ctx;

  const buffer = createChatEventBuffer({
    charThreshold: 800,
    flushIntervalMs: 3000,
    // 思考增量（含任务分解阶段的思考过程）用更短的间隔呈现，避免用户
    // 在等待分解结果时感觉长时间无输出。
    thinkingFlushIntervalMs: 500,
    sendBatch(sessionId, events) {
      sendToRenderer({ getWindow, isRendererReady }, "chat:event", { sessionId, events });
    },
    sendSingle(sessionId, ev) {
      sendToRenderer({ getWindow, isRendererReady }, "chat:event", { sessionId, ev });
    },
  });

  ctx.chatBuffer = {
    removeSession(sessionId) { buffer.removeSession(sessionId); },
    flushAll() { buffer.flushAll(); },
  };
  if (ctx.chatBufferRef) {
    ctx.chatBufferRef.removeSession = (sessionId) => buffer.removeSession(sessionId);
    ctx.chatBufferRef.flushAll = () => buffer.flushAll();
  }

  function emitChat(sessionId: string | null, ev: TurnEventInput): void {
    const sid = ev.sessionId || sessionId;
    if (!sid) {
      throw new Error("ChatEvent requires a non-empty sessionId");
    }
    if (ev.type === "context_warning") {
      buffer.emitChatEvent(sid, { type: "warning", message: ev.message, sessionId: sid });
      return;
    }
    buffer.emitChatEvent(sid, { ...(ev as ChatEventInputDto), sessionId: sid });
  }

  ipcMain.handle("chat:history", (_e, sessionId?: string) => session.getHistory(sessionId));
  ipcMain.handle("chat:historyPage", (_e, sessionId: string, beforeSeq?: number, limit?: number) =>
    session.loadHistoryPage(sessionId, beforeSeq, limit));

  ipcMain.handle("chat:turn-stats", (_e, input: { sessionId?: string; turnId?: string }) => {
    const sessionId = input?.sessionId ?? session.getState().activeSessionId ?? undefined;
    if (!sessionId || !input?.turnId) return { ok: false as const, error: "缺少会话或回合标识" };
    try {
      const workspaceRoot = session.getState(sessionId).workspace?.root;
      if (!workspaceRoot) return { ok: false as const, error: "会话没有关联工作区" };
      return { ok: true as const, stats: getTurnEventStats(workspaceRoot, sessionId, input.turnId) };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : "读取回合统计失败" };
    }
  });

  ipcMain.handle("chat:session-stats", (_e, input: { sessionId?: string }) => {
    const sessionId = input?.sessionId ?? session.getState().activeSessionId ?? undefined;
    if (!sessionId) return { ok: false as const, error: "缺少会话标识" };
    try {
      const workspaceRoot = session.getState(sessionId).workspace?.root;
      if (!workspaceRoot) return { ok: false as const, error: "会话没有关联工作区" };
      return { ok: true as const, stats: getSessionEventStats(workspaceRoot, sessionId) };
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : "读取会话统计失败" };
    }
  });

  ipcMain.handle("chat:clear", async (_e, sessionId?: string) => {
    session.clearHistory(sessionId);
    await session.persist(sessionId);
    return true;
  });

  ipcMain.handle("chat:deleteTurn", async (_e, turnId: string, sessionId?: string) =>
    session.deleteTurnPair(turnId, sessionId));

  ipcMain.handle("chat:cancel", (_e, sessionId?: string) => session.cancelTurn(sessionId));

  ipcMain.handle("chat:send", async (_e, text: string, attachments: import("@owncoder/llm").ChatAttachment[] = [], sessionId?: string, taskRef?: SpecTaskRef) => {
    const sid = sessionId ?? session.getState().activeSessionId ?? undefined;
    const t0 = Date.now();
    const ts = (label: string) => `[chat:send +${Date.now() - t0}ms] ${label}`;
    try {
      console.log(ts(`enter mode=${session.getState(sid).mode} text="${text.slice(0, 80)}"`));
      const result = await session.sendMessage(
        text,
        (ev: TurnEventInput) => emitChat(sid ?? null, ev),
        sid,
        attachments,
        true,
        taskRef,
      );
      console.log(ts(`ok historyLen=${result.history.length}`));
      console.log(ts(`DETAILED history:`) + ' ' + result.history.map((h, i) => `[${i}] ${h.role}: ${h.content.substring(0, 50)}...`).join(' | '));
      const state = session.getState(sid);
      return {
        ok: true as const,
        assistantText: result.assistantText,
        ...(taskRef ? { taskOutcome: result.specTaskOutcome } : {}),
        history: result.history,
        lastCheckpointId: state.lastCheckpointId,
        // Use the explicit sid, not state.activeSessionId — the workspace may
        // have switched during sendMessage, making activeSessionId point to a
        // different project's session.
        sessionId: sid ?? null,
        sessionTitle: state.sessionTitle,
      };
    } catch (err) {
      // 用户取消不是故障：尚未开始的输入直接退出，已建立的轮次由执行器收尾。
      const isAborted = err instanceof Error && err.name === "AbortError";
      const appErr = classifyError(err);
      if (isAborted) {
        console.log(ts("aborted by user"));
      } else {
        console.error(ts(`ERROR ${appErr.code}: ${appErr.message}`));
        if (sid) emitChat(sid, { type: "error", message: serializeError(appErr), sessionId: sid });
      }
      const state = session.getState(sid);
      return {
        ok: false as const,
        error: serializeError(appErr),
        aborted: isAborted,
        history: session.getHistory(sid),
        sessionId: sid ?? null,
        sessionTitle: state.sessionTitle,
      };
    }
  });

  ipcMain.handle("chat:regenerate", async (_e, sessionId?: string) => {
    const sid = sessionId ?? session.getState().activeSessionId ?? undefined;
    try {
      const result = await session.regenerateLastReply(
        (ev: TurnEventInput) => emitChat(sid ?? null, ev),
        sid,
      );
      const state = session.getState(sid);
      return {
        ok: true as const,
        assistantText: result.assistantText,
        history: result.history,
        lastCheckpointId: state.lastCheckpointId,
        sessionId: sid ?? null,
        sessionTitle: state.sessionTitle,
      };
    } catch (err) {
      const isAborted = err instanceof Error && err.name === "AbortError";
      const appErr = classifyError(err);
      if (!isAborted) {
        console.error("[chat:regenerate] ERROR:", appErr.code, appErr.message);
        if (sid) emitChat(sid, { type: "error", message: serializeError(appErr), sessionId: sid });
      }
      const state = session.getState(sid);
      return {
        ok: false as const,
        error: serializeError(appErr),
        aborted: isAborted,
        history: session.getHistory(sid),
        sessionId: sid ?? null,
        sessionTitle: state.sessionTitle,
      };
    }
  });
}
