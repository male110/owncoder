/**
 * Chat store — history, streaming, pending tools, thinking blocks.
 *
 * Multi-session concurrent architecture: each session has its own runtime
 * (history/sending/queue/liveEvents/terminal/liveStatus/errorAlert)
 * stored in `bySession`. The top-level view fields mirror the focus session
 * (`activeSessionId`) so existing components keep reading `s.history`/`s.sending`
 * unchanged. Mutators accept an optional `sessionId` — when it targets a
 * background session they update `bySession[sid]` directly, leaving the focus
 * view untouched.
 */
import { create } from "zustand";
import type { AppError, TaskDecompositionDto } from "@owncoder/shared";
import type { ChatTurnDto, ChatAttachmentDto, DangerousCommandRequestDto, AskUserRequestDto, TerminalEntryDto } from "../../../preload/index";

export interface QueuedMessageDto {
  id?: string;
  text: string;
  attachments?: ChatAttachmentDto[];
}

// ── Live-event types ──────────────────────────────────────────────────────────

export interface PendingTool {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error" | "skipped";
  output?: string;
}

/**
 * MessagePart - 结构化消息部件（镜像后端类型）
 */
export type MessagePart =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

/**
 * MessageMetadata - 消息元数据（镜像后端类型）
 */
export interface MessageMetadata {
  timestamp?: string;
  model?: string;
  stopReason?: string;
  tokens?: { input: number; output: number };
  isCompressed?: boolean;
  originalLength?: number;
  compressedAt?: string;
  compressionReason?: "context_limit" | "manual" | "auto" | "disk_save" | "retained";
  importantSnippets?: string[];
}

function newLiveEventId(prefix = "le"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A single unit in the current-turn activity stream. */
export type LiveEvent =
  | { kind: "thinking"; id: string; text: string; streaming: boolean; stage?: "decompose" | "react" }
  | { kind: "tool";     tool: PendingTool }
  | { kind: "text";     id: string; text: string; streaming: boolean }
  /** Task-decomposition result from the task_decompose stage (one per turn). */
  | { kind: "decompose"; id: string; decomposition: DecompositionSnapshot }
  /** Explore 子智能体的工具流分组：内部工具只在该组内增删。 */
  | { kind: "subagent"; group: SubagentGroup }
  /** Complete structured message from turn_complete event (阶段三). */
  | { kind: "structured"; id: string; parts: MessagePart[]; metadata: MessageMetadata };

/** Explore 子智能体分组状态。 */
export interface SubagentGroup {
  /** 子智能体阶段 id（与 stage_start/stage_done 的 id 相同）。 */
  id: string;
  agentType: string;
  task: string;
  /** 发送给 Planner 的完整提示词（仅展示副本经过敏感值遮盖，不裁剪）。 */
  input?: { userMessage: string; systemPromptOverride: string };
  tools: PendingTool[];
  status: "running" | "done" | "error";
  /** stage_done 带回的节点文字报告（完成/失败摘要），展开卡片时展示。 */
  report?: string;
}

export type DecompositionSnapshot = TaskDecompositionDto;

// ── Per-session runtime ───────────────────────────────────────────────────────

/** Sidebar status icon state for a session. */
export type SessionStatus = "idle" | "running" | "completed" | "needs_confirmation";

/** 任务运行可观测性指标（阶段四）。 */
export interface TaskRunMetricsSnapshot {
  startedAt: string;
  phaseStartedAtMs: number;
  phaseDurationsMs: Partial<Record<string, number>>;
  modelSampleCount: number;
  toolCallCount: number;
  retryCount: number;
  contextCompressionCount: number;
  verificationFailureReasons: string[];
  repairCompletedCount: number;
  repairResolvedCount: number;
  repairSuccessRate: number | null;
  terminalReason: string | null;
}

/** Snapshot of unified TaskRunState mirrored from core via task_run_state events. */
export interface TaskRunSnapshot {
  phase:
    | "planning"
    | "executing"
    | "verifying"
    | "repairing"
    | "completed"
    | "failed"
    | "blocked"
    | "interrupted";
  taskId: string;
  verificationStatus: "passed" | "failed" | "blocked" | "skipped" | "not_run";
  verificationPassed: boolean;
  verificationSummary: string;
  repairAttempts: number;
  maxRepairAttempts: number;
  label: string;
  metrics?: TaskRunMetricsSnapshot;
  totalDurationMs?: number;
}

export interface ChatSessionRuntime {
  history: ChatTurnDto[];
  historyBeforeSeq: number | null;
  historyHasMore: boolean;
  historyLoading: boolean;
  sending: boolean;
  queuedMessages: QueuedMessageDto[];
  liveEvents: LiveEvent[];
  terminal: TerminalEntryDto[];
  liveStatus: string;
  errorAlert: AppError | null;
  /** Latest task-run phase snapshot for this session (from task_run_state events). */
  taskRun: TaskRunSnapshot | null;
  /** Pending dangerous-command confirmation requests for this session. */
  dangerousConfirmations: DangerousCommandRequestDto[];
  /** Pending ask_user prompts awaiting the user's answer for this session. */
  askRequests: AskUserRequestDto[];
  /** Sidebar status icon state. `running` mirrors `sending` but is kept as a
   * separate field so the sidebar can read it without coupling to turn lifecycle. */
  status: SessionStatus;
  /** Current stage (task_decompose or react loop) for coloring thinking blocks. */
  currentStage: "decompose" | "react" | null;
  /**
   * 当前 LLM 调用的失败重试状态；null 表示没有等待中的重试。
   * retryAt 是本次重试真正发起的绝对时间戳（Date.now() + delayMs），
   * 界面据此每秒刷新「N 秒后重试」倒计时。
   */
  llmRetry: LlmRetryState | null;
  /** 本次分解是否已提示失败，防止多条失败事件或关闭提示后重复弹出。 */
  decomposeFailureNotified: boolean;
  /**
   * True 表示用户已点击「停止」、主进程正在 abort 当前轮。此窗口内乐观
   * 用户行还没有 turnId，需要单独给出删除入口（正常发送中不显示删除）。
   */
  stopping: boolean;
  stopFailed: boolean;
  /**
   * True 表示当前 in-flight 轮已被用户在「正在停止…」窗口请求删除。
   * 主进程此刻正在把该轮以 cancelled 落盘，渲染端乐观行还没有 turnId；
   * 待 sendChat 返回、applyChatResult 拿到持久化 history 后，据此标志
   * 定位 turnId 并真正整轮删除（deleteTurnPair）。
   */
  pendingDelete: boolean;
  /**
   * 已删除轮次的 turnId 墓碑。删除 IPC 与历史刷新 IPC 并发时，先返回的
   * 历史快照可能仍含该轮；合并前按此过滤，防止已删轮重新出现在列表里。
   */
  deletedTurnIds: string[];
}

/** 等待中的 LLM 失败重试。attempt 从 1 起；retryAt 为重试发起的绝对时间戳。 */
export interface LlmRetryState {
  attempt: number;
  maxRetries: number;
  retryAt: number;
  reason: string;
}

function dedupeHistoryTurns(turns: ChatTurnDto[]): ChatTurnDto[] {
  const seen = new Set<string>();
  return turns.filter((turn) => {
    if (!turn.id) return true;
    const key = `${turn.role}:${turn.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 丢弃已删除轮次的墓碑行。删除 IPC 与历史快照（sendChat 返回的 runtime
 * 尾部、SQLite 分页页）并发时，快照可能仍含该轮；这里按「轮」过滤：
 * user 行按 turnId 判定，同一轮内不带 turnId 的后续行（runtime 尾部的
 * assistant/tool 行）一并丢弃，直到下一个 user 行或轮末。
 *
 * 必须作用在「自带 user 行」的完整快照上：一旦墓碑轮的 user 行已被本地移除、
 * 而它的 assistant 行又被合并逻辑追加到别处，就没有任何依据再识别这些行。
 * 因此调用方要在合并（mergeIncomingHistory / mergeHistoryPage）之前先过滤
 * 传入的快照，而不是只过滤合并结果。
 */
export function dropDeletedTurns(turns: ChatTurnDto[], deletedTurnIds: string[]): ChatTurnDto[] {
  if (deletedTurnIds.length === 0) return turns;
  const deleted = new Set(deletedTurnIds);
  const out: ChatTurnDto[] = [];
  let dropping = false;
  for (const turn of turns) {
    if (turn.role === "user" || turn.turnId != null) {
      dropping = turn.turnId != null && deleted.has(turn.turnId);
    }
    if (!dropping) out.push(turn);
  }
  return out;
}

/**
 * 把每轮 user 行的 turnId 传播到本轮后续行。runtime 尾部历史只有 user 行带
 * turnId（assistant/tool 行不带），而 SQLite 分页投影会给每行都盖上 turnId；
 * 两种来源混在同一数组时，必须先归一才能按「轮」去重。
 */
function stampRoundTurnIds(turns: ChatTurnDto[]): ChatTurnDto[] {
  let current: string | undefined;
  return turns.map((turn) => {
    // 每轮 user 行都重新定轮：无 turnId 的乐观 user 行开启一轮新的、
    // 尚未落盘的轮，不得沿用上一轮的 turnId（否则会被首页整轮替换掉）。
    if (turn.role === "user") current = turn.turnId;
    if (turn.turnId || !current) return turn;
    return { ...turn, turnId: current };
  });
}

export type HistoryPageMode = "older" | "latest";

export interface MergedHistoryPage {
  turns: ChatTurnDto[];
  /** 合并后历史里是否仍保留着页面之外的更早轮（已加载的更早页）。 */
  hasOlderPages: boolean;
}

/**
 * 把一页 SQLite 分页结果合并进当前历史（分页单位是「轮」，同一轮的
 * user/assistant/tool 行共享 turnId）。
 * - "older"：游标之前的一页，整页放到最前；当前历史里若已存在同一轮
 *   （history 来自 runtime 尾部或被 applyChatResult 重写过），按 turnId 整轮去重。
 * - "latest"：最近一页（首页）。当前历史中属于这些轮的行全部换成页面版本；
 *   已加载的更早页保留在前，页面之外的行（正在执行的轮、尚无 turnId 的
 *   乐观行）保留在后。
 */
export function mergeHistoryPage(
  current: ChatTurnDto[],
  page: ChatTurnDto[],
  mode: HistoryPageMode,
  deletedTurnIds: string[] = [],
): MergedHistoryPage {
  if (page.length === 0) return { turns: dropDeletedTurns(current, deletedTurnIds), hasOlderPages: false };
  // 当前历史里属于已删除轮的行（迟到的快照把它带回来了）一并丢弃。
  const base = stampRoundTurnIds(current).filter((t) => !(t.turnId != null && deletedTurnIds.includes(t.turnId)));
  const incoming = stampRoundTurnIds(page).filter((t) => !deletedTurnIds.includes(t.turnId ?? ""));
  const pageTurns = new Set(incoming.map((t) => t.turnId).filter(Boolean));
  const inPage = (t: ChatTurnDto) => t.turnId != null && pageTurns.has(t.turnId);
  const overlaps = base.some(inPage);

  if (mode === "older") {
    if (!overlaps) return { turns: [...incoming, ...base], hasOlderPages: true };
    // 页面与已有历史重叠时原地替换：在第一处重叠轮的位置插入整页，
    // 之后的重叠轮全部丢弃，保证顺序是 旧页 → 当前页 → 更新的轮。
    const out: ChatTurnDto[] = [];
    let inserted = false;
    for (const t of base) {
      if (inPage(t)) {
        if (!inserted) {
          out.push(...incoming);
          inserted = true;
        }
        continue;
      }
      out.push(t);
    }
    return { turns: out, hasOlderPages: true };
  }

  // 首页与当前历史无重叠（例如只剩乐观行，或首页轮次已全部更新）：
  // base 里有 turnId 的行只能是已加载的更早页，必须排在首页之前；
  // 没有 turnId 的是尚未落盘的乐观行，排在最后。
  if (mode === "latest" && !overlaps) {
    // stampRoundTurnIds 已把每轮 user 的 turnId 传播到后续行；仍无 turnId 的
    // 只有乐观 user 行和它前面的孤儿行。孤儿行没有可见归属，丢弃。
    const older = base.filter((t) => t.turnId != null);
    // 尾部尚未落盘的行（乐观 user 行及其后已流出的 assistant/tool 行）整体
    // 保留在页面之后；只留 user 会把正在生成或刚生成的回复丢掉。
    const firstPending = base.findIndex((t) => t.turnId == null && t.role === "user");
    const tail = firstPending >= 0 ? base.slice(firstPending) : [];
    return { turns: [...older, ...incoming, ...tail], hasOlderPages: older.length > 0 };
  }

  // 页面与已有历史重叠：在第一处重叠轮的位置插入整页，之后的重叠轮全部丢弃。
  const firstMatch = base.findIndex(inPage);
  let newestBaseTurnId: string | undefined;
  for (let i = base.length - 1; i >= 0; i--) {
    const id = base[i]?.turnId;
    if (id) {
      newestBaseTurnId = id;
      break;
    }
  }
  const baseNewest = newestBaseTurnId ? base.filter((t) => t.turnId === newestBaseTurnId) : [];
  const pageNewest = newestBaseTurnId ? incoming.filter((t) => t.turnId === newestBaseTurnId) : [];
  // 页面投影的尾轮可能没有真实助手正文（interruptedReplyFor 占位、只剩 user 行、
  // 或 final_json 为空串的 slim assistant 行），而 runtime 刚生成的回复是完整的。
  // 此时若用页面版本整轮替换，会把最后一轮回复换没——这正是「最后一轮偶发不显示」
  // 的直接丢失点。判定对齐 chat-log-model 的真实助手行：有非空且非 Error: 的正文。
  const hasRealAssistant = (rows: ChatTurnDto[]): boolean =>
    rows.some(
      (t) => t.role === "assistant" && t.content.trim() !== "" && !t.content.startsWith("Error:"),
    );
  const keepBaseNewest = Boolean(
    newestBaseTurnId &&
      pageTurns.has(newestBaseTurnId) &&
      (baseNewest.length > pageNewest.length ||
        (hasRealAssistant(baseNewest) && !hasRealAssistant(pageNewest))),
  );
  const out: ChatTurnDto[] = [];
  let hasOlderPages = false;
  let inserted = false;
  // 页面缺失的本地行（例如首页读取时仍在 running、尚未落盘的被中止轮）暂存，
  // 不能直接追加到整页之后：它们在本地排在某个页面轮之前，就仍应排在它之前。
  let held: ChatTurnDto[] = [];
  const flushHeldBefore = (turnId: string) => {
    if (held.length === 0) return;
    const at = out.findIndex((row) => row.turnId === turnId);
    if (at < 0) out.push(...held);
    else out.splice(at, 0, ...held);
    held = [];
  };
  for (let i = 0; i < base.length; i++) {
    const t = base[i]!;
    if (inPage(t)) {
      if (inserted) flushHeldBefore(t.turnId!);
      if (!inserted) {
        if (keepBaseNewest) {
          // 首页可能已有更新的轮次，较完整的本地轮只能在原位置替换一次。
          let replaced = false;
          for (const row of incoming) {
            if (row.turnId !== newestBaseTurnId) {
              out.push(row);
            } else if (!replaced) {
              out.push(...baseNewest);
              replaced = true;
            }
          }
        } else {
          out.push(...incoming);
        }
        inserted = true;
      }
      continue;
    }
    if (mode === "latest" && i < firstMatch) {
      // 页面之前的行：有 turnId 的是已加载的更早页；没有 turnId 的可能是
      // 尚未盖章的上一轮。Stop 后首页若从当前轮才重叠，丢掉这些行会让上一轮消失。
      if (t.turnId) hasOlderPages = true;
      out.push(t);
      continue;
    }
    if (inserted) held.push(t);
    else out.push(t);
  }
  // 本地尾部比首页更新的行（乐观行、正在执行或刚被中止的轮）仍排在页面之后。
  out.push(...held);
  return { turns: out, hasOlderPages };
}

function emptyRuntime(): ChatSessionRuntime {
  return {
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
}

// ── Pure live-event helpers (operate on a LiveEvent[]) ────────────────────────

function pushThinkingFn(events: LiveEvent[], stage?: "decompose" | "react"): LiveEvent[] {
  return [...events, { kind: "thinking", id: newLiveEventId("think"), text: "", streaming: true, stage }];
}

function updateThinkingFn(events: LiveEvent[], text: string): LiveEvent[] {
  const out = events.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i]!.kind === "thinking") {
      const prev = out[i] as Extract<LiveEvent, { kind: "thinking" }>;
      out[i] = { kind: "thinking", id: prev.id, text, streaming: true, stage: prev.stage };
      return out;
    }
  }
  return [...out, { kind: "thinking", id: newLiveEventId("think"), text, streaming: true }];
}

export function sealThinkingFn(events: LiveEvent[]): LiveEvent[] {
  const out = events.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    const e = out[i]!;
    if (e.kind === "thinking" && e.streaming) {
      out[i] = { ...e, streaming: false };
      return out;
    }
  }
  return out;
}

export function upsertThinkingFn(events: LiveEvent[], text: string, stage?: "decompose" | "react"): LiveEvent[] {
  const out = events.slice();
  const last = out[out.length - 1];
  if (last?.kind === "thinking") {
    out[out.length - 1] = { kind: "thinking", id: last.id, text, streaming: true, stage: last.stage || stage };
    return out;
  }
  for (let i = out.length - 1; i >= 0; i--) {
    const e = out[i]!;
    if (e.kind === "text" && e.streaming) {
      out[i] = { ...e, streaming: false };
      break;
    }
  }
  out.push({ kind: "thinking", id: newLiveEventId("think"), text, streaming: true, stage });
  return out;
}

export function pushToolFn(events: LiveEvent[], tool: PendingTool): LiveEvent[] {
  return [...events, { kind: "tool", tool }];
}

function mergeTool(tool: PendingTool, patch: Partial<PendingTool>): PendingTool {
  const updated = { ...tool, ...patch };
  // 后到的空失败事件不能抹掉已经收到的真实详情。
  if (updated.status === "error" && !updated.output?.trim() && tool.output?.trim()) {
    updated.output = tool.output;
  }
  return updated;
}

export function updateToolFn(events: LiveEvent[], id: string, patch: Partial<PendingTool>): LiveEvent[] {
  return events.map((e) =>
    e.kind === "tool" && e.tool.id === id
      ? { ...e, tool: mergeTool(e.tool, patch) }
      : e,
  );
}

// ── Subagent group helpers ────────────────────────────────────────────────────

/** 若对应分组尚不存在则创建（空工具、运行中）。 */
export function ensureSubagentGroupFn(
  events: LiveEvent[],
  input: { id: string; agentType: string; task: string; input?: SubagentGroup["input"] },
): LiveEvent[] {
  if (events.some((e) => e.kind === "subagent" && e.group.id === input.id)) return events;
  return [
    ...events,
    {
      kind: "subagent",
      group: { id: input.id, agentType: input.agentType, task: input.task, input: input.input, tools: [], status: "running" },
    },
  ];
}

function mapSubagentGroup(
  events: LiveEvent[],
  id: string,
  map: (group: SubagentGroup) => SubagentGroup,
): LiveEvent[] {
  return events.map((e) =>
    e.kind === "subagent" && e.group.id === id ? { ...e, group: map(e.group) } : e,
  );
}

/** 向子智能体分组追加一个运行中的工具。 */
export function pushSubagentToolFn(
  events: LiveEvent[],
  groupId: string,
  tool: PendingTool,
): LiveEvent[] {
  return mapSubagentGroup(events, groupId, (group) => ({
    ...group,
    tools: [...group.tools, tool],
  }));
}

/** 更新子智能体分组内某个工具的状态/输出；工具失败时把分组标记为 error。 */
export function updateSubagentToolFn(
  events: LiveEvent[],
  groupId: string,
  toolId: string,
  patch: Partial<PendingTool>,
): LiveEvent[] {
  return mapSubagentGroup(events, groupId, (group) => {
    const tools = group.tools.map((tool) =>
      tool.id === toolId ? mergeTool(tool, patch) : tool,
    );
    // 不因单个工具失败把整组标 error：工具失败后 LLM 下一步会自行修正再调，
    // 组的终态改由 stage_done（节点成败）决定。
    return { ...group, tools };
  });
}

/** 设置子智能体分组的整体状态（阶段结束时收口），可附带节点报告。 */
export function setSubagentGroupStatusFn(
  events: LiveEvent[],
  groupId: string,
  status: SubagentGroup["status"],
  report?: string,
): LiveEvent[] {
  return mapSubagentGroup(events, groupId, (group) => ({
    ...group,
    status,
    ...(report !== undefined ? { report } : {}),
  }));
}

export function upsertTextFn(events: LiveEvent[], text: string): LiveEvent[] {
  const out = events.slice();
  const last = out[out.length - 1];
  if (last?.kind === "text") {
    out[out.length - 1] = { kind: "text", id: last.id, text, streaming: true };
    return out;
  }
  return [...out, { kind: "text", id: newLiveEventId("text"), text, streaming: true }];
}

export function sealTextFn(events: LiveEvent[]): LiveEvent[] {
  const out = events.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    const e = out[i]!;
    if (e.kind === "text" && e.streaming) {
      out[i] = { ...e, streaming: false };
      return out;
    }
  }
  return out;
}

function sealAllStreamingFn(events: LiveEvent[]): LiveEvent[] {
  return events.map((e) => {
    if (e.kind === "thinking") return { ...e, streaming: false };
    if (e.kind === "text") return { ...e, streaming: false };
    return e;
  });
}

const MAX_LIVE_EVENTS = 120;
const MAX_LIVE_TEXT = 64 * 1024;

function boundLiveEvent(event: LiveEvent): LiveEvent {
  if (event.kind === "thinking" || event.kind === "text") {
    return event.text.length > MAX_LIVE_TEXT
      ? { ...event, text: event.text.slice(-MAX_LIVE_TEXT) }
      : event;
  }
  return event;
}

function boundLiveEvents(events: LiveEvent[]): LiveEvent[] {
  const normalized = events.map(boundLiveEvent);
  if (normalized.length <= MAX_LIVE_EVENTS) return normalized;
  const keep = normalized.slice(-MAX_LIVE_EVENTS);
  // Keep the decomposition card even when the stream is truncated.
  const decomposition = normalized.find((event) => event.kind === "decompose");
  if (decomposition && !keep.some((event) => event.kind === "decompose")) {
    keep[0] = decomposition;
  }
  return keep;
}


export interface ChatState {
  // Focus-session view (mirrors bySession[activeSessionId])
  history: ChatTurnDto[];
  historyBeforeSeq: number | null;
  historyHasMore: boolean;
  historyLoading: boolean;
  sending: boolean;
  queuedMessages: QueuedMessageDto[];
  liveEvents: LiveEvent[];
  terminal: TerminalEntryDto[];
  liveStatus: string;
  errorAlert: AppError | null;
  taskRun: TaskRunSnapshot | null;
  dangerousConfirmations: DangerousCommandRequestDto[];
  askRequests: AskUserRequestDto[];
  currentStage: "decompose" | "react" | null;
  /** 等待中的 LLM 失败重试（焦点镜像）。 */
  llmRetry: LlmRetryState | null;
  /** 本次分解是否已提示失败，防止多条失败事件或关闭提示后重复弹出。 */
  decomposeFailureNotified: boolean;
  /** 与 bySession[focus].stopping/pendingDelete 同步的焦点镜像。 */
  stopping: boolean;
  stopFailed: boolean;
  pendingDelete: boolean;
  /** 焦点会话的已删除轮墓碑（镜像 bySession[activeSessionId]）。 */
  deletedTurnIds: string[];
  status: SessionStatus;

  // Per-session storage + focus pointer
  activeSessionId: string | null;
  bySession: Record<string, ChatSessionRuntime>;

  // Focus/session management
  setActiveSession: (id: string | null) => void;
  ensureSession: (id: string) => void;
  isSessionSending: (id: string) => boolean;
  /** Drop a session's runtime (e.g. after deletion). */
  dropSession: (id: string) => void;
  /**
   * Drop idle session runtimes to bound multi-session heap growth.
   * Always keeps `activeSessionId` and any ids in `keepIds`.
   * Sessions that are still sending / awaiting user input / queued are retained.
   */
  pruneIdleSessions: (keepIds?: string[]) => string[];
}

export interface ChatActions {
  setHistory: (turns: ChatTurnDto[] | ((prev: ChatTurnDto[]) => ChatTurnDto[]), sessionId?: string) => void;
  /** Remove every ChatTurn row belonging to one durable turn (user input + reply pair). */
  removeTurnFromHistory: (turnId: string, sessionId?: string) => void;
  prependHistory: (turns: ChatTurnDto[], beforeSeq: number | null, hasMore: boolean, sessionId?: string) => void;
  /** 用最近一页替换历史并重置分页游标（会话切换 / applyOpened 使用）。 */
  replaceHistoryPage: (turns: ChatTurnDto[], beforeSeq: number | null, hasMore: boolean, sessionId?: string) => void;
  setHistoryPageState: (patch: Partial<Pick<ChatSessionRuntime, "historyBeforeSeq" | "historyHasMore" | "historyLoading">>, sessionId?: string) => void;
  setSending: (v: boolean, sessionId?: string) => void;
  /** 标记「正在停止…」窗口：此窗口内允许删除尚无 turnId 的乐观用户行。 */
  setStopping: (v: boolean, sessionId?: string) => void;
  setStopFailed: (v: boolean, sessionId?: string) => void;
  /**
   * 用户在「正在停止…」窗口删除本轮：立即本地移除乐观用户行与已流出的
   * liveEvents，并挂起 pendingDelete，待 sendChat 返回后物理删除落盘轮。
   */
  discardInflightTurn: (sessionId?: string) => void;
  /** abort 收尾、落盘轮处理完毕后复位 pendingDelete。 */
  clearPendingDelete: (sessionId?: string) => void;
  /**
   * 记录已从界面移除、且已（或即将）从主进程物理删除的轮次 turnId。
   * 之后任何来源（sendChat 返回的 runtime 尾部、SQLite 分页首页）只要还
   * 带着这些轮，都在合并时丢弃，避免迟到的历史快照把已删轮带回来。
   */
  markTurnDeleted: (turnId: string, sessionId?: string) => void;
  setQueuedMessages: (msgs: QueuedMessageDto[], sessionId?: string) => void;

  setLiveEvents: (events: LiveEvent[] | ((prev: LiveEvent[]) => LiveEvent[]), sessionId?: string) => void;
  /** Apply multiple live-turn fields in one Zustand transaction. */
  patchLiveState: (patch: Partial<Pick<ChatSessionRuntime, "liveEvents" | "liveStatus" | "terminal" | "currentStage" | "llmRetry" | "decomposeFailureNotified" | "errorAlert" | "status">> | ((prev: ChatSessionRuntime) => Partial<Pick<ChatSessionRuntime, "liveEvents" | "liveStatus" | "terminal" | "currentStage" | "llmRetry" | "decomposeFailureNotified" | "errorAlert" | "status">>), sessionId?: string) => void;

  /** Append structured message from turn_complete event (阶段三). */
  pushStructuredMessage: (parts: MessagePart[], metadata: MessageMetadata, sessionId?: string) => void;

  /** Append the turn's task-decomposition snapshot to the live event stream. */
  pushDecompose: (decomposition: DecompositionSnapshot, sessionId?: string) => void;

  setTerminal: (entries: TerminalEntryDto[] | ((prev: TerminalEntryDto[]) => TerminalEntryDto[]), sessionId?: string) => void;

  setLiveStatus: (status: string, sessionId?: string) => void;
  setErrorAlert: (err: AppError | null, sessionId?: string) => void;
  /** Mirror latest task_run_state event into the session runtime. */
  setTaskRun: (snapshot: TaskRunSnapshot | null, sessionId?: string) => void;

  pushThinking: (sessionId?: string) => void;
  updateThinking: (text: string, sessionId?: string) => void;
  sealThinking: (sessionId?: string) => void;
  upsertThinking: (text: string, sessionId?: string) => void;

  pushTool: (tool: PendingTool, sessionId?: string) => void;
  updateTool: (id: string, patch: Partial<PendingTool>, sessionId?: string) => void;

  upsertText: (text: string, sessionId?: string) => void;
  sealText: (sessionId?: string) => void;

  resetTurnState: (sessionId?: string) => void;
  sealAllStreaming: (sessionId?: string) => void;
  clearAfterDone: (sessionId?: string) => void;

  // ── Dangerous-command confirmation (per-session) ──
  /** Enqueue a dangerous-command confirmation request for a session. */
  pushDangerousConfirmation: (request: DangerousCommandRequestDto, sessionId?: string) => void;
  /** Remove a confirmation request after the user responds. */
  removeDangerousConfirmation: (requestId: string, sessionId?: string) => void;
  /** Enqueue an ask_user prompt for a session. */
  pushAskRequest: (request: AskUserRequestDto, sessionId?: string) => void;
  /** Remove an ask_user prompt after the user answers. */
  removeAskRequest: (requestId: string, sessionId?: string) => void;

  // ── Sidebar status icon (per-session) ──
  /** Mark a session as completed (turn finished). Clears on next turn start. */
  markSessionCompleted: (sessionId?: string) => void;
  /** Mark a session as needing confirmation (dangerous command pending). */
  markSessionNeedsConfirmation: (sessionId?: string) => void;
  /** Clear a non-running status icon (user clicked completed/needs_confirmation). */
  clearSessionStatus: (sessionId?: string) => void;
  /** Read a session's status without subscribing (for sidebar imperative reads). */
  getSessionStatus: (id: string) => SessionStatus;
  /** Reset all sessions to a clean state on app startup. Clears stale
   * `running`/`needs_confirmation` statuses, `sending` flags, and pending
   * dangerous-command confirmations — a freshly opened app cannot have
   * in-flight turns. `completed`/`idle` statuses are preserved. */
  sanitizeAllSessionStatuses: () => void;
}

// ── Store implementation ──────────────────────────────────────────────────────

/** Read the target runtime for a mutator. */
function readRuntime(s: ChatState & ChatActions, sid?: string): ChatSessionRuntime {
  const id = sid ?? s.activeSessionId;
  if (!id || id === s.activeSessionId) {
    return {
      history: s.history,
      historyBeforeSeq: s.historyBeforeSeq,
      historyHasMore: s.historyHasMore,
      historyLoading: s.historyLoading,
      sending: s.sending,
      queuedMessages: s.queuedMessages,
      liveEvents: s.liveEvents,
      terminal: s.terminal,
      liveStatus: s.liveStatus,
      errorAlert: s.errorAlert,
      taskRun: s.taskRun,
      dangerousConfirmations: s.dangerousConfirmations,
      askRequests: s.askRequests,
      currentStage: s.currentStage,
      llmRetry: s.llmRetry,
      decomposeFailureNotified: s.decomposeFailureNotified,
      status: s.status,
      stopping: s.stopping,
      stopFailed: s.stopFailed,
      pendingDelete: s.pendingDelete,
      deletedTurnIds: s.deletedTurnIds,
    };
  }
  return s.bySession[id] ?? emptyRuntime();
}

/** Build the state patch for a runtime update. When targeting the focus session,
 * update both the view fields and bySession[focus]; otherwise only bySession[sid]. */
function applyRuntime(s: ChatState & ChatActions, sid: string | undefined, patch: Partial<ChatSessionRuntime>): Partial<ChatState & ChatActions> {
  const id = sid ?? s.activeSessionId;
  const boundedPatch = patch.liveEvents ? { ...patch, liveEvents: boundLiveEvents(patch.liveEvents) } : patch;
  if (!id || id === s.activeSessionId) {
    const bySession = s.activeSessionId
      ? { ...s.bySession, [s.activeSessionId]: { ...readRuntime(s, s.activeSessionId), ...boundedPatch } }
      : s.bySession;
    return { ...boundedPatch, bySession };
  }
  const existing = s.bySession[id] ?? emptyRuntime();
  return { bySession: { ...s.bySession, [id]: { ...existing, ...boundedPatch } } };
}

export const useChatStore = create<ChatState & ChatActions>()((set, get) => ({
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
  currentStage: null,
  llmRetry: null,
  decomposeFailureNotified: false,
  stopping: false,
  stopFailed: false,
  pendingDelete: false,
  deletedTurnIds: [],
  status: "idle",

  activeSessionId: null,
  bySession: {},

  setActiveSession: (id) =>
    set((s) => {
      if (s.activeSessionId === id) return {};
      if (!id) {
        const empty = emptyRuntime();
        return { activeSessionId: null, ...empty };
      }
      const existing = s.bySession[id];
      const rt = existing ?? emptyRuntime();
      return {
        activeSessionId: id,
        history: rt.history,
        historyBeforeSeq: rt.historyBeforeSeq,
        historyHasMore: rt.historyHasMore,
        historyLoading: rt.historyLoading,
        sending: rt.sending,
        queuedMessages: rt.queuedMessages,
        liveEvents: rt.liveEvents,
        terminal: rt.terminal,
        liveStatus: rt.liveStatus,
        errorAlert: rt.errorAlert,
        taskRun: rt.taskRun,
        dangerousConfirmations: rt.dangerousConfirmations,
        askRequests: rt.askRequests,
        currentStage: rt.currentStage,
        llmRetry: rt.llmRetry,
        decomposeFailureNotified: rt.decomposeFailureNotified,
        stopping: rt.stopping,
        stopFailed: rt.stopFailed,
        pendingDelete: rt.pendingDelete,
        deletedTurnIds: rt.deletedTurnIds,
        status: rt.status,
        bySession: existing ? s.bySession : { ...s.bySession, [id]: rt },
      };
    }),

  ensureSession: (id) =>
    set((s) => {
      if (s.bySession[id]) return {};
      return { bySession: { ...s.bySession, [id]: emptyRuntime() } };
    }),

  isSessionSending: (id) => {
    const s = get();
    if (id === s.activeSessionId) return s.sending;
    return s.bySession[id]?.sending ?? false;
  },

  dropSession: (id) =>
    set((s) => {
      const bySession = { ...s.bySession };
      delete bySession[id];
      return { bySession };
    }),

  pruneIdleSessions: (keepIds = []) => {
    const dropped: string[] = [];
    set((s) => {
      const keep = new Set(keepIds.filter(Boolean));
      if (s.activeSessionId) keep.add(s.activeSessionId);
      const bySession = { ...s.bySession };
      for (const [id, rt] of Object.entries(bySession)) {
        if (keep.has(id)) continue;
        // Keep sessions that still have in-flight work or pending user input.
        if (
          rt.sending ||
          rt.status === "running" ||
          rt.status === "needs_confirmation" ||
          (rt.queuedMessages?.length ?? 0) > 0 ||
          (rt.dangerousConfirmations?.length ?? 0) > 0 ||
          (rt.askRequests?.length ?? 0) > 0
        ) {
          continue;
        }
        delete bySession[id];
        dropped.push(id);
      }
      return { bySession };
    });
    return dropped;
  },

  setHistory: (turns, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      const history = typeof turns === "function" ? turns(rt.history) : turns;
      return applyRuntime(s, sid, { history: dedupeHistoryTurns(dropDeletedTurns(history, rt.deletedTurnIds)) });
    }),

  removeTurnFromHistory: (turnId, sid) =>
    set((s) => {
      if (!turnId) return {};
      const rt = readRuntime(s, sid);
      const deletedTurnIds = rt.deletedTurnIds.includes(turnId) ? rt.deletedTurnIds : [...rt.deletedTurnIds, turnId];
      // Only the user row carries turnId; its assistant/tool rows follow up
      // to the next user row. Remove by that round boundary.
      const start = rt.history.findIndex((h) => h.role === "user" && h.turnId === turnId);
      if (start < 0) return applyRuntime(s, sid, { deletedTurnIds });
      let end = start + 1;
      while (end < rt.history.length && rt.history[end]!.role !== "user") end++;
      // 用户手动中止后追加的中断标记是 user 角色的合成行，紧跟在本轮
      // 助理回复之后、属于同一轮次，随轮次一起移除（与 core deleteTurnPair 一致）。
      while (end < rt.history.length && rt.history[end]?.metadata?.source === "interrupt_marker") end++;
      const history = [...rt.history.slice(0, start), ...rt.history.slice(end)];
      // 删除空闲状态下的最新轮时，整套实时状态都属于已结束回合。
      const removedLatestCompletedTurn = end === rt.history.length && !rt.sending;
      if (removedLatestCompletedTurn) {
        return applyRuntime(s, sid, { history, deletedTurnIds, liveEvents: [], taskRun: null });
      }
      // 中止回合的分解结果可能只存在于实时事件；若剩余历史没有分解卡，清掉残留卡片。
      const remainingHasDecomposition = history.some((h) => h.taskDecomposition);
      const liveEvents = remainingHasDecomposition
        ? rt.liveEvents
        : rt.liveEvents.filter((e) => e.kind !== "decompose");
      return applyRuntime(s, sid, { history, deletedTurnIds, liveEvents });
    }),

  /**
   * 把「加载更早」拿到的一页合并进历史：分页单位是轮，同一轮的行共享
   * turnId；当前历史里已有同一轮（history 来自 runtime 尾部或被
   * applyChatResult 重写过）时按 turnId 整轮去重，再把页面放到最前。
   * 旧实现是纯 prepend + `role:id:content` 去重，页面与已有历史重叠时
   * 同一轮会因投影差异被复制一份塞到顶部，造成重复/错位。
   */
  prependHistory: (turns, beforeSeq, hasMore, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      return applyRuntime(s, sid, {
        history: mergeHistoryPage(rt.history, turns, "older", rt.deletedTurnIds).turns,
        historyBeforeSeq: beforeSeq,
        historyHasMore: hasMore,
        historyLoading: false,
      });
    }),

  /**
   * 用首页（最近 N 轮）替换当前历史并重置游标。会话切换 / applyOpened
   * 走这里，保证 history 与 historyBeforeSeq 始终同源；已经加载的更早页
   * 保留在前，正在执行或尚未落盘的行保留在后。
   */
  replaceHistoryPage: (turns, beforeSeq, hasMore, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      const merged = mergeHistoryPage(rt.history, turns, "latest", rt.deletedTurnIds);
      const keepOlderCursor = merged.hasOlderPages && rt.historyBeforeSeq != null && beforeSeq != null
        && rt.historyBeforeSeq < beforeSeq;
      return applyRuntime(s, sid, {
        history: merged.turns,
        historyBeforeSeq: keepOlderCursor ? rt.historyBeforeSeq : beforeSeq,
        historyHasMore: keepOlderCursor ? rt.historyHasMore : hasMore,
        historyLoading: false,
      });
    }),

  setHistoryPageState: (patch, sid) => set((s) => applyRuntime(s, sid, patch)),

  setSending: (sending, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      const patch: Partial<ChatSessionRuntime> = { sending };
      if (sending) {
        // Starting a new turn clears any stale completed/needs_confirmation icon.
        patch.status = "running";
      } else if (rt.status === "running" || rt.status === "needs_confirmation") {
        // Turn finished: correct a stale "running" icon (e.g. done event never
        // arrived) or a lingering "needs_confirmation" badge from an unhandled
        // dangerous-command prompt. Now that sending flips to false, show the
        // completed icon and drop any stale confirmations.
        patch.status = "completed";
        if (rt.dangerousConfirmations.length > 0) {
          patch.dangerousConfirmations = [];
        }
        if (rt.askRequests.length > 0) {
          patch.askRequests = rt.askRequests.filter((request) => request.afterTurn);
        }
      }
      return applyRuntime(s, sid, patch);
    }),
  setStopping: (stopping, sid) => set((s) => applyRuntime(s, sid, { stopping })),
  setStopFailed: (stopFailed, sid) => set((s) => applyRuntime(s, sid, { stopFailed })),

  discardInflightTurn: (sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      // 定位本轮乐观用户行：最后一条尚无 turnId 的 user（停止窗口里它还没
      // 被持久化行替换）。从该行起的尾部都属于本轮，一并本地移除。
      let start = -1;
      for (let i = rt.history.length - 1; i >= 0; i--) {
        const h = rt.history[i]!;
        if (h.role === "user" && !h.turnId) {
          start = i;
          break;
        }
      }
      const history = start >= 0 ? rt.history.slice(0, start) : rt.history;
      // 立即清除乐观输入和已流出的内容，但等所属 IPC 收尾后再恢复发送按钮；
      // 同时挂起 pendingDelete —— 待 sendChat 返回拿到持久化 turnId 后再
      // 由 applyChatResult 物理删除已落盘的 cancelled 轮，保证刷新无残留。
      return applyRuntime(s, sid, {
        history,
        liveEvents: [],
        liveStatus: "",
        stopping: true,
        pendingDelete: true,
      });
    }),

  clearPendingDelete: (sid) =>
    set((s) => applyRuntime(s, sid, { pendingDelete: false, stopping: false, stopFailed: false })),

  markTurnDeleted: (turnId, sid) =>
    set((s) => {
      if (!turnId) return {};
      const rt = readRuntime(s, sid);
      if (rt.deletedTurnIds.includes(turnId)) return {};
      return applyRuntime(s, sid, { deletedTurnIds: [...rt.deletedTurnIds, turnId] });
    }),

  setQueuedMessages: (queuedMessages, sid) => set((s) => applyRuntime(s, sid, { queuedMessages })),

  setLiveEvents: (events, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      const liveEvents = typeof events === "function" ? events(rt.liveEvents) : events;
      return applyRuntime(s, sid, { liveEvents });
    }),

  patchLiveState: (patch, sid) => set((s) => {
    const next = typeof patch === "function" ? patch(readRuntime(s, sid)) : patch;
    return applyRuntime(s, sid, next);
  }),

  pushStructuredMessage: (parts, metadata, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      return applyRuntime(s, sid, {
        liveEvents: [...rt.liveEvents, { kind: "structured", id: newLiveEventId("structured"), parts, metadata }],
      });
    }),

  pushDecompose: (decomposition, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      // Replace any existing decomposition so only one card is shown at a time.
      const withoutOld = rt.liveEvents.filter((e) => e.kind !== "decompose");
      return applyRuntime(s, sid, {
        liveEvents: [...withoutOld, { kind: "decompose", id: newLiveEventId("decompose"), decomposition }],
      });
    }),

  setTerminal: (entries, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      const terminal = typeof entries === "function" ? entries(rt.terminal) : entries;
      return applyRuntime(s, sid, { terminal });
    }),

  setLiveStatus: (liveStatus, sid) => set((s) => applyRuntime(s, sid, { liveStatus })),
  setErrorAlert: (errorAlert, sid) => set((s) => applyRuntime(s, sid, { errorAlert })),
  setTaskRun: (taskRun, sid) => set((s) => applyRuntime(s, sid, { taskRun })),

  // ── Thinking ──

  pushThinking: (sid) =>
    set((s) => applyRuntime(s, sid, { liveEvents: pushThinkingFn(readRuntime(s, sid).liveEvents) })),

  updateThinking: (text, sid) =>
    set((s) => applyRuntime(s, sid, { liveEvents: updateThinkingFn(readRuntime(s, sid).liveEvents, text) })),

  sealThinking: (sid) =>
    set((s) => applyRuntime(s, sid, { liveEvents: sealThinkingFn(readRuntime(s, sid).liveEvents) })),

  upsertThinking: (text, sid) =>
    set((s) => applyRuntime(s, sid, { liveEvents: upsertThinkingFn(readRuntime(s, sid).liveEvents, text) })),

  // ── Tool ──

  pushTool: (tool, sid) =>
    set((s) => applyRuntime(s, sid, { liveEvents: pushToolFn(readRuntime(s, sid).liveEvents, tool) })),

  updateTool: (id, patch, sid) =>
    set((s) => applyRuntime(s, sid, { liveEvents: updateToolFn(readRuntime(s, sid).liveEvents, id, patch) })),

  // ── Text ──

  upsertText: (text, sid) =>
    set((s) => applyRuntime(s, sid, { liveEvents: upsertTextFn(readRuntime(s, sid).liveEvents, text) })),

  sealText: (sid) =>
    set((s) => applyRuntime(s, sid, { liveEvents: sealTextFn(readRuntime(s, sid).liveEvents) })),

  // ── Lifecycle ──

  resetTurnState: (sid) =>
    set((s) => {
      // 新一轮开始时必须清空实时事件（含上一轮的分解卡片）：旧分解只是历史，
      // 留着会在新分解到达前冒充当前轮结果。历史分解由 history 出块。
      return applyRuntime(s, sid, { liveEvents: [], liveStatus: "", errorAlert: null, taskRun: null, llmRetry: null });
    }),

  sealAllStreaming: (sid) =>
    set((s) => applyRuntime(s, sid, { liveEvents: sealAllStreamingFn(readRuntime(s, sid).liveEvents), liveStatus: "", llmRetry: null })),

  clearAfterDone: (sid) => {
    get().sealAllStreaming(sid);
  },

  // ── Dangerous-command confirmation (per-session) ──

  pushDangerousConfirmation: (request, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      return applyRuntime(s, sid, {
        dangerousConfirmations: [...rt.dangerousConfirmations, request],
      });
    }),

  removeDangerousConfirmation: (requestId, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      const dangerousConfirmations = rt.dangerousConfirmations.filter((r) => r.requestId !== requestId);
      // If no more confirmations remain and the session isn't running, revert
      // the sidebar icon to completed (the turn finished but was awaiting user
      // input). If still running, stay in needs_confirmation.
      const status: SessionStatus =
        dangerousConfirmations.length === 0
          ? rt.sending ? "running" : "completed"
          : "needs_confirmation";
      return applyRuntime(s, sid, { dangerousConfirmations, status });
    }),

  // ── ask_user prompts (per-session) ──

  pushAskRequest: (request, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      return applyRuntime(s, sid, {
        askRequests: [...rt.askRequests, request],
      });
    }),

  removeAskRequest: (requestId, sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      const askRequests = rt.askRequests.filter((r) => r.requestId !== requestId);
      return applyRuntime(s, sid, { askRequests });
    }),

  // ── Sidebar status icon (per-session) ──

  markSessionCompleted: (sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      // turn_complete 经主进程缓冲，可能晚于下一轮开始才到达；spec 批量执行时
      // 也会在任务之间到达。此时 sending 仍为 true 说明会话还在执行，必须保持
      // running，否则侧栏与项目列表的运行中图标会在执行期间消失。running 由
      // setSending(false) 收口为 completed（所有发起路径都在 finally 里收尾）。
      const stillSending = rt.sending;
      const patch: Partial<ChatSessionRuntime> = {
        status: stillSending ? "running" : "completed",
        llmRetry: null,
      };
      // 仍在执行时只保留状态图标，下面的清理照常进行。
      // Any still-pending dangerous-command confirmations are now stale (the
      // main process auto-rejects them on timeout/turn end), so clear them.
      if (rt.dangerousConfirmations.length > 0) {
        patch.dangerousConfirmations = [];
      }
      if (rt.askRequests.length > 0) {
        patch.askRequests = rt.askRequests.filter((request) => request.afterTurn);
      }
      return applyRuntime(s, sid, patch);
    }),

  markSessionNeedsConfirmation: (sid) =>
    set((s) => applyRuntime(s, sid, { status: "needs_confirmation" })),

  clearSessionStatus: (sid) =>
    set((s) => {
      const rt = readRuntime(s, sid);
      // Only clear non-running statuses; running is managed by setSending.
      if (rt.status === "running") return {};
      return applyRuntime(s, sid, { status: rt.sending ? "running" : "idle" });
    }),

  getSessionStatus: (id) => {
    const s = get();
    if (id === s.activeSessionId) return s.status;
    return s.bySession[id]?.status ?? "idle";
  },

  sanitizeAllSessionStatuses: () =>
    set((s) => {
      let changed = false;
      const bySession: Record<string, ChatSessionRuntime> = {};
      for (const [id, rt] of Object.entries(s.bySession)) {
        if (rt.status === "running" || rt.status === "needs_confirmation" || rt.sending || rt.dangerousConfirmations.length > 0 || rt.askRequests.length > 0) {
          changed = true;
          bySession[id] = {
            ...rt,
            status: "idle",
            sending: false,
            dangerousConfirmations: [],
            askRequests: [],
          };
        } else {
          bySession[id] = rt;
        }
      }
      if (!changed) return {};
      // Also sanitize the focus-session view fields if they were stale.
      const focusId = s.activeSessionId;
      const focus = focusId ? bySession[focusId] : undefined;
      return {
        bySession,
        ...(focus ? { status: focus.status, sending: focus.sending, dangerousConfirmations: focus.dangerousConfirmations, askRequests: focus.askRequests } : {}),
      };
    }),
}));
