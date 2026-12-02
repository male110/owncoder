import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import type { GuardedReplayFallbackReason } from "./harness/decision-replay.ts";
import { conversationStorePath } from "./conversation-store.ts";

export interface GuardedReplayEventStat {
  iteration: number;
  outcome: "executed" | "fallback";
  reason: GuardedReplayFallbackReason | import("./harness/decision-replay.ts").GuardedReplayExecuteReason | "not_configured" | "no_execution_result" | string;
  consecutiveSteps: number;
  toolName?: string;
  recordId?: string;
  /** 本次回放跳过的模型请求的正文规模估算（token）；旧事件可能缺失。 */
  skippedRequestTokens?: number;
  createdAt: string;
}

export interface GuardedReplayStats {
  total: number;
  executed: number;
  fallback: number;
  byReason: Record<string, number>;
  items: GuardedReplayEventStat[];
}

export interface GuardedReplaySavingsStats {
  hitCount: number;
  savedTokens: number | null;
  basis: "derived_from_recorded_usage" | "unavailable";
  estimatedSavedTokens: number;
  estimatedBasis: "estimate";
}

export interface TurnEventStats {
  sessionId: string;
  turnId: string;
  startedAt: string | null;
  endedAt: string | null;
  eventCount: number;
  iterationCount: number;
  toolCalls: number;
  guardedReplay: GuardedReplayStats;
  guardedReplaySavings: GuardedReplaySavingsStats;
  eventTypeCounts: Record<string, number>;
  invalidPayloadCount: number;
}

export interface SessionEventTurnStats {
  turnId: string;
  startedAt: string | null;
  endedAt: string | null;
  guardedReplayTotal: number;
  executed: number;
  fallback: number;
  eventCount: number;
}

export interface SessionEventStats {
  sessionId: string;
  turnCount: number;
  eventCount: number;
  firstEventAt: string | null;
  lastEventAt: string | null;
  guardedReplay: Omit<GuardedReplayStats, "items">;
  turns: SessionEventTurnStats[];
  eventTypeCounts: Record<string, number>;
  invalidPayloadCount: number;
}

// Fallback estimate for one avoided model request when the event carries no
// skippedRequestTokens (legacy events); not recorded usage or billing data.
const ESTIMATED_SAVED_TOKENS_PER_GUARDED_REPLAY = 512;

type EventRow = {
  turn_id: string;
  round_seq: number | null;
  event_type: string | null;
  payload_json: string | null;
  created_at: string;
};

type TurnRow = { turn_id: string; started_at: string; completed_at: string | null };

type MutableStats = {
  eventCount: number;
  iterationCount: number;
  toolStartCount: number;
  toolEndCount: number;
  guardedReplay: GuardedReplayStats;
  /** 各 executed 事件按请求正文估算的节省 token 之和（缺字段的旧事件按 512/次回退）。 */
  estimatedSavedTokens: number;
  eventTypeCounts: Record<string, number>;
  invalidPayloadCount: number;
};

function emptyReplay(includeItems = true): GuardedReplayStats {
  return { total: 0, executed: 0, fallback: 0, byReason: {}, items: includeItems ? [] : [] };
}

function emptyMutable(): MutableStats {
  return {
    eventCount: 0,
    iterationCount: 0,
    toolStartCount: 0,
    toolEndCount: 0,
    guardedReplay: emptyReplay(),
    estimatedSavedTokens: 0,
    eventTypeCounts: {},
    invalidPayloadCount: 0,
  };
}

function parseJson(value: string | null): unknown | undefined {
  if (value == null) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function recordEvent(stats: MutableStats, event: EventRow): void {
  stats.eventCount += 1;
  const eventType = event.event_type ?? "unknown";
  stats.eventTypeCounts[eventType] = (stats.eventTypeCounts[eventType] ?? 0) + 1;
  if (eventType === "tool_start") stats.toolStartCount += 1;
  if (eventType === "tool_end") stats.toolEndCount += 1;
  if (typeof event.round_seq === "number") stats.iterationCount = Math.max(stats.iterationCount, event.round_seq);
  if (eventType !== "guarded_replay") return;

  const payload = parseJson(event.payload_json);
  if (!payload || typeof payload !== "object") {
    stats.invalidPayloadCount += 1;
    return;
  }
  const item = payload as Partial<GuardedReplayEventStat>;
  if (
    typeof item.iteration !== "number" ||
    (item.outcome !== "executed" && item.outcome !== "fallback") ||
    typeof item.reason !== "string" ||
    typeof item.consecutiveSteps !== "number"
  ) {
    stats.invalidPayloadCount += 1;
    return;
  }
  stats.iterationCount = Math.max(stats.iterationCount, item.iteration);
  stats.guardedReplay.total += 1;
  stats.guardedReplay[item.outcome] += 1;
  stats.guardedReplay.byReason[item.reason] = (stats.guardedReplay.byReason[item.reason] ?? 0) + 1;
  const skippedRequestTokens = typeof item.skippedRequestTokens === "number" && Number.isFinite(item.skippedRequestTokens) && item.skippedRequestTokens >= 0
    ? Math.floor(item.skippedRequestTokens)
    : undefined;
  if (item.outcome === "executed") {
    stats.estimatedSavedTokens += skippedRequestTokens ?? ESTIMATED_SAVED_TOKENS_PER_GUARDED_REPLAY;
  }
  stats.guardedReplay.items.push({
    iteration: item.iteration,
    outcome: item.outcome,
    reason: item.reason,
    consecutiveSteps: item.consecutiveSteps,
    toolName: typeof item.toolName === "string" ? item.toolName : undefined,
    recordId: typeof item.recordId === "string" ? item.recordId : undefined,
    skippedRequestTokens,
    createdAt: event.created_at,
  });
}

function turnStats(sessionId: string, turn: TurnRow | undefined, events: EventRow[]): TurnEventStats {
  const stats = emptyMutable();
  for (const event of events) recordEvent(stats, event);
  const hitCount = stats.guardedReplay.executed;
  return {
    sessionId,
    turnId: turn?.turn_id ?? "",
    startedAt: turn?.started_at ?? null,
    endedAt: turn?.completed_at ?? null,
    eventCount: stats.eventCount,
    iterationCount: stats.iterationCount,
    toolCalls: stats.toolStartCount || stats.toolEndCount,
    guardedReplay: stats.guardedReplay,
    guardedReplaySavings: {
      hitCount,
      savedTokens: null,
      basis: "unavailable",
      estimatedSavedTokens: stats.estimatedSavedTokens,
      estimatedBasis: "estimate",
    },
    eventTypeCounts: stats.eventTypeCounts,
    invalidPayloadCount: stats.invalidPayloadCount,
  };
}

function openReadOnly(workspaceRoot: string, sessionId: string): Database.Database | null {
  try {
    const path = conversationStorePath(workspaceRoot, sessionId);
    if (!existsSync(path)) return null;
    return new Database(path, { readonly: true });
  } catch {
    return null;
  }
}

function emptyTurn(sessionId: string, turnId: string): TurnEventStats {
  return { ...turnStats(sessionId, undefined, []), turnId };
}

/** Reads only persisted event metadata. iterationCount is the largest guarded replay iteration or event round_seq. */
export function getTurnEventStats(workspaceRoot: string, sessionId: string, turnId: string): TurnEventStats {
  const db = openReadOnly(workspaceRoot, sessionId);
  if (!db) return emptyTurn(sessionId, turnId);
  try {
    const turn = db.prepare("SELECT turn_id, started_at, completed_at FROM turns WHERE turn_id = ?").get(turnId) as TurnRow | undefined;
    const events = db.prepare("SELECT turn_id, round_seq, event_type, payload_json, created_at FROM events WHERE turn_id = ? ORDER BY event_seq").all(turnId) as EventRow[];
    return { ...turnStats(sessionId, turn, events), turnId };
  } catch {
    return emptyTurn(sessionId, turnId);
  } finally {
    db.close();
  }
}

export function getSessionEventStats(workspaceRoot: string, sessionId: string): SessionEventStats {
  const db = openReadOnly(workspaceRoot, sessionId);
  const empty: SessionEventStats = {
    sessionId, turnCount: 0, eventCount: 0, firstEventAt: null, lastEventAt: null,
    guardedReplay: { total: 0, executed: 0, fallback: 0, byReason: {} }, turns: [], eventTypeCounts: {}, invalidPayloadCount: 0,
  };
  if (!db) return empty;
  try {
    const turns = db.prepare("SELECT turn_id, started_at, completed_at FROM turns ORDER BY turn_seq").all() as TurnRow[];
    const events = db.prepare("SELECT turn_id, round_seq, event_type, payload_json, created_at FROM events ORDER BY event_seq").all() as EventRow[];
    const byTurn = new Map<string, EventRow[]>();
    for (const event of events) {
      const list = byTurn.get(event.turn_id) ?? [];
      list.push(event);
      byTurn.set(event.turn_id, list);
    }
    const total = emptyMutable();
    for (const event of events) recordEvent(total, event);
    const turnItems = turns.map((turn) => {
      const item = turnStats(sessionId, turn, byTurn.get(turn.turn_id) ?? []);
      return {
        turnId: turn.turn_id, startedAt: item.startedAt, endedAt: item.endedAt, eventCount: item.eventCount,
        guardedReplayTotal: item.guardedReplay.total, executed: item.guardedReplay.executed, fallback: item.guardedReplay.fallback,
      };
    });
    return {
      sessionId, turnCount: turns.length, eventCount: total.eventCount,
      firstEventAt: events[0]?.created_at ?? null, lastEventAt: events.at(-1)?.created_at ?? null,
      guardedReplay: { total: total.guardedReplay.total, executed: total.guardedReplay.executed, fallback: total.guardedReplay.fallback, byReason: total.guardedReplay.byReason },
      turns: turnItems, eventTypeCounts: total.eventTypeCounts, invalidPayloadCount: total.invalidPayloadCount,
    };
  } catch {
    return empty;
  } finally {
    db.close();
  }
}
