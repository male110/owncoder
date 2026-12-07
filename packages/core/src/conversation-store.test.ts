import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendTurnEvent,
  beginTurn,
  closeConversationStore,
  completeTurn,
  conversationStorePath,
  deleteConversationStore,
  loadOlderTurns,
  loadRecentTurns,
  loadTurn,
  migrateLegacyHistory,
  projectConversationTurns,
  projectRecentRoundTurns,
  sanitizeOversizedEventPayloads,
  sanitizeOversizedFinalJson,
  slimDurableEvent,
  slimTurnFinal,
  sweepInterruptedTurns,
} from "./conversation-store.ts";
import Database from "better-sqlite3";

const roots: string[] = [];
async function root() {
  const r = await mkdtemp(join(tmpdir(), "conversation-store-"));
  roots.push(r);
  return r;
}
afterEach(async () => {
  for (const r of roots.splice(0)) {
    closeConversationStore(r, "s");
    closeConversationStore(r, "a");
    closeConversationStore(r, "b");
    closeConversationStore(r, "legacy");
    await rm(r, { recursive: true, force: true });
  }
});

const user = (content: string) => ({ role: "user" as const, content });
const assistant = (content: string) => ({ role: "assistant" as const, content });

describe("conversation store", () => {
  it("stores multiple rounds under one turn and aggregates them", async () => {
    const r = await root();
    const a = await beginTurn(r, "s", user("one"));
    await appendTurnEvent(r, "s", a.turnId, assistant("answer one"), { eventType: "assistant", roundSeq: 1 });
    await appendTurnEvent(r, "s", a.turnId, { role: "tool", content: "ok" }, { eventType: "tool", roundSeq: 1 });
    await completeTurn(r, "s", a.turnId, assistant("final one"));
    const b = await beginTurn(r, "s", user("two"));
    await appendTurnEvent(r, "s", b.turnId, assistant("answer two"), { eventType: "assistant", roundSeq: 1 });
    await completeTurn(r, "s", b.turnId, assistant("final two"));

    const page = await loadRecentTurns(r, "s", 10);
    expect(page.turns).toHaveLength(2);
    expect(page.turns[0]).toMatchObject({ turnId: a.turnId, turnSeq: a.turnSeq, status: "completed" });
    expect(page.turns[0]!.events).toHaveLength(2);
    expect(page.turns[1]).toMatchObject({ turnId: b.turnId, turnSeq: b.turnSeq, status: "completed" });
    expect(await loadTurn(r, "s", a.turnId)).toMatchObject({ turnId: a.turnId, status: "completed" });
    expect(conversationStorePath(r, "s")).toContain("s.conversation.sqlite");
  });

  it("returns new fields from events and preserves legacy turns with null defaults", async () => {
    const r = await root();
    const turn = await beginTurn(r, "s", user("input"));
    await appendTurnEvent(
      r,
      "s",
      turn.turnId,
      {
        type: "task_decomposition",
        intent: "意图",
        relevantHistory: "hist",
        tasks: [{ id: "task_1", description: "任务", guidance: "one" }],
      },
      { eventType: "task_decomposition" },
    );
    await appendTurnEvent(r, "s", turn.turnId, { summary: "done" }, { eventType: "report" });
    await completeTurn(r, "s", turn.turnId);
    const result = await loadRecentTurns(r, "s", 10);
    expect(result.turns[0]).toMatchObject({
      user: user("input"),
      taskDecomposition: {
        intent: "意图",
        relevantHistory: "hist",
        tasks: [{ id: "task_1", description: "任务", guidance: "one" }],
      },
      report: { summary: "done" },
    });

    const legacy = await beginTurn(r, "s", user("legacy"));
    await completeTurn(r, "s", legacy.turnId);
    const all = await loadRecentTurns(r, "s", 10);
    expect(all.turns.find((item) => item.turnId === legacy.turnId)).toMatchObject({
      user: user("legacy"),
      taskDecomposition: null,
      report: null,
    });
  });

  it("returns only complete turns for recent N and beforeSeq pagination", async () => {
    const r = await root();
    const ids: Array<{ turnId: string; turnSeq: number }> = [];
    for (const text of ["one", "two", "three"]) {
      const t = await beginTurn(r, "s", user(text));
      ids.push(t);
      await completeTurn(r, "s", t.turnId);
    }
    await beginTurn(r, "s", user("incomplete"));

    const recent = await loadRecentTurns(r, "s", 2);
    expect(recent.turns.map((t) => t.turnId)).toEqual([ids[1]!.turnId, ids[2]!.turnId]);
    expect(recent.hasMore).toBe(true);
    expect(recent.beforeSeq).toBe(ids[1]!.turnSeq);

    const older = await loadOlderTurns(r, "s", recent.beforeSeq!, 2);
    expect(older.turns.map((t) => t.turnId)).toEqual([ids[0]!.turnId]);
    expect(older.hasMore).toBe(false);
  });

  it("migrates legacy history at user message boundaries without repeating", async () => {
    const r = await root();
    await migrateLegacyHistory(r, "legacy", [
      assistant("leading"),
      { role: "tool", content: "tool output" },
      user("next"),
      assistant("reply"),
    ]);
    const page = await loadRecentTurns(r, "legacy", 10);
    expect(page.turns).toHaveLength(2);
    expect(page.turns[0]!.user).toEqual(assistant("leading"));
    expect(page.turns[0]!.events.map((e) => e.payload)).toEqual([
      { role: "tool", content: "tool output" },
    ]);
    expect(page.turns[1]!.user).toEqual(user("next"));
    expect(page.turns[1]!.events.map((e) => e.payload)).toEqual([assistant("reply")]);
    await migrateLegacyHistory(r, "legacy", [user("ignored")]);
    expect((await loadRecentTurns(r, "legacy", 10)).turns).toHaveLength(2);
  });

  it("projectConversationTurns drops in-turn duplicate user/assistant copies", () => {
    const turns = [
      {
        turnId: "live-1",
        turnSeq: 1,
        status: "completed" as const,
        startedAt: "t0",
        completedAt: "t1",
        user: user("hello"),
        taskDecomposition: null,
        report: null,
        events: [
          { seq: 1, eventType: "legacy_message", payload: user("hello"), at: "t0" },
          { seq: 2, eventType: "legacy_message", payload: assistant("world"), at: "t1" },
        ],
        final: { history: [user("hello"), assistant("world")] },
      },
    ];
    expect(projectConversationTurns(turns)).toEqual([
      { ...user("hello"), turnId: "live-1" },
      { ...assistant("world"), turnId: "live-1" },
    ]);
  });

  it("projectConversationTurns rebuilds tool rows from tool_start/tool_end events", () => {
    const turns = [
      {
        turnId: "live-tools",
        turnSeq: 1,
        status: "failed" as const,
        startedAt: "t0",
        completedAt: "t2",
        user: user("run tools"),
        taskDecomposition: null,
        report: null,
        events: [
          {
            seq: 1,
            eventType: "tool_start",
            payload: { type: "tool_start", id: "c1", name: "bash", args: { command: "ls" } },
            at: "t0",
          },
          {
            seq: 2,
            eventType: "tool_end",
            payload: { type: "tool_end", id: "c1", name: "bash", ok: true, output: "ok" },
            at: "t1",
          },
          {
            seq: 3,
            eventType: "tool_start",
            payload: { type: "tool_start", id: "c2", name: "web_fetch", args: { url: "https://x" } },
            at: "t1",
          },
          {
            seq: 4,
            eventType: "tool_end",
            payload: { type: "tool_end", id: "c2", name: "web_fetch", ok: true, output: "html" },
            at: "t2",
          },
          {
            seq: 5,
            eventType: "tool_start",
            payload: { type: "tool_start", id: "c3", name: "ask_user", args: {} },
            at: "t2",
          },
          {
            seq: 6,
            eventType: "tool_end",
            payload: { type: "tool_end", id: "c3", name: "ask_user", ok: true, output: "answered" },
            at: "t2",
          },
        ],
        final: { error: "LLM failed", aborted: false },
      },
    ];
    expect(projectConversationTurns(turns)).toEqual([
      { ...user("run tools"), turnId: "live-tools" },
      { role: "tool", id: "c1", toolName: "bash", toolArgs: { command: "ls" }, content: "ok", ok: true, turnId: "live-tools" },
      { role: "tool", id: "c2", toolName: "web_fetch", toolArgs: { url: "https://x" }, content: "html", ok: true, turnId: "live-tools" },
      { role: "tool", id: "c3", toolName: "ask_user", toolArgs: {}, content: "answered", ok: true, turnId: "live-tools" },
    ]);
  });

  it("projectConversationTurns keeps a failure reason for outputOmitted failed tools", () => {
    const turns = [
      {
        turnId: "live-fail",
        turnSeq: 1,
        status: "completed" as const,
        startedAt: "t0",
        completedAt: "t2",
        user: user("run tools"),
        taskDecomposition: null,
        report: null,
        events: [
          {
            seq: 1,
            eventType: "tool_start",
            payload: { type: "tool_start", id: "f1", name: "read_file", args: { path: "missing.yml" } },
            at: "t0",
          },
          {
            seq: 2,
            eventType: "tool_end",
            payload: { type: "tool_end", id: "f1", name: "read_file", ok: false, outputOmitted: true },
            at: "t1",
          },
          {
            seq: 3,
            eventType: "tool_end",
            payload: { type: "tool_end", id: "f2", name: "bash", ok: false, output: "Error: boom" },
            at: "t2",
          },
        ],
        final: { error: "", aborted: false },
      },
    ];
    expect(projectConversationTurns(turns)).toEqual([
      { ...user("run tools"), turnId: "live-fail" },
      { role: "tool", id: "f1", toolName: "read_file", toolArgs: { path: "missing.yml" }, content: "Error: tool failed", ok: false, turnId: "live-fail" },
      { role: "tool", id: "f2", toolName: "bash", content: "Error: boom", ok: false, turnId: "live-fail" },
    ]);
  });

  it("projectConversationTurns falls back to final.history tools when events lack tool rows", () => {
    const turns = [
      {
        turnId: "legacy-final",
        turnSeq: 1,
        status: "completed" as const,
        startedAt: "t0",
        completedAt: "t1",
        user: user("hello"),
        taskDecomposition: null,
        report: null,
        events: [],
        final: {
          history: [
            user("hello"),
            { role: "tool" as const, id: "t1", toolName: "bash", content: "ok" },
            { role: "tool" as const, id: "t2", toolName: "ask_user", content: "q" },
            assistant("done"),
          ],
        },
      },
    ];
    expect(projectConversationTurns(turns)).toEqual([
      { ...user("hello"), turnId: "legacy-final" },
      { role: "tool", id: "t1", toolName: "bash", content: "ok", turnId: "legacy-final" },
      { role: "tool", id: "t2", toolName: "ask_user", content: "q", turnId: "legacy-final" },
      { ...assistant("done"), turnId: "legacy-final" },
    ]);
  });

  it("does not project a previous reply when legacy history lacks the current user anchor", () => {
    const turns = [
      {
        turnId: "failed-legacy",
        turnSeq: 2,
        status: "failed" as const,
        startedAt: "t2",
        completedAt: "t3",
        user: user("b"),
        taskDecomposition: null,
        report: null,
        events: [],
        final: {
          history: [user("a"), assistant("aaaaa")],
        },
      },
    ];

    expect(projectConversationTurns(turns)).toEqual([
      { ...user("b"), turnId: "failed-legacy" },
      { role: "assistant", content: "[本轮执行失败，未生成回复]", turnId: "failed-legacy" },
    ]);
  });

  it("does not replay the previous assistant reply for a failed turn without a reply", () => {
    const turns = [
      {
        turnId: "failed-legacy",
        turnSeq: 2,
        status: "failed" as const,
        startedAt: "t2",
        completedAt: "t3",
        user: user("YYYY"),
        taskDecomposition: null,
        report: null,
        events: [],
        final: {
          history: [user("xxx"), assistant("previous reply"), user("YYYY")],
        },
      },
    ];

    const expected = [{ ...user("YYYY"), turnId: "failed-legacy" }];
    expect(projectConversationTurns(turns)).toEqual([
      ...expected,
      { role: "assistant", content: "[本轮执行失败，未生成回复]", turnId: "failed-legacy" },
    ]);
  });

  it("已结束但没有任何回复的轮补一条占位回复，避免界面只剩用户输入", () => {
    const turns = [
      { turnId: "no-final", turnSeq: 3, status: "cancelled" as const, startedAt: "t1", completedAt: "t2",
        user: user("stop me"), taskDecomposition: null, report: null, events: [], final: null },
    ];
    expect(projectConversationTurns(turns)).toEqual([
      { ...user("stop me"), turnId: "no-final" },
      { role: "assistant", content: "[本轮已被用户中止，未生成回复]", turnId: "no-final" },
    ]);
  });

  it("projects the newest reply from its own round and drops a stale previous reply", () => {
    const turns = [
      { turnId: "previous", turnSeq: 17, status: "completed" as const, startedAt: "t1",
        user: user("old"), taskDecomposition: null, report: null, events: [], final: assistant("old reply") },
      { turnId: "latest", turnSeq: 18, status: "failed" as const, startedAt: "t2",
        user: user("new"), taskDecomposition: null, report: null, events: [], final: assistant("old reply") },
    ];
    const round = { index: 18, turnId: "latest", createdAt: "t2", updatedAt: "t2", userInput: "new" };
    // round 尚无报告时不能把落盘回复过滤掉，否则该轮只剩用户输入。
    expect(projectRecentRoundTurns(turns, round)).toEqual([
      { ...user("old"), turnId: "previous" },
      { ...assistant("old reply"), turnId: "previous" },
      { ...user("new"), turnId: "latest" },
      { ...assistant("old reply"), turnId: "latest" },
    ]);
    expect(projectRecentRoundTurns(turns, { ...round, assistantReport: "new reply" })).toEqual([
      { ...user("old"), turnId: "previous" },
      { ...assistant("old reply"), turnId: "previous" },
      { ...user("new"), turnId: "latest" },
      { ...assistant("new reply"), turnId: "latest" },
    ]);
  });

  it("projects an interrupted newest round missing from completed-turn pagination", () => {
    const turns = [{ turnId: "previous", turnSeq: 17, status: "completed" as const,
      startedAt: "t1", user: user("old"), taskDecomposition: null, report: null,
      events: [], final: assistant("old reply") }];
    const round = { index: 18, turnId: "latest", createdAt: "t2", updatedAt: "t2", userInput: "new" };
    expect(projectRecentRoundTurns(turns, round)).toEqual([
      { ...user("old"), turnId: "previous" },
      { ...assistant("old reply"), turnId: "previous" },
      { ...user("new"), turnId: "latest" },
    ]);
    expect(projectRecentRoundTurns(turns, { ...round, assistantReport: "new reply" }).at(-1)).toEqual(
      { ...assistant("new reply"), turnId: "latest" },
    );
  });

  it("keeps legacy projection when a round is absent or older than the page", () => {
    const turns = [{ turnId: "newest", turnSeq: 19, status: "completed" as const,
      startedAt: "t3", user: user("current"), taskDecomposition: null, report: null,
      events: [], final: assistant("current reply") }];
    const expected = projectConversationTurns(turns);
    expect(projectRecentRoundTurns(turns)).toEqual(expected);
    expect(projectRecentRoundTurns(turns, { index: 18, turnId: "older",
      createdAt: "t2", updatedAt: "t2", userInput: "old" })).toEqual(expected);
  });

  it("projectConversationTurns keeps identical user text across different turns", () => {
    const turns = [
      {
        turnId: "t1",
        turnSeq: 1,
        status: "completed" as const,
        startedAt: "t0",
        completedAt: "t1",
        user: user("hello"),
        taskDecomposition: null,
        report: null,
        events: [],
        final: assistant("one"),
      },
      {
        turnId: "t2",
        turnSeq: 2,
        status: "completed" as const,
        startedAt: "t2",
        completedAt: "t3",
        user: user("hello"),
        taskDecomposition: null,
        report: null,
        events: [],
        final: assistant("two"),
      },
    ];
    expect(projectConversationTurns(turns)).toEqual([
      { ...user("hello"), turnId: "t1" },
      { ...assistant("one"), turnId: "t1" },
      { ...user("hello"), turnId: "t2" },
      { ...assistant("two"), turnId: "t2" },
    ]);
  });

  it("does not migrate an in-flight user that only exists on disk after beginTurn claimed the store", async () => {
    // Mirrors the fixed sendMessage order: beginTurn first (store non-empty),
    // then persist session JSON that already contains the new user message.
    // A concurrent loadHistoryPage must NOT create a second legacy user turn.
    const r = await root();
    await beginTurn(r, "s", user("hello"), "live-1");
    await migrateLegacyHistory(r, "s", [user("hello")]);
    const page = await loadRecentTurns(r, "s", 10);
    // beginTurn row is still running, so loadRecentTurns excludes it; migrate
    // must have no-op'd because the store already had a row.
    expect(page.turns).toHaveLength(0);
    await completeTurn(r, "s", "live-1", assistant("world"));
    const done = await loadRecentTurns(r, "s", 10);
    expect(projectConversationTurns(done.turns)).toEqual([
      { ...user("hello"), turnId: "live-1" },
      { ...assistant("world"), turnId: "live-1" },
    ]);
  });

  it("serializes writes per session while allowing concurrent sessions", async () => {
    const r = await root();
    const [a, b] = await Promise.all([beginTurn(r, "a", user("a")), beginTurn(r, "b", user("b"))]);
    await Promise.all([
      appendTurnEvent(r, "a", a.turnId, assistant("a1")),
      appendTurnEvent(r, "a", a.turnId, assistant("a2")),
      appendTurnEvent(r, "b", b.turnId, assistant("b1")),
    ]);
    await Promise.all([completeTurn(r, "a", a.turnId), completeTurn(r, "b", b.turnId)]);
    expect((await loadTurn(r, "a", a.turnId))!.events).toHaveLength(2);
    expect((await loadTurn(r, "b", b.turnId))!.events).toHaveLength(1);
  });

  it("slimTurnFinal stores assistant text instead of full AgentLoopResult.history", async () => {
    const r = await root();
    const turn = await beginTurn(r, "s", user("hello"));
    await appendTurnEvent(
      r,
      "s",
      turn.turnId,
      { type: "tool_start", id: "t1", name: "bash" },
      { eventType: "tool_start" },
    );
    await appendTurnEvent(
      r,
      "s",
      turn.turnId,
      { type: "tool_end", id: "t1", name: "bash", output: "ok", ok: true },
      { eventType: "tool_end" },
    );
    const huge = "x".repeat(50_000);
    await completeTurn(r, "s", turn.turnId, {
      history: [
        user("hello"),
        { role: "tool", id: "t1", toolName: "bash", content: huge },
        assistant("done"),
      ],
      assistantText: "done",
      successRejected: false,
    });

    const stored = slimTurnFinal({
      history: [user("hello"), assistant("done"), { role: "tool", id: "t1", toolName: "bash", content: huge }],
      assistantText: "done",
    });
    expect(stored).toMatchObject({ role: "assistant", content: "done" });
    expect(JSON.stringify(stored)).not.toContain(huge);

    const page = await loadRecentTurns(r, "s", 10);
    expect(projectConversationTurns(page.turns)).toEqual([
      { ...user("hello"), turnId: turn.turnId },
      { role: "tool", id: "t1", toolName: "bash", toolArgs: {}, content: "ok", ok: true, turnId: turn.turnId },
      { ...assistant("done"), turnId: turn.turnId },
    ]);
  });

  it("slimTurnFinal does not inherit the previous turn's reply for an empty turn", async () => {
    // history 是整段会话记录，不是本轮。本轮 user 行之后没有助手正文时
    // 必须落空串，否则界面会把上一轮的回复当成这一轮的答复重放。
    const history = [user("a"), assistant("aaaaa"), user("b")];
    expect(slimTurnFinal({ assistantText: "", history })).toMatchObject({
      role: "assistant",
      content: "",
    });
    expect(slimTurnFinal({ history })).toMatchObject({
      role: "assistant",
      content: "",
    });
  });

  it("slimTurnFinal keeps the reply when a successful result carries aborted: false / empty error", async () => {
    // React 收尾在成功轮也恒带 aborted: false；旧 guard 只看字段是否存在，
    // 会把整轮 assistant 回复丢弃成 {error:"",aborted:false}，界面看不到答案。
    const stored = slimTurnFinal({
      history: [user("hello"), assistant("final answer")],
      assistantText: "final answer",
      aborted: false,
    });
    expect(stored).toMatchObject({ role: "assistant", content: "final answer" });
    expect(stored).not.toMatchObject({ aborted: false });
  });

  it("slimTurnFinal still stores an error stub for genuine failures", async () => {
    expect(slimTurnFinal({ error: "LLM failed", aborted: false })).toEqual({
      error: "LLM failed",
      aborted: false,
    });
    expect(slimTurnFinal({ error: "", aborted: true })).toEqual({
      error: "",
      aborted: true,
    });
  });

  it("sweepInterruptedTurns 把卡死的 running 轮转为可显示的中断态", async () => {
    const r = await root();
    const turn = await beginTurn(r, "s", user("进行到一半的请求"));
    // beginTurn 之后进程退出：没有 completeTurn，行永远停在 running
    const before = await loadRecentTurns(r, "s", 10);
    expect(before.turns).toHaveLength(0);

    const swept = await sweepInterruptedTurns(r, "s");
    expect(swept).toBe(1);

    const page = await loadRecentTurns(r, "s", 10);
    expect(page.turns).toHaveLength(1);
    expect(page.turns[0]!.status).toBe("interrupted");
    expect(projectConversationTurns(page.turns)).toEqual([
      { ...user("进行到一半的请求"), turnId: turn.turnId },
      { role: "assistant", content: "[本轮执行被中断，未正常结束]", turnId: turn.turnId },
    ]);

    // 已清扫过一次后再次调用幂等
    expect(await sweepInterruptedTurns(r, "s")).toBe(0);
  });

  it("skips and sanitizes oversized legacy final_json without crashing pagination", async () => {
    const r = await root();
    const turn = await beginTurn(r, "s", user("hello"));
    await completeTurn(r, "s", turn.turnId, assistant("tiny"));
    closeConversationStore(r, "s");

    const db = new Database(conversationStorePath(r, "s"));
    const monster = JSON.stringify({
      history: [{ role: "assistant", content: "Z".repeat(2_000_000) }],
      assistantText: "legacy huge",
    });
    db.prepare("UPDATE turns SET final_json = ? WHERE turn_id = ?").run(monster, turn.turnId);
    db.close();

    const page = await loadRecentTurns(r, "s", 10);
    expect((page.turns[0]?.final as { history: Array<{ content: string }> }).history[0]?.content).toHaveLength(2_000_000);
    expect(sanitizeOversizedFinalJson(r, "s")).toBe(0);
    const after = await loadRecentTurns(r, "s", 10);
    expect((after.turns[0]?.final as { history: Array<{ content: string }> }).history[0]?.content).toHaveLength(2_000_000);
  });

  it("slimDurableEvent keeps bounded tool results and removes terminal streams", () => {
    const huge = "H".repeat(80_000);
    const toolEnd = slimDurableEvent({
      type: "tool_end",
      id: "c1",
      name: "bash",
      ok: true,
      output: huge,
    }) as { type: string; id: string; name: string; ok: boolean; output?: string };
    expect(toolEnd).toMatchObject({
      type: "tool_end",
      id: "c1",
      name: "bash",
      ok: true,
    });
    expect(toolEnd.output).toBe(huge);

    const toolStart = slimDurableEvent({
      type: "tool_start",
      id: "w1",
      name: "write_file",
      args: { file_path: "a.ts", content: "C".repeat(20_000) },
    }) as { args: { file_path: string; content: string } };
    expect(toolStart.args.file_path).toBe("a.ts");
    expect(toolStart.args.content).toHaveLength(20_000);

    const terminal = slimDurableEvent({
      type: "terminal",
      entry: {
        id: "t1",
        command: "npm test",
        status: "ok",
        stdout: `${"old\n".repeat(1000)}${"NEW_TAIL"}`,
        stderr: "E".repeat(80_000),
      },
    }) as { entry: { id: string; command: string; status: string; stdout?: string; stderr?: string } };
    expect(terminal.entry).toMatchObject({ id: "t1", command: "npm test", status: "ok" });
    expect(terminal.entry.stdout).toContain("NEW_TAIL");
    expect(terminal.entry.stderr).toHaveLength(80_000);
  });

  it("appendTurnEvent persists bounded tool_end output", async () => {
    const r = await root();
    const turn = await beginTurn(r, "s", user("run"));
    const huge = "Y".repeat(100_000);
    await appendTurnEvent(
      r,
      "s",
      turn.turnId,
      { type: "tool_end", id: "c9", name: "bash", ok: true, output: huge },
      { eventType: "tool_end" },
    );
    await completeTurn(r, "s", turn.turnId, assistant("done"));

    const loaded = await loadTurn(r, "s", turn.turnId);
    const payload = loaded?.events[0]?.payload as { output?: string; id?: string };
    expect(payload).toMatchObject({ id: "c9" });
    expect(payload?.output).toBe(huge);

    expect(projectConversationTurns([loaded!])).toEqual([
      { ...user("run"), turnId: turn.turnId },
      { role: "tool", id: "c9", toolName: "bash", content: payload?.output, ok: true, turnId: turn.turnId },
      { ...assistant("done"), turnId: turn.turnId },
    ]);
  });

  it("sanitizes oversized legacy event payloads without crashing pagination", async () => {
    const r = await root();
    const turn = await beginTurn(r, "s", user("hello"));
    await appendTurnEvent(r, "s", turn.turnId, { type: "tool_end", id: "x", name: "bash", ok: true, output: "ok" }, { eventType: "tool_end" });
    await completeTurn(r, "s", turn.turnId, assistant("tiny"));
    closeConversationStore(r, "s");

    const db = new Database(conversationStorePath(r, "s"));
    const monster = JSON.stringify({
      type: "tool_end",
      id: "x",
      name: "bash",
      ok: true,
      output: "Z".repeat(400_000),
    });
    db.prepare("UPDATE events SET payload_json = ? WHERE turn_id = ?").run(monster, turn.turnId);
    db.close();

    const page = await loadRecentTurns(r, "s", 10);
    expect((page.turns[0]?.events[0]?.payload as { output: string }).output).toHaveLength(400_000);
    expect(sanitizeOversizedEventPayloads(r, "s")).toBe(0);
  });

  it("deleteConversationStore closes the handle and removes sqlite sidecars", async () => {
    const r = await root();
    const turn = await beginTurn(r, "s", user("hello"));
    await completeTurn(r, "s", turn.turnId, assistant("bye"));
    const sqlite = conversationStorePath(r, "s");
    await access(sqlite);

    await deleteConversationStore(r, "s");

    await expect(access(sqlite)).rejects.toThrow();
    await expect(access(`${sqlite}-wal`)).rejects.toThrow();
    await expect(access(`${sqlite}-shm`)).rejects.toThrow();

    const page = await loadRecentTurns(r, "s", 10);
    expect(page.turns).toHaveLength(0);
  });
});
