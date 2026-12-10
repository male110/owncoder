import { describe, expect, it } from "vitest";

import { handleTerminationCheck, MAX_TOOL_LOOP_NUDGES } from "./react-termination-check.ts";
import { createLoopState, createTerminationConfig } from "./termination.ts";
import type { ReActLoopContext } from "./react-loop-context.ts";

function repeatedBashCalls(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    name: "bash",
    arguments: { command: "npm test" },
    result: "exit 0\nstdout:\nok",
    iteration: index,
  }));
}

function buildCtx(): ReActLoopContext & { events: Array<Record<string, unknown>> } {
  const events: Array<Record<string, unknown>> = [];
  const loopState = createLoopState();
  loopState.iteration = 3;
  loopState.toolCallHistory.push(...repeatedBashCalls(3));
  const ctx = {
    opts: { onEvent: (event: Record<string, unknown>) => events.push(event) },
    messages: [],
    history: [],
    reasoningTrace: { steps: [] },
    toolCtx: {},
    stageId: "stage-1",
    loopState,
    terminationConfig: createTerminationConfig(),
    lastAssistant: "",
    correctionCount: 0,
    documentWorkflowUpdate: undefined,
    consecutiveSimilarOutputs: 0,
    currentTask: null,
  } as unknown as ReActLoopContext;
  return Object.assign(ctx, { events }) as ReActLoopContext & { events: Array<Record<string, unknown>> };
}

describe("handleTerminationCheck 无进展工具循环", () => {
  it("首次命中时注入提醒并继续循环，而不是直接终止", async () => {
    const ctx = buildCtx();
    const exit = await handleTerminationCheck(ctx, 3);
    expect(exit).toBeNull();
    expect(ctx.loopState.toolLoopNudges).toBe(1);
    expect(ctx.messages).toHaveLength(1);
    expect(ctx.messages[0]!.role).toBe("system");
    expect(ctx.messages[0]!.content).toContain("Do not repeat the same call");
    expect(ctx.events).toHaveLength(0);
  });

  it("提醒后仍重复同一调用则终止并发出错误事件", async () => {
    const ctx = buildCtx();
    ctx.loopState.toolLoopNudges = MAX_TOOL_LOOP_NUDGES;
    const exit = await handleTerminationCheck(ctx, 3);
    expect(exit).not.toBeNull();
    expect(exit!.aborted).toBe(true);
    expect(ctx.events.some((event) => event.type === "error" && String(event.message).includes("Tool loop detected"))).toBe(true);
    expect(ctx.messages).toHaveLength(0);
  });

  it("用户中止时不注入提醒", async () => {
    const ctx = buildCtx();
    (ctx.opts as { signal?: { aborted: boolean } }).signal = { aborted: true };
    const exit = await handleTerminationCheck(ctx, 3);
    expect(exit).not.toBeNull();
    expect(ctx.loopState.toolLoopNudges).toBeUndefined();
    expect(ctx.messages).toHaveLength(0);
  });
});
