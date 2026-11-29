import type { ChatEventDto, ChatEventInputDto } from "../../preload/index";

const BUFFERED_EVENT_TYPES = new Set<ChatEventDto["type"]>([
  "thinking_delta",
  "assistant_delta",
  "terminal",
  "minimum_context_decision",
  "minimum_context_read_follow_up",
]);

interface BufferedSessionState {
  events: ChatEventDto[];
  pendingChars: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface ChatEventBufferOptions {
  charThreshold?: number;
  flushIntervalMs?: number;
  /** 预留：assistant/thinking 事件独立的 flush 间隔（当前统一走 flushIntervalMs）。 */
  assistantFlushIntervalMs?: number;
  thinkingFlushIntervalMs?: number;
  sendBatch: (sessionId: string | null, events: ChatEventDto[]) => void;
  sendSingle: (sessionId: string | null, ev: ChatEventDto) => void;
}

function stampChatEvent(sessionId: string | null, ev: ChatEventInputDto): ChatEventDto {
  const sid = ev.sessionId || sessionId;
  if (!sid) {
    throw new Error("ChatEvent requires a non-empty sessionId");
  }
  return ev.sessionId === sid ? (ev as ChatEventDto) : { ...ev, sessionId: sid };
}

function estimateEventChars(ev: ChatEventInputDto): number {
  if (ev.type === "thinking_delta" || ev.type === "assistant_delta") {
    return ev.text?.length ?? 0;
  }
  if (ev.type === "terminal") {
    const entry = ev.entry as unknown as { text?: string; output?: string } | undefined;
    return (entry?.text?.length ?? 0) + (entry?.output?.length ?? 0);
  }
  return 0;
}

export function createChatEventBuffer(options: ChatEventBufferOptions) {
  const { sendBatch, sendSingle } = options;
  const charThreshold = options.charThreshold ?? 800;
  const flushIntervalMs = options.flushIntervalMs ?? 3000;
  const buffers = new Map<string, BufferedSessionState>();

  function getState(sessionId: string | null): BufferedSessionState {
    const key = sessionId ?? "";
    const existing = buffers.get(key);
    if (existing) return existing;
    const state: BufferedSessionState = { events: [], pendingChars: 0, timer: null };
    buffers.set(key, state);
    return state;
  }

  function flushSession(sessionId: string | null): void {
    const key = sessionId ?? "";
    const state = buffers.get(key);
    if (!state) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const pending = state.events.splice(0);
    state.pendingChars = 0;
    if (pending.length === 0) return;
    sendBatch(sessionId, pending);
  }

  function flushAll(): void {
    for (const sessionId of Array.from(buffers.keys())) {
      flushSession(sessionId === "" ? null : sessionId);
    }
  }

  function enqueue(sessionId: string | null, ev: ChatEventDto): void {
    const state = getState(sessionId);
    state.events.push(ev);
    state.pendingChars += estimateEventChars(ev);
    if (state.pendingChars >= charThreshold) {
      flushSession(sessionId);
      return;
    }
    if (!state.timer) {
      // 分类型间隔：thinking_delta 走 thinkingFlushIntervalMs（更快，让分解/
      // 推理阶段的思考过程尽早呈现），assistant_delta 走 assistantFlushIntervalMs，
      // 其余沿用通用 flushIntervalMs。首个入队事件决定本批计时器间隔。
      const interval =
        ev.type === "thinking_delta" && options.thinkingFlushIntervalMs != null
          ? options.thinkingFlushIntervalMs
          : ev.type === "assistant_delta" && options.assistantFlushIntervalMs != null
            ? options.assistantFlushIntervalMs
            : flushIntervalMs;
      state.timer = setTimeout(() => {
        state.timer = null;
        flushSession(sessionId);
      }, interval);
    }
  }

  function emitChatEvent(sessionId: string | null, ev: ChatEventInputDto): void {
    const stamped = stampChatEvent(sessionId, ev);
    const sid = stamped.sessionId;
    if (BUFFERED_EVENT_TYPES.has(stamped.type)) {
      enqueue(sid, stamped);
      return;
    }
    // 非缓冲事件（tool_start / tool_end / task_decomposition / stage_* /
    // turn_complete / error / llm_retry 等）必须先把本会话已缓冲的 delta 冲出去，
    // 再单发自身，否则批量 delta 会晚 3s 落地，导致渲染端收到的顺序与产生顺序
    // 不一致（例如最终报告先出现、同轮工具卡片后追加）。
    // 只 flush 当前 sessionId，不影响其它会话的缓冲。
    flushSession(sid);
    sendSingle(sid, stamped);
  }

  function removeSession(sessionId: string | null): void {
    const key = sessionId ?? "";
    const state = buffers.get(key);
    if (state?.timer) {
      clearTimeout(state.timer);
    }
    buffers.delete(key);
  }

  return { emitChatEvent, flushSession, flushAll, removeSession };
}
