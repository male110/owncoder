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

export function isGuardedReplayToolAllowlisted(tool: string): boolean {
  return AUTO_REPLAY_TOOL_ALLOWLIST.has(tool);
}

export type GuardedReplayGuard =
  | { kind: "ok" }
  | { kind: "command_exit_zero" };

/**
 * 由宿主显式登记，或由当前运行中观察到的相邻慢模型调用登记的候选。
 * stdout regular-expression and JSON-path guards from HarnessMM are intentionally
 * not migrated: OwnCoder only admits the structured ToolResult predicates below.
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
  | "guard_not_matched"
  | "replay_cost_missing"
  | "usage_not_provider"
  | "net_saving_below_threshold"
  | "ambiguous_record";

export type GuardedReplayDecision =
  | { kind: "execute"; record: GuardedReplayRecord; reason: "guard_matched" }
  | { kind: "fallback"; reason: GuardedReplayFallbackReason };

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

function guardMatches(guard: GuardedReplayGuard, result: ToolResult): boolean {
  if (result.ok !== true) return false;
  if (guard.kind === "ok") return true;
  return guard.kind === "command_exit_zero" &&
    result.metadata?.kind === "command_exit" && result.metadata.exitCode === 0;
}

export function isDangerousCommand(tool: string, arguments_: Record<string, unknown>): boolean {
  if (tool !== "bash" || typeof arguments_.command !== "string") return false;
  return /(?:rm\s+-[a-z]*r|remove-item\b|sudo\b|docker\b|chmod\s+777|curl.*\|.*(?:sh|bash))/i.test(arguments_.command);
}

function admissionFailure(record: GuardedReplayRecord, input: {
  receipt: GuardedReplayReceipt;
  consecutiveSteps: number;
  completedRecordIds: ReadonlySet<string>;
  slowModelUsage?: NormalizedUsage;
}): GuardedReplayFallbackReason | null {
  if (record.dependencyIds?.some((id) => !input.completedRecordIds.has(id))) return "dependency_missing";
  if (isDangerousCommand(record.nextTool, record.nextArguments)) return "dangerous_command";
  if (!isGuardedReplayToolAllowlisted(record.nextTool)) return "tool_not_allowlisted";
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
  if (input.slowModelUsage?.source !== "provider") return "usage_not_provider";
  if (
    !Number.isFinite(cost) ||
    cost < 0 ||
    !Number.isFinite(input.slowModelUsage.totalTokens) ||
    input.slowModelUsage.totalTokens - cost <= GUARDED_REPLAY_MIN_NET_SAVING_TOKENS
  ) return "net_saving_below_threshold";
  return null;
}

export function selectGuardedReplay(input: {
  records: readonly GuardedReplayRecord[];
  receipt: GuardedReplayReceipt | null;
  consecutiveSteps: number;
  aborted: boolean;
  completedRecordIds?: ReadonlySet<string>;
  slowModelUsage?: NormalizedUsage;
}): GuardedReplayDecision {
  if (input.aborted) return { kind: "fallback", reason: "aborted" };
  if (!input.receipt) return { kind: "fallback", reason: "missing_receipt" };

  const receipt = input.receipt;
  const digest = createGuardedReplayArgumentsDigest(receipt.arguments);
  const matchingPredecessors = input.records.filter((record) =>
    record.predecessorTool === receipt.tool &&
    record.predecessorArgumentsDigest === digest,
  );
  if (matchingPredecessors.length === 0) return { kind: "fallback", reason: "no_matching_record" };

  const completedRecordIds = input.completedRecordIds ?? new Set<string>();
  const admissionResults = matchingPredecessors.map((record) => ({
    record,
    failure: admissionFailure(record, {
      receipt,
      consecutiveSteps: input.consecutiveSteps,
      completedRecordIds,
      slowModelUsage: input.slowModelUsage,
    }),
  }));
  const admitted = admissionResults.filter((result) => result.failure === null);
  if (admitted.length === 1) return { kind: "execute", record: admitted[0]!.record, reason: "guard_matched" };
  if (admitted.length > 1) return { kind: "fallback", reason: "ambiguous_record" };
  return { kind: "fallback", reason: admissionResults[0]!.failure! };
}
