/**
 * Pure IPC chat-event applicator (single source of truth for chat:event apply).
 * Kept free of React so IPC subscription / streaming updates can be
 * integration-tested without mounting the hook.
 *
 * useChatEvents is a thin subscriber that delegates here.
 */
import { isVerificationGateError, toAppError } from "../components/ErrorBanner";
import {
  upsertThinkingFn,
  sealThinkingFn,
  sealTextFn,
  pushToolFn,
  updateToolFn,
  ensureSubagentGroupFn,
  pushSubagentToolFn,
  updateSubagentToolFn,
  setSubagentGroupStatusFn,
  upsertTextFn,
  type useChatStore,
} from "../store/chat-store";
import type { useSessionStore } from "../store/session-store";
import type { ChatEventDto } from "../../../preload/index";
import { t } from "../../../shared/i18n/core";

type ChatStore = ReturnType<typeof useChatStore.getState>;
type SessionStore = ReturnType<typeof useSessionStore.getState>;

/** Returns a label for the live-status line during tool execution. */
export function toolStatusLabel(
  status: "running" | "done" | "error" | "skipped",
  name: string,
  args?: Record<string, unknown>,
): string {
  if (status === "running") {
    const hint =
      name === "read_file" || name === "read_symbol" || name === "write_file" || name === "apply_patch"
        ? ` → ${String(args?.path ?? args?.file ?? "")}`
        : name === "bash" || name === "run_command"
          ? ` → ${String(args?.command ?? "").slice(0, 60)}`
          : name === "search_code" || name === "search_symbols"
            ? ` → ${String(args?.pattern ?? args?.query ?? "")}${args?.glob ? ` in ${String(args.glob)}` : ""}`
            : "";
    return t("工具调用：{{name}}{{hint}}", { name, hint });
  }
  if (status === "done") return t("已完成：{{name}}", { name });
  if (status === "skipped") return t("已跳过：{{name}}", { name });
  return t("失败：{{name}}", { name });
}

function isDecomposing(chat: ChatStore, sid: string | undefined): boolean {
  // Prefer the target session runtime so multi-session apply stays correct.
  const runtime = sid && sid !== chat.activeSessionId ? chat.bySession[sid] : chat;
  return runtime?.currentStage === "decompose" || runtime?.liveStatus === t("正在分解任务…");
}

/**
 * 迟到流式 delta 守卫：判定当前轮是否已收口结束。
 *
 * 正常收尾路径都会终结流式思考块：turn_complete 经 sealLiveEventsAfterTurn
 * 移除 thinking，finishChatRun / onCancel 经 sealAllStreaming 复位 streaming。
 * 但若一个 delta 在所有 seal 之后才迟到，upsertThinkingFn / upsertTextFn 会
 * 重新创建 streaming 事件，而此后再无 seal 动作，导致「思考中…」折叠块在
 * 任务结束后仍挂在 chat-log-live-footer。
 *
 * 判定条件：不在发送中（sending === false）且已有已提交历史（history 非空，
 * 说明上一轮已落盘结束）。二者同时成立才视为已收口——仅 sending === false
 * 不足以判定（测试与初始态常为 sending=false 且无历史，此时 delta 仍需正常
 * 生效）。其正文早已随已提交 history 落盘，不应再灌回实时流。
 */
function isTurnClosed(chat: ChatStore, sid: string | undefined): boolean {
  const runtime = sid && sid !== chat.activeSessionId ? chat.bySession[sid] : chat;
  if (!runtime) return false;
  return runtime.sending === false && runtime.history.length > 0;
}

/**
 * 轮次收口后保留的实时事件集合：只留任务分解卡片。
 *
 * 工具 / subagent 过程在轮次结束后由已提交 history 经 buildLogBlocks 出块，
 * 继续留在 liveEvents 会让 chat-log-live-footer 在最终报告下方重复渲染工具
 * 记录；语义与 chat-store 的 resetTurnState 保持一致。
 */
export function sealLiveEventsAfterTurn<T extends { kind: string }>(events: T[]): T[] {
  return events.filter((event) => event.kind === "decompose");
}

export function retainCompletionEvents<T extends { kind: string }>(events: T[]): T[] {
  return events.filter((event) => event.kind === "decompose" || event.kind === "structured");
}

function notifyDecomposeFailure(chat: ChatStore, sid: string | undefined): void {
  chat.patchLiveState((rt) => {
    if (rt.stopping || rt.decomposeFailureNotified) return {};
    return {
      decomposeFailureNotified: true,
      errorAlert: toAppError(t("任务分解失败，未能生成可靠计划。可检查模型配置或网络后重新发送请求。")),
    };
  }, sid);
}

/** Apply one ChatEventDto to the chat (and optionally session) store. */
export function applyChatEvent(
  chat: ChatStore,
  session: SessionStore,
  sessionId: string | null,
  ev: ChatEventDto,
): void {
  // 事件体上的 sessionId 优先，信封仅作兜底。
  const sid = ev.sessionId || sessionId || undefined;

  // 用户已在「正在停止…」窗口删除本轮：中止轮收尾时仍会补发 turn_complete
  // （以及迟到的 tool_end / error）。这些事件会把已清除的助手内容重新塞回
  // liveEvents 造成回闪，故在 pendingDelete 窗口内一律忽略，落盘轮由
  // applyChatResult 物理删除。
  if (sid && chat.bySession[sid]?.pendingDelete === true) return;

  // ── thinking_delta ────────────────────────────────────────────────────
  if (ev.type === "thinking_delta") {
    // 轮次已收口后迟到的思考 delta：丢弃，避免重建 streaming 思考块。
    if (isTurnClosed(chat, sid)) return;
    // 任务分解阶段的思考过程：允许前端展示渐进反馈，让用户知道
    // 模型正在工作（而非长时间无输出）。思考内容通过独立的
    // ThinkingBlock 渲染，不会混入 intent/tasks 等结构化字段。
    chat.patchLiveState((rt) => ({
      liveEvents: upsertThinkingFn(rt.liveEvents, ev.text, rt.currentStage || undefined),
      liveStatus: "",
      // 模型重新出字：上一次重试已成功，撤掉倒计时提示。
      llmRetry: null,
    }), sid);
    return;
  }

  // ── assistant_delta ───────────────────────────────────────────────────
  if (ev.type === "assistant_delta") {
    // 轮次已收口后迟到的正文 delta：丢弃，避免重建 streaming 文本块。
    if (isTurnClosed(chat, sid)) return;
    if (isDecomposing(chat, sid)) return;
    chat.patchLiveState((rt) => ({
      liveEvents: upsertTextFn(sealThinkingFn(rt.liveEvents), ev.text),
      liveStatus: "",
      llmRetry: null,
    }), sid);
    return;
  }

  // ── tool_start ────────────────────────────────────────────────────────
  if (ev.type === "tool_start") {
    // 子智能体的工具调用：归入对应分组卡片，不与主循环工具混排。
    if (ev.subagent) {
      const { id: groupId, agentType, task } = ev.subagent;
      chat.patchLiveState((rt) => ({
        liveEvents: pushSubagentToolFn(
          ensureSubagentGroupFn(rt.liveEvents, { id: groupId, agentType, task }),
          groupId,
          { id: ev.id, name: ev.name, args: ev.args, status: "running" },
        ),
        liveStatus: toolStatusLabel("running", ev.name, ev.args),
      }), sid);
      return;
    }
    chat.patchLiveState((rt) => ({
      liveEvents: pushToolFn(sealTextFn(sealThinkingFn(rt.liveEvents)), {
        id: ev.id,
        name: ev.name,
        args: ev.args,
        status: "running",
      }),
      liveStatus: toolStatusLabel("running", ev.name, ev.args),
      llmRetry: null,
    }), sid);
    return;
  }

  // ── tool_end ──────────────────────────────────────────────────────────
  if (ev.type === "tool_end") {
    const status = ev.skipped ? "skipped" : ev.ok ? "done" : "error";
    if (ev.subagent) {
      chat.patchLiveState((rt) => ({
        liveEvents: updateSubagentToolFn(rt.liveEvents, ev.subagent!.id, ev.id, {
          status,
          output: ev.output,
        }),
        liveStatus: toolStatusLabel(status, ev.name),
      }), sid);
      return;
    }
    chat.patchLiveState((rt) => ({
      liveEvents: updateToolFn(rt.liveEvents, ev.id, { status, output: ev.output }),
      liveStatus: toolStatusLabel(status, ev.name),
    }), sid);
    return;
  }

  // ── task_decomposition ────────────────────────────────────────────────
  if (ev.type === "task_decomposition") {
    if (ev.fallback === true) notifyDecomposeFailure(chat, sid);
    chat.sealThinking(sid ?? undefined);
    chat.setLiveStatus("", sid ?? undefined);
    chat.pushDecompose(
      {
        intent: ev.intent,
        userConstraints: ev.userConstraints,
        tasks: ev.tasks,
        relevantHistory: ev.relevantHistory,
        fallback: ev.fallback,
      },
      sid,
    );
    return;
  }

  // ── stage_start / stage_done ──────────────────────────────────────────
  if (ev.type === "stage_start") {
    if (ev.nodeType === "subagent" && ev.subagentInput) {
      chat.patchLiveState((rt) => ({
        liveEvents: ensureSubagentGroupFn(rt.liveEvents, {
          id: ev.id, agentType: "Planner", task: ev.subagentInput!.userMessage.slice(0, 80), input: ev.subagentInput,
        }),
      }), sid);
    }
    const stage = ev.nodeType === "task_decompose" ? "decompose" : "react";
    if (ev.nodeType === "task_decompose") {
      chat.patchLiveState(() => ({ decomposeFailureNotified: false }), sid);
      chat.setLiveStatus(t("正在分解任务…"), sid);
    } else {
      chat.setLiveStatus(t("阶段：{{label}}", { label: ev.label }), sid);
    }
    chat.patchLiveState(() => ({ currentStage: stage }), sid);
    return;
  }
  if (ev.type === "stage_done") {
    if (ev.nodeType === "task_decompose" && ev.ok === false) notifyDecomposeFailure(chat, sid);
    chat.setLiveStatus("", sid);
    chat.patchLiveState(() => ({ currentStage: null }), sid);
    // 项目信息生成成功（ok === true）：清掉起草期间的思考/工具过程卡片，
    // 界面不再显示生成过程。成功收尾时 core 不会把起草工具写入已提交历史，
    // 因此清空 live 流后过程不会在历史区重现。失败/中止（无 ok 字段）保留
    // 过程供排查。preflight 是本轮首个阶段，此前只有 decompose 卡片需要保留。
    if (ev.nodeType === "project_information" && ev.ok === true) {
      chat.setLiveEvents(sealLiveEventsAfterTurn, sid);
    }
    // 子智能体阶段结束：终态由节点成败（stage_done.ok）决定并附带文字报告；
    // 单个工具失败不作为组失败依据（LLM 下一步会自行修正重试）。
    if (ev.nodeType === "subagent") {
      chat.patchLiveState((rt) => {
        let nextStatus: "done" | "error";
        if (ev.ok === undefined) {
          // 无 ok 字段（如 Explore 子智能体）：回退旧规则，检查组内是否已被标记 error
          nextStatus = rt.liveEvents.some(
            (event) =>
              event.kind === "subagent" &&
              event.group.id === ev.id &&
              event.group.status === "error",
          )
            ? "error"
            : "done";
        } else {
          nextStatus = ev.ok ? "done" : "error";
        }
        return {
          liveEvents: setSubagentGroupStatusFn(rt.liveEvents, ev.id, nextStatus, ev.report),
        };
      }, sid);
    }
    return;
  }

  // ── Context-control telemetry (no chat UI) ────────────────────────────
  if (ev.type === "minimum_context_decision" || ev.type === "minimum_context_read_follow_up") {
    return;
  }

  // ── task_update ───────────────────────────────────────────────────────
  if (ev.type === "task_update") {
    const meta = session.getActivePlanMetaForSession(ev.sessionId);
    // Spec 任务文档的进度由带版本的任务回写维护，忽略无归属的整表覆盖。
    if (meta?.documentDigest) return;
    session.patchActivePlanMetaBySession(ev.sessionId, ev.tasks, ev.currentTaskId);
    return;
  }

  // ── task_run_state ────────────────────────────────────────────────────
  // Mirror unified TaskRunState into the session runtime + live status line.
  if (ev.type === "task_run_state") {
    chat.setTaskRun(
      {
        phase: ev.phase,
        taskId: ev.taskId,
        verificationStatus: ev.verificationStatus,
        verificationPassed: ev.verificationPassed,
        verificationSummary: ev.verificationSummary,
        repairAttempts: ev.repairAttempts,
        maxRepairAttempts: ev.maxRepairAttempts,
        label: ev.label,
        metrics: ev.metrics,
        totalDurationMs: ev.totalDurationMs,
      },
      sid,
    );
    chat.setLiveStatus(ev.label, sid);
    return;
  }

  // ── terminal ──────────────────────────────────────────────────────────
  if (ev.type === "terminal") {
    chat.setTerminal((prev) => {
      const i = prev.findIndex((t) => t.id === ev.entry.id);
      if (i >= 0) {
        const next = [...prev];
        next[i] = ev.entry;
        return next;
      }
      return [...prev, ev.entry];
    }, sid);
    return;
  }

  // ── llm_retry ─────────────────────────────────────────────────────────
  // LLM 调用失败、正在等待重试。记录绝对重试时刻，界面据此每秒刷新倒计时，
  // 避免重试等待期间只显示「思考中…」让用户以为卡死。
  if (ev.type === "llm_retry") {
    chat.patchLiveState(() => ({
      llmRetry: {
        attempt: ev.attempt,
        maxRetries: ev.maxRetries,
        retryAt: Date.now() + ev.delayMs,
        reason: ev.reason,
      },
      liveStatus: "",
    }), sid);
    return;
  }

  // ── warning ───────────────────────────────────────────────────────────
  if (ev.type === "warning") {
    // 验证门禁失败只在 LLM 正文区提示，不弹顶部错误条。
    if (isVerificationGateError(ev.message)) return;
    chat.setErrorAlert(toAppError(ev.message), sid);
    return;
  }

  // ── error ─────────────────────────────────────────────────────────────
  if (ev.type === "error") {
    chat.sealAllStreaming(sid);
    // 验证门禁失败只在 LLM 正文区提示，不弹顶部错误条 / 弹窗，且门禁后
    // 会话会继续跑（保持 running）。
    if (!isVerificationGateError(ev.message)) {
      if (isDecomposing(chat, sid)) {
        notifyDecomposeFailure(chat, sid);
      } else {
        chat.setErrorAlert(toAppError(ev.message), sid);
      }
      // error 不代表会话已停止：Explore 子代理的 error 会原样转发到主会话
      // （主循环继续执行），辅助阶段的补全失败也只发 error 不中断。运行图标
      // 由 sending 决定——仍在发送就保持 running，等 setSending(false) 收口；
      // 只有不在发送中的残留 running 才复位为 idle。
      chat.patchLiveState(
        (rt) => (rt.status === "running" && !rt.sending ? { status: "idle" } : {}),
        sid,
      );
    }
    chat.setLiveStatus("", sid);
    return;
  }

  // ── turn_complete ─────────────────────────────────────────────────────
  // 阶段三架构：接收完整的结构化消息，然后标记 session 完成。
  // The committed history is applied by the send IPC result. This event can
  // cross that result in flight, so sealing the old stream is not enough:
  // it would render the same assistant reply twice.
  if (ev.type === "turn_complete") {
    // 被用户中止的轮次：其 cancelled 结果（含「[用户已中止]」与工具过程）
    // 已由 sendChat 返回的持久化 history 交付，不再把 structured 内容灌进
    // liveEvents，否则会与历史重复；在「停止后删除」场景还会造成已删内容
    // 延迟回闪（turn_complete 经主进程缓冲可能晚于结果数秒到达）。
    // 中止事件可能晚于下一轮开始；连侧栏状态和待确认请求也不能改。
    if (ev.metadata?.aborted === true) return;
    // 正文由 sendChat 的已提交 history 渲染；structured 只在实时结果先于 history 时暂存。
    chat.pushStructuredMessage(ev.parts, ev.metadata, sid);
    // 清除流式正文与旧过程快照，但在持久化 history 到达前保留最终结构化回复。
    // 空的收尾事件没有可显示内容，仍按普通收口清理。
    chat.setLiveEvents(ev.parts.length > 0 ? retainCompletionEvents : sealLiveEventsAfterTurn, sid);
    chat.markSessionCompleted(sid);
  }
}
