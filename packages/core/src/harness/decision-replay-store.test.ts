import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  appendGuardedReplayJournal,
  clearGuardedReplaySessions,
  getGuardedReplaySession,
  GUARDED_REPLAY_MAX_SESSIONS,
  guardedReplayReceiptsPath,
  isRestorableRecord,
  loadGuardedReplaySession,
  parseGuardedReplayJournal,
  projectTurnFromTranscript,
  recordGuardedReplayStatus,
  type GuardedReplayJournalEntry,
} from "./decision-replay-store.ts";
import {
  buildGuardedReplayEvidence,
  canonicalJson,
  guardedReplayReceiptHash,
  parseChiselPlan,
} from "./decision-replay-plan.ts";
import type { GuardedReplayReceipt } from "./decision-replay.ts";

const KNOWN = new Set(["read_file", "bash", "glob"]);

function receipt(file: string, output = "正文 marker"): GuardedReplayReceipt {
  return { tool: "read_file", arguments: { file_path: file }, result: { ok: true, output } };
}

const PLAN_BODY = JSON.stringify({
  candidates: [{
    candidate_id: "A", predecessor_id: "root", tool: "read_file",
    arguments: { file_path: "src/second.ts" },
    guard: { stdout_contains: "marker" }, required_receipt_fields: ["stdout"],
    expected_local_cost: { selector_upper_tokens: 512 }, dependency_ids: [],
  }],
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "replay-store-"));
  clearGuardedReplaySessions();
  delete process.env.OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE;
});
afterEach(() => {
  clearGuardedReplaySessions();
  delete process.env.OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE;
});

describe("会话级 store（上游 index.js:L265-L277）", () => {
  it("同一 session 复用同一状态，容量上限 64 且按 LRU 淘汰", () => {
    const first = getGuardedReplaySession(root, "s-0")!;
    first.position = "A";
    expect(getGuardedReplaySession(root, "s-0")).toBe(first);
    for (let i = 1; i < GUARDED_REPLAY_MAX_SESSIONS; i++) getGuardedReplaySession(root, `s-${i}`);
    // s-0 刚被触达过；再插入一个新会话应淘汰最久未用的 s-1。
    getGuardedReplaySession(root, "s-0");
    getGuardedReplaySession(root, "s-new");
    expect(getGuardedReplaySession(root, "s-0")!.position).toBe("A");
    expect(getGuardedReplaySession(root, "s-1")!.position).toBe("root");
  });

  it("不安全 sessionId 不建 store", () => {
    expect(getGuardedReplaySession(root, "../evil")).toBeNull();
    expect(getGuardedReplaySession(root, "")).toBeNull();
  });
});

describe("收据 jsonl（上游 index.js:L237-L254）", () => {
  it("追加写入默认会话目录，mode 0o600，可宽松读回", async () => {
    const entry: GuardedReplayJournalEntry = {
      kind: "receipt", sessionId: "s-a", callId: "call_1",
      tool: "read_file", arguments: { file_path: "a.ts" },
      result: { ok: true, output: "marker" }, at: 1,
    };
    await appendGuardedReplayJournal(root, "s-a", entry);
    await appendGuardedReplayJournal(root, "s-a", { ...entry, callId: "call_2", at: 2 });
    const file = guardedReplayReceiptsPath(root, "s-a");
    expect(file).toBe(join(root, ".owncoder", "sessions", "s-a.replay-receipts.jsonl"));
    const parsed = parseGuardedReplayJournal(readFileSync(file, "utf8"), "s-a");
    expect(parsed.map((e) => (e as { callId: string }).callId)).toEqual(["call_1", "call_2"]);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("写盘失败吞掉，绝不抛出（durability must never break a model turn）", async () => {
    const entry: GuardedReplayJournalEntry = {
      kind: "receipt", sessionId: "s-b", callId: "c", tool: "read_file",
      arguments: {}, result: { ok: true, output: "" }, at: 0,
    };
    await appendGuardedReplayJournal(root, "s-b", entry);
    // 把路径指向一个已存在普通文件之下，制造 mkdir/append 失败。
    const filePath = guardedReplayReceiptsPath(root, "s-b");
    process.env.OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE = join(filePath, "child.jsonl");
    await expect(appendGuardedReplayJournal(root, "s-b", { ...entry, callId: "c2" })).resolves.toBeUndefined();
  });

  it("坏行/异会话行被跳过，字段形状不符不入库", () => {
    const good = JSON.stringify({ kind: "receipt", sessionId: "s", callId: "c", tool: "read_file", arguments: {}, result: { ok: true, output: "x" }, at: 1 });
    const text = [
      "not json",
      good,
      JSON.stringify({ kind: "receipt", sessionId: "other", callId: "c", tool: "read_file", arguments: {}, result: { ok: true, output: "x" } }),
      JSON.stringify({ kind: "receipt", sessionId: "s", callId: "", tool: "read_file", arguments: {}, result: { ok: true, output: "x" } }),
      JSON.stringify({ kind: "learned", sessionId: "s", predecessor: receipt("a"), next: receipt("b"), completedRecordIds: [], at: 2 }),
    ].join("\n");
    const parsed = parseGuardedReplayJournal(text, "s");
    expect(parsed).toHaveLength(2);
    expect(parsed.map((e) => e.kind)).toEqual(["receipt", "learned"]);
  });
});

describe("projectTurn 转录重建（上游 index.js:L465,L483-L516）", () => {
  const planTurns = [
    { role: "user", content: "任务" },
    { role: "assistant", content: `计划。\n<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>` },
    { role: "tool", id: "call_root", content: "root 输出 marker", toolName: "read_file", toolArgs: { file_path: "src/root.ts" }, ok: true },
  ];

  it("从 assistant 声明 + 单工具行重建计划与前驱回执", () => {
    const projected = projectTurnFromTranscript(planTurns, KNOWN, new Map());
    expect(projected.plan?.candidates[0]?.candidate_id).toBe("A");
    expect(projected.lastReceipt).toMatchObject({ tool: "read_file", arguments: { file_path: "src/root.ts" } });
    expect(projected.toolCallIds).toEqual(["call_root"]);
  });

  it("journal 回执按 callId 恢复完整原生结果（含 command_exit）", () => {
    const command: GuardedReplayReceipt = {
      tool: "bash", arguments: { command: "npm test" },
      result: { ok: true, output: "exit 0\nstdout:\nok", metadata: { kind: "command_exit", exitCode: 0, foreground: true } },
    };
    const turns = [{ role: "tool", id: "call_cmd", content: "摘要", toolName: "bash", toolArgs: { command: "npm test" } }];
    expect(projectTurnFromTranscript(turns, KNOWN, new Map()).lastReceipt).toBeNull();
    const restored = projectTurnFromTranscript(turns, KNOWN, new Map([["call_cmd", command]]));
    expect(restored.lastReceipt).toBe(command);
  });

  it("多工具批次不构成单前驱；历史非法声明宽松忽略不致命", () => {
    const turns = [
      { role: "assistant", content: `<CHISEL_PLAN>{"candidates":[{"bad":true}]}</CHISEL_PLAN>` },
      { role: "tool", id: "c1", content: "a", toolName: "read_file", toolArgs: { file_path: "a" } },
      { role: "tool", id: "c2", content: "b", toolName: "read_file", toolArgs: { file_path: "b" } },
    ];
    const projected = projectTurnFromTranscript(turns, KNOWN, new Map());
    expect(projected.plan).toBeNull();
    expect(projected.lastReceipt).toBeNull();
  });

  it("多调用批次携带有效声明时按 root id 锚定回执（journal 恢复完整原生结果）", () => {
    const rootReceipt: GuardedReplayReceipt = {
      tool: "read_file", arguments: { file_path: "src/root.ts" },
      result: { ok: true, output: "root marker" },
    };
    const turns = [
      { role: "assistant", content: `计划。\n<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>` },
      { role: "tool", id: "call_root", content: "摘要", toolName: "read_file", toolArgs: { file_path: "src/root.ts" }, ok: true },
      { role: "tool", id: "call_extra", content: "extra", toolName: "read_file", toolArgs: { file_path: "src/extra.ts" }, ok: true },
    ];
    const projected = projectTurnFromTranscript(turns, KNOWN, new Map([["call_root", rootReceipt]]));
    expect(projected.plan?.candidates[0]?.candidate_id).toBe("A");
    expect(projected.lastReceipt).toBe(rootReceipt);
  });

  it("多调用批次无 journal 时从 root 行 ok===true 摘要重建；root 不可信则 null", () => {
    const turns = [
      { role: "assistant", content: `<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>` },
      { role: "tool", id: "call_root", content: "root marker", toolName: "read_file", toolArgs: { file_path: "src/root.ts" }, ok: true },
      { role: "tool", id: "call_extra", content: "extra", toolName: "read_file", toolArgs: { file_path: "src/extra.ts" }, ok: true },
    ];
    expect(projectTurnFromTranscript(turns, KNOWN, new Map()).lastReceipt)
      .toMatchObject({ tool: "read_file", arguments: { file_path: "src/root.ts" }, result: { ok: true, output: "root marker" } });
    const untrusted = turns.map((t, idx) => idx === 1 ? { ...t, ok: false } : t);
    expect(projectTurnFromTranscript(untrusted, KNOWN, new Map()).lastReceipt).toBeNull();
  });
});

describe("重启恢复（gate='resumed'）", () => {
  it("journal 的 learned 转移重跑 observe 门槛后进入 bank，危险命令被拒", async () => {
    const learned: GuardedReplayJournalEntry = {
      kind: "learned", sessionId: "s-r",
      predecessor: receipt("src/a.ts"), next: receipt("src/b.ts"),
      completedRecordIds: [], at: 1,
    };
    const dangerous: GuardedReplayJournalEntry = {
      kind: "learned", sessionId: "s-r",
      predecessor: receipt("src/b.ts"),
      next: { tool: "bash", arguments: { command: "sudo rm -rf /" }, result: { ok: true, output: "" } },
      completedRecordIds: [], at: 2,
    };
    await appendGuardedReplayJournal(root, "s-r", learned);
    await appendGuardedReplayJournal(root, "s-r", dangerous);
    const state = (await loadGuardedReplaySession(root, "s-r", [], KNOWN))!;
    expect(state.learnedRecords).toHaveLength(1);
    expect(state.learnedRecords[0]).toMatchObject({ nextTool: "read_file", nextArguments: { file_path: "src/b.ts" } });
    expect(state.lastReceipt).toMatchObject({ tool: "bash" });
  });

  it("journal 的计划严格重解析，非法声明 fail-closed；已提交 chisel_ 调用重建 DAG 位置", async () => {
    const planEntry: GuardedReplayJournalEntry = {
      kind: "plan", sessionId: "s-p", text: `<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`,
      root: { id: "call_root", name: "read_file", arguments: { file_path: "src/root.ts" } }, at: 1,
    };
    await appendGuardedReplayJournal(root, "s-p", planEntry);
    const state = (await loadGuardedReplaySession(root, "s-p", [], KNOWN))!;
    expect(state.plan?.candidates).toHaveLength(1);
    expect(state.position).toBe("root");
    expect(state.planInvalid).toBe(false);

    clearGuardedReplaySessions();
    const committedId = `chisel_${state.plan!.sha256.slice(0, 24)}_A`;
    await appendGuardedReplayJournal(root, "s-p", {
      kind: "receipt", sessionId: "s-p", callId: `guarded_replay_1_${committedId}`,
      tool: "read_file", arguments: { file_path: "src/second.ts" },
      result: { ok: true, output: "marker" }, at: 2,
    });
    const resumed = (await loadGuardedReplaySession(root, "s-p", [], KNOWN))!;
    expect(resumed.position).toBe("A");
    expect(resumed.completedLabels.has("A")).toBe(true);
    expect(resumed.completedRecordIds.has(committedId)).toBe(true);
  });

  it("恢复 plan_state 保留 invalid_bank 与 DAG 完成位置", async () => {
    await appendGuardedReplayJournal(root, "s-state", {
      kind: "plan_state", sessionId: "s-state", planInvalid: true, position: "B",
      completedLabels: ["A", "B"], completedRecordIds: ["chisel-a", "chisel-b"], at: 1,
    });
    const state = (await loadGuardedReplaySession(root, "s-state", [], KNOWN))!;
    expect(state.planInvalid).toBe(true);
    expect(state.position).toBe("B");
    expect([...state.completedLabels]).toEqual(["A", "B"]);
    expect([...state.completedRecordIds]).toEqual(["chisel-a", "chisel-b"]);
  });

  it("无 journal 时仍从转录重建（主路径）", async () => {
    const turns = [
      { role: "assistant", content: `<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>` },
      { role: "tool", id: "call_root", content: "root marker", toolName: "read_file", toolArgs: { file_path: "src/root.ts" }, ok: true },
    ];
    const state = (await loadGuardedReplaySession(root, "s-t", turns, KNOWN))!;
    expect(state.plan?.candidates[0]?.candidate_id).toBe("A");
    expect(state.lastReceipt?.result.output).toBe("root marker");
  });
});

describe("恢复记录的安全校验", () => {
  it("白名单外/危险命令/非法 guard 的序列化记录一律拒绝", () => {
    const base = {
      id: "learned-1", predecessorTool: "read_file", predecessorArgumentsDigest: "{}",
      guard: { kind: "ok" }, nextTool: "read_file", nextArguments: { file_path: "a" },
      maxConsecutiveSteps: 8, expectedReplayCostTokens: 512,
    };
    expect(isRestorableRecord(base)).toBe(true);
    expect(isRestorableRecord({ ...base, nextTool: "write_file" })).toBe(false);
    expect(isRestorableRecord({ ...base, nextTool: "bash", nextArguments: { command: "sudo rm -rf /" } })).toBe(false);
    expect(isRestorableRecord({ ...base, guard: { kind: "semantic" } })).toBe(false);
    expect(isRestorableRecord({ ...base, expectedReplayCostTokens: -1 })).toBe(false);
  });
});

describe("转录重建 fail-closed：ok 标记判定（guard.ts is_error 语义）", () => {
  const toolTurn = (ok?: boolean) => ({
    role: "tool" as const,
    id: "c1",
    content: "out",
    toolName: "read_file",
    toolArgs: { file_path: "a" },
    ...(ok === undefined ? {} : { ok }),
  });

  it("ok 缺失（旧转录）→ 不重建（null）", () => {
    expect(projectTurnFromTranscript([toolTurn(undefined)], KNOWN, new Map()).lastReceipt).toBeNull();
  });

  it("ok===false → 不重建（null）", () => {
    expect(projectTurnFromTranscript([toolTurn(false)], KNOWN, new Map()).lastReceipt).toBeNull();
  });

  it("ok===true 且非 bash → 从摘要重建 {ok:true}", () => {
    expect(projectTurnFromTranscript([toolTurn(true)], KNOWN, new Map()).lastReceipt)
      .toMatchObject({ tool: "read_file", arguments: { file_path: "a" }, result: { ok: true, output: "out" } });
  });

  it("bash 无 journal → 即使 ok===true 也不重建", () => {
    const bashTurn = { role: "tool" as const, id: "c1", content: "摘要", toolName: "bash", toolArgs: { command: "npm test" }, ok: true };
    expect(projectTurnFromTranscript([bashTurn], KNOWN, new Map()).lastReceipt).toBeNull();
    const journal = new Map<string, GuardedReplayReceipt>([["c1", {
      tool: "bash", arguments: { command: "npm test" }, result: { ok: true, output: "exit 0" },
    }]]);
    expect(projectTurnFromTranscript([bashTurn], KNOWN, journal).lastReceipt).toMatchObject({ tool: "bash" });
  });
});

describe("收据证据链（上游 index.js:L397-L418 makeCertificate 等价字段）", () => {
  it("receiptHash 稳定：相同输入同哈希、参数键序无关、变更可区分", () => {
    const a = guardedReplayReceiptHash({
      tool: "read_file", arguments: { offset: 1, file_path: "a" }, result: { ok: true, output: "x" },
    });
    const b = guardedReplayReceiptHash({
      tool: "read_file", arguments: { file_path: "a", offset: 1 }, result: { ok: true, output: "x" },
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(guardedReplayReceiptHash({
      tool: "bash", arguments: { file_path: "a", offset: 1 }, result: { ok: true, output: "x" },
    })).not.toBe(a);
    expect(guardedReplayReceiptHash({
      tool: "read_file", arguments: { file_path: "a", offset: 1 }, result: { ok: false, output: "x" },
    })).not.toBe(a);
  });

  it("buildGuardedReplayEvidence 记录关联 id/bankSha/usage（宿主字段不冒充）", () => {
    const evidence = buildGuardedReplayEvidence({
      recordId: "chisel_ab12_A",
      plan: null,
      receipt: receipt("a"),
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, source: "provider" },
    });
    expect(evidence).toMatchObject({
      candidateId: "A", predecessorId: null, recordId: "chisel_ab12_A",
      bankSha: null, usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, source: "provider" },
      probability: null,
    });
    expect(evidence.receiptHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("真实 plan 关联：bankSha=plan.sha256，candidateId/predecessorId 取自命中节点", () => {
    const plan = parseChiselPlan(
      `<CHISEL_PLAN>${PLAN_BODY}</CHISEL_PLAN>`,
      [{ id: "call_root", name: "read_file", arguments: { file_path: "src/root.ts" } }],
      KNOWN,
    )!;
    const recordId = `chisel_${plan.sha256.slice(0, 24)}_A`;
    const evidence = buildGuardedReplayEvidence({ recordId, plan, receipt: receipt("src/second.ts") });
    expect(evidence.bankSha).toBe(plan.sha256);
    expect(evidence.candidateId).toBe("A");
    expect(evidence.predecessorId).toBe("root");
    expect(evidence.recordId).toBe(recordId);
    expect(evidence.probability).toBeNull();
  });

  it("旧 journal 条目（无 evidence）与新条目混读不抛错，新字段随条目落盘", async () => {
    await appendGuardedReplayJournal(root, "s-ev", {
      kind: "receipt", sessionId: "s-ev", callId: "old", tool: "read_file",
      arguments: {}, result: { ok: true, output: "x" }, at: 1,
    });
    await appendGuardedReplayJournal(root, "s-ev", {
      kind: "receipt", sessionId: "s-ev", callId: "new", tool: "read_file",
      arguments: {}, result: { ok: true, output: "y" }, at: 2,
      evidence: buildGuardedReplayEvidence({ recordId: null, plan: null, receipt: receipt("b") }),
    });
    const parsed = parseGuardedReplayJournal(
      readFileSync(guardedReplayReceiptsPath(root, "s-ev"), "utf8"), "s-ev",
    );
    expect(parsed).toHaveLength(2);
    expect((parsed[0] as { evidence?: unknown }).evidence).toBeUndefined();
    expect((parsed[1] as { evidence?: { receiptHash: string | null } }).evidence?.receiptHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("status 计数器持久化（journal status 条目 + hydration 重建）", () => {
  it("自增落盘 status 条目，store 清空后 hydration 重建五计数器与 lastDecision", async () => {
    delete process.env.OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE;
    const localRoot = mkdtempSync(join(tmpdir(), "replay-status-"));
    const state = getGuardedReplaySession(localRoot, "s-status")!;
    recordGuardedReplayStatus(state, "bank");
    recordGuardedReplayStatus(state, "substitution-issued", "guard_matched");
    recordGuardedReplayStatus(state, "substitution", "guard_matched");
    recordGuardedReplayStatus(state, "dispatch-rejected", "forged_dispatch");
    const file = guardedReplayReceiptsPath(localRoot, "s-status");
    let statusLines: ReturnType<typeof parseGuardedReplayJournal> = [];
    for (let attempt = 0; attempt < 100 && statusLines.length < 4; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      let text = "";
      try { text = readFileSync(file, "utf8"); } catch { /* 尚未落盘 */ }
      statusLines = parseGuardedReplayJournal(text, "s-status").filter((entry) => entry.kind === "status");
    }
    // status 落盘 fire-and-forget 但按会话保序（串行追加），journal 顺序即发生顺序。
    expect(statusLines.map((entry) => (entry as { type: string }).type)).toEqual([
      "bank", "substitution-issued", "substitution", "dispatch-rejected",
    ]);
    clearGuardedReplaySessions();
    const restored = await loadGuardedReplaySession(localRoot, "s-status", [], KNOWN);
    expect(restored!.counters).toEqual({
      banks_authored: 1,
      substitutions_issued: 1,
      substitutions_certified: 1,
      boundary_errors: 0,
      dispatch_rejections: 1,
    });
    expect(restored!.lastDecision).toMatchObject({ type: "dispatch-rejected", reason: "forged_dispatch" });
  });
});
