/*
 * Derived from the Apache-2.0 licensed HarnessMM reference implementation:
 * https://github.com/YuhuaJiang2002/HarnessMM
 * Local reference: .owncoder/tmp/HarnessMM-main (commit unknown).
 * This independent reimplementation is modified for OwnCoder's tool boundary.
 * Applicable upstream NOTICE attributes PhiAgent-0 contributors.
 */
import type { NormalizedUsage } from "./observability.ts";
import type { ToolResult } from "./tools/types.ts";

/** HarnessMM `extensions/harnessmm.ts:L43` defaults maximum_fast_steps to 8. */
export const DEFAULT_GUARDED_REPLAY_MAX_STEPS = 8;

/** HarnessMM `admission.ts:L83-L92` admits only net savings greater than 1024 tokens. */
export const GUARDED_REPLAY_MIN_NET_SAVING_TOKENS = 1024;

const AUTO_REPLAY_TOOL_ALLOWLIST = new Set([
  "read_file",
  "glob",
  "grep",
  "read_child_project_information",
  "semantic_diff",
]);

/**
 * HarnessMM `admission.ts:L97-L111` admits three coarse terminal categories:
 * verification, inspection, and literal edit/build work. The dangerous-command
 * check is deliberately evaluated first and no category bypasses it.
 */
const VERIFY_COMMAND_PATTERN = /\b(?:pytest|unittest|npm test|cargo test|go test|make check|ctest)\b/;
const INSPECT_COMMAND_PATTERN = /^(?:\s*cd\s+[^;&]+\s*&&\s*)?(?:cat|head|tail|ls|find|pwd|rg|grep|sed\s+-n|stat|wc|file)\b/;
const EDIT_OR_BUILD_COMMAND_PATTERN = /\b(?:python|python3|make|gcc|cc|cargo|npm|git|printf|echo|cp|mkdir|patch|sed)\b/;

export function isGuardedReplayToolAllowlisted(tool: string, arguments_?: Record<string, unknown>): boolean {
  if (AUTO_REPLAY_TOOL_ALLOWLIST.has(tool)) return true;
  if (tool !== "bash" || !arguments_ || typeof arguments_.command !== "string") return false;
  const command = arguments_.command;
  if (isDangerousCommand(tool, arguments_)) return false;
  return VERIFY_COMMAND_PATTERN.test(command)
    || INSPECT_COMMAND_PATTERN.test(command)
    || EDIT_OR_BUILD_COMMAND_PATTERN.test(command);
}

export type GuardedReplayGuard =
  | { kind: "ok" }
  | { kind: "command_exit_zero" }
  | { kind: "return_code"; value: number }
  | { kind: "exit_code"; value: number }
  | { kind: "stdout_contains"; value: string }
  | { kind: "stdout_equals"; value: string }
  | { kind: "stderr_empty"; value: boolean }
  | { kind: "json_equals"; path: readonly string[]; value: unknown };

/**
 * 由宿主显式登记，或由当前运行中观察到的相邻慢模型调用登记的候选。
 * Guard kinds mirror HarnessMM `pi-harnessmm/src/guard.ts:L69-L134` (return_code /
 * exit_code, stdout_contains, stdout_equals, stderr_empty, json_equals) plus the
 * OwnCoder-local ok / command_exit_zero predicates kept for existing records.
 * Unreadable evidence is fail-closed and never admits a replay.
 */
export interface GuardedReplayRecord {
  id: string;
  predecessorTool: string;
  predecessorArgumentsDigest: string;
  guard: GuardedReplayGuard;
  nextTool: string;
  nextArguments: Record<string, unknown>;
  maxConsecutiveSteps: number;
  /** Other explicitly completed record ids required before this candidate may run. */
  dependencyIds?: readonly string[];
  /** 准入必须提供本地重放的确定成本，即使成本为零。 */
  expectedReplayCostTokens: number;
}

export interface GuardedReplayReceipt {
  tool: string;
  arguments: Record<string, unknown>;
  result: ToolResult;
}

export type GuardedReplayFallbackReason =
  | "aborted"
  | "missing_receipt"
  | "no_matching_record"
  | "dependency_missing"
  | "dangerous_command"
  | "tool_not_allowlisted"
  | "step_limit_reached"
  | "record_already_completed"
  | "guard_not_matched"
  | "replay_cost_missing"
  | "usage_not_provider"
  | "net_saving_below_threshold"
  | "ambiguous_record"
  | "selector_abstained"
  | "selector_timeout"
  | "selector_error"
  | "invalid_bank";

/**
 * Why an execute decision was reached. `single_candidate_exempt` mirrors the
 * upstream `single || net > threshold` shortcut (controller.mjs:L253-L261):
 * a deterministic single survivor commits without any usage/threshold check.
 */
export type GuardedReplayExecuteReason =
  | "guard_matched"
  | "single_candidate_exempt"
  | "selector_matched";

export type GuardedReplayDecision =
  | { kind: "execute"; record: GuardedReplayRecord; reason: GuardedReplayExecuteReason }
  | { kind: "fallback"; reason: GuardedReplayFallbackReason };

/**
 * Minimal injectable one-token judge for multi-candidate arbitration
 * (upstream controller.ts:L184-L196 / controller.mjs:L571-L583). The caller
 * owns the model call; core never hard-codes a provider. Return the chosen
 * record id, or "?" / an unmapped id to abstain (fail-closed fallback).
 */
export type GuardedReplaySelector = (input: {
  candidates: readonly GuardedReplayRecord[];
  receipt: GuardedReplayReceipt;
}) => Promise<string> | string;

/** Upstream `index.js:L105` selector.timeoutMs default. */
export const GUARDED_REPLAY_SELECTOR_TIMEOUT_MS = 20_000;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

/** A deterministic, non-secret argument summary for explicitly authored records. */
export function createGuardedReplayArgumentsDigest(arguments_: Record<string, unknown>): string {
  return JSON.stringify(canonicalize(arguments_));
}

/**
 * Verdict of one receipt-local guard, mirroring HarnessMM `guard.ts:L62-L67`:
 * `known` separates "the evidence says no" from "the evidence cannot be read";
 * both refuse admission (fail-closed), only the former is a definite negative.
 */
export interface GuardedReplayGuardVerdict {
  known: boolean;
  eligible: boolean;
}

const PROTOTYPE_POLLUTION_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/**
 * Receipt field mapping (upstream `guard.ts:L69-L75` FIELD_MAP equivalents):
 * - `bash.ts` carries the exit code in `command_exit` metadata, which is the only
 *   authoritative source for return_code/exit_code.
 * - ToolResult has one merged `output` string, so command stdout/stderr guards
 *   parse bash.ts's `stdout:`/`stderr:` presentation from that string. This is
 *   necessarily less reliable than native streams: command output can itself
 *   contain these markers. Unparseable evidence remains fail-closed.
 * - non-command tools expose their whole `output` as stdout; they have no native
 *   exit code or stderr, so those guards fail closed on such receipts.
 */
function receiptGuardFields(result: ToolResult): { returnCode?: number; stdout?: string; stderr?: string } {
  const metadata = result.metadata;
  if (metadata?.kind !== "command_exit") return { stdout: result.output };

  const stdoutMarker = "stdout:\n";
  const stderrMarker = "\nstderr:\n";
  const stdoutStart = result.output.indexOf(stdoutMarker);
  const stderrStart = result.output.indexOf(stderrMarker, Math.max(stdoutStart, 0));
  const stdout = stdoutStart < 0
    ? ""
    : result.output.slice(stdoutStart + stdoutMarker.length, stderrStart < 0 ? undefined : stderrStart);
  const stderr = stderrStart < 0 ? "" : result.output.slice(stderrStart + stderrMarker.length);
  return { returnCode: metadata.exitCode, stdout, stderr };
}

export function evaluateGuardedReplayGuard(guard: GuardedReplayGuard, result: ToolResult): GuardedReplayGuardVerdict {
  if (result.ok !== true) return { known: true, eligible: false };
  if (!guard || typeof guard !== "object") return { known: false, eligible: false };
  const fields = receiptGuardFields(result);
  switch (guard.kind) {
    case "ok":
      return { known: true, eligible: true };
    case "command_exit_zero": {
      const metadata = result.metadata;
      if (metadata?.kind !== "command_exit") return { known: false, eligible: false };
      return { known: true, eligible: metadata.exitCode === 0 };
    }
    case "return_code":
    case "exit_code": {
      if (!Number.isSafeInteger(guard.value) || !Number.isSafeInteger(fields.returnCode)) {
        return { known: false, eligible: false };
      }
      return { known: true, eligible: fields.returnCode === guard.value };
    }
    case "stdout_contains":
    case "stdout_equals": {
      if (typeof guard.value !== "string" || !guard.value.length || typeof fields.stdout !== "string") {
        return { known: false, eligible: false };
      }
      const matched = guard.kind === "stdout_contains"
        ? fields.stdout.includes(guard.value)
        : fields.stdout === guard.value;
      return { known: true, eligible: matched };
    }
    case "stderr_empty": {
      if (typeof guard.value !== "boolean" || typeof fields.stderr !== "string") {
        return { known: false, eligible: false };
      }
      return { known: true, eligible: (fields.stderr === "") === guard.value };
    }
    case "json_equals": {
      if (
        !Array.isArray(guard.path) ||
        guard.path.some((part) => typeof part !== "string" || PROTOTYPE_POLLUTION_KEYS.has(part)) ||
        !Object.hasOwn(guard, "value") ||
        typeof fields.stdout !== "string"
      ) {
        return { known: false, eligible: false };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(fields.stdout);
      } catch {
        return { known: false, eligible: false };
      }
      for (const part of guard.path) {
        if (!parsed || typeof parsed !== "object" || !Object.hasOwn(parsed, part)) {
          return { known: false, eligible: false };
        }
        parsed = (parsed as Record<string, unknown>)[part];
      }
      // Canonical-JSON equality is the digest-free equivalent of upstream hash(a)===hash(b).
      const actual = JSON.stringify(canonicalize(parsed));
      const expected = JSON.stringify(canonicalize(guard.value));
      if (actual === undefined || expected === undefined) return { known: false, eligible: false };
      return { known: true, eligible: actual === expected };
    }
    default:
      return { known: false, eligible: false };
  }
}

function guardMatches(guard: GuardedReplayGuard, result: ToolResult): boolean {
  return evaluateGuardedReplayGuard(guard, result).eligible;
}

export function isDangerousCommand(tool: string, arguments_: Record<string, unknown>): boolean {
  if (tool !== "bash" || typeof arguments_.command !== "string") return false;
  return /(?:rm\s+-[a-z]*r|remove-item\b|sudo\b|docker\b|chmod\s+777|curl.*\|.*(?:sh|bash))/i.test(arguments_.command);
}

/**
 * Hard safety/integrity checks that no exemption may bypass: dependencies,
 * dangerous commands, allowlist, step budget, guard evidence and a usable
 * declared replay cost. Mirrors the non-exemptible parts of upstream
 * `deterministicAdmission` (controller.mjs:L251-L261).
 *
 * OwnCoder 本地补充：一条记录在一次运行内只回放一次。已完成的记录若仍能匹配
 * 自己刚产出的回执（前驱工具/参数与 next 相同），就会不经模型决策连续重放，
 * 触发 loop 层「同工具+参数+结果重复」的循环终止。
 */
function hardAdmissionFailure(record: GuardedReplayRecord, input: {
  receipt: GuardedReplayReceipt;
  consecutiveSteps: number;
  completedRecordIds: ReadonlySet<string>;
  alreadyReplayedRecordIds?: ReadonlySet<string>;
}): GuardedReplayFallbackReason | null {
  if (record.dependencyIds?.some((id) => !input.completedRecordIds.has(id))) return "dependency_missing";
  if (isDangerousCommand(record.nextTool, record.nextArguments)) return "dangerous_command";
  if (!isGuardedReplayToolAllowlisted(record.nextTool, record.nextArguments)) return "tool_not_allowlisted";
  if (input.alreadyReplayedRecordIds?.has(record.id)) return "record_already_completed";
  if (
    !Number.isFinite(record.maxConsecutiveSteps) ||
    record.maxConsecutiveSteps <= 0 ||
    !Number.isInteger(input.consecutiveSteps) ||
    input.consecutiveSteps < 0 ||
    input.consecutiveSteps >= Math.min(record.maxConsecutiveSteps, DEFAULT_GUARDED_REPLAY_MAX_STEPS)
  ) return "step_limit_reached";
  if (!guardMatches(record.guard, input.receipt.result)) return "guard_not_matched";
  const cost = record.expectedReplayCostTokens;
  if (cost === undefined) return "replay_cost_missing";
  if (!Number.isFinite(cost) || cost < 0) return "net_saving_below_threshold";
  return null;
}

/**
 * The exemptible cost gate: provider usage must prove a net saving strictly
 * above the threshold. A deterministic single survivor skips this gate
 * entirely (upstream `single || net > threshold`, controller.mjs:L253-L261).
 */
function costGateFailure(record: GuardedReplayRecord, usage?: NormalizedUsage): GuardedReplayFallbackReason | null {
  if (usage?.source !== "provider") return "usage_not_provider";
  if (
    !Number.isFinite(usage.totalTokens) ||
    usage.totalTokens - record.expectedReplayCostTokens <= GUARDED_REPLAY_MIN_NET_SAVING_TOKENS
  ) return "net_saving_below_threshold";
  return null;
}

export interface GuardedReplaySelectionInput {
  records: readonly GuardedReplayRecord[];
  receipt: GuardedReplayReceipt | null;
  consecutiveSteps: number;
  aborted: boolean;
  completedRecordIds?: ReadonlySet<string>;
  /** 本次运行内已经回放过的记录 id；一条记录只回放一次，防止自匹配重放。 */
  alreadyReplayedRecordIds?: ReadonlySet<string>;
  slowModelUsage?: NormalizedUsage;
  /**
   * CHISEL_PLAN DAG candidates at the current position (controller.mjs:L489-L499).
   * Guards were already evaluated against the immediate predecessor receipt by
   * the plan projection; these records take priority over digest-matched ones
   * and do not require argument repetition.
   */
  planRecords?: readonly GuardedReplayRecord[];
}

function matchingPredecessorRecords(input: GuardedReplaySelectionInput, receipt: GuardedReplayReceipt): GuardedReplayRecord[] {
  const digest = createGuardedReplayArgumentsDigest(receipt.arguments);
  const digestMatched = input.records.filter((record) =>
    record.predecessorTool === receipt.tool &&
    record.predecessorArgumentsDigest === digest,
  );
  if (!input.planRecords?.length) return digestMatched;
  const planIds = new Set(input.planRecords.map((record) => record.id));
  return [...input.planRecords, ...digestMatched.filter((record) => !planIds.has(record.id))];
}

function computeAdmission(records: readonly GuardedReplayRecord[], input: {
  receipt: GuardedReplayReceipt;
  consecutiveSteps: number;
  completedRecordIds: ReadonlySet<string>;
  alreadyReplayedRecordIds?: ReadonlySet<string>;
  slowModelUsage?: NormalizedUsage;
}) {
  const hard = records.map((record) => ({ record, failure: hardAdmissionFailure(record, input) }));
  const survivors = hard.filter((entry) => entry.failure === null).map((entry) => entry.record);
  const eligible = survivors.filter((record) => costGateFailure(record, input.slowModelUsage) === null);
  return { hard, survivors, eligible };
}

export function selectGuardedReplay(input: GuardedReplaySelectionInput): GuardedReplayDecision {
  if (input.aborted) return { kind: "fallback", reason: "aborted" };
  if (!input.receipt) return { kind: "fallback", reason: "missing_receipt" };

  const receipt = input.receipt;
  const matchingPredecessors = matchingPredecessorRecords(input, receipt);
  if (matchingPredecessors.length === 0) return { kind: "fallback", reason: "no_matching_record" };

  const completedRecordIds = input.completedRecordIds ?? new Set<string>();
  const { hard, survivors, eligible } = computeAdmission(matchingPredecessors, {
    receipt,
    consecutiveSteps: input.consecutiveSteps,
    completedRecordIds,
    alreadyReplayedRecordIds: input.alreadyReplayedRecordIds,
    slowModelUsage: input.slowModelUsage,
  });
  // Deterministic convergence: exactly one survivor of the hard filters commits
  // without any model call and without the usage/threshold gate (fastUpper = 0).
  if (survivors.length === 1) {
    const record = survivors[0]!;
    const reason = costGateFailure(record, input.slowModelUsage) === null
      ? "guard_matched" as const
      : "single_candidate_exempt" as const;
    return { kind: "execute", record, reason };
  }
  if (survivors.length === 0) return { kind: "fallback", reason: hard[0]!.failure! };
  if (eligible.length === 1) return { kind: "execute", record: eligible[0]!, reason: "guard_matched" };
  if (eligible.length === 0) {
    const firstHardFailure = hard[0]!.failure;
    return { kind: "fallback", reason: firstHardFailure ?? costGateFailure(survivors[0]!, input.slowModelUsage)! };
  }
  return { kind: "fallback", reason: "ambiguous_record" };
}

const SELECTOR_TIMEOUT = Symbol("guarded-replay-selector-timeout");

/**
 * Async arbitration entry: deterministic selection first; only a genuinely
 * ambiguous eligible set consults the injected one-token selector. An abstain
 * ("?" or unmapped id), timeout or thrown error always falls back fail-closed
 * (upstream controller.ts:L188-L196, index.js:L104-L105 timeout default).
 */
export async function selectGuardedReplayWithSelector(input: GuardedReplaySelectionInput & {
  selector?: GuardedReplaySelector;
  selectorTimeoutMs?: number;
}): Promise<GuardedReplayDecision> {
  const decision = selectGuardedReplay(input);
  if (decision.kind === "execute" || decision.reason !== "ambiguous_record" || !input.selector || !input.receipt) {
    return decision;
  }
  const receipt = input.receipt;
  const { eligible } = computeAdmission(matchingPredecessorRecords(input, receipt), {
    receipt,
    consecutiveSteps: input.consecutiveSteps,
    completedRecordIds: input.completedRecordIds ?? new Set<string>(),
    alreadyReplayedRecordIds: input.alreadyReplayedRecordIds,
    slowModelUsage: input.slowModelUsage,
  });
  const timeoutMs = Number.isFinite(input.selectorTimeoutMs) && input.selectorTimeoutMs! > 0
    ? input.selectorTimeoutMs!
    : GUARDED_REPLAY_SELECTOR_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      Promise.resolve(input.selector({ candidates: eligible, receipt })),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(SELECTOR_TIMEOUT), timeoutMs);
      }),
    ]);
    const chosen = eligible.find((record) => record.id === answer);
    if (!chosen) return { kind: "fallback", reason: "selector_abstained" };
    return { kind: "execute", record: chosen, reason: "selector_matched" };
  } catch (error) {
    return { kind: "fallback", reason: error === SELECTOR_TIMEOUT ? "selector_timeout" : "selector_error" };
  } finally {
    clearTimeout(timer);
  }
}
