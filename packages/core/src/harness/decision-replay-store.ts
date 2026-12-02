/*
 * Guarded replay session lifetime is independently adapted from the Apache-2.0
 * licensed HarnessMM reference implementation:
 * https://github.com/YuhuaJiang2002/HarnessMM
 * Local reference: .owncoder/tmp/HarnessMM-main (commit unknown).
 * Contract sources: dsh-plugin/harnessmm-desktop/lib/index.js:L237-L254
 * (receipts.jsonl append, 0o600, durability must never break a model turn),
 * :L265-L277 (per-session store, Map cap 64), :L465/L483-L516 (projectTurn
 * rebuilds the bank from the transcript every request; gate='resumed' restores
 * bankSha/pendingCandidates after a host restart) and
 * pi-harnessmm/extensions/harnessmm.ts:L62-L69,L179,L249 (ledger persisted in
 * session entries and restored on session_start/session_tree).
 * Applicable upstream NOTICE attributes PhiAgent-0 contributors.
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { sessionsDirAbs } from "../session-store.ts";
import { isSafeSessionId } from "../turn-rounds.ts";
import {
  isDangerousCommand,
  isGuardedReplayToolAllowlisted,
  type GuardedReplayGuard,
  type GuardedReplayReceipt,
  type GuardedReplayRecord,
} from "./decision-replay.ts";
import { createGuardedReplayBank } from "./decision-replay-bank.ts";
import {
  chiselCallId,
  parseChiselPlan,
  type ChiselPlan,
  type GuardedReplayEvidence,
} from "./decision-replay-plan.ts";
import type { ToolResult } from "./tools/types.ts";

/** Upstream `index.js:L265-L277` per-session store capacity. */
export const GUARDED_REPLAY_MAX_SESSIONS = 64;

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * One persisted native receipt. The visible transcript keeps only a summarized
 * tool output (react-tool-exec.ts recordResult), so the full ToolResult —
 * including command_exit metadata — is journaled here and restored by call id.
 * Durability is best-effort: a failed write never breaks a model turn.
 */
export interface GuardedReplayReceiptEntry {
  kind: "receipt";
  sessionId: string;
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
  result: ToolResult;
  at: number;
  /** 证书证据摘要（可选，旧条目缺省时读取不抛错——向后兼容）。 */
  evidence?: GuardedReplayEvidence;
}

/**
 * One persisted learned transition (run-time observe product). Stored as a
 * transition, not a bare record: hydration re-runs bank.observe so the original
 * admission gates (allowlist, dangerous commands, zero-exit command
 * predecessors) are re-applied instead of trusting serialized records.
 */
export interface GuardedReplayLearnedEntry {
  kind: "learned";
  sessionId: string;
  predecessor: GuardedReplayReceipt;
  next: GuardedReplayReceipt;
  completedRecordIds: string[];
  at: number;
}

/** One persisted CHISEL_PLAN declaration, re-parsed strictly on hydration. */
export interface GuardedReplayPlanEntry {
  kind: "plan";
  sessionId: string;
  text: string;
  root: { id: string; name: string; arguments: Record<string, unknown> };
  at: number;
}

/**
 * Durable plan state. Upstream persists ledger events for invalid banks and
 * committed substitutions; this local equivalent lets restart recovery retain
 * the same fail-closed bank state and DAG position.
 */
export interface GuardedReplayPlanStateEntry {
  kind: "plan_state";
  sessionId: string;
  planInvalid: boolean;
  position: string;
  completedLabels: string[];
  completedRecordIds: string[];
  at: number;
}

export type GuardedReplayJournalEntry =
  | GuardedReplayReceiptEntry
  | GuardedReplayLearnedEntry
  | GuardedReplayPlanEntry
  | GuardedReplayPlanStateEntry
  | GuardedReplayStatusEntry;

/**
 * One persisted status event（本轮新增）：五计数器持久化，hydration 时重建，
 * 使重启 / LRU 淘汰后统计不清零（上游 per-session store 为 memory-only 的
 * 等价增强，index.js:L48-L55 事件映射不变）。
 */
export interface GuardedReplayStatusEntry {
  kind: "status";
  sessionId: string;
  type: GuardedReplayStatusEventType;
  reason: string | null;
  at: number;
}

/**
 * Upstream status counters (index.js:L48-L55 STATUS_EVENTS): event type →
 * counter name. Kept under the upstream names so receipts stay comparable.
 */
export const GUARDED_REPLAY_STATUS_EVENTS = {
  bank: "banks_authored",
  "substitution-issued": "substitutions_issued",
  substitution: "substitutions_certified",
  "boundary-error": "boundary_errors",
  "dispatch-rejected": "dispatch_rejections",
} as const;

export type GuardedReplayStatusEventType = keyof typeof GUARDED_REPLAY_STATUS_EVENTS | "decision" | "invalid-bank";

const GUARDED_REPLAY_STATUS_TYPES = new Set<string>([
  ...Object.keys(GUARDED_REPLAY_STATUS_EVENTS), "decision", "invalid-bank",
]);

function isGuardedReplayStatusType(value: unknown): value is GuardedReplayStatusEventType {
  return typeof value === "string" && GUARDED_REPLAY_STATUS_TYPES.has(value);
}

export type GuardedReplayStatusCounters = Record<(typeof GUARDED_REPLAY_STATUS_EVENTS)[keyof typeof GUARDED_REPLAY_STATUS_EVENTS], number>;

export function emptyGuardedReplayCounters(): GuardedReplayStatusCounters {
  return {
    banks_authored: 0,
    substitutions_issued: 0,
    substitutions_certified: 0,
    boundary_errors: 0,
    dispatch_rejections: 0,
  };
}

/** Latest bounded decision fact for the status surface (index.js:L556-L563). */
export interface GuardedReplayLastDecision {
  type: GuardedReplayStatusEventType;
  reason: string | null;
  at: number;
}

/** Read-only status payload equivalent to upstream `harnessmm_status`. */
export interface GuardedReplayStatus {
  enabled: boolean;
  counters: GuardedReplayStatusCounters;
}

export interface GuardedReplaySessionState {
  /** Learned records surviving across runReActLoop invocations (upstream ledger). */
  learnedRecords: GuardedReplayRecord[];
  /** Latest declared CHISEL_PLAN (rebuilt from transcript/journal on hydration). */
  plan: ChiselPlan | null;
  /** DAG position of the pending plan ("root" or a candidate label). */
  position: string;
  completedLabels: Set<string>;
  /** Record ids already executed successfully in this session. */
  completedRecordIds: Set<string>;
  /** Native receipts by call id, restored from the journal after a restart. */
  receiptsByCallId: Map<string, GuardedReplayReceipt>;
  /** Last single native receipt of the session (immediate predecessor). */
  lastReceipt: GuardedReplayReceipt | null;
  /** A declared bank failed strict validation; fail-closed until a valid one arrives. */
  planInvalid: boolean;
  /** True once disk journal + transcript projection have run for this store entry. */
  hydrated: boolean;
  /** Upstream harnessmm_status counters (index.js:L48-L55), per session. */
  counters: GuardedReplayStatusCounters;
  /** Latest decision/boundary fact for the status surface. */
  lastDecision: GuardedReplayLastDecision | null;
  /** status 条目 journal 落盘锚点（getGuardedReplaySession 首触时写入）。 */
  workspaceRoot?: string;
  sessionId?: string;
}

/** Map key: `${workspaceRoot}::${sessionId}` → session replay state. */
const sessions = new Map<string, GuardedReplaySessionState>();

function emptyState(): GuardedReplaySessionState {
  return {
    learnedRecords: [],
    plan: null,
    position: "root",
    completedLabels: new Set(),
    completedRecordIds: new Set(),
    receiptsByCallId: new Map(),
    lastReceipt: null,
    planInvalid: false,
    hydrated: false,
    counters: emptyGuardedReplayCounters(),
    lastDecision: null,
  };
}

/**
 * LRU touch + eviction at the upstream cap of 64 (index.js:L265-L277).
 * Returns null for unsafe session ids (no store, no disk writes).
 */
export function getGuardedReplaySession(workspaceRoot: string, sessionId: string): GuardedReplaySessionState | null {
  if (!isSafeSessionId(sessionId)) return null;
  const key = `${workspaceRoot}::${sessionId}`;
  let state = sessions.get(key);
  if (state) {
    sessions.delete(key);
  } else {
    state = emptyState();
    if (sessions.size >= GUARDED_REPLAY_MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
  }
  state.workspaceRoot = workspaceRoot;
  state.sessionId = sessionId;
  sessions.set(key, state);
  return state;
}

/** Test/宿主重置入口：清空会话 store（不影响磁盘收据）。 */
export function clearGuardedReplaySessions(): void {
  sessions.clear();
}

/**
 * Record one upstream status event for a loaded session. Counter increments and
 * latest-decision updates are memory-only like HarnessMM's per-session store.
 */
/** status 条目按会话串行追加：fire-and-forget 但保序，hydration 的
 * lastDecision 重建依赖 journal 内条目顺序与发生顺序一致。 */
const statusWriteChains = new Map<string, Promise<void>>();

/** 等待全部 status 落盘完成（fire-and-forget 写的可等待句柄；测试收尾/宿主退出用）。 */
export function flushGuardedReplayStatusJournal(): Promise<void> {
  return Promise.all([...statusWriteChains.values()]).then(() => undefined);
}

export function recordGuardedReplayStatus(
  state: GuardedReplaySessionState | null,
  type: GuardedReplayStatusEventType,
  reason: string | null = null,
): GuardedReplayStatusCounters {
  if (!state) return emptyGuardedReplayCounters();
  const counter = GUARDED_REPLAY_STATUS_EVENTS[type as keyof typeof GUARDED_REPLAY_STATUS_EVENTS];
  if (counter) state.counters[counter]++;
  state.lastDecision = { type, reason, at: Date.now() };
  // status 条目随 journal 落盘（fire-and-forget 且按会话保序，写盘失败绝不
  // 打断模型轮）；hydration 时按同一事件映射重建五计数器与 lastDecision，
  // 重启/LRU 淘汰后统计不清零。
  if (state.workspaceRoot && state.sessionId) {
    const chainKey = `${state.workspaceRoot}::${state.sessionId}`;
    const entry: GuardedReplayStatusEntry = {
      kind: "status", sessionId: state.sessionId, type, reason, at: Date.now(),
    };
    const prev = statusWriteChains.get(chainKey) ?? Promise.resolve();
    const next = prev.then(() => appendGuardedReplayJournal(state.workspaceRoot!, state.sessionId!, entry));
    statusWriteChains.set(chainKey, next);
    void next.finally(() => {
      if (statusWriteChains.get(chainKey) === next) statusWriteChains.delete(chainKey);
    });
  }
  return { ...state.counters };
}

/**
 * Read-only `harnessmm_status` equivalent. It deliberately does not call
 * getGuardedReplaySession: querying an unknown session must not allocate state.
 */
export function getGuardedReplayStatus(
  workspaceRoot: string,
  sessionId: string | undefined,
  enabled: boolean,
): GuardedReplayStatus {
  const state = sessionId && isSafeSessionId(sessionId)
    ? sessions.get(`${workspaceRoot}::${sessionId}`)
    : undefined;
  return { enabled, counters: state ? { ...state.counters } : emptyGuardedReplayCounters() };
}

/**
 * Receipt journal path. Default `<workspaceRoot>/.owncoder/sessions/<sid>.replay-receipts.jsonl`
 * (reuses the existing per-session storage directory); override with
 * OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE (upstream Config.receiptsFile, index.js:L109).
 */
export function guardedReplayReceiptsPath(workspaceRoot: string, sessionId: string): string {
  const override = process.env.OWNCODER_GUARDED_REPLAY_RECEIPTS_FILE;
  if (override) return override;
  return join(sessionsDirAbs(workspaceRoot), `${sessionId}.replay-receipts.jsonl`);
}

/**
 * Best-effort jsonl append (index.js:L237-L254): mode 0o600, every failure is
 * swallowed — durability must never break a model turn.
 */
export async function appendGuardedReplayJournal(
  workspaceRoot: string,
  sessionId: string,
  entry: GuardedReplayJournalEntry,
): Promise<void> {
  if (!isSafeSessionId(sessionId)) return;
  try {
    const file = guardedReplayReceiptsPath(workspaceRoot, sessionId);
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Durability must never break a model turn (upstream try/catch semantics).
  }
}

function isReceiptShape(value: unknown): value is GuardedReplayReceipt {
  return object(value)
    && typeof value.tool === "string"
    && object(value.arguments)
    && object(value.result)
    && typeof value.result.ok === "boolean"
    && typeof value.result.output === "string";
}

/** Lenient journal read for restart recovery; malformed lines are skipped. */
export function parseGuardedReplayJournal(text: string, sessionId: string): GuardedReplayJournalEntry[] {
  const entries: GuardedReplayJournalEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!object(raw) || raw.sessionId !== sessionId) continue;
    if (raw.kind === "receipt" && typeof raw.callId === "string" && raw.callId && isReceiptShape(raw)) {
      entries.push({
        kind: "receipt", sessionId, callId: raw.callId,
        tool: raw.tool as string, arguments: raw.arguments as Record<string, unknown>,
        result: raw.result as unknown as ToolResult, at: typeof raw.at === "number" ? raw.at : 0,
        // 证据字段透传（缺省的旧条目不携带，读取向后兼容）。
        ...(object(raw.evidence) ? { evidence: raw.evidence as unknown as GuardedReplayEvidence } : {}),
      });
    } else if (raw.kind === "learned" && isReceiptShape(raw.predecessor) && isReceiptShape(raw.next)
      && Array.isArray(raw.completedRecordIds) && raw.completedRecordIds.every((id) => typeof id === "string")) {
      entries.push({
        kind: "learned", sessionId,
        predecessor: raw.predecessor, next: raw.next,
        completedRecordIds: raw.completedRecordIds as string[],
        at: typeof raw.at === "number" ? raw.at : 0,
      });
    } else if (raw.kind === "plan" && typeof raw.text === "string" && object(raw.root)
      && typeof raw.root.id === "string" && typeof raw.root.name === "string" && object(raw.root.arguments)) {
      entries.push({
        kind: "plan", sessionId, text: raw.text,
        root: raw.root as GuardedReplayPlanEntry["root"],
        at: typeof raw.at === "number" ? raw.at : 0,
      });
    } else if (raw.kind === "plan_state" && typeof raw.planInvalid === "boolean"
      && typeof raw.position === "string" && Array.isArray(raw.completedLabels)
      && raw.completedLabels.every((label) => typeof label === "string")
      && Array.isArray(raw.completedRecordIds)
      && raw.completedRecordIds.every((id) => typeof id === "string")) {
      entries.push({
        kind: "plan_state", sessionId, planInvalid: raw.planInvalid, position: raw.position,
        completedLabels: raw.completedLabels as string[],
        completedRecordIds: raw.completedRecordIds as string[],
        at: typeof raw.at === "number" ? raw.at : 0,
      });
    } else if (raw.kind === "status" && isGuardedReplayStatusType(raw.type)) {
      entries.push({
        kind: "status", sessionId, type: raw.type,
        reason: typeof raw.reason === "string" ? raw.reason : null,
        at: typeof raw.at === "number" ? raw.at : 0,
      });
    }
  }
  return entries;
}

/** Minimal transcript row shape accepted by the projector (ChatTurn subset). */
export interface ReplayTranscriptTurn {
  role: string;
  id?: string;
  content: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  ok?: boolean;
}

export interface ProjectTurnResult {
  plan: ChiselPlan | null;
  /** Immediate predecessor receipt reconstructed from the last single-tool batch. */
  lastReceipt: GuardedReplayReceipt | null;
  /** Tool call ids seen in the transcript (for DAG position reconstruction). */
  toolCallIds: string[];
}

/**
 * projectTurn equivalent (index.js:L465, L483-L516): rebuild the plan bank and
 * the immediate predecessor receipt from the session transcript, so the bank
 * survives across runReActLoop invocations and host restarts.
 *
 * Transcript order is assistant text (possibly declaring CHISEL_PLAN) followed
 * by its native tool rows (react-tool-exec.ts pushes the assistant row before
 * executing). Historical declarations are read leniently
 * (controller.mjs:L321-L422 historical mode): a past declaration that no longer
 * satisfies the strict contract is ignored, never fatal; the newest parseable
 * declaration wins. `receiptsByCallId` restores full native results journaled
 * earlier; without a journal entry only rows with an explicit `ok === true`
 * and a non-bash tool can be reconstructed from the summarized transcript
 * output (bash needs structured exit metadata, and `ok` missing/false is
 * untrusted evidence — fail-closed otherwise, matching guard.ts is_error
 * semantics: unreadable evidence refuses admission).
 */
export function projectTurnFromTranscript(
  turns: readonly ReplayTranscriptTurn[],
  knownTools: ReadonlySet<string>,
  receiptsByCallId: ReadonlyMap<string, GuardedReplayReceipt>,
): ProjectTurnResult {
  let plan: ChiselPlan | null = null;
  let lastReceipt: GuardedReplayReceipt | null = null;
  const toolCallIds: string[] = [];
  let pendingPlanText: string | null = null;
  let batchCount = 0;
  let batchRoot: { id: string; name: string; arguments: Record<string, unknown> } | null = null;
  let batchReceipt: GuardedReplayReceipt | null = null;
  let batchRootReceipt: GuardedReplayReceipt | null = null;

  const flushBatch = (): void => {
    if (batchCount === 1) {
      lastReceipt = batchReceipt;
      if (pendingPlanText && batchRoot && knownTools.has(batchRoot.name)) {
        try {
          const declared = parseChiselPlan(pendingPlanText, [batchRoot], knownTools);
          if (declared) plan = declared;
        } catch {
          // Lenient historical read: an invalid past declaration is ignored.
        }
      }
    } else if (batchCount > 1) {
      // 多调用批次默认不构成单前驱；但若本批携带有效 CHISEL_PLAN 声明且
      // root 回执可信（batchRootReceipt），按 call id 锚定 root 为前驱
      // （controller.mjs:L477-L484），与同批其余调用无关。无有效声明或
      // root 回执不可信时保持 null（fail-closed，不放宽）。
      let anchoredPlan = false;
      if (pendingPlanText && batchRoot && knownTools.has(batchRoot.name)) {
        try {
          const declared = parseChiselPlan(pendingPlanText, [batchRoot], knownTools);
          if (declared) {
            plan = declared;
            anchoredPlan = true;
          }
        } catch {
          // Lenient historical read.
        }
      }
      lastReceipt = anchoredPlan ? batchRootReceipt : null;
    }
    if (batchCount > 0) pendingPlanText = null;
    batchCount = 0;
    batchRoot = null;
    batchReceipt = null;
    batchRootReceipt = null;
  };

  turns.forEach((turn, index) => {
    if (turn.role === "assistant") {
      flushBatch();
      if (turn.content.includes("<CHISEL_PLAN>")) pendingPlanText = turn.content;
      return;
    }
    if (turn.role !== "tool" || !turn.toolName) return;
    const callId = turn.id ?? "";
    if (callId) toolCallIds.push(callId);
    batchCount++;
    if (batchCount === 1) {
      batchRoot = { id: callId || `transcript_${index}`, name: turn.toolName, arguments: turn.toolArgs ?? {} };
    }
    // 每行都按 callId 查 journal（多调用批次的 root 回执也要能取回）；
    // 无 journal 时仅显式 ok===true 且非 bash 才从摘要重建（fail-closed）。
    const journaled = callId ? receiptsByCallId.get(callId) : undefined;
    const reconstructed = journaled
      ?? (turn.ok === true && turn.toolName !== "bash"
        ? { tool: turn.toolName, arguments: turn.toolArgs ?? {}, result: { ok: true, output: turn.content } }
        : null);
    if (batchCount === 1) {
      batchReceipt = reconstructed;
    } else {
      batchReceipt = null;
    }
    if (pendingPlanText && batchRoot && callId && callId === batchRoot.id && reconstructed) {
      // 声明批次的 root 行：暂存其回执供 flushBatch 锚定（含多调用批次）。
      batchRootReceipt = reconstructed;
    }
  });
  flushBatch();
  return { plan, lastReceipt, toolCallIds };
}

/** Guard kinds accepted when restoring a serialized record (closed union). */
function isRestorableGuard(value: unknown): value is GuardedReplayGuard {
  if (!object(value) || typeof value.kind !== "string") return false;
  switch (value.kind) {
    case "ok":
    case "command_exit_zero":
      return true;
    case "return_code":
    case "exit_code":
      return Number.isSafeInteger(value.value);
    case "stdout_contains":
    case "stdout_equals":
      return typeof value.value === "string";
    case "stderr_empty":
      return typeof value.value === "boolean";
    case "json_equals":
      return Array.isArray(value.path) && value.path.every((part) => typeof part === "string") && Object.hasOwn(value, "value");
    default:
      return false;
  }
}

/**
 * Validate a record restored from disk before it may re-enter the bank.
 * Safety checks are re-applied, never trusted from the serialized form.
 */
export function isRestorableRecord(value: unknown): value is GuardedReplayRecord {
  if (!object(value)) return false;
  return typeof value.id === "string" && value.id.length > 0
    && typeof value.predecessorTool === "string"
    && typeof value.predecessorArgumentsDigest === "string"
    && isRestorableGuard(value.guard)
    && typeof value.nextTool === "string"
    && object(value.nextArguments)
    && isGuardedReplayToolAllowlisted(value.nextTool, value.nextArguments)
    && !isDangerousCommand(value.nextTool, value.nextArguments)
    && Number.isSafeInteger(value.maxConsecutiveSteps) && (value.maxConsecutiveSteps as number) > 0
    && Number.isFinite(value.expectedReplayCostTokens) && (value.expectedReplayCostTokens as number) >= 0
    && (value.dependencyIds === undefined
      || (Array.isArray(value.dependencyIds) && value.dependencyIds.every((id) => typeof id === "string")));
}

/**
 * Session entry point used by runReActLoop. First touch of a store entry
 * hydrates it from the receipt journal (restart recovery, gate='resumed') and
 * projects the transcript (primary rebuild path); later touches reuse the live
 * in-memory state that the loop keeps updating.
 */
export async function loadGuardedReplaySession(
  workspaceRoot: string,
  sessionId: string,
  turns: readonly ReplayTranscriptTurn[],
  knownTools: ReadonlySet<string>,
): Promise<GuardedReplaySessionState | null> {
  const state = getGuardedReplaySession(workspaceRoot, sessionId);
  if (!state || state.hydrated) return state;
  state.hydrated = true;

  let entries: GuardedReplayJournalEntry[] = [];
  try {
    entries = parseGuardedReplayJournal(
      await readFile(guardedReplayReceiptsPath(workspaceRoot, sessionId), "utf8"),
      sessionId,
    );
  } catch {
    // No journal yet (or unreadable): transcript projection still applies.
  }

  const rebuildBank = createGuardedReplayBank([]);
  for (const entry of entries) {
    if (entry.kind === "receipt") {
      state.receiptsByCallId.set(entry.callId, { tool: entry.tool, arguments: entry.arguments, result: entry.result });
      state.lastReceipt = { tool: entry.tool, arguments: entry.arguments, result: entry.result };
    } else if (entry.kind === "learned") {
      // Re-run the original observe gates; never trust serialized records.
      rebuildBank.observe(entry.predecessor, [entry.next], new Set(entry.completedRecordIds));
      state.lastReceipt = entry.next;
    } else if (entry.kind === "plan") {
      try {
        const declared = parseChiselPlan(entry.text, [entry.root], knownTools);
        if (declared) {
          state.plan = declared;
          state.position = "root";
          state.completedLabels.clear();
          state.completedRecordIds.clear();
          state.planInvalid = false;
        }
      } catch {
        state.plan = null;
        state.planInvalid = true;
      }
    } else if (entry.kind === "plan_state") {
      state.planInvalid = entry.planInvalid;
      state.position = entry.position;
      state.completedLabels = new Set(entry.completedLabels);
      state.completedRecordIds = new Set(entry.completedRecordIds);
    } else if (entry.kind === "status") {
      // 五计数器重建（同上游 index.js:L48-L55 事件→计数映射）。
      const counter = GUARDED_REPLAY_STATUS_EVENTS[entry.type as keyof typeof GUARDED_REPLAY_STATUS_EVENTS];
      if (counter) state.counters[counter]++;
      state.lastDecision = { type: entry.type, reason: entry.reason, at: entry.at };
    }
  }
  state.learnedRecords = [...rebuildBank.records];

  const projected = projectTurnFromTranscript(turns, knownTools, state.receiptsByCallId);
  if (!state.plan && !state.planInvalid && projected.plan) state.plan = projected.plan;
  if (!state.lastReceipt && projected.lastReceipt) state.lastReceipt = projected.lastReceipt;

  // Reconstruct DAG position from committed chisel_ call ids (journal + transcript).
  if (state.plan) {
    const plan = state.plan;
    const seen = new Set([...state.receiptsByCallId.keys(), ...projected.toolCallIds]);
    for (const node of plan.candidates) {
      const id = chiselCallId(plan, node.candidate_id);
      const committed = [...seen].some((callId) => callId.includes(id));
      if (committed) {
        state.completedLabels.add(node.candidate_id);
        state.completedRecordIds.add(id);
        state.position = node.candidate_id;
      }
    }
  }
  return state;
}
