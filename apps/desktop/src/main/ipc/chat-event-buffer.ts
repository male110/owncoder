import type { ChatEventDto, ChatEventInputDto } from "../../preload/index";

const BUFFERED_EVENT_TYPES = new Set<ChatEventDto["type"]>([
  "thinking_delta",
  "assistant_delta",
  "terminal",
  "minimum_context_decision",
  "minimum_context_read_follow_up",
]);

const DELTA_TYPES = new Set<ChatEventDto["type"]>(["thinking_delta", "assistant_delta"]);

/**
 * 同一类型连续事件组成的槽位。delta 类事件在槽内只保留最新一条快照，
 * 每个槽位各自计时，到点时连同它之前的槽位（前缀）一起按序发出。
 */
interface BufferedSlot {
  type: ChatEventDto["type"];
  events: ChatEventDto[];
  chars: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface BufferedSessionState {
  slots: BufferedSlot[];
}

export interface ChatEventBufferOptions {
  charThreshold?: number;
  flushIntervalMs?: number;
  /** assistant/thinking 事件独立的 flush 间隔（缺省回退 flushIntervalMs）。 */
  assistantFlushIntervalMs?: number;
  thinkingFlushIntervalMs?: number;
  /** 单会话待发事件条数上限，超过立即 flush（防止非 delta 事件长期堆积）。 */
  maxBufferedEvents?: number;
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

function deltaText(ev: ChatEventDto): string {
  return (ev as { text?: string }).text ?? "";
}

function estimateEventChars(ev: ChatEventInputDto): number {
  if (ev.type === "terminal") {
    const entry = ev.entry as unknown as { text?: string; output?: string; stdout?: string; stderr?: string } | undefined;
    return (entry?.text?.length ?? 0) + (entry?.output?.length ?? 0)
      + (entry?.stdout?.length ?? 0) + (entry?.stderr?.length ?? 0);
  }
  if (ev.type === "minimum_context_decision" || ev.type === "minimum_context_read_follow_up") {
    return JSON.stringify(ev).length;
  }
  return 0;
}

export function createChatEventBuffer(options: ChatEventBufferOptions) {
  const { sendBatch, sendSingle } = options;
  const charThreshold = options.charThreshold ?? 800;
  const flushIntervalMs = options.flushIntervalMs ?? 3000;
  const maxBufferedEvents = options.maxBufferedEvents ?? 128;
  const buffers = new Map<string, BufferedSessionState>();
  /** 每会话最近一次入队的 delta 全文长度（按类型区分），用于增量计费。 */
  const lastDeltaLen = new Map<string, number>();

  function deltaKey(sessionId: string, type: ChatEventDto["type"]): string {
    return `${sessionId}\u0000${type}`;
  }

  function getState(sessionId: string): BufferedSessionState {
    const existing = buffers.get(sessionId);
    if (existing) return existing;
    const state: BufferedSessionState = { slots: [] };
    buffers.set(sessionId, state);
    return state;
  }

  function countEvents(state: BufferedSessionState): number {
    let n = 0;
    for (const slot of state.slots) n += slot.events.length;
    return n;
  }

  function totalChars(state: BufferedSessionState): number {
    let n = 0;
    for (const slot of state.slots) n += slot.chars;
    return n;
  }

  function clearTimer(slot: BufferedSlot): void {
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
  }

  /**
   * 发出前 count 个槽位（保序）。count 省略或超过槽位数时发出全部。
   * 返回本次发出的事件数；为 0 时不调用 sendBatch。
   */
  function flushSlots(sessionId: string, count?: number): number {
    const state = buffers.get(sessionId);
    if (!state) return 0;
    const take = Math.min(count ?? state.slots.length, state.slots.length);
    if (take <= 0) return 0;
    const slots = state.slots.splice(0, take);
    const pending: ChatEventDto[] = [];
    for (const slot of slots) {
      clearTimer(slot);
      pending.push(...slot.events);
    }
    for (const ev of pending) {
      if (DELTA_TYPES.has(ev.type)) lastDeltaLen.set(deltaKey(sessionId, ev.type), deltaText(ev).length);
    }
    if (pending.length === 0) return 0;
    sendBatch(sessionId, pending);
    return pending.length;
  }

  function enqueue(sessionId: string, ev: ChatEventDto): void {
    const state = getState(sessionId);
    const last = state.slots[state.slots.length - 1];
    const isDelta = DELTA_TYPES.has(ev.type);

    let slot: BufferedSlot;
    let created = false;
    if (last && last.type === ev.type) {
      slot = last;
      if (isDelta) {
        // codec 下发的是累计全文快照：同槽位只保留最新一条，字符数按新增量计，
        // 否则长回复的 IPC 载荷随长度呈 O(n²) 增长。
        const prev = deltaText(slot.events[slot.events.length - 1]!);
        const next = deltaText(ev);
        slot.chars += Math.max(0, next.length - prev.length);
        slot.events[slot.events.length - 1] = ev;
      } else {
        slot.chars += estimateEventChars(ev);
        slot.events.push(ev);
      }
    } else {
      // 新槽位首条快照只按「相对上一条已发出快照」的增量计费，否则长回复
      // 后续每个新槽位都会因全文超阈值而立即 flush。
      const prev = lastDeltaLen.get(deltaKey(sessionId, ev.type));
      const text = deltaText(ev);
      let added: number;
      if (!isDelta) {
        added = estimateEventChars(ev);
      } else if (prev !== undefined && text.length >= prev) {
        added = text.length - prev;
      } else {
        added = text.length;
      }
      slot = { type: ev.type, events: [ev], chars: added, timer: null };
      state.slots.push(slot);
      created = true;
    }

    if (slot.chars >= charThreshold || totalChars(state) >= charThreshold) {
      // 超阈值：连同之前的槽位一起发出，保持顺序。
      flushSlots(sessionId);
      return;
    }
    if (created) {
      // 分类型间隔：thinking_delta 走 thinkingFlushIntervalMs（更快，让分解/
      // 推理阶段的思考过程尽早呈现），assistant_delta 走 assistantFlushIntervalMs，
      // 其余沿用通用 flushIntervalMs。
      const interval =
        ev.type === "thinking_delta" && options.thinkingFlushIntervalMs != null
          ? options.thinkingFlushIntervalMs
          : ev.type === "assistant_delta" && options.assistantFlushIntervalMs != null
            ? options.assistantFlushIntervalMs
            : flushIntervalMs;
      slot.timer = setTimeout(() => {
        slot.timer = null;
        const current = buffers.get(sessionId);
        const index = current ? current.slots.indexOf(slot) : -1;
        // 槽位可能已被前缀 flush 带走；仍在队列时连同之前的槽位一起发出。
        if (index >= 0) flushSlots(sessionId, index + 1);
      }, interval);
      return;
    }
    if (countEvents(state) >= maxBufferedEvents) {
      flushSlots(sessionId);
    }
  }

  function flushSession(sessionId: string | null): void {
    if (sessionId === null) return;
    flushSlots(sessionId);
    buffers.delete(sessionId);
  }

  function flushAll(): void {
    for (const sessionId of Array.from(buffers.keys())) {
      flushSession(sessionId);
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
    // 再单发自身，否则批量 delta 会晚落地，导致渲染端收到的顺序与产生顺序
    // 不一致（例如最终报告先出现、同轮工具卡片后追加）。
    flushSession(sid);
    sendSingle(sid, stamped);
  }

  function removeSession(sessionId: string | null): void {
    if (sessionId === null) return;
    const state = buffers.get(sessionId);
    if (state) {
      for (const slot of state.slots) clearTimer(slot);
    }
    buffers.delete(sessionId);
    for (const key of Array.from(lastDeltaLen.keys())) {
      if (key.startsWith(`${sessionId}\u0000`)) lastDeltaLen.delete(key);
    }
  }

  return { emitChatEvent, flushSession, flushAll, removeSession };
}
