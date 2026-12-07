import Database from "better-sqlite3";
import { mkdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TaskDecompositionDto } from "@owncoder/shared";
import type { ChatTurn } from "./harness/loop/types.ts";
import type { TurnRoundRecord } from "./turn-rounds.ts";

export type ConversationTurnStatus = "running" | "completed" | "cancelled" | "failed" | "interrupted";

export interface ConversationTurn {
  turnId: string;
  turnSeq: number;
  status: ConversationTurnStatus;
  startedAt: string;
  completedAt?: string;
  user?: ChatTurn;
  /** 新增字段；旧会话没有对应事件时统一返回 null。 */
  taskDecomposition: unknown | null;
  /** 新增字段；旧会话没有对应事件时统一返回 null。 */
  report: unknown | null;
  events: Array<{ seq: number; roundSeq?: number; eventType?: string; payload?: unknown; at: string }>;
  final?: unknown;
}

export interface TurnPage {
  turns: ConversationTurn[];
  beforeSeq: number | null;
  hasMore: boolean;
}

const STORE_DIR = ".owncoder/sessions";
const connections = new Map<string, Database.Database>();
const locks = new Map<string, Promise<unknown>>();

/** Keep final_json bounded. Older builds stored the entire AgentLoopResult.history
 * (full-session transcript + tool payloads) and single turns grew past 300MB. */
// Durable transcripts retain complete content; pagination limits rows, not payloads.

function slimChatTurn(turn: unknown): ChatTurn | null {
  if (!turn || typeof turn !== "object") return null;
  const row = turn as Partial<ChatTurn> & { content?: unknown; role?: unknown };
  if (
    row.role !== "user" &&
    row.role !== "assistant" &&
    row.role !== "tool" &&
    row.role !== "system"
  ) {
    return null;
  }
  if (typeof row.content !== "string") return null;
  const slim: ChatTurn = {
    role: row.role,
    content: row.content,
  };
  if (typeof row.id === "string") slim.id = row.id;
  if (typeof row.turnId === "string") slim.turnId = row.turnId;
  if (typeof row.toolName === "string") slim.toolName = row.toolName;
  if (row.toolArgs && typeof row.toolArgs === "object" && !Array.isArray(row.toolArgs)) {
    slim.toolArgs = row.toolArgs;
  }
  if (typeof row.ok === "boolean") slim.ok = row.ok;
  if (Array.isArray(row.attachments) && row.attachments.length) {
    const attachments = row.attachments.filter((item): item is NonNullable<ChatTurn["attachments"]>[number] =>
      !!item &&
      typeof item === "object" &&
      typeof item.name === "string" &&
      typeof item.mimeType === "string" &&
      typeof item.url === "string",
    );
    if (attachments.length) slim.attachments = attachments;
  }
  return slim;
}

/**
 * Persist only UI-relevant turn completion data.
 * Never store the full in-memory session history — events already capture the
 * tool timeline, and session JSON keeps the bounded runtime transcript.
 */
export function slimTurnFinal(result: unknown): unknown {
  if (result == null) return result;
  if (typeof result !== "object") return result;

  const row = result as Record<string, unknown>;
  // 成功轮的 AgentLoopResult 也会恒带 aborted: false / error: ""（ReAct
  // 收尾总是 stamp 这两个字段）。只有真正的错误或中止才走错误存根，
  // 否则成功轮的 assistant 回复会被整个丢弃，界面看不到 LLM 的回答。
  const hasError = row.error !== undefined && row.error !== null && row.error !== "";
  const wasAborted = row.aborted === true;
  if (hasError || wasAborted) {
    return {
      error: typeof row.error === "string" ? row.error : String(row.error ?? ""),
      aborted: wasAborted,
    };
  }

  if (row.role === "assistant" && typeof row.content === "string") {
    return slimChatTurn(row);
  }

  // Keep the final assistant text; the timeline and complete tool outputs live in events.
  let assistantText =
    typeof row.assistantText === "string" ? row.assistantText : "";
  if (!assistantText && Array.isArray(row.history)) {
    // result.history is the whole session transcript, not just this turn.
    // Scope the fallback to the current user boundary so an empty turn cannot
    // inherit the previous turn's assistant message (same guard as the legacy
    // read path in projectConversationTurns).
    const history = row.history;
    let anchor = -1;
    for (let i = history.length - 1; i >= 0; i--) {
      const item = slimChatTurn(history[i]);
      if (item?.role === "user") {
        anchor = i;
        break;
      }
    }
    for (let i = history.length - 1; i > anchor; i--) {
      const item = slimChatTurn(history[i]);
      if (item?.role === "assistant" && item.content.trim()) {
        assistantText = item.content;
        break;
      }
    }
  }

  const slim: Record<string, unknown> = {
    role: "assistant",
    content: assistantText,
  };
  if (row.documentWorkflow !== undefined) slim.documentWorkflow = row.documentWorkflow;
  if (row.presentChanges !== undefined) slim.presentChanges = row.presentChanges;
  if (row.taskRunState !== undefined) slim.taskRunState = row.taskRunState;
  if (row.successRejected !== undefined) slim.successRejected = row.successRejected;
  return slim;
}

function finalJsonSelectExpr(): string {
  // Return legacy payloads intact too.
  return "final_json";
}

/** One-shot repair for databases written before final_json was bounded. */
export function sanitizeOversizedFinalJson(root: string, sessionId: string): number {
  const path = conversationStorePath(root, sessionId);
  const existing = connections.get(path);
  // Skip if database doesn't exist yet or connection isn't initialized - no legacy data to repair
  if (!existing) {
    const fs = require("fs");
    if (!fs.existsSync(path)) return 0;
  }
  const db = existing ?? new Database(path);
  try {
    // Check if turns table exists before attempting UPDATE
    const tableExists = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='turns'`
    ).get();
    if (!tableExists) return 0;

    // Legacy payloads must remain intact; nothing needs sanitizing.
    return 0;
  } finally {
    if (!existing) db.close();
  }
}


/**
 * Bound a single durable turn-event payload before it hits SQLite.
 * Peer persistence pattern: persist tool call metadata, not tool
 * result bodies. Keeps ids/names/ok for UI reconstruction; drops outputs /
 * terminal streams that can balloon the conversation DB.
 */
export function slimDurableEvent(event: unknown): unknown {
  if (event == null || typeof event !== "object") return event;
  // Persist the original payload so reloaded turns retain full tool results and metadata.
  return event;
}

function eventPayloadSelectExpr(): string {
  return "payload_json";
}

/** One-shot repair for oversized event rows written before durable slimming. */
export function sanitizeOversizedEventPayloads(root: string, sessionId: string): number {
  const path = conversationStorePath(root, sessionId);
  const existing = connections.get(path);
  // Skip if database doesn't exist yet or connection isn't initialized - no legacy data to repair
  if (!existing) {
    const fs = require("fs");
    if (!fs.existsSync(path)) return 0;
  }
  const db = existing ?? new Database(path);
  try {
    // Check if events table exists before attempting UPDATE
    const tableExists = db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='events'`
    ).get();
    if (!tableExists) return 0;

    // Keep existing event payloads unchanged.
    return 0;
  } finally {
    if (!existing) db.close();
  }
}

export function conversationStorePath(workspaceRoot: string, sessionId: string): string {
  if (!sessionId || /[\\/]/.test(sessionId) || sessionId.includes("..")) {
    throw new Error(`Invalid session id: ${sessionId}`);
  }
  return join(resolve(workspaceRoot, STORE_DIR), `${sessionId}.conversation.sqlite`);
}

function lockKey(root: string, sid: string): string {
  return conversationStorePath(root, sid);
}

function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  locks.set(key, next.then(() => undefined, () => undefined));
  return next;
}

async function dbFor(root: string, sid: string): Promise<Database.Database> {
  const path = conversationStorePath(root, sid);
  const existing = connections.get(path);
  if (existing) return existing;
  await mkdir(resolve(root, STORE_DIR), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS turns (
      turn_id TEXT PRIMARY KEY,
      turn_seq INTEGER NOT NULL UNIQUE,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      user_json TEXT,
      final_json TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
      round_seq INTEGER,
      event_type TEXT,
      payload_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_turns_seq ON turns(turn_seq DESC);
    CREATE INDEX IF NOT EXISTS idx_events_turn ON events(turn_id, event_seq);
  `);
  connections.set(path, db);
  return db;
}

function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}
function parse(value: string | null | undefined): unknown {
  if (value == null) return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}
function makeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function loadTurns(db: Database.Database, rows: Array<{ turn_id: string; turn_seq: number; status: ConversationTurnStatus; started_at: string; completed_at: string | null; user_json: string | null; final_json: string | null }>): ConversationTurn[] {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.turn_id);
  const placeholders = ids.map(() => "?").join(",");
  const eventRows = db.prepare(
    `SELECT event_seq, turn_id, round_seq, event_type, ${eventPayloadSelectExpr()}, created_at FROM events WHERE turn_id IN (${placeholders}) ORDER BY event_seq`,
  ).all(...ids) as Array<{ event_seq: number; turn_id: string; round_seq: number | null; event_type: string | null; payload_json: string | null; created_at: string }>;
  const events = new Map<string, ConversationTurn["events"]>();
  for (const row of eventRows) {
    const list = events.get(row.turn_id) ?? [];
    list.push({ seq: row.event_seq, roundSeq: row.round_seq ?? undefined, eventType: row.event_type ?? undefined, payload: parse(row.payload_json), at: row.created_at });
    events.set(row.turn_id, list);
  }
  return rows.map((row) => {
    const turnEvents = events.get(row.turn_id) ?? [];
    const taskDecomposition = turnEvents.find((event) =>
      event.eventType === "task_decomposition" || event.eventType === "taskDecomposition",
    )?.payload ?? null;
    const report = turnEvents.find((event) =>
      event.eventType === "report" || event.eventType === "task_report" || event.eventType === "final_result",
    )?.payload ?? null;
    return {
      turnId: row.turn_id,
      turnSeq: row.turn_seq,
      status: row.status,
      startedAt: row.started_at,
      completedAt: row.completed_at ?? undefined,
      user: parse(row.user_json) as ChatTurn | undefined,
      taskDecomposition,
      report,
      events: turnEvents,
      final: parse(row.final_json),
    };
  });
}

export async function beginTurn(root: string, sessionId: string, user: ChatTurn | string, turnId?: string): Promise<{ turnId: string; turnSeq: number }> {
  return serial(lockKey(root, sessionId), async () => {
    const db = await dbFor(root, sessionId);
    const id = turnId ?? makeId();
    const now = new Date().toISOString();
    const turnSeq = (db.prepare("SELECT COALESCE(MAX(turn_seq), 0) + 1 AS next FROM turns").get() as { next: number }).next;
    const userPayload =
      typeof user === "string"
        ? { role: "user" as const, content: user }
        : slimChatTurn(user) ?? { role: "user" as const, content: String((user as { content?: unknown }).content ?? "") };
    db.prepare("INSERT INTO turns(turn_id, turn_seq, status, started_at, user_json) VALUES (?, ?, 'running', ?, ?)").run(id, turnSeq, now, json(userPayload));
    return { turnId: id, turnSeq };
  });
}

export async function appendTurnEvent(root: string, sessionId: string, turnId: string, event: unknown, options?: { eventType?: string; roundSeq?: number }): Promise<number> {
  return serial(lockKey(root, sessionId), async () => {
    const db = await dbFor(root, sessionId);
    const result = db.prepare("INSERT INTO events(turn_id, round_seq, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)").run(
      turnId,
      options?.roundSeq ?? null,
      options?.eventType ?? null,
      json(slimDurableEvent(event)),
      new Date().toISOString(),
    );
    return Number(result.lastInsertRowid);
  });
}

export async function completeTurn(root: string, sessionId: string, turnId: string, result?: unknown, status: ConversationTurnStatus = "completed"): Promise<void> {
  return serial(lockKey(root, sessionId), async () => {
    const db = await dbFor(root, sessionId);
    const now = new Date().toISOString();
    db.prepare("UPDATE turns SET status = ?, completed_at = ?, final_json = ? WHERE turn_id = ?").run(
      status,
      now,
      json(slimTurnFinal(result)),
      turnId,
    );
  });
}

/** 中断轮占位回复：区分于 LLM 真实输出，仅用于界面标记。 */
const INTERRUPTED_REPLY = "[本轮执行被中断，未正常结束]";

function interruptedReplyFor(status: ConversationTurnStatus): string {
  if (status === "cancelled") return "[本轮已被用户中止，未生成回复]";
  if (status === "failed") return "[本轮执行失败，未生成回复]";
  return INTERRUPTED_REPLY;
}

/**
 * 清扫从未走到 completeTurn 的 running 轮（应用退出/崩溃/中断路径异常）。
 * 分页查询的 `status <> 'running'` 会把这类行永久隐藏——用户消息和工具过程
 * 全部不可见。清扫把它们转为 interrupted 终态并补一条占位回复，让界面能显示
 * 出这一轮。调用方必须保证该会话当前没有活跃执行（否则会误伤在跑的轮）。
 */
export async function sweepInterruptedTurns(root: string, sessionId: string): Promise<number> {
  return serial(lockKey(root, sessionId), async () => {
    const db = await dbFor(root, sessionId);
    const now = new Date().toISOString();
    const result = db
      .prepare(
        "UPDATE turns SET status = 'interrupted', completed_at = ?, final_json = COALESCE(final_json, ?) WHERE status = 'running'",
      )
      .run(now, json({ role: "assistant", content: INTERRUPTED_REPLY }));
    return Number(result.changes);
  });
}

export async function loadRecentTurns(root: string, sessionId: string, limit = 10): Promise<TurnPage> {
  return serial(lockKey(root, sessionId), async () => {
    const db = await dbFor(root, sessionId);
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
    const rows = db.prepare(
      `SELECT turn_id, turn_seq, status, started_at, completed_at, user_json, ${finalJsonSelectExpr()} FROM turns WHERE status <> 'running' ORDER BY turn_seq DESC LIMIT ?`,
    ).all(safeLimit) as Array<{ turn_id: string; turn_seq: number; status: ConversationTurnStatus; started_at: string; completed_at: string | null; user_json: string | null; final_json: string | null }>;
    rows.reverse();
    const turns = loadTurns(db, rows);
    const beforeSeq = turns[0]?.turnSeq ?? null;
    const hasMore = beforeSeq != null && Boolean(db.prepare("SELECT 1 FROM turns WHERE status <> 'running' AND turn_seq < ? LIMIT 1").get(beforeSeq));
    return { turns, beforeSeq, hasMore };
  });
}

export async function loadOlderTurns(root: string, sessionId: string, beforeSeq: number, limit = 10): Promise<TurnPage> {
  return serial(lockKey(root, sessionId), async () => {
    const db = await dbFor(root, sessionId);
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
    const rows = db.prepare(
      `SELECT turn_id, turn_seq, status, started_at, completed_at, user_json, ${finalJsonSelectExpr()} FROM turns WHERE status <> 'running' AND turn_seq < ? ORDER BY turn_seq DESC LIMIT ?`,
    ).all(beforeSeq, safeLimit) as Array<{ turn_id: string; turn_seq: number; status: ConversationTurnStatus; started_at: string; completed_at: string | null; user_json: string | null; final_json: string | null }>;
    rows.reverse();
    const turns = loadTurns(db, rows);
    const nextBeforeSeq = turns[0]?.turnSeq ?? null;
    const hasMore = nextBeforeSeq != null && Boolean(db.prepare("SELECT 1 FROM turns WHERE status <> 'running' AND turn_seq < ? LIMIT 1").get(nextBeforeSeq));
    return { turns, beforeSeq: nextBeforeSeq, hasMore };
  });
}

export async function loadTurn(root: string, sessionId: string, turnId: string): Promise<ConversationTurn | null> {
  return serial(lockKey(root, sessionId), async () => {
    const db = await dbFor(root, sessionId);
    const row = db.prepare(
      `SELECT turn_id, turn_seq, status, started_at, completed_at, user_json, ${finalJsonSelectExpr()} FROM turns WHERE turn_id = ?`,
    ).get(turnId) as { turn_id: string; turn_seq: number; status: ConversationTurnStatus; started_at: string; completed_at: string | null; user_json: string | null; final_json: string | null } | undefined;
    return row ? loadTurns(db, [row])[0] ?? null : null;
  });
}

/**
 * Delete one complete turn (user input + assistant reply + tool events).
 * Returns true when a turn row was removed. Events are removed explicitly so
 * the operation does not rely on the per-connection foreign_keys pragma.
 */
export async function deleteTurn(root: string, sessionId: string, turnId: string): Promise<boolean> {
  return serial(lockKey(root, sessionId), async () => {
    const db = await dbFor(root, sessionId);
    const tx = db.transaction(() => {
      db.prepare("DELETE FROM events WHERE turn_id = ?").run(turnId);
      const info = db.prepare("DELETE FROM turns WHERE turn_id = ?").run(turnId);
      return info.changes > 0;
    });
    return tx();
  });
}

/**
 * Flatten durable conversation turns into UI ChatTurn rows.
 * Dedupes user/assistant copies *within one turn* that can appear both as
 * turn.user and as legacy_message / final.history payloads. Does not collapse
 * identical messages across different turns (user may send "hello" twice).
 *
 * Live tool calls are persisted as TurnEvent payloads (`tool_start` /
 * `tool_end`), not as `{ role: "tool" }` rows. Reconstruct those into ChatTurn
 * tool rows so session switch / history-page restore still shows the full
 * execution process (not only the final assistant text).
 */
/** 把落盘的 task_decomposition 事件 payload 规整为 DTO；旧数据缺字段时兜底。 */
function toTaskDecomposition(value: unknown): TaskDecompositionDto | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as Partial<TaskDecompositionDto>;
  if (typeof row.intent !== "string" || !Array.isArray(row.tasks)) return undefined;
  return {
    intent: row.intent,
    userConstraints: Array.isArray(row.userConstraints) ? row.userConstraints : [],
    tasks: row.tasks,
    relevantHistory: typeof row.relevantHistory === "string" ? row.relevantHistory : "",
    fallback: row.fallback === true,
  };
}

export function projectConversationTurns(turns: ConversationTurn[]): ChatTurn[] {
  const projected: ChatTurn[] = [];
  for (const turn of turns) {
    const local: ChatTurn[] = [];
    const pushUnique = (raw: ChatTurn) => {
      // Stamp the owning durable turn id so the UI can delete the whole
      // user-input + reply pair in one operation.
      const item: ChatTurn = raw.turnId ? raw : { ...raw, turnId: turn.turnId };
      if (item.role === "user" || item.role === "assistant") {
        const dup = local.some(
          (h) =>
            h.role === item.role &&
            h.content === item.content &&
            (h.id && item.id ? h.id === item.id : true),
        );
        if (dup) return;
      }
      if (item.role === "tool" && item.id) {
        const dup = local.some((h) => h.role === "tool" && h.id === item.id);
        if (dup) return;
      }
      local.push(item);
    };
    if (
      turn.user &&
      typeof turn.user.content === "string" &&
      (turn.user.role === "user" ||
        turn.user.role === "assistant" ||
        turn.user.role === "tool" ||
        turn.user.role === "system")
    ) {
      pushUnique({ ...turn.user });
    }

    const pendingTools = new Map<string, { name: string; args: Record<string, unknown> }>();
    for (const event of turn.events) {
      const payload = event.payload as
        | (Partial<ChatTurn> & {
            type?: string;
            id?: string;
            name?: string;
            args?: Record<string, unknown>;
            output?: string;
            ok?: boolean;
          })
        | undefined;
      if (!payload || typeof payload !== "object") continue;

      if (payload.type === "tool_start" && typeof payload.id === "string") {
        // 子智能体镜像工具不进入历史回放（见 tool_end 的同样分支）。
        const subagent = (payload as { subagent?: unknown }).subagent;
        if (subagent && typeof subagent === "object") continue;
        pendingTools.set(payload.id, {
          name: typeof payload.name === "string" ? payload.name : "unknown",
          args:
            payload.args && typeof payload.args === "object" && !Array.isArray(payload.args)
              ? (payload.args as Record<string, unknown>)
              : {},
        });
        continue;
      }
      if (payload.type === "tool_end" && typeof payload.id === "string") {
        // 子智能体镜像的工具只是实时执行状态，最终结论已在 assistant 回复中；
        // 历史回放不再把它们重建为普通工具行，避免与主流程工具混在执行过程里。
        const subagent = (payload as { subagent?: unknown }).subagent;
        if (subagent && typeof subagent === "object") {
          pendingTools.delete(payload.id);
          continue;
        }
        const start = pendingTools.get(payload.id);
        const toolName =
          (typeof payload.name === "string" && payload.name) ||
          start?.name ||
          "unknown";
        // New writes omit tool bodies (`outputOmitted`). Legacy rows may still
        // carry `output`; keep that for older sessions.
        const rawOutput = typeof payload.output === "string" ? payload.output : "";
        // 失败工具即使 outputOmitted 也保留占位原因，避免回放只剩「失败」徽标而无结果区。
        const output = rawOutput || (payload.ok === false ? "Error: tool failed" : "");
        pushUnique({
          role: "tool",
          id: payload.id,
          toolName,
          toolArgs: start?.args,
          content: output,
          ...(typeof payload.ok === "boolean" ? { ok: payload.ok } : {}),
        });
        pendingTools.delete(payload.id);
        continue;
      }

      if (
        (payload.role === "user" ||
          payload.role === "assistant" ||
          payload.role === "tool" ||
          payload.role === "system") &&
        typeof payload.content === "string"
      ) {
        // Assistant events are intermediate loop output. The canonical final
        // response is stored in final_json; replaying these events on reopen
        // makes progress text look like the answer and can duplicate deltas.
        if (payload.role !== "assistant") pushUnique({ ...payload } as ChatTurn);
      }
    }

    const final = turn.final as
      | (Partial<ChatTurn> & {
          history?: ChatTurn[];
          lastAssistant?: string;
          assistantText?: string;
          omitted?: boolean;
        })
      | undefined;
    // New writes store a slim assistant ChatTurn (or a tiny metadata stub).
    // Older builds stored AgentLoopResult.history; keep that fallback for
    // already-sanitized-but-still-small legacy rows. Tool timelines primarily
    // come from events.
    if (final && typeof final === "object" && "history" in final && Array.isArray(final.history)) {
      // Older final_json rows may contain the complete session transcript,
      // not only this turn. Scope that legacy history to the current user
      // boundary so a failed turn without an assistant reply cannot inherit
      // the previous turn's assistant message on reload.
      const history = final.history;
      const userIndex = turn.user
        ? [...history].reverse().findIndex((row) =>
            row &&
            typeof row === "object" &&
            row.role === turn.user?.role &&
            row.content === turn.user?.content &&
            (!turn.user?.id || row.id === turn.user.id),
          )
        : -1;
      const anchor = userIndex >= 0 ? history.length - 1 - userIndex : -1;
      const nextUser = anchor >= 0
        ? history.findIndex((row, index) => index > anchor && row?.role === "user")
        : -1;
      const scopedHistory = anchor >= 0
        ? history.slice(anchor + 1, nextUser >= 0 ? nextUser : undefined)
        : [];
      for (const row of scopedHistory) {
        if (!row || typeof row !== "object" || typeof row.content !== "string") continue;
        if (row.role === "tool" || row.role === "assistant" || row.role === "system") {
          pushUnique({ ...row });
        }
      }
    } else if (
      final &&
      typeof final === "object" &&
      typeof final.assistantText === "string" &&
      final.assistantText.trim()
    ) {
      pushUnique({ role: "assistant", content: final.assistantText });
    } else {
      const candidate =
        final && typeof final === "object" && "role" in final
          ? (final as ChatTurn)
          : undefined;
      if (candidate?.role === "assistant" && typeof candidate.content === "string") {
        // Only project ChatTurn fields — slimTurnFinal may attach metadata
        // (taskRunState / successRejected) on the same object.
        pushUnique({
        role: "assistant",
        content: candidate.content,
        ...(typeof candidate.id === "string" ? { id: candidate.id } : {}),
      });
    }
    }
    // 兜底：轮次已结束却既没有 assistant 行也没有工具过程行（final_json
    // 缺失或为空），补一条占位回复。否则界面上这一轮只剩用户输入，看起来
    // 像 LLM 输出凭空消失。有工具行的轮不加占位，过程本身已可见。
    if (!local.some((row) => row.role === "assistant" || row.role === "tool")) {
      local.push({ role: "assistant", content: interruptedReplyFor(turn.status), turnId: turn.turnId });
    }
    // 分解快照挂到本轮最后一条 assistant 行：UI 据此把分解卡片渲染在
    // 用户输入之后、本轮报告之前（与 runtime history 的挂载位置一致）。
    const decomposition = toTaskDecomposition(turn.taskDecomposition);
    if (decomposition) {
      for (let i = local.length - 1; i >= 0; i--) {
        if (local[i]!.role === "assistant") {
          local[i] = { ...local[i]!, taskDecomposition: decomposition };
          break;
        }
      }
    }
    projected.push(...local);
  }
  return projected;
}

/** Reconcile the newest UI page with its own per-round record, without touching stored data. */
export function projectRecentRoundTurns(turns: ConversationTurn[], round?: TurnRoundRecord): ChatTurn[] {
  if (!round?.turnId) return projectConversationTurns(turns);

  const match = turns.findIndex((turn) => turn.turnId === round.turnId);
  const newest = turns[turns.length - 1];
  if (match < 0 && newest && round.createdAt < newest.startedAt) {
    return projectConversationTurns(turns);
  }
  if (match >= 0 && match !== turns.length - 1) {
    return projectConversationTurns(turns);
  }

  const before = projectConversationTurns(match < 0 ? turns : turns.slice(0, match));
  const current: ChatTurn[] = match < 0
    ? [{ role: "user", content: round.userInput, turnId: round.turnId }]
    : // 只有 round 带回报告时才用报告替换落盘回复；round 无报告（取消 /
      // 失败 / 报告尚未写入）时保留 store 投影，避免该轮丢失 assistant 行。
      round.assistantReport?.trim()
        ? projectConversationTurns([turns[match]!]).filter((item) => item.role !== "assistant")
        : projectConversationTurns([turns[match]!]);
  if (round.assistantReport?.trim()) {
    const decomposition =
      toTaskDecomposition(match >= 0 ? turns[match]!.taskDecomposition : undefined) ??
      (round.taskDecompose ? toTaskDecomposition({ ...round.taskDecompose, fallback: false }) : undefined);
    current.push({
      role: "assistant",
      content: round.assistantReport,
      turnId: round.turnId,
      ...(decomposition ? { taskDecomposition: decomposition } : {}),
    });
  }
  return [...before, ...current];
}

export async function migrateLegacyHistory(root: string, sessionId: string, history: ChatTurn[]): Promise<void> {
  if (history.length === 0) return;
  return serial(lockKey(root, sessionId), async () => {
    const db = await dbFor(root, sessionId);
    const existing = db.prepare("SELECT 1 FROM turns LIMIT 1").get();
    if (existing) return;
    const groups: ChatTurn[][] = [];
    let current: ChatTurn[] = [];
    for (const message of history) {
      if (message.role === "user" && current.length > 0) { groups.push(current); current = []; }
      current.push(message);
    }
    if (current.length > 0) groups.push(current);
    const insertTurn = db.prepare("INSERT INTO turns(turn_id, turn_seq, status, started_at, completed_at, user_json, final_json) VALUES (?, ?, 'completed', ?, ?, ?, ?)");
    const insertEvent = db.prepare("INSERT INTO events(turn_id, event_type, payload_json, created_at) VALUES (?, 'legacy_message', ?, ?)");
    const tx = db.transaction(() => {
      let seq = 0;
      for (const group of groups) {
        const turnId = `legacy-${++seq}-${makeId()}`;
        const now = new Date().toISOString();
        const assistant = [...group].reverse().find((m: ChatTurn) => m.role === "assistant") ?? null;
        insertTurn.run(
          turnId,
          seq,
          now,
          now,
          json(slimChatTurn(group.find((m) => m.role === "user") ?? group[0]) ?? group[0]),
          json(slimTurnFinal(assistant)),
        );
        for (const message of group.slice(1)) insertEvent.run(turnId, json(slimDurableEvent(message)), now);
      }
    });
    tx();
  });
}

export function closeConversationStore(root: string, sessionId: string): void {
  const path = conversationStorePath(root, sessionId);
  connections.get(path)?.close();
  connections.delete(path);
}

/** Close the SQLite handle and unlink `{id}.conversation.sqlite` plus WAL/SHM sidecars. */
export async function deleteConversationStore(root: string, sessionId: string): Promise<void> {
  if (!sessionId || /[\\/]/.test(sessionId) || sessionId.includes("..")) return;
  const path = conversationStorePath(root, sessionId);
  closeConversationStore(root, sessionId);
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      await unlink(file);
    } catch {
      /* missing is fine */
    }
  }
}
