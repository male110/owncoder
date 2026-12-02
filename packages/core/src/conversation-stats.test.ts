import Database from "better-sqlite3";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getSessionEventStats, getTurnEventStats } from "./conversation-stats.ts";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createStore(): Promise<{ root: string; sessionId: string }> {
  const root = await mkdtemp(join(tmpdir(), "owncoder-conversation-stats-"));
  roots.push(root);
  const sessionId = "session-1";
  const directory = join(root, ".owncoder", "sessions");
  await mkdir(directory, { recursive: true });
  const db = new Database(join(directory, `${sessionId}.conversation.sqlite`));
  db.exec(`
    CREATE TABLE turns (turn_id TEXT PRIMARY KEY, turn_seq INTEGER, started_at TEXT NOT NULL, completed_at TEXT);
    CREATE TABLE events (event_seq INTEGER PRIMARY KEY, turn_id TEXT NOT NULL, round_seq INTEGER, event_type TEXT, payload_json TEXT, created_at TEXT NOT NULL);
  `);
  db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?)").run("turn-1", 1, "2026-01-01T00:00:00.000Z", "2026-01-01T00:01:00.000Z");
  db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?)").run("turn-2", 2, "2026-01-01T00:02:00.000Z", null);
  const add = db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)");
  add.run(1, "turn-1", 1, "tool_start", "{}", "2026-01-01T00:00:01.000Z");
  add.run(2, "turn-1", 2, "guarded_replay", JSON.stringify({ iteration: 2, outcome: "executed", reason: "guard_matched", consecutiveSteps: 1, toolName: "read_file", recordId: "r1", skippedRequestTokens: 1200 }), "2026-01-01T00:00:02.000Z");
  add.run(3, "turn-1", 3, "tool_end", "{}", "2026-01-01T00:00:03.000Z");
  add.run(4, "turn-2", 4, "guarded_replay", JSON.stringify({ iteration: 4, outcome: "fallback", reason: "not_configured", consecutiveSteps: 0 }), "2026-01-01T00:02:01.000Z");
  add.run(5, "turn-2", 5, "guarded_replay", "not-json", "2026-01-01T00:02:02.000Z");
  db.close();
  return { root, sessionId };
}

describe("会话事件统计", () => {
  it("按回合统计持久化 guarded_replay 与工具事件", async () => {
    const { root, sessionId } = await createStore();
    const result = getTurnEventStats(root, sessionId, "turn-1");
    expect(result).toMatchObject({ eventCount: 3, iterationCount: 3, toolCalls: 1, invalidPayloadCount: 0 });
    expect(result.eventTypeCounts).toEqual({ tool_start: 1, guarded_replay: 1, tool_end: 1 });
    expect(result.guardedReplay).toMatchObject({ total: 1, executed: 1, fallback: 0, byReason: { guard_matched: 1 } });
    expect(result.guardedReplaySavings).toEqual({
      hitCount: 1,
      savedTokens: null,
      basis: "unavailable",
      estimatedSavedTokens: 1200,
      estimatedBasis: "estimate",
    });
    expect(result.guardedReplay.items[0]).toMatchObject({ iteration: 2, toolName: "read_file", recordId: "r1", skippedRequestTokens: 1200 });
  });

  it("节省估算按各次请求正文累加；缺字段的旧事件按 512/次回退", async () => {
    const { root, sessionId } = await createStore();
    const db = new Database(join(root, ".owncoder", "sessions", `${sessionId}.conversation.sqlite`));
    const add = db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)");
    add.run(6, "turn-1", 4, "guarded_replay", JSON.stringify({ iteration: 4, outcome: "executed", reason: "guard_matched", consecutiveSteps: 2, skippedRequestTokens: 300 }), "2026-01-01T00:00:04.000Z");
    add.run(7, "turn-1", 5, "guarded_replay", JSON.stringify({ iteration: 5, outcome: "executed", reason: "guard_matched", consecutiveSteps: 3 }), "2026-01-01T00:00:05.000Z");
    add.run(8, "turn-1", 6, "guarded_replay", JSON.stringify({ iteration: 6, outcome: "executed", reason: "guard_matched", consecutiveSteps: 4, skippedRequestTokens: -5 }), "2026-01-01T00:00:06.000Z");
    db.close();
    const result = getTurnEventStats(root, sessionId, "turn-1");
    expect(result.guardedReplaySavings).toMatchObject({ hitCount: 4, estimatedSavedTokens: 1200 + 300 + 512 + 512, estimatedBasis: "estimate" });
    expect(result.guardedReplay.items.map((item) => item.skippedRequestTokens)).toEqual([1200, 300, undefined, undefined]);
  });

  it("按 session 汇总回合、原因和无效 payload", async () => {
    const { root, sessionId } = await createStore();
    const result = getSessionEventStats(root, sessionId);
    expect(result).toMatchObject({ turnCount: 2, eventCount: 5, invalidPayloadCount: 1 });
    expect(result.guardedReplay).toEqual({ total: 2, executed: 1, fallback: 1, byReason: { guard_matched: 1, not_configured: 1 } });
    expect(result.turns).toEqual([
      expect.objectContaining({ turnId: "turn-1", eventCount: 3, guardedReplayTotal: 1, executed: 1, fallback: 0 }),
      expect.objectContaining({ turnId: "turn-2", eventCount: 2, guardedReplayTotal: 1, executed: 0, fallback: 1 }),
    ]);
  });

  it("缺失数据库或表时返回空统计", async () => {
    const root = await mkdtemp(join(tmpdir(), "owncoder-conversation-stats-empty-"));
    roots.push(root);
    expect(getTurnEventStats(root, "missing", "turn-1")).toMatchObject({
      eventCount: 0,
      turnId: "turn-1",
      guardedReplaySavings: {
        hitCount: 0,
        savedTokens: null,
        basis: "unavailable",
        estimatedSavedTokens: 0,
        estimatedBasis: "estimate",
      },
    });
    const { root: storeRoot, sessionId } = await createStore();
    const db = new Database(join(storeRoot, ".owncoder", "sessions", `${sessionId}.conversation.sqlite`));
    db.exec("DROP TABLE events");
    db.close();
    expect(getSessionEventStats(storeRoot, sessionId)).toMatchObject({ turnCount: 0, eventCount: 0 });
  });
});
