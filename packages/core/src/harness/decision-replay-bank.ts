/*
 * Guarded replay integration is independently adapted from the Apache-2.0
 * licensed HarnessMM reference implementation:
 * https://github.com/YuhuaJiang2002/HarnessMM
 * Local reference: .owncoder/tmp/HarnessMM-main (commit unknown).
 * Applicable upstream NOTICE attributes PhiAgent-0 contributors.
 */
import {
  createGuardedReplayArgumentsDigest,
  DEFAULT_GUARDED_REPLAY_MAX_STEPS,
  isDangerousCommand,
  isGuardedReplayToolAllowlisted,
  type GuardedReplayReceipt,
  type GuardedReplayRecord,
} from "./decision-replay.ts";

const MAX_LEARNED_RECORDS = 16;
// 为本地回放预留的保守估算，不是实测节约或回放轮的记账用量。
const ESTIMATED_REPLAY_COST_TOKENS = 512;

function transitionKey(predecessorTool: string, predecessorDigest: string, nextTool: string, nextDigest: string): string {
  return JSON.stringify([predecessorTool, predecessorDigest, nextTool, nextDigest]);
}

export function createGuardedReplayBank(explicitRecords: readonly GuardedReplayRecord[]) {
  const records = [...explicitRecords];
  const keys = new Set(explicitRecords.map((record) => transitionKey(
    record.predecessorTool, record.predecessorArgumentsDigest,
    record.nextTool, createGuardedReplayArgumentsDigest(record.nextArguments),
  )));
  const ids = new Set(explicitRecords.map((record) => record.id));
  let nextId = 1;

  return {
    records: records as readonly GuardedReplayRecord[],
    observe(
      predecessor: GuardedReplayReceipt | null,
      nextBatch: readonly GuardedReplayReceipt[],
      completedRecordIds: ReadonlySet<string>,
    ): void {
      if (records.length - explicitRecords.length >= MAX_LEARNED_RECORDS || !predecessor || nextBatch.length !== 1) return;
      const next = nextBatch[0]!;
      if (!isGuardedReplayToolAllowlisted(next.tool, next.arguments) || isDangerousCommand(next.tool, next.arguments)) return;
      if (predecessor.result.ok !== true || next.result.ok !== true || isDangerousCommand(predecessor.tool, predecessor.arguments)) return;
      const commandExit = predecessor.result.metadata;
      const isCommand = predecessor.tool === "bash";
      if (isCommand && (commandExit?.kind !== "command_exit" || commandExit.exitCode !== 0)) return;

      const predecessorDigest = createGuardedReplayArgumentsDigest(predecessor.arguments);
      const key = transitionKey(predecessor.tool, predecessorDigest, next.tool, createGuardedReplayArgumentsDigest(next.arguments));
      if (keys.has(key)) return;

      let id: string;
      do { id = `learned-${nextId++}`; } while (ids.has(id));
      records.push({
        id,
        predecessorTool: predecessor.tool,
        predecessorArgumentsDigest: predecessorDigest,
        guard: { kind: isCommand ? "command_exit_zero" : "ok" },
        nextTool: next.tool,
        nextArguments: structuredClone(next.arguments),
        dependencyIds: [...completedRecordIds],
        maxConsecutiveSteps: DEFAULT_GUARDED_REPLAY_MAX_STEPS,
        expectedReplayCostTokens: ESTIMATED_REPLAY_COST_TOKENS,
      });
      keys.add(key);
      ids.add(id);
    },
  };
}
